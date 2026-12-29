// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import * as quasar from 'quasar'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import type { ScratchpadFile } from '../../../shared/scratchpad'
import type { UserNote } from '../../../shared/user-notes'
import NotesPanel from '../components/NotesPanel.vue'
import ScratchpadPanel from '../components/ScratchpadPanel.vue'
import en from '../i18n/en'
import { useScratchpadStore } from '../stores/scratchpad'
import { useUserNotesStore } from '../stores/user-notes'
import { hasUnsavedWork } from '../utils/unsaved-guard'

// Real Quasar components: outside Vite's plugin, 'quasar' resolves to the server build.
vi.mock('quasar', () => vi.importActual<typeof import('quasar')>('quasar/dist/quasar.client.js'))
const api = vi.hoisted(() => ({ apiFetch: vi.fn(), apiFetchResponse: vi.fn() }))
vi.mock('src/utils/api', async (original) => ({ ...(await original<object>()), ...api }))
const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }))
vi.mock('src/utils/sprint-navigation', () => ({ navigateToWorkspaceTarget: navigate }))
vi.mock('vue-router', () => ({ useRouter: () => ({}) }))

const note = (id: string, extra: Partial<UserNote> = {}): UserNote => ({
  id,
  workspaceId: 'w1',
  workspaceName: 'Mission',
  sessionId: 's1',
  author: 'agent',
  title: `Title ${id}`,
  body: '**Body**',
  importance: 'normal',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: `2026-12-01T10:00:0${id}.000Z`,
  readAt: null,
  ...extra,
})
const file = (extra: Partial<ScratchpadFile> = {}): ScratchpadFile => ({
  id: 'f1',
  workspaceId: 'w1',
  workspaceName: 'Mission',
  name: 'plan.md',
  description: '',
  kind: 'markdown',
  size: 2048,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  share: null,
  ...extra,
})
const page = (notes: UserNote[], unread = notes.length) => ({ notes, unread, hasMore: false })
const mountPanel = (component: object) =>
  mount(component, {
    attachTo: document.body,
    global: {
      plugins: [
        createI18n({ legacy: false, locale: 'en', flatJson: true, messages: { en: { ...en } } }),
        [quasar.Quasar, { components: quasar, directives: { ClosePopup: quasar.ClosePopup } }] as never,
      ],
    },
  })
const click = async (wrapper: ReturnType<typeof mountPanel>, label: string) => {
  await wrapper
    .findAll('button, a')
    .find((b) => b.text().includes(label))!
    .trigger('click')
  await flushPromises()
}

beforeEach(() => {
  document.body.innerHTML = ''
  setActivePinia(createPinia())
  vi.resetAllMocks()
})

describe('user notes store', () => {
  it('refreshes only the badge until the page was opened', async () => {
    const store = useUserNotesStore()
    api.apiFetch.mockResolvedValue(page([note('1')], 4))
    await store.refresh()
    expect(api.apiFetch).toHaveBeenCalledWith('/api/notes?limit=1&unread=1')
    expect([store.unread, store.notes.length]).toEqual([4, 0])
    await store.load()
    await store.refresh()
    expect(store.notes).toHaveLength(1)
  })

  it('ignores a stale answer', async () => {
    const store = useUserNotesStore()
    let first!: (value: unknown) => void
    api.apiFetch.mockReturnValueOnce(new Promise((resolve) => (first = resolve))).mockResolvedValueOnce(page([]))
    const stale = store.load()
    await store.setUnreadOnly(false)
    first(page([note('1')]))
    await stale
    expect(store.notes).toEqual([])
  })

  it('marks as read only what was loaded, and shows a note the user writes', async () => {
    const store = useUserNotesStore()
    api.apiFetch.mockResolvedValue(page([note('3', { importance: 'important' }), note('7'), note('5')]))
    await store.load()
    await store.markAllRead()
    expect(api.apiFetch).toHaveBeenCalledWith('/api/notes/read-all', {
      method: 'POST',
      body: { through: '2026-12-01T10:00:07.000Z' },
    })
    await store.save({ title: 'mine', body: '', importance: 'normal' })
    expect(store.unreadOnly).toBe(false)
  })
})

