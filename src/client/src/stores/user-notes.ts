import { defineStore } from 'pinia'
import { apiFetch } from 'src/utils/api'
import { ref } from 'vue'
import type { NoteImportance, UserNote, UserNotesPage } from '../../../shared/user-notes'

const PAGE = 50
export type NoteDraft = { title: string; body: string; importance: NoteImportance }

export const useUserNotesStore = defineStore('user-notes', () => {
  const notes = ref<UserNote[]>([])
  const unread = ref(0)
  const unreadByWorkspace = ref<Record<string, number>>({})
  const unreadOnly = ref(true)
  const hasMore = ref(false)
  const loading = ref(false)
  const loaded = ref(false)
  const error = ref('')
  let version = 0

  async function load(more = false): Promise<void> {
    const current = ++version
    loading.value = true
    error.value = ''
    const next = more ? [...notes.value] : []
    // A refresh keeps what the reader already unrolled.
    const wanted = more ? next.length + PAGE : Math.max(PAGE, notes.value.length)
    try {
      let page: UserNotesPage
      do {
        const query = new URLSearchParams({
          limit: String(Math.min(100, wanted - next.length)),
          offset: String(next.length),
        })
        if (unreadOnly.value) query.set('unread', '1')
        page = await apiFetch<UserNotesPage>(`/api/notes?${query}`)
        if (current !== version) return
        next.push(...page.notes)
      } while (page.hasMore && page.notes.length && next.length < wanted)
      notes.value = [...new Map(next.map((note) => [note.id, note])).values()]
      hasMore.value = page.hasMore
      unread.value = page.unread
      unreadByWorkspace.value = page.unreadByWorkspace
      loaded.value = true
    } catch (e) {
      if (current === version) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (current === version) loading.value = false
    }
  }

  /** The list only while a page shows it, the badge always. */
  async function refresh(): Promise<void> {
    // A load in progress may have missed this change: start it again.
    if (loaded.value || loading.value) return load()
    const current = ++version
    try {
      const page = await apiFetch<UserNotesPage>('/api/notes?limit=1&unread=1')
      if (current !== version) return
      unread.value = page.unread
      unreadByWorkspace.value = page.unreadByWorkspace
    } catch {
      // The badge is refreshed again on reconnect and on the next change.
    }
  }

  function setUnreadOnly(value: boolean): Promise<void> {
    unreadOnly.value = value
    notes.value = []
    return load()
  }

  async function save(draft: NoteDraft, id?: string): Promise<void> {
    await apiFetch(id ? `/api/notes/${encodeURIComponent(id)}` : '/api/notes', {
      method: id ? 'PATCH' : 'POST',
      body: draft,
    })
    // A note written by the user is already read: show it.
    if (!id && unreadOnly.value) await setUnreadOnly(false)
    else await load()
  }

  async function setRead(note: UserNote, read: boolean): Promise<void> {
    try {
      // `seen` keeps a version that arrived meanwhile unread.
      const body = read ? { read, seen: note.updatedAt } : { read }
      await apiFetch(`/api/notes/${encodeURIComponent(note.id)}`, { method: 'PATCH', body })
    } finally {
      await load()
    }
  }

  async function markAllRead(): Promise<void> {
    // Only what is on screen: a note that arrives meanwhile stays unread.
    const through = notes.value
      .map((note) => note.updatedAt)
      .sort()
      .at(-1)
    if (!through) return
    await apiFetch('/api/notes/read-all', { method: 'POST', body: { through } })
    await load()
  }

  async function remove(note: UserNote): Promise<void> {
    await apiFetch(`/api/notes/${encodeURIComponent(note.id)}`, { method: 'DELETE' })
    await load()
  }

  return {
    notes,
    unread,
    unreadByWorkspace,
    unreadOnly,
    hasMore,
    loading,
    loaded,
    error,
    load,
    refresh,
    setUnreadOnly,
    save,
    setRead,
    markAllRead,
    remove,
  }
})
