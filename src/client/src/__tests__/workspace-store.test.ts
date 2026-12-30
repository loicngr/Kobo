import { createPinia, setActivePinia } from 'pinia'
import { CreationConnectionLostError } from 'src/utils/creation-outcome'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, ref, watch } from 'vue'
import type { WorkspaceNotificationPrefs } from '../../../shared/workspace-notifications'
import { useAgentStreamStore } from '../stores/agent-stream'
import { useWebSocketStore } from '../stores/websocket'
import {
  isSubagentTerminalEvent,
  type PendingItem,
  type PrSnapshot,
  useWorkspaceStore,
  type Workspace,
  WorkspaceActionError,
} from '../stores/workspace'

/** Build a fully-typed Workspace fixture, overrides take precedence. */
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1',
    name: 'w1',
    sprintId: null,
    slackChannelId: null,
    projectPath: '/',
    sourceBranch: 'main',
    workingBranch: 'b',
    status: 'idle',
    notionUrl: null,
    sentryUrl: null,
    notionPageId: null,
    model: 'auto',
    engine: 'claude-code',
    reasoningEffort: 'medium',
    agentPermissionMode: 'bypass',
    devServerStatus: 'idle',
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
    worktreePath: '/tmp/wt',
    worktreeOwned: true,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

describe('workspace store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('keeps one copy per workspace when archive or undo races a refresh', async () => {
    const store = useWorkspaceStore()
    const active = makeWorkspace()
    const archived = { ...active, archivedAt: '2026-01-02T10:00:00Z' }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(Response.json(archived)).mockResolvedValueOnce(Response.json(active)),
    )
    store.archivedLoaded = true
    store.archivedWorkspaces = [archived]
    await store.archiveWorkspace(active.id)
    expect(store.archivedWorkspaces).toEqual([archived])
    store.workspaces = [active]
    await store.unarchiveWorkspace(active.id)
    expect(store.workspaces).toEqual([active])
    expect(store.archivedWorkspaces).toEqual([])
  })

  it('discovers a child created by another client and discards a poll started before its creation', async () => {
    const store = useWorkspaceStore()
    const parent = makeWorkspace()
    const child = makeWorkspace({ id: 'child', parentWorkspaceId: parent.id })
    const archived = makeWorkspace({ id: 'archived', archivedAt: '2026-01-02' })
    store.workspaces = [parent]
    let finish!: (response: Response) => void
    let finishArchive!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.endsWith('/info'))
          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        if (url.endsWith('/archived'))
          return new Promise<Response>((resolve) => {
            finishArchive = resolve
          })
        return Promise.resolve(Response.json([parent, child]))
      }),
    )
    const previousPoll = store.fetchWorkspacesInfo()
    const firstArchiveLoad = store.fetchArchivedWorkspaces()
    useWebSocketStore()._routeMessage({ type: 'workspace:created', payload: { workspaceId: child.id } })
    await vi.waitFor(() => expect(store.workspaces).toEqual([parent, child]))
    finish(Response.json({ workspaces: [parent], prSnapshots: {}, gitStats: {} }))
    finishArchive(Response.json([archived]))
    await Promise.all([previousPoll, firstArchiveLoad])
    expect(store.workspaces).toEqual([parent, child])
    expect(store.archivedWorkspaces).toEqual([archived])
  })

  it.each(['socket', 'http'])(
    'finishes loading archives if a parent is deleted over %s during the first read',
    async (origin) => {
      const store = useWorkspaceStore()
      const parent = makeWorkspace()
      const archived = makeWorkspace({ id: 'archived', archivedAt: '2026-01-02', parentWorkspaceId: parent.id })
      const fresh = { ...archived, parentWorkspaceId: null }
      const first = Promise.withResolvers<Response>()
      const readArchives = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockImplementation(() => Promise.resolve(Response.json([fresh])))
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string, init?: RequestInit) => {
          if (init?.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }))
          if (url === '/api/workspaces/archived') return readArchives()
          return Promise.resolve(Response.json([]))
        }),
      )
      const loading = store.fetchArchivedWorkspaces()
      if (origin === 'socket')
        useWebSocketStore()._routeMessage({ type: 'workspace:deleted', payload: { workspaceId: parent.id } })
      else await store.deleteWorkspace(parent.id)
      first.resolve(Response.json([archived]))
      await loading
      await vi.waitFor(() => expect(store.archivedLoaded).toBe(true))
      expect(store.archivedWorkspaces).toEqual([fresh])
    },
  )

  it('detaches children when deleting their parent even if the websocket is offline', async () => {
    const store = useWorkspaceStore()
    const parent = makeWorkspace()
    const child = makeWorkspace({ id: 'child', parentWorkspaceId: parent.id })
    const archived = makeWorkspace({ id: 'archived', archivedAt: '2026-01-02', parentWorkspaceId: parent.id })
    const grandchild = makeWorkspace({ id: 'grandchild', parentWorkspaceId: child.id })
    store.workspaces = [parent, child, grandchild]
    store.archivedWorkspaces = [archived]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
    await store.deleteWorkspace(parent.id)
    expect(store.workspaces).toEqual([{ ...child, parentWorkspaceId: null }, grandchild])
    expect(store.archivedWorkspaces).toEqual([{ ...archived, parentWorkspaceId: null }])
  })

  it('keeps newer Git stats when an older prefetch completes after the panel refresh', async () => {
    let resolveOlder!: (response: Response) => void
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveOlder = resolve
          }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ commitCount: 4, computedAt: 200 })))
    vi.stubGlobal('fetch', fetchMock)
    const store = useWorkspaceStore()
    const older = store.fetchGitStats('w1')
    await store.fetchGitStats('w1', { freshFetch: true })
    resolveOlder(new Response(JSON.stringify({ commitCount: 1, computedAt: 100 })))
    await older
    expect(store.gitStatsCache.w1).toMatchObject({ commitCount: 4, computedAt: 200 })
  })

  it('does not restore a Git cache invalidated while its request was pending', async () => {
    let resolve!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((done) => {
            resolve = done
          }),
      ),
    )
    const store = useWorkspaceStore()
    const pending = store.fetchGitStats('w1')
    store.invalidateWorkspaceLifecycleReads('w1')
    resolve(new Response(JSON.stringify({ commitCount: 1, computedAt: 100 })))
    await pending
    expect(store.gitStatsCache.w1).toBeUndefined()
  })

  it('enabling auto-loop does not change the permission mode', async () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ agentPermissionMode: 'plan' })]
    const changeMode = vi.spyOn(store, 'updateAgentPermissionMode')
    vi.spyOn(store, 'fetchAutoLoopStates').mockResolvedValue(undefined)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    await store.enableAutoLoop('w1')
    expect(changeMode).not.toHaveBeenCalled()
    expect(store.workspaces[0]?.agentPermissionMode).toBe('plan')
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w1/auto-loop', {
      method: 'POST',
      signal: expect.any(AbortSignal),
    })
  })

  it('sends creation attachments together with metadata and keeps files reusable after failure', async () => {
    const store = useWorkspaceStore()
    const file = new File(['pixels'], 'screen.png', { type: 'image/png' })
    const document = new File(['# Brief'], 'brief.md')
    const files = [file, document]
    const input = { name: 'Screenshots', projectPath: '/repo', sourceBranch: 'main', workingBranch: 'feature/images' }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: 'Creation failed' }, { status: 500 }))
      .mockResolvedValue(Response.json(makeWorkspace()))
    vi.stubGlobal('fetch', fetchMock)
    await expect(store.createWorkspace(input, files)).rejects.toThrow('Creation failed')
    await store.createWorkspace(input, files)
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers?.['Content-Type']).toBeUndefined()
      expect(init.body).toBeInstanceOf(FormData)
      expect(JSON.parse(init.body.get('workspace'))).toEqual(input)
      expect(init.body.getAll('attachments').map((file: File) => file.name)).toEqual(['screen.png', 'brief.md'])
    }
    expect(files).toEqual([file, document])
  })

  describe('when the connection drops during a creation', () => {
    const input = {
      name: 'Long',
      projectPath: '/repo',
      sourceBranch: 'main',
      workingBranch: 'feature/long',
      creationId: 'create-1',
    }
    const cut = () => Promise.reject(new TypeError('Failed to fetch'))
    const answers = (...replies: Array<() => Response | Promise<Response>>) => {
      const fetchMock = vi.fn((_url: string, _init?: RequestInit) => {
        const reply = replies.length > 1 ? replies.shift() : replies[0]
        return Promise.resolve().then(reply)
      })
      vi.stubGlobal('fetch', fetchMock)
      return fetchMock
    }
    const running = () =>
      Response.json({ creationId: 'create-1', step: 'setup-script', index: 12, total: 16 }, { status: 202 })
    const unknown = () => Response.json({ error: 'Unknown creation' }, { status: 404 })
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())
    const settle = async <T>(work: Promise<T>) => {
      const result = work.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      await vi.advanceTimersByTimeAsync(180_000)
      return result
    }

    it.each([
      ['a cut request', cut],
      ['a gateway timeout', () => new Response('<html>', { status: 504 })],
    ])('waits for the outcome after %s, and never creates twice', async (_name, first) => {
      const store = useWorkspaceStore()
      const fetchMock = answers(first, cut, running, () =>
        Response.json(makeWorkspace({ id: 'made' }), { status: 201 }),
      )
      const progress: string[] = []
      watch(
        () => store.creationProgress?.step,
        (step) => step && progress.push(step),
        { flush: 'sync' },
      )
      expect(await settle(store.createWorkspace(input))).toMatchObject({ value: { id: 'made' } })
      expect(progress).toEqual(['setup-script'])
      expect(store.workspaces.map((workspace) => workspace.id)).toEqual(['made'])
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
      expect(fetchMock).toHaveBeenLastCalledWith('/api/workspaces/creations/create-1', expect.anything())
    })

    it('reports the failure of the creation itself, with its step', async () => {
      answers(cut, () => Response.json({ error: 'Setup broke', step: 'setup-script' }, { status: 500 }))
      expect(await settle(useWorkspaceStore().createWorkspace(input))).toMatchObject({
        error: { message: 'Setup broke', code: 'setup-script' },
      })
    })

    it.each([
      ['Kōbō does not know the creation any more', unknown],
      ['Kōbō stays unreachable', cut],
    ])('says that the outcome is unknown when %s', async (_name, then) => {
      answers(cut, then)
      const { error } = (await settle(useWorkspaceStore().createWorkspace(input))) as { error: unknown }
      expect(error).toBeInstanceOf(CreationConnectionLostError)
    })

    it('keeps the plain error of a request it cannot follow', async () => {
      answers(cut)
      const { creationId: _id, ...untracked } = input
      expect(await settle(useWorkspaceStore().createWorkspace(untracked))).toMatchObject({
        error: { message: 'Failed to fetch' },
      })
    })
  })

  describe('restoreWorktree', () => {
    it.each(['workspace:archived', 'workspace:worktree-purged', 'workspace:deleted'] as const)(
      'does not overwrite a newer %s event with a delayed restore response',
      async (type) => {
        const store = useWorkspaceStore()
        const restored = makeWorkspace()
        let active = [restored]
        let archived: Workspace[] = []
        let finish!: (response: Response) => void
        store.archivedLoaded = true
        vi.stubGlobal(
          'fetch',
          vi.fn((url: string) => {
            if (url.endsWith('/restore-worktree'))
              return new Promise<Response>((resolve) => {
                finish = resolve
              })
            return Promise.resolve(Response.json(url.endsWith('/archived') ? archived : active))
          }),
        )
        const pending = store.restoreWorktree('w1')
        const socket = useWebSocketStore()
        socket._routeMessage({
          type: 'workspace:worktree-restored',
          workspaceId: 'w1',
          payload: { workspace: restored },
        })
        active = []
        archived =
          type === 'workspace:deleted'
            ? []
            : [
                makeWorkspace({
                  archivedAt: 'later',
                  worktreePurgedAt: type === 'workspace:worktree-purged' ? 'later' : null,
                }),
              ]
        socket._routeMessage({ type, workspaceId: 'w1', payload: {} })
        await store.fetchWorkspaces()
        await store.fetchArchivedWorkspaces()
        finish(Response.json({ workspace: restored }))
        await pending
        expect(store.workspaces).toEqual([])
        expect(store.archivedWorkspaces).toEqual(archived)
        expect(store.restoringWorktreeIds).toEqual([])
      },
    )

    it.each([
      'workspace:worktree-restored',
      'workspace:archived',
      'workspace:worktree-purged',
      'workspace:deleted',
    ] as const)('keeps the first archived deep-link metadata when another workspace receives %s', async (type) => {
      const store = useWorkspaceStore()
      const target = makeWorkspace({ id: 'w2', archivedAt: 'before', worktreePurgedAt: 'before' })
      store.selectedWorkspaceId = 'w2'
      vi.spyOn(store, 'fetchWorkspaces').mockResolvedValue(undefined)
      let finish!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve
            }),
        ),
      )
      const details = store.fetchWorkspaceDetails('w2')
      useWebSocketStore()._routeMessage({ type, workspaceId: 'w1', payload: { workspace: makeWorkspace() } })
      finish(Response.json({ workspace: target, tasks: [] }))
      await details
      expect(store.selectedWorkspace).toEqual(target)
      expect(store.archivedWorkspaces).toEqual([target])
    })

    it('restores without WebSocket delivery and preserves the selected conversation', async () => {
      const store = useWorkspaceStore()
      const restored = makeWorkspace()
      store.archivedWorkspaces = [makeWorkspace({ archivedAt: 'before', worktreePurgedAt: 'before' })]
      store.selectedWorkspaceId = 'w1'
      store.selectedSessionId = 'session-1'
      store.chatDraft = 'Keep this draft'
      store.activityFeeds.w1 = []
      const feed = store.activityFeeds.w1
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ workspace: restored, outcome: 'restored', source: 'local-branch' }),
        }),
      )

      expect(await store.restoreWorktree('w1')).toEqual({ warnings: [] })
      expect(store.workspaces).toEqual([restored])
      expect(store.archivedWorkspaces).toEqual([])
      expect(store.selectedWorkspaceId).toBe('w1')
      expect(store.selectedSessionId).toBe('session-1')
      expect(store.chatDraft).toBe('Keep this draft')
      expect(store.activityFeeds.w1).toBe(feed)
      expect(store.restoringWorktreeIds).toEqual([])
    })

    it.each(['active', 'archived', 'details', 'info'])(
      'ignores an old %s read completed after restoration and accepts later reads',
      async (kind) => {
        const store = useWorkspaceStore()
        const archived = makeWorkspace({ archivedAt: 'before', worktreePurgedAt: 'before' })
        const restored = makeWorkspace()
        store.archivedWorkspaces = [archived]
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
          .mockResolvedValueOnce(Response.json({ workspace: restored, outcome: 'restored', source: 'local-branch' }))
        vi.stubGlobal('fetch', fetchMock)
        const read = () =>
          kind === 'active'
            ? store.fetchWorkspaces()
            : kind === 'archived'
              ? store.fetchArchivedWorkspaces()
              : kind === 'info'
                ? store.fetchWorkspacesInfo()
                : store.fetchWorkspaceDetails('w1')
        const stale = read()
        await store.restoreWorktree('w1')
        finish(
          Response.json(
            kind === 'active'
              ? []
              : kind === 'archived'
                ? [archived]
                : kind === 'info'
                  ? { workspaces: [], prSnapshots: {}, gitStats: {} }
                  : { workspace: archived },
          ),
        )
        await stale
        expect(store.workspaces).toEqual([restored])
        expect(store.archivedWorkspaces).toEqual([])
        expect(store.selectedWorkspaceId).toBe('w1')
        // A later read still reflects a real subsequent change.
        const renamed = makeWorkspace({
          name: 'Renamed after restoration',
          ...(kind === 'archived' ? { archivedAt: 'later' } : {}),
        })
        fetchMock.mockResolvedValueOnce(
          Response.json(
            kind === 'details'
              ? { workspace: renamed }
              : kind === 'info'
                ? { workspaces: [renamed], prSnapshots: {}, gitStats: {} }
                : [renamed],
          ),
        )
        await read()
        expect(kind === 'archived' ? store.archivedWorkspaces : store.workspaces).toEqual([renamed])
      },
    )

    it.each(['other-workspace-archived', 'selected-workspace-restored'])(
      'still loads initial tasks and liveness when %s during the details request',
      async (change) => {
        const store = useWorkspaceStore()
        const archived = makeWorkspace({ archivedAt: 'before', worktreePurgedAt: 'before' })
        store.archivedWorkspaces = [archived]
        store.selectedWorkspaceId = 'w1'
        const tasks = [
          {
            id: 'task-1',
            workspaceId: 'w1',
            title: 'Existing task',
            status: 'pending',
            isAcceptanceCriterion: true,
            sortOrder: 0,
            createdAt: 't0',
            updatedAt: 't0',
          },
        ]
        const liveness = { status: 'running', agentSessionId: 'session-1', startedAt: 't0', lastEventAt: 't1' }
        let finish!: (response: Response) => void
        vi.stubGlobal(
          'fetch',
          vi
            .fn()
            .mockImplementationOnce(
              () =>
                new Promise<Response>((resolve) => {
                  finish = resolve
                }),
            )
            .mockResolvedValueOnce(
              Response.json({ workspace: makeWorkspace(), outcome: 'restored', source: 'local-branch' }),
            ),
        )
        const details = store.fetchWorkspaceDetails('w1')
        if (change === 'selected-workspace-restored') {
          await store.restoreWorktree('w1')
        } else {
          vi.spyOn(store, 'fetchWorkspaces').mockResolvedValue(undefined)
          useWebSocketStore()._routeMessage({ type: 'workspace:archived', workspaceId: 'w2', payload: {} })
        }
        finish(Response.json({ workspace: archived, tasks, agentLiveness: liveness }))
        await details
        expect(store.tasks).toEqual(tasks)
        expect(store.agentLiveness.w1).toEqual(liveness)
        expect(store.agentLivenessLoaded.w1).toBe(true)
        expect(store.selectedWorkspaceId).toBe('w1')
        if (change === 'selected-workspace-restored') {
          expect(store.workspaces).toEqual([makeWorkspace()])
          expect(store.archivedWorkspaces).toEqual([])
        }
      },
    )

    it('shares an in-flight restoration and clears progress on failure without changing archive state', async () => {
      const store = useWorkspaceStore()
      const archived = makeWorkspace({ archivedAt: 'before', worktreePurgedAt: 'before' })
      store.archivedWorkspaces = [archived]
      let finish!: (response: unknown) => void
      const fetchMock = vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
      vi.stubGlobal('fetch', fetchMock)
      const first = store.restoreWorktree('w1')
      const second = store.restoreWorktree('w1')
      expect(store.restoringWorktreeIds).toEqual(['w1'])
      const rejected = Promise.allSettled([first, second])
      finish({ ok: false, status: 409, json: async () => ({ code: 'path-conflict', error: 'Folder occupied' }) })
      const results = await rejected
      for (const result of results) {
        expect(result.status).toBe('rejected')
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(WorkspaceActionError)
          expect(result.reason.code).toBe('path-conflict')
        }
      }
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(store.restoringWorktreeIds).toEqual([])
      expect(store.archivedWorkspaces).toEqual([archived])
      expect(store.workspaces).toEqual([])
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ workspace: makeWorkspace() }) })
      await expect(store.restoreWorktree('w1')).resolves.toEqual({ warnings: [] })
    })

    it('resolves with the warnings written by the server', async () => {
      const store = useWorkspaceStore()
      const warnings = ['The kept .ai folder could not be moved back.']
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ workspace: makeWorkspace(), outcome: 'restored', source: 'local-branch', warnings }),
        }),
      )
      await expect(store.restoreWorktree('w1')).resolves.toEqual({ warnings })
    })

    it.each([
      ['a string', 'Not an array', []],
      ['an object', { 0: 'x' }, []],
      ['an array with non-strings', ['kept', 3, null, { a: 1 }, 'second'], ['kept', 'second']],
    ])('only trusts string warnings from an array: %s', async (_label, value, expected) => {
      const store = useWorkspaceStore()
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ workspace: makeWorkspace(), warnings: value }) }),
      )
      await expect(store.restoreWorktree('w1')).resolves.toEqual({ warnings: expected })
    })
  })

  describe('createWorkspace', () => {
    it('preserves the server error message when Sentry extraction fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 422,
          json: async () => ({ error: 'Failed to extract Sentry issue: MCP authentication failed' }),
        } as Response),
      )
      const store = useWorkspaceStore()

      await expect(
        store.createWorkspace({
          name: 'workspace',
          projectPath: '/tmp/proj',
          sourceBranch: 'main',
          workingBranch: 'feature/task',
        }),
      ).rejects.toThrow('Failed to extract Sentry issue: MCP authentication failed')
    })
  })

  describe('creation progress', () => {
    it('stores the step reported by the server so the create page can name it', () => {
      const store = useWorkspaceStore()
      expect(store.creationProgress).toBeNull()

      store.setCreationProgress({ creationId: 'c1', step: 'setup-script', index: 11, total: 14 })
      expect(store.creationProgress).toEqual({ creationId: 'c1', step: 'setup-script', index: 11, total: 14 })

      store.clearCreationProgress()
      expect(store.creationProgress).toBeNull()
    })

    it('rejects with the server message and the failing step name', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          headers: { get: () => null },
          json: async () => ({
            error:
              'Failed to start the agent: claude: command not found. The workspace, its worktree and its branch were removed.',
            step: 'start-agent',
            rollback: { done: true, warnings: [] },
          }),
        } as unknown as Response),
      )
      const store = useWorkspaceStore()

      // The server destroys everything it created on this failure, so there is
      // no workspace to push into the list — only an error to show, naming the
      // step that broke.
      const err = await store
        .createWorkspace({
          name: 'w9',
          projectPath: '/tmp/proj',
          sourceBranch: 'main',
          workingBranch: 'feature/x',
          creationId: 'c2',
        })
        .catch((e: unknown) => e)

      expect((err as Error).message).toContain('claude: command not found')
      expect((err as { code?: string }).code).toBe('start-agent')
      expect(store.workspaces).toEqual([])
    })
  })

  describe('selectWorkspace', () => {
    it('clears sessions synchronously before the replacement fetch resolves', () => {
      const store = useWorkspaceStore()
      store.sessions = [
        {
          id: 'old-session',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: null,
          status: 'running',
          startedAt: '2026-08-05T10:00:00Z',
          endedAt: null,
          name: null,
        },
      ]
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>(() => {})),
      )

      try {
        store.selectWorkspace('ws-2')

        expect(store.selectedWorkspaceId).toBe('ws-2')
        expect(store.sessions).toEqual([])
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  describe('isSubagentTerminalEvent(subtype, status)', () => {
    it('marks task_notification with a known terminal status as done', () => {
      // Empirically observed in Claude Code payloads:
      expect(isSubagentTerminalEvent('task_notification', 'completed')).toBe(true)
      expect(isSubagentTerminalEvent('task_notification', 'stopped')).toBe(true)
      expect(isSubagentTerminalEvent('task_notification', 'failed')).toBe(true)
      expect(isSubagentTerminalEvent('task_notification', 'cancelled')).toBe(true)
    })

    it('conservatively keeps subagent running on an unknown status', () => {
      // If Claude Code ever emits a non-terminal task_notification
      // (e.g. "progressing"), we must NOT mark the subagent done.
      expect(isSubagentTerminalEvent('task_notification', 'progressing')).toBe(false)
      expect(isSubagentTerminalEvent('task_notification', undefined)).toBe(false)
      expect(isSubagentTerminalEvent('task_notification', '')).toBe(false)
    })

    it('never treats in-flight subtypes as terminal', () => {
      expect(isSubagentTerminalEvent('task_started', 'completed')).toBe(false)
      expect(isSubagentTerminalEvent('task_progress', 'completed')).toBe(false)
    })

    it('never treats unrelated subtypes as terminal', () => {
      expect(isSubagentTerminalEvent('init', 'completed')).toBe(false)
      expect(isSubagentTerminalEvent('hook_started', 'completed')).toBe(false)
      expect(isSubagentTerminalEvent(undefined, 'completed')).toBe(false)
    })
  })

  describe('upsertSubagent', () => {
    it.each(['local_bash', 'mcp_task', 'local_workflow'])(
      'excludes non-agent tasks from cards and busy counts after progress and replay (%s)',
      (taskType) => {
        const store = useWorkspaceStore()
        store.selectedWorkspaceId = 'ws-1'
        store.upsertSubagent('ws-1', { toolUseId: 'agent', taskType: 'local_agent', status: 'running' })
        store.upsertSubagent('ws-1', {
          toolUseId: 'shell',
          taskId: 'job',
          taskType,
          status: 'running',
          phase: 'started',
        })
        store.upsertSubagent('ws-1', { toolUseId: 'job', taskId: 'job', status: 'running', phase: 'progress' })
        expect(store.currentSubagents.map((agent) => agent.toolUseId)).toEqual(['agent'])
        expect(store.currentBusySubagentCount).toBe(1)
        store.upsertSubagent('ws-1', { toolUseId: 'job', taskId: 'job', status: 'done' })
        expect(store.currentSubagents.map((agent) => agent.toolUseId)).toEqual(['agent'])
      },
    )

    it('creates a new subagent on first upsert', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', {
        toolUseId: 'tool-1',
        description: 'Fix bug',
        status: 'running',
      })

      expect(store.subagents['ws-1']?.['tool-1']).toMatchObject({
        toolUseId: 'tool-1',
        description: 'Fix bug',
        status: 'running',
      })
    })

    it('merges updates with existing subagent', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', description: 'Fix bug' })
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', lastToolName: 'Bash', totalTokens: 1000 })

      const subagent = store.subagents['ws-1']?.['tool-1']
      expect(subagent?.description).toBe('Fix bug')
      expect(subagent?.lastToolName).toBe('Bash')
      expect(subagent?.totalTokens).toBe(1000)
    })

    it('keeps the launch description when progress reports a current command', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', {
        toolUseId: 'tool-1',
        description: 'Inspect API rate limit',
        status: 'running',
        phase: 'started',
      })
      store.upsertSubagent('ws-1', {
        toolUseId: 'tool-1',
        description: 'Running f=/tmp/claude-1000/worktree/test.sh',
        status: 'running',
        phase: 'progress',
      })

      expect(store.subagents['ws-1']?.['tool-1']?.description).toBe('Inspect API rate limit')
    })

    it('keeps every Codex child thread reported for the same subagent', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', threadIds: ['thread-a'] })
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', threadIds: ['thread-b', 'thread-a'] })

      expect(store.subagents['ws-1']?.['tool-1']?.threadIds).toEqual(['thread-a', 'thread-b'])
    })

    it('reopens the same card when a done task is relaunched', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', status: 'running' })
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', status: 'done' })
      // The SDK relaunches the same task: its card runs again, no second card.
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', status: 'running' })

      expect(Object.values(store.subagents['ws-1'] ?? {})).toHaveLength(1)
      expect(store.subagents['ws-1']?.['tool-1']?.status).toBe('running')
    })

    describe('terminal statuses and relaunch vs late progress', () => {
      const card = (store: ReturnType<typeof useWorkspaceStore>) => Object.values(store.subagents['ws-1'] ?? {})[0]

      it('ignores a late progress event after the terminal notification', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: 'running', phase: 'started' })
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: 'done' })
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: 'running', phase: 'progress' })

        expect(card(store)?.status).toBe('done')
      })

      it('reopens a terminal card on a started (relaunch) event', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: 'running', phase: 'started' })
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: 'stopped' })
        store.upsertSubagent('ws-1', { toolUseId: 't1', taskId: 't1', status: 'running', phase: 'started' })

        expect(Object.values(store.subagents['ws-1'] ?? {})).toHaveLength(1)
        expect(card(store)?.status).toBe('running')
      })

      it.each(['failed', 'stopped'] as const)('keeps a %s card terminal against late progress', (terminal) => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: 'running', phase: 'started' })
        store.upsertSubagent('ws-1', { toolUseId: 'tool-1', taskId: 't1', status: terminal })
        store.upsertSubagent('ws-1', { toolUseId: 't1', taskId: 't1', status: 'running', phase: 'progress' })

        expect(card(store)?.status).toBe(terminal)
      })

      it('finalizeRunningSubagents closes running cards but keeps failed and stopped statuses', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'a', status: 'running' })
        store.upsertSubagent('ws-1', { toolUseId: 'b', status: 'failed' })
        store.upsertSubagent('ws-1', { toolUseId: 'c', status: 'stopped' })
        store.finalizeRunningSubagents('ws-1')

        expect(store.subagents['ws-1']?.a?.status).toBe('done')
        expect(store.subagents['ws-1']?.b?.status).toBe('failed')
        expect(store.subagents['ws-1']?.c?.status).toBe('stopped')
      })
    })

    describe('ambient tasks', () => {
      it('keeps the ambient flag across events that omit it', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'mon', status: 'running', phase: 'started', ambient: true })
        store.upsertSubagent('ws-1', { toolUseId: 'mon', status: 'running', lastToolName: 'Bash' })

        expect(store.subagents['ws-1']?.mon?.ambient).toBe(true)
      })

      it('excludes ambient and terminal cards from currentBusySubagentCount', () => {
        const store = useWorkspaceStore()
        store.selectedWorkspaceId = 'ws-1'
        store.upsertSubagent('ws-1', { toolUseId: 'mon', status: 'running', ambient: true })
        expect(store.currentBusySubagentCount).toBe(0)

        store.upsertSubagent('ws-1', { toolUseId: 'real', status: 'running' })
        store.upsertSubagent('ws-1', { toolUseId: 'gone', status: 'failed' })
        store.upsertSubagent('ws-1', { toolUseId: 'halted', status: 'stopped' })
        expect(store.currentBusySubagentCount).toBe(1)
        // The panel still lists every card, ambient included.
        expect(store.currentSubagents).toHaveLength(4)
      })
    })

    describe('one task reported under a tool_use_id and a task_id', () => {
      const cards = (store: ReturnType<typeof useWorkspaceStore>) => Object.values(store.subagents['ws-1'] ?? {})

      it('keeps one card when a relaunched task reports only its task_id (LFB)', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', {
          toolUseId: 'toolu_01Uq',
          taskId: 'a3120',
          status: 'running',
          description: 'Review',
        })
        store.upsertSubagent('ws-1', { toolUseId: 'toolu_01Uq', taskId: 'a3120', status: 'done' })
        // Relaunch: events carry only the task id (toolCallId falls back to it).
        store.upsertSubagent('ws-1', { toolUseId: 'a3120', taskId: 'a3120', status: 'running' })

        expect(cards(store)).toHaveLength(1)
        expect(cards(store)[0]).toMatchObject({ toolUseId: 'toolu_01Uq', status: 'running', description: 'Review' })

        // The final completion comes back under the tool_use_id.
        store.upsertSubagent('ws-1', { toolUseId: 'toolu_01Uq', taskId: 'a3120', status: 'done' })
        expect(cards(store)).toHaveLength(1)
        expect(cards(store)[0]?.status).toBe('done')
      })

      it('closes the card when the terminal event carries only the task id', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'toolu_018', taskId: 'a2e25', status: 'running' })
        store.upsertSubagent('ws-1', { toolUseId: 'a2e25', taskId: 'a2e25', status: 'done' })

        expect(cards(store)).toHaveLength(1)
        expect(cards(store)[0]).toMatchObject({ toolUseId: 'toolu_018', status: 'done' })
      })

      it('merges a card first tracked under its tool_use_id alone once the task id is learned', () => {
        const store = useWorkspaceStore()
        store.upsertSubagent('ws-1', { toolUseId: 'a2e25', taskId: 'a2e25', status: 'running' })
        store.upsertSubagent('ws-1', { toolUseId: 'toolu_018', status: 'running' })
        store.upsertSubagent('ws-1', { toolUseId: 'toolu_018', taskId: 'a2e25', status: 'done' })

        expect(cards(store)).toHaveLength(1)
        expect(cards(store)[0]?.status).toBe('done')
      })
    })

    it('preserves startedAt across updates', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', description: 'x' })
      const startedAt = store.subagents['ws-1']?.['tool-1']?.startedAt

      // Wait a tick then update
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', status: 'done' })
      expect(store.subagents['ws-1']?.['tool-1']?.startedAt).toBe(startedAt)
    })

    it('scopes subagents by workspace', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', description: 'A' })
      store.upsertSubagent('ws-2', { toolUseId: 'tool-2', description: 'B' })

      expect(Object.keys(store.subagents['ws-1'] ?? {})).toEqual(['tool-1'])
      expect(Object.keys(store.subagents['ws-2'] ?? {})).toEqual(['tool-2'])
    })
  })

  describe('currentSubagents getter', () => {
    it('returns empty array when no workspace selected', () => {
      const store = useWorkspaceStore()
      expect(store.currentSubagents).toEqual([])
    })

    it('returns subagents for selected workspace only', () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'tool-1', description: 'A' })
      store.upsertSubagent('ws-2', { toolUseId: 'tool-2', description: 'B' })
      store.selectedWorkspaceId = 'ws-1'

      expect(store.currentSubagents).toHaveLength(1)
      expect(store.currentSubagents[0]?.toolUseId).toBe('tool-1')
    })

    it('sorts by startedAt ascending', async () => {
      const store = useWorkspaceStore()
      store.upsertSubagent('ws-1', { toolUseId: 'first', description: 'First' })
      // Ensure different startedAt by waiting 1ms
      await new Promise((resolve) => setTimeout(resolve, 2))
      store.upsertSubagent('ws-1', { toolUseId: 'second', description: 'Second' })
      store.selectedWorkspaceId = 'ws-1'

      const order = store.currentSubagents.map((s) => s.toolUseId)
      expect(order).toEqual(['first', 'second'])
    })
  })

  describe('addActivityItem', () => {
    it('retains requested history during reading and restores the live cap when the last reader leaves', () => {
      const store = useWorkspaceStore()
      store.activityFeeds['ws-1'] = Array.from({ length: 5000 }, (_, index) => ({
        id: `recent-${index}`,
        type: 'text' as const,
        content: 'recent',
        timestamp: new Date(Date.UTC(2026, 0, 2) + index * 1000).toISOString(),
      }))
      store.activityFeedIds['ws-1'] = new Set(store.activityFeeds['ws-1'].map((item) => item.id))
      const releaseFirst = store.retainActivityHistory('ws-1')
      const releaseSecond = store.retainActivityHistory('ws-1')
      const oldMessage = { id: 'old', type: 'text' as const, content: 'old', timestamp: '2026-01-01T00:00:00Z' }
      store.addActivityItem('ws-1', oldMessage)
      store.addActivityItem('ws-1', oldMessage)
      store.addActivityItem('ws-1', {
        id: 'live',
        type: 'text',
        content: 'new response',
        timestamp: '2026-01-03T00:00:00Z',
      })
      expect(store.activityFeeds['ws-1']).toHaveLength(5002)
      releaseFirst()
      releaseFirst()
      expect(store.activityFeeds['ws-1']).toHaveLength(5002)
      releaseSecond()
      expect(store.activityFeeds['ws-1']).toHaveLength(5000)
      expect(store.activityFeedIds['ws-1'].has('old')).toBe(false)
      expect(store.activityFeedIds['ws-1'].has('live')).toBe(true)
      expect(store.activityFeeds['ws-1'].at(-1)?.id).toBe('live')
      store.addActivityItem('ws-1', {
        id: 'later',
        type: 'text',
        content: 'later',
        timestamp: '2026-01-04T00:00:00Z',
      })
      expect(store.activityFeeds['ws-1']).toHaveLength(5000)
    })

    it('creates feed for new workspace', () => {
      const store = useWorkspaceStore()
      store.addActivityItem('ws-1', {
        id: 'item-1',
        type: 'text',
        content: 'hello',
        timestamp: '2026-01-01T00:00:00Z',
      })
      expect(store.activityFeeds['ws-1']).toHaveLength(1)
    })

    it('resolves pending user messages when agent replies', () => {
      const store = useWorkspaceStore()
      store.addActivityItem('ws-1', {
        id: 'user-1',
        type: 'text',
        content: 'hi',
        timestamp: '2026-01-01T00:00:00Z',
        meta: { sender: 'user', pending: true },
      })
      store.addActivityItem('ws-1', {
        id: 'agent-1',
        type: 'text',
        content: 'hello',
        timestamp: '2026-01-01T00:00:01Z',
      })

      const userItem = store.activityFeeds['ws-1']?.find((i) => i.id === 'user-1')
      expect(userItem?.meta?.pending).toBe(false)
    })

    it('deduplicates items by id (sync replay)', () => {
      const store = useWorkspaceStore()
      const item = {
        id: 'item-1',
        type: 'text' as const,
        content: 'hello',
        timestamp: '2026-01-01T00:00:00Z',
      }
      store.addActivityItem('ws-1', item)
      store.addActivityItem('ws-1', item)
      expect(store.activityFeeds['ws-1']).toHaveLength(1)
    })
  })

  describe('activityFeed getter (session filtering)', () => {
    it('returns empty array when no session selected but sessions exist', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'ws-1'
      // Simulate sessions having been fetched but no session selected yet
      store.sessions = [
        {
          id: 'sess-1',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: null,
          status: 'running',
          startedAt: '2026-01-01T00:00:00Z',
          endedAt: null,
          name: null,
        },
      ]
      store.addActivityItem('ws-1', {
        id: 'a',
        type: 'text',
        content: 'x',
        timestamp: '2026-01-01T00:00:00Z',
        sessionId: 'sess-1',
      })
      expect(store.activityFeed).toHaveLength(0)
    })

    it('returns all items when sessions list is empty (new workspace)', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'ws-1'
      store.sessions = []
      store.addActivityItem('ws-1', {
        id: 'a',
        type: 'text',
        content: 'x',
        timestamp: '2026-01-01T00:00:00Z',
        sessionId: 'sess-1',
      })
      store.addActivityItem('ws-1', {
        id: 'b',
        type: 'text',
        content: 'y',
        timestamp: '2026-01-01T00:00:01Z',
      })
      // Fall-back behavior: with no sessions hydrated, show everything so the
      // user doesn't stare at a blank feed during the fetch window.
      expect(store.activityFeed.map((i) => i.id).sort()).toEqual(['a', 'b'])
    })

    it('keeps workspace-level items (sessionId=null) only on the first session', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'ws-1'
      store.selectedSessionId = 'sess-1'
      // sessions arrive sorted started_at DESC — last element is the oldest.
      store.sessions = [
        {
          id: 'sess-2',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: null,
          status: 'running',
          startedAt: '2026-01-01T00:00:10Z',
          endedAt: null,
          name: null,
        },
        {
          id: 'sess-1',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: null,
          status: 'completed',
          startedAt: '2026-01-01T00:00:00Z',
          endedAt: '2026-01-01T00:00:05Z',
          name: null,
        },
      ]
      store.addActivityItem('ws-1', {
        id: 'a',
        type: 'text',
        content: 'x',
        timestamp: '2026-01-01T00:00:00Z',
        sessionId: 'sess-1',
      })
      store.addActivityItem('ws-1', {
        id: 'b',
        type: 'text',
        content: 'y',
        timestamp: '2026-01-01T00:00:01Z',
        sessionId: 'sess-2',
      })
      store.addActivityItem('ws-1', {
        id: 'c',
        type: 'text',
        content: 'z',
        timestamp: '2026-01-01T00:00:02Z',
      })
      // sess-1 is the first session → keep 'a' and the workspace-level 'c'
      expect(store.activityFeed.map((i) => i.id).sort()).toEqual(['a', 'c'])
    })

    it('hides workspace-level items (sessionId=null) on subsequent sessions', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'ws-1'
      store.selectedSessionId = 'sess-2'
      store.sessions = [
        {
          id: 'sess-2',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: null,
          status: 'running',
          startedAt: '2026-01-01T00:00:10Z',
          endedAt: null,
          name: null,
        },
        {
          id: 'sess-1',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: null,
          status: 'completed',
          startedAt: '2026-01-01T00:00:00Z',
          endedAt: '2026-01-01T00:00:05Z',
          name: null,
        },
      ]
      store.addActivityItem('ws-1', {
        id: 'b',
        type: 'text',
        content: 'y',
        timestamp: '2026-01-01T00:00:11Z',
        sessionId: 'sess-2',
      })
      store.addActivityItem('ws-1', {
        id: 'setup',
        type: 'text',
        content: '[kobo] Running setup script...',
        timestamp: '2026-01-01T00:00:00Z',
      })
      // sess-2 is NOT the first session → setup logs (sessionId=null) are hidden
      expect(store.activityFeed.map((i) => i.id)).toEqual(['b'])
    })

    it('accepts legacy engine session ids for the selected session', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'ws-1'
      store.selectedSessionId = 'sess-1'
      store.sessions = [
        {
          id: 'sess-1',
          workspaceId: 'ws-1',
          pid: null,
          engineSessionId: 'engine-legacy-1',
          status: 'completed',
          startedAt: '2026-01-01T00:00:00Z',
          endedAt: '2026-01-01T00:00:01Z',
          name: null,
        },
      ]
      store.addActivityItem('ws-1', {
        id: 'legacy',
        type: 'text',
        content: 'legacy session event',
        timestamp: '2026-01-01T00:00:00Z',
        sessionId: 'engine-legacy-1',
      })
      store.addActivityItem('ws-1', {
        id: 'other',
        type: 'text',
        content: 'other session event',
        timestamp: '2026-01-01T00:00:01Z',
        sessionId: 'sess-2',
      })

      expect(store.activityFeed.map((i) => i.id)).toEqual(['legacy'])
    })
  })

  describe('toggleFavorite', () => {
    const baseWorkspace: Workspace = {
      id: 'ws-1',
      name: 'Test',
      sprintId: null,
      slackChannelId: null,
      projectPath: '/tmp/test',
      sourceBranch: 'main',
      workingBranch: 'feature/test',
      status: 'idle',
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
      worktreePath: '/tmp/test/.worktrees/feature/test',
      worktreeOwned: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }

    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn())
    })

    it('applies optimistic update and persists on success', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [{ ...baseWorkspace }]

      const updatedAt = '2026-04-17T12:00:00.000Z'
      const returnedWorkspace: Workspace = { ...baseWorkspace, favoritedAt: updatedAt }

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => returnedWorkspace,
      } as Response)

      await store.toggleFavorite('ws-1')

      expect(store.workspaces[0].favoritedAt).toBe(updatedAt)
    })

    it('reverts optimistic update on API error', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [{ ...baseWorkspace }]

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'boom' }),
      } as Response)

      await store.toggleFavorite('ws-1').catch(() => {})

      expect(store.workspaces[0].favoritedAt).toBeNull()
    })
  })

  describe('deleteArchivedSnapshots confirmations', () => {
    it.each([false, true])('preserves refused drafts when a list refresh fails (partial=%s)', async (partial) => {
      const store = useWorkspaceStore()
      store.chatComposerDrafts.a1 = { text: 'keep', attachments: [] }
      store.chatComposerDrafts.a2 = { text: 'delete', attachments: [] }
      store.selectedWorkspaceId = 'a1'
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url, options) => {
          if (options?.method === 'DELETE')
            return Response.json({
              deleted: partial ? 1 : 0,
              deletedIds: partial ? ['a2'] : [],
              warnings: ['a1 changed'],
            })
          if (url === '/api/workspaces/archived') return Response.json([])
          return new Response('{}', { status: 503 })
        }),
      )
      const result = await store.deleteArchivedSnapshots({
        snapshots: [
          { id: 'a1', archivedAt: 'date', sprintId: null },
          { id: 'a2', archivedAt: 'date', sprintId: null },
        ],
      })
      expect(store.archivedLoaded).toBe(true)
      expect(store.activeListLoadFailed).toBe(true)
      expect(result.ids).toEqual(partial ? ['a2'] : [])
      expect(store.chatComposerDrafts.a1?.text).toBe('keep')
      expect(store.selectedWorkspaceId).toBe('a1')
      expect(store.chatComposerDrafts.a2?.text).toBe(partial ? undefined : 'delete')
    })

    it('does not infer deletion from missing rows with an older server response', async () => {
      const store = useWorkspaceStore()
      store.chatComposerDrafts.a1 = { text: 'keep', attachments: [] }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url, options) => Response.json(options?.method === 'DELETE' ? { deleted: 1, warnings: [] } : [])),
      )
      const result = await store.deleteArchivedSnapshots({
        snapshots: [{ id: 'a1', archivedAt: 'date', sprintId: null }],
      })
      expect(result.ids).toEqual([])
      expect(store.chatComposerDrafts.a1?.text).toBe('keep')
    })
  })

  it.each(['sprint-b', null])('keeps the sprint event over an older info response (%s)', async (sprintId) => {
    const store = useWorkspaceStore()
    const old = makeWorkspace({ sprintId: 'sprint-a' })
    store.workspaces = [old]
    store.archivedWorkspaces = [makeWorkspace({ id: 'archived', sprintId: 'sprint-a', archivedAt: 'date' })]
    let finish!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn((url) => {
        if (url === '/api/workspaces/info')
          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        if (url === '/api/sprints') return Promise.resolve(Response.json([]))
        return Promise.resolve(Response.json([{ ...old, sprintId }]))
      }),
    )
    const pending = store.fetchWorkspacesInfo()
    useWebSocketStore()._routeMessage({
      type: 'workspace:sprint-updated',
      payload: { workspaceIds: ['w1', 'archived'], sprintId },
    })
    expect(store.workspaces[0]?.sprintId).toBe(sprintId)
    expect(store.archivedWorkspaces[0]?.sprintId).toBe(sprintId)
    await vi.waitFor(() => expect(store.loading).toBe(false))
    finish(Response.json({ workspaces: [old], prSnapshots: {}, gitStats: {} }))
    await pending
    expect(store.workspaces[0]?.sprintId).toBe(sprintId)
  })

  describe('deleteAllArchived', () => {
    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn())
    })

    const archivedA = makeWorkspace({ id: 'a1', archivedAt: '2026-05-01T00:00:00Z' })
    const archivedB = makeWorkspace({ id: 'a2', archivedAt: '2026-05-02T00:00:00Z' })

    it('clears archived workspaces and returns the deleted count + confirmed ids', async () => {
      const store = useWorkspaceStore()
      store.archivedWorkspaces = [{ ...archivedA }, { ...archivedB }]

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, deleted: 2, deletedIds: ['a1', 'a2'], warnings: [] }),
      } as Response)

      const result = await store.deleteAllArchived({ deleteLocalBranch: true })

      expect(fetch).toHaveBeenCalledWith('/api/workspaces/archived', expect.objectContaining({ method: 'DELETE' }))
      expect(result.deleted).toBe(2)
      expect(result.ids).toEqual(['a1', 'a2'])
      expect(store.archivedWorkspaces).toEqual([])
    })

    it('clears every per-workspace cache including the normalized agent stream', async () => {
      const store = useWorkspaceStore()
      const stream = useAgentStreamStore()
      store.archivedWorkspaces = [{ ...archivedA }]
      store.gitStatsCache.a1 = { commitCount: 1 } as never
      store.pendingWakeups.a1 = { targetAt: '2026-05-01T00:00:00Z' }
      stream.append('a1', { kind: 'message:text', messageId: 'm1', text: 'retained', streaming: false })
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, deleted: 1, deletedIds: ['a1'], warnings: [] }),
      } as Response)

      await store.deleteAllArchived()

      expect(stream.eventsFor('a1')).toEqual([])
      expect(store.gitStatsCache.a1).toBeUndefined()
      expect(store.pendingWakeups.a1).toBeUndefined()
    })

    it('retains the selection and caches of a parent skipped by archive cleanup', async () => {
      const store = useWorkspaceStore()
      store.archivedWorkspaces = [{ ...archivedA }, { ...archivedB }]
      store.selectedWorkspaceId = 'a1'
      store.gitStatsCache.a1 = { commitCount: 1 } as never
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ deleted: 1, deletedIds: ['a2'], warnings: ['parent has children'] }),
      )
      const result = await store.deleteAllArchived()
      expect(result.ids).toEqual(['a2'])
      expect(store.archivedWorkspaces.map((ws) => ws.id)).toEqual(['a1'])
      expect(store.gitStatsCache.a1).toBeDefined()
      expect(store.selectedWorkspaceId).toBe('a1')
    })

    it('surfaces best-effort warnings returned by the backend', async () => {
      const store = useWorkspaceStore()
      store.archivedWorkspaces = [{ ...archivedA }]

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, deleted: 1, deletedIds: ['a1'], warnings: ['worktree stuck'] }),
      } as Response)

      const result = await store.deleteAllArchived()
      expect(result.warnings).toEqual(['worktree stuck'])
    })

    it('disposes any live terminal for every bulk-deleted workspace', async () => {
      const { terminalMap } = await import('../services/terminal-registry')
      const store = useWorkspaceStore()
      store.archivedWorkspaces = [{ ...archivedA }, { ...archivedB }]
      terminalMap.set('a1', {
        terminal: { dispose: vi.fn() } as never,
        fitAddon: {} as never,
        ws: { onclose: () => {}, readyState: WebSocket.OPEN, close: vi.fn() } as never,
        exited: false,
        exitCode: null,
        error: null,
        container: document.createElement('div'),
        opened: true,
        onDataDisposable: { dispose: vi.fn() },
        disconnected: false,
        reconnectAttempt: 0,
        reconnectTimer: setTimeout(() => {}, 60_000),
      })
      terminalMap.set('a2', {
        terminal: { dispose: vi.fn() } as never,
        fitAddon: {} as never,
        ws: { onclose: () => {}, readyState: WebSocket.OPEN, close: vi.fn() } as never,
        exited: false,
        exitCode: null,
        error: null,
        container: document.createElement('div'),
        opened: true,
        onDataDisposable: { dispose: vi.fn() },
        disconnected: false,
        reconnectAttempt: 0,
        reconnectTimer: setTimeout(() => {}, 60_000),
      })

      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, deleted: 2, deletedIds: ['a1', 'a2'], warnings: [] }),
      } as Response)

      await store.deleteAllArchived()

      expect(terminalMap.has('a1')).toBe(false)
      expect(terminalMap.has('a2')).toBe(false)
    })

    it('throws and keeps the archived list intact on API error', async () => {
      const store = useWorkspaceStore()
      store.archivedWorkspaces = [{ ...archivedA }]

      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 500 } as Response)

      await expect(store.deleteAllArchived()).rejects.toThrow()
      expect(store.archivedWorkspaces.length).toBe(1)
    })
  })

  describe('disableAutoLoop', () => {
    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn())
    })

    it('throws when the API returns a non-ok status', async () => {
      const store = useWorkspaceStore()
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'stop failed' }),
      } as Response)

      await expect(store.disableAutoLoop('ws-1')).rejects.toThrow('stop failed')
    })
  })

  describe('stopSubagents', () => {
    it('posts the sub-agent id and returns the stopped count', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ stopped: 1 }) } as Response)
      vi.stubGlobal('fetch', fetchMock)
      const store = useWorkspaceStore()

      await expect(store.stopSubagents('ws-1', 'toolu_a')).resolves.toBe(1)
      expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/ws-1/subagents/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'toolu_a' }),
        signal: expect.any(AbortSignal),
      })
    })

    it('posts an empty object to stop every sub-agent', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ stopped: 2 }) } as Response)
      vi.stubGlobal('fetch', fetchMock)
      const store = useWorkspaceStore()

      await expect(store.stopSubagents('ws-1')).resolves.toBe(2)
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/workspaces/ws-1/subagents/stop',
        expect.objectContaining({ body: JSON.stringify({}) }),
      )
    })

    it('rejects with the server error message and code', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 404,
          json: async () => ({ error: 'not running', code: 'subagent_not_running' }),
        } as Response),
      )
      const store = useWorkspaceStore()

      const rejection = store.stopSubagents('ws-1', 'gone')
      await expect(rejection).rejects.toBeInstanceOf(WorkspaceActionError)
      await expect(rejection).rejects.toMatchObject({ message: 'not running', code: 'subagent_not_running' })
    })

    it('falls back to the HTTP status when the error body is unusable', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => null } as Response))
      const store = useWorkspaceStore()

      await expect(store.stopSubagents('ws-1')).rejects.toMatchObject({ message: 'HTTP 409', code: undefined })
    })
  })

  describe('interruptAgent', () => {
    it('serializes the active-session safety options as JSON', async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response)
      vi.stubGlobal('fetch', fetchMock)
      const store = useWorkspaceStore()

      await store.interruptAgent('ws-1', {
        expectedSessionId: 'session-running',
        disableAutoLoop: true,
      })

      expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/ws-1/interrupt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedSessionId: 'session-running', disableAutoLoop: true }),
        signal: expect.any(AbortSignal),
      })
    })

    it.each(['no_agent_running', 'session_not_active', 'interrupt_failed'])(
      'preserves the %s server code in a WorkspaceActionError',
      async (code) => {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue({
            ok: false,
            status: code === 'interrupt_failed' ? 500 : 409,
            json: async () => ({ error: `interruption failed: ${code}`, code }),
          } as Response),
        )
        const store = useWorkspaceStore()

        const rejection = store.interruptAgent('ws-1')

        await expect(rejection).rejects.toMatchObject({
          name: 'WorkspaceActionError',
          message: `interruption failed: ${code}`,
          code,
        })
        await expect(rejection).rejects.toBeInstanceOf(WorkspaceActionError)
      },
    )

    it.each([
      { status: 409, body: null, expectedMessage: 'HTTP 409', label: 'null body' },
      { status: 409, body: [], expectedMessage: 'HTTP 409', label: 'array body' },
      { status: 409, body: 'invalid response', expectedMessage: 'HTTP 409', label: 'primitive body' },
      {
        status: 409,
        body: { error: 'unknown code', code: 'unknown_code' },
        expectedMessage: 'unknown code',
        label: 'unknown code',
      },
      {
        status: 409,
        body: { error: 'invalid code type', code: 42 },
        expectedMessage: 'invalid code type',
        label: 'non-string code',
      },
      {
        status: 500,
        body: { error: 'incoherent no-agent code', code: 'no_agent_running' },
        expectedMessage: 'incoherent no-agent code',
        label: 'no_agent_running under HTTP 500',
      },
      {
        status: 409,
        body: { error: 'incoherent engine code', code: 'interrupt_failed' },
        expectedMessage: 'incoherent engine code',
        label: 'interrupt_failed under HTTP 409',
      },
    ])('rejects $label as an untagged WorkspaceActionError', async ({ status, body, expectedMessage }) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status,
          json: async () => body,
        } as Response),
      )
      const store = useWorkspaceStore()

      const rejection = store.interruptAgent('ws-1')

      await expect(rejection).rejects.toBeInstanceOf(WorkspaceActionError)
      await expect(rejection).rejects.toMatchObject({
        name: 'WorkspaceActionError',
        message: expectedMessage,
        code: undefined,
      })
    })

    it('uses the HTTP fallback for a non-string error message while preserving a coherent code', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          json: async () => ({ error: 42, code: 'interrupt_failed' }),
        } as Response),
      )
      const store = useWorkspaceStore()

      await expect(store.interruptAgent('ws-1')).rejects.toMatchObject({
        name: 'WorkspaceActionError',
        message: 'HTTP 500',
        code: 'interrupt_failed',
      })
    })
  })

  describe('usage snapshot integration', () => {
    beforeEach(() => {
      setActivePinia(createPinia())
    })

    it('applyUsageSnapshot stores the snapshot under the provider key', () => {
      const store = useWorkspaceStore()
      store.applyUsageSnapshot({
        providerId: 'claude-code',
        snapshot: {
          providerId: 'claude-code',
          status: 'ok',
          buckets: [{ id: 'five_hour', label: 'five_hour', usedPct: 12, resetsAt: '2026-04-29T18:00:00Z' }],
          fetchedAt: '2026-04-29T14:30:00Z',
        },
      })
      expect(store.providerUsage['claude-code']?.status).toBe('ok')
    })

    it('currentProviderUsage resolves via selectedWorkspace.engine', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', engine: 'claude-code' })]
      store.selectedWorkspaceId = 'w1'
      store.applyUsageSnapshot({
        providerId: 'claude-code',
        snapshot: {
          providerId: 'claude-code',
          status: 'ok',
          buckets: [],
          fetchedAt: '2026-04-29T14:30:00Z',
        },
      })
      expect(store.currentProviderUsage?.providerId).toBe('claude-code')
    })

    it('currentProviderUsage returns null when workspace.engine has no provider mapping', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', engine: 'unknown-engine' })]
      store.selectedWorkspaceId = 'w1'
      store.applyUsageSnapshot({
        providerId: 'claude-code',
        snapshot: { providerId: 'claude-code', status: 'ok', buckets: [], fetchedAt: 'now' },
      })
      expect(store.currentProviderUsage).toBeNull()
    })
  })

  describe('pending deferred tool-use (AskUserQuestion)', () => {
    it('round-trips set/get for a pending deferred entry', () => {
      const store = useWorkspaceStore()
      const payload = {
        toolCallId: 'tc-1',
        toolName: 'AskUserQuestion',
        input: { questions: [{ question: 'Q?', options: [{ label: 'A' }] }] },
        agentSessionId: 'agent-sess-A',
      }
      store.setPendingDeferred('w1', payload)
      expect(store.getPendingDeferred('w1')).toEqual(payload)
      expect(store.pendingDeferred.w1).toEqual(payload)
    })

    it('clearPendingDeferred (unconditional) removes the entry', () => {
      const store = useWorkspaceStore()
      store.setPendingDeferred('w1', {
        toolCallId: 'tc-1',
        toolName: 'AskUserQuestion',
        input: {},
        agentSessionId: 'agent-sess-A',
      })
      store.clearPendingDeferred('w1')
      expect(store.getPendingDeferred('w1')).toBeUndefined()
      expect(store.pendingDeferred.w1).toBeUndefined()
    })

    it('clearPendingDeferred(workspaceId, sessionId) only clears when the session matches', () => {
      const store = useWorkspaceStore()
      store.setPendingDeferred('w1', {
        toolCallId: 'tc-1',
        toolName: 'AskUserQuestion',
        input: {},
        agentSessionId: 'agent-sess-A',
      })
      // A different session ending must NOT clear the entry.
      store.clearPendingDeferred('w1', 'agent-sess-B')
      expect(store.getPendingDeferred('w1')?.toolCallId).toBe('tc-1')
      // The owning session ending DOES clear it.
      store.clearPendingDeferred('w1', 'agent-sess-A')
      expect(store.getPendingDeferred('w1')).toBeUndefined()
    })

    it('queue: enqueue 2 items, peek returns first, dequeue returns first then second', () => {
      const store = useWorkspaceStore()
      store.enqueuePending('w1', {
        kind: 'question',
        agentSessionId: 'sA',
        toolCallId: 'q1',
        toolName: 'AskUserQuestion',
        input: {},
      })
      store.enqueuePending('w1', {
        kind: 'permission',
        agentSessionId: 'sA',
        toolCallId: 'p1',
        toolName: 'Bash',
        toolInput: {},
      })
      expect(store.peekPending('w1')?.toolCallId).toBe('q1')
      expect(store.dequeuePending('w1')?.toolCallId).toBe('q1')
      expect(store.peekPending('w1')?.toolCallId).toBe('p1')
      expect(store.dequeuePending('w1')?.toolCallId).toBe('p1')
      expect(store.peekPending('w1')).toBeUndefined()
    })

    it('enqueuePending dedups on toolCallId — a second insert is a no-op', () => {
      const store = useWorkspaceStore()
      store.enqueuePending('w1', {
        kind: 'question',
        agentSessionId: 'sA',
        toolCallId: 'q1',
        toolName: 'AskUserQuestion',
        input: { questions: [] },
      })
      // Same toolCallId, different shape (e.g. live event arriving while a
      // replay is still in flight) — must NOT add a duplicate to the queue.
      store.enqueuePending('w1', {
        kind: 'question',
        agentSessionId: 'sA',
        toolCallId: 'q1',
        toolName: 'AskUserQuestion',
        input: { questions: [{ question: 'Q?' }] },
      })
      expect(store.pendingQueue.w1?.length).toBe(1)
    })

    it('clears an expired question when its agent session already ended', async () => {
      const store = useWorkspaceStore()
      store.enqueuePending('w1', {
        kind: 'question',
        agentSessionId: 'sA',
        toolCallId: 'q1',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            { id: 'q', question: 'Which contract?' },
            { id: 'secret', question: 'PIN?', isSecret: true },
          ],
        },
      })
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          json: async () => ({ error: "No agent running for workspace 'w1'" }),
        } as Response)
        .mockResolvedValueOnce({ ok: true, json: async () => [] } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await expect(store.submitDeferredAnswer('w1', { q: 'answer', secret: 'private' }, 'q1')).rejects.toThrow(
          /No agent running/,
        )
        expect(store.chatComposerDrafts.w1?.text).toBe('Which contract? → answer')
        expect(store.peekPending('w1')).toBeUndefined()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('sends an inline free-form response with a deferred answer', async () => {
      const store = useWorkspaceStore()
      const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await store.submitDeferredAnswer('w1', { detail: 'Autre' }, 'q1', false, 'Tester sur un appareil physique.')
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/workspaces/w1/deferred-tool-use/answer',
          expect.objectContaining({
            body: JSON.stringify({
              answers: { detail: 'Autre' },
              toolCallId: 'q1',
              awaitingFreeForm: false,
              response: 'Tester sur un appareil physique.',
            }),
          }),
        )
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('keeps an invalid native form visible and dequeues it after a corrected answer succeeds', async () => {
      const store = useWorkspaceStore()
      store.enqueuePending('w1', {
        kind: 'question',
        agentSessionId: 'sA',
        toolCallId: 'native-form',
        toolName: 'AskUserQuestion',
        input: { questions: [{ id: 'name', freeText: true, minLength: 2 }] },
      })
      vi.spyOn(store, 'fetchWorkspaces').mockResolvedValue(undefined)
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          json: async () => ({ error: 'Invalid response for pending user input' }),
        } as Response)
        .mockResolvedValueOnce({ ok: true } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await expect(store.submitDeferredAnswer('w1', { name: 'x' }, 'native-form')).rejects.toThrow('Invalid response')
        expect(store.peekPending('w1')?.toolCallId).toBe('native-form')
        await store.submitDeferredAnswer('w1', { name: 'valid' }, 'native-form')
        expect(store.peekPending('w1')).toBeUndefined()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('preserves typed multi-select values instead of splitting their display strings', async () => {
      const store = useWorkspaceStore()
      const fetchMock = vi.fn().mockResolvedValue({ ok: true } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await store.submitDeferredAnswer('w1', { q: 'One, Two, Three' }, 'q1', false, undefined, {
          q: ['One, Two', 'Three'],
        })
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/workspaces/w1/deferred-tool-use/answer',
          expect.objectContaining({
            body: JSON.stringify({
              answers: { q: 'One, Two, Three' },
              toolCallId: 'q1',
              awaitingFreeForm: false,
              selections: { q: ['One, Two', 'Three'] },
            }),
          }),
        )
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('clearPendingForSession drops items of one session, leaves the other', () => {
      const store = useWorkspaceStore()
      store.enqueuePending('w1', {
        kind: 'question',
        agentSessionId: 'sA',
        toolCallId: 'q1',
        toolName: 'AskUserQuestion',
        input: {},
      })
      store.enqueuePending('w1', {
        kind: 'permission',
        agentSessionId: 'sB',
        toolCallId: 'p1',
        toolName: 'Bash',
        toolInput: {},
      })
      store.clearPendingForSession('w1', 'sA')
      expect(store.peekPending('w1')?.agentSessionId).toBe('sB')
    })

    it('submitDeferredPermission posts to the right endpoint', async () => {
      const store = useWorkspaceStore()
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await store.submitDeferredPermission('w1', 'tc-1', 'allow', 'why not')
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/workspaces/w1/deferred-permission/decision',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ toolCallId: 'tc-1', decision: 'allow', reason: 'why not', scope: 'once' }),
          }),
        )
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('isolates pending entries per-workspace', () => {
      const store = useWorkspaceStore()
      store.setPendingDeferred('w1', {
        toolCallId: 'a',
        toolName: 'AskUserQuestion',
        input: {},
        agentSessionId: 'agent-sess-A',
      })
      store.setPendingDeferred('w2', {
        toolCallId: 'b',
        toolName: 'AskUserQuestion',
        input: {},
        agentSessionId: 'agent-sess-B',
      })
      store.clearPendingDeferred('w1')
      expect(store.getPendingDeferred('w1')).toBeUndefined()
      expect(store.getPendingDeferred('w2')?.toolCallId).toBe('b')
    })
  })

  describe('updateWorkspaceDescription action', () => {
    beforeEach(() => {
      vi.unstubAllGlobals()
    })

    it('PATCHes /api/workspaces/:id with description and applies the response', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', description: null })]
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ ...store.workspaces[0], description: 'Hello' }),
      } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await store.updateWorkspaceDescription('w1', 'Hello')
        expect(fetchMock).toHaveBeenCalledWith(
          '/api/workspaces/w1',
          expect.objectContaining({
            method: 'PATCH',
            body: JSON.stringify({ description: 'Hello' }),
          }),
        )
        expect(store.workspaces[0].description).toBe('Hello')
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('reverts the optimistic update when the request fails', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', description: 'before' })]
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ error: 'too long' }),
      } as Response)
      vi.stubGlobal('fetch', fetchMock)
      try {
        await expect(store.updateWorkspaceDescription('w1', 'Hello')).rejects.toThrow()
        expect(store.workspaces[0].description).toBe('before')
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('applies the response by workspace id when the list is reordered in flight', async () => {
      const store = useWorkspaceStore()
      const first = makeWorkspace({ id: 'w1', description: null })
      const second = makeWorkspace({ id: 'w2', description: 'second' })
      store.workspaces = [first, second]
      let resolve!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>((r) => (resolve = r))),
      )

      try {
        const update = store.updateWorkspaceDescription('w1', 'updated')
        store.workspaces = [second, { ...first, description: 'updated' }]
        resolve({ ok: true, json: async () => ({ ...first, description: 'server value' }) } as Response)
        await update

        expect(store.workspaces.find((workspace) => workspace.id === 'w1')?.description).toBe('server value')
        expect(store.workspaces.find((workspace) => workspace.id === 'w2')?.description).toBe('second')
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  describe('fetchSessions ordering', () => {
    afterEach(() => {
      localStorage.removeItem('kobo:session:w1')
      vi.unstubAllGlobals()
    })

    it.each(['other', 'original'])(
      'keeps a later selection of %s when a new session finishes creating',
      async (choice) => {
        const store = useWorkspaceStore()
        store.selectedWorkspaceId = 'w1'
        store.selectSession('original')
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ id: 'created', workspaceId: 'w1' })))

        const creating = store.createSession('w1')
        store.selectSession('other')
        if (choice === 'original') store.selectSession(choice)
        await creating

        expect(store.sessions[0]?.id).toBe('created')
        expect(store.selectedSessionId).toBe(choice)
        expect(localStorage.getItem('kobo:session:w1')).toBe(choice)
      },
    )

    it('does not follow a late session start after the user deliberately returned to the original session', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.selectSession('original')
      const sessions = ['original', 'other', 'started'].map((id) => ({ id, workspaceId: 'w1' }))
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(sessions)))
      const loading = store.fetchSessions('w1', 'started')
      store.selectSession('other')
      store.selectSession('original')
      await loading
      expect(store.sessions).toEqual(sessions)
      expect(store.selectedSessionId).toBe('original')
      expect(localStorage.getItem('kobo:session:w1')).toBe('original')
    })

    it.each(['refresh', 'review'])(
      'waits for the latest %s during navigation without replacing its target',
      async (kind) => {
        const store = useWorkspaceStore()
        store.selectedWorkspaceId = 'w1'
        store.selectSession('original')
        const first = Promise.withResolvers<Response>()
        const sessions = ['original', 'target', 'review'].map((id) => ({ id, workspaceId: 'w1' }))
        vi.stubGlobal(
          'fetch',
          vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json(sessions)),
        )
        const navigation = store.fetchSessions('w1', 'target', new AbortController())
        const read = store
          .fetchSessions('w1', kind === 'review' ? () => 'review' : undefined)
          .then(() => store.sessions)
        first.resolve(Response.json([{ id: 'original' }]))
        await navigation
        expect(await read).toEqual(sessions)
        expect(store.selectedSessionId).toBe('target')
      },
    )

    it('keeps the created session when an earlier list arrives late', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      const read = Promise.withResolvers<Response>()
      const created = { id: 'created', workspaceId: 'w1', status: 'idle' }
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockReturnValueOnce(read.promise)
          .mockResolvedValueOnce(Response.json(created))
          .mockResolvedValueOnce(Response.json([created, { id: 'old' }])),
      )

      const listing = store.fetchSessions('w1')
      await store.createSession('w1')
      read.resolve(Response.json([{ id: 'old' }]))
      await listing

      expect(store.sessions.map((session) => session.id)).toEqual(['created', 'old'])
      expect(store.selectedSessionId).toBe('created')
      expect(localStorage.getItem('kobo:session:w1')).toBe('created')
    })

    it('keeps a newer session state when the creation receipt arrives after a refresh', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      const receipt = Promise.withResolvers<Response>()
      const ended = { id: 'created', workspaceId: 'w1', status: 'completed' }
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockReturnValueOnce(receipt.promise)
          .mockResolvedValueOnce(Response.json([ended])),
      )

      const creating = store.createSession('w1')
      await store.fetchSessions('w1')
      receipt.resolve(Response.json({ ...ended, status: 'idle' }))
      await creating

      expect(store.sessions).toEqual([ended])
    })

    it('keeps a later selection during the refresh after deleting the selected session', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.selectSession('removed')
      const refresh = Promise.withResolvers<Response>()
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockReturnValueOnce(refresh.promise)
      vi.stubGlobal('fetch', fetch)

      const deleting = store.deleteSession('w1', 'removed')
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
      store.selectSession('other')
      refresh.resolve(
        Response.json([
          { id: 'current', activationOrder: 2 },
          { id: 'other', activationOrder: 1 },
        ]),
      )
      await deleting

      expect(store.selectedSessionId).toBe('other')
      expect(localStorage.getItem('kobo:session:w1')).toBe('other')
    })

    it('clears the selection when the last session disappeared in another client', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.selectSession('removed')
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([])))

      await store.fetchSessions('w1')

      expect(store.selectedSessionId).toBeNull()
      expect(localStorage.getItem('kobo:session:w1')).toBeNull()
    })

    it('retains the latest session loader when an older request ends, and clears it on failure', async () => {
      const store = useWorkspaceStore()
      const resolve: Array<(response: Response) => void> = []
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((done) => {
              resolve.push(done)
            }),
        ),
      )
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const first = store.fetchSessions('w1')
        const second = store.fetchSessions('w1')
        resolve[0]({ ok: true, json: async () => [] } as Response)
        await first
        expect(store.loadingSessions.w1).toBe(true)
        resolve[1]({ ok: false, status: 500 } as Response)
        await second
        expect(store.loadingSessions.w1).toBeUndefined()
      } finally {
        log.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it('ignores an older response for the same workspace when requests overlap', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      let resolveFirst!: (response: Response) => void
      let resolveSecond!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFirst = resolve)))
          .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveSecond = resolve))),
      )
      const session = (id: string) => ({
        id,
        workspaceId: 'w1',
        pid: null,
        engineSessionId: null,
        status: 'completed',
        startedAt: '2026-01-01T00:00:00Z',
        endedAt: '2026-01-01T00:00:01Z',
        name: null,
      })

      const first = store.fetchSessions('w1')
      const second = store.fetchSessions('w1')
      expect(store.loadingSessions.w1).toBe(true)
      resolveSecond({ ok: true, json: async () => [session('new')] } as Response)
      await second
      expect(store.loadingSessions.w1).toBeUndefined()
      resolveFirst({ ok: true, json: async () => [session('old')] } as Response)
      await first

      expect(store.sessions.map((item) => item.id)).toEqual(['new'])
      vi.unstubAllGlobals()
    })
  })

  describe('fetchWorkspaceDetails ordering', () => {
    it('removes a missing workspace from stale lists and reports its disappearance', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace(), makeWorkspace({ id: 'w2' })]
      store.archivedWorkspaces = [makeWorkspace()]
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"error":"Workspace not found"}', { status: 404 })),
      )
      expect(await store.fetchWorkspaceDetails('w1')).toBe(false)
      expect(store.workspaces.map((workspace) => workspace.id)).toEqual(['w2'])
      expect(store.archivedWorkspaces).toEqual([])
      vi.unstubAllGlobals()
    })

    it('ignores a missing response after switching to another workspace', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace(), makeWorkspace({ id: 'w2' })]
      let finish!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve
            }),
        ),
      )
      const pending = store.fetchWorkspaceDetails('w1')
      store.selectedWorkspaceId = 'w2'
      finish(new Response('{"error":"Workspace not found"}', { status: 404 }))
      expect(await pending).toBeUndefined()
      expect(store.selectedWorkspaceId).toBe('w2')
      expect(store.workspaces).toHaveLength(2)
      vi.unstubAllGlobals()
    })

    it('ignores an older overlapping response for the selected workspace', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1', name: 'initial' })]
      let resolveFirst!: (response: Response) => void
      let resolveSecond!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveFirst = resolve)))
          .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveSecond = resolve))),
      )

      const first = store.fetchWorkspaceDetails('w1')
      const second = store.fetchWorkspaceDetails('w1')
      resolveSecond({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ workspace: makeWorkspace({ id: 'w1', name: 'new' }), tasks: [] }),
      } as unknown as Response)
      await second
      resolveFirst({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ workspace: makeWorkspace({ id: 'w1', name: 'old' }), tasks: [] }),
      } as unknown as Response)
      await first

      expect(store.workspaces[0]?.name).toBe('new')
      vi.unstubAllGlobals()
    })

    it('applies agentLiveness from the GET /:id response for the selected workspace', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1' })]
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ...makeWorkspace({ id: 'w1' }),
              tasks: [],
              agentLiveness: { status: 'running', agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' },
            }),
        } as unknown as Response),
      )

      await store.fetchWorkspaceDetails('w1')

      expect(store.agentLiveness.w1).toEqual({
        status: 'running',
        agentSessionId: 's1',
        startedAt: 't0',
        lastEventAt: 't1',
      })
      vi.unstubAllGlobals()
    })

    it('clears a stale agentLiveness entry when GET /:id reports no controller', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1' })]
      store.agentLiveness = { w1: { status: 'running', agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' } }
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ...makeWorkspace({ id: 'w1' }), tasks: [], agentLiveness: null }),
        } as unknown as Response),
      )

      await store.fetchWorkspaceDetails('w1')

      expect(store.agentLiveness.w1).toBeUndefined()
      vi.unstubAllGlobals()
    })

    it('does not let a stale response overwrite a status that changed via WebSocket while the request was in flight, and ignores stale agentLiveness', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'executing' })]

      let resolveFetch!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>((resolve) => (resolveFetch = resolve))),
      )

      const fetching = store.fetchWorkspaceDetails('w1')

      // Simulate the WebSocket announcing a status change while the read is
      // in flight. Deselect around the call so correctif 3's own
      // liveness-refresh hook on `updateWorkspaceFromEvent` doesn't fire a
      // second, self-healing `fetchWorkspaceDetails` — this test isolates
      // the dedicated `_workspaceEventVersions` guard, not the pre-existing
      // per-request version counter.
      store.selectedWorkspaceId = null
      store.updateWorkspaceFromEvent('w1', { status: 'awaiting-user' })
      store.selectedWorkspaceId = 'w1'

      resolveFetch({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...makeWorkspace({ id: 'w1', status: 'executing' }),
            tasks: [],
            agentLiveness: { status: 'running', agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' },
          }),
      } as unknown as Response)
      await fetching

      // The stale `executing` from the in-flight request must not clobber
      // the fresher `awaiting-user` the WebSocket already applied.
      expect(store.workspaces[0]?.status).toBe('awaiting-user')
      expect(store.agentLiveness.w1).toBeUndefined()
      vi.unstubAllGlobals()
    })
  })

  describe('applyAgentLiveness (pure state merge)', () => {
    it('stores the liveness object for the workspace', () => {
      const store = useWorkspaceStore()
      const liveness = { status: 'running' as const, agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' }
      store.applyAgentLiveness('w1', liveness)
      expect(store.agentLiveness.w1).toEqual(liveness)
    })

    it('removes the entry when liveness is null', () => {
      const store = useWorkspaceStore()
      store.agentLiveness = { w1: { status: 'running', agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' } }
      store.applyAgentLiveness('w1', null)
      expect(store.agentLiveness.w1).toBeUndefined()
    })

    it('leaves an unrelated workspace entry untouched', () => {
      const store = useWorkspaceStore()
      store.agentLiveness = { w2: { status: 'running', agentSessionId: 's2', startedAt: 't0', lastEventAt: 't1' } }
      store.applyAgentLiveness('w1', null)
      expect(store.agentLiveness.w2).toBeDefined()
    })

    it('marks the workspace as loaded whether or not a controller is reported', () => {
      const store = useWorkspaceStore()
      store.applyAgentLiveness('w1', null)
      expect(store.agentLivenessLoaded.w1).toBe(true)

      store.applyAgentLiveness('w2', { status: 'running', agentSessionId: 's2', startedAt: 't0', lastEventAt: 't1' })
      expect(store.agentLivenessLoaded.w2).toBe(true)
    })
  })

  describe('agentLivenessLoaded — confirmed-absence tracking (liveness false-positive fix)', () => {
    it('trusts a fresh empty poll over replayed starts but ignores a poll started before a live session', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.selectedSessionId = 'draft'
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'executing' })]
      const snapshot = () =>
        Response.json({ workspaces: store.workspaces, agentLiveness: {}, prSnapshots: {}, gitStats: {} })
      const delayed = Promise.withResolvers<Response>()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(snapshot()).mockReturnValueOnce(delayed.promise))
      store.setActiveAgentSession('w1', 'orphan')
      await store.fetchWorkspacesInfo()
      expect(store.otherRunningPrimaryId).toBeUndefined()
      const poll = store.fetchWorkspacesInfo()
      store.setActiveAgentSession('w1', 'live')
      delayed.resolve(snapshot())
      await poll
      expect(store.otherRunningPrimaryId).toBe('live')
      vi.unstubAllGlobals()
    })

    it('does not treat an unloaded workspace as a confirmed absent controller', () => {
      const store = useWorkspaceStore()
      // Never fetched: no entry in either map.
      expect(store.agentLivenessLoaded.w1).toBeUndefined()
      expect(store.agentLiveness.w1).toBeUndefined()
    })

    it('clears the loaded marker when a status change arrives via WebSocket, even for a non-selected workspace', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = null
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      store.agentLivenessLoaded = { w1: true }
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      store.updateWorkspaceFromEvent('w1', { status: 'executing' })

      expect(store.agentLivenessLoaded.w1).toBeUndefined()
      vi.unstubAllGlobals()
    })

    it('does not touch the loaded marker when the patch carries no status field', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1' })]
      store.agentLivenessLoaded = { w1: true }

      store.updateWorkspaceFromEvent('w1', { description: 'x' })

      expect(store.agentLivenessLoaded.w1).toBe(true)
    })

    it('re-confirms loaded once the selected workspace status-change fetch resolves', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ ...makeWorkspace({ id: 'w1', status: 'executing' }), tasks: [], agentLiveness: null }),
      } as unknown as Response)
      vi.stubGlobal('fetch', fetchMock)

      store.updateWorkspaceFromEvent('w1', { status: 'executing' })
      // Immediately after the WS event, and before the fetch resolves, the
      // marker must be cleared — this is the window that used to produce a
      // false "agent not running" warning.
      expect(store.agentLivenessLoaded.w1).toBeUndefined()

      await vi.waitFor(() => expect(store.agentLivenessLoaded.w1).toBe(true))
      vi.unstubAllGlobals()
    })

    it('fetchWorkspacesInfo marks every returned workspace as loaded, including ones absent from agentLiveness', async () => {
      const store = useWorkspaceStore()
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [
              makeWorkspace({ id: 'ws-1', status: 'idle' }),
              makeWorkspace({ id: 'ws-2', status: 'executing' }),
            ],
            prSnapshots: {},
            gitStats: {},
            agentLiveness: { 'ws-2': { status: 'running', agentSessionId: 's2', startedAt: 't0', lastEventAt: 't1' } },
          }),
      })
      vi.stubGlobal('fetch', fetchMock)

      await store.fetchWorkspacesInfo()

      expect(store.agentLivenessLoaded['ws-1']).toBe(true)
      expect(store.agentLivenessLoaded['ws-2']).toBe(true)
      expect(store.agentLiveness['ws-1']).toBeUndefined()
      vi.unstubAllGlobals()
    })
  })

  describe('updateWorkspaceFromEvent — agentLiveness refresh on status change', () => {
    it('refreshes agentLiveness via GET /:id when the selected workspace flips status', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ...makeWorkspace({ id: 'w1', status: 'executing' }),
            tasks: [],
            agentLiveness: { status: 'running', agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' },
          }),
      } as unknown as Response)
      vi.stubGlobal('fetch', fetchMock)

      store.updateWorkspaceFromEvent('w1', { status: 'executing' })
      await vi.waitFor(() => expect(store.agentLiveness.w1).toBeDefined())

      expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w1', expect.anything())
      expect(store.agentLiveness.w1).toEqual({
        status: 'running',
        agentSessionId: 's1',
        startedAt: 't0',
        lastEventAt: 't1',
      })
      vi.unstubAllGlobals()
    })

    it('does not fetch when the status change is for a non-selected workspace', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w2', status: 'idle' })]
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      store.updateWorkspaceFromEvent('w2', { status: 'executing' })

      expect(fetchMock).not.toHaveBeenCalled()
      vi.unstubAllGlobals()
    })

    it('does not fetch when the patch carries no status field', () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      store.workspaces = [makeWorkspace({ id: 'w1' })]
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)

      store.updateWorkspaceFromEvent('w1', { description: 'x' })

      expect(fetchMock).not.toHaveBeenCalled()
      vi.unstubAllGlobals()
    })
  })

  describe('workspace:description-updated WS handler', () => {
    it('updates the matching workspace in state', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', description: 'old' })]
      const ws = useWebSocketStore()
      ws._routeMessage({
        type: 'workspace:description-updated',
        workspaceId: 'w1',
        payload: { description: 'NEW' },
      })
      expect(store.workspaces[0].description).toBe('NEW')
    })
  })

  describe('workspace:agent-description-updated WS handler', () => {
    it('updates the matching workspace agentDescription in state', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', description: null, agentDescription: 'old' })]
      const ws = useWebSocketStore()
      ws._routeMessage({
        type: 'workspace:agent-description-updated',
        workspaceId: 'w1',
        payload: { agentDescription: 'NEW LIVE STATUS' },
      })
      expect(store.workspaces[0].agentDescription).toBe('NEW LIVE STATUS')
    })

    it('does not touch the user description', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', description: 'user thing', agentDescription: null })]
      const ws = useWebSocketStore()
      ws._routeMessage({
        type: 'workspace:agent-description-updated',
        workspaceId: 'w1',
        payload: { agentDescription: 'agent thing' },
      })
      expect(store.workspaces[0].description).toBe('user thing')
      expect(store.workspaces[0].agentDescription).toBe('agent thing')
    })
  })

  describe('quota backoff store', () => {
    beforeEach(() => setActivePinia(createPinia()))

    it('setPendingQuotaBackoff stores the payload by workspaceId', () => {
      const store = useWorkspaceStore()
      store.setPendingQuotaBackoff('w1', {
        targetAt: '2026-05-06T13:30:00Z',
        resetsAt: null,
        source: 'fallback_ladder',
        reason: 'quota',
      })
      expect(store.pendingQuotaBackoffs.w1?.targetAt).toBe('2026-05-06T13:30:00Z')
    })

    it('clearPendingQuotaBackoff removes the entry', () => {
      const store = useWorkspaceStore()
      store.setPendingQuotaBackoff('w1', { targetAt: 't', resetsAt: null, source: 'fallback_ladder', reason: 'quota' })
      store.clearPendingQuotaBackoff('w1')
      expect(store.pendingQuotaBackoffs.w1).toBeUndefined()
    })

    it('cancelQuotaBackoff issues DELETE and clears state optimistically', async () => {
      const store = useWorkspaceStore()
      store.setPendingQuotaBackoff('w1', { targetAt: 't', resetsAt: null, source: 'fallback_ladder', reason: 'quota' })
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
      await store.cancelQuotaBackoff('w1')
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/workspaces/w1/quota-backoff',
        expect.objectContaining({ method: 'DELETE' }),
      )
      expect(store.pendingQuotaBackoffs.w1).toBeUndefined()
    })

    it('keeps the quota banner and reports the failure when the cancel is not confirmed', async () => {
      const store = useWorkspaceStore()
      store.setPendingQuotaBackoff('w1', { targetAt: 't', resetsAt: null, source: 'fallback_ladder', reason: 'quota' })
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
      await expect(store.cancelQuotaBackoff('w1')).rejects.toThrow()
      expect(store.pendingQuotaBackoffs.w1?.targetAt).toBe('t')
    })

    it('keeps the wakeup banner and reports the failure when the cancel is not confirmed', async () => {
      const store = useWorkspaceStore()
      store.setPendingWakeup('w1', { targetAt: 't' } as never)
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
      await expect(store.cancelPendingWakeup('w1')).rejects.toThrow()
      expect(store.pendingWakeups.w1?.targetAt).toBe('t')
    })

    it('resumes the interrupted session instead of starting a fresh one', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      const start = vi.spyOn(store, 'startWorkspace').mockResolvedValue()
      const session = {
        id: 'sess-1',
        workspaceId: 'w1',
        pid: null,
        engineSessionId: null,
        status: 'error',
        startedAt: '2026-01-01T00:00:00Z',
        endedAt: '2026-01-01T00:00:01Z',
        name: null,
      }
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [session] } as Response))

      await store.resumeQuotaBackoffNow('w1')

      expect(start).toHaveBeenCalledWith('w1', undefined, 'sess-1', true)
      vi.unstubAllGlobals()
    })

    it('falls back to a fresh start when there is no resumable session', async () => {
      const store = useWorkspaceStore()
      store.selectedWorkspaceId = 'w1'
      const start = vi.spyOn(store, 'startWorkspace').mockResolvedValue()
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] } as Response))

      await store.resumeQuotaBackoffNow('w1')

      expect(start).toHaveBeenCalledWith('w1')
      vi.unstubAllGlobals()
    })
  })

  describe('cron WS handlers', () => {
    it('cron:created adds the cron to the workspace list', () => {
      const store = useWorkspaceStore()
      const ws = useWebSocketStore()
      store.crons.w1 = []
      ws._routeMessage({
        type: 'cron:created',
        workspaceId: 'w1',
        payload: {
          cron: {
            id: 'c1',
            workspaceId: 'w1',
            expression: '@hourly',
            prompt: 'p',
            label: null,
            agentSessionId: null,
            nextFireAt: '2026-05-07T11:00:00Z',
            lastFiredAt: null,
            oneShot: false,
            createdAt: '2026-05-07T10:00:00Z',
          },
        },
      })
      expect(store.crons.w1).toHaveLength(1)
      expect(store.crons.w1?.[0]?.id).toBe('c1')
    })

    it('cron:fired updates nextFireAt + lastFiredAt of the matching cron', () => {
      const store = useWorkspaceStore()
      const ws = useWebSocketStore()
      store.crons.w1 = [
        {
          id: 'c1',
          workspaceId: 'w1',
          expression: '@hourly',
          prompt: 'p',
          label: null,
          agentSessionId: null,
          nextFireAt: '2026-05-07T11:00:00Z',
          lastFiredAt: null,
          oneShot: false,
          createdAt: '2026-05-07T10:00:00Z',
        },
      ]
      ws._routeMessage({
        type: 'cron:fired',
        workspaceId: 'w1',
        payload: { id: 'c1', nextFireAt: '2026-05-07T12:00:00Z', status: 'fired' },
      })
      expect(store.crons.w1?.[0]?.nextFireAt).toBe('2026-05-07T12:00:00Z')
      expect(store.crons.w1?.[0]?.lastFiredAt).not.toBeNull()
    })

    it('cron:cancelled removes the cron', () => {
      const store = useWorkspaceStore()
      const ws = useWebSocketStore()
      store.crons.w1 = [
        {
          id: 'c1',
          workspaceId: 'w1',
          expression: '@hourly',
          prompt: 'p',
          label: null,
          agentSessionId: null,
          nextFireAt: '2026-05-07T11:00:00Z',
          lastFiredAt: null,
          oneShot: false,
          createdAt: '2026-05-07T10:00:00Z',
        },
      ]
      ws._routeMessage({ type: 'cron:cancelled', workspaceId: 'w1', payload: { id: 'c1', reason: 'user' } })
      expect(store.crons.w1).toHaveLength(0)
    })

    it('cron:updated replaces the workspace list', () => {
      const store = useWorkspaceStore()
      const ws = useWebSocketStore()
      store.crons.w1 = []
      ws._routeMessage({
        type: 'cron:updated',
        workspaceId: 'w1',
        payload: {
          crons: [
            {
              id: 'c1',
              workspaceId: 'w1',
              expression: '@hourly',
              prompt: 'p',
              label: null,
              agentSessionId: null,
              nextFireAt: '2026-05-07T11:00:00Z',
              lastFiredAt: null,
              oneShot: false,
              createdAt: '2026-05-07T10:00:00Z',
            },
          ],
        },
      })
      expect(store.crons.w1).toHaveLength(1)
    })
  })

  describe('workspace grouping with PR attention', () => {
    beforeEach(() => {
      setActivePinia(createPinia())
    })

    function failingCiSnapshot(): PrSnapshot {
      return {
        number: 1,
        title: 't',
        url: 'u',
        state: 'OPEN',
        base: 'main',
        reviewDecision: null,
        author: { login: 'a' },
        assignees: [],
        reviewers: [],
        labels: [],
        ci: { rollup: 'FAILURE', checks: [] },
        updatedAt: '',
        unresolvedReviewThreadsCount: 0,
        readyToMerge: false,
      }
    }

    it('keeps ready PR cards in attention through a mergeability recalculation', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      const ready: PrSnapshot = {
        ...failingCiSnapshot(),
        ci: { rollup: 'SUCCESS', checks: [] },
        mergeable: 'MERGEABLE',
        readyToMerge: true,
      }
      for (const snapshot of [ready, { ...ready, mergeable: 'UNKNOWN' as const, readyToMerge: false }, ready]) {
        store.prSnapshots = { w1: snapshot }
        expect(store.needsAttention.map((w) => w.id)).toEqual(['w1'])
        expect(store.idle).toEqual([])
      }
      store.prSnapshots = { w1: { ...ready, mergeable: 'UNKNOWN', readyToMerge: false } }
      store.workspaces[0]!.status = 'executing'
      expect(store.needsAttention).toEqual([])
      expect(store.running.map((w) => w.id)).toEqual(['w1'])
    })

    it('moves an executing workspace with failing CI into needsAttention, not running', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'executing' })]
      store.prSnapshots = { w1: failingCiSnapshot() }
      expect(store.needsAttention.map((w) => w.id)).toEqual(['w1'])
      expect(store.running.map((w) => w.id)).toEqual([])
    })

    it('moves an idle workspace with failing CI out of idle into needsAttention', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      store.prSnapshots = { w1: failingCiSnapshot() }
      expect(store.needsAttention.map((w) => w.id)).toEqual(['w1'])
      expect(store.idle.map((w) => w.id)).toEqual([])
    })

    it('moves an idle workspace with blocking changes-requested into needsAttention', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      store.prSnapshots = {
        w1: {
          ...failingCiSnapshot(),
          ci: { rollup: 'SUCCESS', checks: [] },
          reviewDecision: 'CHANGES_REQUESTED',
          reviewers: [{ login: 'reviewer', state: 'CHANGES_REQUESTED' }],
          unresolvedReviewThreadsCount: 1,
        },
      }
      expect(store.needsAttention.map((w) => w.id)).toEqual(['w1'])
      expect(store.idle.map((w) => w.id)).toEqual([])
    })

    it('keeps a busy workspace with a ready PR in running, not needsAttention', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'executing' })]
      store.prSnapshots = { w1: { ...failingCiSnapshot(), ci: { rollup: 'SUCCESS', checks: [] }, readyToMerge: true } }
      expect(store.running.map((w) => w.id)).toEqual(['w1'])
      expect(store.needsAttention.map((w) => w.id)).toEqual([])
    })

    it('moves an idle workspace with a ready PR into needsAttention, not idle', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', status: 'idle' })]
      store.prSnapshots = { w1: { ...failingCiSnapshot(), ci: { rollup: 'SUCCESS', checks: [] }, readyToMerge: true } }
      expect(store.needsAttention.map((w) => w.id)).toEqual(['w1'])
      expect(store.idle.map((w) => w.id)).toEqual([])
    })

    describe('muteDrawer grouping matrix', () => {
      const STATUSES = [
        'created',
        'extracting',
        'brainstorming',
        'executing',
        'compacting',
        'awaiting-user',
        'completed',
        'idle',
        'error',
        'quota',
      ] as const
      const BUSY = ['extracting', 'brainstorming', 'executing', 'compacting']
      const base = failingCiSnapshot()
      const PR_STATES: Record<string, PrSnapshot | undefined> = {
        none: undefined,
        'ci-failed': base,
        'changes-requested': {
          ...base,
          ci: { rollup: 'SUCCESS', checks: [] },
          reviewDecision: 'CHANGES_REQUESTED',
          reviewers: [{ login: 'r', state: 'CHANGES_REQUESTED' }],
        },
        'ready-to-merge': { ...base, ci: { rollup: 'SUCCESS', checks: [] }, readyToMerge: true },
        'mergeability-pending': { ...base, ci: { rollup: 'SUCCESS', checks: [] }, mergeable: 'UNKNOWN' },
      }
      const groupsOf = (store: ReturnType<typeof useWorkspaceStore>) =>
        (['needsAttention', 'running', 'idle'] as const).filter((g) => store[g].some((w) => w.id === 'w1'))
      const prefs = (muteDrawer: boolean) => ({
        muteBrowser: false,
        muteSound: false,
        muteToast: false,
        muteDrawer,
        keepQuestions: false,
      })

      for (const status of STATUSES) {
        for (const [prName, snapshot] of Object.entries(PR_STATES)) {
          it(`groups muted ${status} / ${prName} by activity alone`, () => {
            const store = useWorkspaceStore()
            store.workspaces = [makeWorkspace({ id: 'w1', status, notificationPrefs: prefs(true) })]
            store.prSnapshots = snapshot ? { w1: snapshot } : {}
            expect(groupsOf(store)).toEqual([BUSY.includes(status) ? 'running' : 'idle'])
          })

          it(`keeps unmuted ${status} / ${prName} in at most one group, as before`, () => {
            const store = useWorkspaceStore()
            store.workspaces = [makeWorkspace({ id: 'w1', status, notificationPrefs: prefs(false) })]
            store.prSnapshots = snapshot ? { w1: snapshot } : {}
            const attention =
              ['error', 'quota', 'awaiting-user'].includes(status) ||
              prName === 'ci-failed' ||
              prName === 'changes-requested' ||
              (!BUSY.includes(status) && (prName === 'ready-to-merge' || prName === 'mergeability-pending'))
            const expected = attention ? 'needsAttention' : BUSY.includes(status) ? 'running' : 'idle'
            expect(groupsOf(store)).toEqual([expected])
          })
        }
      }

      it('treats a workspace without notificationPrefs as unmuted', () => {
        const store = useWorkspaceStore()
        store.workspaces = [makeWorkspace({ id: 'w1', status: 'error' })]
        expect(groupsOf(store)).toEqual(['needsAttention'])
      })
    })
  })

  describe('createCron / scheduleManualWakeup', () => {
    beforeEach(() => {
      vi.restoreAllMocks()
    })

    it('createCron POSTs the cron then refreshes the list', async () => {
      const ws = useWorkspaceStore()
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ cron: { id: 'c1' } }), { status: 201 }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ crons: [{ id: 'c1' }] }), { status: 200 }))
      await ws.createCron('w1', { expression: '*/15 * * * *', prompt: 'do x', mode: 'fresh', oneShot: false })
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        '/api/workspaces/w1/crons',
        expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }),
      )
      expect(ws.crons.w1).toEqual([{ id: 'c1' }])
      fetchMock.mockRestore()
    })

    it('scheduleManualWakeup POSTs and stores the returned pending wakeup', async () => {
      const ws = useWorkspaceStore()
      const pending = { targetAt: '2026-04-22T10:05:00Z', reason: 'manual' }
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, pending }), { status: 200 }))
      await ws.scheduleManualWakeup('w1', { delaySeconds: 900, prompt: 'check', mode: 'fresh' })
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/workspaces/w1/pending-wakeup',
        expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }),
      )
      expect(ws.pendingWakeups.w1).toEqual(pending)
      fetchMock.mockRestore()
    })

    it('createCron throws on a non-OK response', async () => {
      const ws = useWorkspaceStore()
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'expression and prompt are required' }), { status: 400 }),
        )
      await expect(ws.createCron('w1', { expression: '', prompt: '', mode: 'fresh', oneShot: false })).rejects.toThrow(
        'expression and prompt are required',
      )
      fetchMock.mockRestore()
    })
  })

  describe('prSnapshots', () => {
    beforeEach(() => {
      setActivePinia(createPinia())
      vi.restoreAllMocks()
    })

    it('fetchPrSnapshots populates the store with the rich payload', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            'ws-1': {
              number: 42,
              state: 'OPEN',
              reviewDecision: 'CHANGES_REQUESTED',
              title: 't',
              url: 'u',
              base: 'main',
              author: { login: 'a' },
              assignees: [],
              reviewers: [],
              labels: [],
              ci: { rollup: null, checks: [] },
              updatedAt: 'now',
            },
          }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const store = useWorkspaceStore()
      await store.fetchPrSnapshots()

      expect(store.prSnapshots['ws-1']).toMatchObject({ number: 42, reviewDecision: 'CHANGES_REQUESTED' })
      expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/pr-states', expect.anything())
    })

    it('refreshPrSnapshot updates a single workspace entry', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            snapshot: {
              number: 99,
              state: 'OPEN',
              reviewDecision: 'APPROVED',
              title: 't',
              url: 'u',
              base: 'main',
              author: { login: 'a' },
              assignees: [],
              reviewers: [],
              labels: [],
              ci: { rollup: null, checks: [] },
              updatedAt: 'now',
            },
          }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const store = useWorkspaceStore()
      store.prSnapshots = { 'ws-1': { number: 1, state: 'OPEN', reviewDecision: null } as never }
      await store.refreshPrSnapshot('ws-1')

      expect(store.prSnapshots['ws-1']).toMatchObject({ number: 99, reviewDecision: 'APPROVED' })
      expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/pr-snapshot/refresh/ws-1', {
        method: 'POST',
        signal: expect.any(AbortSignal),
      })
    })

    it('fetchWorkspacesInfo populates workspaces, prSnapshots and gitStatsCache', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [makeWorkspace({ id: 'ws-1', status: 'idle' })],
            prSnapshots: { 'ws-1': { number: 7, state: 'OPEN' } },
            gitStats: { 'ws-1': { commitCount: 9 } },
          }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const store = useWorkspaceStore()
      await store.fetchWorkspacesInfo()

      expect(store.workspaces.map((w) => w.id)).toEqual(['ws-1'])
      expect(store.prSnapshots['ws-1']).toMatchObject({ number: 7 })
      expect(store.gitStatsCache['ws-1']).toEqual({ commitCount: 9 })
      expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/info', expect.anything())
    })

    it('fetchWorkspacesInfo never replaces fresher local git-stats with an older poll snapshot', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [makeWorkspace({ id: 'ws-1', status: 'idle' })],
            prSnapshots: {},
            // Stale server snapshot (older computedAt) — e.g. pre-rebase.
            gitStats: { 'ws-1': { commitCount: 1, computedAt: 100 } },
          }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const store = useWorkspaceStore()
      // Simulate a fresh on-demand fetch that just landed after a git op.
      store.gitStatsCache = { 'ws-1': { commitCount: 5, computedAt: 200 } as never }

      await store.fetchWorkspacesInfo()

      // The newer local snapshot must survive — no revert to the stale poll data.
      expect(store.gitStatsCache['ws-1']).toMatchObject({ commitCount: 5, computedAt: 200 })
    })

    it('fetchWorkspacesInfo applies a newer poll snapshot over older local git-stats', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [makeWorkspace({ id: 'ws-1', status: 'idle' })],
            prSnapshots: {},
            gitStats: { 'ws-1': { commitCount: 8, computedAt: 300 } },
          }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const store = useWorkspaceStore()
      store.gitStatsCache = { 'ws-1': { commitCount: 5, computedAt: 200 } as never }

      await store.fetchWorkspacesInfo()

      expect(store.gitStatsCache['ws-1']).toMatchObject({ commitCount: 8, computedAt: 300 })
    })

    it('does not let a stale fetchWorkspacesInfo response overwrite a fresher prSnapshot', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [{ id: 'ws_1', name: 'Test' } as Workspace]

      // Two overlapping polls: the first (older) resolves AFTER the second
      // (newer) — simulate with two manually-controlled promises.
      let resolveFirst!: (v: unknown) => void
      let resolveSecond!: (v: unknown) => void
      const firstResponse = new Promise((r) => {
        resolveFirst = r
      })
      const secondResponse = new Promise((r) => {
        resolveSecond = r
      })
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(() => firstResponse)
        .mockImplementationOnce(() => secondResponse)
      vi.stubGlobal('fetch', fetchMock)

      const firstCall = store.fetchWorkspacesInfo()
      const secondCall = store.fetchWorkspacesInfo()

      // Second (newer) call's network response lands first.
      resolveSecond({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [{ id: 'ws_1', name: 'Test', status: 'executing' }],
            prSnapshots: { ws_1: { number: 2, updatedAt: '2026-08-07T00:01:00.000Z' } },
            gitStats: {},
          }),
      })
      await secondCall

      // First (older, now-stale) call's response lands after.
      resolveFirst({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [{ id: 'ws_1', name: 'Test', status: 'idle' }],
            prSnapshots: { ws_1: { number: 1, updatedAt: '2026-08-07T00:00:00.000Z' } },
            gitStats: {},
          }),
      })
      await firstCall

      // The fresher (second) response must win, not the last-to-resolve
      // (first) one.
      expect(store.workspaces[0]?.status).toBe('executing')
      expect(store.prSnapshots.ws_1?.number).toBe(2)
    })

    it('does not overwrite a WebSocket workspace update received while the poll is in flight', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'ws-live', status: 'idle' })]
      let resolve!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>((r) => (resolve = r))),
      )

      const poll = store.fetchWorkspacesInfo()
      store.updateWorkspaceFromEvent('ws-live', { status: 'executing' })
      const live = { status: 'running' as const, agentSessionId: 's1', startedAt: 't0', lastEventAt: 't1' }
      store.applyAgentLiveness('ws-live', live)
      resolve({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [makeWorkspace({ id: 'ws-live', status: 'idle' })],
            prSnapshots: {},
            gitStats: {},
          }),
      } as Response)
      await poll

      expect(store.workspaces[0]?.status).toBe('executing')
      expect(store.agentLiveness['ws-live']).toEqual(live)
    })

    it('does not overwrite a refreshed PR snapshot received while the bulk poll is in flight', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'ws-live', status: 'idle' })]
      let resolvePoll!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request) => {
          const url = String(input)
          if (url === '/api/workspaces/info') return new Promise<Response>((resolve) => (resolvePoll = resolve))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              snapshot: { number: 2, state: 'OPEN', updatedAt: '2026-08-07T00:01:00.000Z' },
            }),
          } as Response)
        }),
      )

      const poll = store.fetchWorkspacesInfo()
      await store.refreshPrSnapshot('ws-live')
      resolvePoll({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workspaces: [makeWorkspace({ id: 'ws-live', status: 'idle' })],
            prSnapshots: { 'ws-live': { number: 1, state: 'OPEN', updatedAt: '2026-08-07T00:00:00.000Z' } },
            gitStats: {},
          }),
      } as Response)
      await poll

      expect(store.prSnapshots['ws-live']?.number).toBe(2)
    })

    it('refreshPrSnapshot clears the entry when the server returns 404', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: 'No PR for this workspace' }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const store = useWorkspaceStore()
      store.prSnapshots = { 'ws-1': { number: 1, state: 'OPEN' } as never }
      await store.refreshPrSnapshot('ws-1')

      expect(store.prSnapshots['ws-1']).toBeUndefined()
    })
  })

  describe('list load failure', () => {
    it('records the server message instead of showing an empty account', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ error: 'database is locked' }),
        } as unknown as Response),
      )
      const store = useWorkspaceStore()

      await store.fetchWorkspaces()

      expect(store.listLoadError).toBe('database is locked')
      expect(store.workspaces).toEqual([])
      expect(store.loading).toBe(false)
    })

    it('reports a transport failure with something other than an HTTP code', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
      const store = useWorkspaceStore()

      await store.fetchWorkspaces()

      expect(store.listLoadError).toBe('Failed to fetch')
    })

    it('clears the failure once a load succeeds', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ workspaces: [makeWorkspace({ id: 'w1' })] }),
        } as unknown as Response),
      )
      const store = useWorkspaceStore()
      store.listLoadError = 'previous failure'

      await store.fetchWorkspaces()

      expect(store.listLoadError).toBeNull()
      expect(store.workspaces).toHaveLength(1)
    })

    it('retryLoadWorkspaces reloads both the active and archived lists', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ workspaces: [] }),
      } as unknown as Response)
      vi.stubGlobal('fetch', fetchMock)
      const store = useWorkspaceStore()
      store.archivedLoaded = true

      await store.retryLoadWorkspaces()

      const urls = fetchMock.mock.calls.map(([url]) => url as string)
      expect(urls).toContain('/api/workspaces')
      expect(urls).toContain('/api/workspaces/archived')
    })

    it('keeps the server message when starting a workspace fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ error: 'An agent is already running for this workspace' }),
        } as unknown as Response),
      )
      const store = useWorkspaceStore()

      await expect(store.startWorkspace('w1')).rejects.toThrow('An agent is already running for this workspace')
    })
  })

  describe('poll load failure', () => {
    /** `/api/workspaces/info` mock: `null` fails the request, an object answers it. */
    function stubInfoFetch(responses: Array<null | Record<string, unknown>>) {
      let call = 0
      const fetchMock = vi.fn(() => {
        const body = responses[Math.min(call++, responses.length - 1)]
        if (body === null || body === undefined) {
          return Promise.resolve({
            ok: false,
            status: 502,
            text: async () => JSON.stringify({ error: 'backend is gone' }),
          } as unknown as Response)
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => JSON.stringify(body),
        } as unknown as Response)
      })
      vi.stubGlobal('fetch', fetchMock)
      return fetchMock
    }

    const emptyInfo = { workspaces: [], prSnapshots: {}, gitStats: {} }

    it('stays quiet on a single dropped poll', async () => {
      stubInfoFetch([null])
      const store = useWorkspaceStore()

      await store.fetchWorkspacesInfo()

      // One missed poll (a laptop waking up, a proxy blip) must not flash a
      // "backend is down" banner at a user whose backend is fine.
      expect(store.listLoadError).toBeNull()
    })

    it('raises the banner after two consecutive failed polls', async () => {
      stubInfoFetch([null, null])
      const store = useWorkspaceStore()

      await store.fetchWorkspacesInfo()
      await store.fetchWorkspacesInfo()

      expect(store.listLoadError).toBe('backend is gone')
    })

    it('never empties the workspace list when a poll fails', async () => {
      stubInfoFetch([null, null])
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'ws-1' })]

      await store.fetchWorkspacesInfo()
      await store.fetchWorkspacesInfo()

      // A failure records the failure. It never wipes data that is valid on
      // screen — the user keeps their list, plus an honest banner.
      expect(store.workspaces.map((w) => w.id)).toEqual(['ws-1'])
    })

    it('clears the banner as soon as a poll succeeds again', async () => {
      stubInfoFetch([null, null, emptyInfo])
      const store = useWorkspaceStore()

      await store.fetchWorkspacesInfo()
      await store.fetchWorkspacesInfo()
      expect(store.listLoadError).toBe('backend is gone')

      await store.fetchWorkspacesInfo()

      // A banner posted at load time used to survive the backend coming back.
      expect(store.listLoadError).toBeNull()
    })

    it('resets the failure streak on success, so one later failure stays quiet', async () => {
      stubInfoFetch([null, emptyInfo, null])
      const store = useWorkspaceStore()

      await store.fetchWorkspacesInfo()
      await store.fetchWorkspacesInfo()
      await store.fetchWorkspacesInfo()

      expect(store.listLoadError).toBeNull()
    })

    it('lets a successful archived load clear the banner', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          text: async () => JSON.stringify([]),
        } as unknown as Response),
      )
      const store = useWorkspaceStore()
      store.listLoadError = 'previous failure'

      await store.fetchArchivedWorkspaces()

      expect(store.listLoadError).toBeNull()
    })

    it('does not let a successful archived load clear a banner raised by the active list', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request) => {
          const url = String(input)
          if (url === '/api/workspaces/archived') {
            return Promise.resolve({ ok: true, status: 200, text: async () => '[]' } as unknown as Response)
          }
          return Promise.resolve({
            ok: false,
            status: 500,
            text: async () => JSON.stringify({ error: 'database is locked' }),
          } as unknown as Response)
        }),
      )
      const store = useWorkspaceStore()
      store.archivedLoaded = true

      await store.retryLoadWorkspaces()

      // The archived list has no authority over a failure of the main list.
      expect(store.listLoadError).toBe('database is locked')
    })
  })
})

