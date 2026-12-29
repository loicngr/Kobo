// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import * as quasar from 'quasar'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import WaitingMessagesPanel from '../components/WaitingMessagesPanel.vue'
import en from '../i18n/en'
import { useWaitingMessagesStore } from '../stores/waiting-messages'
import { useWorkspaceStore } from '../stores/workspace'

// Real Quasar components: outside Vite's plugin, 'quasar' resolves to the server build.
vi.mock('quasar', () => vi.importActual<typeof import('quasar')>('quasar/dist/quasar.client.js'))
const api = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('src/utils/api', async (original) => ({ ...(await original<object>()), ...api }))

const message = (id: string, content: string, workspaceId?: string) => ({
  id,
  createdAt: '2026-12-01T10:00:00.000Z',
  content,
  held: false,
  source: { kind: 'mcp', clientName: 'claude', transport: 'stdio', ...(workspaceId ? { workspaceId } : {}) },
})
const mountPanel = () => {
  const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
  return mount(WaitingMessagesPanel, {
    props: { workspaceId: 'w1' },
    global: { plugins: [i18n, [quasar.Quasar, { components: quasar }] as never] },
  })
}

describe('waiting messages', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    api.apiFetch.mockReset()
    useWorkspaceStore().workspaces = [
      { id: 'w1', name: 'Mission', status: 'awaiting-user' },
      { id: 'w2', name: 'Backend', status: 'executing' },
    ] as never
  })

  it('stays hidden until a message waits, then lists text and sender on demand', async () => {
    const store = useWaitingMessagesStore()
    const panel = mountPanel()
    expect(panel.text()).toBe('')
    store.apply({ workspaceId: 'w1', count: 2, held: false })
    await flushPromises()
    expect(panel.text()).toContain('2 messages waiting')
    expect(panel.text()).toContain('once you have answered')
    expect(api.apiFetch).not.toHaveBeenCalled()
    api.apiFetch.mockResolvedValue([message('a', 'API **ready**', 'w2'), message('b', 'Ping')])
    await panel.get('button').trigger('click')
    await flushPromises()
    expect(api.apiFetch).toHaveBeenCalledWith('/api/workspace-messages/waiting/w1')
    expect(panel.text()).toContain('Backend')
    expect(panel.find('strong').text()).toBe('ready')
    expect(panel.text()).toContain('External LLM · claude')

    // An open panel follows the queue, and disappears with its last message.
    api.apiFetch.mockResolvedValue([message('b', 'Ping')])
    store.apply({ workspaceId: 'w1', count: 1, held: true })
    await flushPromises()
    expect(panel.text()).not.toContain('Backend')
    expect(panel.text()).toContain('1 message waiting')
    expect(panel.text()).toContain('next time the agent runs')
    store.apply({ workspaceId: 'w1', count: 0, held: false })
    await flushPromises()
    expect(panel.text()).toBe('')
    panel.unmount()
  })

  it('says so when the texts cannot be loaded, and never shows those of another workspace', async () => {
    const store = useWaitingMessagesStore()
    store.apply({ workspaceId: 'w1', count: 1, held: false })
    store.apply({ workspaceId: 'w2', count: 1, held: false })
    const panel = mountPanel()
    api.apiFetch.mockRejectedValueOnce(new Error('Offline'))
    await panel.get('button').trigger('click')
    await flushPromises()
    expect(panel.get('[role="alert"]').text()).toContain('Offline')
    let answer = (_: unknown) => {}
    api.apiFetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    store.apply({ workspaceId: 'w1', count: 1, held: false })
    await flushPromises()
    await panel.setProps({ workspaceId: 'w2' })
    answer([message('a', 'For w1')])
    await flushPromises()
    expect(panel.text()).not.toContain('For w1')
    panel.unmount()
  })

  it('keeps an event received while the counts were loading', async () => {
    const store = useWaitingMessagesStore()
    let answer = (_: unknown) => {}
    api.apiFetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    api.apiFetch.mockResolvedValueOnce({ w1: { count: 3, held: false } })
    const loading = store.refresh()
    store.apply({ workspaceId: 'w1', count: 3, held: false })
    answer({ w1: { count: 1, held: false }, w2: { count: 1, held: false } })
    await loading
    expect(store.waiting).toEqual({ w1: { count: 3, held: false } })
  })
})
