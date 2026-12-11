<template>
  <q-dialog :model-value="modelValue" :maximized="maximized" @update:model-value="close">
    <q-card dark class="workflow-dialog column no-wrap">
      <q-card-section class="text-subtitle2">
        {{ t('workflows.transcriptTitle', { label: agent?.label || `#${agent?.index ?? ''}` }) }}
      </q-card-section>
      <q-card-section class="col workflow-dialog-body">
        <div v-if="!loading && !error && entries.length === 0" class="text-caption text-kobo-3">
          {{ t('workflows.transcriptEmpty') }}
        </div>
        <div v-for="{ entry, parts, resultsOnly } in rows" :key="entry.line" class="workflow-entry" :data-type="entry.type">
          <!-- A tool result travels as a "user" message: it is not a prompt. -->
          <div v-if="!resultsOnly" class="workflow-entry-role">{{ t(`workflows.role.${entry.type}`) }}</div>
          <template v-for="(part, index) in parts" :key="index">
            <div v-if="part.kind === 'truncated'" class="text-caption text-kobo-3">{{ t('workflows.entryTruncated') }}</div>
            <div v-else-if="part.kind === 'text'" class="workflow-text">{{ part.text }}</div>
            <div v-else-if="part.kind === 'tool'" class="workflow-tool">
              <span class="text-weight-medium text-kobo-2">{{ part.name }}</span>
              <span class="workflow-mono">{{ part.text }}</span>
            </div>
            <div v-else class="workflow-tool" :data-error="part.isError">
              <span class="text-weight-medium" :class="part.isError ? 'text-negative' : 'text-kobo-3'">
                {{ t(part.isError ? 'workflows.toolError' : 'workflows.toolResult') }}
              </span>
              <span class="workflow-mono">{{ part.text }}</span>
            </div>
          </template>
        </div>
        <q-spinner v-if="loading" size="20px" color="kobo-3" class="q-mt-sm" />
        <div v-if="error" role="alert" class="row items-center q-gutter-xs text-caption text-kobo-2 q-mt-sm">
          <span>{{ error }}</span>
          <q-btn v-if="!unavailable" flat dense no-caps size="sm" :label="t('common.retry')" @click="loadPage" />
        </div>
      </q-card-section>
      <q-card-actions align="right" class="q-gutter-xs">
        <q-btn
          v-if="canLoadMore"
          flat
          no-caps
          :label="t('workflows.loadMore')"
          :loading="loading"
          @click="loadPage"
        />
        <q-btn flat no-caps :label="t('common.close')" @click="close(false)" />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useWorkflowRunsStore } from 'src/stores/workflow-runs'
import { transcriptParts, workflowLoadError } from 'src/utils/workflow-runs'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowAgent, WorkflowRun, WorkflowTranscriptEntry } from '../../../shared/workflow-runs'

const props = defineProps<{ modelValue: boolean; run: WorkflowRun | null; agent: WorkflowAgent | null }>()
const emit = defineEmits<{ 'update:modelValue': [boolean] }>()
const { t } = useI18n()
const $q = useQuasar()
const store = useWorkflowRunsStore()
const maximized = computed(() => $q.screen?.lt.sm ?? false)

const entries = ref<WorkflowTranscriptEntry[]>([])
const offset = ref(0)
const atEnd = ref(false)
const loading = ref(false)
const error = ref('')
const unavailable = ref(false)
let token = 0

// Entries with nothing readable (thinking only) are skipped.
const rows = computed(() =>
  entries.value
    .map((entry) => {
      const parts = transcriptParts(entry)
      return { entry, parts, resultsOnly: parts.every((part) => part.kind === 'result') }
    })
    .filter((row) => row.parts.length > 0),
)

// The agent of the live run: a running agent keeps writing, so its end is never final.
const agentRunning = computed(() => {
  const live = store.records[props.run?.id ?? '']?.agents.find((item) => item.agentId === props.agent?.agentId)
  return (live ?? props.agent)?.state === 'start'
})
const canLoadMore = computed(() => !error.value && entries.value.length > 0 && (!atEnd.value || agentRunning.value))

async function loadPage() {
  const run = props.run
  const agentId = props.agent?.agentId
  if (!run || !agentId || loading.value) return
  const current = token
  loading.value = true
  error.value = ''
  try {
    const page = await store.fetchTranscript(run.id, agentId, offset.value)
    if (current !== token) return
    const seen = new Set(entries.value.map((entry) => entry.line))
    entries.value.push(...page.entries.filter((entry) => !seen.has(entry.line)))
    const last = page.entries.at(-1)
    offset.value = page.nextOffset ?? (last ? last.line + 1 : offset.value)
    atEnd.value = page.nextOffset === null
  } catch (failure) {
    if (current !== token) return
    unavailable.value = (failure as { code?: unknown })?.code === 'unavailable'
    error.value = workflowLoadError(failure, t)
  } finally {
    if (current === token) loading.value = false
  }
}

function reset() {
  token++
  entries.value = []
  offset.value = 0
  atEnd.value = false
  loading.value = false
  error.value = ''
  unavailable.value = false
}

function close(value: boolean) {
  if (value) return
  reset()
  emit('update:modelValue', false)
}

watch(
  () => [props.modelValue, props.run?.id, props.agent?.agentId] as const,
  ([open]) => {
    reset()
    if (open) void loadPage()
  },
  { immediate: true },
)
</script>

<style lang="scss" scoped>
.workflow-dialog {
  width: 900px;
  max-width: 100%;
}
.workflow-dialog-body {
  max-height: 75vh;
  overflow: auto;
}
.workflow-entry {
  padding: var(--kobo-space-sm) 0;
  border-top: 1px solid var(--kobo-border-subtle);
}
.workflow-entry-role {
  font-size: 11px;
  font-weight: 600;
  color: var(--kobo-turn-agent);
  margin-bottom: var(--kobo-space-xs);
}
.workflow-entry[data-type='user'] .workflow-entry-role { color: var(--kobo-turn-user); }
.workflow-text {
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 13px;
  color: var(--kobo-text);
}
.workflow-tool {
  display: flex;
  flex-direction: column;
  gap: var(--kobo-space-2xs);
  margin-top: var(--kobo-space-xs);
  font-size: 12px;
}
.workflow-mono {
  font-family: var(--kobo-font-mono);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--kobo-text-3);
  max-height: 12em;
  overflow: auto;
}
</style>