describe('workspace list request races', () => {
  beforeEach(() => setActivePinia(createPinia()))
  it('preserves a WebSocket update received during a list request', async () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace()]
    let finish!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve
          }),
      ),
    )
    const pending = store.fetchWorkspaces()
    store.updateWorkspaceFromEvent('w1', { status: 'executing', name: 'new name' })
    finish(Response.json([makeWorkspace()]))
    await pending
    expect(store.workspaces[0]?.status).toBe('executing')
    expect(store.workspaces[0]?.name).toBe('new name')
  })
  it('ignores an older request and its error after a newer request succeeds', async () => {
    const store = useWorkspaceStore()
    let rejectOld!: (error: Error) => void
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((_resolve, reject) => {
              rejectOld = reject
            }),
        )
        .mockResolvedValue(Response.json([makeWorkspace({ name: 'latest' })])),
    )
    const old = store.fetchWorkspaces()
    await store.fetchWorkspaces()
    rejectOld(new Error('old failure'))
    await old
    expect(store.workspaces[0]?.name).toBe('latest')
    expect(store.listLoadError).toBeNull()
    expect(store.loading).toBe(false)
  })
})

it('retains a workspace created while an older list was loading', async () => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  let finish!: (response: Response) => void
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve
          }),
      )
      .mockResolvedValue(Response.json(makeWorkspace({ id: 'new' }))),
  )
  const pending = store.fetchWorkspaces()
  await store.createWorkspace({ name: 'new', projectPath: '/', sourceBranch: 'main', workingBranch: 'b' })
  finish(Response.json([]))
  await pending
  expect(store.workspaces.map((workspace) => workspace.id)).toEqual(['new'])
})

