import { describe, expect, it } from 'vitest'
import type { WorkflowRun } from '../../../shared/workflow-runs'
import {
  formatWorkflowDuration,
  formatWorkflowTokens,
  isRunIdActive,
  transcriptParts,
  workflowMetaName,
} from '../utils/workflow-runs'

describe('workflowMetaName', () => {
  it('reads the name from `export const meta`, never returning the script', () => {
    const script = "export const meta = { name: 'spike', description: 'capture', phases: [{title:'A'}] }\nphase('A')"
    expect(workflowMetaName({ script })).toBe('spike')
    expect(workflowMetaName({ script: 'export const meta = {\n  description: "x",\n  name: "multi line"\n}' })).toBe(
      'multi line',
    )
    expect(workflowMetaName({ script: "phase('A')\nawait agent('do it')" })).toBeNull()
    expect(workflowMetaName({ scriptPath: '/x/y.js' })).toBeNull()
    expect(workflowMetaName('raw')).toBeNull()
  })
})

describe('transcriptParts', () => {
  it('renders text, tool calls and tool results readably', () => {
    expect(
      transcriptParts({ line: 0, type: 'user', timestamp: null, message: { role: 'user', content: 'Hello' } }),
    ).toEqual([{ kind: 'text', text: 'Hello' }])
    expect(
      transcriptParts({
        line: 1,
        type: 'assistant',
        timestamp: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hidden' },
            { type: 'text', text: 'Reading' },
            { type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } },
          ],
        },
      }),
    ).toEqual([
      { kind: 'text', text: 'Reading' },
      { kind: 'tool', name: 'Read', text: '{"file_path":"a.ts"}' },
    ])
    expect(
      transcriptParts({
        line: 2,
        type: 'user',
        timestamp: null,
        message: {
          content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'boom' }] }],
        },
      }),
    ).toEqual([{ kind: 'result', isError: true, text: 'boom' }])
  })

  it('marks oversized entries and bounds long text', () => {
    expect(transcriptParts({ line: 3, type: 'assistant', timestamp: null, message: null, truncated: true })).toEqual([
      { kind: 'truncated' },
    ])
    const [part] = transcriptParts({ line: 4, type: 'user', timestamp: null, message: { content: 'x'.repeat(9000) } })
    expect(part?.kind === 'text' && part.text.length).toBeLessThanOrEqual(4001)
  })
})

it('formats durations and token counts compactly', () => {
  expect(formatWorkflowDuration(850)).toBe('850ms')
  expect(formatWorkflowDuration(12_300)).toBe('12.3s')
  expect(formatWorkflowDuration(125_000)).toBe('2m 5s')
  expect(formatWorkflowTokens(950)).toBe('950')
  expect(formatWorkflowTokens(12_400)).toBe('12.4k')
  expect(formatWorkflowTokens(2_500_000)).toBe('2.5M')
})

it('knows when a run id is running again in the same session', () => {
  const run = (overrides: Partial<WorkflowRun>) =>
    ({ id: 'r', sessionId: 's1', runId: 'wf_1', status: 'stopped', ...overrides }) as WorkflowRun
  const stopped = run({ id: 'old' })
  expect(isRunIdActive([stopped], stopped)).toBe(false)
  expect(isRunIdActive([stopped, run({ id: 'new', status: 'running' })], stopped)).toBe(true)
  expect(isRunIdActive([stopped, run({ id: 'new', status: 'running', sessionId: 's2' })], stopped)).toBe(false)
  expect(isRunIdActive([run({ id: 'x', runId: null, status: 'running' })], run({ runId: null }))).toBe(false)
})
