import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalEntry } from '../services/terminal-registry'
import { terminalMap } from '../services/terminal-registry'
import type { Workspace } from '../stores/workspace'

vi.mock('src/utils/notifications', () => ({ notify: vi.fn() }))

import { notify } from 'src/utils/notifications'

function fakeTerminalEntry(): TerminalEntry {
  return {
    terminal: { dispose: vi.fn() } as unknown as TerminalEntry['terminal'],
    fitAddon: {} as TerminalEntry['fitAddon'],
    ws: { onclose: () => {}, readyState: WebSocket.OPEN, close: vi.fn() } as unknown as WebSocket,
    exited: false,
    exitCode: null,
    error: null,
    container: document.createElement('div'),
    opened: true,
    onDataDisposable: { dispose: vi.fn() },
    disconnected: false,
    reconnectAttempt: 0,
    reconnectTimer: setTimeout(() => {}, 60_000),
  }
}

function workspaceFixture(status = 'executing'): Workspace {
  return {
    id: 'w1',
    name: 'Replacement workspace',
    sprintId: null,
    slackChannelId: null,
    projectPath: '/tmp/project',
    sourceBranch: 'main',
    workingBranch: 'feature/replacement',
    status,
    notionUrl: null,
    sentryUrl: null,
    notionPageId: null,
    model: 'claude-opus-4-5',
    engine: 'claude-code',
    reasoningEffort: 'normal',
    agentPermissionMode: 'bypass',
    devServerStatus: 'stopped',
    hasUnread: false,
    archivedAt: null,
    favoritedAt: null,
    prWatchDisabledAt: null,
    tags: [],
    description: null,
    agentDescription: null,
    initialPrompt: null,
    prChangesDismissedAt: null,
    prCiFailureDismissedAt: null,
    worktreePurgedAt: null,
    worktreePurgeRestoreData: null,
    autoLoop: false,
    autoLoopReady: false,
    noProgressStreak: 0,
    worktreePath: '/tmp/project/.worktrees/feature/replacement',
    worktreeOwned: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }
}

