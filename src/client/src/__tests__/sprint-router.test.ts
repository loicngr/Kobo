import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { Dialog, Notify } from 'quasar'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Router } from 'vue-router'
import i18n from '../i18n'
import createKoboRouter from '../router'
import { useSessionHandoffStore } from '../stores/session-handoff'
import { useSettingsStore } from '../stores/settings'
import { useSprintStore } from '../stores/sprints'
import { useWebSocketStore } from '../stores/websocket'
import { useWorkspaceStore, type Workspace } from '../stores/workspace'
import { installNotificationNavigation, openNotificationTarget } from '../utils/notification-navigation'
import { markInternalSprintTarget, navigateToWorkspaceTarget } from '../utils/sprint-navigation'
import { _clearUnsavedScopesForTest, registerUnsavedScope } from '../utils/unsaved-guard'

vi.mock('quasar', async (original) => ({
  ...(await original<typeof import('quasar')>()),
  Notify: { create: vi.fn() },
  Dialog: { create: vi.fn() },
  useQuasar: () => ({ screen: { lt: { sm: false, md: false } }, notify: vi.fn() }),
}))

vi.mock('../router/routes', () => ({
  default: [{ path: '/workspace/:id?', name: 'workspace', component: { template: '<div />' } }],
}))

let testRouter: Router | undefined
// Loading the whole page is slow on a busy machine; do not charge it to the first test that opens it.
beforeAll(async () => {
  await import('../pages/WorkspacePage.vue')
  await import('../components/ActivityFeed.vue')
}, 60_000)

async function createTestRouter() {
  testRouter = await createKoboRouter({} as never)
  return testRouter
}

it('drops disabled sprint parameters on links and history while preserving and validating session targets', async () => {
  setActivePinia(createPinia())
  vi.spyOn(Notify, 'create').mockReturnValue(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/missing')) return new Response(null, { status: 404 })
      if (url.endsWith('/sessions')) return Response.json([{ id: 's1', workspaceId: 'w1' }])
      return Response.json({ sprintId: 'server' })
    }),
  )
  const router = await createTestRouter()
  await router.push('/workspace?sprint=old')
  useSettingsStore().global.sprintsEnabled = false
  await router.push('/workspace/w1?sprint=stale&session=s1&eventId=e1')
  expect(router.currentRoute.value.params.id).toBe('w1')
  expect(router.currentRoute.value.query).toEqual({ session: 's1', eventId: 'e1' })
  await navigateToWorkspaceTarget(router, { workspaceId: 'w2', sessionId: 's1' }, { sprint: 'stale', eventId: 'e2' })
  expect(router.currentRoute.value.params.id).toBe('w2')
  expect(router.currentRoute.value.query).toEqual({ eventId: 'e2' })
  expect(Notify.create).toHaveBeenCalledOnce()
  router.back()
  await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('w1'))
  expect(router.currentRoute.value.query).toEqual({ session: 's1', eventId: 'e1' })
  router.back()
  await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBeFalsy())
  expect(router.currentRoute.value.query).toEqual({})
  await router.push('/workspace/missing?sprint=old')
  expect(router.currentRoute.value.params.id).toBeFalsy()
  expect(router.currentRoute.value.query).toEqual({})
  expect(Notify.create).toHaveBeenCalledTimes(2)
  useSettingsStore().global.sprintsEnabled = true
  await router.push('/workspace/w1')
  expect(router.currentRoute.value.query.sprint).toBe('server')
})

it.each([
  ['workspaces', true],
  ['archivedWorkspaces', true],
  ['workspaces', false],
  ['archivedWorkspaces', false],
] as const)(
  'opens a loaded internal target without waiting for the network (%s, sprints enabled = %s)',
  async (list, enabled) => {
    setActivePinia(createPinia())
    useSettingsStore().global.sprintsEnabled = enabled
    useWorkspaceStore()[list] = [{ id: 'loaded' } as Workspace]
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    )
    const router = await createTestRouter()
    markInternalSprintTarget('loaded', enabled ? '__all__' : undefined)
    await router.push(enabled ? '/workspace/loaded?sprint=__all__' : '/workspace/loaded')
    expect(router.currentRoute.value.params.id).toBe('loaded')
    expect(fetch).not.toHaveBeenCalled()
  },
)

