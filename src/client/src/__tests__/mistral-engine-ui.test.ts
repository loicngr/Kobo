import { flushPromises, mount, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import AskUserQuestionPanel from '../components/AskUserQuestionPanel.vue'
import PermissionRequestPanel from '../components/PermissionRequestPanel.vue'
import QuotaFooter from '../components/QuotaFooter.vue'
import SessionHandoffDialog from '../components/SessionHandoffDialog.vue'
import StartReviewDialog from '../components/StartReviewDialog.vue'
import { EFFORT_OPTION_DEFS_BY_ENGINE } from '../constants/efforts'
import { MODEL_OPTION_DEFS_BY_ENGINE } from '../constants/models'
import { PERMISSION_MODES_BY_ENGINE } from '../constants/permissionModes'
import en from '../i18n/en'
import CreatePage from '../pages/CreatePage.vue'
import SettingsPage from '../pages/SettingsPage.vue'
import WorkspacePage from '../pages/WorkspacePage.vue'
import { useSessionHandoffStore } from '../stores/session-handoff'
import { useSettingsStore } from '../stores/settings'
import { ALL_SPRINTS, NO_SPRINT, useSprintStore } from '../stores/sprints'
import { useWorkspaceStore, type Workspace } from '../stores/workspace'
import { useWorkspaceTemplatesStore } from '../stores/workspace-templates'
import { hasUnsavedWork } from '../utils/unsaved-guard'

const { routeQuery, routeParams, push, replace, notify } = vi.hoisted(() => ({
  routeQuery: { engine: 'mistral-vibe', from: undefined as string | undefined },
  routeParams: { id: undefined as string | undefined },
  push: vi.fn(),
  replace: vi.fn(),
  notify: vi.fn(),
}))
vi.mock('quasar', async (original) => ({
  ...(await original<typeof import('quasar')>()),
  useQuasar: () => ({ screen: { lt: { sm: false, md: false } }, notify }),
}))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: routeQuery, params: routeParams }),
  useRouter: () => ({ push, replace }),
}))
vi.mock('../composables/use-tours', () => ({ useTours: () => ({ scheduleAutoRun: vi.fn() }) }))

const stubs = Object.fromEntries(
  [
    'drawer',
    'option-group',
    'btn-dropdown',
    'slider',
    'popup-edit',
    'dialog',
    'card',
    'card-section',
    'card-actions',
    'separator',
    'input',
    'toggle',
    'select',
    'btn',
    'icon',
    'space',
    'tooltip',
    'stepper',
    'step',
    'stepper-navigation',
    'checkbox',
    'radio',
    'linear-progress',
    'menu',
    'expansion-item',
    'page',
    'avatar',
    'banner',
    'btn-toggle',
    'chip',
    'field',
    'item',
    'item-label',
    'item-section',
    'spinner-dots',
    'list',
    'badge',
    'spinner',
  ].map((tag) => [
    `q-${tag}`,
    {
      name: `Q${tag
        .split('-')
        .map((s) => s[0]!.toUpperCase() + s.slice(1))
        .join('')}`,
      props: ['modelValue', 'options', 'disable', 'label', 'loading', 'val', 'prefix', 'hint', 'rules', 'displayValue'],
      emits: ['update:modelValue', 'click'],
      template: '<div @click="$emit(\'click\')"><slot name="header" /><slot /><slot name="navigation" /></div>',
    },
  ]),
)
const global = { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })], stubs }
const workspace = {
  id: 'w',
  engine: 'mistral-vibe',
  model: 'auto',
  reasoningEffort: 'auto',
  agentPermissionMode: 'interactive',
} as Workspace
beforeEach(() => {
  push.mockClear()
  replace.mockClear()
  notify.mockClear()
  setActivePinia(createPinia())
  routeQuery.engine = 'mistral-vibe'
  routeQuery.from = undefined
  routeParams.id = undefined
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ available: false, accounts: [] })))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('offers native auto and execution-only permissions with safe settings defaults', () => {
  expect(MODEL_OPTION_DEFS_BY_ENGINE['mistral-vibe']?.map((x) => x.value)).toEqual(['auto'])
  expect(EFFORT_OPTION_DEFS_BY_ENGINE['mistral-vibe']?.map((x) => x.value)).toEqual(['auto'])
  expect(PERMISSION_MODES_BY_ENGINE['mistral-vibe']).toEqual(['interactive', 'strict', 'bypass'])
  expect(useSettingsStore().global.defaultPermissionModeByEngine['mistral-vibe']).toBe('interactive')
})

it('requires an explicit supported permission when transferring Plan to Vibe', async () => {
  const view = mount(SessionHandoffDialog, {
    props: {
      modelValue: true,
      workspace: {
        ...workspace,
        engine: 'claude-code',
        model: 'claude-sonnet-5-5',
        reasoningEffort: 'high',
        agentPermissionMode: 'plan',
      },
      sourceSessionId: 's',
      mode: 'switch',
      loading: false,
    },
    global,
  })
  const selects = view.findAllComponents({ name: 'QSelect' })
  selects[0]!.vm.$emit('update:modelValue', 'mistral-vibe')
  await view.vm.$nextTick()
  expect(selects[1]!.props('modelValue')).toBe('auto')
  expect(selects[2]!.props('modelValue')).toBe('auto')
  expect(selects[3]!.props('modelValue')).toBe('plan')
  expect(view.findAllComponents({ name: 'QBtn' }).at(-1)!.props('disable')).toBe(true)
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')).toBeUndefined()
  selects[3]!.vm.$emit('update:modelValue', 'interactive')
  await view.vm.$nextTick()
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    target: { engine: 'mistral-vibe', agentPermissionMode: 'interactive' },
  })
  view.unmount()
})

it('transfers a Vibe source with existing history and without generating a summary', async () => {
  const view = mount(SessionHandoffDialog, {
    props: { modelValue: true, workspace, sourceSessionId: 's', mode: 'fresh', loading: false },
    global,
  })
  expect(view.findComponent({ name: 'QToggle' }).props()).toMatchObject({ modelValue: false, disable: true })
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({ generateSummary: false, sourceSessionId: 's' })
  view.unmount()
})

it.each(['immediate', 'auto-loop'] as const)('keeps Vibe selectable for a native review (%s)', async (mode) => {
  const view = mount(StartReviewDialog, {
    props: { modelValue: true, workspace, loading: false, canReturnToSession: false, mode },
    global,
  })
  const engines = view.findComponent({ name: 'QSelect' })
  expect(engines.props('options').map((x: { value: string }) => x.value)).toEqual([
    'claude-code',
    'codex',
    'mistral-vibe',
  ])
  expect(engines.props('modelValue')).toBe('mistral-vibe')
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    engine: 'mistral-vibe',
    newSession: true,
    agentPermissionMode: 'interactive',
  })
  view.unmount()
})

it('does not discover accounts for a viewed Vibe session in a Claude workspace', async () => {
  const store = useWorkspaceStore()
  store.workspaces = [{ ...workspace, engine: 'claude-code' }]
  store.selectedWorkspaceId = 'w'
  store.sessions = [{ id: 's', workspaceId: 'w', engine: 'mistral-vibe' } as never]
  store.selectedSessionId = 's'
  const view = mount(QuotaFooter, { global })
  await flushPromises()
  expect(view.find('[data-action="usage-menu"]').exists()).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  view.unmount()
})

