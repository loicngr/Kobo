import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { createI18n } from 'vue-i18n'
import ChatInput from '../components/ChatInput.vue'
import en from '../i18n/en'
import { useSettingsStore } from '../stores/settings'
import { useWebSocketStore } from '../stores/websocket'
import { useWorkspaceStore, type Workspace } from '../stores/workspace'

const device = vi.hoisted(() => ({ narrow: false, mobile: false }))
vi.mock('quasar', async () => ({
  ...(await vi.importActual('quasar')),
  useQuasar: () => ({
    screen: { lt: { sm: device.narrow, md: device.narrow } },
    platform: { is: { mobile: device.mobile } },
    notify,
  }),
}))
const notify = vi.hoisted(() => vi.fn())
const wrappers: VueWrapper[] = []
let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  notify.mockClear()
  device.narrow = false
  device.mobile = false
  setActivePinia(createPinia())
  fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith('/attachments'))
      return Response.json({
        uid: '0123456789',
        kind: 'file',
        path: '.ai/attachments/0123456789.md',
        reference: 'Attached document "brief.md": [file: .ai/attachments/0123456789.md]',
      })
    if (url === '/api/skills') return Response.json([])
    if (url.endsWith('/auto-loop/messages')) return Response.json([])
    if (options?.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ history: [] })
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  await flushPromises()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
async function setup(status: Workspace['status'] = 'idle') {
  const store = useWorkspaceStore()
  store.workspaces = [
    {
      id: 'a',
      name: 'A',
      status,
      engine: 'claude-code',
      tags: [],
      worktreePath: '/tmp/a',
      sprintId: null,
      slackChannelId: null,
      projectPath: '/',
      sourceBranch: 'main',
      workingBranch: 'b',
      notionUrl: null,
      sentryUrl: null,
      notionPageId: null,
      model: 'auto',
      reasoningEffort: 'medium',
      agentPermissionMode: 'bypass',
      devServerStatus: 'idle',
      hasUnread: false,
      archivedAt: null,
      favoritedAt: null,
      prWatchDisabledAt: null,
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
      worktreeOwned: true,
      createdAt: '',
      updatedAt: '',
    },
  ]
  store.selectedWorkspaceId = 'a'
  store.selectedSessionId = 'session'
  store.sessions = [{ id: 'session', workspaceId: 'a', status: 'idle', engineSessionId: null } as never]
  vi.spyOn(store, 'startWorkspace').mockResolvedValue(undefined as never)
  vi.spyOn(store, 'fetchSessions').mockResolvedValue(undefined)
  const input = defineComponent({
    props: ['modelValue', 'disable', 'readonly'],
    emits: ['update:modelValue'],
    setup(_, { expose }) {
      const el = ref<HTMLTextAreaElement>()
      expose({ getNativeElement: () => el.value })
      return { el }
    },
    template:
      '<textarea ref="el" :value="modelValue" :disabled="disable" :readonly="readonly" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  })
  const wrapper = mount(ChatInput, {
    attachTo: document.body,
    props: { workspaceId: 'a' },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: {
        QInput: input,
        QBtn: defineComponent({
          props: ['disable', 'icon'],
          template: '<button :disabled="disable" :data-icon="icon"><slot /></button>',
        }),
        QTooltip: true,
        QIcon: true,
        QSpinner: true,
        QLinearProgress: true,
        QItemLabel: { template: '<span><slot /></span>' },
        QSpinnerDots: true,
        QItemSection: { template: '<span><slot /></span>' },
        QItem: { props: ['disable'], template: '<div :aria-disabled="!!disable"><slot /></div>' },
        QList: { template: '<div><slot /></div>' },
        QMenu: { name: 'QMenu', props: ['modelValue'], template: '<div v-if="modelValue"><slot /></div>' },
        QSpace: true,
        QuotaFooter: true,
        SlashSuggestionsPopup: true,
      },
      directives: { ripple: () => {} },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return { store, wrapper }
}

it('shows only the viewed session’s context before the quota meters and follows live changes', async () => {
  const { store, wrapper } = await setup()
  const reading = { usedTokens: 12345, maxTokens: 100000, measuredAt: '2026-01-01T10:00:00Z', revision: 1 }
  store.contextUsageByWorkspace = {
    a: { session: reading, reviewer: { ...reading, usedTokens: 0 } },
    b: { session: { ...reading, usedTokens: 95000 } },
  }
  await flushPromises()
  const meter = () => wrapper.get('[role="meter"]')
  expect(meter().text()).toContain('12%')
  expect(meter().attributes('aria-valuetext')).toContain('12,345')
  expect(meter().element.closest('button')?.nextElementSibling?.tagName).toBe('QUOTA-FOOTER-STUB')

  store.selectedSessionId = 'reviewer'
  await flushPromises()
  expect(meter().text()).toContain('0%')
  store.contextUsageByWorkspace.a!.session = { ...reading, usedTokens: 88000 }
  await flushPromises()
  expect(meter().text()).toContain('0%')
  store.selectedSessionId = 'session'
  await flushPromises()
  expect(meter().text()).toContain('88%')
  store.selectedWorkspaceId = 'b'
  await flushPromises()
  expect(wrapper.find('[role="meter"]').exists()).toBe(false)
  await wrapper.setProps({ workspaceId: 'b' })
  expect(meter().text()).toContain('95%')
  store.selectedSessionId = 'unmeasured'
  await flushPromises()
  expect(wrapper.find('[role="meter"]').exists()).toBe(false)
})

it('distinguishes model capacity from the current Claude compaction window', async () => {
  const { store, wrapper } = await setup()
  const reading = {
    usedTokens: 374704,
    maxTokens: 441840,
    modelContextWindow: 1000000,
    measuredAt: '2026-01-01T10:00:00Z',
    revision: 1,
  }
  store.applySessionContextUsage('a', 'session', reading)
  await flushPromises()
  const meter = wrapper.get('[role="meter"]')
  expect(meter.attributes('aria-valuenow')).toBe('37')
  expect(meter.text()).toContain('374,704 / 1,000,000')
  expect(meter.attributes('aria-valuetext')).toContain('441,840')
  expect(meter.attributes('aria-valuetext')).toContain('85%')
  store.applySessionContextUsage('a', 'session', { ...reading, maxTokens: 1000000, revision: 2 })
  await flushPromises()
  expect(meter.attributes('aria-valuetext')).not.toContain('441,840')
})

it('compacts the viewed conversation once, keeping the draft and the reported meter on failure', async () => {
  const { store, wrapper } = await setup()
  const session = store.sessions[0]!
  session.engineSessionId = 'native'
  const reading = { usedTokens: 500, maxTokens: 1000, measuredAt: '2026-01-01T10:00:00Z', revision: 1 }
  store.contextUsageByWorkspace = { a: { session: reading, other: reading } }
  await wrapper.get('textarea').setValue('keep this draft')
  await flushPromises()
  const trigger = wrapper.get('button[aria-haspopup="menu"]')
  const openMenu = async () => {
    trigger.getComponent({ name: 'QMenu' }).vm.$emit('update:modelValue', true)
    await flushPromises()
  }
  await openMenu()
  const action = wrapper.get('[role="menuitem"]')
  expect(action.text()).toContain('Compact context')
  let respond!: (response: Response) => void
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        respond = resolve
      }),
  )
  await action.trigger('click')
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/workspaces/a/sessions/session/compact',
    expect.objectContaining({ method: 'POST' }),
  )
  expect(trigger.attributes('aria-busy')).toBe('true')
  await openMenu()
  expect(wrapper.get('[role="menuitem"]').attributes('aria-disabled')).toBe('true')
  await wrapper.get('[role="menuitem"]').trigger('click')
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/compact'))).toHaveLength(1)
  respond(Response.json({ error: 'Session changed' }, { status: 409 }))
  await flushPromises()
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: 'Session changed' }))
  expect(wrapper.get('textarea').element.value).toBe('keep this draft')
  expect(wrapper.get('[role="meter"]').text()).toContain('50%')
  expect(wrapper.get('[role="menuitem"]').attributes('aria-disabled')).toBe('false')
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: 'provider detail', code: 'context-too-short' }, { status: 409 }),
  )
  await wrapper.get('[role="menuitem"]').trigger('click')
  await flushPromises()
  expect(notify).toHaveBeenCalledWith({
    type: 'warning',
    message: 'There are too few new messages to compact this conversation.',
  })
  expect(wrapper.get('textarea').element.value).toBe('keep this draft')
  await openMenu()
  store.sessions.push({ ...session, id: 'other', engine: 'codex', status: 'running' })
  await flushPromises()
  expect(wrapper.get('[role="menuitem"]').attributes('aria-disabled')).toBe('true')
  store.selectedSessionId = 'other'
  await flushPromises()
  expect(wrapper.find('[role="menuitem"]').exists()).toBe(false)
  await openMenu()
  expect(wrapper.get('[role="menuitem"]').attributes('aria-disabled')).toBe('true')
  store.sessions[1]!.status = 'completed'
  await flushPromises()
  fetchMock.mockResolvedValueOnce(
    Response.json({ error: 'provider detail', code: 'engine-executable-busy' }, { status: 503 }),
  )
  await wrapper.get('[role="menuitem"]').trigger('click')
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/workspaces/a/sessions/other/compact',
    expect.objectContaining({ method: 'POST' }),
  )
  await flushPromises()
  expect(notify).toHaveBeenCalledWith({
    type: 'warning',
    message: 'The agent executable is busy. Wait a few seconds, then choose “Compact context” again.',
  })
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/sessions/other/compact'))).toHaveLength(1)
})