it('removes only the disabled sprint without revalidating the displayed session or prompting about drafts', async () => {
  setActivePinia(createPinia())
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(url.endsWith('/sessions') ? [{ id: 's1', workspaceId: 'w1' }] : { sprintId: 's0' }),
    ),
  )
  const router = await createTestRouter()
  await router.push('/workspace/w1?sprint=s0&session=s1&eventId=e1#message')
  vi.mocked(fetch).mockClear()
  registerUnsavedScope('pending-review', () => true)
  useSettingsStore().global.sprintsEnabled = false
  await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/workspace/w1?session=s1&eventId=e1#message'))
  expect(Dialog.create).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

async function openReview(initial = 'review', withFeed = false) {
  setActivePinia(createPinia())
  const { default: WorkspacePage } = await import('../pages/WorkspacePage.vue')
  const store = useWorkspaceStore()
  store.selectedWorkspaceId = 'w1'
  store.selectSession(initial)
  store.sessions = ['review', 'main', 'target'].map((id) => ({
    id,
    workspaceId: 'w1',
    role: id === 'review' ? 'parallel-review' : 'primary',
  })) as typeof store.sessions
  vi.spyOn(useSessionHandoffStore(), 'refresh').mockResolvedValue()
  vi.spyOn(store, 'fetchPendingWakeup').mockResolvedValue()
  const response = (url: string) =>
    Response.json(
      url.endsWith('/sessions') ? store.sessions : url.includes('/events?') ? { events: [] } : { sprintId: 'actual' },
    )
  const request = vi.fn(async (url: string) => response(url))
  vi.stubGlobal('fetch', request)
  const router = await createTestRouter()
  useSprintStore().setActive('remembered')
  markInternalSprintTarget('w1', 'remembered')
  await router.push(`/workspace/w1?sprint=remembered&session=${initial}&extra=1#anchor`)
  const page = shallowMount(WorkspacePage, {
    global: {
      plugins: [router, i18n],
      stubs: withFeed
        ? {
            QPage: { template: '<div><slot /></div>' },
            WorkspacePreview: { template: '<div><slot /></div>' },
            Suspense: false,
            ActivityFeed: (await import('../components/ActivityFeed.vue')).default,
            QScrollArea: { template: '<div />', methods: { getScrollTarget: () => null, getScroll: () => ({}) } },
          }
        : { QPage: true },
      directives: { 'close-popup': {} },
    },
  })
  const picker = page.vm as unknown as { selectedSessionId: string }
  const returnToMain = () =>
    useWebSocketStore()._routeMessage({
      type: 'review:parallel-status',
      workspaceId: 'w1',
      payload: { phase: 'completed', returnToSession: true, reviewSessionId: 'review', originalSessionId: 'main' },
    })
  request.mockClear()
  return { router, store, page, picker, request, response, returnToMain }
}

async function openPendingWorkspace() {
  const view = await openReview('main')
  const { store, router, request, response } = view
  const sessions = ['current', 'target'].map((id) => ({ id, workspaceId: 'w2' }))
  const delayed = Promise.withResolvers<Response>()
  const details = Promise.withResolvers<Response>()
  let lists = 0
  let reads = 0
  store.workspaces = [{ id: 'w2', status: 'idle' }] as Workspace[]
  vi.mocked(store.fetchPendingWakeup).mockClear()
  request.mockImplementation(async (url) => {
    if (url.endsWith('/w2/sessions')) return ++lists === 2 ? delayed.promise : Response.json(sessions)
    // The guard reads membership before and after validating the session.
    if (url.endsWith('/w2') && ++reads === 3) return details.promise
    return response(url)
  })
  markInternalSprintTarget('w2', 'remembered')
  await router.push('/workspace/w2?sprint=remembered&session=target')
  await flushPromises()
  expect(store.selectedWorkspaceId).toBe('w2')
  expect(store.loadingSessions.w2).toBe(true)
  return { ...view, delayed, details, sessions }
}

it('loads the default session after clicking the same workspace in the drawer during its initial read', async () => {
  const { store, router, page, delayed, details, sessions } = await openPendingWorkspace()
  try {
    markInternalSprintTarget('w2', 'remembered')
    await router.push({
      name: 'workspace',
      params: { id: 'w2' },
      query: useSprintStore().query,
      state: { koboSprintContext: true },
    })
    delayed.resolve(Response.json(sessions))
    details.resolve(Response.json({ id: 'w2' }))
    await flushPromises()
    expect(store.sessions).toEqual(sessions)
    expect(store.selectedSessionId).toBe('current')
    expect(router.currentRoute.value.query.session).toBeUndefined()
    expect(store.loadingSessions.w2).toBeUndefined()
    expect(store.fetchPendingWakeup).toHaveBeenCalledExactlyOnceWith('w2')
  } finally {
    page.unmount()
  }
})

