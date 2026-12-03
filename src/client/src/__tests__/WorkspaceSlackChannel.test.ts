import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import WorkspaceSlackChannel from '../components/WorkspaceSlackChannel.vue'
import en from '../i18n/en'
import { useSettingsStore } from '../stores/settings'
import { useSlackStore } from '../stores/slack'
import { useWorkspaceStore } from '../stores/workspace'

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })

async function mountWith(slackChannelId: string | null) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const settings = useSettingsStore()
  settings.global = { ...settings.global, slackEnabled: true }
  const slack = useSlackStore()
  vi.spyOn(slack, 'fetchChannels').mockResolvedValue([])
  const setMirror = vi.spyOn(slack, 'setQuestionMirror').mockResolvedValue('always')
  const update = vi.spyOn(useWorkspaceStore(), 'updateWorkspaceFromEvent').mockImplementation(() => undefined)
  const { Quasar, QSelect, QInput, QBtn, QItem, QItemSection, QItemLabel, QSeparator } =
    await vi.importActual<typeof import('quasar')>('quasar/dist/quasar.client.js')
  const wrapper = mount(WorkspaceSlackChannel, {
    props: { workspaceId: 'w1', slackChannelId, slackQuestionMirror: 'never', open: false },
    global: {
      plugins: [pinia, i18n, Quasar],
      components: { QSelect, QInput, QBtn, QItem, QItemSection, QItemLabel, QSeparator },
    },
  })
  await new Promise((r) => setTimeout(r))
  return { wrapper, setMirror, update }
}

describe('WorkspaceSlackChannel question mirror', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('submits the pasted link for this workspace and shows duplicate delivery feedback', async () => {
    const { wrapper } = await mountWith('C1')
    const recover = vi.spyOn(useSlackStore(), 'recoverMention').mockResolvedValue('alreadyDelivered')
    const link = 'https://acme.slack.com/archives/C1/p1731500000000100'
    await wrapper.get('input[type="url"]').setValue(link)
    await wrapper.get('details form').trigger('submit')
    expect(recover).toHaveBeenCalledWith('w1', link)
    await vi.waitFor(() =>
      expect(wrapper.get('[role="status"]').text()).toContain(en['slack.recover.alreadyDelivered']),
    )
  })

  it('loads receipt history on demand and links a threaded Slack message', async () => {
    const { wrapper } = await mountWith('C1')
    const fetch = vi.spyOn(useSlackStore(), 'fetchReceipts').mockResolvedValue({
      teamUrl: 'https://acme.slack.com',
      receipts: [
        {
          channelId: 'C1',
          ts: '100.000002',
          threadTs: '100.000001',
          at: '2026-12-01T10:00:00Z',
          outcome: 'ignored',
          reason: 'not-allowed',
        },
      ],
    })
    await wrapper.setProps({ open: true })
    expect(fetch).not.toHaveBeenCalled()
    const details = wrapper.findAll('details')[1]!
    details.element.open = true
    await details.trigger('toggle')
    await vi.waitFor(() => expect(wrapper.find('a').exists()).toBe(true))
    expect(fetch).toHaveBeenCalledWith('w1')
    expect(wrapper.get('a').attributes('href')).toBe(
      'https://acme.slack.com/archives/C1/p100000002?thread_ts=100.000001',
    )
    expect(wrapper.text()).toContain(en['slack.lastInbound.ignoredNotAllowed'])
  })

  it('keeps already-linked channels selectable', async () => {
    const { wrapper } = await mountWith(null)
    const slack = useSlackStore()
    vi.mocked(slack.fetchChannels).mockResolvedValue([
      { id: 'C1', name: 'shared', workspaceId: 'w2', workspaceIds: ['w2'] },
    ])
    const link = vi.spyOn(slack, 'linkChannel').mockResolvedValue('C1')
    await wrapper.setProps({ open: true })
    await flushPromises()
    const select = wrapper.findComponent({ name: 'QSelect' })
    expect(select.props('options')).toEqual([{ id: 'C1', name: 'shared', shared: true }])
    expect(wrapper.find('[data-test="workspace-slack-trigger"]').exists()).toBe(false)
    select.vm.$emit('update:model-value', 'C1')
    expect(link).toHaveBeenCalledWith('w1', 'C1')
  })

  it('saves a literal trigger and clears it on explicit submission', async () => {
    const { wrapper, update } = await mountWith('C1')
    const save = vi.spyOn(useSlackStore(), 'setTriggerText').mockImplementation(async (_id, text) => text)
    const form = wrapper.get('[data-test="workspace-slack-trigger"]')
    await form.get('input').setValue(' projet: alpha ')
    expect(save).not.toHaveBeenCalled()
    await form.trigger('submit')
    await flushPromises()
    expect(update).toHaveBeenCalledWith('w1', { slackTriggerText: 'projet: alpha' })
    await wrapper.setProps({ slackTriggerText: 'projet: alpha' })
    await form.get('input').setValue('  ')
    await form.trigger('submit')
    await flushPromises()
    expect(save).toHaveBeenLastCalledWith('w1', null, 'C1')
  })

  it('keeps the latest trigger and channel when HTTP responses arrive after updates from another tab', async () => {
    const { wrapper, update } = await mountWith('C1')
    const slack = useSlackStore()
    const trigger = Promise.withResolvers<string | null>()
    vi.spyOn(slack, 'setTriggerText').mockReturnValue(trigger.promise)
    const form = wrapper.get('[data-test="workspace-slack-trigger"]')
    await form.get('input').setValue('urgent')
    await form.trigger('submit')
    await wrapper.setProps({ slackTriggerText: 'triage' })
    trigger.resolve('urgent')
    await flushPromises()
    expect(form.get('input').element.value).toBe('triage')

    const link = Promise.withResolvers<string | null>()
    vi.spyOn(slack, 'linkChannel').mockReturnValue(link.promise)
    wrapper.findComponent({ name: 'QSelect' }).vm.$emit('update:model-value', 'C2')
    await wrapper.setProps({ slackChannelId: 'C3', slackTriggerText: null })
    link.resolve('C2')
    await flushPromises()
    expect(update).not.toHaveBeenCalled()
  })

  it('hides the mirror select while no channel is linked', async () => {
    const { wrapper } = await mountWith(null)
    expect(wrapper.find('[data-test="workspace-slack-question-mirror"]').exists()).toBe(false)
  })

  it('shows the mirror select for a linked channel and saves a new mode', async () => {
    const { wrapper, setMirror, update } = await mountWith('C1')
    expect(wrapper.find('[data-test="workspace-slack-question-mirror"]').exists()).toBe(true)
    const mirror = wrapper.findAllComponents({ name: 'QSelect' }).at(-1)!
    mirror.vm.$emit('update:model-value', 'always')
    await new Promise((r) => setTimeout(r))
    expect(setMirror).toHaveBeenCalledWith('w1', 'always')
    expect(update).toHaveBeenCalledWith('w1', { slackQuestionMirror: 'always' })
  })
})
