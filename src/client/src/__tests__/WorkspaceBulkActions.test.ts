import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import type { WorkspaceNotificationPrefs } from '../../../shared/workspace-notifications'
import WorkspaceBulkActions from '../components/WorkspaceBulkActions.vue'
import en from '../i18n/en'
import { useWorkspaceStore, type Workspace } from '../stores/workspace'

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  dialog: vi.fn(),
  request: vi.fn(),
  unsubscribe: vi.fn(),
  family: vi.fn(),
}))
vi.mock('../composables/use-workspace-family-actions', () => ({
  useWorkspaceFamilyActions: () => ({ handleFamilyAction: mocks.family }),
}))
vi.mock('quasar', () => ({ useQuasar: () => mocks }))
vi.mock('vue-router', () => ({ useRouter: () => ({ currentRoute: { value: { name: 'workspace' } }, push: vi.fn() }) }))
vi.mock('../stores/websocket', () => ({ useWebSocketStore: () => ({ unsubscribe: mocks.unsubscribe }) }))
vi.mock('../utils/api', () => ({ apiFetchOk: mocks.request }))
vi.mock('../utils/export-workspace-events', () => ({ exportWorkspaceEvents: vi.fn() }))

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mocks.family.mockResolvedValue({ handled: false, completedIds: [] })
  mocks.dialog.mockReturnValue({ onOk: vi.fn() })
})
function setup() {
  const workspaces = [1, 2].map(
    (n) =>
      ({ id: `ws-${n}`, name: `Workspace ${n}`, workingBranch: `feature/${n}`, sourceBranch: 'main' }) as Workspace,
  )
  const store = useWorkspaceStore()
  store.workspaces = workspaces
  const wrapper = mount(WorkspaceBulkActions, {
    props: { workspaces },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      directives: { 'close-popup': {} },
      stubs: {
        StartReviewDialog: {
          name: 'StartReviewDialog',
          props: ['modelValue', 'workspace', 'loading', 'parallel', 'canReturnToSession'],
          emits: ['submit', 'update:modelValue'],
          template: '<div><slot name="context" /></div>',
        },
        QBtn: { template: '<button><slot /></button>' },
        QMenu: { template: '<div><slot /></div>' },
        QList: { template: '<div><slot /></div>' },
        QItem: { props: ['disable'], template: '<button class="action" :disabled="disable"><slot /></button>' },
        QItemSection: { template: '<span><slot /></span>' },
        QIcon: true,
        QTooltip: true,
      },
    },
  })
  return { wrapper, store }
}
it('continues after a workspace fails and reports only completed IDs', async () => {
  const { wrapper, store } = setup()
  const archive = vi
    .spyOn(store, 'archiveWorkspace')
    .mockRejectedValueOnce(new Error('busy'))
    .mockResolvedValueOnce(store.workspaces[1]!)
  await wrapper.findAll('.action')[0]!.trigger('click')
  await flushPromises()
  expect(archive.mock.calls).toEqual([['ws-1'], ['ws-2']])
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
  expect(mocks.dialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'Workspace 1: busy' }))
})
it.each(['archive', 'delete'] as const)('keeps selection changes scoped to the confirmed family %s', async (action) => {
  const { wrapper, store } = setup()
  const run = vi.spyOn(store, action === 'archive' ? 'archiveWorkspace' : 'deleteWorkspace')
  mocks.family.mockResolvedValueOnce({ handled: true, completedIds: ['ws-2'] })
  await wrapper.findAll('.action')[action === 'archive' ? 0 : 2]!.trigger('click')
  await flushPromises()
  expect(mocks.family).toHaveBeenCalledExactlyOnceWith(action, store.workspaces, { onProgress: expect.any(Function) })
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
  expect(run).not.toHaveBeenCalled()
  expect(mocks.dialog).not.toHaveBeenCalled()
})
it('shows family progress and blocks other actions until the operation finishes', async () => {
  const { wrapper, store } = setup()
  vi.spyOn(store, 'fetchGitStats').mockResolvedValue({} as never)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  mocks.family.mockImplementationOnce(async (_action, _targets, options) => {
    options?.onProgress(2, 3, 'Validation')
    await gate
    return { handled: true, completedIds: ['ws-2'] }
  })
  await wrapper.get('[data-test="bulk-archive"]').trigger('click')
  expect(wrapper.get('[aria-live="polite"]').text()).toBe('2/3 · Validation')
  await wrapper.get('[data-test="bulk-fetch"]').trigger('click')
  expect(mocks.request).not.toHaveBeenCalled()
  release()
  await flushPromises()
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
  await wrapper.get('[data-test="bulk-fetch"]').trigger('click')
  await flushPromises()
  expect(mocks.request).toHaveBeenCalledTimes(2)
})
it('requires exact branch names for deletion and freezes the confirmed targets', async () => {
  const { wrapper, store } = setup()
  const remove = vi.spyOn(store, 'deleteWorkspace').mockResolvedValue({ warnings: [] })
  await wrapper.findAll('.action')[2]!.trigger('click')
  await flushPromises()
  const options = mocks.dialog.mock.calls[0]![0]
  expect(options.prompt.isValid('feature/1\nfeature/2')).toBe(true)
  expect(options.prompt.isValid('2')).toBe(false)
  expect(remove).not.toHaveBeenCalled()
  await wrapper.setProps({ workspaces: [store.workspaces[0]!] })
  mocks.dialog.mock.results[0]!.value.onOk.mock.calls[0][0]()
  await flushPromises()
  expect(remove.mock.calls).toEqual([
    ['ws-1', { confirmationBranch: 'feature/1', expectedArchivedAt: null, expectedSprintId: null }],
    ['ws-2', { confirmationBranch: 'feature/2', expectedArchivedAt: null, expectedSprintId: null }],
  ])
})
it('calls the existing git endpoint for every selected workspace', async () => {
  mocks.request.mockResolvedValue(undefined)
  const { wrapper, store } = setup()
  vi.spyOn(store, 'fetchGitStats').mockResolvedValue({} as never)
  await wrapper.findAll('.action')[5]!.trigger('click')
  await flushPromises()
  expect(mocks.request.mock.calls).toEqual([
    ['/api/workspaces/ws-1/fetch', { method: 'POST' }],
    ['/api/workspaces/ws-2/fetch', { method: 'POST' }],
  ])
})

