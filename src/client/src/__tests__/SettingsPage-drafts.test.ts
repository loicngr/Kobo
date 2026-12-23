import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'
import IntegrationConnectionSettings from '../components/IntegrationConnectionSettings.vue'
import MemorySettingsPanel from '../components/MemorySettingsPanel.vue'
import SettingsNavList from '../components/SettingsNavList.vue'
import WorkflowPolicyEditor from '../components/WorkflowPolicyEditor.vue'
import en from '../i18n/en'
import SettingsPage from '../pages/SettingsPage.vue'
import { type ProjectSettings, useSettingsStore } from '../stores/settings'
import { useWorkspaceTemplatesStore } from '../stores/workspace-templates'
import { _clearUnsavedScopesForTest, hasUnsavedWork } from '../utils/unsaved-guard'

const { api, notify } = vi.hoisted(() => ({ api: vi.fn(), notify: vi.fn() }))
vi.mock('../utils/api', () => ({ apiFetch: api }))
vi.mock('quasar', () => ({ useQuasar: () => ({ notify, screen: { lt: { sm: false, md: false } } }) }))
vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }))
vi.mock('../composables/use-tours', () => ({ useTours: () => ({ scheduleAutoRun: vi.fn() }) }))

const Field = defineComponent({
  inheritAttrs: false,
  props: ['modelValue', 'label', 'disable'],
  emits: ['update:modelValue'],
  setup:
    (props, { emit, attrs }) =>
    () =>
      h('input', {
        ...attrs,
        disabled: props.disable,
        'aria-label': props.label,
        value: props.modelValue,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
      }),
})
const Button = defineComponent({
  props: ['label', 'disable', 'loading'],
  emits: ['click'],
  setup:
    (props, { emit }) =>
    () =>
      h('button', { disabled: props.disable || props.loading, onClick: () => emit('click') }, props.label),
})
const Slot = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      h('div', slots.default?.()),
})
const wrappers: Array<ReturnType<typeof shallowMount>> = []
async function setup(initialSettings?: Promise<void>, voiceRuntime?: Promise<void>) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useSettingsStore()
  store.loaded = true
  store.global.workflowPolicy = { commit: 'automatic', push: 'automatic', publish: 'automatic' }
  store.projects = [
    { path: '/a', displayName: 'A', workflowPolicy: { push: 'manual' } },
    { path: '/b', displayName: 'B', workflowPolicy: {} },
  ] as ProjectSettings[]
  vi.spyOn(store, 'fetchSettings').mockImplementation(async () => initialSettings)
  vi.spyOn(store, 'fetchActiveMcpServers').mockResolvedValue(undefined)
  vi.spyOn(store, 'fetchGlobalDefaults').mockResolvedValue({} as Awaited<ReturnType<typeof store.fetchGlobalDefaults>>)
  vi.spyOn(store, 'fetchVoiceModels').mockResolvedValue(undefined)
  vi.spyOn(store, 'fetchVoiceRuntime').mockImplementation(async () => voiceRuntime)
  vi.spyOn(useWorkspaceTemplatesStore(), 'fetchTemplates').mockResolvedValue(undefined)
  api.mockImplementation(async (url: string, options?: { body: Record<string, unknown> }) => {
    if (url === '/api/settings/global') return { ...store.global, ...options?.body }
    if (url.startsWith('/api/settings/projects/')) return { ...store.projects[0], ...options?.body }
    return { configured: false }
  })
  const wrapper = shallowMount(SettingsPage, {
    global: {
      plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })],
      renderStubDefaultSlot: true,
      directives: { 'close-popup': {} },
      stubs: {
        QPage: Slot,
        QBtn: Button,
        QInput: Field,
        QSelect: Field,
        QExpansionItem: Slot,
        QIcon: true,
        QSpace: true,
        QItemSection: Slot,
        QItem: Slot,
        QSeparator: true,
        QList: Slot,
        QDrawer: Slot,
        QTooltip: Slot,
        QToggle: Field,
        QOptionGroup: Field,
        QBtnDropdown: Slot,
        QSlider: Field,
        QChip: Slot,
        QLinearProgress: true,
        QItemLabel: Slot,
        QAvatar: Slot,
        QPopupEdit: true,
        QDialog: true,
        QCard: Slot,
        QCardSection: Slot,
        QCardActions: Slot,
        QBadge: Slot,
        QSpinner: true,
        QSpinnerDots: true,
        QCheckbox: Field,
        QBanner: Slot,
        QTabs: Slot,
        QTab: true,
        QTabPanels: Slot,
        QTabPanel: Slot,
        QScrollArea: Slot,
        WorkflowPolicyEditor: false,
        IntegrationConnectionSettings: false,
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  async function tab(value: string) {
    wrapper.getComponent(SettingsNavList).vm.$emit('select', value)
    await flushPromises()
  }
  const vm = wrapper.vm as unknown as {
    savebarSave(): void
    selectedProjectIndex: number
    applyCopyFrom(path: string): void
    syncGlobalForm(): void
  }
  return { wrapper, store, tab, vm }
}
beforeEach(() => {
  vi.clearAllMocks()
  _clearUnsavedScopesForTest()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (url.includes('network') ? { urls: [], token: '', enabled: false, behindProxy: false } : []),
    })),
  )
})
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  vi.unstubAllGlobals()
})