describe('NotesPanel', () => {
  it('renders unread notes safely, marks one read and opens its conversation', async () => {
    api.apiFetch.mockResolvedValue(page([note('1', { body: '<img src=x onerror=alert(1)> **bold**' })]))
    const wrapper = mountPanel(NotesPanel)
    await flushPromises()
    expect(wrapper.html()).toContain('<strong>bold</strong>')
    expect(wrapper.html()).not.toContain('onerror')
    expect(wrapper.text()).not.toContain('Edit note')
    await click(wrapper, 'Mark as read')
    expect(api.apiFetch).toHaveBeenCalledWith('/api/notes/1', {
      method: 'PATCH',
      body: { read: true, seen: '2026-12-01T10:00:01.000Z' },
    })
    await click(wrapper, 'Open the conversation')
    expect(navigate).toHaveBeenCalledWith({}, { workspaceId: 'w1', sessionId: 's1' })
    wrapper.unmount()
  })

  it('falls back to all notes when nothing is unread', async () => {
    api.apiFetch
      .mockResolvedValueOnce(page([]))
      .mockResolvedValue(page([note('1', { readAt: 'x', author: 'user' })], 0))
    const wrapper = mountPanel(NotesPanel)
    await flushPromises()
    expect(useUserNotesStore().unreadOnly).toBe(false)
    expect(wrapper.text()).toContain('Edit note')
    wrapper.unmount()
  })
})

