import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initSchema } from '../server/db/schema.js'
import type { AgentEvent } from '../server/services/agent/engines/types.js'
import { DEFAULT_MEMORY_LIMITS } from '../shared/memory-limits.js'

vi.mock('../server/services/websocket-service.js', () => ({
  emit: vi.fn(),
  emitEphemeral: vi.fn(),
}))

vi.mock('../server/services/agent/event-router.js', () => ({
  routeEvent: vi.fn(),
}))

vi.mock('../server/services/auto-loop-service.js', () => ({
  onSessionEnded: vi.fn(),
  resumeWaitingWorkspaces: vi.fn(),
  disable: vi.fn(),
  forgetAutoLoopState: vi.fn(),
  rehydrate: vi.fn(),
  onQuotaBackoffExpired: vi.fn(),
  getStatus: vi.fn(() => ({ auto_loop: false, auto_loop_ready: false, no_progress_streak: 0 })),
}))

vi.mock('../server/services/lifecycle-hook-service.js', () => ({
  onSessionEnded: vi.fn(async () => {}),
}))

vi.mock('../server/services/cleanup-script-service.js', () => ({
  onSessionEnded: vi.fn(),
  onAutoLoopCompleted: vi.fn(),
}))

vi.mock('../server/services/usage/poller.js', () => ({
  refreshNow: vi.fn().mockResolvedValue(null),
}))

vi.mock('../server/services/settings-service.js', () => ({
  getMemoryLimits: () => ({ ...DEFAULT_MEMORY_LIMITS }),
  getGlobalSettings: () => ({ autoLoopMaxRetries: 5 }),
  getEffectiveSettings: () => ({
    model: 'claude-opus-4-7',
    dangerouslySkipPermissions: true,
    prPromptTemplate: '',
    gitConventions: '',
    sourceBranch: 'develop',
    devServer: null,
    setupScript: '',
    notionStatusProperty: '',
    notionInProgressStatus: '',
  }),
}))

let tmpDir: string
let dbPath: string

async function resetDb() {
  const { closeDb } = await import('../server/db/index.js')
  closeDb()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-orch-autoloop-'))
  dbPath = path.join(tmpDir, 'test.db')
  const db = new Database(dbPath)
  db.pragma('journal_mode=WAL')
  db.pragma('foreign_keys=ON')
  initSchema(db)
  db.close()
}

