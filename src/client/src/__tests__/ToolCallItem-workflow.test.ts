import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import type { WorkflowRun } from '../../../shared/workflow-runs'
import ToolCallItem from '../components/items/ToolCallItem.vue'
import en from '../i18n/en'
import { useWorkflowRunsStore } from '../stores/workflow-runs'

const script = "export const meta = { name: 'spike', description: 'capture' }\nphase('A')\nawait agent('secret prompt')"
const stubs = { 'q-icon': true, 'q-btn': true, 'q-tooltip': true }

function mountItem(staticContent = false) {
  return mount(ToolCallItem, {
    props: { item: { type: 'tool', toolCallId: 'toolu_1', name: 'Workflow', input: { script } }, staticContent },
    global: { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })], stubs },
  })
}

beforeEach(() => setActivePinia(createPinia()))

it('shows the workflow name from meta, never the script source', () => {
  const wrapper = mountItem()
  expect(wrapper.find('.tool-arg').text()).toBe('spike')
  expect(wrapper.html()).not.toContain('secret prompt')
  expect(wrapper.find('.tool-workflow-status').exists()).toBe(false)
})

it('shows the stored run name and its live status', async () => {
  const store = useWorkflowRunsStore()
  store.selectWorkspace('w1')
  store.apply({
    id: 'r1',
    workspaceId: 'w1',
    sessionId: 's1',
    toolCallId: 'toolu_1',
    name: 'renamed',
    status: 'running',
    updatedAt: '2026-12-11T10:00:00.000Z',
    startedAt: '2026-12-11T10:00:00.000Z',
  } as WorkflowRun)
  const wrapper = mountItem()
  expect(wrapper.find('.tool-arg').text()).toBe('renamed')
  expect(wrapper.find('.tool-workflow-status').text()).toBe('running')
  store.apply({ ...store.runs[0]!, status: 'failed', updatedAt: '2026-12-11T10:00:05.000Z' })
  await wrapper.vm.$nextTick()
  expect(wrapper.find('.tool-workflow-status').text()).toBe('failed')
})
