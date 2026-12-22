import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import StaleSessionBanner from '../components/StaleSessionBanner.vue'
import en from '../i18n/en'
import { type AgentSession, useWorkspaceStore } from '../stores/workspace'

function session(id: string, startedAt: string, endedAt: string | null, status = 'completed'): AgentSession {
  return { id, workspaceId: 'ws-1', startedAt, endedAt, status, pid: null, engineSessionId: id, name: null }
}
function mountBanner() {
  return mount(StaleSessionBanner, {
    props: { workspaceId: 'ws-1' },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: {
        'q-banner': { template: '<div class="banner"><slot /><slot name="action" /></div>' },
        'q-icon': true,
        'q-btn': { template: '<button />' },
      },
    },
  })
}
beforeEach(() => {
  setActivePinia(createPinia())
  const store = useWorkspaceStore()
  store.selectedWorkspaceId = 'ws-1'
  store.selectedSessionId = 'original'
  store.sessions = [
    session('review', '2026-09-17T10:00:00Z', '2026-09-17T10:05:00Z'),
    session('original', '2026-09-17T09:00:00Z', '2026-09-17T10:06:00Z'),
  ]
})

it('does not call an empty new session a previous conversation', () => {
  const store = useWorkspaceStore()
  store.sessions[1]!.activationOrder = 2
  store.sessions.unshift(session('draft', '2026-09-17T10:07:00Z', null, 'idle'))
  store.selectedSessionId = 'draft'
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(false)
  view.unmount()
})

it('offers the running primary from a new empty session, excluding a parallel reviewer', async () => {
  const store = useWorkspaceStore()
  store.sessions[1]!.status = 'running'
  store.sessions.unshift(
    { ...session('reviewer', '2026-09-17T10:08:00Z', null, 'running'), role: 'parallel-review' },
    session('draft', '2026-09-17T10:07:00Z', null, 'idle'),
  )
  store.selectedSessionId = 'draft'
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(true)
  expect(view.text()).toContain(en['staleSessionBanner.otherRunning'])
  await view.get('button').trigger('click')
  expect(store.selectedSessionId).toBe('original')
  expect(view.find('.banner').exists()).toBe(false)
  view.unmount()
})

it('loads the confirmed active session if it has not yet appeared in the list', async () => {
  const store = useWorkspaceStore()
  store.sessions = [session('draft', '2026-09-17T10:07:00Z', null, 'idle')]
  store.selectedSessionId = 'draft'
  store.applyAgentLiveness('ws-1', {
    agentSessionId: 'running',
    status: 'running',
    startedAt: '2026-09-17T10:08:00Z',
    lastEventAt: '2026-09-17T10:08:00Z',
  })
  const load = vi.spyOn(store, 'fetchSessions').mockResolvedValue()
  const view = mountBanner()
  await view.get('button').trigger('click')
  expect(load).toHaveBeenCalledWith('ws-1', 'running')
  expect(store.selectedSessionId).toBe('draft')
  view.unmount()
})

it('recognizes the returned original session after completion and reload without live events', () => {
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(false)
  view.unmount()
})

it('recognizes a restored source without rewriting its earlier end time', () => {
  const store = useWorkspaceStore()
  store.sessions[1]!.endedAt = '2026-09-17T09:05:00Z'
  Object.assign(store.sessions[0]!, { activationOrder: 2 })
  Object.assign(store.sessions[1]!, { activationOrder: 3 })
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(false)
  view.unmount()
})

it('recognizes the original session while the review summary is running', () => {
  const store = useWorkspaceStore()
  store.sessions[1]!.status = 'running'
  store.sessions[1]!.endedAt = null
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(false)
  view.unmount()
})

it('jumps from the temporary review to the returned original conversation', async () => {
  const store = useWorkspaceStore()
  store.selectedSessionId = 'review'
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(true)
  await view.find('button').trigger('click')
  expect(store.selectedSessionId).toBe('original')
  view.unmount()
})

it('keeps warning when the user views an older session without a return', () => {
  useWorkspaceStore().sessions[1]!.endedAt = '2026-09-17T09:05:00Z'
  const view = mountBanner()
  expect(view.find('.banner').exists()).toBe(true)
  view.unmount()
})