async function setWorkspaceExecuting(workspaceId: string): Promise<void> {
  const { updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
  updateWorkspaceStatus(workspaceId, 'brainstorming')
  updateWorkspaceStatus(workspaceId, 'executing')
}

// Two macrotask ticks: every microtask queued in between is drained. Needed
// because startAgent now chains engine.start behind the previous controller's
// stop (F14), which spans several microtask turns.
async function flushControllerStart(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('orchestrator auto-loop integration', () => {
  let wsId: string

  beforeEach(async () => {
    await resetDb()
    const { getDb } = await import('../server/db/index.js')
    getDb(dbPath)
    const { createWorkspace, createTask, updateTaskStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'w',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    wsId = ws.id
    // 2 tasks, 1 done → baseline 1
    const t1 = createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
    createTask(wsId, { title: 't2', isAcceptanceCriterion: false, sortOrder: 1 })
    updateTaskStatus(t1.id, 'done')
    vi.clearAllMocks()
  })

  afterEach(async () => {
    const { closeDb } = await import('../server/db/index.js')
    closeDb()
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('session:started snapshots done-count, session:ended computes delta', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    await setWorkspaceExecuting(wsId)

    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'session:started',
      engineSessionId: 'eng-1',
    })

    // Mark task 2 done during the session
    const { listTasks, updateTaskStatus } = await import('../server/services/workspace-service.js')
    const t2 = listTasks(wsId).find((t) => t.title === 't2')
    if (!t2) throw new Error('test setup')
    updateTaskStatus(t2.id, 'done')

    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'session:ended',
      reason: 'completed',
      exitCode: 0,
    })

    expect(autoLoop.onSessionEnded).toHaveBeenCalledWith(wsId, 'completed', 1, false, 'sess-1')
  })

  it('session:ended without prior session:started falls back to delta=0', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    await setWorkspaceExecuting(wsId)

    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'session:ended',
      reason: 'completed',
      exitCode: 0,
    })

    expect(autoLoop.onSessionEnded).toHaveBeenCalledWith(wsId, 'completed', 0, false, 'sess-1')
  })

  it('uses the persisted baseline when session:started was lost during a restart', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const { listTasks, updateTaskStatus } = await import('../server/services/workspace-service.js')
    await setWorkspaceExecuting(wsId)

    const db = getDb()
    const baseline = JSON.stringify({
      doneCount: 1,
      stateSignature: JSON.stringify(
        db.prepare('SELECT id, status, updated_at FROM tasks WHERE workspace_id = ? ORDER BY id').all(wsId),
      ),
    })
    db.prepare(
      `INSERT INTO agent_sessions (id, workspace_id, status, started_at, task_progress_baseline)
       VALUES (?, ?, 'running', ?, ?)`,
    ).run('persisted-session', wsId, new Date().toISOString(), baseline)

    const pending = listTasks(wsId).find((task) => task.title === 't2')
    if (!pending) throw new Error('test setup')
    updateTaskStatus(pending.id, 'done')

    orch.__test__.handleEvent(wsId, 'persisted-session', {
      kind: 'session:ended',
      reason: 'completed',
      exitCode: 0,
    })

    expect(autoLoop.onSessionEnded).toHaveBeenCalledWith(wsId, 'completed', 1, false, 'persisted-session')
    expect(
      db.prepare('SELECT task_progress_baseline FROM agent_sessions WHERE id = ?').get('persisted-session'),
    ).toEqual({ task_progress_baseline: null })
  })

  it('routes a watchdog end through the bounded backoff instead of auto-loop stall tracking', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const quotaBackoff = await import('../server/services/quota-backoff-service.js')
    await setWorkspaceExecuting(wsId)
    const db = getDb()
    db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)

    orch.__test__.handleEvent(wsId, 'watchdog-session', {
      kind: 'session:ended',
      reason: 'watchdog',
      exitCode: null,
    })
    await Promise.resolve()

    expect(autoLoop.onSessionEnded).not.toHaveBeenCalled()
    expect(db.prepare('SELECT status FROM workspaces WHERE id = ?').get(wsId)).toEqual({ status: 'quota' })
    expect(quotaBackoff.getPending(wsId)).toMatchObject({ workspaceId: wsId, source: 'fallback_ladder', retryCount: 1 })
  })

  it('transitions a manual workspace to idle on a watchdog end without arming a backoff', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const { getDb } = await import('../server/db/index.js')
    const quotaBackoff = await import('../server/services/quota-backoff-service.js')
    await setWorkspaceExecuting(wsId)
    const db = getDb()
    // Precondition: this is a manual workspace (auto_loop off is the default).
    expect(db.prepare('SELECT auto_loop FROM workspaces WHERE id = ?').get(wsId)).toEqual({ auto_loop: 0 })

    orch.__test__.handleEvent(wsId, 'watchdog-session', {
      kind: 'session:ended',
      reason: 'watchdog',
      exitCode: null,
    })
    await Promise.resolve()

    expect(db.prepare('SELECT status FROM workspaces WHERE id = ?').get(wsId)).toEqual({ status: 'idle' })
    expect(quotaBackoff.getPending(wsId)).toBeNull()
  })

  it('forgetTasksDoneSnapshot clears every session snapshot for the workspace', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    await setWorkspaceExecuting(wsId)
    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'session:started',
      engineSessionId: 'eng-1',
    })
    orch.__test__.handleEvent(wsId, 'sess-2', {
      kind: 'session:started',
      engineSessionId: 'eng-2',
    })
    orch.forgetTasksDoneSnapshot(wsId)
    const { listTasks, updateTaskStatus } = await import('../server/services/workspace-service.js')
    const secondTask = listTasks(wsId).find((task) => task.title === 't2')
    if (!secondTask) throw new Error('test setup')
    updateTaskStatus(secondTask.id, 'done')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'session:ended',
      reason: 'completed',
      exitCode: 0,
    })
    orch.__test__.handleEvent(wsId, 'sess-2', {
      kind: 'session:ended',
      reason: 'completed',
      exitCode: 0,
    })
    expect(autoLoop.onSessionEnded).toHaveBeenNthCalledWith(1, wsId, 'completed', 0, false, 'sess-1')
    expect(autoLoop.onSessionEnded).toHaveBeenNthCalledWith(2, wsId, 'completed', 0, false, 'sess-2')
  })

  // Regression for C1: the internal cleanup that removes the controller from
  // the map must run BEFORE autoLoopService.onSessionEnded, otherwise the
  // auto-loop's spawnNextIteration sees a still-populated controller map and
  // startAgent throws. Previous implementation tests hid the bug because they
  // mocked hasController. Here we test the ORDER explicitly.
  it('calls internal onSessionEnded (controller cleanup) BEFORE autoLoopService.onSessionEnded', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    await setWorkspaceExecuting(wsId)

    // Track call order between the UPDATE on agent_sessions (done by internal
    // onSessionEnded) and autoLoopService.onSessionEnded.
    const callOrder: string[] = []
    ;(autoLoop.onSessionEnded as ReturnType<typeof vi.fn>).mockImplementation(() => {
      callOrder.push('autoLoopService.onSessionEnded')
    })

    // Spy on the DB update that internal onSessionEnded does — use a Proxy
    // around getDb to record when the `UPDATE agent_sessions SET status` runs.
    const { getDb } = await import('../server/db/index.js')
    const db = getDb()
    const originalPrepare = db.prepare.bind(db)
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('UPDATE agent_sessions SET status')) {
        callOrder.push('internal.onSessionEnded')
      }
      return originalPrepare(sql)
    })

    try {
      orch.__test__.handleEvent(wsId, 'sess-1', {
        kind: 'session:started',
        engineSessionId: 'eng-1',
      })
      orch.__test__.handleEvent(wsId, 'sess-1', {
        kind: 'session:ended',
        reason: 'completed',
        exitCode: 0,
      })

      expect(callOrder).toEqual(['internal.onSessionEnded', 'autoLoopService.onSessionEnded'])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps held messages away from a reviewer', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    const engine = {
      id: 'claude-code',
      displayName: 'Mock',
      capabilities: {
        models: [],
        permissionModes: [],
        supportsResume: true,
        supportsMcp: true,
        supportsSkills: false,
        supportsReadOnly: true,
      },
      async start() {
        return { pid: 1, sendMessage() {}, interrupt() {}, async stop() {}, resolvePendingUserInput: () => false }
      },
    }
    _registerEngineForTest(engine as never)
    const store = await import('../server/services/workspace-message-queue-store.js')
    store.insertQueuedMessage({ id: 'waiting', workspaceId: wsId, content: 'hello' })
    store.holdQueuedMessages(wsId)
    const review = { mcpEnv: { KOBO_REVIEW_ONLY: '1' } }
    orch.startAgent(wsId, '/tmp/p', 'review', undefined, false, 'plan', undefined, undefined, undefined, review)
    await flushControllerStart()
    expect(orch.canReceiveQueuedMessage(wsId)).toBe(true)
    expect(store.nextQueuedMessage(wsId)).toBeUndefined()
    await orch.stopAgentAndWait(wsId, undefined, 'replacement')
    orch.startAgent(wsId, '/tmp/p', 'work')
    await flushControllerStart()
    await vi.waitFor(() => expect(store.nextQueuedMessage(wsId)).toMatchObject({ id: 'waiting' }))
  })

  it('isolates a replacement lifecycle from the stopped controller late session:ended', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const eventRouter = await import('../server/services/agent/event-router.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const cleanupScript = await import('../server/services/cleanup-script-service.js')
    const quotaBackoff = await import('../server/services/quota-backoff-service.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    const { getWorkspace, listTasks, updateTaskStatus } = await import('../server/services/workspace-service.js')
    await setWorkspaceExecuting(wsId)

    const emitters: Array<(event: AgentEvent) => void> = []
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_options, onEvent) {
        emitters.push(onEvent)
        return {
          pid: emitters.length,
          engineSessionId: `engine-${emitters.length}`,
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })

    const first = orch.startAgent(wsId, '/tmp/p', 'first')
    await flushControllerStart()
    emitters[0]?.({ kind: 'session:started', engineSessionId: 'engine-1' })
    const { insertQueuedMessage, nextQueuedMessage } = await import(
      '../server/services/workspace-message-queue-store.js'
    )
    insertQueuedMessage({ id: 'waiting', workspaceId: wsId, content: 'hello' })
    await orch.stopAgentAndWait(wsId, undefined, 'replacement')
    expect(nextQueuedMessage(wsId)).toBeDefined()
    await orch.stopAgentAndWait(wsId)
    // Held: a message from another workspace never undoes the user's stop.
    expect(nextQueuedMessage(wsId)).toBeUndefined()

    const replacement = orch.startAgent(wsId, '/tmp/p', 'replacement')
    await flushControllerStart()
    await vi.waitFor(() => expect(nextQueuedMessage(wsId)).toMatchObject({ id: 'waiting' }))
    emitters[1]?.({ kind: 'session:started', engineSessionId: 'engine-2' })
    emitters[1]?.({
      kind: 'error',
      category: 'resume_failed',
      message: 'replacement resume failed',
    })
    const secondTask = listTasks(wsId).find((task) => task.title === 't2')
    if (!secondTask) throw new Error('test setup')
    updateTaskStatus(secondTask.id, 'done')

    orch._getRetryCounts().set(wsId, 2)
    quotaBackoff.arm(wsId, 60_000, { resetsAt: null, source: 'fallback_ladder', reason: 'quota', retryCount: 1 })
    vi.clearAllMocks()

    emitters[0]?.({ kind: 'session:started', engineSessionId: 'late-engine-1' })
    emitters[0]?.({ kind: 'session:ended', reason: 'killed', exitCode: null })

    expect(eventRouter.routeEvent).toHaveBeenCalledOnce()
    expect(eventRouter.routeEvent).toHaveBeenCalledWith(wsId, first.agentSessionId, {
      kind: 'session:ended',
      reason: 'killed',
      exitCode: null,
      superseded: true,
    })
    expect(orch._getControllers().get(wsId)?.agentSessionId).toBe(replacement.agentSessionId)
    expect(getWorkspace(wsId)).toMatchObject({ status: 'executing', hasUnread: false })
    expect(orch._getRetryCounts().get(wsId)).toBe(2)
    expect(quotaBackoff.getPending(wsId)).not.toBeNull()
    expect(autoLoop.onSessionEnded).not.toHaveBeenCalled()
    expect(autoLoop.disable).not.toHaveBeenCalled()
    expect(cleanupScript.onSessionEnded).not.toHaveBeenCalled()

    emitters[1]?.({ kind: 'session:ended', reason: 'error', exitCode: 1 })

    expect(autoLoop.onSessionEnded).toHaveBeenCalledOnce()
    expect(autoLoop.onSessionEnded).toHaveBeenCalledWith(wsId, 'completed', 1, false, replacement.agentSessionId)
    expect(cleanupScript.onSessionEnded).toHaveBeenCalledOnce()
    const rows = (await import('../server/db/index.js'))
      .getDb()
      .prepare('SELECT id, status FROM agent_sessions WHERE id IN (?, ?) ORDER BY id')
      .all(first.agentSessionId, replacement.agentSessionId) as Array<{ id: string; status: string }>
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: first.agentSessionId, status: 'error' },
        { id: replacement.agentSessionId, status: 'error' },
      ]),
    )
  })

  it('ignores a superseded end when the replacement resumes the same session row', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const cleanupScript = await import('../server/services/cleanup-script-service.js')
    const { getDb } = await import('../server/db/index.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    await setWorkspaceExecuting(wsId)

    const emitters: Array<(event: AgentEvent) => void> = []
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_options, onEvent) {
        emitters.push(onEvent)
        return {
          pid: emitters.length,
          engineSessionId: 'engine-shared',
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })

    const first = orch.startAgent(wsId, '/tmp/p', 'first')
    await flushControllerStart()
    emitters[0]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    await orch.stopAgentAndWait(wsId)

    const replacement = orch.startAgent(wsId, '/tmp/p', 'replacement', undefined, true, 'bypass', first.agentSessionId)
    await flushControllerStart()
    emitters[1]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    emitters[1]?.({
      kind: 'session:user-input-requested',
      requestKind: 'question',
      toolCallId: 'replacement-question',
      toolName: 'AskUserQuestion',
      payload: { question: 'Still active?' },
    })
    expect(orch.canReceiveQueuedMessage(wsId)).toBe(false)

    expect(replacement.agentSessionId).toBe(first.agentSessionId)
    expect(orch._getPendingQueue().get(wsId)).toHaveLength(1)
    expect(
      getDb().prepare('SELECT status, ended_at FROM agent_sessions WHERE id = ?').get(first.agentSessionId),
    ).toEqual({
      status: 'running',
      ended_at: null,
    })
    vi.clearAllMocks()

    emitters[0]?.({ kind: 'session:ended', reason: 'killed', exitCode: null })

    expect(orch._getControllers().get(wsId)).toBeDefined()
    expect(orch._getPendingQueue().get(wsId)).toHaveLength(1)
    expect(
      getDb().prepare('SELECT status, ended_at FROM agent_sessions WHERE id = ?').get(first.agentSessionId),
    ).toEqual({
      status: 'running',
      ended_at: null,
    })
    expect(autoLoop.onSessionEnded).not.toHaveBeenCalled()
    expect(cleanupScript.onSessionEnded).not.toHaveBeenCalled()
  })

  it('keeps a resumed session finalized when its predecessor ends even later', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const eventRouter = await import('../server/services/agent/event-router.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const cleanupScript = await import('../server/services/cleanup-script-service.js')
    const { getDb } = await import('../server/db/index.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    await setWorkspaceExecuting(wsId)

    const emitters: Array<(event: AgentEvent) => void> = []
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_options, onEvent) {
        emitters.push(onEvent)
        return {
          pid: emitters.length,
          engineSessionId: 'engine-shared',
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })

    const first = orch.startAgent(wsId, '/tmp/p', 'first')
    await flushControllerStart()
    emitters[0]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    await orch.stopAgentAndWait(wsId)

    const replacement = orch.startAgent(wsId, '/tmp/p', 'replacement', undefined, true, 'bypass', first.agentSessionId)
    await flushControllerStart()
    emitters[1]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    emitters[1]?.({ kind: 'session:ended', reason: 'completed', exitCode: 0 })

    expect(replacement.agentSessionId).toBe(first.agentSessionId)
    const finalized = getDb()
      .prepare('SELECT status, ended_at FROM agent_sessions WHERE id = ?')
      .get(first.agentSessionId) as { status: string; ended_at: string | null }
    expect(finalized.status).toBe('completed')
    expect(finalized.ended_at).not.toBeNull()
    vi.clearAllMocks()

    emitters[0]?.({ kind: 'session:ended', reason: 'killed', exitCode: null })

    expect(
      getDb().prepare('SELECT status, ended_at FROM agent_sessions WHERE id = ?').get(first.agentSessionId),
    ).toEqual(finalized)
    expect(eventRouter.routeEvent).toHaveBeenCalledWith(wsId, first.agentSessionId, {
      kind: 'session:ended',
      reason: 'killed',
      exitCode: null,
      superseded: true,
    })
    expect(autoLoop.onSessionEnded).not.toHaveBeenCalled()
    expect(cleanupScript.onSessionEnded).not.toHaveBeenCalled()
  })

  it('releases lifecycle ownership across three generations of the same session row', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    await setWorkspaceExecuting(wsId)

    const emitters: Array<(event: AgentEvent) => void> = []
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_options, onEvent) {
        emitters.push(onEvent)
        return {
          pid: emitters.length,
          engineSessionId: 'engine-shared',
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })

    const first = orch.startAgent(wsId, '/tmp/p', 'first')
    await flushControllerStart()
    emitters[0]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    await orch.stopAgentAndWait(wsId)

    const second = orch.startAgent(wsId, '/tmp/p', 'second', undefined, true, 'bypass', first.agentSessionId)
    await flushControllerStart()
    emitters[1]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    emitters[1]?.({ kind: 'session:ended', reason: 'completed', exitCode: 0 })

    const third = orch.startAgent(wsId, '/tmp/p', 'third', undefined, true, 'bypass', first.agentSessionId)
    await flushControllerStart()
    emitters[2]?.({ kind: 'session:started', engineSessionId: 'engine-shared' })
    expect(second.agentSessionId).toBe(first.agentSessionId)
    expect(third.agentSessionId).toBe(first.agentSessionId)
    expect(orch.__test__.getSessionLifecycleOwnerCount(wsId)).toBe(1)

    emitters[0]?.({ kind: 'session:ended', reason: 'killed', exitCode: null })
    expect(orch.__test__.getSessionLifecycleOwnerCount(wsId)).toBe(1)

    emitters[2]?.({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    expect(orch.__test__.getSessionLifecycleOwnerCount(wsId)).toBe(0)
  })

  it('finalizes a manually stopped session without advancing auto-loop or running cleanup', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const eventRouter = await import('../server/services/agent/event-router.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const cleanupScript = await import('../server/services/cleanup-script-service.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    await setWorkspaceExecuting(wsId)

    let emitEvent: (event: AgentEvent) => void = () => {}
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_options, onEvent) {
        emitEvent = onEvent
        return {
          pid: 1,
          engineSessionId: 'manual-stop-engine',
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })

    const session = orch.startAgent(wsId, '/tmp/p', 'manual stop')
    await flushControllerStart()
    emitEvent({ kind: 'session:started', engineSessionId: 'manual-stop-engine' })
    orch._getRetryCounts().set(wsId, 2)
    const stopFinished = orch.stopAgentAndWait(wsId)
    vi.clearAllMocks()

    emitEvent({ kind: 'session:started', engineSessionId: 'late-manual-stop-engine' })
    emitEvent({ kind: 'session:ended', reason: 'killed', exitCode: null })

    // stopAgent no longer disowns the controller synchronously (D1): it stays
    // the registered, `stopping` controller for the workspace until its
    // engine.stop() promise actually resolves. Events it emits during that
    // window therefore aren't stale by ownership — both the late
    // session:started and the terminal session:ended are routed.
    expect(eventRouter.routeEvent).toHaveBeenCalledTimes(2)
    expect(eventRouter.routeEvent).toHaveBeenNthCalledWith(1, wsId, session.agentSessionId, {
      kind: 'session:started',
      engineSessionId: 'late-manual-stop-engine',
    })
    expect(eventRouter.routeEvent).toHaveBeenNthCalledWith(2, wsId, session.agentSessionId, {
      kind: 'session:ended',
      reason: 'killed',
      exitCode: null,
    })
    expect(orch._getControllers().has(wsId)).toBe(true)
    await stopFinished
    expect(orch._getControllers().has(wsId)).toBe(false)
    expect(orch._getRetryCounts().has(wsId)).toBe(false)
    expect(autoLoop.onSessionEnded).not.toHaveBeenCalled()
    expect(cleanupScript.onSessionEnded).not.toHaveBeenCalled()
    const row = (await import('../server/db/index.js'))
      .getDb()
      .prepare('SELECT status, ended_at FROM agent_sessions WHERE id = ?')
      .get(session.agentSessionId) as { status: string; ended_at: string | null }
    expect(row.status).toBe('error')
    expect(row.ended_at).not.toBeNull()
  })

  it('runs the session-ended hook once when the watchdog finds the engine dead, not again on its late end', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const hooks = await import('../server/services/lifecycle-hook-service.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    await setWorkspaceExecuting(wsId)
    let alive = true
    let emitter: ((ev: AgentEvent) => void) | undefined
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [{ id: 'auto', label: 'Auto' }],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_opts, onEvent) {
        emitter = onEvent
        return {
          pid: undefined,
          engineSessionId: undefined,
          isAlive: () => alive,
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })
    orch.startAgent(wsId, '/tmp/p', 'first')
    await flushControllerStart()
    vi.mocked(hooks.onSessionEnded).mockClear()

    // The engine dies without ever reporting its end. This is the case a
    // notification hook exists for, and it used to be the one it missed.
    alive = false
    orch._runWatchdogForTest()

    expect(hooks.onSessionEnded).toHaveBeenCalledTimes(1)
    expect(hooks.onSessionEnded).toHaveBeenCalledWith(wsId, expect.objectContaining({ reason: 'error' }))

    // Its drain watchdog eventually reports a late end anyway: same session,
    // so no second hook.
    emitter?.({ kind: 'session:ended', reason: 'watchdog', exitCode: null })
    expect(hooks.onSessionEnded).toHaveBeenCalledTimes(1)
  })

  it('ignores a late watchdog end from a controller evicted without stop() instead of quota-ing the live one', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const { _registerEngineForTest } = await import('../server/services/agent/engines/registry.js')
    const { getDb } = await import('../server/db/index.js')
    const db = getDb()
    await setWorkspaceExecuting(wsId)
    db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)

    // isAlive() is controlled per-engine-instance via this array so the
    // watchdog sweep below can flip the FIRST engine to "dead" without
    // affecting the second.
    const aliveFlags: boolean[] = []
    const emitters: Array<(ev: AgentEvent) => void> = []
    _registerEngineForTest({
      id: 'claude-code',
      displayName: 'Claude Code',
      capabilities: {
        models: [{ id: 'auto', label: 'Auto' }],
        permissionModes: ['bypass'],
        supportsResume: true,
        supportsMcp: true,
        supportsLiveSteering: true,
        supportsReadOnly: true,
        supportsSkills: true,
        supportsSubagents: false,
        supportsQuotaStatus: false,
      },
      async start(_opts, onEvent) {
        const index = emitters.length
        aliveFlags[index] = true
        emitters.push(onEvent)
        return {
          pid: undefined,
          engineSessionId: undefined,
          isAlive: () => aliveFlags[index],
          sendMessage() {},
          interrupt() {},
          async stop() {},
          resolvePendingUserInput: () => false,
        }
      },
    })

    orch.startAgent(wsId, '/tmp/p', 'first')
    await flushControllerStart()

    // Unlike startAgent's own zombie-eviction path (which always calls
    // ctrl.stop() first), `runWatchdog`'s dead-engine branch
    // (orchestrator.ts ~317-349) deletes the controller from the map
    // directly and forces the workspace to `error` WITHOUT ever calling
    // stop() on it. The evicted controller's own `.status` therefore stays
    // 'running' forever — sourceControllerIsStopping will be false for any
    // event it emits later.
    aliveFlags[0] = false
    orch._runWatchdogForTest()
    expect(orch._getControllers().get(wsId)).toBeUndefined()
    expect(db.prepare('SELECT status FROM workspaces WHERE id = ?').get(wsId)).toEqual({ status: 'quota' })

    // A genuinely new session starts with a FRESH agentSessionId (no
    // resume), so the lifecycle-ownership bookkeeping — keyed by
    // agentSessionId, only populated on id reuse — never marks the first
    // controller as superseded either.
    orch.startAgent(wsId, '/tmp/p', 'second')
    await flushControllerStart()
    // The replacement reports session:started, bouncing the workspace back
    // from the terminal `error` state into `executing` — same as a real
    // resume would.
    emitters[1]?.({ kind: 'session:started', engineSessionId: 'engine-2' })
    expect(db.prepare('SELECT status FROM workspaces WHERE id = ?').get(wsId)).toEqual({ status: 'executing' })

    // The FIRST engine's own drain watchdog finally fires, reporting its end
    // through the callback captured when IT started — still bound to the
    // evicted-but-never-stopped controller.
    emitters[0]?.({ kind: 'session:ended', reason: 'watchdog', exitCode: null })
    await Promise.resolve()

    expect(db.prepare('SELECT status FROM workspaces WHERE id = ?').get(wsId)).not.toEqual({ status: 'quota' })
  })
})