it('keeps the workspace missing check across a session change during its initial read', async () => {
  const { router, store, page, picker, delayed, details, sessions } = await openPendingWorkspace()
  try {
    picker.selectedSessionId = 'current'
    await vi.waitFor(() => expect(store.selectedSessionId).toBe('current'))
    details.resolve(new Response(null, { status: 404 }))
    await flushPromises()
    expect(router.currentRoute.value.params.id).toBeFalsy()
    delayed.resolve(Response.json(sessions))
    expect(store.fetchPendingWakeup).toHaveBeenCalledExactlyOnceWith('w2')
  } finally {
    page.unmount()
  }
})

it('ignores late workspace and session responses after unmounting', async () => {
  const { router, store, page, delayed, details, sessions } = await openPendingWorkspace()
  const replace = vi.spyOn(router, 'replace')
  page.unmount()
  details.resolve(new Response(null, { status: 404 }))
  delayed.resolve(Response.json(sessions))
  await flushPromises()
  expect(replace).not.toHaveBeenCalled()
  expect(store.selectedSessionId).toBeNull()
  expect(store.loadingSessions.w2).toBeUndefined()
})

it.each([200, 500])('defers history focus while a notification resolves with HTTP %i', async (status) => {
  const { router, page, request, response, store } = await openReview('main', true)
  const sessions = Promise.withResolvers<Response>()
  const target = Promise.withResolvers<Response>()
  let lists = 0
  let reads = 0
  request.mockImplementation(async (url) => {
    if (url.endsWith('/w1/sessions') && ++lists === 2) return sessions.promise
    if (url.endsWith('/w2') && ++reads === 1) return target.promise
    return response(url)
  })
  try {
    markInternalSprintTarget('w1', 'remembered')
    await router.push('/workspace/w1?sprint=remembered&session=target&eventId=e1#anchor')
    await vi.waitFor(() => expect(page.find('.activity-feed-switching, .activity-feed-wrap').exists()).toBe(true))
    expect(store.loadingSessions.w1).toBe(true)
    installNotificationNavigation(router)
    openNotificationTarget({ workspaceId: 'w2' })
    await vi.waitFor(() => expect(reads).toBe(1))
    sessions.resolve(response('/sessions'))
    await flushPromises()
    expect(store.selectedSessionId).toBe('target')
    expect(router.currentRoute.value.query.eventId).toBe('e1')
    target.resolve(Response.json({ id: 'w2' }, { status }))
    await vi.waitFor(() => expect(router.currentRoute.value.query.eventId).toBeUndefined())
    expect(router.currentRoute.value.params.id).toBe(status === 200 ? 'w2' : 'w1')
    if (status === 500)
      expect(router.currentRoute.value.fullPath).toBe('/workspace/w1?sprint=remembered&session=target#anchor')
  } finally {
    page.unmount()
  }
})

it('ignores a late session list after returning to the still displayed conversation', async () => {
  const { router, store, page, picker, request, response } = await openReview()
  const delayed = Promise.withResolvers<Response>()
  let lists = 0
  request.mockImplementation(async (url) =>
    url.endsWith('/sessions') && ++lists === 2 ? delayed.promise : response(url),
  )
  try {
    picker.selectedSessionId = 'target'
    await vi.waitFor(() => expect(store.loadingSessions.w1).toBe(true))
    expect(store.selectedSessionId).toBe('review')
    picker.selectedSessionId = 'review'
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('review'))
    delayed.resolve(response('/sessions'))
    await flushPromises()
    expect(store.selectedSessionId).toBe('review')
    expect(localStorage.getItem('kobo:session:w1')).toBe('review')
    expect(router.currentRoute.value.fullPath).toBe('/workspace/w1?sprint=remembered&session=review&extra=1#anchor')
    expect(store.loadingSessions.w1).toBeUndefined()
    expect(lists).toBe(2)
  } finally {
    page.unmount()
  }
})

