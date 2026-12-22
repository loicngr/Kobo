import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import StartReviewDialog from '../components/StartReviewDialog.vue'
import en from '../i18n/en'
import { useSettingsStore } from '../stores/settings'
import { apiFetch } from '../utils/api'

vi.mock('../utils/api', () => ({
  apiFetch: vi.fn().mockResolvedValue({
    model: { currentValue: 'auto', options: [] },
    thinking: { currentValue: 'auto', options: [] },
  }),
}))

const workspace = {
  id: 'ws-1',
  engine: 'claude-code',
  model: 'claude-opus-4-7',
  reasoningEffort: 'high',
  agentPermissionMode: 'bypass' as const,
}
beforeEach(() => setActivePinia(createPinia()))
function mountDialog(props: Record<string, unknown> = {}) {
  const stubs = Object.fromEntries(
    ['dialog', 'card', 'card-section', 'card-actions', 'separator', 'input', 'toggle', 'select', 'btn'].map((tag) => [
      `q-${tag}`,
      {
        name: `Q${tag
          .split('-')
          .map((s) => s[0]!.toUpperCase() + s.slice(1))
          .join('')}`,
        props: ['modelValue', 'options', 'disable', 'label', 'loading'],
        template: '<div><slot /></div>',
      },
    ]),
  )
  return shallowMount(StartReviewDialog, {
    props: { modelValue: true, loading: false, workspace, canReturnToSession: true, ...props },
    global: { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })], stubs },
  })
}

it('configures a scheduled final review without launching or offering to disable its return', async () => {
  const view = mountDialog({ mode: 'auto-loop' })
  expect(view.findAllComponents({ name: 'QToggle' })).toHaveLength(0)
  const permissions = view.findAllComponents({ name: 'QSelect' })[3]!
  expect(permissions.props()).toMatchObject({ modelValue: 'plan', disable: true })
  expect(view.findAllComponents({ name: 'QBtn' }).at(-1)!.props('label')).toBe('Save review settings')
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    newSession: true,
    returnToSession: true,
    agentPermissionMode: 'plan',
  })
  view.unmount()
})

it('restores all preconfigured final review fields without resetting them on a workspace refresh', async () => {
  const scheduledConfiguration = {
    engine: 'codex',
    model: 'gpt-6.1-sol',
    reasoningEffort: 'xhigh',
    additionalInstructions: 'Check migrations and restarts',
  }
  const view = mountDialog({ mode: 'auto-loop', scheduledConfiguration })
  expect(view.findAllComponents({ name: 'QSelect' }).map((s) => s.props('modelValue'))).toEqual([
    'codex',
    'gpt-6.1-sol',
    'xhigh',
    'plan',
  ])
  expect(view.findComponent({ name: 'QInput' }).props('modelValue')).toBe(scheduledConfiguration.additionalInstructions)
  view.findComponent({ name: 'QInput' }).vm.$emit('update:modelValue', 'Edited locally')
  await view.setProps({ workspace: { ...workspace } })
  expect(view.findComponent({ name: 'QInput' }).props('modelValue')).toBe('Edited locally')
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    ...scheduledConfiguration,
    additionalInstructions: 'Edited locally',
  })
  view.unmount()
})

it('starts with the workspace configuration and keeps the current session by default', async () => {
  const view = mountDialog()
  const selects = view.findAllComponents({ name: 'QSelect' })
  expect(selects.map((s) => s.props('modelValue'))).toEqual(['claude-code', 'claude-opus-4-7', 'high', 'bypass'])
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toEqual({
    engine: workspace.engine,
    model: workspace.model,
    reasoningEffort: 'high',
    agentPermissionMode: 'bypass',
    additionalInstructions: '',
    newSession: false,
  })
  view.unmount()
})

it('switches catalogues, forces a fresh session, and allows an explicit return with a summary', async () => {
  useSettingsStore().global.defaultModelByEngine.codex = 'gpt-6.1-sol'
  const view = mountDialog()
  const engine = view.findAllComponents({ name: 'QSelect' })[0]!
  engine.vm.$emit('update:modelValue', 'codex')
  await view.vm.$nextTick()
  const selects = view.findAllComponents({ name: 'QSelect' })
  expect(selects[1]!.props('modelValue')).toBe('gpt-6.1-sol')
  expect(selects[1]!.props('options').every((o: { value: string }) => !o.value.startsWith('claude-'))).toBe(true)
  const toggles = view.findAllComponents({ name: 'QToggle' })
  expect(toggles[0]!.props()).toMatchObject({ modelValue: true, disable: true })
  expect(toggles[1]!.props('modelValue')).toBe(false)
  toggles[1]!.vm.$emit('update:modelValue', true)
  await view.vm.$nextTick()
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    engine: 'codex',
    model: 'gpt-6.1-sol',
    newSession: true,
    returnToSession: true,
  })
  view.unmount()
})

