import fs from 'node:fs'
import path from 'node:path'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { createMapperState, mapSdkMessage } from '../server/services/agent/engines/claude-code/event-mapper.js'
import type { AgentEvent } from '../server/services/agent/engines/types.js'

const fixtures = path.join(import.meta.dirname, 'fixtures', 'claude-workflow')
const readJsonl = (name: string): SDKMessage[] =>
  fs
    .readFileSync(path.join(fixtures, name), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as SDKMessage)
const launchResult = (name: string) => JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'))
type WorkflowUpdate = Extract<AgentEvent, { kind: 'workflow:update' }>
const updates = (events: AgentEvent[]) => events.filter((e): e is WorkflowUpdate => e.kind === 'workflow:update')

function toolResultMessage(toolUseId: string, result: unknown): SDKMessage {
  return {
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'launched' }] },
    tool_use_result: result,
  } as unknown as SDKMessage
}

describe('Claude workflow mapping', () => {
  it('maps a captured completed run to workflow updates while keeping subagent:progress', () => {
    const state = createMapperState()
    const messages = readJsonl('run.jsonl')
    const all = messages.flatMap((message) => mapSdkMessage(message, state))
    // Today's lifecycle events are kept for engine liveness.
    expect(all.filter((e) => e.kind === 'subagent:progress')).toHaveLength(messages.length)
    expect(all.filter((e) => e.kind === 'subagent:progress').every((e) => e.taskType === 'local_workflow')).toBe(true)

    const list = updates(all)
    expect(list).toHaveLength(messages.length)
    expect(list[0]).toMatchObject({
      toolCallId: 'toolu_019m9znAJeMeqLDBGuJzjuj4',
      taskId: 'w6s0orix0',
      name: 'spike',
      status: 'running',
    })
    expect(list[1].snapshot?.phases).toEqual([
      { index: 1, title: 'A' },
      { index: 2, title: 'B' },
    ])
    // task_updated has no tool_use_id: the learned identity is reused.
    expect(list[6]).toMatchObject({ toolCallId: 'toolu_019m9znAJeMeqLDBGuJzjuj4', status: 'completed' })
    expect(list[6].snapshot).toBeUndefined()
    const last = list.at(-1) as WorkflowUpdate
    expect(last).toMatchObject({ status: 'completed', totalTokens: 12583, toolCalls: 0, durationMs: 2719 })
    expect(last.snapshot?.agents.map((a) => [a.label, a.state, a.agentId])).toEqual([
      ['one', 'done', 'a22955a041404781c'],
      ['two', 'done', 'a6309035617409dee'],
      ['three', 'done', 'ae095bd540295b8b3'],
    ])
    expect(last.snapshot?.agents[0]).toMatchObject({ model: 'claude-haiku-5-5', tokens: 4193, resultPreview: 'one' })
  })

  it('maps a stopped run and its killed update to stopped', () => {
    const state = createMapperState()
    const list = updates(readJsonl('stop.jsonl').flatMap((message) => mapSdkMessage(message, state)))
    expect(list.at(-2)?.status).toBe('stopped')
    expect(list.at(-1)?.status).toBe('stopped')
    expect(list.at(-1)?.snapshot?.agents.at(-1)).toMatchObject({ label: 'three', state: 'error' })
  })

  it('records the launch result paths and the resume source of the tool call', () => {
    const state = createMapperState()
    mapSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'm1',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_019m9znAJeMeqLDBGuJzjuj4',
              name: 'Workflow',
              input: { scriptPath: '/x.js', resumeFromRunId: 'wf_e1f51f1f-093' },
            },
          ],
        },
      } as unknown as SDKMessage,
      state,
    )
    const [started] = updates(mapSdkMessage(readJsonl('run.jsonl')[0], state))
    expect(started.resumeFromRunId).toBe('wf_e1f51f1f-093')
    const result = launchResult('run-launch-result.json')
    const [launched] = updates(mapSdkMessage(toolResultMessage('toolu_019m9znAJeMeqLDBGuJzjuj4', result), state))
    expect(launched).toEqual({
      kind: 'workflow:update',
      toolCallId: 'toolu_019m9znAJeMeqLDBGuJzjuj4',
      taskId: 'w6s0orix0',
      runId: 'wf_e1f51f1f-093',
      name: 'spike',
      resumeFromRunId: 'wf_e1f51f1f-093',
      scriptPath: result.scriptPath,
      transcriptDir: result.transcriptDir,
    })
  })

  it('degrades to name, status and totals when workflow_progress is missing or malformed', () => {
    const state = createMapperState()
    const [first, second] = readJsonl('run.jsonl').slice(0, 2) as unknown as Record<string, unknown>[]
    mapSdkMessage(first as unknown as SDKMessage, state)
    const malformed = { ...second, workflow_progress: [null, 3, { type: 'workflow_agent' }, { type: 'x', index: 1 }] }
    const [update] = updates(mapSdkMessage(malformed as unknown as SDKMessage, state))
    expect(update).toMatchObject({ status: 'running', taskId: 'w6s0orix0', totalTokens: 0 })
    expect(update.snapshot).toEqual({ phases: [], agents: [] })
    const { workflow_progress: _omit, ...withoutProgress } = second
    const [bare] = updates(mapSdkMessage(withoutProgress as unknown as SDKMessage, state))
    expect(bare.snapshot).toBeUndefined()
  })

  it('accepts a launch result only for a Workflow tool call', () => {
    const state = createMapperState()
    const result = launchResult('run-launch-result.json')
    // No Workflow call seen: a workflow-shaped result is not enough.
    expect(updates(mapSdkMessage(toolResultMessage('toolu_unknown', result), state))).toEqual([])
    mapSdkMessage(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'm2',
          content: [
            { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'ls' } },
            { type: 'tool_use', id: 'toolu_wf', name: 'Workflow', input: { script: 'x' } },
          ],
        },
      } as unknown as SDKMessage,
      state,
    )
    // Parallel results share one message-level tool_use_result.
    const mixed = {
      type: 'user',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_bash', content: 'files' },
          { type: 'tool_result', tool_use_id: 'toolu_wf', content: 'launched' },
        ],
      },
      tool_use_result: result,
    } as unknown as SDKMessage
    expect(updates(mapSdkMessage(mixed, state)).map((update) => update.toolCallId)).toEqual(['toolu_wf'])
  })

  it('assigns a shared launch result only to the workflow that owns its task', () => {
    const state = createMapperState()
    const result = launchResult('run-launch-result.json')
    const ids = ['toolu_other', 'toolu_019m9znAJeMeqLDBGuJzjuj4']
    mapSdkMessage(
      {
        type: 'assistant',
        message: { id: 'm3', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Workflow', input: {} })) },
      } as unknown as SDKMessage,
      state,
    )
    const parallel = {
      type: 'user',
      message: { content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'launched' })) },
      tool_use_result: result,
    } as unknown as SDKMessage
    // Without task_started the result cannot be attributed safely.
    expect(updates(mapSdkMessage(parallel, state))).toEqual([])
    mapSdkMessage(readJsonl('run.jsonl')[0], state)
    expect(updates(mapSdkMessage(parallel, state)).map((event) => event.toolCallId)).toEqual([ids[1]])
  })

  it('ignores other task types and non-workflow tool results', () => {
    const state = createMapperState()
    const agentTask = {
      type: 'system',
      subtype: 'task_started',
      task_id: 't1',
      tool_use_id: 'tu1',
      task_type: 'local_agent',
    }
    expect(updates(mapSdkMessage(agentTask as unknown as SDKMessage, state))).toEqual([])
    expect(updates(mapSdkMessage(toolResultMessage('tu2', { status: 'ok' }), state))).toEqual([])
    expect(updates(mapSdkMessage(toolResultMessage('tu3', 'Error: refused'), state))).toEqual([])
  })
})