it('keeps a background refresh alive when a review returns to the primary session', async () => {
  const { router, store, page, request, returnToMain } = await openReview()
  const delayed = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(delayed.promise)
  try {
    const refresh = store.refreshSessions('w1')
    returnToMain()
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('main'))
    delayed.resolve(Response.json([...store.sessions, { id: 'new', workspaceId: 'w1' }]))
    await refresh
    expect(store.sessions.some((s) => s.id === 'new')).toBe(true)
    expect(store.selectedSessionId).toBe('main')
    expect(router.currentRoute.value.hash).toBe('#anchor')
    expect(request).toHaveBeenCalledOnce()
  } finally {
    page.unmount()
  }
})

it.each([1, 4])('keeps a notification click during a parallel review return at target read %i', async (pauseAt) => {
  const { router, store, page, request, response, returnToMain } = await openReview()
  const delayed = Promise.withResolvers<Response>()
  let reads = 0
  request.mockImplementation(async (url) => (++reads === pauseAt ? delayed.promise : response(url)))
  try {
    installNotificationNavigation(router)
    openNotificationTarget({ workspaceId: 'w1', sessionId: 'target' })
    await vi.waitFor(() => expect(reads).toBe(pauseAt))
    returnToMain()
    await flushPromises()
    expect(store.selectedSessionId).toBe('main')
    expect(router.currentRoute.value.query.session).toBe('review')
    useSettingsStore().global.sprintsEnabled = false
    await flushPromises()
    delayed.resolve(response('/w1'))
    await vi.waitFor(() => expect(store.selectedSessionId).toBe('target'))
    expect(router.currentRoute.value.query).toEqual({ session: 'target' })
    expect(localStorage.getItem('kobo:session:w1')).toBe('target')
  } finally {
    page.unmount()
  }
})

it('syncs the parallel return after a failed notification and keeps the original hash', async () => {
  const { router, page, request, returnToMain } = await openReview()
  const delayed = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(delayed.promise)
  try {
    installNotificationNavigation(router)
    openNotificationTarget({ workspaceId: 'w1', sessionId: 'target' })
    returnToMain()
    await flushPromises()
    expect(router.currentRoute.value.query.session).toBe('review')
    delayed.resolve(new Response(null, { status: 500 }))
    await vi.waitFor(() =>
      expect(router.currentRoute.value.fullPath).toBe('/workspace/w1?sprint=remembered&session=main&extra=1#anchor'),
    )
  } finally {
    page.unmount()
  }
})

it('keeps the requested session when a review ends after navigation but before session hydration', async () => {
  const { router, store, page, request, response, returnToMain } = await openReview()
  const delayed = Promise.withResolvers<Response>()
  let lists = 0
  request.mockImplementation(async (url) =>
    url.endsWith('/sessions') && ++lists === 3 ? delayed.promise : response(url),
  )
  try {
    installNotificationNavigation(router)
    openNotificationTarget({ workspaceId: 'w1', sessionId: 'target' })
    await vi.waitFor(() => expect(store.loadingSessions.w1).toBe(true))
    expect(router.currentRoute.value.query.session).toBe('target')
    returnToMain()
    delayed.resolve(response('/sessions'))
    await flushPromises()
    expect(store.selectedSessionId).toBe('target')
    expect(router.currentRoute.value.query.session).toBe('target')
  } finally {
    page.unmount()
  }
})

it.each(['before', 'after'])('keeps the picker target when a session starts %s the click', async (when) => {
  const { router, store, page, picker, request, response } = await openReview('main')
  const delayed = Promise.withResolvers<Response>()
  const start = () => {
    store.sessions.push({ ...store.sessions[1]!, id: 'started', status: 'running' })
    useWebSocketStore()._routeMessage({
      type: 'agent:event',
      workspaceId: 'w1',
      sessionId: 'started',
      payload: { kind: 'session:started', engineSessionId: 'native' },
    })
  }
  let lists = 0
  request.mockImplementation(async (url) =>
    url.endsWith('/sessions') && ++lists === (when === 'before' ? 1 : 2) ? delayed.promise : response(url),
  )
  try {
    if (when === 'before') start()
    picker.selectedSessionId = 'target'
    await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('target'))
    if (when === 'after') start()
    delayed.resolve(response('/sessions'))
    await flushPromises()
    expect(store.activeAgentSessionIds.w1).toBe('started')
    expect(store.selectedSessionId).toBe('target')
    expect(router.currentRoute.value.query.session).toBe('target')
    expect(localStorage.getItem('kobo:session:w1')).toBe('target')
  } finally {
    page.unmount()
  }
})