it('does not select a created session after navigating to another workspace', async () => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  store.selectedWorkspaceId = 'a'
  let respond!: (response: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve
        }),
    ),
  )
  try {
    const request = store.createSession('a')
    store.selectedWorkspaceId = 'b'
    store.selectedSessionId = 'session-b'
    const sessionB = {
      id: 'session-b',
      workspaceId: 'b',
      status: 'idle',
      pid: null,
      engineSessionId: null,
      startedAt: '',
      endedAt: null,
      name: null,
    }
    store.sessions = [sessionB]
    respond(new Response(JSON.stringify({ ...sessionB, id: 'session-a', workspaceId: 'a' })))
    expect((await request).id).toBe('session-a')
    expect(store.selectedSessionId).toBe('session-b')
    expect(store.sessions).toEqual([sessionB])
    expect(localStorage.getItem('kobo:session:b')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('reconciles pending input snapshots without overwriting a newer live question', async () => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  const question = (id: string) => ({
    kind: 'question' as const,
    agentSessionId: 's',
    toolCallId: id,
    toolName: 'Ask',
    input: {},
  })
  const response = () =>
    new Response(
      JSON.stringify({
        workspaces: [makeWorkspace()],
        agentLiveness: {},
        prSnapshots: {},
        gitStats: {},
        pendingInputs: { w1: [] },
      }),
    )
  store.enqueuePending('w1', question('answered-elsewhere'))
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()))
  try {
    await store.fetchWorkspacesInfo()
    expect(store.peekPending('w1')).toBeUndefined()
    let respond!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve
          }),
      ),
    )
    const pending = store.fetchWorkspacesInfo()
    store.enqueuePending('w1', question('new-live'))
    respond(response())
    await pending
    expect(store.peekPending('w1')?.toolCallId).toBe('new-live')
  } finally {
    vi.unstubAllGlobals()
  }
})

