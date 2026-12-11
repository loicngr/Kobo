<template>
  <section class="workflow-runs q-pa-md" :aria-label="t('workflows.title')">
    <div class="row items-center no-wrap q-mb-sm">
      <div class="col text-caption text-uppercase text-weight-bold text-kobo-3 workflow-heading">
        {{ t('workflows.title') }}
      </div>
      <q-spinner v-if="store.loading" size="14px" color="kobo-3" />
    </div>
    <div v-if="store.error" role="alert" class="row items-center q-gutter-xs text-caption text-negative q-mb-sm">
      <span>{{ t('workflows.loadError') }}</span>
      <q-btn flat dense no-caps size="sm" :label="t('common.retry')" @click="store.refresh()" />
    </div>

    <div
      v-for="run in store.runs"
      :key="run.id"
      class="workflow-run q-mb-sm q-pa-sm"
      :data-run-id="run.id"
      :data-status="run.status"
    >
      <div
        role="button"
        tabindex="0"
        class="workflow-summary row items-center no-wrap"
        :aria-expanded="isExpanded(run)"
        @click="toggle(run)"
        @keydown.enter.prevent="toggle(run)"
        @keydown.space.prevent="toggle(run)"
      >
        <q-icon :name="RUN_ICON[run.status]" size="14px" :color="RUN_COLOR[run.status]" class="q-mr-xs" />
        <span class="col text-caption text-weight-medium text-kobo-1 ellipsis">{{ run.name || t('workflows.unnamed') }}</span>
        <span class="text-caption text-kobo-3 q-ml-xs">{{ t(`workflows.status.${run.status}`) }}</span>
      </div>
      <div class="workflow-meta text-kobo-3">
        <span v-if="runDuration(run) !== null">{{ formatWorkflowDuration(runDuration(run)!) }}</span>
        <span v-if="run.totalTokens">{{ t('workflows.tokens', { value: formatWorkflowTokens(run.totalTokens) }) }}</span>
        <span v-if="run.toolCalls !== null">{{ t('workflows.toolCalls', { count: run.toolCalls }) }}</span>
      </div>
      <div class="row q-gutter-xs q-mt-xs">
        <q-btn
          v-if="run.status === 'running'"
          flat
          dense
          no-caps
          size="sm"
          color="negative"
          icon="stop"
          :label="t('workflows.stop')"
          :loading="busy[run.id]"
          @click="stop(run)"
        />
        <q-btn
          v-if="run.hasScript && run.status !== 'running' && run.status !== 'completed' && !isRunIdActive(store.runs, run)"
          flat
          dense
          no-caps
          size="sm"
          icon="replay"
          :label="t('workflows.resume')"
          :loading="busy[run.id]"
          @click="resume(run)"
        />
        <q-btn v-if="run.hasScript" flat dense no-caps size="sm" icon="code" :label="t('workflows.script')" @click="openScript(run)" />
        <q-btn
          v-if="run.status !== 'running'"
          flat
          dense
          no-caps
          size="sm"
          icon="output"
          :label="t('workflows.result')"
          @click="openResult(run)"
        />
      </div>

      <div v-if="isExpanded(run)" class="q-mt-sm">
        <div v-for="group in groups(run)" :key="group.key" class="q-mb-xs">
          <div v-if="group.title" class="workflow-phase-title text-kobo-3">{{ group.title }}</div>
          <div
            v-for="agent in group.agents"
            :key="agent.index"
            class="workflow-agent"
            :class="{ 'workflow-agent--link': agent.agentId }"
            :data-agent-id="agent.agentId"
            :role="agent.agentId ? 'button' : undefined"
            :tabindex="agent.agentId ? 0 : undefined"
            @click="openTranscript(run, agent)"
            @keydown.enter.prevent="openTranscript(run, agent)"
          >
            <div class="row items-center no-wrap">
              <q-icon :name="agentIcon(agent.state)" size="12px" :color="agentColor(agent.state)" class="q-mr-xs" />
              <span class="col text-caption text-kobo-1 ellipsis">{{ agent.label || `#${agent.index}` }}</span>
              <span class="text-kobo-3 workflow-small q-ml-xs">{{ agentStateLabel(agent.state) }}</span>
            </div>
            <div class="workflow-meta text-kobo-3">
              <span v-if="agent.model" class="workflow-mono">{{ agent.model }}</span>
              <span v-if="agent.lastToolName" class="text-kobo-2">{{ agent.lastToolName }}</span>
              <span v-if="agent.tokens">{{ t('workflows.tokens', { value: formatWorkflowTokens(agent.tokens) }) }}</span>
              <span v-if="agent.cached">{{ t('workflows.cached') }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <WorkflowScriptDialog v-model="scriptOpen" :run="scriptRun" />
    <WorkflowTranscriptDialog v-model="transcriptOpen" :run="transcriptRun" :agent="transcriptAgent" />

    <q-dialog v-model="resultOpen" :maximized="maximized">
      <q-card dark class="workflow-dialog">
        <q-card-section class="text-subtitle2">
          {{ t('workflows.resultTitle', { name: resultRun?.name || t('workflows.unnamed') }) }}
        </q-card-section>
        <q-card-section class="workflow-dialog-body">
          <q-spinner v-if="resultLoading" size="20px" color="kobo-3" />
          <div v-else-if="resultError" role="alert" class="text-caption text-kobo-2">{{ resultError }}</div>
          <template v-else-if="result">
            <div class="text-caption text-kobo-3 q-mb-sm">
              <span v-if="result.status">{{ t('workflows.resultStatus', { status: resultStatusLabel(result.status) }) }}</span>
              <span v-if="result.durationMs !== null"> · {{ formatWorkflowDuration(result.durationMs) }}</span>
            </div>
            <div v-if="result.resultTruncated" class="text-caption text-kobo-2">{{ t('workflows.resultTruncated') }}</div>
            <pre v-else class="workflow-pre">{{ formatResult(result.result) }}</pre>
          </template>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn v-close-popup flat no-caps :label="t('common.close')" />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </section>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useTickingNow } from 'src/composables/use-ticking-now'
