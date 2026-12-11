import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from 'vue-i18n'
import type { WorkflowRun } from '../../../shared/workflow-runs'
import WorkflowScriptDialog from '../components/WorkflowScriptDialog.vue'
import WorkflowTranscriptDialog from '../components/WorkflowTranscriptDialog.vue'
import en from '../i18n/en'
import { useWorkflowRunsStore } from '../stores/workflow-runs'
import { useWorkspaceStore } from '../stores/workspace'
import { ApiError, apiFetch } from '../utils/api'

const notify = vi.fn()
let confirmOk: (() => void) | undefined
const dialog = vi.fn(() => {
  const chain = {
    onOk: (fn: () => void) => {
      confirmOk = fn
      return chain
    },
    onCancel: () => chain,
    onDismiss: () => chain,
  }
  return chain
})
vi.mock('quasar', async (original) => ({
  ...(await original<object>()),
  useQuasar: () => ({ notify, dialog, screen: { lt: { sm: true } } }),
}))
vi.mock('../utils/api', async (original) => ({ ...(await original<object>()), apiFetch: vi.fn() }))

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
const stubs = {
  'q-spinner': true,
  'q-dialog': { props: ['modelValue'], template: '<div v-if="modelValue" class="q-dialog"><slot /></div>' },
  'q-card': { template: '<div><slot /></div>' },
  'q-card-section': { template: '<div><slot /></div>' },
  'q-card-actions': { template: '<div><slot /></div>' },
  'q-input': {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<textarea class="q-input" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  'q-btn': {
    props: ['label', 'disable', 'loading'],
    emits: ['click'],
    template: '<button class="q-btn" :disabled="disable || loading" @click="$emit(\'click\')">{{ label }}</button>',
  },
}
const button = (wrapper: ReturnType<typeof mount>, label: string) =>
  wrapper.findAll('.q-btn').find((item) => item.text() === label)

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
    status: 'failed',
    phases: [],
    agents: [{ index: 1, label: 'one', agentId: 'agent1', state: 'done' }],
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

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  vi.mocked(apiFetch).mockReset()
  confirmOk = undefined
  const workspaces = useWorkspaceStore()
  workspaces.selectedWorkspaceId = 'w1'
  workspaces.workspaces = [{ id: 'w1', autoLoop: false, autoLoopReady: false }] as never
  useWorkflowRunsStore().selectWorkspace('w1')
})