it.each([
  { name: 'desktop', narrow: false, mobile: false, autoFocus: true },
  { name: 'phone portrait', narrow: true, mobile: true, autoFocus: false },
  { name: 'phone landscape', narrow: false, mobile: true, autoFocus: false },
])('only focuses automatically on desktop ($name)', async ({ narrow, mobile, autoFocus }) => {
  device.narrow = narrow
  device.mobile = mobile
  const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus')
  const { wrapper } = await setup()
  expect(focus).toHaveBeenCalledTimes(autoFocus ? 1 : 0)
  focus.mockClear()
  await wrapper.setProps({ workspaceId: 'b' })
  await flushPromises()
  expect(focus).toHaveBeenCalledTimes(autoFocus ? 1 : 0)
  focus.mockClear()
  ;(wrapper.vm as unknown as { focus: () => void }).focus()
  expect(focus).toHaveBeenCalledOnce()
})

it.each(['Enter', 'button'])('keeps the composer focused when sending via %s', async (method) => {
  const { wrapper, store } = await setup()
  let finish!: () => void
  vi.mocked(store.startWorkspace).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(undefined as never)
      }),
  )
  const input = wrapper.get('textarea')
  await input.setValue('Hello')
  if (method === 'Enter') {
    input.element.focus()
    await input.trigger('keydown', { key: 'Enter' })
  } else {
    const button = wrapper.get<HTMLButtonElement>('button[data-icon="send"]')
    button.element.focus()
    await button.trigger('click')
  }
  expect(input.element.disabled).toBe(false)
  expect(input.element.readOnly).toBe(true)
  expect(document.activeElement).toBe(input.element)
  finish()
  await flushPromises()
  expect(input.element.readOnly).toBe(false)
  expect(document.activeElement).toBe(input.element)
})