describe('websocket dispatch — AgentEvent side-effects to workspace store', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('refreshes known pin lists from a global invalidation and ignores malformed or replayed updates', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { usePinnedMessagesStore } = await import('../stores/pinned-messages.js')
    const pins = usePinnedMessagesStore()
    pins.list()
    pins.list('archived')
    pins.list('unrelated')
    const fetch = vi.spyOn(await import('../utils/api.js'), 'apiFetch').mockResolvedValue({ pins: [], hasMore: false })
    const socket = useWebSocketStore()
    socket._routeMessage({ type: 'pins:changed', payload: { workspaceId: 'archived' } })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/pinned-messages?limit=100&offset=0',
      '/api/pinned-messages?limit=100&offset=0&workspaceId=archived',
    ])
    fetch.mockClear()
    for (const workspaceId of [undefined, '', 1, [], {}]) {
      socket._routeMessage({ type: 'pins:changed', payload: { workspaceId } })
    }
    socket._replaying = true
    socket._routeMessage({ type: 'pins:changed', payload: { workspaceId: 'archived' } })
    expect(fetch).not.toHaveBeenCalled()
    fetch.mockRestore()
  })

  it('updates workspace tags immediately without accepting malformed events', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture()]
    store.archivedWorkspaces = [{ ...workspaceFixture(), id: 'archived', archivedAt: '2026-01-01' }]
    const socket = useWebSocketStore()
    for (const workspaceId of ['w1', 'archived']) {
      socket._routeMessage({ type: 'workspace:tags-updated', workspaceId, payload: { tags: ['API'] } })
      socket._routeMessage({ type: 'workspace:tags-updated', workspaceId, payload: { tags: [42] } })
    }
    expect(store.workspaces[0]!.tags).toEqual(['API'])
    expect(store.archivedWorkspaces[0]!.tags).toEqual(['API'])
    socket._routeMessage({ type: 'workspace:tags-updated', workspaceId: 'w1', payload: { tags: [] } })
    expect(store.workspaces[0]!.tags).toEqual([])
  })

  it('routes durable review status and clears it with a null payload', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useAutoLoopReviewStore } = await import('../stores/auto-loop-review.js')
    const status = { reviewSessionId: 'review', originalSessionId: 'original', phase: 'unknown', error: null }
    const socket = useWebSocketStore()
    socket._routeMessage({ type: 'review:return-status', workspaceId: 'w1', payload: status })
    expect(useAutoLoopReviewStore().returns.w1).toEqual(status)
    socket._routeMessage(JSON.parse('{"type":"review:return-status","workspaceId":"w1","payload":null}'))
    expect(useAutoLoopReviewStore().returns.w1).toBeNull()
  })

  it('routes final review updates into the configuration and chat state', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useAutoLoopReviewStore } = await import('../stores/auto-loop-review.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    store.autoLoopStates.w1 = {
      auto_loop: true,
      auto_loop_ready: true,
      no_progress_streak: 0,
      tasks_done: 1,
      tasks_total: 1,
      crons_count: 0,
    }
    const status = {
      configuration: { engine: 'codex', model: 'auto', reasoningEffort: 'high', additionalInstructions: '' },
      state: 'reviewing',
      cycle: 2,
      findingsCount: null,
      reason: null,
      reviewSessionId: 'review',
      originalSessionId: 'original',
    }
    useWebSocketStore()._routeMessage({ type: 'autoloop:final-review', workspaceId: 'w1', payload: status })
    expect(useAutoLoopReviewStore().finalReviews.w1).toEqual(status)
    expect(store.autoLoopStates.w1.finalReview).toEqual(status)
  })

  it('updates the Slack channel link from a global event', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture()]
    useWebSocketStore()._routeMessage({
      type: 'workspace:slack-channel-updated',
      payload: { workspaceId: 'w1', slackChannelId: 'C1' },
    })
    expect(store.workspaces[0]?.slackChannelId).toBe('C1')
  })

  it('updates the workspace Slack trigger and clears it when its channel changes', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture()]
    const socket = useWebSocketStore()
    socket._routeMessage({
      type: 'workspace:slack-trigger-text-updated',
      payload: { workspaceId: 'w1', slackTriggerText: 'projet: alpha' },
    })
    expect(store.workspaces[0]?.slackTriggerText).toBe('projet: alpha')
    socket._routeMessage({
      type: 'workspace:slack-channel-updated',
      payload: { workspaceId: 'w1', slackChannelId: 'C2', slackTriggerText: null },
    })
    expect(store.workspaces[0]?.slackTriggerText).toBeNull()
  })

  it('updates the question mirror mode from a global event and ignores an unknown mode', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture()]
    const route = (slackQuestionMirror: unknown) =>
      useWebSocketStore()._routeMessage({
        type: 'workspace:slack-question-mirror-updated',
        payload: { workspaceId: 'w1', slackQuestionMirror },
      })
    route('always')
    route('sometimes')
    expect(store.workspaces[0]?.slackQuestionMirror).toBe('always')
  })

  it('routes global release checks without a workspace subscription or activity item', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useUpdateStore } = await import('../stores/update.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const addActivity = vi.spyOn(useWorkspaceStore(), 'addActivityItem')
    useWebSocketStore()._routeMessage({
      type: 'kobo:update-checked',
      payload: { currentVersion: '1.9.0', latestVersion: '1.10.0' },
    })
    expect(useUpdateStore().availableVersion).toBe('1.10.0')
    expect(addActivity).not.toHaveBeenCalled()
  })

  it('refreshes workspace status when a quota wait ends without starting an agent', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture('quota')]
    store.setPendingQuotaBackoff('w1', {
      targetAt: '2026-09-09T18:00:00Z',
      resetsAt: null,
      source: 'fallback_ladder',
      reason: 'quota',
    })
    const refresh = vi.spyOn(store, 'fetchWorkspaces').mockResolvedValue(undefined)

    useWebSocketStore()._routeMessage({
      type: 'agent:quota-backoff-cancelled',
      workspaceId: 'w1',
      payload: { reason: 'completed' },
    })

    expect(store.pendingQuotaBackoffs.w1).toBeUndefined()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('restores busy controls and clears the retry banner after quota recovery', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture('quota')]
    store.setPendingQuotaBackoff('w1', {
      targetAt: '2026-09-09T18:00:00Z',
      resetsAt: null,
      source: 'fallback_ladder',
      reason: 'quota',
    })
    useWebSocketStore()._routeMessage({ type: 'agent:quota-recovered', workspaceId: 'w1', payload: {} })
    expect(store.workspaces[0]?.status).toBe('executing')
    expect(store.pendingQuotaBackoffs.w1).toBeUndefined()
  })

  it('marks a completed turn as visually settled without changing the workspace status', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture('executing')]
    ws.selectedWorkspaceId = 'w1'
    ws.setActiveAgentSession('w1', 'session-1')

    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent('w1', { kind: 'turn:completed' }, undefined, undefined, 'session-1')

    expect(ws.workspaces[0]?.status).toBe('executing')
    expect((ws as unknown as { settledAgentSessionIds: Record<string, string> }).settledAgentSessionIds.w1).toBe(
      'session-1',
    )
  })

  it('clears a visually settled turn when a new session starts', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture('executing')]
    ;(ws as unknown as { settledAgentSessionIds: Record<string, string> }).settledAgentSessionIds = {
      w1: 'session-1',
    }

    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent(
      'w1',
      { kind: 'session:started', engineSessionId: 'engine-2' },
      undefined,
      undefined,
      'session-2',
    )

    expect(
      (ws as unknown as { settledAgentSessionIds: Record<string, string> }).settledAgentSessionIds.w1,
    ).toBeUndefined()
  })

  it('does not regress local status from quota to error when session:ended follows a quota hit', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [
      {
        id: 'w1',
        name: 'Quota workspace',
        sprintId: null,
        slackChannelId: null,
        projectPath: '/tmp/project',
        sourceBranch: 'main',
        workingBranch: 'feature/quota',
        status: 'quota',
        notionUrl: null,
        sentryUrl: null,
        notionPageId: null,
        model: 'claude-opus-4-5',
        engine: 'claude-code',
        reasoningEffort: 'normal',
        agentPermissionMode: 'bypass',
        devServerStatus: 'stopped',
        hasUnread: false,
        archivedAt: null,
        favoritedAt: null,
        prWatchDisabledAt: null,
        tags: [],
        description: null,
        agentDescription: null,
        initialPrompt: null,
        prChangesDismissedAt: null,
        prCiFailureDismissedAt: null,
        worktreePurgedAt: null,
        worktreePurgeRestoreData: null,
        autoLoop: true,
        autoLoopReady: true,
        noProgressStreak: 0,
        worktreePath: '/tmp/project/.worktrees/feature/quota',
        worktreeOwned: true,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ]
    vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    vi.spyOn(ws, 'finalizeRunningSubagents').mockImplementation(() => {})
    const { _setReplayingForDispatch, dispatchAgentEvent } = await import('../stores/websocket.js')

    _setReplayingForDispatch(true)
    try {
      dispatchAgentEvent('w1', { kind: 'session:ended', reason: 'error', exitCode: 1 })
    } finally {
      _setReplayingForDispatch(false)
    }

    expect(ws.workspaces[0]?.status).toBe('quota')
  })

  it('targets the session carried by an agent question', async () => {
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent(
      'w1',
      {
        kind: 'session:user-input-requested',
        requestKind: 'question',
        toolCallId: 'q1',
        toolName: 'AskUserQuestion',
        payload: {},
      },
      undefined,
      undefined,
      'session-exact',
    )
    expect(notify).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      'w1',
      // 'inherit' is a setting, not a sound.
      undefined,
      expect.anything(),
      expect.anything(),
      { workspaceId: 'w1', sessionId: 'session-exact' },
      { question: true },
    )
  })

  it('routes subagent:progress events to workspaceStore.upsertSubagent', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const spy = vi.spyOn(ws, 'upsertSubagent')
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent('w1', {
      kind: 'subagent:progress',
      toolCallId: 't1',
      status: 'done',
      totalTokens: 100,
      threadIds: ['thread-1'],
    })
    expect(spy).toHaveBeenCalledWith(
      'w1',
      expect.objectContaining({ toolUseId: 't1', status: 'done', totalTokens: 100, threadIds: ['thread-1'] }),
    )
  })

  it('keeps a single subagent card for a task reported under its tool_use_id and its task_id', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent('w1', {
      kind: 'subagent:progress',
      toolCallId: 'toolu_01Uq',
      taskId: 'a3120',
      status: 'running',
    })
    dispatchAgentEvent('w1', { kind: 'subagent:progress', toolCallId: 'toolu_01Uq', taskId: 'a3120', status: 'done' })
    dispatchAgentEvent('w1', { kind: 'subagent:progress', toolCallId: 'a3120', taskId: 'a3120', status: 'running' })
    expect(Object.values(ws.subagents.w1 ?? {}).map((s) => s.status)).toEqual(['running'])

    dispatchAgentEvent('w1', { kind: 'subagent:progress', toolCallId: 'toolu_01Uq', taskId: 'a3120', status: 'done' })
    expect(Object.values(ws.subagents.w1 ?? {}).map((s) => s.status)).toEqual(['done'])
  })

  it('ignores a late progress after a terminal event but reopens the card on a started relaunch', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    const statuses = () => Object.values(ws.subagents.w1 ?? {}).map((s) => s.status)
    dispatchAgentEvent('w1', {
      kind: 'subagent:progress',
      toolCallId: 'toolu_1',
      taskId: 't1',
      status: 'running',
      phase: 'started',
      ambient: true,
    })
    dispatchAgentEvent('w1', { kind: 'subagent:progress', toolCallId: 'toolu_1', taskId: 't1', status: 'failed' })
    dispatchAgentEvent('w1', {
      kind: 'subagent:progress',
      toolCallId: 'toolu_1',
      taskId: 't1',
      status: 'running',
      phase: 'progress',
    })
    expect(statuses()).toEqual(['failed'])
    expect(Object.values(ws.subagents.w1 ?? {})[0]?.ambient).toBe(true)

    dispatchAgentEvent('w1', {
      kind: 'subagent:progress',
      toolCallId: 'toolu_1',
      taskId: 't1',
      status: 'running',
      phase: 'started',
    })
    expect(statuses()).toEqual(['running'])
  })

  it('sets the transient compacting flag on session:compacting and clears it on session:compacted', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    expect(stream.isCompacting('w1')).toBe(false)

    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true })
    expect(stream.isCompacting('w1')).toBe(true)
    // Ephemeral: it must NOT enter the persisted event stream.
    expect(stream.eventsFor('w1')).toHaveLength(0)

    dispatchAgentEvent('w1', { kind: 'session:compacted' })
    expect(stream.isCompacting('w1')).toBe(false)
  })

  it('shows manual compaction only in the targeted historical session while guarding workspace sends', async () => {
    const { dispatchAgentEvent, useWebSocketStore } = await import('../stores/websocket.js')
    const socket = useWebSocketStore()
    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true }, undefined, undefined, 'historical')
    expect(socket.isViewingCompaction('w1', 'historical')).toBe(true)
    expect(socket.isViewingCompaction('w1', 'other')).toBe(false)
    expect(socket.isCompacting('w1', 'other')).toBe(true)
    dispatchAgentEvent('w1', { kind: 'session:compacted' }, undefined, undefined, 'historical')
    expect(socket.isViewingCompaction('w1', 'historical')).toBe(false)
  })

  it('clears the compacting flag when the session ends mid-compaction', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    vi.spyOn(ws, 'finalizeRunningSubagents').mockImplementation(() => {})
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true })
    expect(stream.isCompacting('w1')).toBe(true)

    dispatchAgentEvent('w1', { kind: 'session:ended', reason: 'completed', exitCode: 0 })
    expect(stream.isCompacting('w1')).toBe(false)
  })

  it('ignores workspace-wide effects when a superseded session ends after its replacement starts', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture()]
    const fetchWorkspaces = vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    const finalizeRunningSubagents = vi.spyOn(ws, 'finalizeRunningSubagents')
    const flushQueuedMessage = vi.spyOn(ws, 'flushQueuedMessage')
    vi.mocked(notify).mockClear()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent(
      'w1',
      { kind: 'session:started', engineSessionId: 'engine-A' },
      undefined,
      undefined,
      'session-A',
    )
    dispatchAgentEvent(
      'w1',
      { kind: 'session:started', engineSessionId: 'engine-B' },
      undefined,
      undefined,
      'session-B',
    )
    ws.enqueuePending('w1', {
      kind: 'question',
      toolCallId: 'pending-A',
      toolName: 'AskUserQuestion',
      input: {},
      agentSessionId: 'session-A',
    })
    ws.enqueuePending('w1', {
      kind: 'permission',
      toolCallId: 'pending-B',
      toolName: 'Bash',
      toolInput: {},
      agentSessionId: 'session-B',
    })
    ws.queueMessage('w1', 'queued for A', 'session-A')
    ws.queueMessage('w1', 'queued for B', 'session-B')
    dispatchAgentEvent(
      'w1',
      { kind: 'subagent:progress', toolCallId: 'subagent-B', status: 'running' },
      undefined,
      undefined,
      'session-B',
    )
    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true }, undefined, undefined, 'session-B')

    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0 },
      undefined,
      undefined,
      'session-A',
    )

    const activeSessions = ws.activeAgentSessionIds
    expect(stream.eventsFor('w1').at(-1)).toEqual({ kind: 'session:ended', reason: 'completed', exitCode: 0 })
    expect(stream.sessionIdsFor('w1').at(-1)).toBe('session-A')
    expect(ws.peekPending('w1')?.agentSessionId).toBe('session-B')
    expect(ws.getQueuedMessage('w1', 'session-A')).toBeUndefined()
    expect(ws.getQueuedMessage('w1', 'session-B')?.content).toBe('queued for B')
    expect(ws.workspaces[0]?.status).toBe('executing')
    expect(activeSessions.w1).toBe('session-B')
    expect(stream.isCompacting('w1')).toBe(true)
    expect(ws.subagents.w1?.['subagent-B']?.status).toBe('running')
    expect(fetchWorkspaces).not.toHaveBeenCalled()
    // Only the ended session's own cards are finalized.
    expect(finalizeRunningSubagents).toHaveBeenCalledTimes(1)
    expect(finalizeRunningSubagents).toHaveBeenCalledWith('w1', 'session-A')
    expect(flushQueuedMessage).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()

    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0 },
      undefined,
      undefined,
      'session-B',
    )

    expect(ws.peekPending('w1')).toBeUndefined()
    expect(ws.getQueuedMessage('w1', 'session-B')).toBeUndefined()
    expect(ws.workspaces[0]?.status).toBe('completed')
    expect(activeSessions.w1).toBeUndefined()
    expect(stream.isCompacting('w1')).toBe(false)
    expect(ws.subagents.w1?.['subagent-B']?.status).toBe('done')
    expect(fetchWorkspaces).toHaveBeenCalledTimes(1)
    expect(finalizeRunningSubagents).toHaveBeenCalledTimes(2)
    expect(finalizeRunningSubagents).toHaveBeenLastCalledWith('w1')
    expect(flushQueuedMessage).toHaveBeenCalledWith('w1', 'session-B')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('finalizes only the superseded session cards when it ends after its replacement started', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture()]
    vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent('w1', { kind: 'session:started', engineSessionId: 'e-A' }, undefined, undefined, 'session-A')
    dispatchAgentEvent(
      'w1',
      { kind: 'subagent:progress', toolCallId: 'card-A', status: 'running' },
      undefined,
      undefined,
      'session-A',
    )
    dispatchAgentEvent('w1', { kind: 'session:started', engineSessionId: 'e-B' }, undefined, undefined, 'session-B')
    dispatchAgentEvent(
      'w1',
      { kind: 'subagent:progress', toolCallId: 'card-B', status: 'running' },
      undefined,
      undefined,
      'session-B',
    )

    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0 },
      undefined,
      undefined,
      'session-A',
    )

    expect(ws.activeAgentSessionIds.w1).toBe('session-B')
    expect(ws.subagents.w1?.['card-A']?.status).toBe('done')
    expect(ws.subagents.w1?.['card-B']?.status).toBe('running')
  })

  it('keeps the historical termination path when no active session identity is known', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture()]
    ws.queueMessage('w1', 'legacy queued message', 'session-legacy')
    const fetchWorkspaces = vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    const flushQueuedMessage = vi.spyOn(ws, 'flushQueuedMessage')
    vi.mocked(notify).mockClear()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true })
    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0 },
      undefined,
      undefined,
      'session-legacy',
    )

    expect(ws.activeAgentSessionIds.w1).toBeUndefined()
    expect(ws.workspaces[0]?.status).toBe('completed')
    expect(stream.isCompacting('w1')).toBe(false)
    expect(ws.getQueuedMessage('w1', 'session-legacy')).toBeUndefined()
    expect(flushQueuedMessage).toHaveBeenCalledWith('w1', 'session-legacy')
    expect(fetchWorkspaces).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('honors a durable superseded marker without relying on local ownership context', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture()]
    ws.setActiveAgentSession('w1', 'session-A')
    ws.enqueuePending('w1', {
      kind: 'question',
      toolCallId: 'pending-A',
      toolName: 'AskUserQuestion',
      input: {},
      agentSessionId: 'session-A',
    })
    ws.queueMessage('w1', 'queued for A', 'session-A')
    ws.queueMessage('w1', 'queued for B', 'session-B')
    ws.upsertSubagent('w1', { toolUseId: 'subagent-B', status: 'running', sessionId: 'session-B' })
    const fetchWorkspaces = vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    const finalizeRunningSubagents = vi.spyOn(ws, 'finalizeRunningSubagents')
    const flushQueuedMessage = vi.spyOn(ws, 'flushQueuedMessage')
    vi.mocked(notify).mockClear()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true })

    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0, superseded: true },
      undefined,
      undefined,
      'session-A',
    )

    expect(stream.eventsFor('w1').at(-1)).toEqual({
      kind: 'session:ended',
      reason: 'completed',
      exitCode: 0,
      superseded: true,
    })
    expect(ws.peekPending('w1')).toBeUndefined()
    expect(ws.getQueuedMessage('w1', 'session-A')).toBeUndefined()
    expect(ws.getQueuedMessage('w1', 'session-B')?.content).toBe('queued for B')
    expect(ws.activeAgentSessionIds.w1).toBeUndefined()
    expect(ws.workspaces[0]?.status).toBe('executing')
    expect(stream.isCompacting('w1')).toBe(true)
    expect(ws.subagents.w1?.['subagent-B']?.status).toBe('running')
    expect(fetchWorkspaces).not.toHaveBeenCalled()
    // Only the ended session's own cards are finalized.
    expect(finalizeRunningSubagents).toHaveBeenCalledTimes(1)
    expect(finalizeRunningSubagents).toHaveBeenCalledWith('w1', 'session-A')
    expect(flushQueuedMessage).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()

    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0 },
      undefined,
      undefined,
      'session-B',
    )

    expect(ws.getQueuedMessage('w1', 'session-B')).toBeUndefined()
    expect(ws.workspaces[0]?.status).toBe('completed')
    expect(stream.isCompacting('w1')).toBe(false)
    expect(ws.subagents.w1?.['subagent-B']?.status).toBe('done')
    expect(fetchWorkspaces).toHaveBeenCalledTimes(1)
    expect(finalizeRunningSubagents).toHaveBeenCalledTimes(2)
    expect(finalizeRunningSubagents).toHaveBeenLastCalledWith('w1')
    expect(flushQueuedMessage).toHaveBeenCalledWith('w1', 'session-B')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('does not clear a replacement owner on a marked termination from another session', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.setActiveAgentSession('w1', 'session-B')
    ws.queueMessage('w1', 'queued for A', 'session-A')
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0, superseded: true },
      undefined,
      undefined,
      'session-A',
    )

    expect(ws.activeAgentSessionIds.w1).toBe('session-B')
    expect(ws.getQueuedMessage('w1', 'session-A')).toBeUndefined()
  })

  it('clears the active owner when an anonymous legacy session end applies global effects', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture()]
    ws.setActiveAgentSession('w1', 'session-B')
    vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    vi.mocked(notify).mockClear()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent('w1', { kind: 'session:ended', reason: 'completed', exitCode: 0 })

    expect(ws.activeAgentSessionIds.w1).toBeUndefined()
    expect(ws.workspaces[0]?.status).toBe('completed')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('waits for the engine before flagging a sent `/compact` command', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()

    vi.spyOn(wsStore, '_send').mockReturnValue(true)
    expect(stream.isCompacting('w1')).toBe(false)
    wsStore.sendChatMessage('w1', '/compact')
    expect(stream.isCompacting('w1')).toBe(false)
  })

  it.each([false, true])('blocks chat sends while persisted status is compacting (force=%s)', async (force) => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture('compacting')]
    const socket = useWebSocketStore()
    const send = vi.spyOn(socket, '_send').mockReturnValue(true)
    expect(socket.sendChatMessage('w1', 'keep this draft', 's1', undefined, force)).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(ws.workspaces[0]?.status).toBe('compacting')
    ws.updateWorkspaceFromEvent('w1', { status: 'executing' })
    expect(socket.sendChatMessage('w1', 'keep this draft', 's1')).toBe(true)
  })

  it('does not enter compaction when the compact command could not be sent', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const socket = useWebSocketStore()
    vi.spyOn(socket, '_send').mockReturnValue(false)
    expect(socket.sendChatMessage('w1', '/compact')).toBe(false)
    expect(useAgentStreamStore().isCompacting('w1')).toBe(false)
  })

  it('blocks sends from the start of live compaction until it ends', async () => {
    const { useWebSocketStore, dispatchAgentEvent } = await import('../stores/websocket.js')
    const socket = useWebSocketStore()
    const send = vi.spyOn(socket, '_send').mockReturnValue(true)
    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true })
    expect(socket.sendChatMessage('w1', 'later')).toBe(false)
    expect(send).not.toHaveBeenCalled()
    dispatchAgentEvent('w1', { kind: 'session:compacting', active: false })
    expect(socket.sendChatMessage('w1', 'later')).toBe(true)
  })

  it('does not change live compaction while replaying historical output', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const { dispatchAgentEvent, _setReplayingForDispatch } = await import('../stores/websocket.js')
    const stream = useAgentStreamStore()
    stream.setCompacting('w1', true)
    _setReplayingForDispatch(true)
    try {
      dispatchAgentEvent('w1', { kind: 'message:text', messageId: 'old', text: 'past', streaming: false })
      expect(stream.isCompacting('w1')).toBe(true)
      stream.setCompacting('w1', false)
      dispatchAgentEvent('w1', { kind: 'session:compacting', active: true })
      expect(stream.isCompacting('w1')).toBe(false)
    } finally {
      _setReplayingForDispatch(false)
    }
  })

  it('updates all LLM settings when a review starts or restores its original configuration', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const workspace = useWorkspaceStore()
    workspace.workspaces = [workspaceFixture()]
    const socket = useWebSocketStore()
    const review = { engine: 'codex', model: 'gpt-5.4', reasoningEffort: 'xhigh', agentPermissionMode: 'strict' }
    socket._routeMessage({ type: 'workspace:configuration', workspaceId: 'w1', payload: review })
    expect(workspace.workspaces[0]).toMatchObject(review)
    const original = {
      engine: 'claude-code',
      model: 'claude-opus-4-7',
      reasoningEffort: 'high',
      agentPermissionMode: 'bypass',
    }
    socket._routeMessage({ type: 'workspace:configuration', workspaceId: 'w1', payload: original })
    expect(workspace.workspaces[0]).toMatchObject(original)
    socket._routeMessage({ type: 'workspace:configuration', workspaceId: 'w1', payload: { engine: 'invalid' } })
    expect(workspace.workspaces[0]).toMatchObject(original)
  })

  it('receives authoritative compaction status and ignores an old session status', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const ws = useWorkspaceStore()
    ws.workspaces = [workspaceFixture()]
    ws.setActiveAgentSession('w1', 'current')
    const socket = useWebSocketStore()
    socket._routeMessage({
      type: 'workspace:status',
      workspaceId: 'w1',
      payload: { status: 'compacting', sessionId: 'current' },
    })
    expect(ws.workspaces[0]?.status).toBe('compacting')
    expect(socket.isCompacting('w1')).toBe(true)
    socket._routeMessage({
      type: 'workspace:status',
      workspaceId: 'w1',
      payload: { status: 'executing', sessionId: 'old' },
    })
    expect(ws.workspaces[0]?.status).toBe('compacting')
    socket._routeMessage({
      type: 'workspace:status',
      workspaceId: 'w1',
      payload: { status: 'brainstorming', sessionId: 'current' },
    })
    expect(socket.isCompacting('w1')).toBe(false)
    expect(ws.workspaces[0]?.status).toBe('brainstorming')
  })

  it('ignores compaction signals and output from a superseded session', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    store.setActiveAgentSession('w1', 'current')
    const stream = useAgentStreamStore()
    dispatchAgentEvent('w1', { kind: 'session:compacting', active: true }, undefined, undefined, 'old')
    expect(stream.isCompacting('w1')).toBe(false)
    stream.setCompacting('w1', true)
    dispatchAgentEvent(
      'w1',
      { kind: 'message:text', messageId: 'old', text: 'past', streaming: false },
      undefined,
      undefined,
      'old',
    )
    expect(stream.isCompacting('w1')).toBe(true)
  })

  it('retains queued content when compaction blocks an automatic flush', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture('compacting')]
    const send = vi.spyOn(useWebSocketStore(), '_send').mockReturnValue(true)
    store.queueMessage('w1', 'queued draft', 's1')
    store.flushQueuedMessage('w1', 's1')
    expect(store.getQueuedMessage('w1', 's1')?.content).toBe('queued draft')
    expect(send).not.toHaveBeenCalled()
    store.updateWorkspaceFromEvent('w1', { status: 'completed' })
    store.flushQueuedMessage('w1', 's1')
    expect(store.getQueuedMessage('w1', 's1')).toBeUndefined()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('reconciles a missed compaction end from a fresh workspace snapshot', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    store.workspaces = [workspaceFixture('compacting')]
    useAgentStreamStore().setCompacting('w1', true)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify([workspaceFixture('executing')]), { status: 200 })),
    )
    try {
      await store.fetchWorkspaces()
      expect(useWebSocketStore().isCompacting('w1')).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not set the compacting flag for a regular message', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()

    wsStore.sendChatMessage('w1', 'compact the code please')
    expect(stream.isCompacting('w1')).toBe(false)
  })

  it('reports that a chat message was not sent while the WebSocket is disconnected', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()

    expect(wsStore.sendChatMessage('w1', 'do not lose this message')).toBe(false)
  })

  it('does not elevate permissions on an ExitPlanMode tool event', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    store.workspaces = [{ ...workspaceFixture(), agentPermissionMode: 'plan' }]
    const persist = vi.spyOn(store, 'updateAgentPermissionMode').mockResolvedValue(undefined)
    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm1',
      toolCallId: 'exit-plan',
      name: 'ExitPlanMode',
      input: {},
    })
    expect(store.workspaces[0].agentPermissionMode).toBe('plan')
    expect(persist).not.toHaveBeenCalled()
  })

  it('accumulates TaskCreate calls into the agent todos panel (Claude Code ≥ v0.3.142)', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    // Real TaskCreate input shape captured from the SDK (subject/description/activeForm).
    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm1',
      toolCallId: 'tc1',
      name: 'TaskCreate',
      input: { subject: 'Arroser les plantes', description: 'desc', activeForm: 'Arrosage' },
    })
    dispatchAgentEvent('w1', {
      kind: 'tool:result',
      toolCallId: 'tc1',
      output: 'Task #1 created successfully: Arroser les plantes',
      isError: false,
    })
    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm1',
      toolCallId: 'tc2',
      name: 'TaskCreate',
      input: { subject: 'Trier la boîte mail', activeForm: 'Tri' },
    })
    dispatchAgentEvent('w1', {
      kind: 'tool:result',
      toolCallId: 'tc2',
      output: 'Task #2 created successfully: Trier la boîte mail',
      isError: false,
    })

    const todos = ws.agentTodos.w1 ?? []
    expect(todos.map((t) => t.content)).toEqual(['Arroser les plantes', 'Trier la boîte mail'])
    expect(todos.every((t) => t.status === 'pending')).toBe(true)
    expect(todos.map((t) => t.taskNumber)).toEqual([1, 2])
  })

  it('applies TaskUpdate by #N and normalizes running → in_progress', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm',
      toolCallId: 'a',
      name: 'TaskCreate',
      input: { subject: 'T1' },
    })
    dispatchAgentEvent('w1', {
      kind: 'tool:result',
      toolCallId: 'a',
      output: 'Task #1 created successfully: T1',
      isError: false,
    })
    // Real TaskUpdate shape: `{ taskId: '<n>', status }` (camelCase, string id).
    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm',
      toolCallId: 'b',
      name: 'TaskUpdate',
      input: { taskId: '1', status: 'running' },
    })

    const todos = ws.agentTodos.w1 ?? []
    expect(todos[0]?.status).toBe('in_progress')

    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm',
      toolCallId: 'c',
      name: 'TaskUpdate',
      input: { taskId: '1', status: 'completed' },
    })
    expect((ws.agentTodos.w1 ?? [])[0]?.status).toBe('completed')
  })

  it('TaskUpdate with status "deleted" removes the row (real shape)', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { dispatchAgentEvent } = await import('../stores/websocket.js')

    for (const [id, n, subject] of [
      ['a', 1, 'Plantes'],
      ['b', 2, 'Mail'],
      ['c', 3, 'Café'],
    ] as const) {
      dispatchAgentEvent('w1', {
        kind: 'tool:call',
        messageId: 'm',
        toolCallId: id,
        name: 'TaskCreate',
        input: { subject },
      })
      dispatchAgentEvent('w1', {
        kind: 'tool:result',
        toolCallId: id,
        output: `Task #${n} created successfully: ${subject}`,
        isError: false,
      })
    }
    expect((ws.agentTodos.w1 ?? []).length).toBe(3)

    // Real deletion: TaskUpdate { taskId: '2', status: 'deleted' }.
    dispatchAgentEvent('w1', {
      kind: 'tool:call',
      messageId: 'm',
      toolCallId: 'd',
      name: 'TaskUpdate',
      input: { taskId: '2', status: 'deleted' },
    })

    expect((ws.agentTodos.w1 ?? []).map((t) => t.content)).toEqual(['Plantes', 'Café'])
  })

  it('triggers a git refresh 3 s after a `gh pr create` Bash tool:call', async () => {
    vi.useFakeTimers()
    try {
      const { useWorkspaceStore } = await import('../stores/workspace.js')
      const ws = useWorkspaceStore()
      const spy = vi.spyOn(ws, 'triggerGitRefresh')
      const { dispatchAgentEvent } = await import('../stores/websocket.js')

      dispatchAgentEvent('w1', {
        kind: 'tool:call',
        messageId: 'm1',
        toolCallId: 'c1',
        name: 'Bash',
        input: { command: 'gh pr create --title "X" --body "Y"', description: 'open PR' },
      })

      expect(spy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(3000)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does NOT trigger git refreshes or a branch resync while replaying history', async () => {
    vi.useFakeTimers()
    const { dispatchAgentEvent, _setReplayingForDispatch } = await import('../stores/websocket.js')
    try {
      const { useWorkspaceStore } = await import('../stores/workspace.js')
      const ws = useWorkspaceStore()
      const refresh = vi.spyOn(ws, 'triggerGitRefresh')
      const resync = vi.spyOn(ws, 'resyncWorkspaceBranch').mockResolvedValue(undefined as never)

      _setReplayingForDispatch(true)
      dispatchAgentEvent('w1', {
        kind: 'tool:call',
        messageId: 'm1',
        toolCallId: 'c1',
        name: 'Bash',
        input: { command: 'git branch -m new && gh pr create --title X', description: 'rename' },
      })

      vi.advanceTimersByTime(5000)
      expect(refresh).not.toHaveBeenCalled()
      expect(resync).not.toHaveBeenCalled()
    } finally {
      _setReplayingForDispatch(false)
      vi.useRealTimers()
    }
  })

  it('does NOT trigger a git refresh for `gh pr view` (read-only)', async () => {
    vi.useFakeTimers()
    try {
      const { useWorkspaceStore } = await import('../stores/workspace.js')
      const ws = useWorkspaceStore()
      const spy = vi.spyOn(ws, 'triggerGitRefresh')
      const { dispatchAgentEvent } = await import('../stores/websocket.js')

      dispatchAgentEvent('w1', {
        kind: 'tool:call',
        messageId: 'm1',
        toolCallId: 'c1',
        name: 'Bash',
        input: { command: 'gh pr view feature/foo', description: 'inspect PR' },
      })

      vi.advanceTimersByTime(5000)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('routes usage:snapshot to workspaceStore.applyUsageSnapshot', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    const spy = vi.spyOn(store, 'applyUsageSnapshot')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()

    ;(wsStore as unknown as { _routeMessage: (msg: Record<string, unknown>) => void })._routeMessage({
      type: 'usage:snapshot',
      payload: {
        providerId: 'claude-code',
        snapshot: {
          providerId: 'claude-code',
          status: 'ok',
          buckets: [],
          fetchedAt: '2026-04-29T14:30:00Z',
        },
      },
    })

    expect(spy).toHaveBeenCalledWith({
      providerId: 'claude-code',
      snapshot: expect.objectContaining({ status: 'ok' }),
    })
  })

  it.each(['question', 'permission'] as const)(
    'keeps chat blocked when a %s arrives during compaction',
    async (requestKind) => {
      const { useWorkspaceStore } = await import('../stores/workspace.js')
      const { useWebSocketStore, dispatchAgentEvent } = await import('../stores/websocket.js')
      const store = useWorkspaceStore()
      store.workspaces = [workspaceFixture('compacting')]
      const socket = useWebSocketStore()
      const send = vi.spyOn(socket, '_send').mockReturnValue(true)
      vi.mocked(notify).mockClear()
      dispatchAgentEvent(
        'w1',
        {
          kind: 'session:user-input-requested',
          requestKind,
          toolCallId: 'pending-during-compaction',
          toolName: requestKind === 'question' ? 'AskUserQuestion' : 'Bash',
          payload: { question: 'Proceed?' },
        },
        undefined,
        undefined,
        'current',
      )
      expect(store.workspaces[0]?.status).toBe('compacting')
      expect(store.peekPending('w1')?.kind).toBe(requestKind)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(socket.sendChatMessage('w1', 'draft', 'current', undefined, true)).toBe(false)
      expect(send).not.toHaveBeenCalled()
    },
  )

  it('routes session:user-input-requested(question) to enqueuePending as a question item', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const spy = vi.spyOn(ws, 'enqueuePending')
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    const input = { questions: [{ question: 'Q?', options: [{ label: 'A' }] }] }
    dispatchAgentEvent(
      'w1',
      {
        kind: 'session:user-input-requested',
        requestKind: 'question',
        toolCallId: 'tc-1',
        toolName: 'AskUserQuestion',
        payload: input,
      },
      undefined,
      undefined,
      'agent-sess-A',
    )
    expect(spy).toHaveBeenCalledWith('w1', {
      kind: 'question',
      toolCallId: 'tc-1',
      toolName: 'AskUserQuestion',
      input,
      agentSessionId: 'agent-sess-A',
    })
    const head = ws.peekPending('w1')
    expect(head?.kind).toBe('question')
    expect(head?.toolCallId).toBe('tc-1')
  })

  it('routes session:user-input-requested(permission) to enqueuePending as a permission item', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const spy = vi.spyOn(ws, 'enqueuePending')
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    const toolInput = { command: 'rm -rf /' }
    dispatchAgentEvent(
      'w1',
      {
        kind: 'session:user-input-requested',
        requestKind: 'permission',
        toolCallId: 'tc-2',
        toolName: 'Bash',
        payload: toolInput,
      },
      undefined,
      undefined,
      'agent-sess-B',
    )
    expect(spy).toHaveBeenCalledWith('w1', {
      kind: 'permission',
      toolCallId: 'tc-2',
      toolName: 'Bash',
      toolInput,
      agentSessionId: 'agent-sess-B',
    })
    const head = ws.peekPending('w1')
    expect(head?.kind).toBe('permission')
  })

  it('clearPendingForSession on session:ended drops items of that session', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    vi.spyOn(ws, 'fetchWorkspaces').mockResolvedValue()
    vi.spyOn(ws, 'finalizeRunningSubagents').mockImplementation(() => {})
    ws.enqueuePending('w1', {
      kind: 'question',
      toolCallId: 'tc-A',
      toolName: 'AskUserQuestion',
      input: {},
      agentSessionId: 'sess-A',
    })
    ws.enqueuePending('w1', {
      kind: 'permission',
      toolCallId: 'tc-B',
      toolName: 'Bash',
      toolInput: {},
      agentSessionId: 'sess-B',
    })
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent(
      'w1',
      { kind: 'session:ended', reason: 'completed', exitCode: 0 },
      undefined,
      undefined,
      'sess-A',
    )
    const head = ws.peekPending('w1')
    expect(head?.toolCallId).toBe('tc-B')
  })

  it('clears pending deferred on session:started for THE SAME session', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.setPendingDeferred('w1', {
      toolCallId: 'tc-1',
      toolName: 'AskUserQuestion',
      input: {},
      agentSessionId: 'agent-sess-A',
    })
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent(
      'w1',
      { kind: 'session:started', engineSessionId: 'sess-1' },
      undefined,
      undefined,
      'agent-sess-A',
    )
    expect(ws.getPendingDeferred('w1')).toBeUndefined()
  })

  it('does NOT clear pending deferred when a different session starts', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.setPendingDeferred('w1', {
      toolCallId: 'tc-1',
      toolName: 'AskUserQuestion',
      input: {},
      agentSessionId: 'agent-sess-A',
    })
    const { dispatchAgentEvent } = await import('../stores/websocket.js')
    dispatchAgentEvent(
      'w1',
      { kind: 'session:started', engineSessionId: 'sess-2' },
      undefined,
      undefined,
      'agent-sess-B',
    )
    expect(ws.getPendingDeferred('w1')?.toolCallId).toBe('tc-1')
  })

  it('rebuilds the latest active session identity during event replay', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const socket = useWebSocketStore()
    const event = (id: string, sessionId: string, payload: Record<string, unknown>): Record<string, unknown> => ({
      id,
      workspaceId: 'w1',
      type: 'agent:event',
      payload,
      createdAt: `2026-01-01T00:00:0${id}.000Z`,
      sessionId,
    })

    socket._routeMessage({
      type: 'sync:response',
      payload: {
        events: [
          event('1', 'session-A', { kind: 'session:started', engineSessionId: 'engine-A' }),
          event('2', 'session-B', { kind: 'session:started', engineSessionId: 'engine-B' }),
          event('3', 'session-A', { kind: 'session:ended', reason: 'completed', exitCode: 0 }),
        ],
      },
    })

    expect(ws.activeAgentSessionIds.w1).toBe('session-B')

    socket._routeMessage({
      type: 'sync:response',
      payload: {
        events: [
          event('1', 'session-A', { kind: 'session:started', engineSessionId: 'engine-A' }),
          event('2', 'session-B', { kind: 'session:started', engineSessionId: 'engine-B' }),
          event('3', 'session-A', { kind: 'session:ended', reason: 'completed', exitCode: 0 }),
          event('4', 'session-B', { kind: 'session:ended', reason: 'completed', exitCode: 0 }),
        ],
      },
    })

    expect(ws.activeAgentSessionIds.w1).toBeUndefined()
  })

  it('appends a reconnect delta without replacing the existing stream and advances the cursor', async () => {
    const { useAgentStreamStore } = await import('../stores/agent-stream.js')
    const stream = useAgentStreamStore()
    stream.reset(
      'w1',
      [{ kind: 'message:text', messageId: 'old', text: 'before disconnect', streaming: false }],
      ['2026-01-01T00:00:00.000Z'],
      { oldestId: '10', hasMoreOlder: true, sessionIds: ['session-A'], eventIds: ['10'] },
    )
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const socket = useWebSocketStore()
    socket.lastEventId = '10'

    socket._routeMessage({
      type: 'sync:response',
      payload: {
        mode: 'delta',
        events: [
          {
            id: '11',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'message:text', messageId: 'new', text: 'after reconnect', streaming: false },
            createdAt: '2026-01-01T00:00:01.000Z',
            sessionId: 'session-A',
          },
        ],
      },
    })

    expect(stream.eventsFor('w1')).toHaveLength(2)
    expect(stream.eventIdsFor('w1')).toEqual(['10', '11'])
    expect(socket.lastEventId).toBe('11')
  })

  it('does not use an ephemeral event id as the replay cursor', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const socket = useWebSocketStore()
    socket.lastEventId = 'persisted-1'

    socket._routeMessage({
      id: 'ephemeral-2',
      replayable: false,
      workspaceId: 'w1',
      type: 'workspace:unread',
      payload: { hasUnread: true },
    } as never)

    expect(socket.lastEventId).toBe('persisted-1')
  })

  it('removes only ended-session queued messages while replaying persisted events', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.queueMessage('w1', 'queued for A', 'session-A')
    ws.queueMessage('w1', 'queued for B', 'session-B')
    const { useWebSocketStore } = await import('../stores/websocket.js')

    useWebSocketStore()._routeMessage({
      type: 'sync:response',
      payload: {
        events: [
          {
            id: '1',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'session:started', engineSessionId: 'engine-B' },
            createdAt: '2026-01-01T00:00:01.000Z',
            sessionId: 'session-B',
          },
          {
            id: '2',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'session:ended', reason: 'completed', exitCode: 0, superseded: true },
            createdAt: '2026-01-01T00:00:02.000Z',
            sessionId: 'session-A',
          },
        ],
      },
    })

    expect(ws.getQueuedMessage('w1', 'session-A')).toBeUndefined()
    expect(ws.getQueuedMessage('w1', 'session-B')?.content).toBe('queued for B')
    expect(ws.activeAgentSessionIds.w1).toBe('session-B')
  })

  it('clears replay ownership when a persisted legacy session end has no session id', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    ws.setActiveAgentSession('w1', 'session-B')
    const { useWebSocketStore } = await import('../stores/websocket.js')

    useWebSocketStore()._routeMessage({
      type: 'sync:response',
      payload: {
        events: [
          {
            id: '1',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'session:ended', reason: 'completed', exitCode: 0 },
            createdAt: '2026-01-01T00:00:01.000Z',
          },
        ],
      },
    })

    expect(ws.activeAgentSessionIds.w1).toBeUndefined()
  })

  it('finalizes only the ended session running sub-agents while replaying persisted events', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const event = (id: string, sessionId: string, payload: Record<string, unknown>): Record<string, unknown> => ({
      id,
      workspaceId: 'w1',
      type: 'agent:event',
      payload,
      createdAt: `2026-01-01T00:00:0${id}.000Z`,
      sessionId,
    })

    useWebSocketStore()._routeMessage({
      type: 'sync:response',
      payload: {
        events: [
          event('1', 'session-A', { kind: 'session:started', engineSessionId: 'engine-A' }),
          event('2', 'session-A', { kind: 'subagent:progress', toolCallId: 'sub-A', status: 'running' }),
          event('3', 'session-A', { kind: 'subagent:progress', toolCallId: 'sub-A-failed', status: 'failed' }),
          event('4', 'session-A', { kind: 'session:ended', reason: 'killed', exitCode: null }),
          event('5', 'session-B', { kind: 'session:started', engineSessionId: 'engine-B' }),
          event('6', 'session-B', { kind: 'subagent:progress', toolCallId: 'sub-B', status: 'running' }),
        ],
      },
    })

    expect(ws.subagents.w1?.['sub-A']?.status).toBe('done')
    expect(ws.subagents.w1?.['sub-A-failed']?.status).toBe('failed')
    expect(ws.subagents.w1?.['sub-B']?.status).toBe('running')
    expect(ws.activeAgentSessionIds.w1).toBe('session-B')
  })

  it('keeps a newer session running sub-agents when an older session end is replayed after them', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWorkspaceStore()
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const event = (id: string, sessionId: string, payload: Record<string, unknown>): Record<string, unknown> => ({
      id,
      workspaceId: 'w1',
      type: 'agent:event',
      payload,
      createdAt: `2026-01-01T00:00:0${id}.000Z`,
      sessionId,
    })

    useWebSocketStore()._routeMessage({
      type: 'sync:response',
      payload: {
        events: [
          event('1', 'session-A', { kind: 'session:started', engineSessionId: 'engine-A' }),
          event('2', 'session-A', { kind: 'subagent:progress', toolCallId: 'sub-A', status: 'running' }),
          event('3', 'session-B', { kind: 'session:started', engineSessionId: 'engine-B' }),
          event('4', 'session-B', { kind: 'subagent:progress', toolCallId: 'sub-B', status: 'running' }),
          event('5', 'session-A', { kind: 'session:ended', reason: 'killed', exitCode: null, superseded: true }),
        ],
      },
    })

    expect(ws.subagents.w1?.['sub-A']?.status).toBe('done')
    expect(ws.subagents.w1?.['sub-B']?.status).toBe('running')
    expect(ws.subagents.w1?.['sub-B']?.sessionId).toBe('session-B')
  })
})