it.each([1, 2, 3])('forces a new session when configuration field %i changes', async (field) => {
  const view = mountDialog()
  view
    .findAllComponents({ name: 'QSelect' })
    [field]!.vm.$emit('update:modelValue', ['unused', 'claude-sonnet-4-6', 'xhigh', 'strict'][field])
  await view.vm.$nextTick()
  expect(view.findAllComponents({ name: 'QToggle' })[0]!.props()).toMatchObject({ modelValue: true, disable: true })
  view.unmount()
})

it('resets on reopen and prevents duplicate submission while loading', async () => {
  const view = mountDialog()
  view.findAllComponents({ name: 'QSelect' })[0]!.vm.$emit('update:modelValue', 'codex')
  await view.setProps({ modelValue: false })
  await view.setProps({ modelValue: true })
  expect(view.findAllComponents({ name: 'QSelect' })[0]!.props('modelValue')).toBe('claude-code')
  expect(view.findAllComponents({ name: 'QToggle' })[0]!.props('modelValue')).toBe(false)
  await view.setProps({ loading: true })
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')).toBeUndefined()
  view.unmount()
})

it('requires a new session when the running model differs from the workspace default', async () => {
  const view = mountDialog()
  await view.setProps({ currentSession: { engine: 'claude-code', model: 'claude-sonnet-4-6' } })
  expect(view.findAllComponents({ name: 'QToggle' })[0]!.props()).toMatchObject({ modelValue: true, disable: true })
  view.unmount()
})

it('preserves review settings and instructions when polling refreshes the same workspace', async () => {
  const view = mountDialog()
  const selects = view.findAllComponents({ name: 'QSelect' })
  selects[0]!.vm.$emit('update:modelValue', 'codex')
  await view.vm.$nextTick()
  selects[1]!.vm.$emit('update:modelValue', 'gpt-6-astra')
  selects[2]!.vm.$emit('update:modelValue', 'high')
  selects[3]!.vm.$emit('update:modelValue', 'strict')
  view.findComponent({ name: 'QInput' }).vm.$emit('update:modelValue', 'Check session handling')
  view.findAllComponents({ name: 'QToggle' })[1]!.vm.$emit('update:modelValue', true)
  await view.vm.$nextTick()

  await view.setProps({ workspace: { ...workspace } })

  // The return toggle is on, so the review runs read-only in plan mode.
  expect(selects.map((s) => s.props('modelValue'))).toEqual(['codex', 'gpt-6-astra', 'high', 'plan'])
  expect(view.findComponent({ name: 'QInput' }).props('modelValue')).toBe('Check session handling')
  expect(view.findAllComponents({ name: 'QToggle' })[1]!.props('modelValue')).toBe(true)
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toEqual({
    engine: 'codex',
    model: 'gpt-6-astra',
    reasoningEffort: 'high',
    agentPermissionMode: 'plan',
    additionalInstructions: 'Check session handling',
    newSession: true,
    returnToSession: true,
  })
  view.unmount()
})

it('preserves a manually requested new session during polling but resets for another workspace', async () => {
  const view = mountDialog()
  view.findAllComponents({ name: 'QToggle' })[0]!.vm.$emit('update:modelValue', true)
  await view.setProps({ workspace: { ...workspace } })
  expect(view.findAllComponents({ name: 'QToggle' })[0]!.props('modelValue')).toBe(true)

  await view.setProps({ workspace: { ...workspace, id: 'ws-2', model: 'claude-sonnet-4-6' } })
  expect(view.findAllComponents({ name: 'QSelect' })[1]!.props('modelValue')).toBe('claude-sonnet-4-6')
  expect(view.findAllComponents({ name: 'QToggle' })[0]!.props('modelValue')).toBe(false)
  view.unmount()
})