describe('WorkflowScriptDialog.vue', () => {
  function mountDialog(item = run()) {
    useWorkflowRunsStore().apply(item)
    return mount(WorkflowScriptDialog, {
      props: { modelValue: true, run: item },
      global: { stubs, plugins: [i18n] },
    })
  }

  it('edits and runs the script, then handles a conflict by reloading', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce({ content: 'export default 1', sha256: 'sha1' })
    const wrapper = mountDialog()
    await flushPromises()
    expect(wrapper.find('pre').text()).toBe('export default 1')
    await button(wrapper, 'Edit')!.trigger('click')
    await wrapper.find('textarea').setValue('export default 2')
    vi.mocked(apiFetch).mockRejectedValueOnce(
      new ApiError('changed', 412, 'script_changed', '{"currentSha256":"sha2"}'),
    )
    await button(wrapper, 'Run edited script')!.trigger('click')
    await flushPromises()
    expect(apiFetch).toHaveBeenLastCalledWith('/api/workspaces/w1/workflow-runs/r1/script', {
      method: 'POST',
      body: { content: 'export default 2', baseSha256: 'sha1' },
    })
    expect(wrapper.text()).toContain('The script changed since you opened it')
    expect(button(wrapper, 'Run edited script')!.attributes('disabled')).toBeDefined()
    vi.mocked(apiFetch).mockResolvedValueOnce({ content: 'export default 3', sha256: 'sha2' })
    await button(wrapper, 'Reload')!.trigger('click')
    await flushPromises()
    expect(wrapper.find('pre').text()).toBe('export default 3')
    expect(notify).not.toHaveBeenCalled()
  })

  it('confirms first while the auto-loop is ready, then closes on success', async () => {
    useWorkspaceStore().autoLoopStates = { w1: { auto_loop: true, auto_loop_ready: true } } as never
    vi.mocked(apiFetch).mockResolvedValueOnce({ content: 'a', sha256: 'sha1' })
    const wrapper = mountDialog()
    await flushPromises()
    await button(wrapper, 'Edit')!.trigger('click')
    await button(wrapper, 'Run edited script')!.trigger('click')
    await flushPromises()
    expect(dialog).toHaveBeenCalledOnce()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    vi.mocked(apiFetch).mockResolvedValueOnce({ sessionId: 's1' })
    confirmOk!()
    await flushPromises()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]])
  })

  it('offers no editing for a running run and explains missing files', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce({ content: 'a', sha256: 'sha1' })
    const running = mountDialog(run({ status: 'running' }))
    await flushPromises()
    expect(button(running, 'Edit')).toBeUndefined()
    expect(running.text()).toContain('Stop the run before editing its script.')
    running.unmount()

    vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError('gone', 404, 'unavailable', '{}'))
    const gone = mountDialog(run({ id: 'r2' }))
    await flushPromises()
    expect(gone.text()).toContain('no longer available')
    expect(notify).not.toHaveBeenCalled()
  })

  it('offers no editing while the same run id runs again in its session', async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce({ content: 'a', sha256: 'sha1' })
    useWorkflowRunsStore().apply(run({ id: 'again', toolCallId: 'toolu_2', status: 'running' }))
    const wrapper = mountDialog(run({ status: 'stopped' }))
    await flushPromises()
    expect(button(wrapper, 'Edit')).toBeUndefined()
    expect(wrapper.text()).toContain(en['workflows.runIdActiveHint'])
  })
})

describe('WorkflowTranscriptDialog.vue', () => {
  it('pages through a readable conversation', async () => {
    const item = run()
    useWorkflowRunsStore().apply(item)
    vi.mocked(apiFetch).mockResolvedValueOnce({
      entries: [
        { line: 0, type: 'user', timestamp: null, message: { role: 'user', content: 'Reply with one' } },
        {
          line: 1,
          type: 'assistant',
          timestamp: null,
          message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }] },
        },
      ],
      nextOffset: 5,
    })
    const wrapper = mount(WorkflowTranscriptDialog, {
      props: { modelValue: true, run: item, agent: item.agents[0]! },
      global: { stubs, plugins: [i18n] },
    })
    await flushPromises()
    expect(apiFetch).toHaveBeenCalledWith(
      '/api/workspaces/w1/workflow-runs/r1/agents/agent1/transcript?offset=0&limit=100',
    )
    expect(wrapper.text()).toContain('Reply with one')
    expect(wrapper.text()).toContain('{"file_path":"a.ts"}')
    vi.mocked(apiFetch).mockResolvedValueOnce({
      entries: [{ line: 5, type: 'assistant', timestamp: null, message: null, truncated: true }],
      nextOffset: null,
    })
    await button(wrapper, 'Load more')!.trigger('click')
    await flushPromises()
    expect(apiFetch).toHaveBeenLastCalledWith(
      '/api/workspaces/w1/workflow-runs/r1/agents/agent1/transcript?offset=5&limit=100',
    )
    expect(wrapper.text()).toContain('Message too large to display.')
    expect(button(wrapper, 'Load more')).toBeUndefined()
  })

  it('says the conversation is gone instead of retrying', async () => {
    const item = run()
    vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError('gone', 404, 'unavailable', '{}'))
    const wrapper = mount(WorkflowTranscriptDialog, {
      props: { modelValue: true, run: item, agent: item.agents[0]! },
      global: { stubs, plugins: [i18n] },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('no longer available')
    expect(button(wrapper, 'Retry')).toBeUndefined()
  })
})
