import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: undefined as unknown as Database.Database }))
vi.mock('../server/db/index.js', () => ({ getDb: () => state.db }))
vi.mock('../server/services/websocket-service.js', () => ({ emitEphemeral: vi.fn() }))

import { initSchema } from '../server/db/schema.js'
import { emitEphemeral } from '../server/services/websocket-service.js'
import {
  getWorkflowRun,
  interruptWorkflowRunsForSession,
  listWorkflowRuns,
  reconcileWorkflowRuns,
  recordWorkflowUpdate,
  reserveWorkflowRelaunch,
} from '../server/services/workflow-run-service.js'

const agent = (index: number, extra: Record<string, unknown> = {}) => ({ index, label: `a${index}`, ...extra })

beforeEach(() => {
  state.db = new Database(':memory:')
  state.db.pragma('foreign_keys=ON')
  initSchema(state.db)
  for (const [workspace, session] of [
    ['w1', 's1'],
    ['w1', 's2'],
    ['w2', 's3'],
  ]) {
    state.db
      .prepare(`INSERT OR IGNORE INTO workspaces(id,name,project_path,source_branch,working_branch,created_at,updated_at)
      VALUES (?,?,'/tmp','main','feature','now','now')`)
      .run(workspace, workspace)
    state.db
      .prepare(`INSERT INTO agent_sessions(id,workspace_id,started_at) VALUES (?,?,'now')`)
      .run(session, workspace)
  }
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-11T10:00:00Z'))
  vi.clearAllMocks()
})
afterEach(() => {
  state.db.close()
  vi.useRealTimers()
})