async function attach(wrapper: VueWrapper) {
  await wrapper.trigger('drop', { dataTransfer: { files: [new File(['# Brief'], 'brief.md')] } })
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toContain('[file: .ai/attachments/0123456789.md]')
}
const deletes = () => fetchMock.mock.calls.filter(([, options]) => options?.method === 'DELETE')

it('sends a document from the chat without deleting it when the draft clears', async () => {
  const { store, wrapper } = await setup()
  await attach(wrapper)
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(store.startWorkspace).toHaveBeenCalledWith(
    'a',
    expect.stringContaining('[file: .ai/attachments/0123456789.md]'),
    'session',
  )
  expect(wrapper.get('textarea').element.value).toBe('')
  expect(deletes()).toEqual([])
})

it('restores the attachment after a rejected chat send so it can be removed or retried', async () => {
  const { store, wrapper } = await setup()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(store.startWorkspace).mockRejectedValueOnce(new Error('offline'))
  await attach(wrapper)
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toContain('[file:')
  expect(wrapper.findAll('.attachment-tag')).toHaveLength(1)
  expect(deletes()).toEqual([])
  await wrapper.get('button[aria-label="Remove attachment"]').trigger('click')
  expect(deletes()).toHaveLength(1)
})

it('preserves queued documents when switching to another workspace', async () => {
  const { store, wrapper } = await setup('executing')
  await attach(wrapper)
  await wrapper.get('button[data-icon="send"]').trigger('click')
  expect(store.getQueuedMessage('a', 'session')?.content).toContain('[file:')
  await wrapper.setProps({ workspaceId: 'b' })
  await flushPromises()
  expect(deletes()).toEqual([])
})

it.each([false, true])(
  'keeps the empty session draft until explicitly sent after the primary ends (immediate=%s)',
  async (immediate) => {
    const { store, wrapper } = await setup('executing')
    useSettingsStore().global.forceImmediateMessages = immediate
    store.sessions.push({ ...store.sessions[0]!, id: 'main', status: 'running' })
    const socket = useWebSocketStore()
    vi.spyOn(socket, 'isConnected').mockReturnValue(true)
    const direct = vi.spyOn(socket, 'sendChatMessageConfirmed').mockResolvedValue()
    const send = vi.spyOn(socket, 'sendChatMessage').mockReturnValue(true)
    const input = wrapper.get('textarea')
    await input.setValue('Only for the new session')
    await attach(wrapper)
    const draft = input.element.value
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(store.queuedMessages).toEqual({})
    expect(direct).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.get('button[data-icon="send"]').attributes('disabled')).toBeDefined()
    expect(input.element.value).toBe(draft)
    expect(wrapper.findAll('.attachment-tag')).toHaveLength(1)
    store.sessions[1]!.status = 'completed'
    store.workspaces[0]!.status = 'completed'
    await flushPromises()
    expect(store.startWorkspace).not.toHaveBeenCalled()
    expect(input.element.value).toBe(draft)
    await wrapper.get('button[data-icon="send"]').trigger('click')
    await flushPromises()
    expect(store.startWorkspace).toHaveBeenCalledExactlyOnceWith('a', draft.trim(), 'session')
    expect(input.element.value).toBe('')
    expect(deletes()).toEqual([])
  },
)

