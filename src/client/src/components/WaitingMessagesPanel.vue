<template>
  <section v-if="summary" class="waiting-messages" data-tour="ws-waiting-messages">
    <q-btn flat dense no-caps align="left" class="full-width" :aria-expanded="open" @click="toggle">
      <q-icon name="mark_email_unread" size="14px" class="q-mr-sm" aria-hidden="true" />
      <span class="col text-left text-caption">
        {{ t('waitingMessages.count', summary.count) }}
        <span class="text-kobo-3">&middot; {{ reason }}</span>
      </span>
      <q-icon :name="open ? 'expand_less' : 'expand_more'" size="16px" aria-hidden="true" />
    </q-btn>
    <div v-if="open" class="waiting-list">
      <div v-if="error" class="text-caption text-negative q-pa-sm" role="alert">{{ error }}</div>
      <article v-for="message in messages" :key="message.id" class="waiting-item">
        <div class="text-caption text-kobo-3">
          {{ sender(message.source) }} &middot;
          <time :datetime="message.createdAt" :title="new Date(message.createdAt).toLocaleString()">{{ timeAgo(message.createdAt) }}</time>
        </div>
        <MarkdownContent :source="message.content" />
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { useWaitingMessagesStore } from 'src/stores/waiting-messages'
import { useWorkspaceStore } from 'src/stores/workspace'
import { apiFetch } from 'src/utils/api'
import { useTimeAgo } from 'src/utils/formatters'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { MessageSource, WaitingMessage } from '../../../shared/workspace-message-types'
import MarkdownContent from './MarkdownContent.vue'

const props = defineProps<{ workspaceId: string }>()
const { t } = useI18n()
const { timeAgo } = useTimeAgo()
const store = useWaitingMessagesStore()
const workspaces = useWorkspaceStore()

const open = ref(false)
const messages = ref<WaitingMessage[]>([])
const error = ref('')
let version = 0

const summary = computed(() => store.waiting[props.workspaceId])
const reason = computed(() => {
  if (summary.value?.held) return t('waitingMessages.held')
  const status = workspaces.workspaces.find((item) => item.id === props.workspaceId)?.status
  return t(status === 'awaiting-user' ? 'waitingMessages.answer' : 'waitingMessages.soon')
})

function sender(source?: MessageSource): string {
  if (!source) return t('chat.you')
  if (source.kind === 'slack') return t('chat.slackUser', { name: source.userName })
  if (!source.workspaceId) return t('chat.externalLlm', { name: source.clientName })
  const { workspaceId } = source
  return (
    workspaces.workspaces.find((item) => item.id === workspaceId)?.name ??
    t('chat.workspaceSender', { id: workspaceId })
  )
}

async function load(): Promise<void> {
  const current = ++version
  try {
    const next = await apiFetch<WaitingMessage[]>(
      `/api/workspace-messages/waiting/${encodeURIComponent(props.workspaceId)}`,
    )
    if (current !== version) return
    messages.value = next
    error.value = ''
  } catch (e) {
    if (current === version) error.value = e instanceof Error ? e.message : String(e)
  }
}

function close(): void {
  version++
  open.value = false
  messages.value = []
  error.value = ''
}

function toggle(): void {
  if (open.value) {
    close()
    return
  }
  open.value = true
  void load()
}

watch(() => props.workspaceId, close)
watch(summary, (value) => {
  if (!value) close()
  else if (open.value) void load()
})
</script>

<style scoped lang="scss">
.waiting-messages {
  flex: 0 0 auto;
  min-width: 0;
  border-top: 1px solid var(--kobo-border-subtle);
  padding: var(--kobo-space-xs) var(--kobo-space-sm);
  color: var(--kobo-text-2);
  background: var(--kobo-bg);
}
.waiting-list {
  max-height: min(30vh, 240px);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.waiting-item {
  padding: var(--kobo-space-sm);
  & + & { border-top: 1px solid var(--kobo-border-subtle); }
}
</style>