it('disables remembered operations when Vibe metadata is missing', () => {
  const store = useWorkspaceStore()
  store.workspaces = [workspace]
  store.selectedWorkspaceId = 'w'
  vi.spyOn(store, 'peekPending').mockReturnValue({
    kind: 'permission',
    toolCallId: 't',
    toolName: 'bash',
    toolInput: { rawInput: {} },
  } as never)
  const view = mount(PermissionRequestPanel, { props: { workspaceId: 'w' }, global })
  expect(
    view
      .findAllComponents({ name: 'QBtn' })
      .find((x) => x.props('label') === en['permissionRequest.allowOperation'])
      ?.props('disable'),
  ).toBe(true)
  view.unmount()
})

it('renders native text and sends comma-bearing choices as typed selections', async () => {
  const store = useWorkspaceStore()
  vi.spyOn(store, 'peekPending').mockReturnValue({
    kind: 'question',
    toolCallId: 't',
    input: {
      questions: [
        { id: 'text', question: 'Text', freeText: true, options: [], isOther: false, required: true, minLength: 0 },
        {
          id: 'choices',
          question: 'Choices',
          multiSelect: true,
          options: [{ label: 'One, Two' }, { label: 'Three' }],
          isOther: false,
          required: true,
          minItems: 1,
        },
        { id: 'optional', question: 'Optional', freeText: true, options: [], isOther: false, required: false },
      ],
    },
  } as never)
  const submit = vi.spyOn(store, 'submitDeferredAnswer').mockResolvedValue()
  const view = mount(AskUserQuestionPanel, { props: { workspaceId: 'w' }, global })
  expect(view.findAllComponents({ name: 'QInput' })).toHaveLength(2)
  expect(view.findAllComponents({ name: 'QRadio' })).toHaveLength(0)
  view.findAllComponents({ name: 'QCheckbox' })[0]!.vm.$emit('update:modelValue', ['One, Two', 'Three'])
  await view.vm.$nextTick()
  // The optional field is last; advancing must allow the legally empty required string.
  const next = () =>
    view.findAllComponents({ name: 'QBtn' }).find((x) => x.props('label') === en['askUserQuestion.next'])!
  expect(next().props('disable')).toBe(false)
  await next().trigger('click')
  await next().trigger('click')
  await view
    .findAllComponents({ name: 'QBtn' })
    .find((x) => x.props('label') === en['askUserQuestion.submit'])!
    .trigger('click')
  await flushPromises()
  expect(submit).toHaveBeenCalledWith(
    'w',
    { text: '', choices: 'One, Two, Three' },
    't',
    false,
    undefined,
    {
      choices: ['One, Two', 'Three'],
    },
    undefined,
  )
  view.unmount()
})

async function setupCreatePage(
  engine = 'mistral-vibe',
  permission?: string,
  discovery?: () => Promise<Response>,
  realSelect = false,
) {
  routeQuery.engine = engine
  const settings = useSettingsStore()
  settings.loaded = true
  settings.global.defaultPermissionModeByEngine = {
    'claude-code': 'plan',
    codex: 'plan',
    ...(permission ? { 'mistral-vibe': permission } : {}),
  }
  vi.spyOn(settings, 'fetchSettings').mockResolvedValue()
  vi.spyOn(useWorkspaceTemplatesStore(), 'fetchTemplates').mockResolvedValue()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.startsWith('/api/engines/mistral-vibe/options') && discovery
        ? discovery()
        : Response.json(
            url === '/api/engines'
              ? [
                  { id: 'claude-code', displayName: 'Claude Code' },
                  { id: 'codex', displayName: 'Codex' },
                  { id: 'mistral-vibe', displayName: 'Mistral Vibe' },
                ]
              : url === '/api/sprints'
                ? { sprints: [] }
                : [],
          ),
    ),
  )
  const quasar = realSelect ? await vi.importActual<typeof import('quasar')>('quasar/dist/quasar.client.js') : null
  const view = shallowMount(CreatePage, {
    attachTo: realSelect ? document.body : undefined,
    global: {
      ...global,
      ...(quasar && { plugins: [...global.plugins, quasar.Quasar], components: { QSelect: quasar.QSelect } }),
      stubs: { ...stubs, ...(quasar && { 'q-select': false, 'q-menu': false }), AutoLoopFinalReviewSettings: false },
      renderStubDefaultSlot: true,
      directives: { ripple: {}, 'close-popup': {} },
    },
  })
  await flushPromises()
  return view
}

it.each([
  ['工房 🧪', '', /^feature\/task-\d+$/],
  ['Équipe été', '', /^feature\/equipe-ete$/],
  [
    '',
    `https://www.notion.so/team/TK-88-R%C3%A9sum%C3%A9-${'a'.repeat(32)}?source=copy_link#section`,
    /^feature\/TK-88--resume$/,
  ],
] as const)('submits the previewed branch for %s %s', async (workspaceName, notionUrl, expected) => {
  const view = await setupCreatePage('codex')
  const create = vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockResolvedValue(workspace)
  const vm = view.vm as unknown as {
    projectPath: string
    branch: string
    workspaceName: string
    useNotion: boolean
    notionUrl: string
    description: string
    workingBranchPreview: string
    handleCreate(): Promise<void>
  }
  vm.projectPath = '/demo'
  await view.vm.$nextTick()
  vm.branch = 'main'
  vm.workspaceName = workspaceName
  vm.useNotion = !!notionUrl
  vm.notionUrl = notionUrl
  vm.description = 'Make a new workspace'
  const preview = vm.workingBranchPreview
  expect(preview).toMatch(expected)
  await vm.handleCreate()
  expect(create.mock.calls[0]?.[0].workingBranch).toBe(preview)
  expect(push).not.toHaveBeenCalled()
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'positive',
      actions: [expect.objectContaining({ color: 'kobo-ink', handler: expect.any(Function) })],
    }),
  )
  expect(vm.workspaceName).toBe('')
  expect(vm.description).toBe('')
  expect(vm.projectPath).toBe('/demo')
  expect(hasUnsavedWork()).toBe(false)
  vm.description = 'Next mission'
  expect(hasUnsavedWork()).toBe(true)
  view.unmount()
})

it('retains a new draft entered while the previous creation is pending', async () => {
  const view = await setupCreatePage('codex')
  const vm = view.vm as unknown as {
    projectPath: string
    branch: string
    description: string
    handleCreate(): Promise<void>
  }
  const pending = Promise.withResolvers<Workspace>()
  vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockReturnValue(pending.promise)
  vm.projectPath = '/demo'
  await view.vm.$nextTick()
  vm.branch = 'main'
  vm.description = 'First mission'
  const create = vm.handleCreate()
  expect(hasUnsavedWork()).toBe(false)
  vm.description = 'Second mission'
  vm.projectPath = '/second'
  expect(hasUnsavedWork()).toBe(true)
  pending.resolve(workspace)
  await create
  expect(vm.description).toBe('Second mission')
  expect(JSON.parse(localStorage.getItem('kobo:create-page-prefs')!).projectPath).toBe('/demo')
  expect(hasUnsavedWork()).toBe(true)
  expect(push).not.toHaveBeenCalled()
  view.unmount()
})

interface PendingCreateForm {
  projectPath: string
  description: string
  branch: string
  agentPermissionMode: string
  workflowPolicy: Record<string, string>
  handleCreate(): Promise<void>
  applyDuplicateFromQuery(): Promise<void>
}