describe('settings drafts', () => {
  it('only exposes loaded settings and keeps early edits when voice discovery finishes', async () => {
    const settings = Promise.withResolvers<void>()
    const voice = Promise.withResolvers<void>()
    const { wrapper, store } = await setup(settings.promise, voice.promise)
    const selector = 'input[aria-label="Enable sprints"]'
    expect(wrapper.find(selector).exists()).toBe(false)
    store.global.sprintsEnabled = false
    settings.resolve()
    await flushPromises()
    const toggle = wrapper.getComponent<typeof Field>(selector)
    expect(toggle.props('modelValue')).toBe(false)
    toggle.vm.$emit('update:modelValue', true)
    voice.resolve()
    await flushPromises()
    expect(toggle.props('modelValue')).toBe(true)
    expect(hasUnsavedWork()).toBe(true)
  })

  it('saves the global sprint preference and keeps it when changing another setting', async () => {
    const { wrapper, store, tab, vm } = await setup()
    const toggle = () => wrapper.getComponent<typeof Field>('input[aria-label="Enable sprints"]')
    expect(store.global.sprintsEnabled).toBe(true)
    expect(toggle().props('modelValue')).toBe(true)
    toggle().vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    expect(store.global.sprintsEnabled).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(store.global.sprintsEnabled).toBe(false)
    expect(hasUnsavedWork()).toBe(false)
    vm.syncGlobalForm()
    await flushPromises()
    expect(toggle().props('modelValue')).toBe(false)
    await tab('agents')
    wrapper
      .getComponent<typeof Field>('[data-tour="settings-progress-bars"] input')
      .vm.$emit('update:modelValue', false)
    await vm.savebarSave()
    await flushPromises()
    expect(store.global.showProgressBars).toBe(false)
    expect(store.global.sprintsEnabled).toBe(false)
  })

  it.each([true, false])('keeps a sprint edit made while saving the previous value (%s)', async (submitted) => {
    const { wrapper, store, vm } = await setup()
    const toggle = wrapper.getComponent<typeof Field>('input[aria-label="Enable sprints"]')
    const pending = Promise.withResolvers<typeof store.global>()
    wrapper.getComponent<typeof Field>('input[aria-label="Flatten workspace list"]').vm.$emit('update:modelValue', true)
    toggle.vm.$emit('update:modelValue', submitted)
    await flushPromises()
    api.mockReturnValueOnce(pending.promise)
    vm.savebarSave()
    await flushPromises()
    toggle.vm.$emit('update:modelValue', !submitted)
    pending.resolve({ ...store.global, flattenWorkspaceList: true, sprintsEnabled: submitted })
    await flushPromises()
    expect(store.global.sprintsEnabled).toBe(submitted)
    expect(toggle.props('modelValue')).toBe(!submitted)
    expect(hasUnsavedWork()).toBe(true)
    vm.savebarSave()
    await flushPromises()
    expect(store.global.sprintsEnabled).toBe(!submitted)
    expect(hasUnsavedWork()).toBe(false)
  })

  it('syncs sprint changes from another browser without resetting an unrelated draft', async () => {
    const { wrapper, store, vm } = await setup()
    const flat = wrapper.getComponent<typeof Field>('input[aria-label="Flatten workspace list"]')
    flat.vm.$emit('update:modelValue', true)
    store.setSprintsEnabled(false)
    await flushPromises()
    expect(wrapper.getComponent<typeof Field>('input[aria-label="Enable sprints"]').props('modelValue')).toBe(false)
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(store.global).toMatchObject({ flattenWorkspaceList: true, sprintsEnabled: false })
    store.setSprintsEnabled(true)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(false)
  })

  it('saves, reloads and discards concurrent-agent limits, preserving unlimited on unrelated saves', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('agents')
    const control = () => wrapper.getComponent<typeof Field>('[data-test="max-concurrent-agents"]')
    expect(control().props('modelValue')).toBe(2)
    expect(control().attributes()).toMatchObject({ min: '0', step: '1', type: 'number' })
    for (const value of [0, 4]) {
      control().vm.$emit('update:modelValue', value)
      await flushPromises()
      expect(hasUnsavedWork()).toBe(true)
      vm.savebarSave()
      await flushPromises()
      expect(store.global.maxConcurrentAgents).toBe(value)
      expect(hasUnsavedWork()).toBe(false)
      vm.syncGlobalForm()
      await flushPromises()
      expect(control().props('modelValue')).toBe(value)
    }
    store.global.maxConcurrentAgents = 0
    vm.syncGlobalForm()
    control().vm.$emit('update:modelValue', 8)
    await flushPromises()
    vm.syncGlobalForm()
    await flushPromises()
    expect(control().props('modelValue')).toBe(0)
    expect(hasUnsavedWork()).toBe(false)
    wrapper
      .getComponent<typeof Field>('[data-tour="settings-immediate-messages"] input')
      .vm.$emit('update:modelValue', true)
    await flushPromises()
    vm.savebarSave()
    await flushPromises()
    expect(store.global.maxConcurrentAgents).toBe(0)
  })

  it.each(['', -1, 1.5, null, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid concurrent-agent limit %s without saving other drafts',
    async (value) => {
      const { wrapper, store, tab, vm } = await setup()
      await tab('agents')
      wrapper.getComponent<typeof Field>('[data-test="max-concurrent-agents"]').vm.$emit('update:modelValue', value)
      wrapper
        .getComponent<typeof Field>('[data-tour="settings-immediate-messages"] input')
        .vm.$emit('update:modelValue', true)
      await flushPromises()
      vm.savebarSave()
      await flushPromises()
      expect(api.mock.calls.filter(([url]) => url === '/api/settings/global')).toHaveLength(0)
      expect(store.global.forceImmediateMessages).toBe(false)
      expect(hasUnsavedWork()).toBe(true)
    },
  )

  it('saves the watchdog toggle at the top of Agents and restores the persisted value', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('agents')
    const control = () => wrapper.getComponent<typeof Field>('[data-tour="settings-agent-watchdog"] input')
    expect(control().props('modelValue')).toBe(false)
    const card = wrapper.get('[data-tour="settings-card-agents"]')
    expect(card.element.firstElementChild?.getAttribute('data-tour')).toBe('settings-agent-watchdog')
    control().vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({
        body: expect.objectContaining({ agentWatchdogEnabled: true }),
      }),
    )
    expect(store.global.agentWatchdogEnabled).toBe(true)
    vm.syncGlobalForm()
    await flushPromises()
    expect(control().props('modelValue')).toBe(true)
    control().vm.$emit('update:modelValue', false)
    await flushPromises()
    await vm.savebarSave()
    await flushPromises()
    expect(store.global.agentWatchdogEnabled).toBe(false)
  })

  it.each(['keepAiFolderOnPurge', 'cascadeOnPrMerged'] as const)('persists %s, defaulting to true', async (key) => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('worktrees')
    const control = () => wrapper.getComponent<typeof Field>(`input[aria-label="${en[`settings.${key}`]}"]`)
    expect(control().props('modelValue')).toBe(true)
    control().vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    // The Worktrees tab validates a path input that this suite stubs: save from another tab.
    await tab('agents')
    await vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({ body: expect.objectContaining({ [key]: false }) }),
    )
    expect(store.global[key]).toBe(false)
    vm.syncGlobalForm()
    await tab('worktrees')
    expect(control().props('modelValue')).toBe(false)
    // An older server omits the setting: the toggle reads as on.
    store.global = { ...store.global, [key]: undefined as unknown as boolean }
    vm.syncGlobalForm()
    await flushPromises()
    expect(control().props('modelValue')).toBe(true)
  })

  it('saves shutdown options and restores the persisted draft', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('scripts')
    const reset = wrapper
      .findAll('button')
      .find((button) => button.text() === en['settings.changeSourceBranchScript.resetDefault'])
    expect(reset?.attributes('disabled')).toBeDefined()
    const controls = () => [
      wrapper.getComponent<typeof Field>(
        '[data-test="dev-server-settings"] input[aria-label="Stop development servers when Kōbō exits"]',
      ),
      wrapper.getComponent<typeof Field>('[data-tour="settings-shutdown"] > input'),
    ]
    expect(controls()[0]!.props('modelValue')).toBe(true)
    controls()[0]!.vm.$emit('update:modelValue', false)
    controls()[1]!.vm.$emit('update:modelValue', 'echo stopping')
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({
        body: expect.objectContaining({ stopDevServersOnShutdown: false, shutdownScript: 'echo stopping' }),
      }),
    )
    expect(store.global.stopDevServersOnShutdown).toBe(false)
    expect(store.global.shutdownScript).toBe('echo stopping')
    vm.syncGlobalForm()
    await flushPromises()
    expect(controls()[0]!.props('modelValue')).toBe(false)
    expect(controls()[1]!.props('modelValue')).toBe('echo stopping')
  })

  it('saves development-server admission and restores the persisted draft', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('scripts')
    const controls = () => wrapper.findAllComponents<typeof Field>('[data-test="dev-server-admission"] input')
    expect(controls()[0]!.props('modelValue')).toBe(true)
    expect(controls()[1]!.props('modelValue')).toBe(0)
    controls()[0]!.vm.$emit('update:modelValue', false)
    controls()[1]!.vm.$emit('update:modelValue', 3)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({
        body: expect.objectContaining({ serializeDevServerStarts: false, maxRunningDevServers: 3 }),
      }),
    )
    expect(store.global.serializeDevServerStarts).toBe(false)
    expect(store.global.maxRunningDevServers).toBe(3)
    vm.syncGlobalForm()
    await flushPromises()
    expect(controls()[0]!.props('modelValue')).toBe(false)
    expect(controls()[1]!.props('modelValue')).toBe(3)
  })

  it.each([-1, 1.5, '', null])('rejects invalid development-server capacity %s', async (value) => {
    const { wrapper, tab, vm } = await setup()
    await tab('scripts')
    wrapper
      .findAllComponents<typeof Field>('[data-test="dev-server-admission"] input')[1]!
      .vm.$emit('update:modelValue', value)
    await flushPromises()
    api.mockClear()
    await vm.savebarSave()
    await flushPromises()
    expect(api).not.toHaveBeenCalledWith('/api/settings/global', expect.anything())
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative', message: en['settings.maxRunningDevServersInvalid'] }),
    )
  })

  it('saves immediate chat delivery and restores the persisted preference', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('agents')
    const control = () => wrapper.getComponent<typeof Field>('[data-tour="settings-immediate-messages"] input')
    expect(control().props('modelValue')).toBe(false)
    control().vm.$emit('update:modelValue', true)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({ body: expect.objectContaining({ forceImmediateMessages: true }) }),
    )
    expect(store.global.forceImmediateMessages).toBe(true)
    vm.syncGlobalForm()
    await flushPromises()
    expect(control().props('modelValue')).toBe(true)
  })

  it('saves the Claude compaction window and restores the persisted value', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('agents')
    const control = () => wrapper.getComponent<typeof Field>('[data-test="claude-auto-compact-window"]')
    expect(control().props('modelValue')).toBe(0)
    control().vm.$emit('update:modelValue', 200_000)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(store.global.claudeAutoCompactWindow).toBe(200_000)
    vm.syncGlobalForm()
    await flushPromises()
    expect(control().props('modelValue')).toBe(200_000)
  })

  it('saves progress visibility and restores the persisted preference', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('agents')
    const control = () => wrapper.getComponent<typeof Field>('[data-tour="settings-progress-bars"] input')
    expect(control().props('modelValue')).toBe(true)
    control().vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    await vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({ body: expect.objectContaining({ showProgressBars: false }) }),
    )
    expect(store.global.showProgressBars).toBe(false)
    vm.syncGlobalForm()
    await flushPromises()
    expect(control().props('modelValue')).toBe(false)
  })

  it.each(['notion', 'sentry'])(
    'disables the %s legacy selector while a direct connection is stored and restores it after clearing',
    async (integrationName) => {
      const { wrapper, tab } = await setup()
      api.mockResolvedValue({ configured: true })
      await tab(integrationName)
      const selector = () => wrapper.get(`[data-test="${integrationName}-mcp-key"]`)
      expect(selector().attributes('disabled')).toBeDefined()
      expect(wrapper.text()).toContain('The saved direct connection takes priority')
      api.mockResolvedValue({ configured: false })
      await wrapper.getComponent(IntegrationConnectionSettings).findAll('button')[1]!.trigger('click')
      await flushPromises()
      expect(selector().attributes('disabled')).toBeUndefined()
    },
  )

  it('does not clear newer integration edits when a previous submission finishes after a tab change', async () => {
    const { wrapper, tab } = await setup()
    await tab('notion')
    let integration = wrapper.getComponent(IntegrationConnectionSettings)
    await integration.findAll('input')[0]!.setValue('original-command')
    let finish!: (result: { configured: boolean }) => void
    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await integration.findAll('button')[0]!.trigger('click')
    await tab('general')
    await tab('notion')
    integration = wrapper.getComponent(IntegrationConnectionSettings)
    await integration.findAll('input')[0]!.setValue('new-command')
    finish({ configured: true })
    await flushPromises()
    expect(integration.findAll('input')[0]!.element.value).toBe('new-command')
    expect(hasUnsavedWork()).toBe(true)
  })

  it('clears a successfully submitted integration draft even after leaving its tab', async () => {
    const { wrapper, tab } = await setup()
    await tab('notion')
    const integration = wrapper.getComponent(IntegrationConnectionSettings)
    await integration.findAll('input')[0]!.setValue('node')
    let finish!: (result: { configured: boolean }) => void
    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await integration.findAll('button')[0]!.trigger('click')
    await tab('general')
    finish({ configured: true })
    await flushPromises()
    expect(hasUnsavedWork()).toBe(false)
    await tab('notion')
    expect(wrapper.getComponent(IntegrationConnectionSettings).findAll('input')[0]!.element.value).toBe('')
  })

  it('keeps workflow edits across tabs and store refreshes, then saves through the main button', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('git')
    const editor = wrapper.findComponent(WorkflowPolicyEditor)
    expect(editor.exists()).toBe(true)
    editor.vm.$emit('update:modelValue', { commit: 'manual', push: 'manual', publish: 'manual' })
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    store.global = { ...store.global, workflowPolicy: { ...store.global.workflowPolicy } }
    await tab('general')
    await tab('git')
    expect(wrapper.getComponent(WorkflowPolicyEditor).props('modelValue').push).toBe('manual')
    vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({
        body: expect.objectContaining({ workflowPolicy: { commit: 'manual', push: 'manual', publish: 'manual' } }),
      }),
    )
    expect(hasUnsavedWork()).toBe(false)
  })

  it('keeps memory mode in the global draft until save, and discards it without a write when leaving', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('memory')
    const panel = wrapper.getComponent(MemorySettingsPanel)
    expect(panel.props('memoryMode')).toBe('hybrid')
    panel.vm.$emit('update:memoryMode', 'automatic')
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    expect(store.global.memoryMode).toBe('hybrid')
    expect(api).not.toHaveBeenCalledWith('/api/settings/global', expect.anything())

    vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenCalledWith(
      '/api/settings/global',
      expect.objectContaining({ body: expect.objectContaining({ memoryMode: 'automatic' }) }),
    )
    expect(hasUnsavedWork()).toBe(false)

    panel.vm.$emit('update:memoryMode', 'manual')
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    vm.syncGlobalForm()
    await flushPromises()
    expect(store.global.memoryMode).toBe('automatic')
    expect(wrapper.getComponent(MemorySettingsPanel).props('memoryMode')).toBe('automatic')
    expect(hasUnsavedWork()).toBe(false)
    expect(api.mock.calls.filter(([url]) => url === '/api/settings/global')).toHaveLength(1)
  })

  it('retains a failed workflow save and saves project inheritance without copying the global policy', async () => {
    const { wrapper, store, tab, vm } = await setup()
    await tab('projects')
    vm.selectedProjectIndex = 0
    await flushPromises()
    const editor = wrapper.findComponent(WorkflowPolicyEditor)
    expect(editor.exists()).toBe(true)
    expect(editor.props('modelValue')).toEqual({ push: 'manual' })
    editor.vm.$emit('update:modelValue', {})
    await flushPromises()
    store.global = { ...store.global, workflowPolicy: { commit: 'manual', push: 'manual', publish: 'manual' } }
    api.mockRejectedValueOnce(new Error('offline'))
    vm.savebarSave()
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    expect(wrapper.getComponent(WorkflowPolicyEditor).props('modelValue')).toEqual({})
    vm.savebarSave()
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/settings/projects/'),
      expect.objectContaining({ body: expect.objectContaining({ workflowPolicy: {} }) }),
    )
    expect(hasUnsavedWork()).toBe(false)
    vm.selectedProjectIndex = 1
    await flushPromises()
    expect(wrapper.getComponent(WorkflowPolicyEditor).props('modelValue')).toEqual({})
    store.projects[0]!.workflowPolicy = { publish: 'manual' }
    vm.applyCopyFrom('/a')
    await flushPromises()
    expect(wrapper.getComponent(WorkflowPolicyEditor).props('modelValue')).toEqual({ publish: 'manual' })
    wrapper.getComponent(WorkflowPolicyEditor).vm.$emit('update:modelValue', {})
    await flushPromises()
    expect(store.projects[0]!.workflowPolicy).toEqual({ publish: 'manual' })
  })

  it('keeps integration secrets across tabs, guards departure, and excludes them from settings saves', async () => {
    const { wrapper, tab, vm } = await setup()
    await tab('notion')
    let integration = wrapper.getComponent(IntegrationConnectionSettings)
    await integration.findAll('input')[0]!.setValue('node')
    await integration.findAll('input')[2]!.setValue('{"TOKEN":"SECRET_DRAFT"}')
    expect(hasUnsavedWork()).toBe(true)
    await tab('sentry')
    expect(wrapper.getComponent(IntegrationConnectionSettings).findAll('input')[0]!.element.value).toBe('')
    await tab('notion')
    integration = wrapper.getComponent(IntegrationConnectionSettings)
    expect(integration.findAll('input')[2]!.element.value).toContain('SECRET_DRAFT')
    await tab('git')
    wrapper
      .getComponent(WorkflowPolicyEditor)
      .vm.$emit('update:modelValue', { commit: 'manual', push: 'manual', publish: 'manual' })
    await flushPromises()
    vm.savebarSave()
    await flushPromises()
    const settingsCalls = api.mock.calls.filter(([url]) => String(url).startsWith('/api/settings/'))
    expect(JSON.stringify(settingsCalls)).not.toContain('SECRET_DRAFT')
    for (let index = 0; index < localStorage.length; index++) {
      expect(localStorage.getItem(localStorage.key(index)!)).not.toContain('SECRET_DRAFT')
    }
    expect(hasUnsavedWork()).toBe(true)
    await tab('notion')
    integration = wrapper.getComponent(IntegrationConnectionSettings)
    api.mockRejectedValueOnce(new Error('SECRET_DRAFT'))
    await integration.findAll('button')[0]!.trigger('click')
    await flushPromises()
    expect(integration.findAll('input')[2]!.element.value).toContain('SECRET_DRAFT')
    expect(integration.text()).not.toContain('SECRET_DRAFT')
    await integration.findAll('button')[0]!.trigger('click')
    await flushPromises()
    expect(hasUnsavedWork()).toBe(false)
    await tab('general')
    await tab('notion')
    expect(wrapper.getComponent(IntegrationConnectionSettings).findAll('input')[2]!.element.value).toBe('')
  })
})