it.each(['target', 'main'])('keeps the choice of %s when a new session finishes creating late', async (choice) => {
  const { router, store, page, picker, request, response } = await openReview('main')
  const receipt = Promise.withResolvers<Response>()
  const delayed = Promise.withResolvers<Response>()
  let lists = 0
  request
    .mockReturnValueOnce(receipt.promise)
    .mockImplementation(async (url) => (url.endsWith('/sessions') && ++lists === 2 ? delayed.promise : response(url)))
  try {
    const creation = store.createSession('w1')
    picker.selectedSessionId = 'target'
    await vi.waitFor(() => expect(store.loadingSessions.w1).toBe(true))
    if (choice === 'main') {
      picker.selectedSessionId = 'main'
      await vi.waitFor(() => expect(router.currentRoute.value.query.session).toBe('main'))
    }
    receipt.resolve(Response.json({ id: 'created', workspaceId: 'w1', status: 'idle' }))
    await creation
    delayed.resolve(response('/sessions'))
    await flushPromises()
    expect(store.sessions.some((s) => s.id === 'created')).toBe(true)
    expect(store.selectedSessionId).toBe(choice)
    expect(router.currentRoute.value.query.session).toBe(choice)
    expect(localStorage.getItem('kobo:session:w1')).toBe(choice)
  } finally {
    page.unmount()
  }
})

it('keeps the session selector on the same workspace across live sprint changes', async () => {
  setActivePinia(createPinia())
  const { default: WorkspacePage } = await import('../pages/WorkspacePage.vue')
  const store = useWorkspaceStore()
  store.selectedWorkspaceId = 'w1'
  store.selectedSessionId = 's1'
  store.sessions = ['s1', 's2'].map((id) => ({ id, workspaceId: 'w1' })) as typeof store.sessions
  const sessions = vi.spyOn(store, 'fetchSessions').mockResolvedValue()
  vi.spyOn(useSessionHandoffStore(), 'refresh').mockResolvedValue()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => Response.json(url.endsWith('/sessions') ? store.sessions : { sprintId: 'actual' })),
  )
  const router = await createTestRouter()
  useSprintStore().setActive('remembered')
  markInternalSprintTarget('w1', 'remembered')
  await router.push('/workspace/w1?sprint=remembered&session=s1')
  const page = shallowMount(WorkspacePage, {
    global: { plugins: [router, i18n], stubs: { QPage: true }, directives: { 'close-popup': {} } },
  })
  try {
    sessions.mockClear()
    useSettingsStore().global.sprintsEnabled = false
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ session: 's1' }))
    expect(sessions).not.toHaveBeenCalled()
    const vm = page.vm as unknown as { selectedSessionId: string }
    vm.selectedSessionId = 's2'
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ session: 's2' }))
    expect(sessions).toHaveBeenCalledWith('w1', 's2', expect.any(AbortController))
    useSettingsStore().global.sprintsEnabled = true
    vm.selectedSessionId = 's1'
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ session: 's1', sprint: 'remembered' }))
    // A report return or the "switch to current" action must survive a reload.
    vi.mocked(fetch).mockClear()
    store.selectSession('s2')
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ session: 's2', sprint: 'remembered' }))
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/sessions'))).toHaveLength(0)
  } finally {
    page.unmount()
  }
})

it('waits for the search session and consumes only the event id in the current route', async () => {
  setActivePinia(createPinia())
  const { default: WorkspacePage } = await import('../pages/WorkspacePage.vue')
  const store = useWorkspaceStore()
  store.selectedWorkspaceId = 'w1'
  store.sessions = [{ id: 'target', workspaceId: 'w1' }] as typeof store.sessions
  vi.spyOn(store, 'fetchSessions').mockResolvedValue()
  vi.spyOn(useSessionHandoffStore(), 'refresh').mockResolvedValue()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => Response.json(url.endsWith('/sessions') ? store.sessions : { sprintId: 'actual' })),
  )
  const router = await createTestRouter()
  useSprintStore().setActive('remembered')
  markInternalSprintTarget('w1', 'remembered')
  await router.push('/workspace/w1?sprint=remembered&session=target&eventId=e1&extra=1#anchor')
  const page = shallowMount(WorkspacePage, {
    global: { plugins: [router, i18n], stubs: { QPage: true }, directives: { 'close-popup': {} } },
  })
  try {
    const vm = page.vm as unknown as { focusEventId?: string; clearHistoryFocus: (id: string) => void }
    expect(vm.focusEventId).toBeUndefined()
    store.selectSession('target')
    expect(vm.focusEventId).toBe('e1')
    vm.clearHistoryFocus('e1')
    await vi.waitFor(() =>
      expect(router.currentRoute.value.query).toEqual({ session: 'target', sprint: 'remembered', extra: '1' }),
    )
    expect(router.currentRoute.value.hash).toBe('#anchor')
    expect(vm.focusEventId).toBeUndefined()
  } finally {
    page.unmount()
  }
})