it('resets the submitted permissions and Git overrides for the next mission, even with a new draft', async () => {
  useSettingsStore().projects = [{ path: '/demo', agentPermissionMode: 'plan', defaultSourceBranch: 'main' }] as never
  const view = await setupCreatePage('codex')
  const vm = view.vm as unknown as PendingCreateForm
  const pending = Promise.withResolvers<Workspace>()
  const create = vi
    .spyOn(useWorkspaceStore(), 'createWorkspace')
    .mockResolvedValue(workspace)
    .mockReturnValueOnce(pending.promise)
  vm.projectPath = '/demo'
  await view.vm.$nextTick()
  vm.agentPermissionMode = 'bypass'
  vm.workflowPolicy = { push: 'automatic', publish: 'automatic' }
  vm.description = 'First mission'
  const first = vm.handleCreate()
  vm.description = 'Second mission'
  pending.resolve(workspace)
  await first
  await vm.handleCreate()
  expect(create.mock.calls[0]?.[0]).toMatchObject({
    agentPermissionMode: 'bypass',
    workflowPolicy: { push: 'automatic' },
  })
  expect(create.mock.calls[1]?.[0]).toMatchObject({ description: 'Second mission', agentPermissionMode: 'plan' })
  expect(create.mock.calls[1]?.[0].workflowPolicy).toEqual({})
  view.unmount()
})

it('preserves new permission and workflow choices made during creation', async () => {
  const view = await setupCreatePage('codex')
  const vm = view.vm as unknown as PendingCreateForm
  const pending = Promise.withResolvers<Workspace>()
  vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockReturnValueOnce(pending.promise)
  vm.projectPath = '/demo'
  await view.vm.$nextTick()
  vm.branch = 'main'
  vm.description = 'First mission'
  vm.workflowPolicy = { push: 'automatic' }
  const first = vm.handleCreate()
  vm.agentPermissionMode = 'strict'
  vm.workflowPolicy = { push: 'automatic', commit: 'manual' }
  pending.resolve(workspace)
  await first
  expect(vm.agentPermissionMode).toBe('strict')
  expect(vm.workflowPolicy).toEqual({ commit: 'manual' })
  view.unmount()
})

it.each(['project', 'preset', 'toggle'])(
  'keeps restrictions explicitly reselected during creation via %s',
  async (via) => {
    useSettingsStore().projects = ['/a', '/b'].map((path) => ({
      path,
      defaultSourceBranch: 'main',
      agentPermissionMode: 'bypass',
    })) as never
    const view = await setupCreatePage('codex')
    const vm = view.vm as unknown as PendingCreateForm
    const pending = Promise.withResolvers<Workspace>()
    vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockReturnValueOnce(pending.promise)
    vm.projectPath = '/a'
    await view.vm.$nextTick()
    vm.agentPermissionMode = 'plan'
    vm.workflowPolicy = { push: 'manual' }
    vm.description = 'First mission'
    const first = vm.handleCreate()
    if (via === 'preset') {
      useWorkspaceStore().workspaces = [workspace]
      routeQuery.from = workspace.id
      vi.mocked(fetch).mockResolvedValueOnce(
        Response.json({ preset: { agentPermissionMode: 'plan', description: 'Second mission' } }),
      )
      await vm.applyDuplicateFromQuery()
    } else {
      if (via === 'project') {
        vm.projectPath = '/b'
        await view.vm.$nextTick()
      } else {
        vm.agentPermissionMode = 'bypass'
        vm.workflowPolicy = {}
      }
      expect(vm.agentPermissionMode).toBe('bypass')
      expect(vm.workflowPolicy).toEqual({})
      vm.agentPermissionMode = 'plan'
      vm.workflowPolicy = { push: 'manual' }
    }
    pending.resolve(workspace)
    await first
    expect(vm.agentPermissionMode).toBe('plan')
    expect(vm.workflowPolicy).toEqual(via === 'preset' ? {} : { push: 'manual' })
    view.unmount()
  },
)

it.each(['after', 'before', 'same source again'])(
  'does not consume a newer duplicate link requested %s submission',
  async (timing) => {
    const view = await setupCreatePage('codex')
    const vm = view.vm as unknown as PendingCreateForm
    const pending = Promise.withResolvers<Workspace>()
    const preset = Promise.withResolvers<Response>()
    useWorkspaceStore().workspaces = [workspace]
    vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockReturnValueOnce(pending.promise)
    vm.projectPath = '/demo'
    await view.vm.$nextTick()
    vm.branch = 'main'
    vm.description = 'First mission'
    if (timing === 'same source again') {
      routeQuery.from = workspace.id
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ preset: { description: 'Source' } }))
      await vm.applyDuplicateFromQuery()
    }
    const submitted = timing === 'before' ? null : vm.handleCreate()
    if (timing === 'same source again') {
      routeQuery.from = undefined
      await vm.applyDuplicateFromQuery()
    }
    routeQuery.from = workspace.id
    vi.mocked(fetch).mockReturnValueOnce(preset.promise)
    const duplicate = vm.applyDuplicateFromQuery()
    const first = submitted ?? vm.handleCreate()
    pending.resolve(workspace)
    await first
    preset.resolve(Response.json({ preset: { description: 'Duplicate' } }))
    await duplicate
    expect(useWorkspaceStore().createWorkspace).toHaveBeenCalledOnce()
    expect(replace).not.toHaveBeenCalled()
    expect(vm.description).toBe('Duplicate')
    view.unmount()
  },
)

it('keeps the last duplicate, consumes the source URL and warns when setup failed', async () => {
  const view = await setupCreatePage('codex')
  const vm = view.vm as unknown as {
    applyDuplicateFromQuery(): Promise<void>
    handleCreate(): Promise<void>
    workspaceName: string
    projectPath: string
    branch: string
    description: string
  }
  useWorkspaceStore().workspaces = [workspace, { ...workspace, id: 'later', name: 'Latest' }]
  const read = Promise.withResolvers<Response>()
  vi.mocked(fetch)
    .mockReturnValueOnce(read.promise)
    .mockResolvedValueOnce(Response.json({ preset: { description: 'Second' } }))
  routeQuery.from = 'w'
  const first = vm.applyDuplicateFromQuery()
  routeQuery.from = 'later'
  await vm.applyDuplicateFromQuery()
  read.resolve(Response.json({ preset: { description: 'First' } }))
  await first
  expect(vm.workspaceName).toContain('Latest')
  expect(vm.description).toBe('Second')
  vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockResolvedValue({ ...workspace, status: 'error' })
  vm.projectPath = '/demo'
  await view.vm.$nextTick()
  vm.branch = 'main'
  await vm.handleCreate()
  expect(replace).toHaveBeenCalledWith({ query: { engine: 'codex', from: undefined } })
  expect(push).not.toHaveBeenCalled()
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'warning',
      message: expect.stringContaining(en['tools.setupScriptFailed']),
      actions: [expect.objectContaining({ handler: expect.any(Function) })],
    }),
  )
  view.unmount()
})

