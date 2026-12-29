<template>
  <section>
    <p class="text-caption text-kobo-3">{{ t('scratchpad.hint') }}</p>
    <p v-if="store.error" role="alert" class="text-kobo-danger">
      {{ t('scratchpad.loadFailed', { message: store.error }) }}
      <q-btn flat dense no-caps :label="t('common.retry')" @click="store.load()" />
    </p>
    <p v-if="store.loading && !store.files.length" role="status" class="text-kobo-3">{{ t('common.loading') }}</p>
    <p v-else-if="!store.error && !store.files.length" class="text-kobo-3">{{ t('scratchpad.empty') }}</p>

    <q-list separator>
      <q-item v-for="file in store.files" :key="file.id" class="q-px-none q-py-md" :data-file="file.id">
        <q-item-section>
          <div class="row items-center no-wrap q-gutter-x-sm">
            <q-icon :name="ICONS[file.kind]" color="kobo-2" size="16px" />
            <h2 class="file-name q-my-none">{{ file.name }}</h2>
          </div>
          <div class="text-caption text-kobo-3">
            <template v-if="file.workspaceName">{{ file.workspaceName }} · </template>{{ formatBytes(file.size) }} ·
            <time :datetime="file.updatedAt" :title="new Date(file.updatedAt).toLocaleString()">{{ timeAgo(file.updatedAt) }}</time>
            <span v-if="file.share" class="text-warning"> · {{ shareLabel(file.share.expiresAt) }}</span>
          </div>
          <div v-if="file.description" class="text-body2 text-kobo-2 q-mt-xs">{{ file.description }}</div>
          <div class="row q-gutter-xs q-mt-xs">
            <q-btn flat dense no-caps size="sm" icon="visibility" :label="t('scratchpad.view')" :disable="busy" @click="view(file)" />
            <q-btn
              v-if="isText(file)"
              flat dense no-caps size="sm" icon="content_copy" :label="t('common.copy')" :disable="busy" @click="copy(file)"
            />
            <q-btn flat dense no-caps size="sm" icon="download" :label="t('scratchpad.download')" :href="scratchpadContentUrl(file, true)" />
            <q-btn flat dense no-caps size="sm" icon="share" :label="t('scratchpad.share')" :disable="busy" @click="openShare(file)" />
            <q-btn flat dense no-caps size="sm" icon="delete" :label="t('common.delete')" :disable="busy" @click="remove(file)" />
          </div>
        </q-item-section>
      </q-item>
    </q-list>
    <q-btn v-if="store.hasMore" flat no-caps :label="t('notes.more')" :loading="store.loading" @click="store.load(true)" />

    <q-dialog :model-value="!!viewed" @update:model-value="viewed = null">
      <q-card v-if="viewed" class="viewer">
        <q-card-section class="row items-center no-wrap q-pb-sm">
          <div class="file-name col">{{ viewed.file.name }}</div>
          <q-btn v-if="isText(viewed.file)" flat dense round icon="content_copy" :aria-label="t('common.copy')" @click="copyToClipboard($q, t, viewed.text)" />
          <q-btn flat dense round icon="download" :aria-label="t('scratchpad.download')" :href="scratchpadContentUrl(viewed.file, true)" />
          <q-btn flat dense round icon="close" :aria-label="t('common.close')" v-close-popup />
        </q-card-section>
        <q-card-section class="q-pt-none">
          <p v-if="viewed.text.length > SCRATCHPAD_PREVIEW_CHARS" class="text-warning">{{ t('scratchpad.truncated') }}</p>
          <img v-if="viewed.file.kind === 'image'" :src="scratchpadContentUrl(viewed.file)" :alt="viewed.file.name" class="viewer-image">
          <p v-else-if="viewed.file.kind === 'binary'">{{ t('scratchpad.binary') }}</p>
          <MarkdownContent v-else-if="viewed.file.kind === 'markdown'" :source="viewed.text.slice(0, SCRATCHPAD_PREVIEW_CHARS)" />
          <pre v-else class="viewer-text q-my-none">{{ viewed.text.slice(0, SCRATCHPAD_PREVIEW_CHARS) }}</pre>
        </q-card-section>
      </q-card>
    </q-dialog>

    <q-dialog :model-value="!!sharing" @update:model-value="sharing = null">
      <q-card v-if="sharing" class="share-dialog">
        <q-card-section class="text-h6 share-title">{{ t('scratchpad.shareTitle', { name: sharing.name }) }}</q-card-section>
        <q-card-section class="q-pt-none q-gutter-y-md">
          <p class="text-body2 text-kobo-2 q-mb-none">{{ t('scratchpad.shareHint') }}</p>
          <template v-if="link">
            <q-input :model-value="shareUrl" dense outlined readonly :label="t('scratchpad.link')" data-share-link @click="($event.target as HTMLInputElement).select()">
              <template #append>
                <q-btn flat dense round icon="content_copy" :aria-label="t('common.copy')" @click="copyToClipboard($q, t, shareUrl)" />
              </template>
            </q-input>
            <p class="text-caption text-kobo-3 q-mb-none">{{ t('scratchpad.linkOnce') }}</p>
            <p v-if="link.localOnly" role="alert" class="text-warning q-mb-none">{{ t('scratchpad.localOnly') }}</p>
          </template>
          <template v-else>
            <p v-if="sharing.share" class="text-warning q-mb-none">{{ t('scratchpad.replaceHint') }}</p>
            <q-select v-model="days" dense outlined emit-value map-options :options="durations" :label="t('scratchpad.shareDuration')" />
          </template>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn v-if="link || sharing.share" flat no-caps color="negative" :label="t('scratchpad.revoke')" :disable="busy" @click="revoke" />
          <q-space />
          <q-btn flat no-caps :label="t('common.close')" v-close-popup />
          <q-btn
            v-if="!link"
            unelevated no-caps color="primary" :loading="busy"
            :label="t(sharing.share ? 'scratchpad.replaceLink' : 'scratchpad.createLink')" @click="createLink"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </section>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { scratchpadContentUrl, useScratchpadStore } from 'src/stores/scratchpad'