it('blocks commands for a different active primary before its session list is refreshed', async () => {
  const { store, wrapper } = await setup('executing')
  store.setActiveAgentSession('a', 'main')
  const send = vi.spyOn(useWebSocketStore(), 'sendChatMessage').mockReturnValue(true)
  const input = wrapper.get('textarea')
  await input.setValue('/kobo-check-progress')
  await input.trigger('keydown', { key: 'Enter' })
  await flushPromises()
  expect(send).not.toHaveBeenCalled()
  expect(input.element.value).toBe('/kobo-check-progress')
  expect(store.queuedMessages).toEqual({})
})

it('allows a new session after a replayed start is contradicted by server liveness', async () => {
  const { store, wrapper } = await setup('idle')
  store.sessions.push({ ...store.sessions[0]!, id: 'old', status: 'error' })
  store.setActiveAgentSession('a', 'old')
  store.applyAgentLiveness('a', null)
  const input = wrapper.get('textarea')
  await input.setValue('Start again')
  await input.trigger('keydown', { key: 'Enter' })
  await flushPromises()
  expect(store.startWorkspace).toHaveBeenCalledExactlyOnceWith('a', 'Start again', 'session')
  expect(input.element.value).toBe('')
  store.setActiveAgentSession('a', 'new')
  await input.setValue('Keep this draft')
  await input.trigger('keydown', { key: 'Enter' })
  await flushPromises()
  expect(store.startWorkspace).toHaveBeenCalledOnce()
  expect(input.element.value).toBe('Keep this draft')
})

it('keeps documents while automatically creating a replacement session', async () => {
  const { store, wrapper } = await setup()
  store.sessions[0]!.status = 'completed'
  vi.spyOn(store, 'createSession').mockImplementation(async () => {
    const session = { id: 'new', status: 'idle', workspaceId: 'a' } as never
    store.selectedSessionId = 'new'
    return session
  })
  await attach(wrapper)
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(store.startWorkspace).toHaveBeenCalledWith('a', expect.stringContaining('[file:'), 'new')
  expect(deletes()).toEqual([])
})

it.each([false, true])(
  'keeps auto-loop attachments when a new iteration is selected before the HTTP receipt (ready=%s)',
  async (ready) => {
    const { store, wrapper } = await setup('executing')
    store.autoLoopStates.a = {
      auto_loop: true,
      auto_loop_ready: ready,
      no_progress_streak: 0,
      tasks_done: 0,
      tasks_total: 1,
      crons_count: 0,
    }
    const sendImmediate = vi.spyOn(useWebSocketStore(), 'sendChatMessage')
    let acknowledge!: () => void
    const receipt = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    const queued = vi.spyOn(store, 'queueAutoLoopMessage').mockImplementation(async () => {
      store.selectedSessionId = 'next-iteration'
      await receipt
    })
    await attach(wrapper)
    try {
      await wrapper.get('button[data-icon="send"]').trigger('click')
      await flushPromises()
      expect(queued).toHaveBeenCalledWith('a', expect.stringContaining('[file: .ai/attachments/0123456789.md]'))
      expect(store.startWorkspace).not.toHaveBeenCalled()
      expect(sendImmediate).not.toHaveBeenCalled()
      expect(deletes()).toEqual([])
    } finally {
      acknowledge()
      await flushPromises()
    }
  },
)

it('preserves the draft and document badge when auto-loop queue submission fails', async () => {
  const { store, wrapper } = await setup('executing')
  store.autoLoopStates.a = {
    auto_loop: true,
    auto_loop_ready: true,
    no_progress_streak: 0,
    tasks_done: 0,
    tasks_total: 1,
    crons_count: 0,
  }
  vi.spyOn(store, 'queueAutoLoopMessage').mockRejectedValue(new Error('offline'))
  await attach(wrapper)
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toContain('[file: .ai/attachments/0123456789.md]')
  expect(wrapper.findAll('.attachment-tag')).toHaveLength(1)
  expect(deletes()).toEqual([])
})