it('creates without sprint controls, catalogue or assignments while sprints are disabled', async () => {
  useSettingsStore().global.sprintsEnabled = false
  useSprintStore().active = 'remembered'
  const view = await setupCreatePage('codex')
  const create = vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockResolvedValue(workspace)
  const vm = view.vm as unknown as {
    projectPath: string
    branch: string
    description: string
    handleCreate(): Promise<void>
  }
  const select = () => view.findAllComponents({ name: 'QSelect' }).find((x) => x.props('label') === en['sprints.label'])
  expect(select()).toBeUndefined()
  expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/sprints')).toBe(false)
  vm.projectPath = '/demo'
  await view.vm.$nextTick()
  vm.branch = 'main'
  vm.description = 'Mission'
  await vm.handleCreate()
  expect(create).toHaveBeenCalledOnce()
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty('sprintId')
  useSettingsStore().global.sprintsEnabled = true
  await flushPromises()
  expect(select()).toBeDefined()
  view.unmount()
})

it.each([
  ['Enter', 13],
  ['Tab', 9],
] as const)('keeps a typed project path after %s and blur on the real selector', async (key, keyCode) => {
  useSettingsStore().projects = [{ path: '/known/project', defaultSourceBranch: 'known-main' }] as never
  const view = await setupCreatePage('codex', undefined, undefined, true)
  try {
    const field = view
      .findAllComponents({ name: 'QSelect' })
      .find((select) => select.props('label') === en['createPage.projectLabel'])!
    const input = field.get('input')
    input.element.focus()
    await input.setValue('/custom/project')
    await flushPromises()
    await input.trigger('keydown', { key, keyCode })
    input.element.blur()
    await vi.waitFor(() => expect(field.emitted('blur')).toBeDefined())
    expect(field.props('modelValue')).toBe('/custom/project')
    expect(input.element.value).toBe('/custom/project')
  } finally {
    view.unmount()
  }
})

it('preserves the selected repository when Quasar fills a shared display name', async () => {
  const view = await setupCreatePage('codex')
  useSettingsStore().projects = [
    { path: '/first/repo', displayName: 'Demo' },
    { path: '/second/repo', displayName: 'Demo' },
  ] as never
  const vm = view.vm as unknown as { projectPath: string; onProjectPathInput(label: string): void }
  vm.projectPath = '/second/repo'
  vm.onProjectPathInput('Demo')
  expect(vm.projectPath).toBe('/second/repo')
  vm.onProjectPathInput('/custom/repo')
  expect(vm.projectPath).toBe('/custom/repo')
  view.unmount()
})

it('keeps the restored project model when the engine list finishes loading', async () => {
  const settings = useSettingsStore()
  settings.projects = [{ path: '/demo', defaultModel: 'claude-sonnet-5-6' }] as never
  settings.global.defaultModelByEngine['claude-code'] = 'claude-opus-5-6'
  localStorage.setItem('kobo:create-page-prefs', JSON.stringify({ projectPath: '/demo' }))
  const view = await setupCreatePage('claude-code')
  try {
    const vm = view.vm as unknown as { projectPath: string; model: string }
    expect(vm.projectPath).toBe('/demo')
    expect(vm.model).toBe('claude-sonnet-5-6')
  } finally {
    view.unmount()
    localStorage.removeItem('kobo:create-page-prefs')
  }
})

it('shares the drawer catalogue and clears a deleted sprint from the form', async () => {
  const sprints = useSprintStore()
  sprints.active = 's1'
  const view = await setupCreatePage('codex')
  try {
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/sprints')).toBe(false)
    expect((view.vm as unknown as { sprintId: string }).sprintId).toBe('s1')
    sprints.loaded = true
    await view.vm.$nextTick()
    expect((view.vm as unknown as { sprintId: string | null }).sprintId).toBeNull()
  } finally {
    view.unmount()
  }
})