import { apiFetchResponse, apiResponseError } from 'src/utils/api'
import { copyToClipboard } from 'src/utils/clipboard'
import { formatBytes, useTimeAgo } from 'src/utils/formatters'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  SCRATCHPAD_PREVIEW_CHARS,
  SCRATCHPAD_SHARE_DAYS,
  type ScratchpadFile,
  type ScratchpadKind,
  type ScratchpadShareLink,
} from '../../../shared/scratchpad'
import MarkdownContent from './MarkdownContent.vue'

const ICONS: Record<ScratchpadKind, string> = {
  markdown: 'description',
  text: 'code',
  image: 'image',
  binary: 'insert_drive_file',
}

const $q = useQuasar()
const { t } = useI18n()
const store = useScratchpadStore()
const { timeAgo } = useTimeAgo()

const busy = ref(false)
const viewed = ref<{ file: ScratchpadFile; text: string } | null>(null)
const sharing = ref<ScratchpadFile | null>(null)
const link = ref<ScratchpadShareLink | null>(null)
const days = ref<number | null>(7)
const durations = computed(() => [
  ...SCRATCHPAD_SHARE_DAYS.map((count) => ({ value: count, label: t('scratchpad.days', { count }, count) })),
  { value: null, label: t('scratchpad.never') },
])
/** From this device, the address other devices can use; elsewhere, the one that already works. */
const shareUrl = computed(() => {
  if (!link.value) return ''
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  return `${(local && link.value.baseUrl) || window.location.origin}${link.value.path}`
})
const isText = (file: ScratchpadFile) => file.kind === 'markdown' || file.kind === 'text'

onMounted(() => store.load())

function shareLabel(expiresAt: string | null) {
  return expiresAt
    ? t('scratchpad.sharedUntil', { date: new Date(expiresAt).toLocaleString() })
    : t('scratchpad.shared')
}

async function run(action: () => Promise<unknown>) {
  busy.value = true
  try {
    await action()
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

async function readText(file: ScratchpadFile): Promise<string> {
  const response = await apiFetchResponse(scratchpadContentUrl(file))
  if (!response.ok) throw await apiResponseError(response)
  return response.text()
}

const view = (file: ScratchpadFile) =>
  run(async () => {
    viewed.value = { file, text: isText(file) ? await readText(file) : '' }
  })
const copy = (file: ScratchpadFile) => run(async () => copyToClipboard($q, t, await readText(file)))

// The file may be shared, or its link turned off, from another tab.
watch(
  () => store.files,
  (files) => {
    const file = files.find((item) => item.id === sharing.value?.id)
    if (!file) return
    sharing.value = file
    if (link.value?.file.share?.createdAt !== file.share?.createdAt) link.value = null
  },
)

function openShare(file: ScratchpadFile) {
  link.value = null
  sharing.value = file
}
const createLink = () =>
  run(async () => {
    if (sharing.value) link.value = await store.share(sharing.value, days.value)
  })
const revoke = () =>
  run(async () => {
    if (!sharing.value) return
    await store.revoke(sharing.value)
    sharing.value = null
  })

function remove(file: ScratchpadFile) {
  $q.dialog({
    title: t('common.delete'),
    message: t('scratchpad.deleteConfirm', { name: file.name }),
    cancel: { flat: true, noCaps: true, label: t('common.cancel') },
    ok: { flat: true, noCaps: true, color: 'negative', label: t('common.delete') },
  }).onOk(() => void run(() => store.remove(file)))
}
</script>

<style scoped>
.file-name { font-family: var(--kobo-font-mono); font-size: 13px; line-height: 1.4; overflow-wrap: anywhere; }
.viewer { width: 900px; max-width: 100%; }
.viewer-image { max-width: 100%; }
.viewer-text { font-family: var(--kobo-font-mono); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.share-dialog { width: 520px; max-width: 100%; }
.share-title { overflow-wrap: anywhere; }
</style>
