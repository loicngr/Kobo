<template>
  <section>
    <div class="row items-center q-gutter-sm q-mb-md">
      <q-btn-toggle
        :model-value="store.unreadOnly"
        dense
        no-caps
        unelevated
        padding="xs md"
        toggle-color="primary"
        color="kobo-surface-2"
        text-color="kobo-2"
        :aria-label="t('notes.filter')"
        :options="[
          { label: `${t('notes.unread')} (${store.unread})`, value: true },
          { label: t('notes.all'), value: false },
        ]"
        @update:model-value="store.setUnreadOnly"
      />
      <q-space />
      <q-btn
        flat
        dense
        no-caps
        icon="done_all"
        :label="t('notes.markAllRead')"
        :disable="busy || !store.notes.some((note) => !note.readAt)"
        @click="run(() => store.markAllRead())"
      />
      <q-btn flat dense no-caps icon="add" data-tour="notes-new" :label="t('notes.new')" @click="edit()" />
    </div>
    <p class="text-caption text-kobo-3">{{ t('notes.hint') }}</p>

    <p v-if="store.error" role="alert" class="text-kobo-danger">
      {{ t('notes.loadFailed', { message: store.error }) }}
      <q-btn flat dense no-caps :label="t('common.retry')" @click="store.load()" />
    </p>
    <p v-if="store.loading && !store.notes.length" role="status" class="text-kobo-3">{{ t('common.loading') }}</p>
    <p v-else-if="!store.error && !store.notes.length" class="text-kobo-3">
      {{ t(store.unreadOnly ? 'notes.emptyUnread' : 'notes.empty') }}
    </p>

    <q-list separator>
      <q-item v-for="note in store.notes" :key="note.id" class="q-px-none q-py-md" :data-note="note.id">
        <q-item-section>
          <div class="row items-center no-wrap q-gutter-x-sm">
            <q-icon v-if="note.importance === 'important'" name="priority_high" color="warning" size="16px" :aria-label="t('notes.important')" />
            <h2 class="note-title q-my-none" :class="note.readAt ? 'text-weight-regular' : 'text-weight-bold'">{{ note.title }}</h2>
          </div>
          <div class="text-caption text-kobo-3">
            {{ note.author === 'user' ? t('notes.you') : (note.workspaceName ?? t('notes.agent')) }} ·
            <time :datetime="note.updatedAt" :title="new Date(note.updatedAt).toLocaleString()">{{ timeAgo(note.updatedAt) }}</time>
          </div>
          <MarkdownContent v-if="note.body" :source="note.body" class="q-mt-sm" />
          <div class="row q-gutter-xs q-mt-xs">
            <q-btn
              v-if="note.workspaceId"
              flat dense no-caps size="sm" icon="forum" :label="t('notes.openConversation')" :disable="busy"
              @click="open(note)"
            />
            <q-btn
              flat dense no-caps size="sm" :icon="note.readAt ? 'mark_email_unread' : 'done'"
              :label="t(note.readAt ? 'notes.markUnread' : 'notes.markRead')" :disable="busy"
              @click="run(() => store.setRead(note, !note.readAt))"
            />
            <q-btn
              flat dense no-caps size="sm" icon="content_copy" :label="t('common.copy')"
              @click="copyToClipboard($q, t, [note.title, note.body].filter(Boolean).join('\n\n'))"
            />
            <q-btn
              v-if="note.author === 'user'"
              flat dense no-caps size="sm" icon="edit" :label="t('notes.edit')" :disable="busy" @click="edit(note)"
            />
            <q-btn
              flat dense no-caps size="sm" icon="delete" :label="t('common.delete')" :disable="busy" @click="remove(note)"
            />
          </div>
        </q-item-section>
      </q-item>
    </q-list>
    <q-btn v-if="store.hasMore" flat no-caps :label="t('notes.more')" :loading="store.loading" @click="store.load(true)" />

    <q-dialog v-model="editing" :persistent="dirty || busy">
      <q-card class="note-dialog">
        <q-form @submit="submit">
          <q-card-section class="text-h6">{{ t(draftId ? 'notes.edit' : 'notes.new') }}</q-card-section>
          <q-card-section class="q-pt-none q-gutter-y-md">
            <q-input v-model="draft.title" dense outlined autofocus :disable="busy" :label="t('notes.noteTitle')" :maxlength="NOTE_TITLE_LIMIT" />
            <q-input v-model="draft.body" dense outlined type="textarea" rows="8" :disable="busy" :label="t('notes.body')" :maxlength="NOTE_BODY_LIMIT" />
            <q-toggle v-model="draft.importance" dense :disable="busy" true-value="important" false-value="normal" :label="t('notes.important')" />
          </q-card-section>
          <q-card-actions align="right">
            <q-btn flat no-caps :label="t('common.cancel')" :disable="busy" v-close-popup />
            <q-btn unelevated no-caps color="primary" type="submit" :label="t('common.save')" :loading="busy" :disable="!draft.title.trim()" />
          </q-card-actions>
        </q-form>
      </q-card>
    </q-dialog>
  </section>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { type NoteDraft, useUserNotesStore } from 'src/stores/user-notes'