describe('_routeMessage — workspace:worktree-purged', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('refreshes the archived workspace list on a worktree-purged event', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const wsStore = useWebSocketStore()
    const workspaceStore = useWorkspaceStore()
    workspaceStore.archivedLoaded = true
    const fetchArchivedSpy = vi.spyOn(workspaceStore, 'fetchArchivedWorkspaces').mockResolvedValue(undefined)
    const fetchSpy = vi.spyOn(workspaceStore, 'fetchWorkspaces').mockResolvedValue(undefined)

    // _routeMessage is a private-by-convention action (prefixed `_`) but is
    // still a public Pinia action — callable directly in tests.
    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'workspace:worktree-purged',
      workspaceId: 'ws_1',
      payload: { worktreePurgedAt: '2026-08-07T00:00:00.000Z' },
    })

    expect(fetchSpy).toHaveBeenCalled()
    expect(fetchArchivedSpy).toHaveBeenCalled()
  })
})

describe('_routeMessage — user:message reconciliation', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('adopts the server timestamp on the matching optimistic entry instead of duplicating it', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const wsStore = useWebSocketStore()
    const workspaceStore = useWorkspaceStore()

    // Optimistic entry stamped by a browser clock that runs ahead of the
    // server (the WSL2 scenario: browser on Windows, server in the Linux VM).
    const optimisticTimestamp = '2026-08-29T15:20:05.000Z'
    workspaceStore.addActivityItem('w1', {
      id: 'user-1756480805000',
      type: 'text',
      content: 'hello agent',
      timestamp: optimisticTimestamp,
      meta: { sender: 'user', pending: true },
    })

    const serverTimestamp = '2026-08-29T15:19:17.000Z'
    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      id: 'evt-server-1',
      workspaceId: 'w1',
      type: 'user:message',
      payload: { content: 'hello agent', sender: 'user' },
      createdAt: serverTimestamp,
      sessionId: 'session-1',
    })

    const items = workspaceStore.activityFeeds.w1 ?? []
    expect(items).toHaveLength(1)
    expect(items[0]?.timestamp).toBe(serverTimestamp)
    expect(items[0]?.id).toBe('evt-server-1')
    expect(items[0]?.sessionId).toBe('session-1')
  })

  it('deduplicates a confirmed message replay after the agent has responded', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const ws = useWebSocketStore()
    const store = useWorkspaceStore()
    store.addActivityItem('w1', {
      id: 'user-local',
      type: 'text',
      content: 'hello',
      timestamp: '2026-08-29T15:20:00Z',
      sessionId: 's1',
      meta: { sender: 'user', pending: true, optimistic: true },
    })
    const event = {
      id: 'persisted-id',
      workspaceId: 'w1',
      sessionId: 's1',
      type: 'user:message',
      payload: { content: 'hello', sender: 'user' },
    }
    ws._routeMessage(event)
    store.addActivityItem('w1', {
      id: 'reply',
      type: 'text',
      content: 'response',
      timestamp: '2026-08-29T15:20:01Z',
      sessionId: 's1',
      meta: { sender: 'agent' },
    })
    ws._routeMessage(event)
    expect(store.activityFeeds.w1).toHaveLength(2)
    expect(store.activityFeedIds.w1?.has('persisted-id')).toBe(true)
    expect(store.activityFeedIds.w1?.has('user-local')).toBe(false)
    expect(store.activityCounts.w1?.userMessages).toBe(1)
    // A second genuine send with the same content must remain a separate message.
    ws._routeMessage({ ...event, id: 'second-persisted-id' })
    expect(store.activityFeeds.w1).toHaveLength(3)
  })

  it('reconciles the local send even when pending was cleared before confirmation', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const store = useWorkspaceStore()
    store.addActivityItem('w1', {
      id: 'user-local',
      type: 'text',
      content: 'hello',
      timestamp: '2026-08-29T15:20:00Z',
      sessionId: 's1',
      meta: { sender: 'user', pending: false, optimistic: true },
    })
    useWebSocketStore()._routeMessage({
      id: 'persisted-id',
      workspaceId: 'w1',
      sessionId: 's1',
      type: 'user:message',
      payload: { content: 'hello', sender: 'user' },
    })
    expect(store.activityFeeds.w1).toHaveLength(1)
    expect(store.activityFeeds.w1?.[0]?.id).toBe('persisted-id')
    expect(store.activityFeeds.w1?.[0]?.meta?.optimistic).toBe(false)
  })

  it('keeps the optimistic timestamp when the server event carries no createdAt', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const wsStore = useWebSocketStore()
    const workspaceStore = useWorkspaceStore()

    const optimisticTimestamp = '2026-08-29T15:20:05.000Z'
    workspaceStore.addActivityItem('w1', {
      id: 'user-1756480805000',
      type: 'text',
      content: 'hello agent',
      timestamp: optimisticTimestamp,
      meta: { sender: 'user', pending: true },
    })

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      workspaceId: 'w1',
      type: 'user:message',
      payload: { content: 'hello agent', sender: 'user' },
      sessionId: 'session-1',
    })

    const items = workspaceStore.activityFeeds.w1 ?? []
    expect(items).toHaveLength(1)
    expect(items[0]?.timestamp).toBe(optimisticTimestamp)
  })

  it('does not reconcile a non-matching pending entry, appending a separate item instead', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const wsStore = useWebSocketStore()
    const workspaceStore = useWorkspaceStore()

    workspaceStore.addActivityItem('w1', {
      id: 'user-1',
      type: 'text',
      content: 'first message',
      timestamp: '2026-08-29T15:20:05.000Z',
      meta: { sender: 'user', pending: true },
    })

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      id: 'evt-server-2',
      workspaceId: 'w1',
      type: 'user:message',
      payload: { content: 'second message', sender: 'user' },
      createdAt: '2026-08-29T15:19:17.000Z',
      sessionId: 'session-1',
    })

    const items = workspaceStore.activityFeeds.w1 ?? []
    expect(items).toHaveLength(2)
  })
})