describe('handleQuota auto-loop timer', () => {
  let wsId: string

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-23T10:00:00Z'))
    await resetDb()
    const { getDb } = await import('../server/db/index.js')
    getDb(dbPath)
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'quota-ws',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    wsId = ws.id
    vi.clearAllMocks()
  })

  afterEach(async () => {
    vi.useRealTimers()
    const { closeDb } = await import('../server/db/index.js')
    closeDb()
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('calls onQuotaBackoffExpired when the backoff timer fires (auto_loop enabled)', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const db = getDb()

    db.prepare("UPDATE workspaces SET auto_loop = 1, status = 'quota' WHERE id = ?").run(wsId)
    orch.forgetRateLimitInfo(wsId)

    await orch.__test__.handleQuota(wsId)
    vi.advanceTimersByTime(15 * 60 * 1000 + 1000)

    expect(autoLoop.onQuotaBackoffExpired).toHaveBeenCalledWith(wsId, expect.objectContaining({ retryCount: 1 }))
  })

  it('calls onQuotaBackoffExpired when the backoff timer fires (auto_loop disabled — service no-ops)', async () => {
    // Under the new design, orchestrator hands off uniformly to
    // quotaBackoffService → auto-loop-service. The latter is responsible for
    // checking `auto_loop=1` and no-op'ing for non-auto-loop workspaces. From
    // the orchestrator's perspective the call always lands.
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const db = getDb()

    db.prepare("UPDATE workspaces SET auto_loop = 0, status = 'quota' WHERE id = ?").run(wsId)
    orch.forgetRateLimitInfo(wsId)

    await orch.__test__.handleQuota(wsId)
    vi.advanceTimersByTime(15 * 60 * 1000 + 1000)

    expect(autoLoop.onQuotaBackoffExpired).toHaveBeenCalledWith(wsId, expect.objectContaining({ retryCount: 1 }))
  })
})

