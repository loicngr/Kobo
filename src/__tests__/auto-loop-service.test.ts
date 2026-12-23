import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initSchema } from '../server/db/schema.js'

vi.mock('../server/services/websocket-service.js', () => ({
  emit: vi.fn(),
  emitEphemeral: vi.fn(),
}))

vi.mock('../server/services/agent/orchestrator.js', () => ({
  startAgent: vi.fn(() => ({ agentSessionId: 'mock-agent-session-id' })),
  hasController: vi.fn(() => false),
  runningAgentCount: vi.fn(() => 0),
  isShuttingDown: vi.fn(() => false),
  resetAutoLoopRetries: vi.fn(),
  getAgentStatus: vi.fn(() => 'running'),
  getActiveSessionId: vi.fn(),
  resumePendingReviewReturns: vi.fn(),
  cancelReviewReturn: vi.fn(),
}))

vi.mock('../server/services/review-service.js', async (original) => ({
  ...(await original<typeof import('../server/services/review-service.js')>()),
  startWorkspaceReview: vi.fn(async () => ({ ok: true, messageSent: true, newSession: true })),
}))
vi.mock('../server/services/cleanup-script-service.js', () => ({ onAutoLoopCompleted: vi.fn() }))

vi.mock('../server/services/lifecycle-hook-service.js', () => ({
  onAutoLoopDisabled: vi.fn(async () => {}),
}))

vi.mock('../server/services/settings-service.js', () => ({
  getProjectSettings: vi.fn(),
  getGlobalSettings: vi.fn(() => ({
    worktreesPath: '',
    worktreesPrefixByProject: false,
  })),
  // Finalization now resolves through the project||global cascade; default to
  // empty (inherit) so only the dedicated finalization tests opt into a prompt.
  getEffectiveFinalization: vi.fn(() => ({ prompt: '' })),
}))

let tmpDir: string
let dbPath: string

async function resetDb() {
  const { closeDb } = await import('../server/db/index.js')
  closeDb()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-autoloop-'))
  dbPath = path.join(tmpDir, 'test.db')
  const db = new Database(dbPath)
  db.pragma('journal_mode=WAL')
  db.pragma('foreign_keys=ON')
  initSchema(db)
  db.close()
}