describe('_routeMessage — sync:response truncation', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('re-requests the remaining backlog when a sync:response is truncated', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()
    const sent: unknown[] = []
    ;(wsStore as unknown as { _send: (frame: unknown) => void })._send = (frame: unknown) => sent.push(frame)

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'sync:response',
      payload: {
        mode: 'delta',
        truncated: true,
        events: [
          {
            id: 'evt-1',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'message:end', messageId: 'm1' },
            createdAt: new Date().toISOString(),
            replayable: true,
          },
        ],
      },
    })

    expect(wsStore.lastEventId).toBe('evt-1')
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'sync:request',
        payload: expect.objectContaining({ lastEventId: 'evt-1' }),
      }),
    )
  })

  it('does NOT re-request when a sync:response is not truncated', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()
    const sent: unknown[] = []
    ;(wsStore as unknown as { _send: (frame: unknown) => void })._send = (frame: unknown) => sent.push(frame)

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'sync:response',
      payload: {
        mode: 'delta',
        truncated: false,
        events: [
          {
            id: 'evt-1',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'message:end', messageId: 'm1' },
            createdAt: new Date().toISOString(),
            replayable: true,
          },
        ],
      },
    })

    expect(wsStore.lastEventId).toBe('evt-1')
    expect(sent).toEqual([])
  })

  it('does not treat a follow-up truncated response as drain-completion (stays in-progress, no re-sync)', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()
    const sent: unknown[] = []
    ;(wsStore as unknown as { _send: (frame: unknown) => void })._send = (frame: unknown) => sent.push(frame)
    ;(wsStore as unknown as { _drainInProgress: boolean })._drainInProgress = true
    ;(wsStore as unknown as { _workspacesToRefreshAfterDrain: Set<string> })._workspacesToRefreshAfterDrain.add(
      'other-ws',
    )

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'sync:response',
      payload: {
        mode: 'delta',
        truncated: true,
        events: [
          {
            id: 'evt-2',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'message:end', messageId: 'm2' },
            createdAt: new Date().toISOString(),
            replayable: true,
          },
        ],
      },
    })

    expect((wsStore as unknown as { _drainInProgress: boolean })._drainInProgress).toBe(true)
    expect(
      (wsStore as unknown as { _workspacesToRefreshAfterDrain: Set<string> })._workspacesToRefreshAfterDrain.has(
        'other-ws',
      ),
    ).toBe(true)
  })
})

