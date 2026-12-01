import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import WorkspaceFamilyActionDialog from '../components/WorkspaceFamilyActionDialog.vue'
import en from '../i18n/en'

function mountDialog(allowBranchDeletion = true) {
  const base = { sourceBranch: 'main', sprintId: null }
  return mount(WorkspaceFamilyActionDialog, {
    props: {
      action: 'delete',
      archivedOnly: true,
      deleteLocalBranch: true,
      allowBranchDeletion,
      selectedIds: new Set(['parent']),
      members: [
        {
          ...base,
          id: 'child',
          name: 'Active run',
          workingBranch: 'branch/child',
          archivedAt: null,
          parentWorkspaceId: 'parent',
        },
        {
          ...base,
          id: 'parent',
          name: 'Orchestrator',
          workingBranch: 'branch/parent',
          archivedAt: '2026-03-01',
          parentWorkspaceId: null,
        },
      ],
    },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: {
        QDialog: {
          template: '<div><slot /></div>',
          methods: {
            hide() {
              this.$emit('hide')
            },
          },
        },
        QCard: { template: '<div><slot /></div>' },
        QCardSection: { template: '<section><slot /></section>' },
        QCardActions: { template: '<div><slot /></div>' },
        QIcon: true,
        QBtn: { props: ['label', 'disable'], template: '<button :disabled="disable">{{ label }}</button>' },
        QCheckbox: {
          name: 'QCheckbox',
          props: ['modelValue', 'label', 'disable'],
          template: '<label>{{label}}</label>',
        },
        QInput: {
          props: ['modelValue'],
          template: '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
      },
    },
  })
}

it('previews the selected parent and requires the exact new branches when adding active descendants to archive cleanup', async () => {
  const wrapper = mountDialog()
  const input = wrapper.get('textarea')
  const confirm = wrapper.get('.family-footer button:last-child')
  expect(wrapper.findAll('li').map((row) => row.get('strong').text())).toEqual(['Orchestrator', 'Active run'])
  expect(wrapper.findAll('li')[1]!.text()).toContain('Detached')
  expect(wrapper.findAll('li')[1]!.find('code').exists()).toBe(false)
  expect(confirm.text()).toBe('Delete 1 workspace')
  expect(wrapper.text()).not.toContain(en['workspaceFamily.activeCleanup'])
  expect(wrapper.findAllComponents({ name: 'QCheckbox' })[0]?.props('modelValue')).toBe(true)
  expect(confirm.attributes('disabled')).toBeDefined()
  await input.setValue('branch/parent')
  expect(confirm.attributes('disabled')).toBeUndefined()
  await wrapper.get('input[type="checkbox"]').setValue(true)
  expect(wrapper.findAll('li code').map((row) => row.text())).toEqual(['branch/parent', 'branch/child'])
  expect(wrapper.text()).toContain(en['workspaceFamily.activeCleanup'])
  expect(confirm.text()).toBe('Delete 2 workspaces')
  expect((input.element as HTMLTextAreaElement).value).toBe('')
  expect(wrapper.findAllComponents({ name: 'QCheckbox' }).map((box) => box.props('modelValue'))).toEqual([false, false])
  expect(confirm.attributes('disabled')).toBeDefined()
  await input.setValue('branch/child\nbranch/parent')
  expect(confirm.attributes('disabled')).toBeDefined()
  await input.setValue('branch/parent\nbranch/child')
  await confirm.trigger('click')
  expect(wrapper.emitted('ok')).toEqual([
    [{ includeDescendants: true, deleteLocalBranch: false, deleteRemoteBranch: false }],
  ])
  wrapper.unmount()
})
it('keeps branch deletion unavailable for the multi-selection menu', () => {
  const wrapper = mountDialog(false)
  expect(wrapper.findAllComponents({ name: 'QCheckbox' })).toHaveLength(0)
  wrapper.unmount()
})
it('clears remote deletion when local deletion is unchecked', async () => {
  const wrapper = mountDialog()
  const [local, remote] = wrapper.findAllComponents({ name: 'QCheckbox' })
  remote!.vm.$emit('update:modelValue', true)
  await wrapper.vm.$nextTick()
  local!.vm.$emit('update:modelValue', false)
  await wrapper.vm.$nextTick()
  expect(remote!.props('modelValue')).toBe(false)
  expect(remote!.props('disable')).toBe(true)
  await wrapper.get('textarea').setValue('branch/parent')
  await wrapper.get('.family-footer button:last-child').trigger('click')
  expect(wrapper.emitted('ok')).toEqual([
    [{ includeDescendants: false, deleteLocalBranch: false, deleteRemoteBranch: false }],
  ])
  wrapper.unmount()
})

it('groups nested runs under each parent and counts only new archives', async () => {
  const wrapper = mountDialog()
  const [child, parent] = wrapper.props('members')
  await wrapper.setProps({
    action: 'archive',
    archivedOnly: false,
    members: [
      { ...child!, id: 'leaf', parentWorkspaceId: 'child', name: 'Grandchild' },
      { ...child!, archivedAt: '2026-03-02' },
      { ...parent!, id: 'other', name: 'Other root', archivedAt: null },
      { ...parent!, archivedAt: null },
    ],
    selectedIds: new Set(['parent', 'other']),
  })
  const confirm = wrapper.get('.family-footer button:last-child')
  expect(confirm.text()).toBe('Archive 2 workspaces')
  expect(wrapper.get('.family-choice').text()).toBe('Include the child workspace')
  await wrapper.get('input[type="checkbox"]').setValue(true)
  expect(confirm.text()).toBe('Archive 3 workspaces')
  const rows = wrapper.findAll('li')
  expect(rows.map((row) => row.get('strong').text())).toEqual([
    'Other root',
    'Orchestrator',
    'Active run',
    'Grandchild',
  ])
  expect(rows[2]!.text()).toContain('Already archived')
  expect(rows[3]!.text()).toContain('Child of Active run')
  await confirm.trigger('click')
  expect(wrapper.emitted('ok')).toEqual([
    [{ includeDescendants: true, deleteLocalBranch: false, deleteRemoteBranch: false }],
  ])
  wrapper.unmount()
})
