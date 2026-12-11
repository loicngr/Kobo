import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import type { WorkflowRun } from '../../../shared/workflow-runs'
import WorkflowRunsPanel from '../components/WorkflowRunsPanel.vue'
import en from '../i18n/en'
import { useWorkflowRunsStore } from '../stores/workflow-runs'
import { useWorkspaceStore } from '../stores/workspace'
import { ApiError, apiFetch } from '../utils/api'

const notify = vi.fn()
const dialogHandlers: { ok?: () => void; cancel?: () => void } = {}
const dialog = vi.fn(() => {
  const chain = {
    onOk: (fn: () => void) => {
      dialogHandlers.ok = fn
      return chain
    },
    onCancel: (fn: () => void) => {
      dialogHandlers.cancel = fn
      return chain
    },
    onDismiss: () => chain,
  }
  return chain
})
vi.mock('quasar', async (original) => ({
  ...(await original<object>()),
  useQuasar: () => ({ notify, dialog, screen: { lt: { sm: false } } }),
}))
vi.mock('../utils/api', async (original) => ({ ...(await original<object>()), apiFetch: vi.fn() }))

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
const stubs = {
  'q-icon': { props: ['name'], template: '<i class="q-icon" :data-name="name" />' },
  'q-tooltip': true,
  'q-spinner': true,
  'q-btn': {
    props: ['label', 'disable', 'loading'],
    emits: ['click'],
    template:
      '<button class="q-btn" :disabled="disable || loading" @click="$emit(\'click\')">{{ label }}<slot /></button>',
  },
  'q-dialog': { props: ['modelValue'], template: '<div v-if="modelValue" class="q-dialog"><slot /></div>' },
  'q-card': { template: '<div><slot /></div>' },
  'q-card-section': { template: '<div><slot /></div>' },
  'q-card-actions': { template: '<div><slot /></div>' },
  WorkflowScriptDialog: { props: ['modelValue', 'run'], template: '<div class="script-dialog-stub" />' },
  WorkflowTranscriptDialog: {
    props: ['modelValue', 'run', 'agent'],
    template: '<div v-if="modelValue" class="transcript-dialog-stub">{{ agent?.agentId }}</div>',
  },
}

function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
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
    phases: [
      { index: 1, title: 'Explore' },
      { index: 2, title: 'Build' },
    ],
    agents: [
      {
        index: 1,
        label: 'one',
        phaseIndex: 1,
        agentId: 'agent1',
        model: 'claude-haiku-5-5',
        state: 'done',
        tokens: 12_400,
        cached: true,
      },
      { index: 2, label: 'two', phaseIndex: 2, agentId: 'agent2', state: 'start', lastToolName: 'Read' },
    ],
    totalTokens: 15_000,
    toolCalls: 7,
    durationMs: 12_300,
    hasScript: true,
    startedAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    endedAt: null,
    ...overrides,
  }
}

function mountPanel(runs: WorkflowRun[]) {
  const store = useWorkflowRunsStore()
  store.selectWorkspace('w1')
  for (const item of runs) store.apply(item)
  return mount(WorkflowRunsPanel, { global: { stubs, plugins: [i18n] } })
}