describe('_routeMessage — workspace:deleted', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    terminalMap.clear()
  })

  it('disposes the terminal, clears the matching selected workspace, and refreshes both lists', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const wsStore = useWebSocketStore()
    const workspaceStore = useWorkspaceStore()
    workspaceStore.selectedWorkspaceId = 'ws_1'
    workspaceStore.archivedLoaded = true
    const send = vi.spyOn(wsStore, '_send').mockReturnValue(true)
    wsStore._drainInProgress = true
    wsStore.subscribe('ws_1')
    const entry = fakeTerminalEntry()
    terminalMap.set('ws_1', entry)
    const fetchSpy = vi.spyOn(workspaceStore, 'fetchWorkspaces').mockResolvedValue(undefined)
    const fetchArchivedSpy = vi.spyOn(workspaceStore, 'fetchArchivedWorkspaces').mockResolvedValue(undefined)

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'workspace:deleted',
      workspaceId: 'ws_1',
      payload: { workspaceId: 'ws_1' },
    })

    expect(send).toHaveBeenCalledWith({ type: 'unsubscribe', payload: { workspaceId: 'ws_1' } })
    expect(wsStore._workspacesToRefreshAfterDrain.has('ws_1')).toBe(false)
    expect(terminalMap.has('ws_1')).toBe(false)
    expect(entry.terminal.dispose).toHaveBeenCalled()
    expect(workspaceStore.selectedWorkspaceId).toBeNull()
    expect(fetchSpy).toHaveBeenCalled()
    expect(fetchArchivedSpy).toHaveBeenCalled()
  })

  it('does not clear the selected workspace when a different workspace is deleted', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const wsStore = useWebSocketStore()
    const workspaceStore = useWorkspaceStore()
    workspaceStore.selectedWorkspaceId = 'ws_selected'
    vi.spyOn(workspaceStore, 'fetchWorkspaces').mockResolvedValue(undefined)

    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'workspace:deleted',
      workspaceId: 'ws_other',
      payload: { workspaceId: 'ws_other' },
    })

    expect(workspaceStore.selectedWorkspaceId).toBe('ws_selected')
  })
})