it('drops previous project defaults immediately and ignores late Git and PR results', async () => {
  const view = await setupCreatePage('codex')
  const vm = view.vm as unknown as {
    projectPath: string
    branch: string | null
    branches: string[]
    agentPermissionMode: string
    canImportFromPr: boolean
    applyPresetToForm(preset: { projectPath: string; sourceBranch: string; agentPermissionMode: string }): Promise<void>
  }
  useSettingsStore().projects = [{ path: '/first', defaultSourceBranch: 'main' }, { path: '/second' }] as never
  vi.useFakeTimers()
  try {
    const pending = Promise.withResolvers<void>()
    vi.mocked(fetch).mockImplementation(async (path) => {
      if (String(path).includes('%2Ffirst')) await pending.promise
      return String(path).startsWith('/api/pull-requests')
        ? new Response(null, { status: String(path).includes('%2Ffirst') ? 200 : 403 })
        : Response.json({ local: [String(path).includes('%2Ffirst') ? 'main' : 'develop'] })
    })
    vm.projectPath = '/first'
    await view.vm.$nextTick()
    await vi.advanceTimersByTimeAsync(500)
    expect(vm.branch).toBe('main')
    vm.agentPermissionMode = 'strict'
    vm.projectPath = '/second'
    await view.vm.$nextTick()
    expect(vm.agentPermissionMode).toBe('plan')
    expect(vm.branch).toBeNull()
    pending.resolve()
    await vi.advanceTimersByTimeAsync(1)
    expect(vm.branches).toEqual([])
    expect(vm.canImportFromPr).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(vm.branch).toBe('develop')
    await vm.applyPresetToForm({ projectPath: '/first', sourceBranch: 'release', agentPermissionMode: 'strict' })
    await vi.advanceTimersByTimeAsync(500)
    expect(vm.branch).toBe('release')
    expect(vm.agentPermissionMode).toBe('strict')
    expect(vm.canImportFromPr).toBe(true)
    vm.projectPath = '/second'
    await view.vm.$nextTick()
    expect(vm.canImportFromPr).toBe(false)
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it('creates a visibly interactive Vibe workspace from setup and preserves native presets', async () => {
  const view = await setupCreatePage()
  await flushPromises()
  const selects = () => view.findAllComponents({ name: 'QSelect' })
  const selected = (label: string) => selects().find((x) => x.props('label') === label)!
  expect(selected(en['engine.select']).props('modelValue')).toBe('mistral-vibe')
  expect(selected(en['agentPermissionMode.label']).props('modelValue')).toBe('interactive')
  expect(
    selected(en['engine.model'])
      .props('options')
      .map((x: { value: string }) => x.value),
  ).toEqual(['auto'])
  const vm = view.vm as unknown as { applyPresetToForm(preset: Record<string, unknown>): Promise<void> }
  await vm.applyPresetToForm({ engine: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' })
  await vm.applyPresetToForm({
    engine: 'mistral-vibe',
    model: 'auto',
    reasoningEffort: 'auto',
    agentPermissionMode: 'strict',
  })
  expect(selected(en['engine.select']).props('modelValue')).toBe('mistral-vibe')
  expect(selected(en['agentPermissionMode.label']).props('modelValue')).toBe('strict')
  expect(selected(en['engine.model']).props('modelValue')).toBe('auto')
  view.unmount()
})

it('omits untouched optional native fields and accepts explicit empty arrays', async () => {
  const store = useWorkspaceStore()
  vi.spyOn(store, 'peekPending').mockReturnValue({
    kind: 'question',
    toolCallId: 't',
    input: {
      questions: [
        {
          id: 'choices',
          question: 'Choices',
          multiSelect: true,
          options: [{ label: 'Three' }],
          isOther: false,
          required: false,
          minItems: 0,
        },
      ],
    },
  } as never)
  const submit = vi.spyOn(store, 'submitDeferredAnswer').mockResolvedValue()
  const view = mount(AskUserQuestionPanel, { props: { workspaceId: 'w' }, global })
  const button = () =>
    view.findAllComponents({ name: 'QBtn' }).find((x) => x.props('label') === en['askUserQuestion.submit'])!
  expect(button().props('disable')).toBe(false)
  await button().trigger('click')
  await flushPromises()
  expect(submit).toHaveBeenLastCalledWith('w', {}, 't', false, undefined, undefined, undefined)
  view.findComponent({ name: 'QCheckbox' }).vm.$emit('update:modelValue', [])
  await view.vm.$nextTick()
  await button().trigger('click')
  await flushPromises()
  expect(submit).toHaveBeenLastCalledWith('w', { choices: '' }, 't', false, undefined, { choices: [] }, undefined)
  view.unmount()
})

it('validates native text bounds and never treats a native value as synthetic Other', async () => {
  const store = useWorkspaceStore()
  vi.spyOn(store, 'peekPending').mockReturnValue({
    kind: 'question',
    toolCallId: 't',
    input: {
      questions: [
        {
          id: 'text',
          question: 'Text',
          freeText: true,
          options: [],
          isOther: false,
          required: true,
          minLength: 2,
          maxLength: 3,
        },
        { id: 'enum', question: 'Enum', options: [{ label: '__KOBO_OTHER__' }], isOther: false, required: true },
      ],
    },
  } as never)
  const submit = vi.spyOn(store, 'submitDeferredAnswer').mockResolvedValue()
  const view = mount(AskUserQuestionPanel, { props: { workspaceId: 'w' }, global })
  const next = () =>
    view.findAllComponents({ name: 'QBtn' }).find((x) => x.props('label') === en['askUserQuestion.next'])!
  expect(next().props('disable')).toBe(true)
  view.findComponent({ name: 'QInput' }).vm.$emit('update:modelValue', 'abcd')
  await view.vm.$nextTick()
  expect(next().props('disable')).toBe(true)
  view.findComponent({ name: 'QInput' }).vm.$emit('update:modelValue', 'abc')
  await view.vm.$nextTick()
  expect(next().props('disable')).toBe(false)
  await next().trigger('click')
  view.findComponent({ name: 'QRadio' }).vm.$emit('update:modelValue', '__KOBO_OTHER__')
  await view.vm.$nextTick()
  expect(view.findAllComponents({ name: 'QInput' })).toHaveLength(1)
  await view
    .findAllComponents({ name: 'QBtn' })
    .find((x) => x.props('label') === en['askUserQuestion.submit'])!
    .trigger('click')
  await flushPromises()
  expect(submit).toHaveBeenCalledWith(
    'w',
    { text: 'abc', enum: '__KOBO_OTHER__' },
    't',
    false,
    undefined,
    undefined,
    undefined,
  )
  view.unmount()
})

it('labels current and historical Mistral sessions without a Claude fallback', async () => {
  routeParams.id = 'w'
  const store = useWorkspaceStore()
  store.workspaces = [{ ...workspace, name: 'Vibe workspace', status: 'idle' }]
  store.selectedWorkspaceId = 'w'
  store.sessions = [
    { id: 'current', workspaceId: 'w', engine: 'mistral-vibe', startedAt: new Date().toISOString(), status: 'running' },
    { id: 'old', workspaceId: 'w', engine: 'mistral-vibe', startedAt: new Date().toISOString(), status: 'completed' },
    { id: 'claude', workspaceId: 'w', engine: 'claude-code', startedAt: new Date().toISOString(), status: 'completed' },
  ] as never
  store.selectedSessionId = 'current'
  vi.spyOn(store, 'fetchPendingWakeup').mockResolvedValue()
  vi.spyOn(useSessionHandoffStore(), 'refresh').mockResolvedValue()
  const view = shallowMount(WorkspacePage, {
    global: { ...global, renderStubDefaultSlot: true, directives: { 'close-popup': {} } },
  })
  await flushPromises()
  expect(view.text()).toContain('Mistral Vibe')
  const vm = view.vm as unknown as { sessionOptions: Array<{ value: string; caption: string }> }
  expect(vm.sessionOptions.find((x) => x.value === 'current')?.caption).toContain('Mistral Vibe')
  expect(vm.sessionOptions.find((x) => x.value === 'old')?.caption).toContain('Mistral Vibe')
  expect(vm.sessionOptions.find((x) => x.value === 'claude')?.caption).toContain('Claude Code')
  view.unmount()
})

it('uses historical Claude accounts in a Vibe workspace, then hides them on return to Vibe', async () => {
  const store = useWorkspaceStore()
  store.workspaces = [workspace]
  store.selectedWorkspaceId = 'w'
  store.sessions = [
    { id: 'claude', workspaceId: 'w', engine: 'claude-code' },
    { id: 'vibe', workspaceId: 'w', engine: 'mistral-vibe' },
  ] as never
  const view = mount(QuotaFooter, { global })
  await flushPromises()
  expect(fetch).not.toHaveBeenCalled()
  store.selectedSessionId = 'claude'
  await flushPromises()
  expect(fetch).toHaveBeenCalledWith('/api/usage/claude-code/accounts', expect.any(Object))
  expect(view.find('[data-action="usage-menu"]').exists()).toBe(true)
  const calls = vi.mocked(fetch).mock.calls.length
  store.selectedSessionId = 'vibe'
  await flushPromises()
  expect(view.find('[data-action="usage-menu"]').exists()).toBe(false)
  expect(vi.mocked(fetch).mock.calls).toHaveLength(calls)
  view.unmount()
})

it('accepts an explicitly selected empty native enum value', async () => {
  const store = useWorkspaceStore()
  vi.spyOn(store, 'peekPending').mockReturnValue({
    kind: 'question',
    toolCallId: 't',
    input: {
      questions: [
        {
          id: '__proto__',
          question: 'Value',
          options: [{ label: '' }, { label: 'filled' }],
          isOther: false,
          required: true,
          minLength: 0,
        },
      ],
    },
  } as never)
  const submit = vi.spyOn(store, 'submitDeferredAnswer').mockResolvedValue()
  const view = mount(AskUserQuestionPanel, { props: { workspaceId: 'w' }, global })
  const button = () =>
    view.findAllComponents({ name: 'QBtn' }).find((x) => x.props('label') === en['askUserQuestion.submit'])!
  expect(button().props('disable')).toBe(true)
  view.findAllComponents({ name: 'QRadio' })[0]!.vm.$emit('update:modelValue', '')
  await view.vm.$nextTick()
  expect(button().props('disable')).toBe(false)
  await button().trigger('click')
  await flushPromises()
  expect(submit).toHaveBeenCalledWith(
    'w',
    Object.fromEntries([['__proto__', '']]),
    't',
    false,
    undefined,
    undefined,
    undefined,
  )
  view.unmount()
})

it.each(['interactive', 'bypass'])(
  'preserves an explicit Plan when switching to Vibe with a %s global default',
  async (mode) => {
    const view = await setupCreatePage('claude-code')
    useSettingsStore().global.defaultPermissionModeByEngine['mistral-vibe'] = mode
    const select = (label: string) =>
      view.findAllComponents({ name: 'QSelect' }).find((x) => x.props('label') === label)!
    select(en['agentPermissionMode.label']).vm.$emit('update:modelValue', 'plan')
    await view.vm.$nextTick()
    select(en['engine.select']).vm.$emit('update:modelValue', 'mistral-vibe')
    await view.vm.$nextTick()
    await assertPlanBlocksCreation(view)
    select(en['agentPermissionMode.label']).vm.$emit('update:modelValue', 'interactive')
    await view.vm.$nextTick()
    expect(
      view
        .findAllComponents({ name: 'QBtn' })
        .find((x) => x.props('label') === en['createPage.createWorkspace'])!
        .props('disable'),
    ).toBe(false)
    view.unmount()
  },
)

it.each([{ engine: 'mistral-vibe', agentPermissionMode: 'plan' }, { engine: 'mistral-vibe' }])(
  'preserves explicit or inherited Plan from the native preset %j',
  async (preset) => {
    const view = await setupCreatePage('claude-code')
    const permission = view
      .findAllComponents({ name: 'QSelect' })
      .find((x) => x.props('label') === en['agentPermissionMode.label'])!
    permission.vm.$emit('update:modelValue', 'plan')
    await view.vm.$nextTick()
    const vm = view.vm as unknown as { applyPresetToForm(value: Record<string, unknown>): Promise<void> }
    await vm.applyPresetToForm(preset)
    await assertPlanBlocksCreation(view)
    permission.vm.$emit('update:modelValue', 'strict')
    await view.vm.$nextTick()
    expect(
      view
        .findAllComponents({ name: 'QBtn' })
        .find((x) => x.props('label') === en['createPage.createWorkspace'])!
        .props('disable'),
    ).toBe(false)
    view.unmount()
  },
)

async function assertPlanBlocksCreation(view: ReturnType<typeof shallowMount>) {
  const permission = view
    .findAllComponents({ name: 'QSelect' })
    .find((x) => x.props('label') === en['agentPermissionMode.label'])!
  expect(permission.props('modelValue')).toBeNull()
  expect(permission.props('hint')).toBe(en['createPage.chooseNativePermissionMode'])
  expect(permission.props('displayValue')).toBeUndefined()
  expect(permission.props('rules')[0]()).toBe(en['createPage.chooseNativePermissionMode'])
  expect(permission.props('options').map((option: { value: string }) => option.value)).toEqual([
    'interactive',
    'strict',
    'bypass',
  ])
  expect(view.find('.agent-summary').exists()).toBe(true)
  expect(
    view
      .get('.agent-summary')
      .findAllComponents({ name: 'QChip' })
      .some((chip: { text(): string }) => chip.text() === en['agentPermissionMode.plan']),
  ).toBe(false)
  expect(
    view
      .findAllComponents({ name: 'QBtn' })
      .find((x) => x.props('label') === en['createPage.createWorkspace'])!
      .props('disable'),
  ).toBe(true)
  const create = vi.spyOn(useWorkspaceStore(), 'createWorkspace').mockResolvedValue(workspace)
  const vm = view.vm as unknown as {
    agentPermissionMode: string
    projectPath: string
    branch: string
    description: string
    validate(): unknown
    handleCreate(): Promise<void>
    applyProjectDefaults(path: string): void
  }
  expect(vm.agentPermissionMode).toBe('plan')
  vm.projectPath = '/demo'
  vm.branch = 'main'
  vm.description = 'Keep the plan read only'
  vm.applyProjectDefaults('/demo')
  expect(permission.props('modelValue')).toBeNull()
  expect(vm.validate()).toBeNull()
  await vm.handleCreate()
  expect(create).not.toHaveBeenCalled()
}

it('preserves a global Plan on direct Mistral creation until an explicit native choice', async () => {
  const view = await setupCreatePage('mistral-vibe', 'plan')
  await assertPlanBlocksCreation(view)
  const permission = view
    .findAllComponents({ name: 'QSelect' })
    .find((x) => x.props('label') === en['agentPermissionMode.label'])!
  permission.vm.$emit('update:modelValue', 'interactive')
  await view.vm.$nextTick()
  expect(permission.props('modelValue')).toBe('interactive')
  view.unmount()
})

it('inherits project Plan from a fresh Mistral creation', async () => {
  const view = await setupCreatePage()
  useSettingsStore().projects = [{ path: '/demo', agentPermissionMode: 'plan' } as never]
  const vm = view.vm as unknown as { applyProjectDefaults(path: string): void }
  vm.applyProjectDefaults('/demo')
  await view.vm.$nextTick()
  await assertPlanBlocksCreation(view)
  view.unmount()
})

it.each(['unknown', 'toString', '__proto__'])('falls back for unknown engine query %s', async (engine) => {
  const view = await setupCreatePage(engine)
  expect(
    view
      .findAllComponents({ name: 'QSelect' })
      .find((x) => x.props('label') === en['engine.select'])!
      .props('modelValue'),
  ).toBe('claude-code')
  view.unmount()
})

it('preserves stored Mistral Plan when saving unrelated settings, then saves an explicit native choice', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([])),
  )
  vi.spyOn(useWorkspaceTemplatesStore(), 'fetchTemplates').mockResolvedValue()
  const settings = useSettingsStore()
  settings.loaded = true
  settings.global.defaultPermissionModeByEngine['mistral-vibe'] = 'plan'
  settings.global.defaultModelByEngine['mistral-vibe'] = 'saved-native-alias'
  vi.spyOn(settings, 'fetchSettings').mockResolvedValue()
  vi.spyOn(settings, 'fetchActiveMcpServers').mockResolvedValue()
  vi.spyOn(settings, 'fetchGlobalDefaults').mockResolvedValue({} as never)
  vi.spyOn(settings, 'fetchVoiceModels').mockResolvedValue()
  vi.spyOn(settings, 'fetchVoiceRuntime').mockResolvedValue()
  const save = vi.spyOn(settings, 'updateGlobal').mockResolvedValue()
  const view = shallowMount(SettingsPage, { global: { ...global, directives: { ripple: {}, 'close-popup': {} } } })
  await flushPromises()
  const vm = view.vm as unknown as {
    globalMistralPermissionMode: string
    globalEditorCommand: string
    saveGlobal(): Promise<void>
  }
  expect(vm.globalMistralPermissionMode).toBe('plan')
  vm.globalEditorCommand = 'editor --wait'
  await vm.saveGlobal()
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      defaultModelByEngine: expect.objectContaining({ 'mistral-vibe': 'saved-native-alias' }),
      defaultPermissionModeByEngine: expect.objectContaining({ 'mistral-vibe': 'plan' }),
    }),
  )
  vm.globalMistralPermissionMode = 'strict'
  await vm.saveGlobal()
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({ defaultPermissionModeByEngine: expect.objectContaining({ 'mistral-vibe': 'strict' }) }),
  )
  view.unmount()
})

