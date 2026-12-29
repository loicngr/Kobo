<template>
  <q-btn
    v-if="note"
    flat
    dense
    round
    size="xs"
    :icon="note.readAt ? 'mark_email_read' : 'mark_email_unread'"
    :color="note.readAt ? 'kobo-3' : 'primary'"
    :disable="busy"
    :aria-label="action"
    data-testid="note-read-button"
    @click.stop="toggle"
  >
    <q-tooltip>{{ t(note.readAt ? 'notes.stateRead' : 'notes.stateUnread') }} &middot; {{ action }}</q-tooltip>
  </q-btn>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useUserNotesStore } from 'src/stores/user-notes'
import { apiFetch } from 'src/utils/api'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { UserNote } from '../../../../shared/user-notes'

const props = defineProps<{ noteId: string; updatedAt: string }>()
const { t } = useI18n()
const $q = useQuasar()
const store = useUserNotesStore()
const note = ref<UserNote | null>(null)
const busy = ref(false)
let version = 0

const action = computed(() => t(note.value?.readAt ? 'notes.markUnread' : 'notes.markRead'))

async function load(): Promise<void> {
  const current = ++version
  // Deleted or unreachable: say nothing rather than a wrong state.
  const next = await apiFetch<UserNote>(`/api/notes/${encodeURIComponent(props.noteId)}`).catch(() => null)
  // A later version has its own line in the chat.
  if (current === version) note.value = next?.updatedAt === props.updatedAt ? next : null
}

async function toggle(): Promise<void> {
  if (!note.value) return
  busy.value = true
  try {
    await store.setRead(note.value, !note.value.readAt)
  } catch (error) {
    $q.notify({
      type: 'negative',
      position: 'top',
      message: t('notes.actionFailed', { message: error instanceof Error ? error.message : String(error) }),
    })
  } finally {
    busy.value = false
  }
}

// The store replaces its counts after every change of a note, made here or elsewhere.
watch([() => props.noteId, () => props.updatedAt, () => store.unreadByWorkspace], load, { immediate: true })
</script>