describe('_routeMessage — subscribe-vs-drain self-heal', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('re-syncs workspaces that were subscribed mid-drain once the drain completes', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()
    const sent: unknown[] = []
    ;(wsStore as unknown as { _send: (frame: unknown) => void })._send = (frame: unknown) => sent.push(frame)

    // A truncated sync:response starts a drain round.
    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'sync:response',
      payload: {
        mode: 'delta',
        truncated: true,
        events: [
          {
            id: 'evt-1',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'message:end', messageId: 'm1' },
            createdAt: new Date().toISOString(),
            replayable: true,
          },
        ],
      },
    })
    expect((wsStore as unknown as { _drainInProgress: boolean })._drainInProgress).toBe(true)

    // The user opens/subscribes to a different workspace mid-drain — its own
    // immediate sync:request still fires normally, and it's queued for a
    // final re-sync once the drain settles.
    sent.length = 0
    wsStore.subscribe('other-ws')
    expect(
      (wsStore as unknown as { _workspacesToRefreshAfterDrain: Set<string> })._workspacesToRefreshAfterDrain.has(
        'other-ws',
      ),
    ).toBe(true)
    expect(sent).toContainEqual({ type: 'subscribe', payload: { workspaceId: 'other-ws' } })
    expect(sent).toContainEqual({ type: 'sync:request', payload: { workspaceIds: ['other-ws'] } })

    // The final, non-truncated response arrives — the drain completes.
    sent.length = 0
    ;(wsStore as unknown as { _routeMessage: (msg: unknown) => void })._routeMessage({
      type: 'sync:response',
      payload: {
        mode: 'delta',
        truncated: false,
        events: [
          {
            id: 'evt-2',
            workspaceId: 'w1',
            type: 'agent:event',
            payload: { kind: 'message:end', messageId: 'm2' },
            createdAt: new Date().toISOString(),
            replayable: true,
          },
        ],
      },
    })

    expect((wsStore as unknown as { _drainInProgress: boolean })._drainInProgress).toBe(false)
    expect(
      (wsStore as unknown as { _workspacesToRefreshAfterDrain: Set<string> })._workspacesToRefreshAfterDrain.size,
    ).toBe(0)
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'sync:request',
        payload: expect.objectContaining({ workspaceIds: ['other-ws'] }),
      }),
    )
  })

  it('does not fire a spurious re-sync when subscribe() happens outside a drain', async () => {
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const wsStore = useWebSocketStore()
    const sent: unknown[] = []
    ;(wsStore as unknown as { _send: (frame: unknown) => void })._send = (frame: unknown) => sent.push(frame)

    wsStore.subscribe('other-ws')

    expect(
      (wsStore as unknown as { _workspacesToRefreshAfterDrain: Set<string> })._workspacesToRefreshAfterDrain.size,
    ).toBe(0)
    expect(sent).toEqual([
      { type: 'subscribe', payload: { workspaceId: 'other-ws' } },
      { type: 'sync:request', payload: { workspaceIds: ['other-ws'] } },
    ])
  })
})