describe('WorkflowRunsPanel.vue', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.mocked(apiFetch).mockReset()
    delete dialogHandlers.ok
    const workspaces = useWorkspaceStore()
    workspaces.selectedWorkspaceId = 'w1'
    workspaces.workspaces = [{ id: 'w1', engine: 'claude-code', autoLoop: false, autoLoopReady: false }] as never
  })

  it('lists runs newest first, the running one expanded with its phases and agents', () => {
    // A running run counts from its start, past Claude's last figure (12.3s).
    vi.setSystemTime(new Date('2026-12-11T10:00:21.000Z'))
    const wrapper = mountPanel([
      run({ id: 'old', status: 'completed', name: 'first', startedAt: '2026-12-11T09:00:00.000Z' }),
      run(),
    ])
    const cards = wrapper.findAll('.workflow-run')
    expect(cards.map((card) => card.attributes('data-run-id'))).toEqual(['r1', 'old'])
    const running = cards[0]!
    expect(running.text()).toContain('21.0s')
    expect(running.text()).toContain('15.0k tokens')
    expect(running.text()).toContain('7 tool calls')
    expect(running.findAll('.workflow-phase-title').map((title) => title.text())).toEqual(['Explore', 'Build'])
    expect(running.text()).toContain('claude-haiku-5-5')
    expect(running.text()).toContain('cached')
    expect(running.text()).toContain('Read')
    expect(cards[1]!.find('.workflow-phase-title').exists()).toBe(false)
    expect(running.text()).toContain('Stop')
    expect(running.text()).not.toContain('Resume')
    expect(cards[1]!.text()).not.toContain('Resume')
    expect(cards[1]!.text()).toContain('Result')
    vi.useRealTimers()
  })

  it('stops a running run', async () => {
    const wrapper = mountPanel([run()])
    vi.mocked(apiFetch).mockResolvedValueOnce({
      run: run({ status: 'stopped', updatedAt: '2026-12-11T10:01:00.000Z' }),
    })
    await wrapper
      .findAll('.q-btn')
      .find((button) => button.text() === 'Stop')!
      .trigger('click')
    await flushPromises()
    expect(apiFetch).toHaveBeenCalledWith('/api/workspaces/w1/workflow-runs/r1/stop', { method: 'POST' })
    expect(wrapper.find('.workflow-run').attributes('data-status')).toBe('stopped')
  })

  it('confirms before resuming while the auto-loop is ready, and reports a refused message', async () => {
    useWorkspaceStore().autoLoopStates = { w1: { auto_loop: true, auto_loop_ready: true } } as never
    const wrapper = mountPanel([run({ status: 'failed' })])
    await wrapper
      .findAll('.q-btn')
      .find((button) => button.text() === 'Resume')!
      .trigger('click')
    expect(dialog).toHaveBeenCalledOnce()
    expect(apiFetch).not.toHaveBeenCalled()
    vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError('Compaction in progress', 409, 'message_refused', '{}'))
    dialogHandlers.ok!()
    await flushPromises()
    expect(apiFetch).toHaveBeenCalledWith('/api/workspaces/w1/workflow-runs/r1/resume', { method: 'POST' })
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative', message: 'Kōbō did not send the request: Compaction in progress' }),
    )
  })

  it('opens the conversation of an agent row', async () => {
    const wrapper = mountPanel([run()])
    await wrapper.find('[data-agent-id="agent2"]').trigger('click')
    expect(wrapper.find('.transcript-dialog-stub').text()).toBe('agent2')
  })

  it('says when the result files are gone instead of failing', async () => {
    const wrapper = mountPanel([run({ status: 'completed' })])
    vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError('gone', 404, 'unavailable', '{}'))
    await wrapper
      .findAll('.q-btn')
      .find((button) => button.text() === 'Result')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.find('.q-dialog').text()).toContain('no longer available')
    expect(notify).not.toHaveBeenCalled()
  })

  it('shows the result of an ended run', async () => {
    const wrapper = mountPanel([run({ status: 'completed' })])
    vi.mocked(apiFetch).mockResolvedValueOnce({
      status: 'completed',
      result: { answer: 42 },
      resultTruncated: false,
      durationMs: 1000,
    })
    await wrapper
      .findAll('.q-btn')
      .find((button) => button.text() === 'Result')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.find('.q-dialog').text()).toContain('"answer": 42')
  })

  it('hides Resume while the same run id is running again in its session', () => {
    const wrapper = mountPanel([
      run({ id: 'old', status: 'stopped', startedAt: '2026-12-11T09:00:00.000Z' }),
      run({ id: 'again', toolCallId: 'toolu_2' }),
      run({ id: 'other', status: 'failed', runId: 'run-2', startedAt: '2026-12-11T08:00:00.000Z' }),
    ])
    const text = (id: string) => wrapper.find(`[data-run-id="${id}"]`).text()
    expect(text('old')).not.toContain('Resume')
    expect(text('other')).toContain('Resume')
  })

  it('explains a refused double relaunch', async () => {
    const wrapper = mountPanel([run({ status: 'failed' })])
    vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError('busy', 409, 'run_already_active', '{}'))
    await wrapper
      .findAll('.q-btn')
      .find((button) => button.text() === 'Resume')!
      .trigger('click')
    await flushPromises()
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'negative', message: en['workflows.runAlreadyActive'] }),
    )
  })
})
