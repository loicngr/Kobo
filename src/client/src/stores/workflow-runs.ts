import { defineStore } from 'pinia'
import { apiFetch } from 'src/utils/api'
import { computed, ref } from 'vue'
import {
  WORKFLOW_LIMITS,
  type WorkflowResult,
  type WorkflowRun,
  type WorkflowScript,
  type WorkflowTranscriptPage,
} from '../../../shared/workflow-runs'

export const WORKFLOW_TRANSCRIPT_PAGE = 100

/**
 * Claude workflow runs of the selected workspace. Hydrated on selection and on
 * reconnect, then kept current by the ephemeral `workflow:run` event: no polling.
 */
export const useWorkflowRunsStore = defineStore('workflow-runs', () => {
  const workspaceId = ref<string | null>(null)
  const records = ref<Record<string, WorkflowRun>>({})
  const loading = ref(false)
  const loaded = ref(false)
  const error = ref(false)
  let generation = 0
  let refreshVersion = 0

  const runs = computed(() =>
    Object.values(records.value).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id)),
  )

  function selectWorkspace(id: string | null) {
    if (workspaceId.value === id) return
    generation++
    workspaceId.value = id
    records.value = {}
    loading.value = false
    loaded.value = false
    error.value = false
  }

  function apply(run: WorkflowRun) {
    if (run.workspaceId !== workspaceId.value) return
    const previous = records.value[run.id]
    // Events and responses can cross: keep the newest, and a terminal run never runs again.
    if (previous && (run.updatedAt < previous.updatedAt || (previous.status !== 'running' && run.status === 'running')))
      return
    records.value[run.id] = run
  }

  async function refresh() {
    const id = workspaceId.value
    if (!id) return
    const capturedGeneration = generation
    const version = ++refreshVersion
    const isCurrent = () => capturedGeneration === generation && version === refreshVersion
    loading.value = true
    try {
      const { runs: list } = await apiFetch<{ runs: WorkflowRun[] }>(
        `/api/workspaces/${encodeURIComponent(id)}/workflow-runs?limit=${WORKFLOW_LIMITS.listLimit}`,
      )
      if (!isCurrent()) return
      for (const run of list) apply(run)
      error.value = false
      loaded.value = true
    } catch {
      if (isCurrent()) error.value = true
    } finally {
      if (isCurrent()) loading.value = false
    }
  }

  function runForToolCall(toolCallId: string): WorkflowRun | undefined {
    return Object.values(records.value).find((run) => run.toolCallId === toolCallId)
  }

  function runPath(runId: string, suffix = ''): string {
    if (!workspaceId.value) throw new Error('No workspace selected')
    return `/api/workspaces/${encodeURIComponent(workspaceId.value)}/workflow-runs/${encodeURIComponent(runId)}${suffix}`
  }

  async function stop(runId: string) {
    const { run } = await apiFetch<{ run: WorkflowRun }>(runPath(runId, '/stop'), { method: 'POST' })
    apply(run)
  }

  const resume = (runId: string) => apiFetch<{ sessionId?: string }>(runPath(runId, '/resume'), { method: 'POST' })
  const fetchScript = (runId: string) => apiFetch<WorkflowScript>(runPath(runId, '/script'))
  const saveScript = (runId: string, content: string, baseSha256: string) =>
    apiFetch<{ sessionId?: string }>(runPath(runId, '/script'), { method: 'POST', body: { content, baseSha256 } })
  const fetchResult = (runId: string) => apiFetch<WorkflowResult>(runPath(runId, '/result'))
  const fetchTranscript = (runId: string, agentId: string, offset: number) =>
    apiFetch<WorkflowTranscriptPage>(
      runPath(
        runId,
        `/agents/${encodeURIComponent(agentId)}/transcript?offset=${offset}&limit=${WORKFLOW_TRANSCRIPT_PAGE}`,
      ),
    )

  return {
    workspaceId,
    records,
    runs,
    loading,
    loaded,
    error,
    selectWorkspace,
    apply,
    refresh,
    runForToolCall,
    stop,
    resume,
    fetchScript,
    saveScript,
    fetchResult,
    fetchTranscript,
  }
})