import { useWorkflowRequest } from 'src/composables/use-workflow-request'
import { useWorkflowRunsStore } from 'src/stores/workflow-runs'
import { formatWorkflowDuration, formatWorkflowTokens, isRunIdActive, workflowLoadError } from 'src/utils/workflow-runs'
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowAgent, WorkflowResult, WorkflowRun, WorkflowRunStatus } from '../../../shared/workflow-runs'
import WorkflowScriptDialog from './WorkflowScriptDialog.vue'
import WorkflowTranscriptDialog from './WorkflowTranscriptDialog.vue'

const { t, te } = useI18n()
const $q = useQuasar()
const store = useWorkflowRunsStore()
const { confirmRequest, notifyFailure } = useWorkflowRequest()
const maximized = computed(() => $q.screen?.lt.sm ?? false)

const RUN_ICON: Record<WorkflowRunStatus, string> = {
  running: 'play_circle',
  completed: 'check_circle',
  failed: 'error',
  stopped: 'stop_circle',
  interrupted: 'pause_circle',
}
const RUN_COLOR: Record<WorkflowRunStatus, string> = {
  running: 'positive',
  completed: 'kobo-3',
  failed: 'negative',
  stopped: 'warning',
  interrupted: 'warning',
}
const agentIcon = (state?: string) =>
  state === 'done' ? 'check_circle' : state === 'error' ? 'error' : state === 'start' ? 'play_circle' : 'schedule'
const agentColor = (state?: string) =>
  state === 'done' ? 'kobo-3' : state === 'error' ? 'negative' : state === 'start' ? 'positive' : 'kobo-3'
// Unknown SDK states are shown verbatim.
const agentStateLabel = (state?: string) =>
  state ? (te(`workflows.agentState.${state}`) ? t(`workflows.agentState.${state}`) : state) : ''

// Claude's summary uses its own words; unknown ones are shown as they are.
const resultStatusLabel = (status: string) =>
  te(`workflows.status.${status}`) ? t(`workflows.status.${status}`) : status

const expanded = ref<Record<string, boolean>>({})
const isExpanded = (run: WorkflowRun) => expanded.value[run.id] ?? run.status === 'running'
function toggle(run: WorkflowRun) {
  expanded.value[run.id] = !isExpanded(run)
}

const now = useTickingNow(() => store.runs.some((run) => run.status === 'running'))

function runDuration(run: WorkflowRun): number | null {
  // Claude's figure only moves with its messages: count from the start while running.
  if (run.status === 'running') return Math.max(run.durationMs ?? 0, now.value - Date.parse(run.startedAt))
  if (run.durationMs !== null) return run.durationMs
  return run.endedAt ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt)) : null
}