it('queues from workspace metadata while the initial auto-loop snapshot is still loading', async () => {
  const { store, wrapper } = await setup()
  store.workspaces[0]!.autoLoop = true
  const queued = vi.spyOn(store, 'queueAutoLoopMessage').mockResolvedValue()
  const sendImmediate = vi.spyOn(useWebSocketStore(), 'sendChatMessage')
  await wrapper.get('textarea').setValue('Next iteration instruction')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(queued).toHaveBeenCalledWith('a', 'Next iteration instruction')
  expect(store.startWorkspace).not.toHaveBeenCalled()
  expect(sendImmediate).not.toHaveBeenCalled()
})

it('records accepted queued instructions in their original workspace history after navigation', async () => {
  const { store, wrapper } = await setup('executing')
  store.autoLoopStates.a = {
    auto_loop: true,
    auto_loop_ready: true,
    no_progress_streak: 0,
    tasks_done: 0,
    tasks_total: 1,
    crons_count: 0,
  }
  let acknowledge!: () => void
  vi.spyOn(store, 'queueAutoLoopMessage').mockReturnValue(
    new Promise<void>((resolve) => {
      acknowledge = resolve
    }),
  )
  await wrapper.get('textarea').setValue('Original workspace instruction')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await wrapper.setProps({ workspaceId: 'b' })
  acknowledge()
  await flushPromises()
  const historyPosts = fetchMock.mock.calls.filter(
    ([url, options]) => url.endsWith('/chat-history') && options?.method === 'POST',
  )
  expect(historyPosts).toHaveLength(1)
  expect(historyPosts[0]![0]).toBe('/api/workspaces/a/chat-history')
})

it.each(['claude-code', 'codex'] as const)(
  'forces immediate busy messages with attachments for %s when enabled',
  async (engine) => {
    const { store, wrapper } = await setup('executing')
    store.workspaces[0]!.engine = engine
    store.sessions[0]!.status = 'running'
    useSettingsStore().global.forceImmediateMessages = true
    const ws = useWebSocketStore()
    vi.spyOn(ws, 'isConnected').mockReturnValue(true)
    const send = vi.spyOn(ws, 'sendChatMessageConfirmed').mockResolvedValue()
    await attach(wrapper)
    await wrapper.get('button[data-icon="send"]').trigger('click')
    await flushPromises()
    expect(send).toHaveBeenCalledWith('a', expect.stringContaining('[file:'), 'session', true)
    expect(store.getQueuedMessage('a', 'session')).toBeFalsy()
    expect(wrapper.get('textarea').element.value).toBe('')
    expect(deletes()).toEqual([])
  },
)
it('restores the draft when an immediate send cannot reach the server', async () => {
  const { store, wrapper } = await setup('executing')
  store.sessions[0]!.status = 'running'
  useSettingsStore().global.forceImmediateMessages = true
  const ws = useWebSocketStore()
  vi.spyOn(ws, 'isConnected').mockReturnValue(true)
  vi.spyOn(ws, 'sendChatMessageConfirmed').mockRejectedValue(new Error('offline'))
  await attach(wrapper)
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toContain('[file:')
  expect(store.getQueuedMessage('a', 'session')).toBeFalsy()
  expect(deletes()).toEqual([])
})
it('uses immediate delivery instead of scheduling an auto-loop instruction when enabled', async () => {
  const { store, wrapper } = await setup('executing')
  store.sessions[0]!.status = 'running'
  store.workspaces[0]!.autoLoop = true
  useSettingsStore().global.forceImmediateMessages = true
  const ws = useWebSocketStore()
  vi.spyOn(ws, 'isConnected').mockReturnValue(true)
  const send = vi.spyOn(ws, 'sendChatMessageConfirmed').mockResolvedValue()
  const queued = vi.spyOn(store, 'queueAutoLoopMessage').mockResolvedValue()
  await wrapper.get('textarea').setValue('Do this now')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(queued).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledWith('a', 'Do this now', 'session', true)
})
it.each(['compacting', 'awaiting-user'] as const)(
  'keeps %s protection with immediate delivery enabled',
  async (status) => {
    const { wrapper } = await setup(status)
    useSettingsStore().global.forceImmediateMessages = true
    const send = vi.spyOn(useWebSocketStore(), 'sendChatMessageConfirmed').mockResolvedValue()
    await wrapper.get('textarea').setValue('Wait safely')
    await wrapper.get('button[data-icon="send"]').trigger('click')
    await flushPromises()
    expect(send).not.toHaveBeenCalled()
    expect(wrapper.get('textarea').element.value).toBe('Wait safely')
  },
)