describe('worktree restoration HTTP/WebSocket convergence', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('applies another tab restoration immediately and rejects earlier list responses', async () => {
    const { useWorkspaceStore } = await import('../stores/workspace.js')
    const { useWebSocketStore } = await import('../stores/websocket.js')
    const store = useWorkspaceStore()
    const restored = workspaceFixture('idle')
    const purged = { ...restored, archivedAt: 'before', worktreePurgedAt: 'before' }
    store.archivedLoaded = true
    store.archivedWorkspaces = [purged]
    store.selectedWorkspaceId = 'w1'
    let finish!: (response: Response) => void
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve
          }),
      )
      .mockResolvedValueOnce(Response.json([restored]))
      .mockResolvedValueOnce(Response.json([]))
    vi.stubGlobal('fetch', fetchMock)
    const stale = store.fetchWorkspaces()
    useWebSocketStore()._routeMessage({
      type: 'workspace:worktree-restored',
      workspaceId: 'w1',
      payload: { workspace: restored },
    })
    expect(store.workspaces).toEqual([restored])
    expect(store.archivedWorkspaces).toEqual([])
    await vi.waitFor(() => expect(store.loading).toBe(false))
    finish(Response.json([]))
    await stale
    expect(store.workspaces).toEqual([restored])
    expect(store.selectedWorkspaceId).toBe('w1')
    // A later purge still refreshes both lists normally.
    fetchMock.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([purged]))
    useWebSocketStore()._routeMessage({ type: 'workspace:worktree-purged', workspaceId: 'w1', payload: {} })
    await vi.waitFor(() => {
      expect(store.workspaces).toEqual([])
      expect(store.archivedWorkspaces).toEqual([purged])
    })
  })

  it.each(['before', 'after'])(
    'keeps one active row when the restored event arrives %s HTTP completion',
    async (order) => {
      const { useWorkspaceStore } = await import('../stores/workspace.js')
      const { useWebSocketStore } = await import('../stores/websocket.js')
      const store = useWorkspaceStore()
      const restored = workspaceFixture('idle')
      store.archivedLoaded = true
      store.archivedWorkspaces = [{ ...restored, archivedAt: 'before', worktreePurgedAt: 'before' }]
      store.selectedWorkspaceId = 'w1'
      store.activityFeeds.w1 = []
      const feed = store.activityFeeds.w1
      let finish!: (response: unknown) => void
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) => {
          if (url.endsWith('/restore-worktree'))
            return new Promise((resolve) => {
              finish = resolve
            })
          return Promise.resolve(Response.json(url.endsWith('/archived') ? [] : [restored]))
        }),
      )
      const pending = store.restoreWorktree('w1')
      const dispatch = async () => {
        useWebSocketStore()._routeMessage({
          type: 'workspace:worktree-restored',
          workspaceId: 'w1',
          payload: { workspace: restored },
        })
        await vi.waitFor(() => {
          expect(store.workspaces).toEqual([restored])
          expect(store.archivedWorkspaces).toEqual([])
          expect(store.loading).toBe(false)
        })
      }
      if (order === 'before') await dispatch()
      finish({ ok: true, json: async () => ({ workspace: restored, outcome: 'restored', source: 'local-branch' }) })
      await pending
      if (order === 'after') await dispatch()
      expect(store.workspaces).toEqual([restored])
      expect(store.archivedWorkspaces).toEqual([])
      expect(store.selectedWorkspaceId).toBe('w1')
      expect(store.activityFeeds.w1).toBe(feed)
    },
  )
})

it('correlates review acknowledgements without cancelling an unrelated queued message', async () => {
  setActivePinia(createPinia())
  const { useWebSocketStore } = await import('../stores/websocket')
  const { useWorkspaceStore } = await import('../stores/workspace')
  const ws = useWebSocketStore()
  const store = useWorkspaceStore()
  const cancel = vi.spyOn(store, 'cancelQueuedMessage')
  const queue = vi.spyOn(store, 'queueMessage')
  const send = vi.spyOn(ws, '_send').mockReturnValue(true)
  const pending = ws.sendChatMessageConfirmed('w1', 'review', 's1')
  const clientMessageId = (send.mock.calls[0][0].payload as { clientMessageId: string }).clientMessageId
  ws._routeMessage({ type: 'chat:accepted', workspaceId: 'w1', payload: { sessionId: 's1', clientMessageId } })
  await pending
  expect(cancel).not.toHaveBeenCalled()
  ws._routeMessage({
    type: 'chat:rejected',
    workspaceId: 'w1',
    payload: { sessionId: 's1', clientMessageId, content: 'review' },
  })
  expect(queue).not.toHaveBeenCalled()
  send.mockRestore()
})