describe('auto-loop-service', () => {
  let wsId: string

  beforeEach(async () => {
    await resetDb()
    const { getDb } = await import('../server/db/index.js')
    getDb(dbPath)
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    // Use the test's tmpDir as project path so the worktree pre-check
    // (fs.existsSync on projectPath/.worktrees/workingBranch) passes.
    const worktreesDir = path.join(tmpDir, '.worktrees', 'feature', 'x')
    fs.mkdirSync(worktreesDir, { recursive: true })
    const ws = createWorkspace({
      name: 'w',
      projectPath: tmpDir,
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    wsId = ws.id
    vi.clearAllMocks()
    const orch = await import('../server/services/agent/orchestrator.js')
    vi.mocked(orch.startAgent).mockReturnValue({ agentSessionId: 'mock-agent-session-id' } as never)
  })

  afterEach(async () => {
    const { closeDb } = await import('../server/db/index.js')
    closeDb()
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('getStatus returns defaults for a fresh workspace', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const s = svc.getStatus(wsId)
    expect(s).toMatchObject({
      auto_loop: false,
      auto_loop_ready: false,
      no_progress_streak: 0,
      state: 'stopped',
      phase: 'grooming',
      iteration: 0,
    })
  })

  it('reports stable admission reasons without changing workspace or scheduler state', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const db = getDb()
    for (const status of ['awaiting-user', 'compacting']) {
      db.prepare('UPDATE workspaces SET status=? WHERE id=?').run(status, wsId)
      const before = db.prepare('SELECT total_changes() AS changes').get()
      expect(svc.getAutomaticAdmissionStatus(wsId)).toMatchObject({ allowed: false, reason: status })
      expect(svc.canStartAutomatically(wsId)).toBe(false)
      expect(db.prepare('SELECT total_changes() AS changes').get()).toEqual(before)
    }
    db.prepare("UPDATE workspaces SET status='quota',auto_loop=1 WHERE id=?").run(wsId)
    expect(svc.getAutomaticAdmissionStatus(wsId).reason).toBe('quota')
    expect(svc.getAutomaticAdmissionStatus('missing').reason).toBe('not-found')
  })

  it('keeps first launches waiting for a slot, then starts them one by one', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    const settings = await import('../server/services/settings-service.js')
    const { archiveWorkspace, createWorkspace, setInitialPrompt, setWorkspaceTicketBlock } = await import(
      '../server/services/workspace-service.js'
    )
    const add = (name: string) => {
      const { id } = createWorkspace({ name, projectPath: tmpDir, sourceBranch: 'main', workingBranch: name })
      setInitialPrompt(id, `Mission ${name}`)
      return id
    }
    const waiting = add('waiting')
    setWorkspaceTicketBlock(waiting, { tickets: [], effort: null, runSetup: true })
    expect(svc.getAutomaticAdmissionStatus(waiting)).toMatchObject({ allowed: false, reason: 'ticket' })
    const [archived, byHand, second, third] = ['archived', 'by-hand', 'second', 'third'].map(add)
    const start = vi.fn()
    vi.mocked(settings.getGlobalSettings).mockReturnValue({ maxConcurrentAgents: 1 } as never)
    try {
      expect(svc.queueInitialLaunch(second, start)).toBe(false)
      vi.mocked(orch.runningAgentCount).mockReturnValue(1)
      for (const id of [archived, byHand, second, third]) expect(svc.queueInitialLaunch(id, start)).toBe(true)
      expect(svc.isInitialLaunchQueued(second)).toBe(true)
      expect(svc.getAutomaticAdmissionStatus(second)).toMatchObject({ allowed: false, reason: 'capacity' })
      svc.resumeWaitingWorkspaces()
      expect(start).not.toHaveBeenCalled()

      archiveWorkspace(archived)
      setInitialPrompt(byHand, null)
      expect(svc.isInitialLaunchQueued(byHand)).toBe(false)
      vi.mocked(orch.runningAgentCount).mockReturnValue(0)
      // A free slot goes to the launches already waiting.
      expect(svc.queueInitialLaunch(wsId, start)).toBe(true)
      start.mockImplementation(() => vi.mocked(orch.runningAgentCount).mockReturnValue(1))
      svc.resumeWaitingWorkspaces()
      expect(start.mock.calls.map(([workspace]) => workspace.id)).toEqual([second])
      vi.mocked(orch.runningAgentCount).mockReturnValue(0)
      svc.resumeWaitingWorkspaces()
      expect(start.mock.calls.map(([workspace]) => workspace.id)).toEqual([second, third])
    } finally {
      vi.mocked(orch.runningAgentCount).mockReturnValue(0)
      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: '',
        worktreesPrefixByProject: false,
      } as never)
      svc.resumeWaitingWorkspaces()
    }
  })

  it('gives a loop that was never launched its saved mission', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    const { getDb } = await import('../server/db/index.js')
    getDb()
      .prepare(
        "UPDATE workspaces SET auto_loop=1, status='idle', agent_permission_mode='bypass', initial_prompt='The mission', brainstorm_model='opus' WHERE id=?",
      )
      .run(wsId)
    svc.resumeWaitingWorkspaces()
    const [, , prompt, model, resume, , , , , launch] = vi.mocked(orch.startAgent).mock.calls[0]
    expect([prompt, model, resume, launch]).toEqual(['The mission', 'opus', false, { persistInitialPrompt: true }])
  })

  it.each([false, true])('defers creation-time auto-loop until setup finishes (failed=%s)', async (failed) => {
    const svc = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    const { reserveWorkspaceLifecycle } = await import('../server/utils/workspace-lifecycle-guard.js')
    getDb().prepare("UPDATE workspaces SET auto_loop=1, status='extracting' WHERE id=?").run(wsId)
    const reservation = reserveWorkspaceLifecycle(wsId, 'creation')
    try {
      svc.resumeWaitingWorkspaces()
      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(svc.getAutomaticAdmissionStatus(wsId).reason).toBe('lifecycle')
      if (failed) svc.block(wsId, 'Setup failed')
      else vi.mocked(orch.hasController).mockImplementation((id) => id === wsId)
    } finally {
      reservation.release()
    }
    await Promise.resolve()
    expect(orch.startAgent).not.toHaveBeenCalled()
    expect(svc.getAutomaticAdmissionStatus(wsId).reason).toBe(failed ? 'blocked' : 'active-session')
    vi.mocked(orch.hasController).mockReturnValue(false)
  })

  it('blocks autonomous grooming in Plan without changing stored permissions', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const { getDb } = await import('../server/db/index.js')
    const { getWorkspace, updateWorkspaceFields } = await import('../server/services/workspace-service.js')
    const { startAgent } = await import('../server/services/agent/orchestrator.js')
    updateWorkspaceFields(wsId, { agentPermissionMode: 'plan' })
    getDb().prepare("UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 0, status = 'idle' WHERE id = ?").run(wsId)
    svc.onSessionEnded(wsId, 'completed', 1)
    expect(startAgent).not.toHaveBeenCalled()
    expect(svc.getStatus(wsId)).toMatchObject({ state: 'blocked', auto_loop: true })
    expect(getWorkspace(wsId)?.agentPermissionMode).toBe('plan')
  })

  it('blocks Plan execution without escalation and resumes after an explicit mode change', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const { createTask, getWorkspace, updateWorkspaceFields } = await import('../server/services/workspace-service.js')
    const { startAgent } = await import('../server/services/agent/orchestrator.js')
    createTask(wsId, { title: 'Implement', sortOrder: 0 })
    updateWorkspaceFields(wsId, { agentPermissionMode: 'plan' })
    svc._test_setAutoLoopReady(wsId, true)
    expect(() => svc.enable(wsId)).toThrow('explicit permission choice')
    expect(startAgent).not.toHaveBeenCalled()
    expect(getWorkspace(wsId)?.agentPermissionMode).toBe('plan')
    expect(svc.getStatus(wsId)).toMatchObject({ state: 'blocked', auto_loop: true })
    updateWorkspaceFields(wsId, { agentPermissionMode: 'strict' })
    svc.enable(wsId)
    expect(startAgent).toHaveBeenCalledWith(
      wsId,
      expect.any(String),
      expect.any(String),
      expect.any(String),
      false,
      'strict',
      undefined,
      expect.any(String),
    )
  })

  it('enable throws when auto_loop_ready is false', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    expect(() => svc.enable(wsId)).toThrow(/ready/i)
  })

  it('enable sets the flag and emits autoloop:enabled', async () => {
    // Note: actual spawn behaviour is covered in Task 4's tests
    // (spawnNextIteration). Here we only verify the state change + event.
    const svc = await import('../server/services/auto-loop-service.js')
    const ws = await import('../server/services/websocket-service.js')
    const { createTask } = await import('../server/services/workspace-service.js')
    createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
    svc._test_setAutoLoopReady(wsId, true)
    svc.enable(wsId)

    expect(svc.getStatus(wsId).auto_loop).toBe(true)
    expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'autoloop:enabled', {})
  })

  it('enable throws when there are no pending tasks (without flipping auto_loop)', async () => {
    // Without this guard, auto_loop would flip to 1 silently with no iteration
    // spawning — the chat input lock would engage with no actual work running,
    // confusing the user. Throw so the UI surfaces a clear toast and the DB
    // stays consistent.
    const svc = await import('../server/services/auto-loop-service.js')
    svc._test_setAutoLoopReady(wsId, true)
    expect(() => svc.enable(wsId)).toThrowError(/no pending tasks/i)
    expect(svc.getStatus(wsId).auto_loop).toBe(false)
    const { startAgent } = await import('../server/services/agent/orchestrator.js')
    expect(startAgent).not.toHaveBeenCalled()
  })

  it('enable flips the flag but does NOT spawn when a controller is already running', async () => {
    // The agent is already doing something (mid-session toggle from the user).
    // We record the intent but let the current session run to completion —
    // onSessionEnded will pick up the next iteration.
    const orch = await import('../server/services/agent/orchestrator.js')
    const { createTask } = await import('../server/services/workspace-service.js')
    ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(true)
    try {
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })

      const svc = await import('../server/services/auto-loop-service.js')
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      expect(svc.getStatus(wsId).auto_loop).toBe(true)
      expect(orch.startAgent).not.toHaveBeenCalled()
    } finally {
      // Restore default mock so this test doesn't poison the rest of the file.
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)
    }
  })

  it('disable flips DB flag and emits autoloop:disabled event', async () => {
    const { createTask } = await import('../server/services/workspace-service.js')
    createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })

    const svc = await import('../server/services/auto-loop-service.js')
    const ws = await import('../server/services/websocket-service.js')
    svc._test_setAutoLoopReady(wsId, true)
    svc.enable(wsId)
    vi.clearAllMocks()

    svc.disable(wsId, 'user-action')
    expect(svc.getStatus(wsId).auto_loop).toBe(false)
    expect(ws.emitEphemeral).toHaveBeenCalledWith(
      wsId,
      'autoloop:disabled',
      expect.objectContaining({ reason: 'user-action' }),
    )
  })

  it('emits blocked diagnostic context while preserving intent', async () => {
    const { createTask } = await import('../server/services/workspace-service.js')
    const svc = await import('../server/services/auto-loop-service.js')
    const ws = await import('../server/services/websocket-service.js')
    createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
    svc._test_setAutoLoopReady(wsId, true)
    svc.enable(wsId)
    vi.clearAllMocks()

    svc.disable(wsId, 'stall')

    expect(ws.emitEphemeral).toHaveBeenCalledWith(
      wsId,
      'autoloop:state',
      expect.objectContaining({ reason: 'stall', state: 'blocked' }),
    )
  })

  it('clarification blocks auto-loop and a later session:ended no-ops', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const { createTask } = await import('../server/services/workspace-service.js')
    createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
    svc._test_setAutoLoopReady(wsId, true)
    svc.enable(wsId)
    svc.disable(wsId, 'awaiting-clarification')
    expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, state: 'blocked' })
    svc.onSessionEnded(wsId, 'completed', 0)
    expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, state: 'blocked' })
    expect(svc.getStatus(wsId).no_progress_streak).toBe(0)
  })

  it('disable is idempotent — second call does not emit again', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    const ws = await import('../server/services/websocket-service.js')
    svc.disable(wsId, 'user-action')
    svc.disable(wsId, 'user-action')
    expect(ws.emitEphemeral).not.toHaveBeenCalled()
  })

  it('forgetAutoLoopState is a no-op that does not throw', async () => {
    const svc = await import('../server/services/auto-loop-service.js')
    expect(() => svc.forgetAutoLoopState(wsId)).not.toThrow()
  })

  describe('concurrency limit', () => {
    it('resumes a workspace that was waiting for a slot once one frees', async () => {
      // The waiting workspace has no session of its own to end, so nothing
      // would ever call spawnNextIteration for it again. The orchestrator
      // calls this after ANY session ends, on its behalf.
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask, createWorkspace } = await import('../server/services/workspace-service.js')
      fs.mkdirSync(path.join(tmpDir, '.worktrees', 'feature', 'y'), { recursive: true })
      const waiting = createWorkspace({
        name: 'y',
        projectPath: tmpDir,
        sourceBranch: 'main',
        workingBranch: 'feature/y',
      })
      createTask(waiting.id, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(waiting.id, true)
      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: '',
        worktreesPrefixByProject: false,
        maxConcurrentAgents: 1,
      } as never)
      vi.mocked(orch.runningAgentCount).mockReturnValue(1)
      svc.enable(waiting.id)
      expect(orch.startAgent).not.toHaveBeenCalled()

      // A slot frees somewhere else.
      vi.mocked(orch.runningAgentCount).mockReturnValue(0)
      svc.resumeWaitingWorkspaces()

      expect(orch.startAgent).toHaveBeenCalledTimes(1)
      expect(vi.mocked(orch.startAgent).mock.calls[0]?.[0]).toBe(waiting.id)
    })

    it('resumes nothing while every slot is still taken', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: '',
        worktreesPrefixByProject: false,
        maxConcurrentAgents: 1,
      } as never)
      vi.mocked(orch.runningAgentCount).mockReturnValue(1)
      svc.enable(wsId)
      vi.mocked(orch.startAgent).mockClear()

      svc.resumeWaitingWorkspaces()

      expect(orch.startAgent).not.toHaveBeenCalled()
    })

    it('waits for a slot instead of spawning past the limit', async () => {
      // Ten auto-loop workspaces waking together hammer the same rate limit and
      // each land in their own backoff. The loop must stay enabled and pick up
      // once a slot frees.
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      createTask(wsId, { title: 't2', isAcceptanceCriterion: false, sortOrder: 1 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      vi.mocked(orch.startAgent).mockClear()

      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: '',
        worktreesPrefixByProject: false,
        maxConcurrentAgents: 2,
      } as never)
      vi.mocked(orch.runningAgentCount).mockReturnValue(2)

      svc.onSessionEnded(wsId, 'completed', 1)

      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(svc.getStatus(wsId).auto_loop).toBe(true)
    })

    it('spawns normally when a slot is free', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      createTask(wsId, { title: 't2', isAcceptanceCriterion: false, sortOrder: 1 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      vi.mocked(orch.startAgent).mockClear()

      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: '',
        worktreesPrefixByProject: false,
        maxConcurrentAgents: 2,
      } as never)
      vi.mocked(orch.runningAgentCount).mockReturnValue(1)

      svc.onSessionEnded(wsId, 'completed', 1)

      expect(orch.startAgent).toHaveBeenCalled()
    })
  })

  describe('onSessionEnded', () => {
    it('no-ops when workspace is in awaiting-user', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      const db = (await import('../server/db/index.js')).getDb()
      // Force the workspace into awaiting-user (simulates a deferred turn).
      // Use raw SQL to bypass the VALID_TRANSITIONS guard — the test only
      // cares about the row state, not the transition graph here.
      void updateWorkspaceStatus
      db.prepare("UPDATE workspaces SET status = 'awaiting-user' WHERE id = ?").run(wsId)

      // Should NOT spawn next iteration nor disable.
      svc.onSessionEnded(wsId, 'completed', 0)
      // Auto-loop must still be on (the user reply will resume the deferred turn).
      expect(svc.getStatus(wsId).auto_loop).toBe(true)
      // The no-progress streak must NOT increment while paused on canUseTool —
      // a deferred turn isn't a stalled iteration. The guard runs BEFORE the
      // streak bump, so the counter stays at 0.
      expect(svc.getStatus(wsId).no_progress_streak).toBe(0)
    })

    it('blocks on reason=error regardless of delta', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      svc.onSessionEnded(wsId, 'error', 0)
      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, state: 'blocked' })
    })

    it('continues after reason=killed so a transient engine interruption does not stop the loop', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onSessionEnded(wsId, 'killed', 1)
      expect(svc.getStatus(wsId).auto_loop).toBe(true)
      expect(orch.startAgent).toHaveBeenCalledOnce()
    })

    it('does not count a watchdog end as a stalled iteration', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      db.prepare('UPDATE workspaces SET no_progress_streak = 2 WHERE id = ?').run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onSessionEnded(wsId, 'watchdog', 0)

      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, auto_loop_ready: true, no_progress_streak: 2 })
      expect(orch.startAgent).not.toHaveBeenCalled()
    })

    it('resets streak when delta > 0', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      createTask(wsId, { title: 't2', isAcceptanceCriterion: false, sortOrder: 1 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      // Manually bump the streak first
      const db = (await import('../server/db/index.js')).getDb()
      db.prepare('UPDATE workspaces SET no_progress_streak = 2 WHERE id = ?').run(wsId)

      svc.onSessionEnded(wsId, 'completed', 1)
      expect(svc.getStatus(wsId).no_progress_streak).toBe(0)
    })

    it('runs the autoloop-disabled hook for every disable reason, the user-driven ones included', async () => {
      // Unlike the cleanup script (completed only), the hook is the user's
      // own notification channel: stopping the loop by hand is an event too.
      const svc = await import('../server/services/auto-loop-service.js')
      const hooks = await import('../server/services/lifecycle-hook-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      svc.disable(wsId, 'user-action')

      expect(hooks.onAutoLoopDisabled).toHaveBeenCalledTimes(1)
      expect(hooks.onAutoLoopDisabled).toHaveBeenCalledWith(wsId, { reason: 'user-action', tasksPending: 2 })
    })

    it('starts diagnostic after three stagnant iterations', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const ws = await import('../server/services/websocket-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      vi.clearAllMocks()

      svc.onSessionEnded(wsId, 'completed', 0)
      expect(svc.getStatus(wsId).no_progress_streak).toBe(1)
      expect(svc.getStatus(wsId).auto_loop).toBe(true)

      svc.onSessionEnded(wsId, 'completed', 0)
      expect(svc.getStatus(wsId).no_progress_streak).toBe(2)
      expect(svc.getStatus(wsId).auto_loop).toBe(true)

      svc.onSessionEnded(wsId, 'completed', 0)
      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, diagnostic_attempts: 1 })
      expect(ws.emitEphemeral).toHaveBeenCalledWith(
        wsId,
        'autoloop:state',
        expect.objectContaining({ state: 'active', diagnostic_attempts: 1 }),
      )
    })

    it('disables with reason=completed when all tasks done', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask, updateTask, listTasks } = await import('../server/services/workspace-service.js')
      const ws = await import('../server/services/websocket-service.js')
      const t1 = createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)
      const verification = {
        method: 'vitest',
        summary: 'All checks passed',
        checks: [{ name: 'suite', status: 'passed' as const }],
      }
      updateTask(t1.id, { status: 'done', verification })
      const final = listTasks(wsId).find((t) => t.role === 'finalization')!
      updateTask(final.id, { status: 'done', verification })
      vi.clearAllMocks()

      svc.onSessionEnded(wsId, 'completed', 1)
      expect(svc.getStatus(wsId).auto_loop).toBe(false)
      expect(ws.emitEphemeral).toHaveBeenCalledWith(
        wsId,
        'autoloop:disabled',
        expect.objectContaining({ reason: 'completed' }),
      )
    })

    it('is a no-op when auto_loop is already false', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const ws = await import('../server/services/websocket-service.js')
      svc.onSessionEnded(wsId, 'completed', 0)
      expect(ws.emitEphemeral).not.toHaveBeenCalled()
    })

    it('skips spawn when workspace is in quota status (lets backoff timer handle restart)', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      db.prepare("UPDATE workspaces SET auto_loop = 1, status = 'quota' WHERE id = ?").run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onSessionEnded(wsId, 'completed', 0)

      expect(orch.startAgent).not.toHaveBeenCalled()
    })
  })

  describe('onQuotaBackoffExpired', () => {
    it('resumes exactly once after quota expires with no free agent slot', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const quota = await import('../server/services/quota-backoff-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const settings = await import('../server/services/settings-service.js')
      const ws = await import('../server/services/websocket-service.js')
      const { createTask, getWorkspace } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      createTask(wsId, { title: 'resume me', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare("UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1, status = 'quota' WHERE id = ?").run(wsId)
      const settingsSpy = vi.spyOn(settings, 'getGlobalSettings').mockReturnValue({
        maxConcurrentAgents: 1,
      } as never)
      vi.mocked(orch.runningAgentCount).mockReturnValue(1)
      vi.useFakeTimers()
      try {
        quota.setOnFireCallback(svc.onQuotaBackoffExpired)
        quota.arm(wsId, 60_000, { resetsAt: null, source: 'fallback_ladder', reason: 'quota', retryCount: 1 })
        await vi.advanceTimersByTimeAsync(60_000)
        expect(quota.getPending(wsId)).toBeNull()
        expect(orch.startAgent).not.toHaveBeenCalled()

        vi.mocked(orch.runningAgentCount).mockReturnValue(0)
        svc.resumeWaitingWorkspaces()
        expect(orch.startAgent).toHaveBeenCalledTimes(1)
        expect(getWorkspace(wsId)?.status).toBe('idle')
        expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'agent:quota-backoff-cancelled', { reason: 'completed' })
        svc.onQuotaBackoffExpired(wsId)
        expect(orch.startAgent).toHaveBeenCalledTimes(1)
      } finally {
        quota.cancel(wsId, 'user')
        vi.useRealTimers()
        settingsSpy.mockRestore()
        vi.mocked(orch.runningAgentCount).mockReturnValue(0)
      }
    })

    it('does not resume or change the status of an archived workspace', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask, getWorkspace } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare(
        "UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1, status = 'quota', archived_at = ? WHERE id = ?",
      ).run(new Date().toISOString(), wsId)

      svc.onQuotaBackoffExpired(wsId)

      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(getWorkspace(wsId)?.status).toBe('quota')
    })

    it('spawns next iteration when workspace is in quota status with auto_loop=1', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      const task = createTask(wsId, { title: 'do X', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      db.prepare("UPDATE workspaces SET auto_loop = 1, status = 'quota' WHERE id = ?").run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onQuotaBackoffExpired(wsId)

      expect(orch.startAgent).toHaveBeenCalled()
      const args = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[]
      expect(args[0]).toBe(wsId)
      expect(args[4]).toBe(false) // resume=false
      expect(args[2] as string).toContain(task.id)
    })

    it('is a no-op when workspace is not in quota status', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      // status is 'idle' by default — not 'quota'
      db.prepare('UPDATE workspaces SET auto_loop = 1 WHERE id = ?').run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onQuotaBackoffExpired(wsId)

      expect(orch.startAgent).not.toHaveBeenCalled()
    })

    it('is a no-op when auto_loop is disabled', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      // auto_loop=0 but status=quota
      db.prepare("UPDATE workspaces SET auto_loop = 0, status = 'quota' WHERE id = ?").run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onQuotaBackoffExpired(wsId)

      expect(orch.startAgent).not.toHaveBeenCalled()
    })
  })

  describe('pickNextTask (rule D)', () => {
    it('picks non-acceptance-criterion task before acceptance at same sort_order', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 'crit', isAcceptanceCriterion: true, sortOrder: 0 })
      createTask(wsId, { title: 'impl', isAcceptanceCriterion: false, sortOrder: 0 })
      const picked = svc._test_pickNextTask(wsId)
      expect(picked?.title).toBe('impl')
    })

    it('picks lowest sort_order within non-acceptance tasks', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 'late', isAcceptanceCriterion: false, sortOrder: 5 })
      createTask(wsId, { title: 'early', isAcceptanceCriterion: false, sortOrder: 1 })
      const picked = svc._test_pickNextTask(wsId)
      expect(picked?.title).toBe('early')
    })

    it('picks acceptance only when all implementation tasks are done', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask, updateTaskStatus } = await import('../server/services/workspace-service.js')
      const impl = createTask(wsId, { title: 'impl', isAcceptanceCriterion: false, sortOrder: 0 })
      createTask(wsId, { title: 'crit', isAcceptanceCriterion: true, sortOrder: 0 })
      updateTaskStatus(impl.id, 'done')
      const picked = svc._test_pickNextTask(wsId)
      expect(picked?.title).toBe('crit')
    })

    it('returns null when nothing pending', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      expect(svc._test_pickNextTask(wsId)).toBeNull()
    })
  })

  describe('rehydrate', () => {
    it('waits for the restored quota deadline before resuming', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const quota = await import('../server/services/quota-backoff-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      createTask(wsId, { title: 'resume after restart', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare("UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1, status = 'quota' WHERE id = ?").run(wsId)
      vi.useFakeTimers()
      try {
        db.prepare(`INSERT INTO pending_quota_backoffs
          (workspace_id, target_at, source, retry_count, created_at)
          VALUES (?, ?, 'fallback_ladder', 1, ?)`).run(
          wsId,
          new Date(Date.now() + 60_000).toISOString(),
          new Date().toISOString(),
        )

        // Match the server's boot order: auto-loop first, persisted timers second.
        svc.rehydrate()
        quota.restoreOnBoot(svc.onQuotaBackoffExpired)
        await vi.advanceTimersByTimeAsync(59_999)
        expect(orch.startAgent).not.toHaveBeenCalled()
        expect(quota.getPending(wsId)).not.toBeNull()
        await vi.advanceTimersByTimeAsync(1)
        expect(orch.startAgent).toHaveBeenCalledTimes(1)
        expect(quota.getPending(wsId)).toBeNull()
      } finally {
        quota.cancel(wsId, 'user')
        vi.useRealTimers()
      }
    })

    it('spawns a new session for workspaces with auto_loop=true and pending tasks', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)

      const { startAgent } = await import('../server/services/agent/orchestrator.js')
      ;(startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.rehydrate()

      expect(startAgent).toHaveBeenCalled()
    })

    it('requires final verification even if no pending tasks remain', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)

      svc.rehydrate()

      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, phase: 'finalization' })
    })

    it('skips archived workspaces', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const { createTask, archiveWorkspace } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)
      archiveWorkspace(wsId)
      const { startAgent } = await import('../server/services/agent/orchestrator.js')
      ;(startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.rehydrate()

      expect(startAgent).not.toHaveBeenCalled()
    })
  })

  describe('spawnNextIteration', () => {
    it('calls startAgent with resume=false and emits iteration-started event', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const ws = await import('../server/services/websocket-service.js')
      const { startAgent } = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const task = createTask(wsId, { title: 'implement X', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      expect(startAgent).toHaveBeenCalled()
      const args = (startAgent as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[]
      expect(args[0]).toBe(wsId)
      expect(args[4]).toBe(false) // resume=false
      const prompt = args[2] as string
      expect(prompt).toContain(task.id)
      expect(prompt).toContain('implement X')
      expect(prompt).toContain('mark_task_done')
      expect(prompt).not.toContain('kobo__')
      expect(prompt).toContain('only when the workflow policy or explicit user instructions authorize it')
      expect(prompt).toContain('structured verification')
      expect(prompt).not.toContain('taskId=')

      expect(ws.emitEphemeral).toHaveBeenCalledWith(
        wsId,
        'autoloop:iteration-started',
        expect.objectContaining({
          taskId: task.id,
          taskTitle: 'implement X',
          tasksPending: 2,
          tasksDone: 0,
        }),
      )
    })

    it('blocks AND re-throws from enable() when startAgent throws on the initial spawn', async () => {
      // Surfacing the failure at enable() is important: without it the HTTP
      // POST /auto-loop returns 200 for what's actually a failed enable, and
      // the client won't see the disable for another tick.
      const svc = await import('../server/services/auto-loop-service.js')
      const ws = await import('../server/services/websocket-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('boom')
      })
      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)

      expect(() => svc.enable(wsId)).toThrow(/boom/)
      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, state: 'blocked' })
      expect(ws.emitEphemeral).toHaveBeenCalledWith(
        wsId,
        'autoloop:state',
        expect.objectContaining({ state: 'blocked', reason: 'boom' }),
      )
    })

    it('swallows startAgent throw in onSessionEnded and preserves blocked intent', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const ws = await import('../server/services/websocket-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })
      createTask(wsId, { title: 't2', isAcceptanceCriterion: false, sortOrder: 1 })
      svc._test_setAutoLoopReady(wsId, true)
      // Flip auto_loop on directly (skip the enable path which would spawn).
      const db = (await import('../server/db/index.js')).getDb()
      db.prepare('UPDATE workspaces SET auto_loop = 1 WHERE id = ?').run(wsId)
      // Make future spawns throw — simulating a mid-loop failure.
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('boom')
      })
      vi.clearAllMocks()
      // onSessionEnded should NOT throw, but should auto-disable.
      expect(() => svc.onSessionEnded(wsId, 'completed', 1)).not.toThrow()
      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, state: 'blocked' })
      expect(ws.emitEphemeral).toHaveBeenCalledWith(
        wsId,
        'autoloop:state',
        expect.objectContaining({ state: 'blocked', reason: 'boom' }),
      )
    })
  })

  describe('onSessionEnded — armed but not yet ready (auto_loop_ready=false)', () => {
    it('keeps auto_loop=1 armed when brainstorming ends with no tasks and auto_loop_ready=false', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const ws = await import('../server/services/websocket-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      // Workspace created with autoLoop=true but no grooming yet
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 0 WHERE id = ?').run(wsId)
      vi.clearAllMocks()

      svc.onSessionEnded(wsId, 'completed', 0)

      // Should NOT disable — loop is armed, waiting for grooming
      expect(svc.getStatus(wsId).auto_loop).toBe(true)
      expect(ws.emitEphemeral).not.toHaveBeenCalledWith(wsId, 'autoloop:disabled', expect.anything())
    })

    it('counts unfinished grooming toward diagnostic recovery', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 0 WHERE id = ?').run(wsId)

      svc.onSessionEnded(wsId, 'completed', 0)

      expect(svc.getStatus(wsId).no_progress_streak).toBe(1)
    })

    it('blocks on error even when auto_loop_ready=false', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const db = (await import('../server/db/index.js')).getDb()
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 0 WHERE id = ?').run(wsId)

      svc.onSessionEnded(wsId, 'error', 0)

      expect(svc.getStatus(wsId)).toMatchObject({ auto_loop: true, state: 'blocked' })
    })
  })

  describe('onAutoLoopReadySet', () => {
    it('spawns first iteration when auto_loop=1 and pending tasks exist', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      createTask(wsId, { title: 'implement X', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onAutoLoopReadySet(wsId)

      expect(orch.startAgent).toHaveBeenCalled()
    })

    it('is a no-op when auto_loop=0 (not armed)', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare('UPDATE workspaces SET auto_loop = 0, auto_loop_ready = 1 WHERE id = ?').run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onAutoLoopReadySet(wsId)

      expect(orch.startAgent).not.toHaveBeenCalled()
    })

    it('is a no-op when no pending tasks', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const db = (await import('../server/db/index.js')).getDb()

      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      svc.onAutoLoopReadySet(wsId)

      expect(orch.startAgent).not.toHaveBeenCalled()
    })

    it('is a no-op when a controller is already running', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      createTask(wsId, { title: 't', isAcceptanceCriterion: false, sortOrder: 0 })
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(wsId)
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(true)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockClear()

      try {
        svc.onAutoLoopReadySet(wsId)
        expect(orch.startAgent).not.toHaveBeenCalled()
      } finally {
        ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)
      }
    })
  })

  describe('spawnNextIteration — E2E iteration prompt', () => {
    /** Helper: read the prompt arg passed to the most recent startAgent call. */
    async function getLastIterationPrompt(): Promise<string> {
      const orch = await import('../server/services/agent/orchestrator.js')
      const calls = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls
      const last = calls[calls.length - 1] as unknown[]
      return last[2] as string
    }

    // Earlier tests in this file install `mockImplementation(() => { throw … })`
    // on `orch.startAgent` to simulate failures. `vi.clearAllMocks()` clears
    // call history but NOT the implementation, so we must restore the happy
    // default here or every E2E test would inherit the throw.
    beforeEach(async () => {
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => ({
        agentSessionId: 'mock-agent-session-id',
      }))
    })

    it('injects the E2E block when task title starts with `[E2E] ` and framework is set', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: 'cypress', skill: 'cy', prompt: 'pop' },
      } as never)
      createTask(wsId, { title: '[E2E] add login regression', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).toContain('This is an **E2E regression test** task.')
      expect(prompt).toContain('Project E2E framework: cypress')
      expect(prompt).toContain(
        'Use the `cy` skill for this task if available; otherwise use the existing project test tools directly.',
      )
      expect(prompt).toContain('Additional guidance: pop')
    })

    it('does NOT inject the E2E block when task is `[E2E] …` but framework is empty', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: '', skill: '', prompt: '' },
      } as never)
      createTask(wsId, { title: '[E2E] add login regression', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).not.toContain('This is an **E2E regression test** task.')
    })

    it('does NOT inject the E2E block for a regular non-E2E task even when framework is set', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: 'cypress', skill: 'cy', prompt: 'pop' },
      } as never)
      createTask(wsId, { title: 'implement login API', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).not.toContain('This is an **E2E regression test** task.')
    })

    it('does NOT inject the E2E block for lowercase `[e2e] …` (prefix match is case-sensitive)', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: 'cypress', skill: 'cy', prompt: 'pop' },
      } as never)
      createTask(wsId, { title: '[e2e] add login regression', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).not.toContain('This is an **E2E regression test** task.')
    })

    it('does NOT inject the E2E block for `[E2E]add` (missing trailing space)', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: 'cypress', skill: 'cy', prompt: 'pop' },
      } as never)
      createTask(wsId, { title: '[E2E]add login regression', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).not.toContain('This is an **E2E regression test** task.')
    })

    it('injects the finalization block when task title starts with `[FINAL] ` and prompt is set', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: '', skill: '', prompt: '' },
      } as never)
      vi.mocked(settings.getEffectiveFinalization).mockReturnValueOnce({ prompt: 'Run lint and tests at the end.' })
      createTask(wsId, { title: '[FINAL] quality checks', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).toContain('finalization task')
      expect(prompt).toContain('Run lint and tests at the end.')
    })

    it('injects default final verification when the custom prompt is empty', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: '', skill: '', prompt: '' },
        finalization: { prompt: '' },
      } as never)
      createTask(wsId, { title: '[FINAL] quality checks', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).toContain('finalization task')
    })

    it('does NOT inject the finalization block for `[FINAL]add` (missing trailing space)', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const { createTask } = await import('../server/services/workspace-service.js')

      vi.mocked(settings.getProjectSettings).mockReturnValueOnce({
        e2e: { framework: '', skill: '', prompt: '' },
      } as never)
      vi.mocked(settings.getEffectiveFinalization).mockReturnValueOnce({ prompt: 'Run lint and tests.' })
      createTask(wsId, { title: '[FINAL]add quality checks', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const prompt = await getLastIterationPrompt()
      expect(prompt).not.toContain('finalization task')
    })
  })

  describe('spawnNextIteration — auto_loop_session_mode', () => {
    beforeEach(async () => {
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => ({
        agentSessionId: 'mock-agent-session-id',
      }))
    })

    it('continuous mode spawns each iteration with resume=true', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })

      svc._test_setAutoLoopReady(wsId, true)
      svc._test_setAutoLoopSessionMode(wsId, 'continuous')
      svc.enable(wsId)

      const call = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls[0]
      expect(call[0]).toBe(wsId)
      expect(call[4]).toBe(true) // resume=true
    })

    it('continuous mode prompt includes the session-continue marker', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      createTask(wsId, { title: 't1', isAcceptanceCriterion: false, sortOrder: 0 })

      svc._test_setAutoLoopReady(wsId, true)
      svc._test_setAutoLoopSessionMode(wsId, 'continuous')
      svc.enable(wsId)

      const call = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls[0]
      const prompt = call[2] as string
      expect(prompt).toContain('session continue')
    })
  })

  describe('spawnNextIteration — project slug in worktree path', () => {
    beforeEach(async () => {
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => ({
        agentSessionId: 'mock-agent-session-id',
      }))
    })

    it('forwards project slug to resolveWorkspaceWorktreePath when worktreesPrefixByProject=true and worktree_path is null', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      // Ensure worktree_path is NULL in DB (legacy row — no stored path)
      db.prepare('UPDATE workspaces SET worktree_path = NULL WHERE id = ?').run(wsId)

      // worktreesPath uses the tmpDir so the fs.existsSync pre-check can pass:
      // we need to create <tmpDir>/sekur/feature/x on disk for the check.
      const expectedWorktreeDir = path.join(tmpDir, 'sekur', 'feature', 'x')
      fs.mkdirSync(expectedWorktreeDir, { recursive: true })

      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: tmpDir,
        worktreesPrefixByProject: true,
      } as never)
      vi.mocked(settings.getProjectSettings).mockReturnValue({
        displayName: 'Sekur',
        e2e: { framework: '', skill: '', prompt: '' },
        finalization: { prompt: '' },
      } as never)

      createTask(wsId, { title: 'implement feature', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const calls = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.length).toBeGreaterThan(0)
      const worktreePathArg = (calls[calls.length - 1] as unknown[])[1] as string
      // slug "sekur" must appear in the resolved path
      expect(worktreePathArg).toContain('sekur')
      expect(worktreePathArg).toBe(expectedWorktreeDir)
    })

    it('does NOT insert a slug when worktreesPrefixByProject=false', async () => {
      const svc = await import('../server/services/auto-loop-service.js')
      const settings = await import('../server/services/settings-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { createTask } = await import('../server/services/workspace-service.js')
      const db = (await import('../server/db/index.js')).getDb()

      db.prepare('UPDATE workspaces SET worktree_path = NULL WHERE id = ?').run(wsId)

      // Without slug the path is <tmpDir>/feature/x
      const expectedWorktreeDir = path.join(tmpDir, 'feature', 'x')
      fs.mkdirSync(expectedWorktreeDir, { recursive: true })

      vi.mocked(settings.getGlobalSettings).mockReturnValue({
        worktreesPath: tmpDir,
        worktreesPrefixByProject: false,
      } as never)
      vi.mocked(settings.getProjectSettings).mockReturnValue({
        displayName: 'Sekur',
        e2e: { framework: '', skill: '', prompt: '' },
        finalization: { prompt: '' },
      } as never)

      createTask(wsId, { title: 'implement feature', isAcceptanceCriterion: false, sortOrder: 0 })
      svc._test_setAutoLoopReady(wsId, true)
      svc.enable(wsId)

      const calls = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls
      expect(calls.length).toBeGreaterThan(0)
      const worktreePathArg = (calls[calls.length - 1] as unknown[])[1] as string
      expect(worktreePathArg).not.toContain('sekur')
      expect(worktreePathArg).toBe(expectedWorktreeDir)
    })
  })
  describe('final review cycle', () => {
    async function prepareFinalReview() {
      const svc = await import('../server/services/auto-loop-service.js')
      const finalReview = await import('../server/services/auto-loop-final-review-service.js')
      const workspace = await import('../server/services/workspace-service.js')
      const review = await import('../server/services/review-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const { getDb } = await import('../server/db/index.js')
      const { setRuntime } = await import('../server/services/auto-loop-state-service.js')
      const source = workspace.createIdleSession(wsId).id
      getDb()
        .prepare(
          "UPDATE agent_sessions SET engine_session_id='original-native',model='custom-session-model' WHERE id=?",
        )
        .run(source)
      const final = workspace.createTask(wsId, { title: '[FINAL] Verify everything' })
      getDb().prepare("UPDATE tasks SET status='done',verification='{}' WHERE id=?").run(final.id)
      getDb().prepare('UPDATE workspaces SET auto_loop=1,auto_loop_ready=1 WHERE id=?').run(wsId)
      setRuntime(wsId, { current_session_id: source })
      finalReview.configureFinalReview(wsId, {
        engine: 'claude-code',
        model: 'auto',
        reasoningEffort: 'auto',
        additionalInstructions: '',
      })
      vi.mocked(review.startWorkspaceReview).mockImplementation(async () => {
        const session = workspace.createIdleSession(wsId)
        finalReview.bindReviewSession(wsId, session.id, source)
        return { ok: true, messageSent: true, newSession: true, parallel: false, sessionId: session.id }
      })
      vi.mocked(orch.getActiveSessionId).mockImplementation(
        () => finalReview.getFinalReviewStatus(wsId).reviewSessionId ?? undefined,
      )
      return { svc, finalReview, workspace, review, orch, getDb, source, final }
    }
    it('runs findings, verified fixes in the exact source, a fresh clean review, then cleanup', async () => {
      const { svc, finalReview, workspace, review, orch, source, final } = await prepareFinalReview()
      const cleanup = await import('../server/services/cleanup-script-service.js')
      svc.onSessionEnded(wsId, 'completed', 1, false, source)
      await new Promise((resolve) => setImmediate(resolve))
      expect(review.startWorkspaceReview).toHaveBeenCalledTimes(1)
      const first = finalReview.getFinalReviewStatus(wsId).reviewSessionId!
      const token = finalReview.getAutoLoopReviewLaunch(wsId, first)!.mcpEnv.KOBO_FINAL_REVIEW_TOKEN
      finalReview.submitFinalReviewReport(wsId, first, token, {
        summary: 'Two issues',
        findings: [
          { severity: 'important', file: 'a.ts', description: 'Bug A', recommendation: 'Fix A' },
          { severity: 'minor', file: 'b.ts', description: 'Bug B', recommendation: 'Fix B' },
        ],
      })
      finalReview.prepareAutoLoopReviewReturn(wsId, first)
      expect(workspace.getTask(final.id, wsId)?.status).toBe('pending')
      const proof = { method: 'test', summary: 'Verified', checks: [{ name: 'regression', status: 'passed' as const }] }
      const findings = workspace.listTasks(wsId).filter((t) => t.role !== 'finalization')
      workspace.updateTask(findings[0].id, { status: 'done', verification: proof })
      svc.onSessionEnded(wsId, 'completed', 1, false, source)
      await new Promise((resolve) => setImmediate(resolve))
      expect(orch.startAgent).toHaveBeenLastCalledWith(
        wsId,
        expect.any(String),
        expect.stringContaining(findings[1].id),
        'custom-session-model',
        true,
        expect.any(String),
        source,
        expect.any(String),
      )
      expect(cleanup.onAutoLoopCompleted).not.toHaveBeenCalled()
      workspace.updateTask(findings[1].id, { status: 'done', verification: proof })
      workspace.updateTask(final.id, { status: 'done', verification: proof })
      svc.onSessionEnded(wsId, 'completed', 1, false, source)
      await new Promise((resolve) => setImmediate(resolve))
      expect(review.startWorkspaceReview).toHaveBeenCalledTimes(2)
      const second = finalReview.getFinalReviewStatus(wsId).reviewSessionId!
      expect(second).not.toBe(first)
      finalReview.submitFinalReviewReport(
        wsId,
        second,
        finalReview.getAutoLoopReviewLaunch(wsId, second)!.mcpEnv.KOBO_FINAL_REVIEW_TOKEN,
        { summary: 'All clear', findings: [] },
      )
      finalReview.prepareAutoLoopReviewReturn(wsId, second)
      expect(svc.getStatus(wsId).auto_loop).toBe(true)
      svc.onSessionEnded(wsId, 'completed', 0, false, source)
      expect(svc.getStatus(wsId)).toMatchObject({
        auto_loop: false,
        state: 'completed',
        finalReview: { state: 'completed', cycle: 2, findingsCount: 0 },
      })
      expect(cleanup.onAutoLoopCompleted).toHaveBeenCalledExactlyOnceWith(wsId)
    })
    it('resumes the original clean-summary turn after server restart instead of starting another reviewer', async () => {
      const { svc, finalReview, review, orch, source } = await prepareFinalReview()
      svc.onSessionEnded(wsId, 'completed', 1, false, source)
      await new Promise((resolve) => setImmediate(resolve))
      const session = finalReview.getFinalReviewStatus(wsId).reviewSessionId!
      finalReview.submitFinalReviewReport(
        wsId,
        session,
        finalReview.getAutoLoopReviewLaunch(wsId, session)!.mcpEnv.KOBO_FINAL_REVIEW_TOKEN,
        { summary: 'All clear', findings: [] },
      )
      finalReview.prepareAutoLoopReviewReturn(wsId, session)
      svc.rehydrate()
      expect(review.startWorkspaceReview).toHaveBeenCalledTimes(1)
      expect(orch.startAgent).toHaveBeenLastCalledWith(
        wsId,
        expect.any(String),
        expect.stringContaining('summary'),
        'custom-session-model',
        true,
        expect.any(String),
        source,
        expect.any(String),
      )
      expect(svc.getStatus(wsId).auto_loop).toBe(true)
    })
  })
})
