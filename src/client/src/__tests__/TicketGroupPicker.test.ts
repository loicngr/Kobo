import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
  tickets: tickets.map((ticket) => ({ blockedBy: [], ...ticket })),
  unreadable: 0,
  ticketRelations: ['Blocks', 'Blocked by'],
  blockedBySelected: [] as string[],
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
  expect(save).toHaveBeenCalledWith({
    notionGroupTicketProperties: ['Project tasks', 'TicketV2'],
    notionBlockedByProperties: [],
  })
})

it('shows the reason when the group cannot be read', async () => {
  apiFetch.mockRejectedValue(new Error('not shared'))
  const wrapper = mountPicker()
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('not shared')
  expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[]])
})

describe('order between tickets', () => {
  const first = { url: 'u1', title: 'TK-1 | First', status: 'To do', done: false }
  const second = {
    url: 'u2',
    title: 'TK-2 | Second',
    status: 'To do',
    done: false,
    blockedBy: [first, { url: 'u9', title: 'TK-9 | Elsewhere' }],
  }
  const ordered = { ...group([first, second], ['Ticket']), blockedBySelected: ['Blocked by'] }

  it('shows who waits for whom, points out blockers that are not launched, and passes the order on', async () => {
    apiFetch.mockResolvedValue(ordered)
    const wrapper = mountPicker()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual([
      { url: 'u1', title: first.title },
      { url: 'u2', title: second.title, blockedBy: second.blockedBy },
    ])
    await wrapper.setProps({ modelValue: wrapper.emitted('update:modelValue')!.at(-1)![0] as never })
    expect(wrapper.text()).toContain('Waits for TK-1, TK-9')
    expect(wrapper.text()).toContain('Not in this launch: TK-9.')
  })

  it('asks which property to use, keeps the ticked tickets and remembers the choice', async () => {
    const settings = useSettingsStore()
    settings.global.notionGroupTicketProperties = ['Ticket']
    settings.global.notionBlockedByProperties = ['Depends on']
    const save = vi.spyOn(settings, 'updateGlobal').mockResolvedValue()
    apiFetch.mockResolvedValueOnce(group([first, second], ['Ticket'])).mockResolvedValueOnce(ordered)
    const wrapper = mountPicker()
    await flushPromises()
    await wrapper.setProps({ modelValue: [{ url: 'u2', title: second.title }] })
    const select = wrapper.findAllComponents({ name: 'QSelect' })[1]
    expect(select?.props('options')).toEqual(['Blocks', 'Blocked by'])
    select?.vm.$emit('update:modelValue', ['Blocked by'])
    await flushPromises()
    expect(apiFetch.mock.calls[1]?.[1].body).toEqual({
      url: 'https://notion.so/group',
      properties: ['Ticket'],
      blockedBy: ['Blocked by'],
    })
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toMatchObject([{ url: 'u2' }])
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('by default'))
      ?.trigger('click')
    expect(save).toHaveBeenCalledWith({
      notionGroupTicketProperties: ['Ticket'],
      notionBlockedByProperties: ['Depends on', 'Blocked by'],
    })
  })

  it('names the tickets that block each other', async () => {
    apiFetch.mockResolvedValue(ordered)
    const wrapper = mountPicker()
    await flushPromises()
    await wrapper.setProps({
      modelValue: [
        { ...first, blockedBy: [second] },
        { ...second, blockedBy: [first] },
      ],
    })
    expect(wrapper.get('[role="alert"]').text()).toContain('TK-1 → TK-2 → TK-1')
  })
})