it.each([1, 4])('keeps a notification when sprints are disabled during target read %i', async (pauseAt) => {
  setActivePinia(createPinia())
  const router = await createTestRouter()
  await router.push('/workspace?sprint=old')
  const delayed = Promise.withResolvers<Response>()
  let reads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (++reads === pauseAt) return delayed.promise
      return Response.json(url.endsWith('/sessions') ? [{ id: 's1', workspaceId: 'w1' }] : { sprintId: 's0' })
    }),
  )
  const pending = navigateToWorkspaceTarget(router, { workspaceId: 'w1', sessionId: 's1' }, {}, vi.fn())
  await vi.waitFor(() => expect(reads).toBe(pauseAt))
  useSettingsStore().global.sprintsEnabled = false
  if (pauseAt === 1) await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({}))
  delayed.resolve(Response.json({ sprintId: 's0' }))
  expect(await pending).toBe(true)
  expect(router.currentRoute.value.params.id).toBe('w1')
  expect(router.currentRoute.value.query).toEqual({ session: 's1' })
})

it.each(['external', 'session', 'unknown'])('still validates %s targets over the network', async (kind) => {
  setActivePinia(createPinia())
  if (kind !== 'unknown') useWorkspaceStore().workspaces = [{ id: 'loaded' } as Workspace]
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(null, { status: 404 }))),
  )
  const router = await createTestRouter()
  if (kind !== 'external') markInternalSprintTarget('loaded', '__all__')
  await router.push(`/workspace/loaded?sprint=__all__${kind === 'session' ? '&session=s1' : ''}`)
  expect(fetch).toHaveBeenCalled()
  expect(router.currentRoute.value.params.id).toBeUndefined()
})

it('attend la validation de session et relit le sprint avant de valider un lien brut', async () => {
  setActivePinia(createPinia())
  let finishSessions!: (response: Response) => void
  let sprint = 'old'
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url.endsWith('/sessions'))
        return new Promise<Response>((resolve) => {
          finishSessions = resolve
        })
      return Promise.resolve(Response.json({ sprintId: sprint }))
    }),
  )
  const router = await createTestRouter()
  const pending = router.push('/workspace/w1?session=s1#anchor')
  await vi.waitFor(() => expect(finishSessions).toBeDefined())
  expect(router.currentRoute.value.params.id).toBeUndefined()
  sprint = 'new'
  finishSessions(Response.json([{ id: 's1', workspaceId: 'w1' }]))
  // A redirect may validate the session once more; later reads need no delay.
  vi.mocked(fetch).mockImplementation((url) =>
    Promise.resolve(
      Response.json(String(url).endsWith('/sessions') ? [{ id: 's1', workspaceId: 'w1' }] : { sprintId: sprint }),
    ),
  )
  await pending
  expect(router.currentRoute.value.params.id).toBe('w1')
  expect(router.currentRoute.value.query).toMatchObject({ sprint: 'new', session: 's1' })
  expect(router.currentRoute.value.hash).toBe('#anchor')
})

it('retire une session étrangère avant que la route soit sélectionnée', async () => {
  setActivePinia(createPinia())
  vi.spyOn(Notify, 'create').mockReturnValue(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        Response.json(url.endsWith('/sessions') ? [{ id: 's1', workspaceId: 'other' }] : { sprintId: 's' }),
      ),
    ),
  )
  const router = await createTestRouter()
  await router.push('/workspace/w1?session=s1')
  expect(router.currentRoute.value.params.id).toBe('w1')
  expect(router.currentRoute.value.query).toEqual({ sprint: 's' })
  expect(Notify.create).toHaveBeenCalled()
})

