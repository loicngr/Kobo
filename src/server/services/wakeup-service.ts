import { assertWakeupPrompt } from '../../shared/auto-loop-types.js'
import { getDb } from '../db/index.js'
import { slugifyProjectName } from '../utils/project-slug.js'
import { isWorkspaceLifecycleBusy } from '../utils/workspace-lifecycle-guard.js'
import { resolveWorkspaceWorktreePath } from '../utils/worktree-paths.js'
import * as orchestrator from './agent/orchestrator.js'
import * as autoLoopService from './auto-loop-service.js'
import * as settingsService from './settings-service.js'
import { deferForUpdateMaintenance, isUpdateMaintenanceActive } from './update-maintenance-service.js'
import { emitEphemeral } from './websocket-service.js'

export interface PendingWakeup {
  targetAt: string
  reason?: string
}

interface PendingWakeupRow {
  workspace_id: string
  target_at: string
  retry_at: string | null
  prompt: string
  reason: string | null
  created_at: string
  agent_session_id: string | null
  delivered_at: string | null
}

const MIN_DELAY_SECONDS = 60
const MAX_DELAY_SECONDS = 21600
const ACTIVE_SESSION_RETRY_MS = 15_000
const STALE_WAKEUP_GRACE_MS = 5 * 60 * 1000
const AUTONOMOUS_LOOP_SENTINEL = '<<autonomous-loop-dynamic>>'
const AUTONOMOUS_LOOP_FALLBACK_PROMPT = 'Continue where you left off.'

/** In-memory timers — cleared on cancel/fire; rebuilt on boot via rehydrate. */
const timers = new Map<string, NodeJS.Timeout>()
let suspended = false

/** Preserve persisted wakeups while preventing delivery during teardown. */
export function suspendForShutdown(): void {
  suspended = true
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
}

/** Claim valid pending wakeups before planned downtime, without changing their requested deadline. */
export function preserveForUpdateMaintenance(): void {
  const cutoff = new Date(Date.now() - STALE_WAKEUP_GRACE_MS).toISOString()
  getDb()
    .prepare(
      `UPDATE pending_wakeups SET retry_at = target_at
       WHERE retry_at IS NULL AND julianday(target_at) >= julianday(?)
       AND workspace_id IN (
         SELECT id FROM workspaces WHERE archived_at IS NULL AND worktree_purged_at IS NULL
       )`,
    )
    .run(cutoff)
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n))
}

function rowToPending(row: PendingWakeupRow | undefined): PendingWakeup | null {
  if (!row || row.delivered_at !== null) return null
  return { targetAt: row.target_at, reason: row.reason ?? undefined }
}

/**
 * Bound retries when starting an agent or queueing an instruction throws.
 * The failure may be permanent, e.g. a session id no longer resolves. Deferring
 * because a session is *running* is a different case and stays unbounded — the
 * wakeup is meant to land once that session ends, however long it takes.
 */
const MAX_FAILED_RETRIES = 5

/** Consecutive delivery failures per workspace. In memory on purpose: a
 *  restart is a legitimate fresh attempt. */
const failedRetries = new Map<string, number>()

/** Keep a claimed wakeup durable while the session is still unavailable. */
function defer(workspaceId: string, row: PendingWakeupRow): void {
  const targetAt = new Date(Date.now() + ACTIVE_SESSION_RETRY_MS).toISOString()
  try {
    getDb().prepare('UPDATE pending_wakeups SET retry_at = ? WHERE workspace_id = ?').run(targetAt, workspaceId)
  } catch (err) {
    console.error(`[wakeup-service] persisting retry for '${workspaceId}' failed:`, err)
  }

  const timeout = setTimeout(() => fire(workspaceId), ACTIVE_SESSION_RETRY_MS)
  timeout.unref?.()
  timers.set(workspaceId, timeout)
  emitEphemeral(workspaceId, 'wakeup:scheduled', { targetAt: row.target_at, reason: row.reason ?? undefined })
}