it('does not count replayed agent events as live scroll activity', async () => {
  setActivePinia(createPinia())
  const { _setReplayingForDispatch, dispatchAgentEvent } = await import('../stores/websocket')
  const { useAgentStreamStore } = await import('../stores/agent-stream')
  const stream = useAgentStreamStore()
  _setReplayingForDispatch(true)
  try {
    dispatchAgentEvent(
      'w',
      { kind: 'message:text', messageId: 'historical', text: 'old', streaming: false },
      '',
      'old',
      's',
    )
  } finally {
    _setReplayingForDispatch(false)
  }
  expect(stream.liveAppendCountFor('w', () => true)).toBe(0)
  dispatchAgentEvent('w', { kind: 'message:text', messageId: 'live', text: 'new', streaming: true }, '', 'new', 's')
  expect(stream.liveAppendCountFor('w', () => true)).toBe(1)
})

it('does not reconcile an external message with an identical pending human message', async () => {
  setActivePinia(createPinia())
  const { useWebSocketStore } = await import('../stores/websocket')
  const { useWorkspaceStore } = await import('../stores/workspace')
  const workspaces = useWorkspaceStore()
  workspaces.activityFeeds.w1 = [
    { id: 'pending', type: 'text', content: 'hello', timestamp: 'now', meta: { sender: 'user', pending: true } },
  ]
  const source = { kind: 'mcp', clientName: 'External', transport: 'http' }
  useWebSocketStore()._routeMessage({
    id: 'external',
    workspaceId: 'w1',
    type: 'user:message',
    payload: { content: 'hello', sender: 'user', source },
  })
  expect(workspaces.activityFeeds.w1).toHaveLength(2)
  expect(workspaces.activityFeeds.w1[0]?.id).toBe('pending')
  expect(workspaces.activityFeeds.w1[1]?.meta?.source).toEqual(source)
})

it('retains the newest context sample per session across a late sessions response', async () => {
  setActivePinia(createPinia())
  const { useWorkspaceStore } = await import('../stores/workspace')
  const { useWebSocketStore } = await import('../stores/websocket')
  const store = useWorkspaceStore()
  store.selectedWorkspaceId = 'w1'
  store.selectedSessionId = 'a'
  const sample = { usedTokens: 30, maxTokens: 100, measuredAt: '2026-12-03T10:00:00Z', revision: 3 }
  const socket = useWebSocketStore()
  socket._routeMessage({ type: 'session:context-usage', workspaceId: 'w1', sessionId: 'a', payload: sample })
  socket._routeMessage({
    type: 'session:context-usage',
    workspaceId: 'w1',
    sessionId: 'a',
    payload: { ...sample, maxTokens: 0, revision: 4 },
  })
  expect(store.contextUsageByWorkspace.w1?.a).toEqual(sample)
  const fetch = vi.spyOn(await import('../utils/api'), 'apiFetchResponse').mockResolvedValue(
    Response.json([
      { id: 'a', workspaceId: 'w1', contextUsage: { ...sample, usedTokens: 80, revision: 2 } },
      { id: 'b', workspaceId: 'w1', contextUsage: { ...sample, usedTokens: 10, revision: 1 } },
    ]),
  )
  try {
    await store.fetchSessions('w1')
    expect(store.contextUsageByWorkspace.w1?.a).toEqual(sample)
    expect(store.contextUsageByWorkspace.w1?.b?.usedTokens).toBe(10)
    expect(store.selectedSessionId).toBe('a')
  } finally {
    fetch.mockRestore()
  }
})

describe('session progress dispatch', () => {
  beforeEach(() => setActivePinia(createPinia()))
  it('requires both envelope IDs and never adds progress changes to chat history', async () => {
    const { useProgressBarsStore } = await import('../stores/progress-bars')
    const { useWebSocketStore } = await import('../stores/websocket')
    const { useWorkspaceStore } = await import('../stores/workspace')
    const store = useProgressBarsStore()
    store.selectScope('w1', 's1')
    const addActivity = vi.spyOn(useWorkspaceStore(), 'addActivityItem')
    const item = {
      id: 'p1',
      workspaceId: 'w1',
      sessionId: 's1',
      label: 'Tests',
      step: null,
      current: null,
      total: null,
      status: 'running',
      dismissed: false,
      dismissedAt: null,
      completedAt: null,
      createdAt: '2026-10-12T12:00:00.000Z',
      updatedAt: '2026-10-12T12:00:00.000Z',
      revision: 1,
      sequence: 0,
    }
    const ws = useWebSocketStore()
    ws._routeMessage({ type: 'progress:changed', workspaceId: 'w1', sessionId: 'other', payload: item })
    ws._routeMessage({ type: 'progress:changed', workspaceId: 'other', sessionId: 's1', payload: item })
    ws._routeMessage({ type: 'progress:changed', sessionId: 's1', payload: item })
    ws._routeMessage({ type: 'progress:changed', workspaceId: 'w1', payload: item })
    expect(store.visible).toEqual([])
    ws._routeMessage({ type: 'progress:changed', workspaceId: 'w1', sessionId: 's1', payload: item })
    expect(store.visible).toHaveLength(1)
    expect(addActivity).not.toHaveBeenCalled()
    store.reset()
  })
})

it('rehydrates the selected progress scope on live-state refresh after reconnect', async () => {
  setActivePinia(createPinia())
  const { useWebSocketStore } = await import('../stores/websocket')
  const { useWorkspaceStore } = await import('../stores/workspace')
  const { useProgressBarsStore } = await import('../stores/progress-bars')
  const { useAutoLoopReviewStore } = await import('../stores/auto-loop-review')
  const ws = useWebSocketStore()
  ws.connected = true
  const workspace = useWorkspaceStore()
  workspace.workspaces = []
  workspace.selectedWorkspaceId = null
  workspace.autoLoopMessages = {}
  vi.spyOn(workspace, 'fetchWorkspacesInfo').mockResolvedValue()
  vi.spyOn(workspace, 'fetchAutoLoopStates').mockResolvedValue()
  vi.spyOn(useAutoLoopReviewStore(), 'refreshKnown').mockResolvedValue()
  const progress = useProgressBarsStore()
  progress.selectScope('w1', 's1')
  const refresh = vi.spyOn(progress, 'refresh').mockResolvedValue()
  await ws.refreshLiveState()
  expect(refresh).toHaveBeenCalledOnce()
  progress.reset()
})

it('merges live workflow runs of the envelope workspace and rehydrates them on reconnect', async () => {
  setActivePinia(createPinia())
  const { useWebSocketStore } = await import('../stores/websocket')
  const { useWorkspaceStore } = await import('../stores/workspace')
  const { useWorkflowRunsStore } = await import('../stores/workflow-runs')
  const { useAutoLoopReviewStore } = await import('../stores/auto-loop-review')
  const runs = useWorkflowRunsStore()
  runs.selectWorkspace('w1')
  const run = {
    id: 'r1',
    workspaceId: 'w1',
    sessionId: 's1',
    toolCallId: 'toolu_1',
    taskId: 't1',
    runId: 'run-1',
    resumedFromId: null,
    name: 'spike',
    status: 'running',
    phases: [],
    agents: [],
    totalTokens: null,
    toolCalls: null,
    durationMs: null,
    hasScript: true,
    startedAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    endedAt: null,
  }
  const ws = useWebSocketStore()
  const addActivity = vi.spyOn(useWorkspaceStore(), 'addActivityItem')
  ws._routeMessage({ type: 'workflow:run', workspaceId: 'other', sessionId: 's1', payload: run })
  expect(runs.runs).toEqual([])
  ws._routeMessage({ type: 'workflow:run', workspaceId: 'w1', sessionId: 's1', payload: run })
  expect(runs.runs.map((item) => item.id)).toEqual(['r1'])
  expect(addActivity).not.toHaveBeenCalled()

  ws.connected = true
  const workspace = useWorkspaceStore()
  workspace.workspaces = []
  workspace.selectedWorkspaceId = null
  workspace.autoLoopMessages = {}
  vi.spyOn(workspace, 'fetchWorkspacesInfo').mockResolvedValue()
  vi.spyOn(workspace, 'fetchAutoLoopStates').mockResolvedValue()
  vi.spyOn(useAutoLoopReviewStore(), 'refreshKnown').mockResolvedValue()
  const refresh = vi.spyOn(runs, 'refresh').mockResolvedValue()
  await ws.refreshLiveState()
  expect(refresh).toHaveBeenCalledOnce()
})

it.each(['claude-code', 'mistral-vibe'])(
  'reports refused forced delivery for %s without queueing or resending',
  async (engine) => {
    setActivePinia(createPinia())
    const { useWebSocketStore } = await import('../stores/websocket')
    const { useWorkspaceStore } = await import('../stores/workspace')
    const ws = useWebSocketStore()
    const workspace = useWorkspaceStore()
    workspace.workspaces = [{ ...workspaceFixture(), engine }]
    workspace.queueMessage('w1', 'already queued', 's1')
    const queue = vi.spyOn(workspace, 'queueMessage')
    const send = vi.spyOn(ws, '_send').mockReturnValue(true)
    const pending = ws.sendChatMessageConfirmed('w1', 'now', 's1', true)
    const payload = send.mock.calls[0]![0].payload as { clientMessageId: string; force: boolean }
    expect(payload.force).toBe(true)
    const rejected = expect(pending).rejects.toThrow('Session is not active')
    ws._routeMessage({
      type: 'chat:rejected',
      workspaceId: 'w1',
      payload: { ...payload, sessionId: 's1', content: 'now', message: 'Session is not active' },
    })
    await rejected
    expect(queue).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
    expect(workspace.getQueuedMessage('w1', 's1')?.content).toBe('already queued')
    send.mockRestore()
  },
)