describe('pending input snapshot identity', () => {
  const question = (id: string, text = 'Choose an option'): PendingItem => ({
    kind: 'question',
    agentSessionId: 's',
    toolCallId: id,
    toolName: 'Ask',
    input: { questions: [{ question: text, options: [{ label: 'A' }] }] },
  })
  const response = (items: PendingItem[]) =>
    Response.json({
      workspaces: [makeWorkspace()],
      pendingInputs: { w1: items },
      agentLiveness: {},
      prSnapshots: {},
      gitStats: {},
    })

  it('keeps an answer draft when an identical question arrives in a periodic snapshot', async () => {
    setActivePinia(createPinia())
    const store = useWorkspaceStore()
    store.enqueuePending('w1', question('same'))
    const original = store.peekPending('w1')
    // Mirror the panel's computed dependency and reset-on-question-change behavior.
    const pending = computed(() => store.peekPending('w1'))
    const questions = computed(() =>
      pending.value?.kind === 'question'
        ? (pending.value.input as { questions: unknown[] }).questions.map((q) => ({ ...(q as object) }))
        : [],
    )
    const draft = ref('')
    const reset = vi.fn(() => {
      draft.value = ''
    })
    const stop = watch(questions, reset, { immediate: true })
    draft.value = 'My answer is still being written'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => response([question('same')])),
    )
    try {
      await store.fetchWorkspacesInfo()
      await nextTick()
      expect(draft.value).toBe('My answer is still being written')
      expect(reset).toHaveBeenCalledTimes(1)
      expect(store.peekPending('w1')).toBe(original)
    } finally {
      stop()
      vi.unstubAllGlobals()
    }
  })

  it('reconciles order, removals and changed payloads while retaining unchanged pending items', async () => {
    setActivePinia(createPinia())
    const store = useWorkspaceStore()
    const permission: PendingItem = {
      kind: 'permission',
      agentSessionId: 's',
      toolCallId: 'permission',
      toolName: 'Bash',
      toolInput: { command: 'pwd' },
    }
    for (const item of [question('gone'), question('kept'), permission, question('changed')])
      store.enqueuePending('w1', item)
    const kept = store.pendingQueue.w1![1]
    const keptPermission = store.pendingQueue.w1![2]
    const changed = store.pendingQueue.w1![3]
    const incoming = [permission, question('changed', 'A different question'), question('kept')]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(incoming)))
    try {
      await store.fetchWorkspacesInfo()
      expect(store.pendingQueue.w1).toEqual(incoming)
      expect(store.pendingQueue.w1![0]).toBe(keptPermission)
      expect(store.pendingQueue.w1![1]).not.toBe(changed)
      expect(store.pendingQueue.w1![2]).toBe(kept)
      expect(store.pendingDeferred.w1?.toolCallId).toBe('kept')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('updateWorkflowPolicy()', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('merges the change into the stored workspace', async () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ workflowPolicy: { commit: 'manual', push: 'manual', publish: 'manual' } })]
    const updated = makeWorkspace({ workflowPolicy: { commit: 'automatic', push: 'manual', publish: 'manual' } })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => updated })
    vi.stubGlobal('fetch', fetchMock)

    await store.updateWorkflowPolicy('w1', { commit: 'automatic' })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/workspaces/w1')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ workflowPolicy: { commit: 'automatic' } })
    expect(store.workspaces[0]!.workflowPolicy).toEqual({ commit: 'automatic', push: 'manual', publish: 'manual' })
    vi.unstubAllGlobals()
  })

  // The backend refuses while a controller is still around: the running agent
  // already received its policy in a prompt that cannot be revoked.
  it('surfaces the busy refusal with its code and leaves the workspace untouched', async () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ workflowPolicy: { commit: 'manual', push: 'manual', publish: 'manual' } })]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ error: 'Stop the agent first', code: 'workspace-busy' }),
      }),
    )

    await expect(store.updateWorkflowPolicy('w1', { commit: 'automatic' })).rejects.toMatchObject({
      code: 'workspace-busy',
    })
    expect(store.workspaces[0]!.workflowPolicy).toEqual({ commit: 'manual', push: 'manual', publish: 'manual' })
    vi.unstubAllGlobals()
  })
})

