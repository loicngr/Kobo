<template>
  <q-dialog :model-value="modelValue" :maximized="maximized" :persistent="editing" @update:model-value="close">
    <q-card dark class="workflow-dialog column no-wrap">
      <q-card-section class="text-subtitle2">
        {{ t('workflows.scriptTitle', { name: run?.name || t('workflows.unnamed') }) }}
      </q-card-section>
      <q-card-section class="col workflow-dialog-body">
        <q-spinner v-if="loading" size="20px" color="kobo-3" />
        <div v-else-if="loadError" role="alert" class="text-caption text-kobo-2">{{ loadError }}</div>
        <template v-else-if="script">
          <div v-if="conflict" role="alert" class="row items-center q-gutter-sm text-caption text-warning q-mb-sm">
            <span>{{ t('workflows.scriptConflict') }}</span>
            <q-btn flat dense no-caps size="sm" :label="t('workflows.reload')" @click="load" />
          </div>
          <div v-if="isRunning" class="text-caption text-kobo-3 q-mb-sm">{{ t('workflows.scriptRunningHint') }}</div>
          <div v-else-if="runIdActive" class="text-caption text-kobo-3 q-mb-sm">{{ t('workflows.runIdActiveHint') }}</div>
          <q-input
            v-if="editing"
            v-model="draft"
            type="textarea"
            outlined
            dark
            autogrow
            spellcheck="false"
            input-class="workflow-script-input"
            :aria-label="t('workflows.script')"
          />
          <pre v-else class="workflow-pre">{{ script.content }}</pre>
        </template>
      </q-card-section>
      <q-card-actions align="right" class="q-gutter-xs">
        <template v-if="editing">
          <q-btn flat no-caps :label="t('workflows.cancelEdit')" :disable="saving" @click="editing = false" />
          <q-btn
            unelevated
            no-caps
            color="primary"
            :label="t('workflows.runEdited')"
            :loading="saving"
            :disable="conflict || !draft.trim()"
            @click="runEdited"
          />
        </template>
        <template v-else>
          <q-btn
            v-if="script && !locked"
            flat
            no-caps
            icon="edit"
            :label="t('workflows.edit')"
            @click="startEditing"
          />
          <q-btn flat no-caps :label="t('common.close')" @click="close(false)" />
        </template>
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useWorkflowRequest } from 'src/composables/use-workflow-request'
import { useWorkflowRunsStore } from 'src/stores/workflow-runs'
import { ApiError } from 'src/utils/api'
import { isRunIdActive, workflowLoadError } from 'src/utils/workflow-runs'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowRun, WorkflowScript } from '../../../shared/workflow-runs'

const props = defineProps<{ modelValue: boolean; run: WorkflowRun | null }>()
const emit = defineEmits<{ 'update:modelValue': [boolean] }>()
const { t } = useI18n()
const $q = useQuasar()
const store = useWorkflowRunsStore()
const { confirmRequest, notifyFailure } = useWorkflowRequest()
const maximized = computed(() => $q.screen?.lt.sm ?? false)

const script = ref<WorkflowScript | null>(null)
const loading = ref(false)
const loadError = ref('')
const editing = ref(false)
const draft = ref('')
const saving = ref(false)
const conflict = ref(false)
let token = 0

// The live run, so the editor locks as soon as a run starts again.
const isRunning = computed(() => (store.records[props.run?.id ?? '']?.status ?? props.run?.status) === 'running')
// A resume of the same run id is running: relaunching it again is refused.
const runIdActive = computed(() => {
  const live = store.records[props.run?.id ?? ''] ?? props.run
  return !isRunning.value && !!live && isRunIdActive(store.runs, live)
})
const locked = computed(() => isRunning.value || runIdActive.value)

async function load() {
  const run = props.run
  if (!run) return
  const current = ++token
  script.value = null
  loadError.value = ''
  editing.value = false
  conflict.value = false
  loading.value = true
  try {
    const loaded = await store.fetchScript(run.id)
    if (current === token) script.value = loaded
  } catch (error) {
    if (current === token) loadError.value = workflowLoadError(error, t)
  } finally {
    if (current === token) loading.value = false
  }
}

function startEditing() {
  if (!script.value || locked.value) return
  draft.value = script.value.content
  editing.value = true
}

async function runEdited() {
  const run = props.run
  const base = script.value
  if (!run || !base || saving.value || !(await confirmRequest())) return
  const current = token
  saving.value = true
  try {
    await store.saveScript(run.id, draft.value, base.sha256)
    if (current !== token) return
    $q.notify({ type: 'positive', message: t('workflows.scriptSent'), position: 'top' })
    close(false)
  } catch (error) {
    if (current !== token) return
    if (error instanceof ApiError && error.status === 412) conflict.value = true
    else notifyFailure(error)
  } finally {
    if (current === token) saving.value = false
  }
}

function close(value: boolean) {
  if (value) return
  token++
  editing.value = false
  saving.value = false
  emit('update:modelValue', false)
}

watch(
  () => [props.modelValue, props.run?.id] as const,
  ([open]) => {
    if (open) void load()
  },
  { immediate: true },
)
watch(locked, (value) => {
  if (value) editing.value = false
})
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
.workflow-pre {
  margin: 0;
  font-family: var(--kobo-font-mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--kobo-text-2);
}
:deep(.workflow-script-input) {
  font-family: var(--kobo-font-mono);
  font-size: 12px;
}
</style>
