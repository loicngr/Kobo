import { ChildProcess } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { observeNativeSpawn } from '../../server/services/agent/engines/native-spawn.js'
import type { AgentEvent } from '../../server/services/agent/engines/types.js'
import { DEFAULT_MEMORY_LIMITS } from '../../shared/memory-limits.js'
import { resetDb } from '../helpers/reset-db.js'

vi.mock('../../server/services/websocket-service.js', () => ({ emit: vi.fn(), emitEphemeral: vi.fn() }))
vi.mock('../../server/services/settings-service.js', () => ({
  getMemoryLimits: () => ({ ...DEFAULT_MEMORY_LIMITS }),
  getGlobalSettings: () => ({ autoLoopMaxRetries: 5 }),
  getProjectSettings: () => ({ forge: 'none' }),
  getEffectiveSettings: () => ({ model: 'auto', sessionEndedScript: '', autoLoopDisabledScript: '' }),
  getEffectiveFinalization: () => ({ prompt: '' }),
}))
vi.mock('../../server/services/usage/poller.js', () => ({ refreshNow: vi.fn().mockResolvedValue(null) }))

async function fixture() {
  const workspace = await import('../../server/services/workspace-service.js')
  const orch = await import('../../server/services/agent/orchestrator.js')
  const { _registerEngineForTest } = await import('../../server/services/agent/engines/registry.js')
  const send = vi.fn()
  const compact = vi.fn(async () => {})
  const starts: import('../../server/services/agent/engines/types.js').StartOptions[] = []
  let alive = true
  const callbacks: Array<(event: AgentEvent) => void> = []
  _registerEngineForTest({
    id: 'claude-code',
    displayName: 'Claude',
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
    async start(options, onEvent) {
      starts.push(options)
      callbacks.push(onEvent)
      return {
        pid: undefined,
        engineSessionId: undefined,
        sendMessage: send,
        compactContext: compact,
        interrupt() {},
        async stop() {},
        isAlive: () => alive,
        resolvePendingUserInput: () => true,
      }
    },
  })
  const ws = workspace.createWorkspace({
    name: 'W',
    projectPath: '/tmp',
    sourceBranch: 'develop',
    workingBranch: 'compact',
  })
  workspace.updateWorkspaceStatus(ws.id, 'brainstorming')
  orch.startAgent(ws.id, '/tmp', 'Hello')
  await Promise.resolve()
  await Promise.resolve()
  return {
    ws,
    orch,
    workspace,
    send,
    callbacks,
    compact,
    starts,
    emit: (event: AgentEvent) => callbacks.at(-1)!(event),
    status: () => workspace.getWorkspace(ws.id)?.status,
    die: () => {
      alive = false
    },
  }
}