it('résout un lien externe périmé depuis une route ouverte et signale une cible supprimée', async () => {
  setActivePinia(createPinia())
  vi.spyOn(Notify, 'create').mockReturnValue(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url.includes('/deleted') ? new Response('', { status: 404 }) : Response.json({ sprintId: 'new' }),
      ),
    ),
  )
  const router = await createTestRouter()
  markInternalSprintTarget('source', '__all__')
  await router.push({
    name: 'workspace',
    params: { id: 'source' },
    query: { sprint: '__all__' },
    state: { koboSprintContext: true },
  })
  expect(router.currentRoute.value.query.sprint).toBe('__all__')
  await router.push('/workspace/target?sprint=old')
  expect(router.currentRoute.value.query.sprint).toBe('new')
  await router.push('/workspace/deleted?sprint=old')
  expect(router.currentRoute.value.params.id).toBeUndefined()
  expect(Notify.create).toHaveBeenCalledTimes(1)
})

it('conserve Tous pour retour et avance vers des entrées internes', async () => {
  setActivePinia(createPinia())
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ sprintId: 'real' }))),
  )
  const router = await createTestRouter()
  for (const id of ['left', 'right']) {
    markInternalSprintTarget(id, '__all__')
    await router.push({
      name: 'workspace',
      params: { id },
      query: { sprint: '__all__' },
      state: { koboSprintContext: true },
    })
  }
  router.back()
  await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('left'))
  expect(router.currentRoute.value.query.sprint).toBe('__all__')
  router.forward()
  await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('right'))
  expect(router.currentRoute.value.query.sprint).toBe('__all__')
})

it('ne signale rien lorsque la garde refuse une cible absente', async () => {
  setActivePinia(createPinia())
  vi.spyOn(Notify, 'create').mockReturnValue(() => {})
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ sprintId: 's' })))
  vi.stubGlobal('fetch', fetchMock)
  const router = await createTestRouter()
  await router.push('/workspace/source')
  expect(router.currentRoute.value.params.id).toBe('source')
  fetchMock.mockClear()
  registerUnsavedScope('review-test', () => true)
  vi.spyOn(Dialog, 'create').mockImplementation((() => ({
    onOk() {
      return this
    },
    onCancel(fn: () => void) {
      fn()
      return this
    },
  })) as never)
  await router.push('/workspace/deleted?sprint=old')
  expect(router.currentRoute.value.params.id).toBe('source')
  expect(fetchMock).not.toHaveBeenCalled()
  expect(Notify.create).not.toHaveBeenCalled()
})

it('ignore un avertissement issu d’une résolution dépassée', async () => {
  setActivePinia(createPinia())
  vi.spyOn(Notify, 'create').mockReturnValue(() => {})
  let finish!: (response: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      url.includes('/slow')
        ? new Promise<Response>((resolve) => {
            finish = resolve
          })
        : Promise.resolve(Response.json({ sprintId: 's' })),
    ),
  )
  const router = await createTestRouter()
  await router.push('/workspace/source')
  const slow = router.push('/workspace/slow')
  await vi.waitFor(() => expect(finish).toBeDefined())
  await router.push('/workspace/fast')
  finish(new Response('', { status: 404 }))
  await slow
  expect(router.currentRoute.value.params.id).toBe('fast')
  expect(Notify.create).not.toHaveBeenCalled()
})

