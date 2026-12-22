import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initSchema } from '../server/db/schema.js'

// Mock the websocket-service so tests don't open sockets.
vi.mock('../server/services/websocket-service.js', () => ({
  emit: vi.fn(),
  emitEphemeral: vi.fn(),
}))

// Mock the orchestrator so scheduled fires never spawn real Claude processes.
vi.mock('../server/services/agent/orchestrator.js', () => ({
  startAgent: vi.fn(),
  hasController: vi.fn(() => false),
  deliverWakeupToActiveSession: vi.fn(async () => false),
}))

// Mock settings-service to avoid filesystem access during tests.
vi.mock('../server/services/auto-loop-service.js', () => ({
  canStartAutomatically: vi.fn(() => true),
  queueInstruction: vi.fn(() => true),
}))

vi.mock('../server/services/settings-service.js', () => ({
  getGlobalSettings: vi.fn(() => ({
    worktreesPath: '',
    worktreesPrefixByProject: false,
  })),
  getProjectSettings: vi.fn(),
}))

let tmpDir: string
let dbPath: string

async function resetDb() {
  const { closeDb } = await import('../server/db/index.js')
  closeDb()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-wakeup-test-'))
  dbPath = path.join(tmpDir, 'test.db')

  const db = new Database(dbPath)
  db.pragma('journal_mode=WAL')
  db.pragma('foreign_keys=ON')
  initSchema(db)
  db.close()
}