function retryFailedDelivery(db: ReturnType<typeof getDb>, row: PendingWakeupRow, err: unknown): void {
  const workspaceId = row.workspace_id
  if (suspended || timers.has(workspaceId)) return
  const message = err instanceof Error ? err.message : String(err)
  console.error(`[wakeup-service] delivery failed for '${workspaceId}':`, message)
  const attempts = (failedRetries.get(workspaceId) ?? 0) + 1
  if (attempts > MAX_FAILED_RETRIES) {
    failedRetries.delete(workspaceId)
    db.prepare('DELETE FROM pending_wakeups WHERE workspace_id = ? AND created_at = ?').run(workspaceId, row.created_at)
    console.error(`[wakeup-service] giving up on the wakeup for '${workspaceId}' after ${attempts} failed attempts`)
    emitEphemeral(workspaceId, 'wakeup:skipped', { reason: message })
    return
  }
  failedRetries.set(workspaceId, attempts)
  defer(workspaceId, row)
}

/** Commit acceptance separately so a failed DELETE cannot replay it on restart. */
function finishDelivery(db: ReturnType<typeof getDb>, row: PendingWakeupRow): void {
  const { workspace_id: workspaceId, created_at: createdAt } = row
  if (!db.open || timers.has(workspaceId)) return
  const firstDelivery = row.delivered_at === null
  if (firstDelivery) {
    const deliveredAt = new Date().toISOString()
    try {
      const result = db
        .prepare('UPDATE pending_wakeups SET delivered_at = ? WHERE workspace_id = ? AND created_at = ?')
        .run(deliveredAt, workspaceId, createdAt)
      if (!result.changes) return
      row.delivered_at = deliveredAt
    } catch (err) {
      // Deleting this exact wakeup can still succeed even if its receipt was rejected.
      console.error(`[wakeup-service] recording delivery for '${workspaceId}' failed:`, err)
    }
  }
  try {
    const result = db
      .prepare('DELETE FROM pending_wakeups WHERE workspace_id = ? AND created_at = ?')
      .run(workspaceId, createdAt)
    if (!result.changes) return
  } catch (err) {
    console.error(`[wakeup-service] cleanup for '${workspaceId}' failed:`, err)
    if (suspended) return
    const timeout = setTimeout(() => {
      timers.delete(workspaceId)
      finishDelivery(db, row)
    }, ACTIVE_SESSION_RETRY_MS)
    timeout.unref?.()
    timers.set(workspaceId, timeout)
    if (row.delivered_at === null) return
  }
  if (firstDelivery) {
    failedRetries.delete(workspaceId)
    emitEphemeral(workspaceId, 'wakeup:fired', {})
  }
}

/** Schedule a wakeup for the given workspace. Replaces any existing pending wakeup. */
export function schedule(
  workspaceId: string,
  delaySeconds: number,
  prompt: string,
  reason: string | undefined,
  agentSessionId?: string,
): PendingWakeup {
  assertWakeupPrompt(prompt)
  const clampedSeconds = clamp(Math.floor(delaySeconds), MIN_DELAY_SECONDS, MAX_DELAY_SECONDS)
  const effectivePrompt = prompt === AUTONOMOUS_LOOP_SENTINEL ? AUTONOMOUS_LOOP_FALLBACK_PROMPT : prompt
  const targetAtIso = new Date(Date.now() + clampedSeconds * 1000).toISOString()

  // Commit before changing the live timer. A failed replacement must leave
  // the original durable wakeup and its timer intact, and fail the MCP receipt.
  const row = getDb()
    .prepare(
      `INSERT OR REPLACE INTO pending_wakeups
       (workspace_id, target_at, prompt, reason, created_at, agent_session_id, retry_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     RETURNING target_at, reason`,
    )
    .get(
      workspaceId,
      targetAtIso,
      effectivePrompt,
      reason ?? null,
      new Date().toISOString(),
      agentSessionId ?? null,
      isUpdateMaintenanceActive() ? targetAtIso : null,
    ) as {
    target_at: string
    reason: string | null
  }
  const pending: PendingWakeup = { targetAt: row.target_at, reason: row.reason ?? undefined }

  const existing = timers.get(workspaceId)
  if (existing) clearTimeout(existing)
  timers.delete(workspaceId)
  failedRetries.delete(workspaceId)
  if (!suspended) {
    const timeout = setTimeout(() => fire(workspaceId), clampedSeconds * 1000)
    timeout.unref?.()
    timers.set(workspaceId, timeout)
  }

  emitEphemeral(workspaceId, 'wakeup:scheduled', pending)
  return pending
}