describe('workspace compaction lifecycle', () => {
  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    await resetDb()
  })

  it('only compacts the requested live session and rejects concurrent requests and pending questions', async () => {
    const f = await fixture()
    const sessionId = f.orch.getActiveSessionId(f.ws.id)!
    const { default: routes } = await import('../../server/routes/workspaces.js')
    const compact = (id: string) => routes.request(`/${f.ws.id}/sessions/${id}/compact`, { method: 'POST' })
    expect((await compact('stale')).status).toBe(404)
    let finish!: () => void
    f.compact.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    const request = compact(sessionId)
    await vi.waitFor(() => expect(f.compact).toHaveBeenCalledOnce())
    expect((await compact(sessionId)).status).toBe(409)
    finish()
    expect((await request).status).toBe(202)
    f.emit({
      kind: 'session:user-input-requested',
      requestKind: 'question',
      toolCallId: 'q',
      toolName: 'AskUserQuestion',
      payload: {},
    })
    await expect(f.orch.compactSessionContext(f.ws.id, sessionId)).rejects.toMatchObject({ status: 409 })
    expect(f.compact).toHaveBeenCalledTimes(1)
    expect(f.send).not.toHaveBeenCalled()
  })

  it('compacts the exact stopped conversation without reactivating the session or workspace', async () => {
    const f = await fixture()
    const sessionId = f.orch.getActiveSessionId(f.ws.id)!
    f.emit({ kind: 'session:started', engineSessionId: 'original-native-id' })
    f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    await vi.waitFor(() => expect(f.orch.hasController(f.ws.id)).toBe(false))
    const [before] = f.workspace.listSessions(f.ws.id)
    const wsStatus = f.status()
    const request = f.orch.compactSessionContext(f.ws.id, sessionId)
    expect(f.starts.at(-1)).toMatchObject({
      compactOnly: true,
      resumeFromEngineSessionId: 'original-native-id',
      prompt: '',
      readOnly: true,
    })
    expect(() => f.orch.startAgent(f.ws.id, '/tmp', 'intruder')).toThrow()
    await expect(f.orch.compactSessionContext(f.ws.id, sessionId)).rejects.toThrow()
    f.emit({ kind: 'session:compacting', active: true })
    f.emit({ kind: 'session:compacted' })
    f.emit({ kind: 'session:context-usage', usedTokens: 25, maxTokens: 200 })
    f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    await request
    expect(f.workspace.listSessions(f.ws.id)).toEqual([
      { ...before, contextUsage: expect.objectContaining({ usedTokens: 25 }) },
    ])
    expect(f.status()).toBe(wsStatus)
    expect(f.orch.hasController(f.ws.id)).toBe(false)
    expect(f.orch.agentCountForUpdate()).toBe(0)
  })

  it('reports an insufficient Claude history as a recoverable conflict after release', async () => {
    const f = await fixture()
    const sessionId = f.orch.getActiveSessionId(f.ws.id)!
    f.emit({ kind: 'session:started', engineSessionId: 'original-native-id' })
    f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    await vi.waitFor(() => expect(f.orch.hasController(f.ws.id)).toBe(false))
    const { default: routes } = await import('../../server/routes/workspaces.js')
    const request = routes.request(`/${f.ws.id}/sessions/${sessionId}/compact`, { method: 'POST' })
    await vi.waitFor(() => expect(f.starts.at(-1)?.compactOnly).toBe(true))
    f.emit({ kind: 'error', category: 'other', message: 'Not enough messages to compact.' })
    f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    const response = await request
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'context-too-short' })
    expect(f.status()).toBe('completed')
    expect(f.orch.agentCountForUpdate()).toBe(0)
  })

  it('refuses to report success without a native compaction boundary and releases the worktree on closure', async () => {
    const f = await fixture()
    const sessionId = f.orch.getActiveSessionId(f.ws.id)!
    f.emit({ kind: 'session:started', engineSessionId: 'original-native-id' })
    f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    await vi.waitFor(() => expect(f.orch.hasController(f.ws.id)).toBe(false))
    const request = f.orch.compactSessionContext(f.ws.id, sessionId)
    f.emit({ kind: 'session:ended', reason: 'error', exitCode: 1 })
    await expect(request).rejects.toThrow('without confirming compaction')
    expect(f.orch.agentCountForUpdate()).toBe(0)
    expect(f.status()).toBe('completed')
  })

  it.each(['sync', 'async', 'exhausted', 'started', 'stop', 'unrelated'] as const)(
    'handles a busy native executable during stopped compaction (%s)',
    async (mode) => {
      const f = await fixture()
      const sessionId = f.orch.getActiveSessionId(f.ws.id)!
      f.emit({ kind: 'session:started', engineSessionId: 'original-native-id' })
      f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
      await vi.waitFor(() => expect(f.orch.hasController(f.ws.id)).toBe(false))
      const { resolveEngine } = await import('../../server/services/agent/engines/registry.js')
      const engine = resolveEngine('claude-code')
      const normalStart = engine.start.bind(engine)
      const error = Object.assign(new Error('spawn ETXTBSY'), { code: 'ETXTBSY', syscall: 'spawn' })
      let attempts = 0
      vi.spyOn(engine, 'start').mockImplementation(async (options, onEvent) => {
        attempts++
        if (mode === 'exhausted' || attempts === 1) {
          if (mode === 'unrelated') throw error
          if (mode === 'started') options.onNativeSpawn?.('started')
          if (mode !== 'async')
            observeNativeSpawn(() => {
              throw error
            }, options.onNativeSpawn)
          const child = observeNativeSpawn(() => new ChildProcess(), options.onNativeSpawn)
          child.emit('error', error)
          onEvent({ kind: 'error', category: 'spawn_failed', message: error.message })
        } else onEvent({ kind: 'session:compacted' })
        onEvent({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
        return normalStart(options, onEvent)
      })
      const { default: routes } = await import('../../server/routes/workspaces.js')
      const response = routes.request(`/${f.ws.id}/sessions/${sessionId}/compact`, { method: 'POST' })
      if (mode === 'stop') {
        await vi.waitFor(() => expect(attempts).toBe(1))
        await f.orch.stopAgentAndWait(f.ws.id, 1000, 'shutdown')
      }
      const result = await response
      if (mode === 'sync' || mode === 'async') {
        expect(result.status).toBe(202)
        expect(attempts).toBe(2)
      } else if (mode === 'exhausted') {
        expect(result.status).toBe(503)
        expect(await result.json()).toMatchObject({ code: 'engine-executable-busy' })
        expect(attempts).toBe(4)
      } else {
        expect(result.status).toBe(mode === 'stop' ? 409 : 500)
        expect(attempts).toBe(1)
      }
    },
  )

  it.each<AgentEvent>([{ kind: 'session:compacting', active: false }, { kind: 'session:compacted' }])(
    'restores the previous state after $kind, even with duplicate starts',
    async (endEvent) => {
      const f = await fixture()
      f.emit({ kind: 'session:compacting', active: true })
      f.emit({ kind: 'session:compacting', active: true })
      expect(f.status()).toBe('compacting')
      f.emit(endEvent)
      expect(f.status()).toBe('brainstorming')
    },
  )

  it.each<AgentEvent>([
    { kind: 'message:text', messageId: 'child', text: 'Done', streaming: false },
    { kind: 'tool:call', messageId: 'child', toolCallId: 'tool', name: 'Read', input: {} },
    { kind: 'session:brainstorm-complete' },
    {
      kind: 'session:user-input-requested',
      requestKind: 'question',
      toolCallId: 'question',
      toolName: 'AskUserQuestion',
      payload: {},
    },
  ])('waits for the engine compaction signal when receiving $kind without parent provenance', async (event) => {
    const f = await fixture()
    f.emit({ kind: 'session:compacting', active: true })
    f.emit(event)
    expect(f.status()).toBe('compacting')
    f.emit({ kind: 'session:compacted' })
    expect(f.status()).toBe(event.kind === 'session:user-input-requested' ? 'awaiting-user' : 'brainstorming')
  })

  it('restores a pending question rather than executing', async () => {
    const f = await fixture()
    f.emit({
      kind: 'session:user-input-requested',
      requestKind: 'question',
      toolCallId: 'question',
      toolName: 'AskUserQuestion',
      payload: {},
    })
    f.emit({ kind: 'session:compacting', active: true })
    expect(f.status()).toBe('compacting')
    f.emit({ kind: 'session:compacted' })
    expect(f.status()).toBe('awaiting-user')
  })

  it('keeps compacting after answering an older pending question, then restores the original phase', async () => {
    const f = await fixture()
    f.emit({
      kind: 'session:user-input-requested',
      requestKind: 'question',
      toolCallId: 'question',
      toolName: 'AskUserQuestion',
      payload: {},
    })
    f.emit({ kind: 'session:compacting', active: true })
    await f.orch.answerPendingQuestion(f.ws.id, { Question: 'Answer' }, 'question')
    expect(f.status()).toBe('compacting')
    f.emit({ kind: 'session:compacted' })
    expect(f.status()).toBe('brainstorming')
  })

  it('blocks both delivery paths without cancelling a scheduled wakeup', async () => {
    const f = await fixture()
    const wakeup = await import('../../server/services/wakeup-service.js')
    wakeup.schedule(f.ws.id, 60, 'Check later', undefined)
    f.emit({ kind: 'session:compacting', active: true })
    await expect(f.orch.sendMessage(f.ws.id, 'New')).rejects.toThrow(/compacting/i)
    await expect(f.orch.sendMessageForFallback(f.ws.id, 'New')).rejects.toThrow(/compacting/i)
    expect(f.send).not.toHaveBeenCalled()
    expect(wakeup.getPending(f.ws.id)).not.toBeNull()
    await f.orch.stopAgentAndWait(f.ws.id)
  })

  it('keeps a scheduled wakeup when the user talks to the session', async () => {
    const f = await fixture()
    const wakeup = await import('../../server/services/wakeup-service.js')
    wakeup.schedule(f.ws.id, 60, 'Check later', undefined)
    await f.orch.sendMessage(f.ws.id, 'Hello')
    await f.orch.sendMessageForFallback(f.ws.id, 'Hello again')
    expect(f.send).toHaveBeenCalledTimes(2)
    expect(wakeup.getPending(f.ws.id)).not.toBeNull()
    await f.orch.stopAgentAndWait(f.ws.id)
  })

  it.each(['stop', 'end', 'error', 'dead', 'boot'])('clears compaction on %s', async (mode) => {
    const f = await fixture()
    f.emit({ kind: 'session:compacting', active: true })
    expect(f.status()).toBe('compacting')
    if (mode === 'stop') await f.orch.stopAgentAndWait(f.ws.id)
    else if (mode === 'end') f.emit({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    else if (mode === 'error') f.emit({ kind: 'session:ended', reason: 'error', exitCode: 1 })
    else if (mode === 'dead') {
      f.die()
      f.orch._runWatchdogForTest()
    } else f.orch.reconcileOrphanSessions()
    expect(f.status()).toBe(mode === 'end' ? 'completed' : mode === 'error' || mode === 'dead' ? 'error' : 'idle')
  })

  it('never broadcasts a late compaction start while stopping', async () => {
    const f = await fixture()
    const websocket = await import('../../server/services/websocket-service.js')
    const stop = f.orch.stopAgentAndWait(f.ws.id)
    vi.mocked(websocket.emitEphemeral).mockClear()
    f.emit({ kind: 'session:compacting', active: true })
    expect(
      vi
        .mocked(websocket.emitEphemeral)
        .mock.calls.some((call) => call[1] === 'agent:event' && (call[2] as AgentEvent).kind === 'session:compacting'),
    ).toBe(false)
    expect(f.status()).toBe('idle')
    await stop
  })

  it('ignores old controller compaction events after replacement', async () => {
    const f = await fixture()
    const old = f.callbacks[0]!
    old({ kind: 'session:compacting', active: true })
    await f.orch.stopAgentAndWait(f.ws.id)
    f.orch.startAgent(f.ws.id, '/tmp', 'Next')
    await Promise.resolve()
    await Promise.resolve()
    f.emit({ kind: 'session:started', engineSessionId: 'next' })
    f.emit({ kind: 'session:compacting', active: true })
    old({ kind: 'session:compacting', active: false })
    old({ kind: 'session:compacted' })
    expect(f.status()).toBe('compacting')
    f.emit({ kind: 'session:compacted' })
    expect(f.status()).toBe('executing')
    old({ kind: 'session:compacting', active: true })
    expect(f.status()).toBe('executing')
  })
})