it('locks a returning review to read-only plan mode and restores the choice when the return is disabled', async () => {
  const view = mountDialog()
  const permission = () => view.findAllComponents({ name: 'QSelect' })[3]!
  const returnToggle = () => view.findAllComponents({ name: 'QToggle' })[1]!
  expect(permission().props()).toMatchObject({ modelValue: 'bypass', disable: false })

  // The return option only appears once a new session is requested.
  view.findAllComponents({ name: 'QToggle' })[0]!.vm.$emit('update:modelValue', true)
  await view.vm.$nextTick()
  returnToggle().vm.$emit('update:modelValue', true)
  await view.vm.$nextTick()
  expect(permission().props()).toMatchObject({ modelValue: 'plan', disable: true })
  expect(view.text()).toContain(en['review.readOnlyForced'])
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({ agentPermissionMode: 'plan', returnToSession: true })

  returnToggle().vm.$emit('update:modelValue', false)
  await view.vm.$nextTick()
  expect(permission().props()).toMatchObject({ modelValue: 'bypass', disable: false })
  view.unmount()
})

it('forces a fresh Plan review during activity while preserving both return choices', async () => {
  const view = mountDialog({ workspace: { ...workspace, agentPermissionMode: 'plan' } })
  expect(view.findAllComponents({ name: 'QToggle' })[0]!.props('modelValue')).toBe(false)
  await view.setProps({ parallel: true })
  const toggles = view.findAllComponents({ name: 'QToggle' })
  expect(toggles[0]!.props()).toMatchObject({ modelValue: true, disable: true })
  expect(toggles[1]!.props()).toMatchObject({ modelValue: true, disable: false })
  expect(view.findAllComponents({ name: 'QSelect' })[3]!.props()).toMatchObject({ modelValue: 'plan', disable: true })
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).toMatchObject({
    newSession: true,
    agentPermissionMode: 'plan',
  })
  expect(view.emitted('submit')?.[0]?.[0]).not.toHaveProperty('returnToSession')
  toggles[1]!.vm.$emit('update:modelValue', false)
  await view.vm.$nextTick()
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[1]?.[0]).toMatchObject({ newSession: true, returnToSession: false })
  toggles[1]!.vm.$emit('update:modelValue', true)
  await view.vm.$nextTick()
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[2]?.[0]).toMatchObject({ returnToSession: true })
  await view.setProps({ modelValue: false })
  await view.setProps({ modelValue: true })
  expect(view.findAllComponents({ name: 'QToggle' })[1]!.props('modelValue')).toBe(true)
  view.unmount()
})

it('defaults to returning once the parallel source can receive the report', async () => {
  const view = mountDialog({ parallel: true, canReturnToSession: false })
  const toggle = () => view.findAllComponents({ name: 'QToggle' })[1]!
  expect(toggle().props()).toMatchObject({ modelValue: false, disable: true })
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[0]?.[0]).not.toHaveProperty('returnToSession')
  await view.setProps({ canReturnToSession: true })
  expect(toggle().props()).toMatchObject({ modelValue: true, disable: false })
  await view.setProps({ parallel: false })
  expect(toggle()).toBeUndefined()
  await view.findAllComponents({ name: 'QBtn' }).at(-1)!.trigger('click')
  expect(view.emitted('submit')?.[1]?.[0]).not.toHaveProperty('returnToSession')
  view.unmount()
})

it('keeps native Vibe permissions selectable for parallel review', async () => {
  const view = mountDialog({ parallel: true, workspace: { ...workspace, engine: 'mistral-vibe', model: 'auto' } })
  await flushPromises()
  expect(apiFetch).toHaveBeenCalledWith(
    expect.stringContaining('/api/engines/mistral-vibe/options?'),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  )
  expect(view.findAllComponents({ name: 'QSelect' })[3]!.props()).toMatchObject({
    modelValue: 'interactive',
    disable: false,
  })
  view.unmount()
})

it('prefills a manual review with the default instructions from settings on every open', async () => {
  useSettingsStore().global.reviewDefaultInstructions = 'Check migrations first'
  const view = mountDialog()
  const instructions = () => view.findComponent({ name: 'QInput' })
  expect(instructions().props('modelValue')).toBe('Check migrations first')

  await instructions().vm.$emit('update:modelValue', 'One-off note')
  await view.setProps({ modelValue: false })
  await view.setProps({ modelValue: true })
  expect(instructions().props('modelValue')).toBe('Check migrations first')
  view.unmount()

  // A scheduled final review keeps its own text and never inherits the manual default.
  const scheduled = mountDialog({ mode: 'auto-loop' })
  expect(scheduled.findComponent({ name: 'QInput' }).props('modelValue')).toBe('')
  scheduled.unmount()
})