/** Move a source conversation's pending check only once its handoff succeeds. */
export function transferSession(workspaceId: string, sourceSessionId: string | null, targetSessionId: string): void {
  if (!sourceSessionId) return
  getDb()
    .prepare('UPDATE pending_wakeups SET agent_session_id = ? WHERE workspace_id = ? AND agent_session_id = ?')
    .run(targetSessionId, workspaceId, sourceSessionId)
}

/** Cancel any pending wakeup for the workspace. Idempotent. */
export function cancel(
  workspaceId: string,
  reason: 'user-message' | 'stopped' | 'archived' | 'deleted' | 'manual',
): void {
  let cancelled = false
  try {
    cancelled = getDb().prepare('DELETE FROM pending_wakeups WHERE workspace_id = ?').run(workspaceId).changes > 0
  } catch (err) {
    // A manual cancellation needs a durable receipt. Lifecycle stops still clear the live timer.
    if (reason === 'manual') throw err
    console.error('[wakeup-service] cancel failed:', err)
  }
  const existing = timers.get(workspaceId)
  if (existing) clearTimeout(existing)
  timers.delete(workspaceId)
  failedRetries.delete(workspaceId)
  if (cancelled) emitEphemeral(workspaceId, 'wakeup:cancelled', { reason })
}

/** Return the current pending wakeup for a workspace, or null if none. */
export function getPending(workspaceId: string): PendingWakeup | null {
  try {
    const db = getDb()
    const row = db.prepare('SELECT * FROM pending_wakeups WHERE workspace_id = ?').get(workspaceId) as
      | PendingWakeupRow
      | undefined
    return rowToPending(row)
  } catch (err) {
    console.error('[wakeup-service] getPending failed:', err)
    return null
  }
}

/**
 * Whether a wakeup is currently scheduled for the workspace. Used to decide
 * that background work the agent left running is intentional (the wakeup will
 * resume the session to check it) and must NOT be torn down — e.g. the engine's
 * result-drain watchdog skips its abort when this is true.
 */
export function isWakeupScheduled(workspaceId: string): boolean {
  return getPending(workspaceId) !== null
}

/** Re-register persisted timers. Previously deferred work survives downtime; only never-attempted stale wakeups expire. */
export function rehydrate(): void {
  suspendForShutdown()
  suspended = false
  try {
    const db = getDb()
    const rows = db.prepare('SELECT * FROM pending_wakeups').all() as PendingWakeupRow[]
    const now = Date.now()

    for (const row of rows) {
      try {
        if (row.delivered_at !== null) {
          finishDelivery(db, row)
          continue
        }
        const target = new Date(row.retry_at ?? row.target_at).getTime()
        const delay = target - now

        if (delay > 0) {
          const timeout = setTimeout(() => fire(row.workspace_id), delay)
          timeout.unref?.()
          timers.set(row.workspace_id, timeout)
        } else if (row.retry_at != null || -delay <= STALE_WAKEUP_GRACE_MS) {
          // Admission deferred this wakeup after its deadline. Downtime does not
          // revoke the pending instruction; retry through the same admission gate.
          const timeout = setTimeout(() => fire(row.workspace_id), 0)
          timeout.unref?.()
          timers.set(row.workspace_id, timeout)
        } else {
          db.prepare('DELETE FROM pending_wakeups WHERE workspace_id = ?').run(row.workspace_id)
          console.log(
            `[wakeup-service] Skipping stale wakeup for workspace ${row.workspace_id} (late by ${Math.round(-delay / 1000)}s)`,
          )
        }
      } catch (err) {
        console.error('[wakeup-service] rehydrate row failed:', row.workspace_id, err)
      }
    }
  } catch (err) {
    console.error('[wakeup-service] rehydrate failed:', err)
  }
}

