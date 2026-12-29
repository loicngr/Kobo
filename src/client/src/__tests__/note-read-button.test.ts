// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import * as quasar from 'quasar'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import ToolCallItem from '../components/items/ToolCallItem.vue'
import en from '../i18n/en'
import { useUserNotesStore } from '../stores/user-notes'
import { ApiError } from '../utils/api'

// Real Quasar components: outside Vite's plugin, 'quasar' resolves to the server build.
vi.mock('quasar', () => vi.importActual<typeof import('quasar')>('quasar/dist/quasar.client.js'))
const api = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock('src/utils/api', async (original) => ({ ...(await original<object>()), ...api }))

const V1 = '2026-12-29T10:19:00.000Z'
const result = { note_id: 'n1', title: 'Check', body: 'Text', read: false, updated_at: V1 }
const blocks = [{ type: 'text', text: JSON.stringify(result) }]
let stored: { id: string; updatedAt: string; readAt: string | null } | null

const mountItem = (
  output: unknown,
  extra: Record<string, unknown> = {},
  name = 'mcp__kobo-tasks__leave_note_for_user',
) =>
  mount(ToolCallItem, {
    props: {
      item: { type: 'tool', toolCallId: 't1', name, input: { title: 'Check' }, result: { output, isError: false } },
      ...extra,
    },
    global: {
      plugins: [
        createI18n({ legacy: false, locale: 'en', messages: { en } }),
        [quasar.Quasar, { components: quasar, plugins: { Notify: quasar.Notify } }] as never,
      ],
    },
  })
const button = (w: ReturnType<typeof mountItem>) => w.find('[data-testid="note-read-button"]')

describe('read state of a note in the chat', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    stored = { id: 'n1', updatedAt: V1, readAt: null }
    api.apiFetch.mockReset().mockImplementation(async (url: string, options?: { body: { read: boolean } }) => {
      if (url.startsWith('/api/notes?')) return { notes: [], hasMore: false, unread: 0, unreadByWorkspace: {} }
      if (!stored) throw new ApiError('Not found', 404, undefined, '')
      if (options) stored = { ...stored, readAt: options.body.read ? V1 : null }
      return stored
    })
  })

  it.each([
    ['Claude and Vibe', blocks],
    ['Codex', { content: blocks }],
    ['plain text', JSON.stringify(result)],
  ])('shows and changes the read state (%s)', async (_engine, output) => {
    const line = mountItem(output)
    await flushPromises()
    expect(button(line).attributes('aria-label')).toBe('Mark as read')
    await button(line).trigger('click')
    await flushPromises()
    expect(api.apiFetch).toHaveBeenCalledWith('/api/notes/n1', { method: 'PATCH', body: { read: true, seen: V1 } })
    expect(button(line).attributes('aria-label')).toBe('Mark as unread')
    // The click does not unfold the line.
    expect(line.find('.tool-output').exists()).toBe(false)
    line.unmount()
  })

  it('follows a change made elsewhere', async () => {
    const line = mountItem(blocks)
    await flushPromises()
    stored = { id: 'n1', updatedAt: V1, readAt: V1 }
    await useUserNotesStore().refresh()
    await flushPromises()
    expect(button(line).attributes('aria-label')).toBe('Mark as unread')
    line.unmount()
  })

  it('shows nothing for a deleted note, an older version, a saved copy or another tool', async () => {
    stored = { id: 'n1', updatedAt: '2026-12-29T11:00:00.000Z', readAt: null }
    const older = mountItem(blocks)
    await flushPromises()
    expect(button(older).exists()).toBe(false)
    stored = null
    const deleted = mountItem(blocks)
    await flushPromises()
    expect(button(deleted).exists()).toBe(false)
    api.apiFetch.mockClear()
    mountItem(blocks, { staticContent: true })
    mountItem(blocks, {}, 'mcp__kobo-tasks__list_tasks')
    mountItem('Error: refused')
    await flushPromises()
    expect(api.apiFetch).not.toHaveBeenCalled()
  })
})