it('saves and reloads native Mistral defaults without rewriting unrelated engine settings or templates', async () => {
  const { wrapper, store, tab, vm } = await setup()
  store.global.defaultModelByEngine = {
    'claude-code': 'claude-sonnet-5-5',
    codex: 'gpt-6.1-sol',
    'mistral-vibe': 'auto',
    custom: 'kept',
  }
  store.global.defaultPermissionModeByEngine = {
    'claude-code': 'plan',
    codex: 'strict',
    'mistral-vibe': 'strict',
    custom: 'plan',
  }
  const templates = useWorkspaceTemplatesStore()
  const originalTemplates = JSON.parse(JSON.stringify(templates.templates))
  vm.syncGlobalForm()
  await tab('agents')
  const native = wrapper.getComponent<typeof Field>('[data-test="mistral-default-permission"]')
  expect(native).toBeDefined()
  native!.vm.$emit('update:modelValue', 'interactive')
  await flushPromises()
  await vm.savebarSave()
  await flushPromises()
  expect(store.global.defaultModelByEngine).toEqual({
    'claude-code': 'claude-sonnet-5-5',
    codex: 'gpt-6.1-sol',
    'mistral-vibe': 'auto',
    custom: 'kept',
  })
  expect(store.global.defaultPermissionModeByEngine).toEqual({
    'claude-code': 'plan',
    codex: 'strict',
    'mistral-vibe': 'interactive',
    custom: 'plan',
  })
  vm.syncGlobalForm()
  await flushPromises()
  expect(native!.props('modelValue')).toBe('interactive')
  expect(templates.templates).toEqual(originalTemplates)
})

