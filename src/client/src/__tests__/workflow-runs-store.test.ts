import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import type { WorkflowRun } from '../../../shared/workflow-runs'
import { useWorkflowRunsStore } from '../stores/workflow-runs'
import { apiFetch } from '../utils/api'

vi.mock('../utils/api', () => ({ apiFetch: vi.fn() }))

function workflowRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'r1',
    workspaceId: 'w1',
    sessionId: 's1',
    toolCallId: 'toolu_1',
    taskId: 't1',
    runId: 'run-1',
    resumedFromId: null,
    name: 'spike',
    status: 'running',
    phases: [],
    agents: [],
    totalTokens: null,
    toolCalls: null,
    durationMs: null,
    hasScript: true,
    startedAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    endedAt: null,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.mocked(apiFetch).mockReset()
})

it('hydrates the selected workspace, newest run first', async () => {
  const store = useWorkflowRunsStore()
  vi.mocked(apiFetch).mockResolvedValueOnce({
    runs: [
      workflowRun({ id: 'old', startedAt: '2026-12-11T09:00:00.000Z' }),
      workflowRun({ id: 'new', startedAt: '2026-12-11T11:00:00.000Z' }),
    ],
  })
  store.selectWorkspace('w1')
  await store.refresh()
  expect(apiFetch).toHaveBeenCalledWith('/api/workspaces/w1/workflow-runs?limit=200')
  expect(store.runs.map((run) => run.id)).toEqual(['new', 'old'])
  expect(store.loaded).toBe(true)
})

it('ignores a response that arrives after a workspace switch', async () => {
  const store = useWorkflowRunsStore()
  const pending = deferred<{ runs: WorkflowRun[] }>()
  vi.mocked(apiFetch).mockReturnValueOnce(pending.promise)
  store.selectWorkspace('w1')
  const refresh = store.refresh()
  store.selectWorkspace('w2')
  pending.resolve({ runs: [workflowRun()] })
  await refresh
  expect(store.runs).toEqual([])
  expect(store.loading).toBe(false)
})

it('reports a load error and clears it after a successful retry', async () => {
  const store = useWorkflowRunsStore()
  store.selectWorkspace('w1')
  vi.mocked(apiFetch).mockRejectedValueOnce(new Error('down'))
  await store.refresh()
  expect(store.error).toBe(true)
  vi.mocked(apiFetch).mockResolvedValueOnce({ runs: [] })
  await store.refresh()
  expect(store.error).toBe(false)
})

it('merges live events of its workspace only, never going back in time or to running', () => {
  const store = useWorkflowRunsStore()
  store.selectWorkspace('w1')
  store.apply(workflowRun({ workspaceId: 'w2', id: 'other' }))
  expect(store.runs).toEqual([])
  store.apply(workflowRun({ status: 'running', updatedAt: '2026-12-11T10:00:01.000Z' }))
  store.apply(workflowRun({ status: 'stopped', updatedAt: '2026-12-11T10:00:02.000Z' }))
  store.apply(workflowRun({ status: 'running', updatedAt: '2026-12-11T10:00:01.500Z' }))
  expect(store.runs[0]?.status).toBe('stopped')
  store.apply(workflowRun({ status: 'running', updatedAt: '2026-12-11T10:00:03.000Z' }))
  expect(store.runs[0]?.status).toBe('stopped')
  expect(store.runForToolCall('toolu_1')?.id).toBe('r1')
})

it('applies the run returned by stop and encodes ids in action paths', async () => {
  const store = useWorkflowRunsStore()
  store.selectWorkspace('w1')
  vi.mocked(apiFetch).mockResolvedValueOnce({
    run: workflowRun({ status: 'stopped', updatedAt: '2026-12-11T10:01:00.000Z' }),
  })
  await store.stop('r1')
  expect(apiFetch).toHaveBeenCalledWith('/api/workspaces/w1/workflow-runs/r1/stop', { method: 'POST' })
  expect(store.runs[0]?.status).toBe('stopped')
  vi.mocked(apiFetch).mockResolvedValueOnce({ entries: [], nextOffset: null })
  await store.fetchTranscript('r1', 'a/b', 40)
  expect(apiFetch).toHaveBeenLastCalledWith(
    '/api/workspaces/w1/workflow-runs/r1/agents/a%2Fb/transcript?offset=40&limit=100',
  )
  vi.mocked(apiFetch).mockResolvedValueOnce({ sessionId: 's1' })
  await store.saveScript('r1', 'code', 'sha')
  expect(apiFetch).toHaveBeenLastCalledWith('/api/workspaces/w1/workflow-runs/r1/script', {
    method: 'POST',
    body: { content: 'code', baseSha256: 'sha' },
  })
})