/** Phases in order, each with its agents; agents without a known phase come last. */
function groups(run: WorkflowRun) {
  const phases = [...run.phases].sort((a, b) => a.index - b.index)
  const known = new Set(phases.map((phase) => phase.index))
  const result = phases.map((phase) => ({
    key: `p${phase.index}`,
    title: phase.title,
    agents: run.agents.filter((agent) => agent.phaseIndex === phase.index),
  }))
  const orphans = run.agents.filter((agent) => agent.phaseIndex === undefined || !known.has(agent.phaseIndex))
  if (orphans.length)
    result.push({ key: 'none', title: phases.length ? t('workflows.agentsWithoutPhase') : '', agents: orphans })
  return result
}

const busy = reactive<Record<string, boolean>>({})
async function stop(run: WorkflowRun) {
  if (busy[run.id]) return
  busy[run.id] = true
  try {
    await store.stop(run.id)
  } catch (error) {
    notifyFailure(error)
  } finally {
    delete busy[run.id]
  }
}

async function resume(run: WorkflowRun) {
  if (busy[run.id] || !(await confirmRequest())) return
  busy[run.id] = true
  try {
    await store.resume(run.id)
    $q.notify({ type: 'positive', message: t('workflows.resumeSent'), position: 'top' })
  } catch (error) {
    notifyFailure(error)
  } finally {
    delete busy[run.id]
  }
}

const scriptOpen = ref(false)
const scriptRun = ref<WorkflowRun | null>(null)
function openScript(run: WorkflowRun) {
  scriptRun.value = run
  scriptOpen.value = true
}

const transcriptOpen = ref(false)
const transcriptRun = ref<WorkflowRun | null>(null)
const transcriptAgent = ref<WorkflowAgent | null>(null)
function openTranscript(run: WorkflowRun, agent: WorkflowAgent) {
  if (!agent.agentId) return
  transcriptRun.value = run
  transcriptAgent.value = agent
  transcriptOpen.value = true
}

const resultOpen = ref(false)
const resultRun = ref<WorkflowRun | null>(null)
const result = ref<WorkflowResult | null>(null)
const resultLoading = ref(false)
const resultError = ref('')
let resultToken = 0
async function openResult(run: WorkflowRun) {
  const token = ++resultToken
  resultRun.value = run
  result.value = null
  resultError.value = ''
  resultLoading.value = true
  resultOpen.value = true
  try {
    const loaded = await store.fetchResult(run.id)
    if (token === resultToken) result.value = loaded
  } catch (error) {
    if (token === resultToken) resultError.value = workflowLoadError(error, t)
  } finally {
    if (token === resultToken) resultLoading.value = false
  }
}
function formatResult(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

// Dialogs belong to the workspace they were opened from.
watch(
  () => store.workspaceId,
  () => {
    resultToken++
    scriptOpen.value = false
    transcriptOpen.value = false
    resultOpen.value = false
    expanded.value = {}
  },
)
</script>

<style lang="scss" scoped>
.workflow-heading { letter-spacing: 0.05em; }
.workflow-run {
  background: var(--kobo-surface);
  border: 1px solid var(--kobo-border-subtle);
  border-radius: var(--kobo-radius-md);
}
.workflow-summary { cursor: pointer; }
.workflow-summary:focus-visible,
.workflow-agent--link:focus-visible { outline: 2px solid var(--kobo-accent); outline-offset: 2px; }
.workflow-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--kobo-space-2xs) var(--kobo-space-sm);
  font-size: 11px;
}
.workflow-small { font-size: 11px; }
.workflow-mono {
  font-family: var(--kobo-font-mono);
  background: var(--kobo-surface-2);
  padding: 0 var(--kobo-space-2xs);
  border-radius: var(--kobo-radius-sm);
}
.workflow-phase-title {
  font-size: 11px;
  font-weight: 600;
  margin: var(--kobo-space-xs) 0 var(--kobo-space-2xs);
}
.workflow-agent {
  padding: var(--kobo-space-xs) var(--kobo-space-sm);
  border-top: 1px solid var(--kobo-border-subtle);
}
.workflow-agent--link { cursor: pointer; }
.workflow-agent--link:hover { background: var(--kobo-hover); }
.workflow-dialog {
  width: 720px;
  max-width: 100%;
}
.workflow-dialog-body {
  max-height: 70vh;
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
</style>
