import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import WorkspaceCheckoutDialog from '../components/WorkspaceCheckoutDialog.vue'
import en from '../i18n/en'
import { useWorkspaceStore, type Workspace } from '../stores/workspace'

const mocks = vi.hoisted(() => ({ notify: vi.fn(), api: vi.fn() }))
vi.mock('quasar', async (original) => ({
  ...(await original<object>()),
  useQuasar: () => ({ notify: mocks.notify }),
}))
vi.mock('src/utils/api', async (original) => ({ ...(await original<object>()), apiFetchResponse: mocks.api }))

const workspace = {
  id: 'w1',
  projectPath: '/repo',
  workingBranch: 'feature/a',
  sourceBranch: 'main',
  worktreePath: '/repo/.worktrees/feature/a',
} as Workspace
const slot = { template: '<div><slot /></div>' }
const field = {
  props: ['modelValue', 'label', 'options'],
  emits: ['update:modelValue'],
  template:
    '<input :aria-label="label" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function open(mode: 'switch' | 'rename' | 'move') {
  return mount(WorkspaceCheckoutDialog, {
    props: { modelValue: true, mode, workspace },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: {
        QDialog: slot,
        QCard: slot,
        QCardSection: slot,
        QCardActions: slot,
        QForm: { template: '<form><slot /></form>' },
        QInput: field,
        QSelect: field,
        QCheckbox: {
          props: ['modelValue', 'label'],
          emits: ['update:modelValue'],
          template:
            '<input type="checkbox" :aria-label="label" @change="$emit(\'update:modelValue\', $event.target.checked)" />',
        },
        QBtn: true,
      },
    },
  })
}
const sent = () => {
  const [url, init] = mocks.api.mock.calls.at(-1)!
  return [url, JSON.parse(init.body)]
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  useWorkspaceStore().workspaces = [workspace]
})

it('switches to a branch and announces the pull request it attached', async () => {
  mocks.api.mockResolvedValueOnce(
    reply({
      local: ['main', 'feature/a', 'kobo-backup/x'],
      remote: ['origin/feature/b', 'origin/main', 'origin/HEAD'],
    }),
  )
  const wrapper = open('switch')
  await flushPromises()
  const select = wrapper.findAllComponents(field)[0]!
  select.vm.$emit('filter', '', (apply: () => void) => apply())
  await flushPromises()
  expect(select.props('options')).toEqual(['feature/a', 'feature/b', 'main'])
  mocks.api.mockResolvedValueOnce(
    reply({
      workspace: { ...workspace, workingBranch: 'feature/b', sourceBranch: 'develop' },
      pullRequest: { number: 12, url: 'u', base: 'develop' },
    }),
  )
  await wrapper.get('[aria-label="Branch"]').setValue('feature/b')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(sent()).toEqual(['/api/workspaces/w1/switch-branch', { branch: 'feature/b', create: false }])
  expect(useWorkspaceStore().workspaces[0]).toMatchObject({ workingBranch: 'feature/b', sourceBranch: 'develop' })
  expect(mocks.notify.mock.calls[0]![0].message).toContain('#12')
  expect(wrapper.emitted('update:modelValue')).toEqual([[false]])
})

it('renames on origin only when asked, and keeps the dialog open with a translated refusal', async () => {
  const wrapper = open('rename')
  mocks.api.mockResolvedValueOnce(reply({ error: 'raw', code: 'open_pull_request' }, 409))
  await wrapper.get('[aria-label="New branch name"]').setValue('feature/new')
  await wrapper.get('[type="checkbox"]').setValue(true)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(sent()).toEqual(['/api/workspaces/w1/rename-branch', { newName: 'feature/new', renameRemote: true }])
  expect(wrapper.get('[role="alert"]').text()).toBe(en['checkout.error.open_pull_request'])
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
})

it('moves the folder, and does nothing while the path is unchanged', async () => {
  const wrapper = open('move')
  await wrapper.get('form').trigger('submit')
  expect(mocks.api).not.toHaveBeenCalled()
  mocks.api.mockResolvedValueOnce(reply({ ...workspace, worktreePath: '/w/a' }))
  await wrapper.get('[aria-label="New path"]').setValue('/w/a')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(sent()).toEqual(['/api/workspaces/w1/move-worktree', { path: '/w/a' }])
  expect(useWorkspaceStore().workspaces[0]!.worktreePath).toBe('/w/a')
})
