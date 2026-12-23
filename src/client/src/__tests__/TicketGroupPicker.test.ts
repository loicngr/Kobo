import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import en from '../i18n/en'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('src/utils/api', async (original) => ({ ...(await original<object>()), apiFetch }))
vi.mock('quasar', async (original) => ({ ...(await original<object>()), useQuasar: () => ({ notify: vi.fn() }) }))

import { useSettingsStore } from 'src/stores/settings'
import TicketGroupPicker from '../components/TicketGroupPicker.vue'

const done = { url: 'u1', title: 'Finished', status: 'Done', done: true }
const open = { url: 'u2', title: 'Open', status: 'To do', done: false }
const group = (tickets: object[], selected: string[] = []) => ({
  selected,
  title: 'Group',
  relations: [
    { name: 'Ticket', count: 2, more: false },
    { name: 'TicketV2', count: 25, more: true },
  ],
  tickets,
  unreadable: 0,
})

function mountPicker() {
  return mount(TicketGroupPicker, {
    props: { url: 'https://notion.so/group', modelValue: [] },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: {
        QSelect: { name: 'QSelect', props: ['modelValue', 'options'], template: '<div />' },
        QCheckbox: { name: 'QCheckbox', props: ['modelValue', 'label'], template: '<div>{{ label }}</div>' },
        QBtn: { props: ['label'], template: '<button>{{ label }}</button>' },
        QTooltip: true,
        QList: { template: '<div><slot /></div>' },
        QItem: { template: '<div><slot /></div>' },
        QItemSection: { template: '<div><slot /></div>' },
        QItemLabel: { template: '<div><slot /></div>' },
      },
    },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  apiFetch.mockReset()
})

it('applies the saved relations and leaves completed tickets out', async () => {
  useSettingsStore().global.notionGroupTicketProperties = ['Ticket', 'Unknown']
  apiFetch.mockResolvedValue(group([done, open], ['Ticket']))
  const wrapper = mountPicker()
  await flushPromises()
  expect(apiFetch.mock.calls[0]?.[1].body).toEqual({ url: 'https://notion.so/group' })
  expect(wrapper.findComponent({ name: 'QSelect' }).props('modelValue')).toEqual(['Ticket'])
  expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[{ url: 'u2', title: 'Open' }]])
  expect(wrapper.text()).not.toContain('Use these properties by default')
})

it('ignores a slow answer for relations the user already changed', async () => {
  apiFetch.mockResolvedValueOnce(group([]))
  const wrapper = mountPicker()
  await flushPromises()
  let resolveSlow!: (value: unknown) => void
  apiFetch
    .mockReturnValueOnce(new Promise((resolve) => (resolveSlow = resolve)))
    .mockResolvedValueOnce(group([open], ['TicketV2']))
  const select = wrapper.findComponent({ name: 'QSelect' })
  select.vm.$emit('update:modelValue', ['Ticket', 'TicketV2'])
  select.vm.$emit('update:modelValue', ['TicketV2'])
  await flushPromises()
  resolveSlow(group([{ ...open, url: 'stale' }]))
  await flushPromises()
  expect(select.props('modelValue')).toEqual(['TicketV2'])
  expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[{ url: 'u2', title: 'Open' }]])
  expect(wrapper.text()).toContain('Use these properties by default')
})

it('saves the selection without dropping names that belong to other groups', async () => {
  const settings = useSettingsStore()
  settings.global.notionGroupTicketProperties = ['Project tasks', 'Ticket']
  const save = vi.spyOn(settings, 'updateGlobal').mockResolvedValue()
  apiFetch.mockResolvedValue(group([open], ['TicketV2']))
  const wrapper = mountPicker()
  await flushPromises()
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('by default'))
    ?.trigger('click')
  expect(save).toHaveBeenCalledWith({ notionGroupTicketProperties: ['Project tasks', 'TicketV2'] })
})

it('shows the reason when the group cannot be read', async () => {
  apiFetch.mockRejectedValue(new Error('not shared'))
  const wrapper = mountPicker()
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('not shared')
  expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[]])
})