describe('resume_failed error handling', () => {
  let wsId: string

  beforeEach(async () => {
    await resetDb()
    const { getDb } = await import('../server/db/index.js')
    getDb(dbPath)
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'rf-ws',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    wsId = ws.id
    vi.clearAllMocks()
  })

  afterEach(async () => {
    const { closeDb } = await import('../server/db/index.js')
    closeDb()
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('passes reason=completed to autoLoopService.onSessionEnded after resume_failed (not error)', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const autoLoop = await import('../server/services/auto-loop-service.js')
    await setWorkspaceExecuting(wsId)

    orch.__test__.handleEvent(wsId, 'sess-1', { kind: 'session:started', engineSessionId: 'stale-123' })
    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'error',
      category: 'resume_failed',
      message: 'No conversation found with session ID: stale-123',
    })
    orch.__test__.handleEvent(wsId, 'sess-1', { kind: 'session:ended', reason: 'error', exitCode: 1 })

    expect(autoLoop.onSessionEnded).toHaveBeenCalledWith(wsId, 'completed', expect.any(Number), false, 'sess-1')
  })

  it('sets workspace status to completed (not error) after resume_failed', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const { getWorkspace } = await import('../server/services/workspace-service.js')

    // Put workspace in executing first so the completed transition is valid
    const db = (await import('../server/db/index.js')).getDb()
    db.prepare("UPDATE workspaces SET status = 'executing' WHERE id = ?").run(wsId)

    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'error',
      category: 'resume_failed',
      message: 'No conversation found with session ID: stale-123',
    })
    orch.__test__.handleEvent(wsId, 'sess-1', { kind: 'session:ended', reason: 'error', exitCode: 1 })

    const ws = getWorkspace(wsId)
    expect(ws?.status).toBe('completed')
  })

  it('clears only the failed session conversation and preserves other sessions', async () => {
    const orch = await import('../server/services/agent/orchestrator.js')
    const db = (await import('../server/db/index.js')).getDb()
    await setWorkspaceExecuting(wsId)

    // A failed resume says nothing about the validity of another conversation.
    db.prepare(
      "INSERT INTO agent_sessions (id, workspace_id, pid, status, engine_session_id, started_at) VALUES ('sess-old', ?, null, 'error', 'stale-old', datetime('now', '-1 day'))",
    ).run(wsId)
    db.prepare(
      "INSERT INTO agent_sessions (id, workspace_id, pid, status, engine_session_id, started_at) VALUES ('sess-1', ?, null, 'running', 'stale-123', datetime('now'))",
    ).run(wsId)

    orch.__test__.handleEvent(wsId, 'sess-1', {
      kind: 'error',
      category: 'resume_failed',
      message: 'No conversation found with session ID: stale-123',
    })
    orch.__test__.handleEvent(wsId, 'sess-1', { kind: 'session:ended', reason: 'error', exitCode: 1 })

    const rows = db
      .prepare('SELECT engine_session_id FROM agent_sessions WHERE workspace_id = ? ORDER BY id')
      .all(wsId) as Array<{ engine_session_id: string | null }>
    expect(rows).toEqual([{ engine_session_id: null }, { engine_session_id: 'stale-old' }])
  })
})