it.each(['ordinary message', '/kobo-check-progress'])(
  'does not queue rejected idle-session messages in immediate mode: %s',
  async (content) => {
    const { store, wrapper } = await setup('idle')
    store.sessions[0]!.status = 'running'
    useSettingsStore().global.forceImmediateMessages = true
    const ws = useWebSocketStore()
    vi.spyOn(ws, 'isConnected').mockReturnValue(true)
    const confirmed = vi.spyOn(ws, 'sendChatMessageConfirmed').mockRejectedValue(new Error('Pending permission'))
    const unconfirmed = vi.spyOn(ws, 'sendChatMessage').mockReturnValue(true)
    await wrapper.get('textarea').setValue(content)
    await wrapper.get('button[data-icon="send"]').trigger('click')
    await flushPromises()
    expect(confirmed).toHaveBeenCalled()
    expect(unconfirmed).not.toHaveBeenCalled()
    expect(store.getQueuedMessage('a', 'session')).toBeFalsy()
    expect(wrapper.get('textarea').element.value).toBe(content)
  },
)

it('retains a busy Vibe draft on refused immediate delivery without queueing or resending', async () => {
  const { store, wrapper } = await setup('executing')
  store.workspaces[0]!.engine = 'mistral-vibe'
  store.sessions[0]!.status = 'running'
  useSettingsStore().global.forceImmediateMessages = true
  const ws = useWebSocketStore()
  vi.spyOn(ws, 'isConnected').mockReturnValue(true)
  const send = vi.spyOn(ws, 'sendChatMessageConfirmed').mockRejectedValue(new Error('Live steering unsupported'))
  const queue = vi.spyOn(store, 'queueMessage')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await wrapper.get('textarea').setValue('Keep this draft')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(send).toHaveBeenCalledTimes(1)
  expect(queue).not.toHaveBeenCalled()
  expect(wrapper.get('textarea').element.value).toBe('Keep this draft')
  useSettingsStore().global.forceImmediateMessages = false
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(queue).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
})

it('sends reviewer messages to the exact session without auto-loop queueing or resuming the principal', async () => {
  const { useParallelReviewStore } = await import('../stores/parallel-review')
  const { store, wrapper } = await setup('compacting')
  store.setActiveAgentSession('a', 'main')
  store.sessions[0]!.role = 'parallel-review'
  store.sessions[0]!.status = 'running'
  store.workspaces[0]!.autoLoop = true
  useParallelReviewStore().setStatus('a', {
    reviewSessionId: 'session',
    originalSessionId: 'main',
    phase: 'reviewing',
    compacting: false,
    returnToSession: false,
    error: null,
  })
  vi.spyOn(useWebSocketStore(), 'isConnected').mockReturnValue(true)
  const send = vi.spyOn(useWebSocketStore(), 'sendChatMessageConfirmed').mockResolvedValue()
  const queue = vi.spyOn(store, 'queueAutoLoopMessage')
  await wrapper.get('textarea').setValue('Check the migration')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(send).toHaveBeenCalledWith('a', 'Check the migration', 'session', true)
  expect(queue).not.toHaveBeenCalled()
  expect(store.startWorkspace).not.toHaveBeenCalled()
  expect(store.queuedMessages).toEqual({})
  expect(store.workspaces[0]!.status).toBe('compacting')
})

it('keeps a closed reviewer read-only without any fallback start or auto-loop instruction', async () => {
  const { useParallelReviewStore } = await import('../stores/parallel-review')
  const { store, wrapper } = await setup('executing')
  store.sessions[0]!.role = 'parallel-review'
  store.sessions[0]!.status = 'completed'
  useParallelReviewStore().setStatus('a', {
    reviewSessionId: 'session',
    originalSessionId: 'main',
    phase: 'completed',
    compacting: false,
    returnToSession: false,
    error: null,
  })
  await flushPromises()
  expect(wrapper.get('textarea').attributes('disabled')).toBeDefined()
  expect(wrapper.text()).toContain('This review is closed')
  expect(store.startWorkspace).not.toHaveBeenCalled()
})

it('stops only the selected reviewer and preserves its draft on a rejected native send', async () => {
  const { useParallelReviewStore } = await import('../stores/parallel-review')
  const { store, wrapper } = await setup('executing')
  store.sessions[0]!.role = 'parallel-review'
  store.sessions[0]!.status = 'running'
  store.sessions[0]!.engine = 'mistral-vibe'
  useParallelReviewStore().setStatus('a', {
    reviewSessionId: 'session',
    originalSessionId: 'main',
    phase: 'reviewing',
    compacting: false,
    returnToSession: false,
    error: null,
  })
  vi.spyOn(useWebSocketStore(), 'isConnected').mockReturnValue(true)
  vi.spyOn(useWebSocketStore(), 'sendChatMessageConfirmed').mockRejectedValue(new Error('Native session busy'))
  const stop = vi.spyOn(useParallelReviewStore(), 'act').mockResolvedValue()
  const interrupt = vi.spyOn(store, 'interruptAgent')
  await wrapper.get('textarea').setValue('Check again')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('Check again')
  expect(store.queuedMessages).toEqual({})
  await wrapper.get('.chat-hint__interrupt').trigger('click')
  expect(stop).toHaveBeenCalledWith('a', 'session', 'stop')
  expect(interrupt).not.toHaveBeenCalled()
  expect(store.startWorkspace).not.toHaveBeenCalled()
})