describe('wakeup-service', () => {
  let wsId: string

  beforeEach(async () => {
    await resetDb()
    const { getDb } = await import('../server/db/index.js')
    getDb(dbPath)

    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'w',
      projectPath: '/tmp/proj',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    wsId = ws.id

    vi.useFakeTimers({ shouldAdvanceTime: false })
    vi.setSystemTime(new Date('2026-04-22T10:00:00Z'))
    vi.clearAllMocks()
  })

  afterEach(async () => {
    vi.useRealTimers()
    const { closeDb } = await import('../server/db/index.js')
    closeDb()
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps a wakeup scheduled during maintenance through a long stopped interval', async () => {
    const maintenance = await import('../server/services/update-maintenance-service.js')
    const service = await import('../server/services/wakeup-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    service.rehydrate()
    maintenance.acquireUpdateMaintenance('scheduler-test', () => true)
    try {
      service.schedule(wsId, 60, 'late instruction', undefined)
      service.suspendForShutdown()
      vi.setSystemTime(new Date(Date.now() + 10 * 60_000))
    } finally {
      maintenance.releaseUpdateMaintenance('scheduler-test')
    }
    service.rehydrate()
    await vi.advanceTimersByTimeAsync(0)
    expect(orch.startAgent).toHaveBeenCalledOnce()
    expect(vi.mocked(orch.startAgent).mock.calls[0]?.[2]).toBe('late instruction')
  })

  it('does not fire a replacement schedule early when maintenance is released', async () => {
    const maintenance = await import('../server/services/update-maintenance-service.js')
    const service = await import('../server/services/wakeup-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    service.schedule(wsId, 60, 'first', undefined)
    maintenance.acquireUpdateMaintenance('scheduler-test', () => true)
    try {
      await vi.advanceTimersByTimeAsync(60_000)
      service.schedule(wsId, 3600, 'replacement', undefined)
    } finally {
      maintenance.releaseUpdateMaintenance('scheduler-test')
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(orch.startAgent).not.toHaveBeenCalled()
  })

  it('preserves pending intent while update maintenance holds admission', async () => {
    const maintenance = await import('../server/services/update-maintenance-service.js')
    const service = await import('../server/services/wakeup-service.js')
    const { getDb } = await import('../server/db/index.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    service.schedule(wsId, 60, 'wake', undefined)
    const before = getDb().prepare('SELECT * FROM pending_wakeups').all()
    maintenance.acquireUpdateMaintenance('scheduler-test', () => true)
    try {
      await vi.advanceTimersByTimeAsync(120_000)
      expect(getDb().prepare('SELECT * FROM pending_wakeups').all()).toEqual(before)
      expect(orch.startAgent).not.toHaveBeenCalled()
    } finally {
      maintenance.releaseUpdateMaintenance('scheduler-test')
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(orch.startAgent).toHaveBeenCalledOnce()
  })

  it('rehydrates a wakeup armed during suspension without consuming it during shutdown', async () => {
    const service = await import('../server/services/wakeup-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    service.schedule(wsId, 60, 'original', undefined)
    service.suspendForShutdown()
    service.schedule(wsId, 60, 'late request', undefined)
    const pending = service.getPending(wsId)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(orch.startAgent).not.toHaveBeenCalled()
    expect(service.getPending(wsId)).toEqual(pending)
    service.rehydrate()
    await vi.advanceTimersByTimeAsync(0)
    expect(orch.startAgent).toHaveBeenCalledTimes(1)
    expect(vi.mocked(orch.startAgent).mock.calls[0]?.[2]).toBe('late request')
    expect(service.getPending(wsId)).toBeNull()
  })

  it('schedule inserts a row with the correct target_at and emits wakeup:scheduled', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')
    const ws = await import('../server/services/websocket-service.js')

    wakeupService.schedule(wsId, 60, 'resume', 'because')

    const pending = wakeupService.getPending(wsId)
    expect(pending).toBeTruthy()
    expect(pending?.reason).toBe('because')
    expect(new Date(pending!.targetAt).getTime()).toBe(Date.now() + 60_000)

    expect(ws.emitEphemeral).toHaveBeenCalledWith(
      wsId,
      'wakeup:scheduled',
      expect.objectContaining({ reason: 'because' }),
    )
  })

  it('schedule replaces an existing pending wakeup for the same workspace', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')

    wakeupService.schedule(wsId, 60, 'first', 'r1')
    const first = wakeupService.getPending(wsId)
    wakeupService.schedule(wsId, 120, 'second', 'r2')
    const second = wakeupService.getPending(wsId)

    expect(second?.targetAt).not.toBe(first?.targetAt)
    expect(second?.reason).toBe('r2')
  })

  it('propagates failed persistence without emitting a successful scheduling receipt', async () => {
    const { getDb } = await import('../server/db/index.js')
    const service = await import('../server/services/wakeup-service.js')
    const ws = await import('../server/services/websocket-service.js')
    getDb().exec(`CREATE TRIGGER reject_wakeup BEFORE INSERT ON pending_wakeups
      BEGIN SELECT RAISE(ABORT, 'wakeup write rejected'); END`)

    expect(() => service.schedule(wsId, 60, 'resume', undefined)).toThrow('wakeup write rejected')
    expect(service.getPending(wsId)).toBeNull()
    expect(ws.emitEphemeral).not.toHaveBeenCalled()
  })

  it('preserves the old durable row and timer when replacing it fails', async () => {
    const { getDb } = await import('../server/db/index.js')
    const service = await import('../server/services/wakeup-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    vi.mocked(orch.hasController).mockReturnValue(false)
    service.schedule(wsId, 60, 'original prompt', 'original')
    const original = service.getPending(wsId)
    getDb().exec(`CREATE TRIGGER reject_wakeup BEFORE INSERT ON pending_wakeups
      BEGIN SELECT RAISE(ABORT, 'wakeup write rejected'); END`)

    expect(() => service.schedule(wsId, 120, 'replacement', 'new')).toThrow('wakeup write rejected')
    expect(service.getPending(wsId)).toEqual(original)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(orch.startAgent).toHaveBeenCalled()
    expect(vi.mocked(orch.startAgent).mock.calls[0]?.[2]).toBe('original prompt')
  })

  it('returns the committed wakeup deadline', async () => {
    const service = await import('../server/services/wakeup-service.js')
    expect(service.schedule(wsId, 60, 'resume', 'CI')).toEqual({
      targetAt: new Date(Date.now() + 60_000).toISOString(),
      reason: 'CI',
    })
  })

  it('schedule clamps delaySeconds below 60 to 60', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')

    wakeupService.schedule(wsId, 5, 'resume', undefined)
    const pending = wakeupService.getPending(wsId)
    expect(new Date(pending!.targetAt).getTime()).toBe(Date.now() + 60_000)
  })

  it('schedule clamps delaySeconds above 21600 to 21600', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')

    wakeupService.schedule(wsId, 99_999, 'resume', undefined)
    const pending = wakeupService.getPending(wsId)
    expect(new Date(pending!.targetAt).getTime()).toBe(Date.now() + 21_600_000)
  })

  it('cancel clears the row, emits wakeup:cancelled with the reason', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')
    const ws = await import('../server/services/websocket-service.js')

    wakeupService.schedule(wsId, 60, 'resume', undefined)
    wakeupService.cancel(wsId, 'user-message')

    expect(wakeupService.getPending(wsId)).toBeNull()
    expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'wakeup:cancelled', { reason: 'user-message' })
  })

  it('reports a rejected manual cancellation and keeps the original timer', async () => {
    const { getDb } = await import('../server/db/index.js')
    const service = await import('../server/services/wakeup-service.js')
    const orch = await import('../server/services/agent/orchestrator.js')
    const pending = service.schedule(wsId, 60, 'original prompt', undefined)
    getDb().exec(`CREATE TRIGGER reject_cancel BEFORE DELETE ON pending_wakeups
      BEGIN SELECT RAISE(ABORT, 'wakeup cancellation rejected'); END`)

    expect(() => service.cancel(wsId, 'manual')).toThrow('wakeup cancellation rejected')
    expect(service.getPending(wsId)).toEqual(pending)
    getDb().exec('DROP TRIGGER reject_cancel')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(orch.startAgent).toHaveBeenCalledOnce()
  })

  it('cancel is idempotent — calling twice does not throw and emits only when a row existed', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')
    const ws = await import('../server/services/websocket-service.js')

    wakeupService.cancel(wsId, 'stopped') // nothing pending
    wakeupService.cancel(wsId, 'stopped')

    expect(ws.emitEphemeral).not.toHaveBeenCalled()
  })

  it('getPending returns null when no wakeup exists', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')
    expect(wakeupService.getPending(wsId)).toBeNull()
  })

  it('getPending returns targetAt and reason for a pending wakeup', async () => {
    const wakeupService = await import('../server/services/wakeup-service.js')

    wakeupService.schedule(wsId, 300, 'resume work', 'CI polling')
    const pending = wakeupService.getPending(wsId)
    expect(pending).toEqual({ targetAt: expect.any(String), reason: 'CI polling' })
  })

  describe('fire', () => {
    it('starts a fresh session for an unpinned wakeup when no controller is active', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)

      wakeupService.schedule(wsId, 60, 'do stuff', 'because')
      await vi.advanceTimersByTimeAsync(60_000)

      expect(orch.startAgent).toHaveBeenCalled()
      const callArgs = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[]
      expect(callArgs[0]).toBe(wsId)
      expect(callArgs[2]).toBe('do stuff')
      expect(callArgs[4]).toBe(false)
      expect(callArgs[6]).toBeUndefined()
      expect(wakeupService.getPending(wsId)).toBeNull()
    })

    it.each(['start', 'active session', 'auto-loop'])(
      'retries only cleanup across restart when deleting a wakeup fails after delivery via %s',
      async (delivery) => {
        const { closeDb, getDb } = await import('../server/db/index.js')
        const service = await import('../server/services/wakeup-service.js')
        const orch = await import('../server/services/agent/orchestrator.js')
        const loop = await import('../server/services/auto-loop-service.js')
        const ws = await import('../server/services/websocket-service.js')
        if (delivery === 'active session') {
          vi.mocked(orch.hasController).mockReturnValueOnce(true)
          vi.mocked(orch.deliverWakeupToActiveSession).mockResolvedValueOnce(true)
        }
        if (delivery === 'auto-loop') getDb().prepare('UPDATE workspaces SET auto_loop = 1 WHERE id = ?').run(wsId)
        service.schedule(wsId, 60, 'once', undefined, delivery === 'start' ? undefined : 'session-1')
        getDb().exec(`CREATE TRIGGER reject_cleanup BEFORE DELETE ON pending_wakeups
          BEGIN SELECT RAISE(ABORT, 'wakeup cleanup rejected'); END`)

        await vi.advanceTimersByTimeAsync(60_000)
        expect(service.getPending(wsId)).toBeNull()
        expect(service.isWakeupScheduled(wsId)).toBe(false)
        expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'wakeup:fired', {})
        expect(getDb().prepare('SELECT delivered_at FROM pending_wakeups').pluck().get()).toEqual(expect.any(String))
        await vi.advanceTimersByTimeAsync(15_000)
        service.suspendForShutdown()
        closeDb()
        getDb(dbPath)
        service.rehydrate()
        await vi.advanceTimersByTimeAsync(0)
        getDb().exec('DROP TRIGGER reject_cleanup')
        await vi.advanceTimersByTimeAsync(15_000)
        expect(orch.startAgent).toHaveBeenCalledTimes(delivery === 'start' ? 1 : 0)
        expect(orch.deliverWakeupToActiveSession).toHaveBeenCalledTimes(delivery === 'active session' ? 1 : 0)
        expect(loop.queueInstruction).toHaveBeenCalledTimes(delivery === 'auto-loop' ? 1 : 0)
        expect(service.getPending(wsId)).toBeNull()
        expect(getDb().prepare('SELECT * FROM pending_wakeups').get()).toBeUndefined()
        expect(vi.mocked(ws.emitEphemeral).mock.calls.filter(([, event]) => event === 'wakeup:fired')).toHaveLength(1)
      },
    )

    it('can finish delivery if only the receipt update is rejected', async () => {
      const { getDb } = await import('../server/db/index.js')
      const service = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      service.schedule(wsId, 60, 'once', undefined)
      getDb().exec(`CREATE TRIGGER reject_receipt BEFORE UPDATE ON pending_wakeups
        BEGIN SELECT RAISE(ABORT, 'receipt rejected'); END`)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(service.getPending(wsId)).toBeNull()
      service.rehydrate()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(orch.startAgent).toHaveBeenCalledOnce()
    })

    it('retries both failed writes without sending the accepted prompt again', async () => {
      const { getDb } = await import('../server/db/index.js')
      const service = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      service.schedule(wsId, 60, 'once', undefined)
      getDb().exec(`CREATE TRIGGER reject_receipt BEFORE UPDATE ON pending_wakeups
        BEGIN SELECT RAISE(ABORT, 'receipt rejected'); END;
        CREATE TRIGGER reject_cleanup BEFORE DELETE ON pending_wakeups
        BEGIN SELECT RAISE(ABORT, 'cleanup rejected'); END`)
      await vi.advanceTimersByTimeAsync(60_000)
      getDb().exec('DROP TRIGGER reject_receipt')
      await vi.advanceTimersByTimeAsync(15_000)
      getDb().exec('DROP TRIGGER reject_cleanup')
      service.rehydrate()
      await vi.advanceTimersByTimeAsync(0)
      expect(orch.startAgent).toHaveBeenCalledOnce()
      expect(service.getPending(wsId)).toBeNull()
    })

    it('remembers an in-flight acceptance during shutdown before restoring timers', async () => {
      const service = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      vi.mocked(orch.hasController).mockReturnValueOnce(true)
      let accept!: () => void
      vi.mocked(orch.deliverWakeupToActiveSession).mockReturnValueOnce(
        new Promise((resolve) => {
          accept = () => resolve(true)
        }),
      )
      service.schedule(wsId, 60, 'once', undefined, 'active')
      await vi.advanceTimersByTimeAsync(60_000)
      service.suspendForShutdown()
      accept()
      await vi.advanceTimersByTimeAsync(0)
      service.rehydrate()
      await vi.advanceTimersByTimeAsync(0)
      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(service.getPending(wsId)).toBeNull()
    })

    it('starts a replacement with no inherited delivery receipt after a failed cleanup and restart', async () => {
      const { getDb } = await import('../server/db/index.js')
      const service = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      service.schedule(wsId, 60, 'original', undefined)
      getDb().exec(`CREATE TRIGGER reject_cleanup BEFORE DELETE ON pending_wakeups
        BEGIN SELECT RAISE(ABORT, 'wakeup cleanup rejected'); END`)
      await vi.advanceTimersByTimeAsync(60_000)
      getDb().exec('DROP TRIGGER reject_cleanup')
      const replacement = service.schedule(wsId, 60, 'replacement', undefined)
      service.rehydrate()
      await vi.advanceTimersByTimeAsync(59_999)
      expect(service.getPending(wsId)).toEqual(replacement)
      await vi.advanceTimersByTimeAsync(1)
      expect(vi.mocked(orch.startAgent).mock.calls.map((call) => call[2])).toEqual(['original', 'replacement'])
      expect(service.getPending(wsId)).toBeNull()
    })

    it('leaves a replacement with a different creation time intact during cleanup retries', async () => {
      const { getDb } = await import('../server/db/index.js')
      const service = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const ws = await import('../server/services/websocket-service.js')
      service.schedule(wsId, 60, 'original', undefined)
      getDb().exec(`CREATE TRIGGER reject_cleanup BEFORE DELETE ON pending_wakeups
        BEGIN SELECT RAISE(ABORT, 'wakeup cleanup rejected'); END`)
      await vi.advanceTimersByTimeAsync(60_000)
      getDb().exec('DROP TRIGGER reject_cleanup')
      getDb()
        .prepare(
          "UPDATE pending_wakeups SET created_at = ?, reason = 'replacement', delivered_at = NULL WHERE workspace_id = ?",
        )
        .run(new Date().toISOString(), wsId)

      vi.mocked(ws.emitEphemeral).mockClear()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(service.getPending(wsId)?.reason).toBe('replacement')
      expect(orch.startAgent).toHaveBeenCalledOnce()
      expect(ws.emitEphemeral).not.toHaveBeenCalledWith(wsId, 'wakeup:fired', {})
    })

    it('resumes the session that scheduled the wakeup, not the latest one', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)

      wakeupService.schedule(wsId, 60, 'continue', 'soak', 'sess-original')
      await vi.advanceTimersByTimeAsync(60_000)

      const callArgs = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[]
      // startAgent(workspaceId, workingDir, prompt, model, resume, mode, existingSessionId, effort)
      expect(callArgs[4]).toBe(true)
      expect(callArgs[6]).toBe('sess-original')
    })

    it('gives up instead of retrying forever when starting the agent keeps failing', async () => {
      // startAgent throws permanently for an archived or purged workspace, and
      // for a session id that no longer resolves. Deferring on every failure
      // meant a 15 s loop writing to SQLite for the life of the process.
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const ws = await import('../server/services/websocket-service.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('Workspace is archived')
      })

      wakeupService.schedule(wsId, 60, 'do stuff', undefined)
      await vi.advanceTimersByTimeAsync(60_000)
      // Well past any sane number of retries.
      await vi.advanceTimersByTimeAsync(15_000 * 40)

      expect(wakeupService.getPending(wsId)).toBeNull()
      expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'wakeup:skipped', expect.anything())

      // clearAllMocks keeps implementations, so a throwing startAgent would
      // leak into the next test.
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => undefined)
    })

    it('delivers an expired wakeup once to the session that is still working', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const ws = await import('../server/services/websocket-service.js')
      vi.mocked(orch.hasController).mockReturnValue(true)
      vi.mocked(orch.deliverWakeupToActiveSession).mockResolvedValueOnce(true)
      try {
        wakeupService.schedule(wsId, 60, 'check background work', 'check logs', 'session-1')
        await vi.advanceTimersByTimeAsync(60_000)

        expect(orch.deliverWakeupToActiveSession).toHaveBeenCalledWith(wsId, 'check background work', 'session-1')
        expect(orch.startAgent).not.toHaveBeenCalled()
        expect(wakeupService.getPending(wsId)).toBeNull()
        expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'wakeup:fired', {})
        await vi.advanceTimersByTimeAsync(45_000)
        expect(orch.deliverWakeupToActiveSession).toHaveBeenCalledTimes(1)
      } finally {
        vi.mocked(orch.hasController).mockReturnValue(false)
      }
    })

    it('defers a fresh wakeup without injecting it into an active conversation', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const ws = await import('../server/services/websocket-service.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(true)

      wakeupService.schedule(wsId, 60, 'do stuff', undefined)
      await vi.advanceTimersByTimeAsync(60_000)

      expect(orch.deliverWakeupToActiveSession).not.toHaveBeenCalled()
      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(ws.emitEphemeral).toHaveBeenCalledWith(
        wsId,
        'wakeup:scheduled',
        expect.objectContaining({ reason: undefined }),
      )
      expect(wakeupService.getPending(wsId)).toEqual({ targetAt: expect.any(String), reason: undefined })

      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)
      await vi.advanceTimersByTimeAsync(15_000)

      expect(orch.startAgent).toHaveBeenCalledTimes(1)
      expect(vi.mocked(orch.startAgent).mock.calls[0]?.[4]).toBe(false)
      expect(wakeupService.getPending(wsId)).toBeNull()
    })

    it('retries a fresh wakeup after 15 seconds even when persisting the deferral fails', async () => {
      const { getDb } = await import('../server/db/index.js')
      const service = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      vi.mocked(orch.hasController).mockReturnValueOnce(true)
      const pending = service.schedule(wsId, 60, 'fresh prompt', undefined)
      getDb().exec(`CREATE TRIGGER reject_deferral BEFORE UPDATE ON pending_wakeups
        BEGIN SELECT RAISE(ABORT, 'wakeup deferral rejected'); END`)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(service.getPending(wsId)).toEqual(pending)
      getDb().exec('DROP TRIGGER reject_deferral')
      await vi.advanceTimersByTimeAsync(14_999)
      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(orch.deliverWakeupToActiveSession).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(orch.startAgent).toHaveBeenCalledOnce()
      expect(vi.mocked(orch.startAgent).mock.calls[0]?.[2]).toBe('fresh prompt')
      expect(service.getPending(wsId)).toBeNull()
    })

    it('keeps the wakeup pending and retries when startAgent throws', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      const ws = await import('../server/services/websocket-service.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)
      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockImplementation(() => {
        throw new Error('boom')
      })

      wakeupService.schedule(wsId, 60, 'do stuff', undefined)
      await vi.advanceTimersByTimeAsync(60_000)

      expect(ws.emitEphemeral).toHaveBeenCalledWith(wsId, 'wakeup:scheduled', expect.any(Object))
      expect(wakeupService.getPending(wsId)).toEqual({ targetAt: expect.any(String), reason: undefined })

      ;(orch.startAgent as ReturnType<typeof vi.fn>).mockReturnValue(undefined)
      await vi.advanceTimersByTimeAsync(15_000)

      expect(orch.startAgent).toHaveBeenCalledTimes(2)
      expect(wakeupService.getPending(wsId)).toBeNull()
    })

    it('replaces the <<autonomous-loop-dynamic>> sentinel with the continuation prompt at fire time', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)

      wakeupService.schedule(wsId, 60, '<<autonomous-loop-dynamic>>', undefined)
      await vi.advanceTimersByTimeAsync(60_000)

      const callArgs = (orch.startAgent as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[]
      expect(callArgs[2]).toBe('Continue where you left off.')
    })
  })

  describe('rehydrate', () => {
    it('registers a timer for a future pending wakeup', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)

      const { getDb } = await import('../server/db/index.js')
      const db = getDb()
      const future = new Date(Date.now() + 90_000).toISOString()
      db.prepare(
        `INSERT INTO pending_wakeups (workspace_id, target_at, prompt, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(wsId, future, 'resume', null, new Date().toISOString())

      wakeupService.rehydrate()
      await vi.advanceTimersByTimeAsync(90_000)

      expect(orch.startAgent).toHaveBeenCalled()
    })

    it('fires immediately a wakeup past-due by less than 5 min (grace window)', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')
      ;(orch.hasController as ReturnType<typeof vi.fn>).mockReturnValue(false)

      const { getDb } = await import('../server/db/index.js')
      const db = getDb()
      const past = new Date(Date.now() - 2 * 60 * 1000).toISOString()
      db.prepare(
        `INSERT INTO pending_wakeups (workspace_id, target_at, prompt, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(wsId, past, 'resume', null, new Date().toISOString())

      wakeupService.rehydrate()
      await vi.advanceTimersByTimeAsync(0)

      expect(orch.startAgent).toHaveBeenCalled()
    })

    it('deletes a wakeup past-due by more than 5 min without firing', async () => {
      const wakeupService = await import('../server/services/wakeup-service.js')
      const orch = await import('../server/services/agent/orchestrator.js')

      const { getDb } = await import('../server/db/index.js')
      const db = getDb()
      const veryPast = new Date(Date.now() - 10 * 60 * 1000).toISOString()
      db.prepare(
        `INSERT INTO pending_wakeups (workspace_id, target_at, prompt, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(wsId, veryPast, 'resume', null, new Date().toISOString())

      wakeupService.rehydrate()
      await vi.advanceTimersByTimeAsync(0)

      expect(orch.startAgent).not.toHaveBeenCalled()
      expect(wakeupService.getPending(wsId)).toBeNull()
    })

    describe('isWakeupScheduled', () => {
      it('returns false when no wakeup is pending for the workspace', async () => {
        const wakeupService = await import('../server/services/wakeup-service.js')
        expect(wakeupService.isWakeupScheduled(wsId)).toBe(false)
      })

      it('returns true once a wakeup is scheduled for the workspace', async () => {
        const wakeupService = await import('../server/services/wakeup-service.js')
        wakeupService.schedule(wsId, 120, 'check the CI run', 'test')
        expect(wakeupService.isWakeupScheduled(wsId)).toBe(true)
      })

      it('returns false for an unrelated workspace id', async () => {
        const wakeupService = await import('../server/services/wakeup-service.js')
        wakeupService.schedule(wsId, 120, 'check the CI run', 'test')
        expect(wakeupService.isWakeupScheduled('some-other-workspace')).toBe(false)
      })
    })
  })
})