describe('ScratchpadPanel', () => {
  it('shows HTML files as text, never as a document', async () => {
    api.apiFetch.mockResolvedValue({ files: [file({ name: 'x.html', kind: 'text' })], hasMore: false })
    api.apiFetchResponse.mockResolvedValue(new Response('<script>window.pwned = 1</script>'))
    const wrapper = mountPanel(ScratchpadPanel)
    await flushPromises()
    expect(wrapper.text()).toContain('2.0 KB')
    expect(wrapper.find('a[href="/api/scratchpad/f1/content?download=1"]').exists()).toBe(true)
    await click(wrapper, 'View')
    expect(document.querySelector('.viewer-text')?.textContent).toBe('<script>window.pwned = 1</script>')
    wrapper.unmount()
  })

  it('creates a link and says when it opens on this device only', async () => {
    api.apiFetch.mockResolvedValueOnce({ files: [file()], hasMore: false })
    const wrapper = mountPanel(ScratchpadPanel)
    await flushPromises()
    await click(wrapper, 'Share')
    api.apiFetch.mockResolvedValueOnce({ file: file(), path: '/api/share/tok', baseUrl: null, localOnly: true })
    api.apiFetch.mockResolvedValue({ files: [file()], hasMore: false })
    ;[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Create the link'))!.click()
    await flushPromises()
    expect(api.apiFetch).toHaveBeenCalledWith('/api/scratchpad/f1/share', { method: 'POST', body: { days: 7 } })
    expect(document.querySelector<HTMLInputElement>('.share-dialog input')?.value).toBe(
      `${window.location.origin}/api/share/tok`,
    )
    expect(document.querySelector('.share-dialog [role=alert]')?.textContent).toContain('only opens on this device')
    // Quasar also reports the focus of the copy button, which is inside the field.
    const input = document.querySelector<HTMLInputElement>('.share-dialog input')!
    const select = vi.spyOn(input, 'select')
    const errors = vi.fn()
    wrapper.vm.$.appContext.config.errorHandler = errors
    document.querySelector<HTMLElement>('.share-dialog .q-field button')!.focus()
    await flushPromises()
    expect(errors).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    input.click()
    expect(select).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('does not fetch the files again on a change before the page was opened', async () => {
    await useScratchpadStore().refresh()
    expect(api.apiFetch).not.toHaveBeenCalled()
  })
})

describe('changes that arrive at the wrong moment', () => {
  const deferred = () => {
    let resolve!: (value: unknown) => void
    return { promise: new Promise((r) => (resolve = r)), resolve: (value: unknown) => resolve(value) }
  }
  beforeEach(() => {
    vi.resetAllMocks()
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  it('starts the first load again when a note arrives during it', async () => {
    const [stale, fresh] = [deferred(), deferred()]
    api.apiFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    const store = useUserNotesStore()
    const first = store.load()
    const second = store.refresh()
    fresh.resolve(page([note('1'), note('2')]))
    await second
    stale.resolve(page([note('1')]))
    await first
    expect([store.notes.length, store.unread]).toEqual([2, 2])
  })

  it('starts the first load again when a file arrives during it', async () => {
    const [stale, fresh] = [deferred(), deferred()]
    api.apiFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    const store = useScratchpadStore()
    const first = store.load()
    const second = store.refresh()
    fresh.resolve({ files: [file(), file({ id: 'f2' })], hasMore: false })
    await second
    stale.resolve({ files: [file()], hasMore: false })
    await first
    expect(store.files).toHaveLength(2)
  })

  it('ignores a late badge answer', async () => {
    const [stale, fresh] = [deferred(), deferred()]
    api.apiFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
    const store = useUserNotesStore()
    const all = [store.refresh(), store.refresh()]
    fresh.resolve(page([], 5))
    stale.resolve(page([], 1))
    await Promise.all(all)
    expect(store.unread).toBe(5)
  })

  it('keeps everything the reader unrolled when it refreshes', async () => {
    const all = Array.from({ length: 150 }, (_, i) => note(String(i)))
    const files = all.map(({ id }) => file({ id }))
    api.apiFetch.mockImplementation(async (url: string) => {
      const query = new URL(url, 'http://kobo').searchParams
      const [from, limit] = [Number(query.get('offset')), Number(query.get('limit'))]
      const slice = <T>(list: T[]) => list.slice(from, from + limit)
      return { notes: slice(all), files: slice(files), unread: 150, hasMore: from + limit < 150 }
    })
    for (const store of [useUserNotesStore(), useScratchpadStore()]) {
      await store.load()
      await store.load(true)
      await store.load(true)
      await store.refresh()
      expect('notes' in store ? store.notes : store.files).toHaveLength(150)
      expect(store.hasMore).toBe(false)
    }
  })

  it('says which version of a note was read, and reloads it when it has changed', async () => {
    api.apiFetch.mockRejectedValueOnce(new Error('changed')).mockResolvedValueOnce(page([note('2')]))
    const store = useUserNotesStore()
    await expect(store.setRead(note('1'), true)).rejects.toThrow('changed')
    expect(api.apiFetch).toHaveBeenNthCalledWith(1, '/api/notes/1', {
      method: 'PATCH',
      body: { read: true, seen: '2026-12-01T10:00:01.000Z' },
    })
    expect(store.notes[0].id).toBe('2')
  })

  it('locks the draft while it is saved, and protects it when leaving', async () => {
    api.apiFetch.mockResolvedValue(page([]))
    const wrapper = mountPanel(NotesPanel)
    await flushPromises()
    await wrapper.get('[data-tour="notes-new"]').trigger('click')
    await flushPromises()
    expect(hasUnsavedWork()).toBe(false)
    const input = document.querySelector<HTMLInputElement>('.note-dialog input')!
    input.value = 'Mine'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    expect(hasUnsavedWork()).toBe(true)
    const saving = deferred()
    api.apiFetch.mockReturnValueOnce(saving.promise)
    document.querySelector('.note-dialog form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flushPromises()
    expect(input.disabled).toBe(true)
    expect(document.querySelector<HTMLButtonElement>('.note-dialog button[type="button"]')!.disabled).toBe(true)
    saving.resolve({})
    await flushPromises()
    expect(hasUnsavedWork()).toBe(false)
    wrapper.unmount()
  })

  it('follows a link created or turned off in another tab', async () => {
    const share = (createdAt: string) => ({ createdAt, expiresAt: null })
    api.apiFetch.mockResolvedValue({ files: [file()], hasMore: false })
    const wrapper = mountPanel(ScratchpadPanel)
    await flushPromises()
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes(en['scratchpad.share']))!
      .trigger('click')
    await flushPromises()
    const dialog = () => document.querySelector('.share-dialog')!
    expect(dialog().textContent).toContain(en['scratchpad.createLink'])
    const store = useScratchpadStore()
    store.files = [file({ share: share('1') })]
    await flushPromises()
    expect(dialog().textContent).toContain(en['scratchpad.replaceLink'])
    const shared = file({ share: share('2') })
    api.apiFetch.mockImplementation(async (_url: string, options?: { method: string }) =>
      options?.method === 'POST'
        ? { file: shared, path: '/api/share/t', baseUrl: null, localOnly: false }
        : { files: [shared], hasMore: false },
    )
    ;[...dialog().querySelectorAll('button')]
      .find((b) => b.textContent!.includes(en['scratchpad.replaceLink']))!
      .click()
    await flushPromises()
    expect(document.querySelector('[data-share-link]')).not.toBeNull()
    store.files = [file()]
    await flushPromises()
    expect(document.querySelector('[data-share-link]')).toBeNull()
    wrapper.unmount()
  })
})