it('preserves the reviewer draft and targeted stop while native closure is pending', async () => {
  const { useParallelReviewStore } = await import('../stores/parallel-review')
  const { store, wrapper } = await setup('executing')
  store.sessions[0]!.role = 'parallel-review'
  store.sessions[0]!.status = 'running'
  const reviews = useParallelReviewStore()
  const status = {
    reviewSessionId: 'session',
    originalSessionId: 'main',
    phase: 'reviewing' as const,
    compacting: false,
    returnToSession: true,
    error: null,
  }
  reviews.setStatus('a', status)
  await wrapper.get('textarea').setValue('Preserve this draft')
  reviews.setStatus('a', { ...status, phase: 'closing' })
  await flushPromises()
  expect(wrapper.get('textarea').attributes('disabled')).toBeDefined()
  expect(wrapper.get('textarea').element.value).toBe('Preserve this draft')
  const stop = vi.spyOn(reviews, 'act').mockResolvedValue()
  const interrupt = vi.spyOn(store, 'interruptAgent')
  await wrapper.get('.chat-hint__interrupt').trigger('click')
  expect(stop).toHaveBeenCalledWith('a', 'session', 'stop')
  expect(interrupt).not.toHaveBeenCalled()
  expect(store.startWorkspace).not.toHaveBeenCalled()
})

it('keeps separate unsent drafts when switching workspaces and sessions', async () => {
  const { store, wrapper } = await setup()
  store.workspaces.push({ ...store.workspaces[0]!, id: 'b', name: 'B' })
  await wrapper.get('textarea').setValue('Draft A')
  await wrapper.setProps({ workspaceId: 'b' })
  expect(wrapper.get('textarea').element.value).toBe('')
  await wrapper.get('textarea').setValue('Draft B')
  store.selectedSessionId = 'another-session'
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('Draft B')
  await wrapper.setProps({ workspaceId: 'a' })
  expect(wrapper.get('textarea').element.value).toBe('Draft A')
  await wrapper.setProps({ workspaceId: 'b' })
  expect(wrapper.get('textarea').element.value).toBe('Draft B')
  expect(store.startWorkspace).not.toHaveBeenCalled()
})

it('restores text and ready attachments after the composer is unmounted and recreated', async () => {
  const { wrapper } = await setup()
  await wrapper.get('textarea').setValue('Read this ')
  await attach(wrapper)
  const text = wrapper.get('textarea').element.value
  wrapper.unmount()
  wrappers.splice(wrappers.indexOf(wrapper), 1)
  await flushPromises()
  expect(deletes()).toEqual([])
  const { wrapper: restored } = await setup()
  expect(restored.get('textarea').element.value).toBe(text)
  expect(restored.findAll('.attachment-tag')).toHaveLength(1)
  await restored.get('button[aria-label="Remove attachment"]').trigger('click')
  await flushPromises()
  expect(deletes()).toHaveLength(1)
})

it('does not resurrect a sent message when returning to its workspace', async () => {
  const { store, wrapper } = await setup()
  store.workspaces.push({ ...store.workspaces[0]!, id: 'b' })
  await wrapper.get('textarea').setValue('Send once')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  await flushPromises()
  await wrapper.setProps({ workspaceId: 'b' })
  await wrapper.setProps({ workspaceId: 'a' })
  expect(wrapper.get('textarea').element.value).toBe('')
  expect(store.startWorkspace).toHaveBeenCalledOnce()
})

it('restores a failed send in its original workspace without replacing another draft', async () => {
  const { store, wrapper } = await setup()
  store.workspaces.push({ ...store.workspaces[0]!, id: 'b' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let reject!: (error: Error) => void
  vi.mocked(store.startWorkspace).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail
    }),
  )
  await wrapper.get('textarea').setValue('Unsent A')
  await wrapper.get('button[data-icon="send"]').trigger('click')
  store.chatComposerDrafts.b = { text: 'Keep B', attachments: [] }
  await wrapper.setProps({ workspaceId: 'b' })
  reject(new Error('offline'))
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('Keep B')
  await wrapper.setProps({ workspaceId: 'a' })
  expect(wrapper.get('textarea').element.value).toBe('Unsent A')
})