it('saves automatic Plan exit as an explicit global preference and restores its draft', async () => {
  const { wrapper, store, tab, vm } = await setup()
  await tab('agents')
  const toggle = wrapper.getComponent<typeof Field>('[data-test="auto-exit-plan-mode"]')
  expect(toggle.props('modelValue')).toBe(false)
  toggle.vm.$emit('update:modelValue', true)
  await flushPromises()
  expect(hasUnsavedWork()).toBe(true)
  expect(store.global.autoExitPlanMode).toBe(false)
  await vm.savebarSave()
  await flushPromises()
  expect(store.global.autoExitPlanMode).toBe(true)
  expect(hasUnsavedWork()).toBe(false)
  toggle.vm.$emit('update:modelValue', false)
  await flushPromises()
  vm.syncGlobalForm()
  await flushPromises()
  expect(toggle.props('modelValue')).toBe(true)
})

it('saves the agent workspace lifecycle switch as an explicit global preference, off by default', async () => {
  const { wrapper, store, tab, vm } = await setup()
  await tab('agents')
  const toggle = wrapper.getComponent<typeof Field>('[data-test="agent-workspace-lifecycle"]')
  expect(toggle.props('modelValue')).toBe(false)
  expect(store.global.agentWorkspaceLifecycleEnabled).toBe(false)
  toggle.vm.$emit('update:modelValue', true)
  await flushPromises()
  expect(hasUnsavedWork()).toBe(true)
  await vm.savebarSave()
  await flushPromises()
  expect(store.global.agentWorkspaceLifecycleEnabled).toBe(true)
  expect(hasUnsavedWork()).toBe(false)
})