describe('push responses', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['pushBranch', '/api/workspaces/w1/push'],
    ['forcePushBranch', '/api/workspaces/w1/force-push'],
  ] as const)('%s reads the successful response body', async (method, url) => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ branch: 'feature', upToDate: true }))
    vi.stubGlobal('fetch', fetchMock)
    const store = useWorkspaceStore()
    expect(await store[method]('w1')).toEqual({ ok: true, branch: 'feature', upToDate: true })
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }))
  })
})

describe('bounded session reads', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('releases the spinner and exposes a stalled session read without replaying it', async () => {
    const store = useWorkspaceStore()
    store.selectedWorkspaceId = 'w1'
    const fetchMock = vi.fn(() => new Promise(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    const request = store.fetchSessions('w1')
    expect(store.loadingSessions.w1).toBe(true)
    await vi.advanceTimersByTimeAsync(30_001)
    await request
    expect(store.loadingSessions.w1).toBeUndefined()
    expect(store.sessionsErrors.w1).toContain('timed out')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('aborts the previous workspace read when selecting another workspace', async () => {
    const store = useWorkspaceStore()
    store.selectedWorkspaceId = 'w1'
    const fetchMock = vi.fn((_path: string, _options?: RequestInit) => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(store, 'markRead').mockResolvedValue(undefined)
    vi.spyOn(store, 'fetchWorkspaceDetails').mockResolvedValue(undefined)
    vi.spyOn(store, 'fetchGitStats').mockResolvedValue({} as never)
    vi.spyOn(store, 'fetchPendingQuotaBackoff').mockResolvedValue(undefined)
    vi.spyOn(useWebSocketStore(), 'subscribe').mockImplementation(() => {})
    const first = store.fetchSessions('w1')
    const firstSignal = fetchMock.mock.calls[0]?.[1]?.signal
    store.selectWorkspace('w2')
    await first
    expect(firstSignal?.aborted).toBe(true)
    expect(store.loadingSessions.w1).toBeUndefined()
    expect(store.sessionsErrors.w1).toBeUndefined()
    expect(store.loadingSessions.w2).toBe(true)
    await vi.advanceTimersByTimeAsync(30_001)
  })
})

it('keeps a new user message pending when an older agent reply is replayed', () => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  const reply = {
    id: 'old-agent',
    type: 'text' as const,
    content: 'Previous answer',
    sessionId: 's',
    timestamp: '2026-01-01T00:00:00Z',
  }
  store.addActivityItem('ws-1', reply)
  store.addActivityItem('ws-1', {
    id: 'new-user',
    type: 'text',
    content: 'Next question',
    sessionId: 's',
    timestamp: '2026-01-01T00:01:00Z',
    meta: { sender: 'user', pending: true },
  })
  store.addActivityItem('ws-1', reply)
  expect(store.activityFeeds['ws-1']).toHaveLength(2)
  expect(store.activityFeeds['ws-1']![1]!.meta?.pending).toBe(true)
  store.addActivityItem('ws-1', { ...reply, id: 'new-agent', timestamp: '2026-01-01T00:02:00Z' })
  expect(store.activityFeeds['ws-1']![1]!.meta?.pending).toBe(false)
})

it.each(['setup', 'cleanup', 'archive', 'user', 'system-prompt'])(
  'does not treat %s output as an agent reply',
  (sender) => {
    setActivePinia(createPinia())
    const store = useWorkspaceStore()
    store.addActivityItem('ws-1', {
      id: 'user-pending',
      type: 'text',
      content: 'Question',
      sessionId: 's',
      timestamp: '2026-01-01T00:01:00Z',
      meta: { sender: 'user', pending: true },
    })
    store.addActivityItem('ws-1', {
      id: 'script-output',
      type: 'text',
      content: 'Output',
      timestamp: '2026-01-01T00:02:00Z',
      meta: { sender },
    })
    expect(store.activityFeeds['ws-1']![0]!.meta?.pending).toBe(true)
  },
)

describe('read acknowledgement races', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => vi.unstubAllGlobals())

  it.each(['details', 'list', 'info'])(
    'keeps new unread events without discarding a cleared prompt from %s',
    async (kind) => {
      const store = useWorkspaceStore()
      const saved = makeWorkspace({ status: 'completed', initialPrompt: null })
      store.workspaces = [{ ...saved, initialPrompt: 'Run the mission' }]
      store.selectedWorkspaceId = saved.id
      const body =
        kind === 'details'
          ? { workspace: saved, agentLiveness: null }
          : { workspaces: [saved], prSnapshots: {}, gitStats: {} }
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)))
      const read =
        kind === 'details'
          ? store.fetchWorkspaceDetails(saved.id)
          : kind === 'list'
            ? store.fetchWorkspaces()
            : store.fetchWorkspacesInfo()
      store.updateWorkspaceFromEvent(saved.id, { hasUnread: true })
      await read
      expect(store.selectedWorkspace).toMatchObject({ hasUnread: true, initialPrompt: null })
      if (kind !== 'list') expect(store.agentLivenessLoaded[saved.id]).toBe(true)
    },
  )

  it('does not let an older details response restore the unread indicator', async () => {
    const store = useWorkspaceStore()
    const unread = makeWorkspace({ id: 'read-race', hasUnread: true })
    store.workspaces = [unread]
    store.selectedWorkspaceId = unread.id
    let reply!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.endsWith('/mark-read')
          ? Promise.resolve(Response.json({ success: true }))
          : new Promise<Response>((resolve) => {
              reply = resolve
            }),
      ),
    )
    const details = store.fetchWorkspaceDetails(unread.id)
    await store.markRead(unread.id)
    expect(store.workspaces[0]?.hasUnread).toBe(false)
    reply(Response.json({ workspace: unread, tasks: [] }))
    await details
    expect(store.workspaces[0]?.hasUnread).toBe(false)
  })

  it('preserves a newer unread event arriving before the acknowledgement response', async () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ id: 'read-event-race', hasUnread: true })]
    let reply!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            reply = resolve
          }),
      ),
    )
    const read = store.markRead('read-event-race')
    store.updateWorkspaceFromEvent('read-event-race', { hasUnread: false })
    store.updateWorkspaceFromEvent('read-event-race', { hasUnread: true })
    reply(Response.json({ success: true }))
    await read
    expect(store.workspaces[0]?.hasUnread).toBe(true)
  })
})