it('merges a late failed send into the remounted composer and preserves its attachments on navigation', async () => {
  const { store, wrapper } = await setup()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let reject!: (error: Error) => void
  vi.mocked(store.startWorkspace).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail
    }),
  )
  await wrapper.get('textarea').setValue('Unsent A ')
  await attach(wrapper)
  const original = wrapper.get('textarea').element.value.trim()
  await wrapper.get('button[data-icon="send"]').trigger('click')
  wrapper.unmount()
  wrappers.splice(wrappers.indexOf(wrapper), 1)
  const { wrapper: returned } = await setup()
  await returned.get('textarea').setValue('New draft')
  reject(new Error('offline'))
  await flushPromises()
  expect(returned.get('textarea').element.value).toBe(`${original}\nNew draft`)
  expect(returned.findAll('.attachment-tag')).toHaveLength(1)
  expect(store.chatComposerDrafts.a).toBeUndefined()
  returned.unmount()
  wrappers.splice(wrappers.indexOf(returned), 1)
  const { wrapper: restored } = await setup()
  expect(restored.get('textarea').element.value).toBe(`${original}\nNew draft`)
  expect(restored.findAll('.attachment-tag')).toHaveLength(1)
  expect(deletes()).toEqual([])
})

it('removes unfinished attachment placeholders and cleans late uploads without changing another draft', async () => {
  const { store, wrapper } = await setup()
  store.workspaces.push({ ...store.workspaces[0]!, id: 'b' })
  let resolve!: (response: Response) => void
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        resolve = done
      }),
  )
  await wrapper.get('textarea').setValue('Keep my text ')
  await wrapper.trigger('drop', { dataTransfer: { files: [new File(['pending'], 'pending.md')] } })
  await flushPromises()
  await wrapper.setProps({ workspaceId: 'b' })
  await wrapper.get('textarea').setValue('Other draft')
  resolve(
    Response.json({
      uid: 'late',
      kind: 'file',
      path: '.ai/attachments/late.md',
      reference: '[file: .ai/attachments/late.md]',
    }),
  )
  await flushPromises()
  expect(wrapper.get('textarea').element.value).toBe('Other draft')
  expect(deletes()).toHaveLength(1)
  await wrapper.setProps({ workspaceId: 'a' })
  expect(wrapper.get('textarea').element.value.trim()).toBe('Keep my text')
  expect(wrapper.findAll('.attachment-tag')).toHaveLength(0)
})

async function pressPushToTalkWithPendingMicrophone() {
  useSettingsStore().global.voiceEnabled = true
  const stopTrack = vi.fn()
  let grant: (stream: MediaStream) => void = () => {}
  const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => (grant = resolve)))
  vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia } })
  const start = vi.fn()
  const stopRecorder = vi.fn()
  class FakeRecorder {
    static isTypeSupported = () => true
    start = start
    stop = stopRecorder
  }
  vi.stubGlobal('MediaRecorder', FakeRecorder)
  await setup()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }))
  return {
    start,
    stopRecorder,
    stopTrack,
    grant: async () => {
      grant({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream)
      await flushPromises()
    },
  }
}

it('does not start recording when push-to-talk is released before the microphone resolves', async () => {
  const mic = await pressPushToTalkWithPendingMicrophone()
  window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }))
  await mic.grant()

  expect(mic.stopTrack).toHaveBeenCalledTimes(1)
  expect(mic.start).not.toHaveBeenCalled()
})

it('starts recording when the permission prompt blurs the window before the microphone resolves', async () => {
  const mic = await pressPushToTalkWithPendingMicrophone()
  window.dispatchEvent(new Event('blur'))
  document.dispatchEvent(new Event('visibilitychange'))
  await mic.grant()

  expect(mic.start).toHaveBeenCalledTimes(1)
  expect(mic.stopTrack).not.toHaveBeenCalled()

  // Once really recording, a blur stops it as before.
  window.dispatchEvent(new Event('blur'))
  expect(mic.stopRecorder).toHaveBeenCalledTimes(1)
})

it('does not start recording when the page is hidden once the microphone resolves', async () => {
  const mic = await pressPushToTalkWithPendingMicrophone()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await mic.grant()
  visibility.mockRestore()

  expect(mic.stopTrack).toHaveBeenCalledTimes(1)
  expect(mic.start).not.toHaveBeenCalled()
})

it('hides the microphone button while voice input is disabled in settings', async () => {
  useSettingsStore().global.voiceEnabled = false
  const { wrapper } = await setup()
  expect(wrapper.find('[data-test="voice-button"]').exists()).toBe(false)

  useSettingsStore().global.voiceEnabled = true
  await flushPromises()
  expect(wrapper.find('[data-test="voice-button"]').exists()).toBe(true)
})