import { copyToClipboard } from 'src/utils/clipboard'
import { useTimeAgo } from 'src/utils/formatters'
import { navigateToWorkspaceTarget } from 'src/utils/sprint-navigation'
import { registerUnsavedScope, unregisterUnsavedScope } from 'src/utils/unsaved-guard'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { NOTE_BODY_LIMIT, NOTE_TITLE_LIMIT, type UserNote } from '../../../shared/user-notes'
import MarkdownContent from './MarkdownContent.vue'

const $q = useQuasar()
const { t } = useI18n()
const router = useRouter()
const store = useUserNotesStore()
const { timeAgo } = useTimeAgo()

const busy = ref(false)
const editing = ref(false)
const draftId = ref<string>()
const draft = ref<NoteDraft>({ title: '', body: '', importance: 'normal' })
/** The draft as it was opened. */
let original = ''
const dirty = computed(() => editing.value && JSON.stringify(draft.value) !== original)
registerUnsavedScope('notes:draft', () => dirty.value)
onUnmounted(() => unregisterUnsavedScope('notes:draft'))

onMounted(async () => {
  await store.load()
  // Nothing waits: show the notes already read instead of an empty page.
  if (store.unreadOnly && !store.error && !store.unread) await store.setUnreadOnly(false)
})

async function run(action: () => Promise<unknown>): Promise<boolean> {
  busy.value = true
  try {
    await action()
    return true
  } catch (error) {
    $q.notify({
      type: 'negative',
      position: 'top',
      message: t('notes.actionFailed', { message: error instanceof Error ? error.message : String(error) }),
    })
    return false
  } finally {
    busy.value = false
  }
}

function edit(note?: UserNote) {
  draftId.value = note?.id
  draft.value = { title: note?.title ?? '', body: note?.body ?? '', importance: note?.importance ?? 'normal' }
  original = JSON.stringify(draft.value)
  editing.value = true
}

async function submit() {
  if (await run(() => store.save(draft.value, draftId.value))) editing.value = false
}

function open(note: UserNote) {
  const { workspaceId, sessionId } = note
  if (workspaceId)
    void run(() => navigateToWorkspaceTarget(router, { workspaceId, ...(sessionId ? { sessionId } : {}) }))
}

function remove(note: UserNote) {
  $q.dialog({
    title: t('common.delete'),
    message: t('notes.deleteConfirm', { title: note.title }),
    cancel: { flat: true, noCaps: true, label: t('common.cancel') },
    ok: { flat: true, noCaps: true, color: 'negative', label: t('common.delete') },
  }).onOk(() => void run(() => store.remove(note)))
}
</script>

<style scoped>
.note-title { font-size: 14px; line-height: 1.4; overflow-wrap: anywhere; }
.note-dialog { width: 560px; max-width: 100%; }
</style>