describe('workspace notification prefs', () => {
  const MUTED = { muteBrowser: true, muteSound: true, muteToast: true, muteDrawer: true, keepQuestions: false }
  const OFF = { muteBrowser: false, muteSound: false, muteToast: false, muteDrawer: false, keepQuestions: false }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('notificationPrefsOf looks in the active then the archived list', () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ id: 'a', notificationPrefs: MUTED })]
    store.archivedWorkspaces = [makeWorkspace({ id: 'b', notificationPrefs: OFF })]
    expect(store.notificationPrefsOf('a')).toEqual(MUTED)
    expect(store.notificationPrefsOf('b')).toEqual(OFF)
    expect(store.notificationPrefsOf('missing')).toBeUndefined()
  })

  it('keeps the optimistic value when a /info response resolves afterwards', async () => {
    const store = useWorkspaceStore()
    const old = makeWorkspace({ id: 'w1', notificationPrefs: OFF })
    store.workspaces = [old]
    let finishInfo!: (response: Response) => void
    let finishPut!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/workspaces/info')
          return new Promise<Response>((resolve) => {
            finishInfo = resolve
          })
        if (url === '/api/workspaces/w1/notification-prefs' && init?.method === 'PUT')
          return new Promise<Response>((resolve) => {
            finishPut = resolve
          })
        return Promise.resolve(Response.json([]))
      }),
    )
    const refresh = store.fetchWorkspacesInfo()
    const save = store.setNotificationPrefs('w1', MUTED)
    expect(store.workspaces[0]?.notificationPrefs).toEqual(MUTED)
    finishInfo(Response.json({ workspaces: [old], prSnapshots: {}, gitStats: {} }))
    await refresh
    expect(store.workspaces[0]?.notificationPrefs).toEqual(MUTED)
    finishPut(Response.json({ notificationPrefs: MUTED }))
    await save
    expect(store.workspaces[0]?.notificationPrefs).toEqual(MUTED)
  })

  it('also updates an archived workspace', async () => {
    const store = useWorkspaceStore()
    store.archivedWorkspaces = [makeWorkspace({ id: 'w1', notificationPrefs: OFF })]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ notificationPrefs: MUTED })))
    await store.setNotificationPrefs('w1', MUTED)
    expect(store.archivedWorkspaces[0]?.notificationPrefs).toEqual(MUTED)
  })

  it('rolls back and rethrows when the request fails', async () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: OFF })]
    store.archivedWorkspaces = [makeWorkspace({ id: 'w2', notificationPrefs: OFF })]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'boom' }, { status: 500 })))
    await expect(store.setNotificationPrefs('w1', MUTED)).rejects.toBeTruthy()
    await expect(store.setNotificationPrefs('w2', MUTED)).rejects.toBeTruthy()
    expect(store.workspaces[0]?.notificationPrefs).toEqual(OFF)
    expect(store.archivedWorkspaces[0]?.notificationPrefs).toEqual(OFF)
  })

  it('workspace:notification-prefs updates active and archived lists without an envelope id', () => {
    const store = useWorkspaceStore()
    store.workspaces = [makeWorkspace({ id: 'a', notificationPrefs: OFF })]
    store.archivedWorkspaces = [makeWorkspace({ id: 'b', notificationPrefs: OFF })]
    const ws = useWebSocketStore()
    ws._routeMessage({ type: 'workspace:notification-prefs', payload: { workspaceId: 'a', prefs: MUTED } })
    ws._routeMessage({ type: 'workspace:notification-prefs', payload: { workspaceId: 'b', prefs: MUTED } })
    expect(store.workspaces[0]?.notificationPrefs).toEqual(MUTED)
    expect(store.archivedWorkspaces[0]?.notificationPrefs).toEqual(MUTED)
  })

  describe('serialised saves', () => {
    const P0 = OFF
    const A = { ...OFF, muteSound: true }
    const B = { ...OFF, muteSound: true, muteToast: true }
    const C = MUTED

    type Held = { body: WorkspaceNotificationPrefs; resolve: (r: Response) => void }
    let puts: Held[] = []
    let infoRows: () => Workspace[] = () => []
    function stubPuts() {
      puts = []
      infoRows = () => []
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string, init?: RequestInit) => {
          if (init?.method === 'PUT')
            return new Promise<Response>((resolve) =>
              puts.push({ body: JSON.parse(String(init.body)) as WorkspaceNotificationPrefs, resolve }),
            )
          if (url === '/api/workspaces/info')
            return Promise.resolve(Response.json({ workspaces: infoRows(), prSnapshots: {}, gitStats: {} }))
          return Promise.resolve(Response.json([]))
        }),
      )
    }
    const ok = (v: unknown) => Response.json({ notificationPrefs: v })
    const fail = () => Response.json({ error: 'boom' }, { status: 500 })
    const tick = () => new Promise((r) => setTimeout(r, 0))
    const display = (store: ReturnType<typeof useWorkspaceStore>, id = 'w1') => store.notificationPrefsOf(id)

    beforeEach(() => stubPuts())

    it('1: two calls while A is held send one request at a time, then B', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      const b = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      await tick()
      expect(puts).toHaveLength(1)
      expect(display(store)).toEqual(B)
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      expect(puts[1]?.body).toEqual(B)
      puts[1]?.resolve(ok(B))
      await Promise.all([a, b])
      expect(puts).toHaveLength(2)
      expect(display(store)).toEqual(B)
    })

    it('2: three quick calls coalesce to A then C', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const calls = [A, B, C].map((v) => store.setNotificationPrefs('w1', v))
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      expect(puts[1]?.body).toEqual(C)
      puts[1]?.resolve(ok(C))
      await Promise.all(calls)
      expect(puts).toHaveLength(2)
      expect(display(store)).toEqual(C)
    })

    it('3: A fails while B is wanted: B is still sent and every caller resolves', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      const b = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      puts[0]?.resolve(fail())
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      expect(puts[1]?.body).toEqual(B)
      puts[1]?.resolve(ok(B))
      await expect(Promise.all([a, b])).resolves.toBeDefined()
      expect(display(store)).toEqual(B)
    })

    it('4: A succeeds then the final B fails: rolls back to A and every caller rejects', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      const b = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      puts[1]?.resolve(fail())
      const results = await Promise.allSettled([a, b])
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
      expect(display(store)).toEqual(A)
    })

    it('5: a single failing call rolls back to the original and rejects', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      expect(display(store)).toEqual(A)
      puts[0]?.resolve(fail())
      await expect(a).rejects.toBeTruthy()
      expect(display(store)).toEqual(P0)
    })

    it('6: an event from another tab during a pending save becomes the rollback value', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      useWebSocketStore()._routeMessage({
        type: 'workspace:notification-prefs',
        payload: { workspaceId: 'w1', prefs: C },
      })
      expect(display(store)).toEqual(A)
      puts[0]?.resolve(fail())
      await expect(a).rejects.toBeTruthy()
      expect(display(store)).toEqual(C)
    })

    it('7: a refetch at every point of test 1 never moves the display off the wanted value', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      infoRows = () => [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      await store.fetchWorkspacesInfo()
      expect(display(store)).toEqual(A)
      const b = store.setNotificationPrefs('w1', B)
      await store.fetchWorkspacesInfo()
      expect(display(store)).toEqual(B)
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      await store.fetchWorkspacesInfo()
      expect(display(store)).toEqual(B)
      puts[1]?.resolve(ok(B))
      await Promise.all([a, b])
      infoRows = () => [makeWorkspace({ id: 'w1', notificationPrefs: B })]
      await store.fetchWorkspacesInfo()
      expect(display(store)).toEqual(B)
    })

    it('8: the record is gone after a run, also after a failure', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      puts[0]?.resolve(fail())
      await expect(a).rejects.toBeTruthy()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: C })]
      const c = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      expect(puts[1]?.body).toEqual(B)
      puts[1]?.resolve(fail())
      await expect(c).rejects.toBeTruthy()
      expect(display(store)).toEqual(C)
      infoRows = () => [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      await store.fetchWorkspacesInfo()
      expect(display(store)).toEqual(P0)
    })

    it('9: an archived workspace follows the same rules (tests 1 and 4)', async () => {
      const store = useWorkspaceStore()
      store.archivedWorkspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      const b = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      await tick()
      expect(puts).toHaveLength(1)
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      puts[1]?.resolve(fail())
      const results = await Promise.allSettled([a, b])
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
      expect(store.archivedWorkspaces[0]?.notificationPrefs).toEqual(A)
    })

    it('R3-1: mutating the object after the call changes neither what is sent nor what is displayed', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const mine = { ...A }
      const save = store.setNotificationPrefs('w1', mine)
      mine.muteBrowser = true
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      expect(puts[0]?.body).toEqual(A)
      expect(display(store)).toEqual(A)
      puts[0]?.resolve(ok(A))
      await save
      expect(puts).toHaveLength(1)
      expect(display(store)).toEqual(A)
    })

    it('R3-2a: a row that appears during the run and shows the refused value goes back to the defaults', async () => {
      const store = useWorkspaceStore()
      const save = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: A })]
      puts[0]?.resolve(fail())
      await expect(save).rejects.toBeTruthy()
      expect(display(store)).toEqual(OFF)
    })

    it('R3-2b: a value that reached the row through a fetch during the save is the one shown after it fails', async () => {
      const store = useWorkspaceStore()
      const save = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: C })]
      expect(display(store)).toEqual(A)
      puts[0]?.resolve(fail())
      await expect(save).rejects.toBeTruthy()
      expect(display(store)).toEqual(C)
    })

    it('R3-2c: an incoming row does not replace a confirmed value that is already known', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const save = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: C })]
      expect(display(store)).toEqual(A)
      puts[0]?.resolve(fail())
      await expect(save).rejects.toBeTruthy()
      expect(display(store)).toEqual(P0)
    })

    it('R3-3: a worktree-restored row replacing the active row keeps the pending value', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const save = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      store.applyRestoredWorkspace(makeWorkspace({ id: 'w1', notificationPrefs: P0 }))
      expect(display(store)).toEqual(A)
      puts[0]?.resolve(ok(A))
      await save
    })

    it('R3-4a: a call made from inside the catch of a previous call starts a fresh run', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const chained = store.setNotificationPrefs('w1', A).catch(() => store.setNotificationPrefs('w1', B))
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      puts[0]?.resolve(fail())
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      expect(puts[1]?.body).toEqual(B)
      puts[1]?.resolve(ok(B))
      await chained
      expect(display(store)).toEqual(B)
    })

    it('R3-4b: two workspaces save independently', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [
        makeWorkspace({ id: 'w1', notificationPrefs: P0 }),
        makeWorkspace({ id: 'w2', notificationPrefs: P0 }),
      ]
      const one = store.setNotificationPrefs('w1', A)
      const two = store.setNotificationPrefs('w2', B)
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      puts[0]?.resolve(fail())
      await expect(one).rejects.toBeTruthy()
      expect(display(store, 'w1')).toEqual(P0)
      expect(display(store, 'w2')).toEqual(B)
      puts[1]?.resolve(ok(B))
      await two
      expect(display(store, 'w2')).toEqual(B)
    })

    it('R3-4c: a timeout rolls back and frees the record', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      vi.mocked(fetch).mockImplementationOnce((() => Promise.reject(timeout)) as typeof fetch)
      await expect(store.setNotificationPrefs('w1', A)).rejects.toBeTruthy()
      expect(display(store)).toEqual(P0)
      const later = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      expect(puts[0]?.body).toEqual(B)
      puts[0]?.resolve(ok(B))
      await later
    })

    it('R3-4d: an event during the run, then a failing second value, rolls back to the first confirmed value', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      const b = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      useWebSocketStore()._routeMessage({
        type: 'workspace:notification-prefs',
        payload: { workspaceId: 'w1', prefs: C },
      })
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      puts[1]?.resolve(fail())
      await Promise.allSettled([a, b])
      expect(display(store)).toEqual(A)
    })

    it('M1: a /info started after the write cannot revert the pending value', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      infoRows = () => [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const save = store.setNotificationPrefs('w1', A)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      await store.fetchWorkspacesInfo()
      expect(store.workspaces[0]?.notificationPrefs).toEqual(A)
      puts[0]?.resolve(ok(A))
      await save
      await store.fetchWorkspacesInfo()
      expect(store.workspaces[0]?.notificationPrefs).toEqual(P0)
    })

    it('M2: a 2xx without a usable body keeps the value that was sent', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({})))
      await store.setNotificationPrefs('w1', A)
      expect(store.workspaces[0]?.notificationPrefs).toEqual(A)
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('not json', { status: 200 })))
      await store.setNotificationPrefs('w1', B)
      expect(store.workspaces[0]?.notificationPrefs).toEqual(B)
    })

    it('M2: a partial reply is normalised', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(ok({ muteToast: true })))
      await store.setNotificationPrefs('w1', A)
      expect(store.workspaces[0]?.notificationPrefs).toEqual({ ...OFF, muteToast: true })
    })

    it('M3: malformed events are ignored without throwing', () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: MUTED })]
      const ws = useWebSocketStore()
      for (const payload of [
        { workspaceId: 'w1' },
        { workspaceId: 'w1', prefs: 'x' },
        { workspaceId: 'w1', prefs: null },
        { workspaceId: 'w1', prefs: [] },
        { workspaceId: '', prefs: OFF },
        { prefs: OFF },
      ])
        expect(() => ws._routeMessage({ type: 'workspace:notification-prefs', payload })).not.toThrow()
      expect(store.workspaces[0]?.notificationPrefs).toEqual(MUTED)
    })

    it('M3: the echo of an older save does not overwrite a newer pending value', async () => {
      const store = useWorkspaceStore()
      store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
      const a = store.setNotificationPrefs('w1', A)
      const b = store.setNotificationPrefs('w1', B)
      await vi.waitFor(() => expect(puts).toHaveLength(1))
      useWebSocketStore()._routeMessage({
        type: 'workspace:notification-prefs',
        payload: { workspaceId: 'w1', prefs: A },
      })
      expect(store.workspaces[0]?.notificationPrefs).toEqual(B)
      puts[0]?.resolve(ok(A))
      await vi.waitFor(() => expect(puts).toHaveLength(2))
      puts[1]?.resolve(ok(B))
      await Promise.all([a, b])
      expect(store.workspaces[0]?.notificationPrefs).toEqual(B)
    })

    it('M4: an older /info response cannot overwrite a value set by the event', async () => {
      const store = useWorkspaceStore()
      const old = makeWorkspace({ id: 'w1', notificationPrefs: P0 })
      store.workspaces = [old]
      let finish!: (r: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
          url === '/api/workspaces/info'
            ? new Promise<Response>((resolve) => {
                finish = resolve
              })
            : Promise.resolve(Response.json([])),
        ),
      )
      const refresh = store.fetchWorkspacesInfo()
      useWebSocketStore()._routeMessage({
        type: 'workspace:notification-prefs',
        payload: { workspaceId: 'w1', prefs: MUTED },
      })
      finish(Response.json({ workspaces: [old], prSnapshots: {}, gitStats: {} }))
      await refresh
      expect(store.workspaces[0]?.notificationPrefs).toEqual(MUTED)
    })

    it('M4: a workspace in neither list still sends the request and does not throw', async () => {
      const store = useWorkspaceStore()
      const fetchMock = vi.fn().mockResolvedValue(ok(A))
      vi.stubGlobal('fetch', fetchMock)
      await expect(store.setNotificationPrefs('ghost', A)).resolves.toBeUndefined()
      expect(fetchMock).toHaveBeenCalledOnce()
    })

    describe('overlay on every row write while a save is pending', () => {
      type Store = ReturnType<typeof useWorkspaceStore>
      type ListName = 'workspaces' | 'archivedWorkspaces'
      const stale = (id = 'w1') => makeWorkspace({ id, notificationPrefs: P0, name: 'from server' })
      const mutations: Record<string, (store: Store, list: ListName, row: Workspace) => void> = {
        'direct assignment': (store, list, row) => {
          store[list] = [row]
        },
        'index assignment': (store, list, row) => {
          store[list][0] = row
        },
        push: (store, list, row) => {
          store[list] = []
          store[list].push(row)
        },
        splice: (store, list, row) => {
          store[list].splice(0, 1, row)
        },
        '$patch object': (store, list, row) => {
          store.$patch({ [list]: [row] })
        },
        '$patch function': (store, list, row) => {
          store.$patch((state) => {
            state[list] = [row]
          })
        },
      }
      for (const list of ['workspaces', 'archivedWorkspaces'] as const) {
        for (const [name, mutate] of Object.entries(mutations)) {
          it(`${list}: ${name} keeps the wanted value`, async () => {
            const store = useWorkspaceStore()
            store[list] = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
            const save = store.setNotificationPrefs('w1', A)
            expect(display(store)).toEqual(A)
            mutate(store, list, stale())
            expect(store[list][0]?.name).toBe('from server')
            expect(store[list][0]?.notificationPrefs).toEqual(A)
            await vi.waitFor(() => expect(puts).toHaveLength(1))
            puts[0].resolve(ok(A))
            await save
            expect(store[list][0]?.notificationPrefs).toEqual(A)
          })
        }
      }

      it('does not run for a mutation of an unrelated part of the state', async () => {
        const store = useWorkspaceStore()
        let reads = 0
        const decoy = makeWorkspace({ id: 'w2', notificationPrefs: P0 })
        Object.defineProperty(decoy, 'id', {
          configurable: true,
          enumerable: true,
          get: () => {
            reads++
            return 'w2'
          },
        })
        store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 }), decoy]
        const save = store.setNotificationPrefs('w1', A)
        await vi.waitFor(() => expect(puts).toHaveLength(1))
        const before = reads
        store.workspaces[0] = stale()
        expect(reads).toBeGreaterThan(before)
        const quiet = reads
        store.listLoadError = 'unrelated'
        store.prSnapshots.w1 = { number: 1 } as never
        store.pendingQueue.w1 = []
        expect(reads).toBe(quiet)
        puts[0].resolve(ok(A))
        await save
      })

      it('reacts to an in-place assignment of row.notificationPrefs', async () => {
        const store = useWorkspaceStore()
        store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
        const save = store.setNotificationPrefs('w1', A)
        await vi.waitFor(() => expect(puts).toHaveLength(1))
        store.workspaces[0].notificationPrefs = C
        expect(display(store)).toEqual(A)
        puts[0].resolve(ok(A))
        await save
      })

      it('does nothing when no save is pending (no subscription)', () => {
        const store = useWorkspaceStore()
        store.workspaces = [stale()]
        store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: C })]
        expect(display(store)).toEqual(C)
        store.workspaces[0] = makeWorkspace({ id: 'w1', notificationPrefs: B })
        expect(display(store)).toEqual(B)
      })

      for (const outcome of ['success', 'failure'] as const) {
        it(`is removed once the last save settles (${outcome})`, async () => {
          const store = useWorkspaceStore()
          store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
          const save = store.setNotificationPrefs('w1', A)
          await vi.waitFor(() => expect(puts).toHaveLength(1))
          puts[0].resolve(outcome === 'success' ? ok(A) : fail())
          if (outcome === 'failure') await expect(save).rejects.toBeTruthy()
          else await save
          store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: C })]
          expect(display(store)).toEqual(C)
          store.workspaces[0] = makeWorkspace({ id: 'w1', notificationPrefs: B })
          expect(display(store)).toEqual(B)
        })
      }

      it('protects two pending workspaces and keeps the other when one settles', async () => {
        const store = useWorkspaceStore()
        store.workspaces = [
          makeWorkspace({ id: 'w1', notificationPrefs: P0 }),
          makeWorkspace({ id: 'w2', notificationPrefs: P0 }),
        ]
        const s1 = store.setNotificationPrefs('w1', A)
        const s2 = store.setNotificationPrefs('w2', B)
        await vi.waitFor(() => expect(puts).toHaveLength(2))
        store.workspaces = [stale('w1'), stale('w2')]
        expect(display(store, 'w1')).toEqual(A)
        expect(display(store, 'w2')).toEqual(B)
        puts[0].resolve(ok(A))
        await s1
        store.workspaces = [stale('w1'), stale('w2')]
        expect(display(store, 'w1')).toEqual(P0)
        expect(display(store, 'w2')).toEqual(B)
        puts[1].resolve(ok(B))
        await s2
        expect(display(store, 'w2')).toEqual(B)
      })

      it('a rollback after a failed final save is not overwritten by the stale wanted value', async () => {
        const store = useWorkspaceStore()
        store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
        const save = store.setNotificationPrefs('w1', A)
        const failed = expect(save).rejects.toBeTruthy()
        await vi.waitFor(() => expect(puts).toHaveLength(1))
        puts[0].resolve(fail())
        await failed
        expect(display(store)).toEqual(P0)
        await tick()
        expect(display(store)).toEqual(P0)
      })

      it('rolls back to the last confirmed value when the coalesced save fails', async () => {
        const store = useWorkspaceStore()
        store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
        const a = store.setNotificationPrefs('w1', A)
        const b = store.setNotificationPrefs('w1', B)
        const failed = expect(b).rejects.toBeTruthy()
        await vi.waitFor(() => expect(puts).toHaveLength(1))
        puts[0].resolve(ok(A))
        await vi.waitFor(() => expect(puts).toHaveLength(2))
        puts[1].resolve(fail())
        await failed
        await expect(a).rejects.toBeTruthy()
        expect(display(store)).toEqual(A)
      })

      it('an event from another tab during a save only updates the confirmed value', async () => {
        const store = useWorkspaceStore()
        store.workspaces = [makeWorkspace({ id: 'w1', notificationPrefs: P0 })]
        const save = store.setNotificationPrefs('w1', A)
        const failed = expect(save).rejects.toBeTruthy()
        await vi.waitFor(() => expect(puts).toHaveLength(1))
        store.applyNotificationPrefsEvent('w1', C)
        expect(display(store)).toEqual(A)
        puts[0].resolve(fail())
        await failed
        expect(display(store)).toEqual(C)
      })
    })
  })
})