it.each(['claude-code', 'codex'])('keeps Plan visible and supported for %s creation', async (engine) => {
  const view = await setupCreatePage(engine)
  const permission = view
    .findAllComponents({ name: 'QSelect' })
    .find((x) => x.props('label') === en['agentPermissionMode.label'])!
  expect(permission.props('modelValue')).toBe('plan')
  expect(
    view
      .get('.agent-summary')
      .findAllComponents({ name: 'QChip' })
      .some((chip: { text(): string }) => chip.text() === en['agentPermissionMode.plan']),
  ).toBe(true)
  expect(
    view
      .findAllComponents({ name: 'QBtn' })
      .find((x) => x.props('label') === en['createPage.createWorkspace'])!
      .props('disable'),
  ).toBe(false)
  view.unmount()
})

it('preserves native presets and independent brainstorm thinking choices', async () => {
  const view = await setupCreatePage()
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://localhost')
    const model = url.searchParams.get('model') ?? 'iteration'
    const values = model === 'brainstorm' ? ['off', 'max'] : ['off', 'high']
    return Response.json({
      model: {
        currentValue: model,
        options: ['iteration', 'brainstorm'].map((value) => ({ value, name: `Native ${value}` })),
      },
      thinking: { currentValue: 'off', options: values.map((value) => ({ value, name: `Native ${value}` })) },
    })
  })
  const vm = view.vm as unknown as { applyPresetToForm(preset: Record<string, unknown>): Promise<void> }
  await vm.applyPresetToForm({
    engine: 'mistral-vibe',
    model: 'iteration',
    reasoningEffort: 'off',
    agentPermissionMode: 'interactive',
    autoLoop: true,
    brainstormModel: 'brainstorm',
    brainstormReasoningEffort: 'max',
  })
  await flushPromises()
  const selected = (label: string) =>
    view.findAllComponents({ name: 'QSelect' }).find((item) => item.props('label') === label)!
  expect(selected(en['engine.model']).props('modelValue')).toBe('iteration')
  expect(selected(en['engine.model']).props('options')).toContainEqual(
    expect.objectContaining({ label: 'Native iteration' }),
  )
  expect(selected(en['autoLoop.brainstormModelPrefix']).props('modelValue')).toBe('brainstorm')
  expect(
    view.get('[data-tour="create-brainstorm"]').findAllComponents({ name: 'QSelect' })[1]!.props('modelValue'),
  ).toBe('max')
  expect(
    view
      .get('[data-tour="create-brainstorm"]')
      .findAllComponents({ name: 'QSelect' })[1]!
      .props('options')
      .map((item: { value: string }) => item.value),
  ).toEqual(['auto', 'off', 'max'])
  view.unmount()
})