it.each([
  [6, 'pull', false],
  [7, 'merge', true],
  [8, 'rebase', true],
  [4, 'run-setup-script', true],
] as const)('runs action %s through its existing endpoint after any confirmation', async (index, endpoint, confirm) => {
  const { wrapper, store } = setup()
  vi.spyOn(store, 'fetchGitStats').mockResolvedValue({} as never)
  await wrapper.findAll('.action')[index]!.trigger('click')
  if (confirm) {
    expect(mocks.request).not.toHaveBeenCalled()
    mocks.dialog.mock.results[0]!.value.onOk.mock.calls[0][0]()
  }
  await flushPromises()
  expect(mocks.request.mock.calls).toEqual([
    [`/api/workspaces/ws-1/${endpoint}`, { method: 'POST' }],
    [`/api/workspaces/ws-2/${endpoint}`, { method: 'POST' }],
  ])
})
it('rejects changed branches after confirmation without deleting them', async () => {
  const { wrapper, store } = setup()
  const remove = vi.spyOn(store, 'deleteWorkspace').mockResolvedValue({ warnings: [] })
  await wrapper.findAll('.action')[2]!.trigger('click')
  await flushPromises()
  store.workspaces[0]!.workingBranch = 'another-branch'
  mocks.dialog.mock.results[0]!.value.onOk.mock.calls[0][0]()
  await flushPromises()
  expect(remove.mock.calls).toEqual([
    ['ws-2', { confirmationBranch: 'feature/2', expectedArchivedAt: null, expectedSprintId: null }],
  ])
})
it('reports purge refusals and cleanup warnings', async () => {
  const { wrapper, store } = setup()
  vi.spyOn(store, 'purgeWorktree')
    .mockResolvedValueOnce({ ok: false, error: 'dirty worktree' })
    .mockResolvedValueOnce({ ok: true, warnings: ['cleanup failed'] })
  await wrapper.findAll('.action')[1]!.trigger('click')
  mocks.dialog.mock.results[0]!.value.onOk.mock.calls[0][0]()
  await flushPromises()
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
  expect(mocks.dialog).toHaveBeenLastCalledWith(
    expect.objectContaining({ message: 'Workspace 1: dirty worktree\nWorkspace 2: cleanup failed' }),
  )
})

