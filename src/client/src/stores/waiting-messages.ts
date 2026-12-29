import { defineStore } from 'pinia'
import { apiFetch } from 'src/utils/api'
import { ref } from 'vue'
import type { WaitingSummary } from '../../../shared/workspace-message-types'

/** Messages from other agents that a workspace cannot receive yet, counted per workspace. */
export const useWaitingMessagesStore = defineStore('waiting-messages', () => {
  const waiting = ref<Record<string, WaitingSummary>>({})
  let loads = 0
  let events = 0

  async function refresh(): Promise<void> {
    const current = ++loads
    try {
      let next: Record<string, WaitingSummary>
      let seen: number
      do {
        seen = events
        next = await apiFetch<Record<string, WaitingSummary>>('/api/workspace-messages/waiting')
        // An event arrived meanwhile: this answer may be older.
      } while (current === loads && seen !== events)
      if (current === loads) waiting.value = next
    } catch {
      // Counted again on reconnect and on the next change.
    }
  }

  function apply({ workspaceId, count, held }: WaitingSummary & { workspaceId: string }): void {
    events++
    const { [workspaceId]: _, ...others } = waiting.value
    waiting.value = count ? { ...others, [workspaceId]: { count, held } } : others
  }

  return { waiting, refresh, apply }
})