describe('raccourcis qui gardent l’onglet actif', () => {
  // A route is already open and the history state is clean, so the guard cannot take the first-load shortcut.
  async function startedRouter() {
    window.history.replaceState({}, '', '#/')
    const router = await createTestRouter()
    await router.push('/workspace?sprint=sprint-a')
    return router
  }

  function stubWorkspaceInSprintB() {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(Response.json(String(url).endsWith('/sessions') ? [] : { sprintId: 'sprint-b' })),
      ),
    )
  }

  it.each([
    ['présent dans le store', true],
    ['absent du store', false],
  ])('ne redirige pas vers le sprint du workspace (%s)', async (_label, inStore) => {
    setActivePinia(createPinia())
    useSprintStore().setActive('sprint-a')
    if (inStore) useWorkspaceStore().workspaces = [{ id: 'w1', sprintId: 'sprint-b' } as Workspace]
    stubWorkspaceInSprintB()
    const router = await startedRouter()
    expect(await navigateToWorkspaceTarget(router, { workspaceId: 'w1' })).toBe(true)
    expect(router.currentRoute.value.params.id).toBe('w1')
    expect(router.currentRoute.value.query.sprint).toBe('sprint-a')
    expect(useSprintStore().active).toBe('sprint-a')
  })

  it('garde un workspace sans sprint dans l’onglet actif et la valeur Tous', async () => {
    setActivePinia(createPinia())
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ sprintId: null }))),
    )
    const router = await startedRouter()
    for (const active of ['sprint-a', '__all__']) {
      useSprintStore().setActive(active)
      await navigateToWorkspaceTarget(router, { workspaceId: `w-${active}` })
      expect(router.currentRoute.value.query.sprint).toBe(active)
    }
  })

  it('conserve l’onglet de chaque entrée au retour et à l’avance', async () => {
    setActivePinia(createPinia())
    stubWorkspaceInSprintB()
    const router = await startedRouter()
    useSprintStore().setActive('sprint-a')
    await navigateToWorkspaceTarget(router, { workspaceId: 'left' })
    useSprintStore().setActive('sprint-c')
    await navigateToWorkspaceTarget(router, { workspaceId: 'right' })
    router.back()
    await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('left'))
    expect(router.currentRoute.value.query.sprint).toBe('sprint-a')
    router.forward()
    await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('right'))
    expect(router.currentRoute.value.query.sprint).toBe('sprint-c')
  })

  it('garde l’onglet d’une première charge dont l’état d’historique est interne (rechargement)', async () => {
    setActivePinia(createPinia())
    stubWorkspaceInSprintB()
    window.history.replaceState({ koboSprintContext: true }, '', '#/workspace/w1?sprint=sprint-a')
    const router = await createTestRouter()
    await router.push('/workspace/w1?sprint=sprint-a')
    expect(router.currentRoute.value.query.sprint).toBe('sprint-a')
    window.history.replaceState({}, '', '#/')
  })

  it('restaure l’onglet mémorisé au rechargement après une désactivation à distance', async () => {
    setActivePinia(createPinia())
    stubWorkspaceInSprintB()
    const router = await startedRouter()
    useSprintStore().setActive('sprint-a')
    await navigateToWorkspaceTarget(router, { workspaceId: 'w1' }, { eventId: 'e1' })
    useSettingsStore().global.sprintsEnabled = false
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ eventId: 'e1' }))
    expect(window.history.state.koboSprintContext).toBe(true)
    useSettingsStore().global.sprintsEnabled = true
    router.options.history.destroy()
    setActivePinia(createPinia())
    const reloaded = await createTestRouter()
    await reloaded.push(window.location.hash.slice(1))
    expect(reloaded.currentRoute.value.params.id).toBe('w1')
    expect(reloaded.currentRoute.value.query).toEqual({ sprint: 'sprint-a', eventId: 'e1' })
  })

  it('résout encore le sprint du workspace pour une navigation non interne', async () => {
    setActivePinia(createPinia())
    useSprintStore().setActive('sprint-a')
    stubWorkspaceInSprintB()
    const router = await startedRouter()
    await router.push('/workspace/w1')
    expect(router.currentRoute.value.query.sprint).toBe('sprint-b')
    await router.push('/workspace/w2?sprint=sprint-a')
    expect(router.currentRoute.value.query.sprint).toBe('sprint-b')
  })

  it('garde l’onglet au retour vers une entrée créée quand les sprints étaient désactivés', async () => {
    setActivePinia(createPinia())
    stubWorkspaceInSprintB()
    const router = await startedRouter()
    useSprintStore().setActive('sprint-a')
    useSettingsStore().global.sprintsEnabled = false
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({}))
    await navigateToWorkspaceTarget(router, { workspaceId: 'w1' })
    await navigateToWorkspaceTarget(router, { workspaceId: 'w2' })
    useSettingsStore().global.sprintsEnabled = true
    router.back()
    await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('w1'))
    expect(router.currentRoute.value.query.sprint).toBe('sprint-a')
  })
})

afterEach(() => {
  localStorage.removeItem('kobo:session:w1')
  localStorage.removeItem('kobo:session:w2')
  testRouter?.options.history.destroy()
  testRouter = undefined
  window.history.replaceState({}, '', '#/')
  _clearUnsavedScopesForTest()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