it('skips a workspace that became busy before setup confirmation', async () => {
  const { wrapper, store } = setup()
  await wrapper.findAll('.action')[4]!.trigger('click')
  store.workspaces[0]!.status = 'executing'
  mocks.dialog.mock.results[0]!.value.onOk.mock.calls[0][0]()
  await flushPromises()
  expect(mocks.request.mock.calls).toEqual([['/api/workspaces/ws-2/run-setup-script', { method: 'POST' }]])
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
})

it('launches reviews with the shared configuration on the captured selection and continues after errors', async () => {
  const { wrapper, store } = setup()
  await wrapper.findAll('.action')[9]!.trigger('click')
  const dialog = wrapper.findComponent({ name: 'StartReviewDialog' })
  expect(dialog.props('modelValue')).toBe(true)
  expect(dialog.props('workspace').id).toBe('ws-1')
  expect(mocks.request).not.toHaveBeenCalled()
  await wrapper.setProps({ workspaces: [store.workspaces[1]!] })
  const payload = {
    engine: 'codex',
    model: 'auto',
    reasoningEffort: 'high',
    agentPermissionMode: 'plan',
    additionalInstructions: 'Read only, no tests',
    newSession: true,
    returnToSession: false,
  }
  mocks.request.mockRejectedValueOnce(new Error('Review already running')).mockResolvedValueOnce(undefined)
  dialog.vm.$emit('submit', payload)
  await flushPromises()
  expect(mocks.request.mock.calls).toEqual([
    [
      '/api/workspaces/ws-1/start-review',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    ],
    [
      '/api/workspaces/ws-2/start-review',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    ],
  ])
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
  expect(dialog.props('modelValue')).toBe(false)
})
it.each([true, false])(
  'applies the parallel return choice per workspace in a mixed selection (%s)',
  async (enabled) => {
    const { wrapper, store } = setup()
    store.workspaces[0]!.status = 'executing'
    await wrapper.find('[data-test="bulk-review"]').trigger('click')
    const dialog = wrapper.findComponent({ name: 'StartReviewDialog' })
    expect(dialog.props()).toMatchObject({ parallel: true, canReturnToSession: true })
    dialog.vm.$emit('submit', { newSession: true, returnToSession: enabled })
    await flushPromises()
    const expected = enabled ? { newSession: true } : { newSession: true, returnToSession: false }
    expect(mocks.request.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([expected, expected])
  },
)
it('cancels the review configuration without sending requests', async () => {
  const { wrapper, store } = setup()
  store.workspaces[0]!.status = 'executing'
  await wrapper.findAll('.action')[9]!.trigger('click')
  const dialog = wrapper.findComponent({ name: 'StartReviewDialog' })
  expect(dialog.props('parallel')).toBe(true)
  dialog.vm.$emit('update:modelValue', false)
  await flushPromises()
  expect(mocks.request).not.toHaveBeenCalled()
})

const prefs = (over: Partial<WorkspaceNotificationPrefs> = {}): WorkspaceNotificationPrefs => ({
  muteBrowser: false,
  muteSound: false,
  muteToast: false,
  muteDrawer: false,
  keepQuestions: false,
  ...over,
})
it('mutes every selected workspace keeping its own keepQuestions and continues after a failure', async () => {
  const { wrapper, store } = setup()
  store.workspaces[0]!.notificationPrefs = prefs({ keepQuestions: true })
  const save = vi
    .spyOn(store, 'setNotificationPrefs')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined)
  await wrapper.get('[data-test="bulk-mute"]').trigger('click')
  await flushPromises()
  expect(mocks.dialog).toHaveBeenCalledTimes(1)
  expect(save.mock.calls).toEqual([
    ['ws-1', prefs({ muteBrowser: true, muteSound: true, muteToast: true, muteDrawer: true, keepQuestions: true })],
    ['ws-2', prefs({ muteBrowser: true, muteSound: true, muteToast: true, muteDrawer: true })],
  ])
  expect(wrapper.emitted('completed')).toEqual([[['ws-2']]])
  expect(mocks.dialog).toHaveBeenCalledWith(expect.objectContaining({ message: 'Workspace 1: offline' }))
})
it('restores notifications without a confirmation, skipping workspaces with nothing muted', async () => {
  const { wrapper, store } = setup()
  store.workspaces[0]!.notificationPrefs = prefs({ muteSound: true, muteDrawer: true, keepQuestions: true })
  const save = vi.spyOn(store, 'setNotificationPrefs').mockResolvedValue(undefined)
  await wrapper.get('[data-test="bulk-restore"]').trigger('click')
  await flushPromises()
  expect(mocks.dialog).not.toHaveBeenCalled()
  expect(save.mock.calls).toEqual([['ws-1', prefs({ keepQuestions: true })]])
  expect(wrapper.emitted('completed')).toEqual([[['ws-1', 'ws-2']]])
})
it('skips a workspace that is already fully muted', async () => {
  const { wrapper, store } = setup()
  store.workspaces[0]!.notificationPrefs = prefs({
    muteBrowser: true,
    muteSound: true,
    muteToast: true,
    muteDrawer: true,
  })
  const save = vi.spyOn(store, 'setNotificationPrefs').mockResolvedValue(undefined)
  await wrapper.get('[data-test="bulk-mute"]').trigger('click')
  await flushPromises()
  expect(save.mock.calls.map((call) => call[0])).toEqual(['ws-2'])
  expect(wrapper.emitted('completed')).toEqual([[['ws-1', 'ws-2']]])
})
it('asks the list to open the group message for the selected ids without running anything', async () => {
  const { wrapper } = setup()
  await wrapper.get('[data-test="bulk-message"]').trigger('click')
  await flushPromises()
  expect(wrapper.emitted('message')).toEqual([[['ws-1', 'ws-2']]])
  expect(wrapper.emitted('completed')).toBeUndefined()
  expect(mocks.dialog).not.toHaveBeenCalled()
})
it('disables the group message entry with a visible reason when no selected workspace can receive one', async () => {
  const { wrapper } = setup()
  await wrapper.setProps({
    workspaces: [
      { ...wrapperWorkspace(1), archivedAt: '2026-01-01T00:00:00Z' },
      { ...wrapperWorkspace(2), worktreePurgedAt: '2026-01-01T00:00:00Z' },
    ] as Workspace[],
  })
  const entry = wrapper.get('[data-test="bulk-message"]')
  expect(entry.attributes('disabled')).toBeDefined()
  expect(wrapper.text()).toContain(en['bulk.groupMessageNone'])
  expect(wrapper.find('.action-availability[tabindex="0"]').exists()).toBe(true)
  await entry.trigger('click')
  expect(wrapper.emitted('message')).toBeUndefined()
})
it('keeps the group message entry enabled when at least one selected workspace can receive one', async () => {
  const { wrapper } = setup()
  await wrapper.setProps({
    workspaces: [{ ...wrapperWorkspace(1), archivedAt: 'x' }, wrapperWorkspace(2)] as Workspace[],
  })
  expect(wrapper.get('[data-test="bulk-message"]').attributes('disabled')).toBeUndefined()
})
function wrapperWorkspace(n: number) {
  return { id: `ws-${n}`, name: `Workspace ${n}`, workingBranch: `feature/${n}`, sourceBranch: 'main' }
}