/** Internal — invoked by setTimeout. */
function fire(workspaceId: string): void {
  if (suspended) return
  const pendingTimer = timers.get(workspaceId)
  if (
    deferForUpdateMaintenance(`wakeup:${workspaceId}`, () => {
      if (timers.get(workspaceId) === pendingTimer) fire(workspaceId)
    })
  )
    return
  try {
    const db = getDb()

    const row = db.prepare('SELECT * FROM pending_wakeups WHERE workspace_id = ?').get(workspaceId) as
      | PendingWakeupRow
      | undefined

    timers.delete(workspaceId)

    if (!row) return
    if (row.delivered_at !== null) {
      finishDelivery(db, row)
      return
    }

    if (isWorkspaceLifecycleBusy(workspaceId)) {
      defer(workspaceId, row)
      return
    }

    const active = orchestrator.hasController(workspaceId)
    if (active && row.agent_session_id !== null) {
      // Claude can keep the stream open after a result while a background
      // task runs. Waiting for that controller to disappear deadlocks a
      // scheduled check on the very work it is meant to inspect.
      // A session that is still working receives the prompt like a forced
      // chat message. Delivery is asynchronous: the row is only removed once
      // the engine accepted it, and only if it was not replaced meanwhile.
      const stillThisWakeup = () =>
        !suspended &&
        !timers.has(workspaceId) &&
        !!getDb()
          .prepare('SELECT 1 FROM pending_wakeups WHERE workspace_id = ? AND created_at = ?')
          .get(workspaceId, row.created_at)
      orchestrator
        .deliverWakeupToActiveSession(workspaceId, row.prompt, row.agent_session_id)
        .catch((err) => {
          console.error(`[wakeup-service] delivery to active session failed for '${workspaceId}':`, err)
          return false
        })
        .then((delivered) => {
          if (delivered) return finishDelivery(db, row)
          if (stillThisWakeup()) defer(workspaceId, row)
        })
        .catch((err) => console.error('[wakeup-service] fire failed:', err))
      return
    }

    const wsRow = db
      .prepare(
        `SELECT project_path, working_branch, worktree_path, model, agent_permission_mode, reasoning_effort, auto_loop
           FROM workspaces WHERE id = ?`,
      )
      .get(workspaceId) as
      | {
          project_path: string
          working_branch: string
          worktree_path: string | null
          model: string
          agent_permission_mode: string | null
          reasoning_effort: string
          auto_loop: number
        }
      | undefined

    if (!wsRow) {
      emitEphemeral(workspaceId, 'wakeup:skipped', { reason: 'fire-failed' })
      return
    }

    // A continuous loop can always have a controller. Queue fresh wakeups for its next iteration.
    if (wsRow.auto_loop !== 1 && (active || !autoLoopService.canStartAutomatically(workspaceId))) {
      defer(workspaceId, row)
      return
    }
    if (wsRow.auto_loop === 1) {
      let queued: boolean
      try {
        queued = autoLoopService.queueInstruction(
          workspaceId,
          row.prompt,
          `wakeup:${row.created_at}`,
          row.agent_session_id === null ? { kind: 'wakeup', mode: 'fresh' } : undefined,
        )
      } catch (err) {
        retryFailedDelivery(db, row, err)
        return
      }
      if (queued) finishDelivery(db, row)
      else defer(workspaceId, row)
      return
    }

    const globalSettings = settingsService.getGlobalSettings()
    const projectSettings = settingsService.getProjectSettings(wsRow.project_path)
    const projectSlug = globalSettings.worktreesPrefixByProject
      ? slugifyProjectName(projectSettings?.displayName ?? '', wsRow.project_path)
      : undefined
    const worktreePath =
      wsRow.worktree_path ??
      resolveWorkspaceWorktreePath(wsRow.project_path, wsRow.working_branch, globalSettings.worktreesPath, projectSlug)
    // Narrow against the four known values; unknowns → 'bypass'.
    const stored = wsRow.agent_permission_mode
    const agentPermissionMode: 'plan' | 'bypass' | 'strict' | 'interactive' =
      stored === 'plan' || stored === 'strict' || stored === 'interactive' ? stored : 'bypass'

    try {
      orchestrator.startAgent(
        workspaceId,
        worktreePath,
        row.prompt,
        wsRow.model,
        row.agent_session_id !== null,
        agentPermissionMode,
        row.agent_session_id ?? undefined,
        wsRow.reasoning_effort,
      )
    } catch (err) {
      retryFailedDelivery(db, row, err)
      return
    }
    finishDelivery(db, row)
  } catch (err) {
    console.error('[wakeup-service] fire failed:', err)
    timers.delete(workspaceId)
  }
}
