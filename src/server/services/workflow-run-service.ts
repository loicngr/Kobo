import { nanoid } from 'nanoid'
import {
  mergeWorkflowSnapshot,
  WORKFLOW_LIMITS,
  WORKFLOW_RUN_EVENT,
  type WorkflowRun,
  type WorkflowRunStatus,
  type WorkflowSnapshot,
} from '../../shared/workflow-runs.js'
import { getDb } from '../db/index.js'
import type { AgentEvent } from './agent/engines/types.js'
import { emitEphemeral } from './websocket-service.js'

export type WorkflowUpdate = Omit<Extract<AgentEvent, { kind: 'workflow:update' }>, 'kind' | 'sessionRole'>

export class WorkflowRunError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 412 | 413,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

interface Row {
  id: string
  workspace_id: string
  session_id: string
  tool_call_id: string
  task_id: string | null
  run_id: string | null
  resumed_from_id: string | null
  name: string | null
  status: WorkflowRunStatus
  snapshot: string
  total_tokens: number | null
  tool_calls: number | null
  duration_ms: number | null
  script_path: string | null
  transcript_dir: string | null
  started_at: string
  updated_at: string
  ended_at: string | null
}

/** Server-side view: the public run plus the engine-reported paths (never sent to the browser). */
export interface StoredWorkflowRun extends WorkflowRun {
  scriptPath: string | null
  transcriptDir: string | null
}

function parseSnapshot(raw: string): WorkflowSnapshot {
  try {
    const parsed = JSON.parse(raw) as Partial<WorkflowSnapshot>
    return {
      phases: Array.isArray(parsed.phases) ? parsed.phases : [],
      agents: Array.isArray(parsed.agents) ? parsed.agents : [],
    }
  } catch {
    return { phases: [], agents: [] }
  }
}

function toStored(row: Row): StoredWorkflowRun {
  const snapshot = parseSnapshot(row.snapshot)
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    taskId: row.task_id,
    runId: row.run_id,
    resumedFromId: row.resumed_from_id,
    name: row.name,
    status: row.status,
    phases: snapshot.phases,
    agents: snapshot.agents,
    totalTokens: row.total_tokens,
    toolCalls: row.tool_calls,
    durationMs: row.duration_ms,
    hasScript: !!row.script_path,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    scriptPath: row.script_path,
    transcriptDir: row.transcript_dir,
  }
}

export function toPublicRun(run: StoredWorkflowRun): WorkflowRun {
  const { scriptPath: _script, transcriptDir: _transcripts, ...publicRun } = run
  return publicRun
}

function broadcast(run: StoredWorkflowRun): void {
  emitEphemeral(run.workspaceId, WORKFLOW_RUN_EVENT, toPublicRun(run), run.sessionId)
}

function loadRow(id: string): Row {
  return getDb().prepare('SELECT * FROM workflow_runs WHERE id = ?').get(id) as Row
}