it.each(['failed', 'unavailable'])(
  'retains a saved native brainstorm alias during mount and %s discovery',
  async (outcome) => {
    let complete!: (response: Response) => void
    let fail!: (error: Error) => void
    const pending = new Promise<Response>((resolve, reject) => {
      complete = resolve
      fail = reject
    })
    localStorage.setItem(
      'kobo:create-page-prefs',
      JSON.stringify({ autoLoop: true, brainstormModel: 'saved-brainstorm' }),
    )
    useSettingsStore().global.defaultModelByEngine['mistral-vibe'] = 'saved-iteration'
    const view = await setupCreatePage('mistral-vibe', 'interactive', () =>
      pending.then((response) => response.clone()),
    )
    try {
      const brainstorm = () => view.get('[data-tour="create-brainstorm"]').findAllComponents({ name: 'QSelect' })[0]!
      expect(brainstorm().props('modelValue')).toBe('saved-brainstorm')
      if (outcome === 'failed') fail(new Error('Discovery unavailable'))
      else
        complete(
          Response.json({
            model: { currentValue: 'other', options: [{ value: 'other', name: 'Other' }] },
            thinking: { currentValue: 'off', options: [{ value: 'off', name: 'Off' }] },
          }),
        )
      await flushPromises()
      expect(brainstorm().props('modelValue')).toBe('saved-brainstorm')
      expect(brainstorm().props('options')).toContainEqual(
        expect.objectContaining({ value: 'saved-brainstorm', disable: true }),
      )
    } finally {
      view.unmount()
      localStorage.removeItem('kobo:create-page-prefs')
    }
  },
)

it.each(['failed', 'unavailable'])(
  'retains an enabled saved native final reviewer during mount and %s discovery',
  async (outcome) => {
    let complete!: (response: Response) => void
    let fail!: (error: Error) => void
    const pending = new Promise<Response>((resolve, reject) => {
      complete = resolve
      fail = reject
    })
    const configuration = {
      engine: 'mistral-vibe',
      model: 'saved-reviewer',
      reasoningEffort: 'off',
      additionalInstructions: 'Check migrations',
    }
    localStorage.setItem(
      'kobo:create-page-prefs',
      JSON.stringify({ autoLoop: true, autoLoopFinalReview: configuration }),
    )
    const view = await setupCreatePage('mistral-vibe', 'interactive', () =>
      pending.then((response) => response.clone()),
    )
    try {
      const reviewer = () => view.getComponent({ name: 'AutoLoopFinalReviewSettings' })
      expect(reviewer().props('modelValue')).toEqual(configuration)
      expect(reviewer().getComponent({ name: 'QToggle' }).props('modelValue')).toBe(true)
      expect(view.text()).toContain(en['engine.mistralOptionsLoading'])
      if (outcome === 'failed') fail(new Error('Discovery unavailable'))
      else
        complete(
          Response.json({
            model: { currentValue: 'other', options: [{ value: 'other', name: 'Other' }] },
            thinking: { currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] },
          }),
        )
      await flushPromises()
      expect(reviewer().props('modelValue')).toEqual(configuration)
      expect(reviewer().getComponent({ name: 'QToggle' }).props('modelValue')).toBe(true)
      view
        .findAllComponents({ name: 'QSelect' })
        .find((item) => item.props('label') === en['engine.effort'])!
        .vm.$emit('update:modelValue', 'off')
      await flushPromises()
      expect(JSON.parse(localStorage.getItem('kobo:create-page-prefs')!).autoLoopFinalReview).toEqual(configuration)
    } finally {
      view.unmount()
      localStorage.removeItem('kobo:create-page-prefs')
    }
  },
)