describe('workflow run storage', () => {
  it('creates a run from its first update and broadcasts it ephemerally after commit', () => {
    vi.mocked(emitEphemeral).mockImplementationOnce(() => expect(state.db.inTransaction).toBe(false))
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', taskId: 'k1', name: 'review', status: 'running' })
    const [run] = listWorkflowRuns('w1')
    expect(run).toMatchObject({
      workspaceId: 'w1',
      sessionId: 's1',
      toolCallId: 't1',
      taskId: 'k1',
      name: 'review',
      status: 'running',
      phases: [],
      agents: [],
      hasScript: false,
      endedAt: null,
    })
    expect(emitEphemeral).toHaveBeenCalledWith('w1', 'workflow:run', run, 's1')
    expect(state.db.prepare('SELECT count(*) AS n FROM ws_events').get()).toEqual({ n: 0 })
  })

  it('merges later updates without reviving a terminal run', () => {
    recordWorkflowUpdate('w1', 's1', {
      toolCallId: 't1',
      status: 'running',
      snapshot: { phases: [{ index: 1, title: 'A' }], agents: [agent(1, { state: 'start' }), agent(2)] },
    })
    recordWorkflowUpdate('w1', 's1', {
      toolCallId: 't1',
      runId: 'wf_1',
      scriptPath: '/c/s.js',
      transcriptDir: '/c/t',
      snapshot: { phases: [], agents: [agent(1, { state: 'done', agentId: 'x1' })] },
      totalTokens: 50,
    })
    vi.setSystemTime(new Date('2026-12-11T10:01:00Z'))
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', status: 'completed', durationMs: 900 })
    recordWorkflowUpdate('w1', 's1', {
      toolCallId: 't1',
      status: 'running',
      snapshot: { phases: [], agents: [agent(1, { state: 'start' })] },
      totalTokens: 0,
      durationMs: 100,
    })
    const [run] = listWorkflowRuns('w1')
    expect(run).toMatchObject({
      runId: 'wf_1',
      status: 'completed',
      hasScript: true,
      totalTokens: 50,
      durationMs: 900,
      endedAt: '2026-12-11T10:01:00.000Z',
      phases: [{ index: 1, title: 'A' }],
    })
    expect(run.agents).toEqual([agent(1, { state: 'done', agentId: 'x1' }), agent(2)])
  })

  it('links a resumed run to the latest run with the same Claude run id in the session', () => {
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', runId: 'wf_1', status: 'stopped' })
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', resumeFromRunId: 'wf_1', status: 'running' })
    const resumed = listWorkflowRuns('w1').find((run) => run.toolCallId === 't2')
    const original = listWorkflowRuns('w1').find((run) => run.toolCallId === 't1')
    expect(resumed?.resumedFromId).toBe(original?.id)
  })

  it('releases a relaunch when the task ends before its launch result arrives', () => {
    const runId = 'wf_fast'
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', runId, status: 'stopped' })
    reserveWorkflowRelaunch('s1', runId)
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', resumeFromRunId: runId, status: 'running' })
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', status: 'failed' })
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', runId, scriptPath: '/c/s.js' })
    expect(listWorkflowRuns('w1')[0]).toMatchObject({ runId, status: 'failed', hasScript: true })
    const release = reserveWorkflowRelaunch('s1', runId)
    // Replayed events from this attempt must not unlock the next one.
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', runId })
    expect(() => reserveWorkflowRelaunch('s1', runId)).toThrow(expect.objectContaining({ code: 'run_already_active' }))
    release()
  })

  it('keeps a newer reservation when an expired relaunch first reports its run id', () => {
    const runId = 'wf_late'
    reserveWorkflowRelaunch('s1', runId)
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', resumeFromRunId: runId, status: 'failed' })
    vi.advanceTimersByTime(181_000)
    const release = reserveWorkflowRelaunch('s1', runId)
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', runId })
    expect(listWorkflowRuns('w1')[0]).toMatchObject({ runId, status: 'failed' })
    expect(() => reserveWorkflowRelaunch('s1', runId)).toThrow(expect.objectContaining({ code: 'run_already_active' }))
    release()
  })

  it('interrupts only the running runs of a closed session, and every running run at startup', () => {
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', status: 'running' })
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', status: 'completed' })
    recordWorkflowUpdate('w1', 's2', { toolCallId: 't3', status: 'running' })
    recordWorkflowUpdate('w2', 's3', { toolCallId: 't4', status: 'running' })
    vi.clearAllMocks()
    expect(interruptWorkflowRunsForSession('s1')).toBe(1)
    expect(emitEphemeral).toHaveBeenCalledTimes(1)
    const status = () => Object.fromEntries(listWorkflowRuns('w1').map((run) => [run.toolCallId, run.status]))
    expect(status()).toEqual({ t1: 'interrupted', t2: 'completed', t3: 'running' })
    expect(reconcileWorkflowRuns()).toBe(2)
    expect(status().t3).toBe('interrupted')
    expect(listWorkflowRuns('w2')[0].status).toBe('interrupted')
  })

  it('lists newest first within the workspace and scopes detail reads', () => {
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', status: 'running' })
    vi.setSystemTime(new Date('2026-12-11T10:05:00Z'))
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't2', status: 'running' })
    recordWorkflowUpdate('w2', 's3', { toolCallId: 't3', status: 'running' })
    const runs = listWorkflowRuns('w1')
    expect(runs.map((run) => run.toolCallId)).toEqual(['t2', 't1'])
    expect(getWorkflowRun('w1', runs[0].id).toolCallId).toBe('t2')
    expect(() => getWorkflowRun('w2', runs[0].id)).toThrow(/not found/)
  })

  it('refuses a second relaunch of a run id that is reserved or running in the session', () => {
    const conflict = expect.objectContaining({ status: 409, code: 'run_already_active' })
    const release = reserveWorkflowRelaunch('s1', 'wf_1')
    // Two concurrent requests, before either run row exists.
    expect(() => reserveWorkflowRelaunch('s1', 'wf_1')).toThrow(conflict)
    expect(() => reserveWorkflowRelaunch('s2', 'wf_1')).not.toThrow()
    release()
    const releaseAgain = reserveWorkflowRelaunch('s1', 'wf_1')
    // The relaunched run appears: the running row now holds the run id.
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't9', runId: 'wf_1', status: 'running' })
    releaseAgain()
    expect(() => reserveWorkflowRelaunch('s1', 'wf_1')).toThrow(conflict)
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't9', status: 'stopped' })
    reserveWorkflowRelaunch('s1', 'wf_1')
    // A request the agent never acts on stops blocking after a while, or when the session closes.
    vi.advanceTimersByTime(3 * 60_000 + 1)
    reserveWorkflowRelaunch('s1', 'wf_1')
    interruptWorkflowRunsForSession('s1')
    expect(() => reserveWorkflowRelaunch('s1', 'wf_1')).not.toThrow()
  })

  it('cascades with workspace deletion', () => {
    recordWorkflowUpdate('w1', 's1', { toolCallId: 't1', status: 'running' })
    state.db.prepare("DELETE FROM workspaces WHERE id='w1'").run()
    expect(state.db.prepare('SELECT count(*) AS n FROM workflow_runs').get()).toEqual({ n: 0 })
  })
})

it('reads the in-flight agent state "progress" as running', async () => {
  const { parseWorkflowProgress } = await import('../shared/workflow-runs.js')
  const snapshot = parseWorkflowProgress([{ type: 'workflow_agent', index: 1, state: 'progress' }])
  expect(snapshot?.agents[0]?.state).toBe('start')
})