/** Upsert from one engine message; the snapshot replaces (merges over) the previous one. */
export function recordWorkflowUpdate(workspaceId: string, sessionId: string, update: WorkflowUpdate): void {
  const db = getDb()
  let firstRunId: string | undefined
  const run = db.transaction(() => {
    const now = new Date().toISOString()
    const row = db
      .prepare('SELECT * FROM workflow_runs WHERE session_id = ? AND tool_call_id = ?')
      .get(sessionId, update.toolCallId) as Row | undefined
    // Late progress must not overwrite final totals or agent states.
    if (row && row.status !== 'running' && update.status === 'running') return
    if (!row?.run_id) firstRunId = update.runId
    const resumedFrom = (exclude: string | null) =>
      update.resumeFromRunId
        ? ((
            db
              .prepare(
                `SELECT id FROM workflow_runs WHERE session_id = ? AND run_id = ? AND id IS NOT ?
                 ORDER BY started_at DESC, rowid DESC LIMIT 1`,
              )
              .get(sessionId, update.resumeFromRunId, exclude) as { id: string } | undefined
          )?.id ?? null)
        : null
    if (!row) {
      const id = nanoid()
      const status = update.status ?? 'running'
      db.prepare(
        `INSERT INTO workflow_runs (id, workspace_id, session_id, tool_call_id, task_id, run_id, resumed_from_id, name,
           status, snapshot, total_tokens, tool_calls, duration_ms, script_path, transcript_dir, started_at, updated_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        workspaceId,
        sessionId,
        update.toolCallId,
        update.taskId ?? null,
        update.runId ?? null,
        resumedFrom(null),
        update.name?.slice(0, WORKFLOW_LIMITS.labelChars) ?? null,
        status,
        JSON.stringify(update.snapshot ?? { phases: [], agents: [] }),
        update.totalTokens ?? null,
        update.toolCalls ?? null,
        update.durationMs ?? null,
        update.scriptPath ?? null,
        update.transcriptDir ?? null,
        now,
        now,
        status === 'running' ? null : now,
      )
      return toStored(loadRow(id))
    }
    const status = update.status ?? row.status
    const snapshot = update.snapshot
      ? mergeWorkflowSnapshot(parseSnapshot(row.snapshot), update.snapshot)
      : parseSnapshot(row.snapshot)
    db.prepare(
      `UPDATE workflow_runs SET task_id = ?, run_id = ?, resumed_from_id = ?, name = ?, status = ?, snapshot = ?,
         total_tokens = ?, tool_calls = ?, duration_ms = ?, script_path = ?, transcript_dir = ?, updated_at = ?, ended_at = ?
       WHERE id = ?`,
    ).run(
      update.taskId ?? row.task_id,
      update.runId ?? row.run_id,
      row.resumed_from_id ?? resumedFrom(row.id),
      update.name?.slice(0, WORKFLOW_LIMITS.labelChars) ?? row.name,
      status,
      JSON.stringify(snapshot),
      update.totalTokens ?? row.total_tokens,
      update.toolCalls ?? row.tool_calls,
      update.durationMs ?? row.duration_ms,
      update.scriptPath ?? row.script_path,
      update.transcriptDir ?? row.transcript_dir,
      now,
      status === 'running' ? null : (row.ended_at ?? now),
      row.id,
    )
    return toStored(loadRow(row.id))
  })()
  if (!run) return
  // A launch result can arrive after completion and even after a new reservation.
  if (firstRunId) {
    const key = relaunchKey(sessionId, firstRunId)
    const pending = pendingRelaunches.get(key)
    if (pending && pending.reservedAt <= Date.parse(run.startedAt)) pendingRelaunches.delete(key)
  }
  broadcast(run)
}

// shortcut: in-memory, so a backend restart forgets it; the session restarts anyway.
const RELAUNCH_RESERVATION_MS = 3 * 60_000
const pendingRelaunches = new Map<string, { sessionId: string; reservedAt: number }>()
const relaunchKey = (sessionId: string, runId: string) => `${sessionId}\u0000${runId}`

/**
 * Reserve a resume or edited-script run of `runId` in its session, synchronously,
 * so two requests cannot both reach the agent. Refused while a run with that run
 * id is running there, or another request is pending (until the new run reports
 * its run id, the session closes, or the reservation expires). Returns `release`.
 */
export function reserveWorkflowRelaunch(sessionId: string, runId: string): () => void {
  const conflict = () =>
    new WorkflowRunError(409, 'run_already_active', 'This workflow run is already running or being relaunched')
  const running = getDb()
    .prepare("SELECT 1 FROM workflow_runs WHERE session_id = ? AND run_id = ? AND status = 'running' LIMIT 1")
    .get(sessionId, runId)
  if (running) throw conflict()
  const key = relaunchKey(sessionId, runId)
  const pending = pendingRelaunches.get(key)
  const reservedAt = Date.now()
  if (pending && pending.reservedAt + RELAUNCH_RESERVATION_MS > reservedAt) throw conflict()
  const reservation = { sessionId, reservedAt }
  pendingRelaunches.set(key, reservation)
  return () => {
    if (pendingRelaunches.get(key) === reservation) pendingRelaunches.delete(key)
  }
}

export function listWorkflowRuns(workspaceId: string, limit: number = WORKFLOW_LIMITS.listLimit): WorkflowRun[] {
  const rows = getDb()
    .prepare('SELECT * FROM workflow_runs WHERE workspace_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
    .all(workspaceId, Math.max(1, Math.min(limit, WORKFLOW_LIMITS.listLimit))) as Row[]
  return rows.map((row) => toPublicRun(toStored(row)))
}

export function getStoredWorkflowRun(workspaceId: string, id: string): StoredWorkflowRun {
  const row = getDb().prepare('SELECT * FROM workflow_runs WHERE id = ? AND workspace_id = ?').get(id, workspaceId) as
    | Row
    | undefined
  if (!row) throw new WorkflowRunError(404, 'not_found', `Workflow run '${id}' not found`)
  return toStored(row)
}

export function getWorkflowRun(workspaceId: string, id: string): WorkflowRun {
  return toPublicRun(getStoredWorkflowRun(workspaceId, id))
}

function interrupt(where: string, ...params: string[]): number {
  const db = getDb()
  const now = new Date().toISOString()
  const ids = db.transaction(() => {
    const found = (
      db.prepare(`SELECT id FROM workflow_runs WHERE status = 'running' ${where}`).all(...params) as { id: string }[]
    ).map((row) => row.id)
    const update = db.prepare(
      "UPDATE workflow_runs SET status = 'interrupted', updated_at = ?, ended_at = ? WHERE id = ? AND status = 'running'",
    )
    for (const id of found) update.run(now, now, id)
    return found
  })()
  for (const id of ids) broadcast(toStored(loadRow(id)))
  return ids.length
}

/** A run whose session has no live engine any more is not running. */
export function interruptWorkflowRun(id: string): number {
  return interrupt('AND id = ?', id)
}

/** Called once the session's controller has actually closed. */
export function interruptWorkflowRunsForSession(sessionId: string): number {
  for (const [key, pending] of pendingRelaunches) if (pending.sessionId === sessionId) pendingRelaunches.delete(key)
  return interrupt('AND session_id = ?', sessionId)
}

/** Startup: no engine survives a backend restart. */
export function reconcileWorkflowRuns(): number {
  return interrupt('')
}