it.each(['plan', 'bypass'] as const)(
  'resets native manual reviews to Interactive on every open from %s',
  async (sourceMode) => {
    const view = mount(StartReviewDialog, {
      props: {
        modelValue: true,
        workspace: { ...workspace, agentPermissionMode: sourceMode },
        loading: false,
        canReturnToSession: true,
      },
      global,
    })
    const permission = () => view.findAllComponents({ name: 'QSelect' })[3]!
    expect(permission().props('modelValue')).toBe('interactive')
    expect(
      permission()
        .props('options')
        .map((o: { value: string }) => o.value),
    ).toEqual(['interactive', 'strict', 'bypass'])
    permission().vm.$emit('update:modelValue', 'strict')
    await view.vm.$nextTick()
    view.findAllComponents({ name: 'QToggle' })[1]!.vm.$emit('update:modelValue', true)
    await view.vm.$nextTick()
    expect(permission().props()).toMatchObject({ modelValue: 'strict', disable: false })
    expect(view.text()).not.toContain(en['review.readOnlyForced'])
    expect(view.text()).toContain(en['review.mistralNativeHint'])
    await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
    expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
      agentPermissionMode: 'strict',
      newSession: true,
      returnToSession: true,
    })
    await view.setProps({ modelValue: false })
    await view.setProps({ modelValue: true })
    expect(permission().props('modelValue')).toBe('interactive')
    view.unmount()
  },
)
it('discovers native final-review options using creation project context and preserves off on submit', async () => {
  vi.mocked(fetch).mockImplementation(async () =>
    Response.json({
      model: { currentValue: 'native-alias', options: [{ value: 'native-alias', name: 'Native reviewer' }] },
      thinking: {
        currentValue: 'off',
        options: [
          { value: 'off', name: 'Native off' },
          { value: 'max', name: 'Native max' },
        ],
      },
    }),
  )
  const view = mount(StartReviewDialog, {
    props: {
      modelValue: true,
      workspace: { ...workspace, id: 'create' },
      projectPath: '/selected/project',
      loading: false,
      canReturnToSession: true,
      mode: 'auto-loop',
      scheduledConfiguration: {
        engine: 'mistral-vibe',
        model: 'native-alias',
        reasoningEffort: 'off',
        additionalInstructions: 'Check all',
      },
    },
    global,
  })
  await flushPromises()
  const selects = view.findAllComponents({ name: 'QSelect' })
  expect(selects.map((s) => s.props('modelValue'))).toEqual(['mistral-vibe', 'native-alias', 'off', 'interactive'])
  expect(selects[3]!.props('disable')).toBe(true)
  expect(selects[1]!.props('options')).toContainEqual(
    expect.objectContaining({ value: 'native-alias', label: 'Native reviewer' }),
  )
  expect(selects[2]!.props('options')).toContainEqual(expect.objectContaining({ value: 'off', label: 'Native off' }))
  const urls = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), 'http://localhost'))
  expect(urls.length).toBeGreaterThan(0)
  expect(
    urls.every(
      (url) => url.searchParams.get('projectPath') === '/selected/project' && !url.searchParams.has('workspaceId'),
    ),
  ).toBe(true)
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    model: 'native-alias',
    reasoningEffort: 'off',
    agentPermissionMode: 'interactive',
  })
  await view.setProps({ modelValue: false })
  const count = vi.mocked(fetch).mock.calls.length
  await view.setProps({ projectPath: '/changed/project' })
  expect(vi.mocked(fetch).mock.calls).toHaveLength(count)
  view.unmount()
})
it('ignores a late native review catalogue after changing engine', async () => {
  let resolve!: (response: Response) => void
  vi.mocked(fetch).mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done
      }),
  )
  const view = mount(StartReviewDialog, {
    props: { modelValue: true, workspace, loading: false, canReturnToSession: true },
    global,
  })
  view.findComponent({ name: 'QSelect' }).vm.$emit('update:modelValue', 'codex')
  await view.vm.$nextTick()
  resolve(
    Response.json({
      model: { currentValue: 'late', options: [{ value: 'late', name: 'Stale native' }] },
      thinking: { currentValue: 'off', options: [{ value: 'off', name: 'Off' }] },
    }),
  )
  await flushPromises()
  expect(view.findAllComponents({ name: 'QSelect' })[1]!.props('options')).not.toContainEqual(
    expect.objectContaining({ value: 'late' }),
  )
  view.unmount()
})

it('loads native aliases while rendering the actual permission field for unsupported Plan', async () => {
  useSettingsStore().global.defaultModelByEngine['mistral-vibe'] = 'mistral-medium-3.5'
  const view = await setupCreatePage('mistral-vibe', 'plan', async () =>
    Response.json({
      model: {
        currentValue: 'mistral-medium-3.5',
        options: [{ value: 'mistral-medium-3.5', name: 'Mistral Medium 3.5' }],
      },
      thinking: {
        currentValue: 'off',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'high', name: 'High' },
        ],
      },
    }),
  )
  const model = view.findAllComponents({ name: 'QSelect' }).find((x) => x.props('label') === en['engine.model'])!
  expect(model.props('modelValue')).toBe('mistral-medium-3.5')
  expect(model.props('options')).toContainEqual(
    expect.objectContaining({ value: 'mistral-medium-3.5', label: 'Mistral Medium 3.5', disable: false }),
  )
  expect((view.vm as unknown as { agentPermissionMode: string }).agentPermissionMode).toBe('plan')
  expect(
    view
      .findAllComponents({ name: 'QBtn' })
      .find((x) => x.props('label') === en['createPage.createWorkspace'])!
      .props('disable'),
  ).toBe(true)
  const permission = view
    .findAllComponents({ name: 'QSelect' })
    .find((x) => x.props('label') === en['agentPermissionMode.label'])!
  const { QSelect, Quasar } = await vi.importActual<typeof import('quasar')>('quasar/dist/quasar.client.js')
  const field = mount(QSelect, {
    props: {
      ...permission.props(),
      optionValue: 'value',
      optionLabel: 'label',
      emitValue: true,
      mapOptions: true,
      outlined: true,
      stackLabel: true,
      optionDisable: (view.vm as unknown as { isOptionDisabled: (option: unknown) => boolean }).isOptionDisabled,
    },
    global: { plugins: [Quasar] },
  })
  expect(field.find('.q-field__label').text()).toBe(en['agentPermissionMode.label'])
  expect(field.text()).toContain(en['createPage.chooseNativePermissionMode'])
  field.unmount()
  view.unmount()
})

it('shows native model and effort loading until discovery settles without changing saved choices', async () => {
  let complete!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => {
    complete = resolve
  })
  localStorage.setItem(
    'kobo:create-page-prefs',
    JSON.stringify({ autoLoop: true, brainstormModel: 'saved-brainstorm' }),
  )
  useSettingsStore().global.defaultModelByEngine['mistral-vibe'] = 'saved-main'
  const view = await setupCreatePage('mistral-vibe', 'interactive', () => pending.then((response) => response.clone()))
  try {
    const fields = () =>
      view
        .findAllComponents({ name: 'QSelect' })
        .filter((field) =>
          [
            en['engine.model'],
            en['engine.effort'],
            en['autoLoop.brainstormModelPrefix'],
            en['autoLoop.brainstormReasoningPrefix'],
          ].includes(field.props('label')),
        )
    expect(fields()).toHaveLength(4)
    expect(fields().map((field) => field.props('loading'))).toEqual([true, true, true, true])
    complete(
      Response.json({
        model: {
          currentValue: 'saved-main',
          options: [
            { value: 'saved-main', name: 'Saved main' },
            { value: 'saved-brainstorm', name: 'Saved brainstorm' },
          ],
        },
        thinking: { currentValue: 'off', options: [{ value: 'off', name: 'Off' }] },
      }),
    )
    await flushPromises()
    expect(fields().map((field) => field.props('loading'))).toEqual([false, false, false, false])
    expect(fields()[0]!.props('modelValue')).toBe('saved-main')
    expect(fields()[2]!.props('modelValue')).toBe('saved-brainstorm')
  } finally {
    view.unmount()
    localStorage.removeItem('kobo:create-page-prefs')
  }
})

it.each([
  [ALL_SPRINTS, null],
  [NO_SPRINT, null],
  ['s1', 's1'],
])('initializes creation from sprint %s', async (active, expected) => {
  useSprintStore().active = active
  const view = await setupCreatePage()
  const select = view.findAllComponents({ name: 'QSelect' }).find((x) => x.props('label') === en['sprints.label'])!
  expect(select.props('modelValue')).toBe(expected)
  view.unmount()
})

it('prefers the duplicated workspace sprint over the active sprint', async () => {
  useSprintStore().active = 's1'
  useWorkspaceStore().workspaces = [{ ...workspace, name: 'Source', sprintId: 's2' }]
  const view = await setupCreatePage()
  vi.mocked(fetch).mockResolvedValue(Response.json({ preset: {} }))
  routeQuery.from = 'w'
  await (view.vm as unknown as { applyDuplicateFromQuery(): Promise<void> }).applyDuplicateFromQuery()
  await flushPromises()
  const select = view.findAllComponents({ name: 'QSelect' }).find((x) => x.props('label') === en['sprints.label'])!
  expect(select.props('modelValue')).toBe('s2')
  view.unmount()
})
