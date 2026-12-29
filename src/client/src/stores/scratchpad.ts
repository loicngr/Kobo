import { defineStore } from 'pinia'
import { apiFetch } from 'src/utils/api'
import { ref } from 'vue'
import type { ScratchpadFile, ScratchpadFilesPage, ScratchpadShareLink } from '../../../shared/scratchpad'

const PAGE = 50
export const scratchpadContentUrl = (file: ScratchpadFile, download = false) =>
  `/api/scratchpad/${encodeURIComponent(file.id)}/content?${download ? 'download=1' : `v=${encodeURIComponent(file.updatedAt)}`}`

export const useScratchpadStore = defineStore('scratchpad', () => {
  const files = ref<ScratchpadFile[]>([])
  const hasMore = ref(false)
  const loading = ref(false)
  const loaded = ref(false)
  const error = ref('')
  let version = 0

  async function load(more = false): Promise<void> {
    const current = ++version
    loading.value = true
    error.value = ''
    const next = more ? [...files.value] : []
    // A refresh keeps what the reader already unrolled.
    const wanted = more ? next.length + PAGE : Math.max(PAGE, files.value.length)
    try {
      let page: ScratchpadFilesPage
      do {
        const query = new URLSearchParams({
          limit: String(Math.min(100, wanted - next.length)),
          offset: String(next.length),
        })
        page = await apiFetch<ScratchpadFilesPage>(`/api/scratchpad?${query}`)
        if (current !== version) return
        next.push(...page.files)
      } while (page.hasMore && page.files.length && next.length < wanted)
      files.value = [...new Map(next.map((file) => [file.id, file])).values()]
      hasMore.value = page.hasMore
      loaded.value = true
    } catch (e) {
      if (current === version) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (current === version) loading.value = false
    }
  }

  async function refresh(): Promise<void> {
    // A load in progress may have missed this change: start it again.
    if (loaded.value || loading.value) await load()
  }

  async function remove(file: ScratchpadFile): Promise<void> {
    await apiFetch(`/api/scratchpad/${encodeURIComponent(file.id)}`, { method: 'DELETE' })
    await load()
  }

  async function share(file: ScratchpadFile, days: number | null): Promise<ScratchpadShareLink> {
    const link = await apiFetch<ScratchpadShareLink>(`/api/scratchpad/${encodeURIComponent(file.id)}/share`, {
      method: 'POST',
      body: { days },
    })
    files.value = files.value.map((item) => (item.id === link.file.id ? link.file : item))
    void load()
    return link
  }

  async function revoke(file: ScratchpadFile): Promise<void> {
    await apiFetch(`/api/scratchpad/${encodeURIComponent(file.id)}/share`, { method: 'DELETE' })
    await load()
  }

  return { files, hasMore, loading, loaded, error, load, refresh, remove, share, revoke }
})
