import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import {
  createMapperState,
  KNOWN_ERROR_RESULT_SUBTYPES,
  mapSdkMessage,
  tryEmitQuota,
} from '../server/services/agent/engines/claude-code/event-mapper.js'
import type { AgentEvent } from '../server/services/agent/engines/types.js'

// The SDK type union is broad; tests build minimal-shape objects and cast through
// `unknown as SDKMessage` so we don't have to spell out every required field.
function asMsg(obj: Record<string, unknown>): SDKMessage {
  return obj as unknown as SDKMessage
}

describe('event-mapper', () => {
  describe('stream_event partial assistant messages', () => {
    it('emits text deltas under the streamed assistant message id', () => {
      const state = createMapperState()

      mapSdkMessage(
        asMsg({
          type: 'stream_event',
          event: { type: 'message_start', message: { id: 'msg-streamed' } },
        }),
        state,
      )

      expect(
        mapSdkMessage(
          asMsg({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } },
          }),
          state,
        ),
      ).toEqual([{ kind: 'message:text', messageId: 'msg-streamed', text: 'Hello', streaming: true }])
    })

    it('attributes a child stream, final message and tool result to its Task call', () => {
      const state = createMapperState()
      mapSdkMessage(
        asMsg({
          type: 'stream_event',
          parent_tool_use_id: 'task-1',
          event: { type: 'message_start', message: { id: 'child-1' } },
        }),
        state,
      )
      expect(
        mapSdkMessage(
          asMsg({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'working' } },
          }),
          state,
        ),
      ).toEqual([
        {
          kind: 'message:text',
          messageId: 'child-1',
          text: 'working',
          streaming: true,
          origin: { kind: 'subagent', toolCallId: 'task-1' },
        },
      ])
      expect(
        mapSdkMessage(
          asMsg({
            type: 'assistant',
            parent_tool_use_id: 'task-1',
            message: {
              id: 'child-1',
              content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'a.ts' } }],
              stop_reason: 'tool_use',
            },
          }),
          state,
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'tool:call',
            toolCallId: 'read-1',
            origin: { kind: 'subagent', toolCallId: 'task-1' },
          }),
          expect.objectContaining({
            kind: 'message:end',
            messageId: 'child-1',
            origin: { kind: 'subagent', toolCallId: 'task-1' },
          }),
        ]),
      )
      expect(
        mapSdkMessage(
          asMsg({
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'ok' }] },
          }),
          state,
        ),
      ).toEqual([
        {
          kind: 'tool:result',
          toolCallId: 'read-1',
          output: 'ok',
          isError: false,
          origin: { kind: 'subagent', toolCallId: 'task-1' },
        },
      ])
    })
  })

  describe('system:init', () => {
    it('emits session:started + skills:discovered', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'init',
          session_id: 'sess-1',
          model: 'claude-sonnet-4-5',
          slash_commands: ['help', 'plan'],
        }),
        state,
      )
      expect(events).toEqual([
        { kind: 'session:started', engineSessionId: 'sess-1', model: 'claude-sonnet-4-5' },
        { kind: 'skills:discovered', skills: ['help', 'plan'] },
      ])
      expect(state.sessionStartedEmitted).toBe(true)
      expect(state.sessionId).toBe('sess-1')
    })

    it('does not emit a duplicate session:started for the same session_id', () => {
      const state = createMapperState()
      mapSdkMessage(asMsg({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude' }), state)
      const events = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude' }),
        state,
      )
      expect(events.find((e) => e.kind === 'session:started')).toBeUndefined()
    })
  })

  describe('system:compact / compact_boundary', () => {
    it('emits session:compacted for compact_boundary', () => {
      const events = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'compact_boundary', session_id: 's' }),
        createMapperState(),
      )
      expect(events).toEqual([{ kind: 'session:compacted' }])
    })

    it('emits session:compacted for legacy compact subtype', () => {
      const events = mapSdkMessage(asMsg({ type: 'system', subtype: 'compact', session_id: 's' }), createMapperState())
      expect(events).toEqual([{ kind: 'session:compacted' }])
    })

    it('emits session:compacting active:true on system status compacting', () => {
      const events = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'status', status: 'compacting', session_id: 's' }),
        createMapperState(),
      )
      expect(events).toEqual([{ kind: 'session:compacting', active: true }])
    })

    it('emits session:compacting active:false when status clears (not compacting)', () => {
      const events = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'status', status: null, session_id: 's' }),
        createMapperState(),
      )
      expect(events).toEqual([{ kind: 'session:compacting', active: false }])
    })
  })

  describe('rate_limit_event', () => {
    it('emits rate_limit with normalised buckets', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'rate_limit_event',
          session_id: 's',
          rate_limit_info: {
            status: 'allowed_warning',
            rateLimitType: 'five_hour',
            utilization: 0.8,
            resetsAt: 1714521600,
          },
        }),
        createMapperState(),
      )
      expect(events).toHaveLength(1)
      expect(events[0].kind).toBe('rate_limit')
      const ev = events[0] as { kind: 'rate_limit'; info: { buckets: Array<{ id: string; usedPct: number }> } }
      expect(ev.info.buckets.length).toBeGreaterThan(0)
      expect(ev.info.buckets[0].id).toBe('five_hour')
      expect(ev.info.buckets[0].usedPct).toBe(80)
    })
  })

  describe('subagent task events', () => {
    it.each(['local_bash', 'local_agent', 'mcp_task', 'local_workflow'])(
      'retains task classification on progress and completion (%s)',
      (taskType) => {
        const state = createMapperState()
        mapSdkMessage(
          asMsg({ type: 'system', subtype: 'task_started', task_id: 'job', tool_use_id: 'tool', task_type: taskType }),
          state,
        )
        // A workflow also emits its own `workflow:update` after the subagent:progress.
        for (const message of [
          { subtype: 'task_progress', task_id: 'job' },
          { subtype: 'task_notification', tool_use_id: 'tool', status: 'completed' },
          { subtype: 'task_updated', task_id: 'job', patch: { status: 'killed' } },
        ])
          expect(mapSdkMessage(asMsg({ type: 'system', ...message }), state)[0]).toMatchObject({
            kind: 'subagent:progress',
            taskType,
          })
      },
    )

    it('emits subagent:progress with running for task_started', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_started',
          session_id: 's',
          task_id: 'task-1',
          tool_use_id: 'tool-1',
          description: 'doing the thing',
          task_type: 'general',
        }),
        createMapperState(),
      )
      expect(events).toEqual([
        {
          kind: 'subagent:progress',
          taskId: 'task-1',
          toolCallId: 'tool-1',
          status: 'running',
          phase: 'started',
          description: 'doing the thing',
          taskType: 'general',
          lastToolName: undefined,
          totalTokens: undefined,
          toolUses: undefined,
          durationMs: undefined,
        },
      ])
    })

    it('emits subagent:progress with running for task_progress', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_progress',
          session_id: 's',
          tool_use_id: 'tool-1',
          description: 'progressing',
          last_tool_name: 'Read',
          usage: { total_tokens: 100, tool_uses: 2, duration_ms: 500 },
        }),
        createMapperState(),
      )
      expect(events).toEqual([
        {
          kind: 'subagent:progress',
          toolCallId: 'tool-1',
          status: 'running',
          phase: 'progress',
          description: 'progressing',
          taskType: undefined,
          lastToolName: 'Read',
          totalTokens: 100,
          toolUses: 2,
          durationMs: 500,
        },
      ])
    })

    it('emits subagent:progress with done when task_notification has completed status', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_notification',
          session_id: 's',
          tool_use_id: 'tool-1',
          status: 'completed',
        }),
        createMapperState(),
      )
      expect(events[0]).toMatchObject({ kind: 'subagent:progress', status: 'done' })
    })

    it('emits subagent:progress with done for any task_notification status, including ones outside the known set', () => {
      // task_notification is only ever emitted when a task finishes (unlike
      // task_started/task_progress) — a future SDK status value must not be
      // mistaken for "still running" and leave the subagent tracked forever.
      const events = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_notification',
          session_id: 's',
          tool_use_id: 'tool-1',
          status: 'succeeded',
        }),
        createMapperState(),
      )
      expect(events[0]).toMatchObject({ kind: 'subagent:progress', status: 'done' })
    })

    it('uses task_id as the UI fallback when task events omit tool_use_id', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_started',
          session_id: 's',
          task_id: 'task-1',
          description: 'no tool id',
        }),
        createMapperState(),
      )
      expect(events).toMatchObject([{ kind: 'subagent:progress', taskId: 'task-1', toolCallId: 'task-1' }])
    })

    it('reuses the tool_use_id learned for a task when later task events carry only task_id', () => {
      // Real LFB sequence: a relaunched/killed task keeps emitting events with
      // only task_id. Without the learned mapping the task would be tracked
      // under a second identity and never settle.
      const state = createMapperState()
      mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_started',
          session_id: 's',
          task_id: 'a3120df306c4d4dff',
          tool_use_id: 'toolu_01Uq',
        }),
        state,
      )
      const progress = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_progress', session_id: 's', task_id: 'a3120df306c4d4dff' }),
        state,
      )
      const done = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_notification',
          session_id: 's',
          task_id: 'a3120df306c4d4dff',
          status: 'completed',
        }),
        state,
      )
      expect(progress).toMatchObject([
        { kind: 'subagent:progress', toolCallId: 'toolu_01Uq', taskId: 'a3120df306c4d4dff', status: 'running' },
      ])
      expect(done).toMatchObject([
        { kind: 'subagent:progress', toolCallId: 'toolu_01Uq', taskId: 'a3120df306c4d4dff', status: 'done' },
      ])
    })

    it('maps task_notification failed and stopped to distinct terminal statuses', () => {
      const note = (status: string) =>
        mapSdkMessage(
          asMsg({ type: 'system', subtype: 'task_notification', session_id: 's', task_id: 't1', status }),
          createMapperState(),
        )
      expect(note('failed')[0]).toMatchObject({ kind: 'subagent:progress', status: 'failed' })
      expect(note('stopped')[0]).toMatchObject({ kind: 'subagent:progress', status: 'stopped' })
      expect(note('completed')[0]).toMatchObject({ kind: 'subagent:progress', status: 'done' })
    })

    it('tags running events with their phase: started for task_started, progress for task_progress', () => {
      const state = createMapperState()
      const started = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_started', session_id: 's', task_id: 't1', tool_use_id: 'tool-1' }),
        state,
      )
      const progress = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_progress', session_id: 's', task_id: 't1' }),
        state,
      )
      const done = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_notification', session_id: 's', task_id: 't1', status: 'completed' }),
        state,
      )
      expect(started[0]).toMatchObject({ status: 'running', phase: 'started' })
      expect(progress[0]).toMatchObject({ status: 'running', phase: 'progress' })
      expect(done[0]).not.toHaveProperty('phase')
    })

    it('maps task_updated terminal patch statuses and ignores non-terminal patches', () => {
      const state = createMapperState()
      mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_started', session_id: 's', task_id: 't1', tool_use_id: 'tool-1' }),
        state,
      )
      const update = (patch: Record<string, unknown>) =>
        mapSdkMessage(asMsg({ type: 'system', subtype: 'task_updated', session_id: 's', task_id: 't1', patch }), state)
      expect(update({ status: 'killed' })).toMatchObject([
        { kind: 'subagent:progress', toolCallId: 'tool-1', taskId: 't1', status: 'stopped' },
      ])
      expect(update({ status: 'failed', error: 'boom' })).toMatchObject([
        { kind: 'subagent:progress', toolCallId: 'tool-1', taskId: 't1', status: 'failed' },
      ])
      expect(update({ status: 'completed' })).toMatchObject([
        { kind: 'subagent:progress', toolCallId: 'tool-1', taskId: 't1', status: 'done' },
      ])
      expect(update({ status: 'running' })).toEqual([])
      expect(update({ status: 'paused' })).toEqual([])
      expect(update({ is_backgrounded: true })).toEqual([])
      expect(update({})).toEqual([])
    })

    it('carries ambient and skip_transcript from task_started onto every later event of the task', () => {
      const state = createMapperState()
      const started = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_started',
          session_id: 's',
          task_id: 'mon-1',
          tool_use_id: 'tool-mon',
          description: 'Wait for the new CI/CD Pipeline run',
          task_type: 'monitor',
          ambient: true,
          skip_transcript: true,
        }),
        state,
      )
      // task_progress carries no ambient field in the SDK types.
      const progress = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_progress', session_id: 's', task_id: 'mon-1' }),
        state,
      )
      const updated = mapSdkMessage(
        asMsg({
          type: 'system',
          subtype: 'task_updated',
          session_id: 's',
          task_id: 'mon-1',
          patch: { status: 'killed' },
        }),
        state,
      )
      expect(started[0]).toMatchObject({ ambient: true, skipTranscript: true, status: 'running' })
      expect(progress[0]).toMatchObject({ ambient: true, skipTranscript: true, status: 'running' })
      expect(updated[0]).toMatchObject({ ambient: true, skipTranscript: true, status: 'stopped' })
    })

    it('omits ambient for ordinary tasks', () => {
      const events = mapSdkMessage(
        asMsg({ type: 'system', subtype: 'task_started', session_id: 's', task_id: 't1', tool_use_id: 'tool-1' }),
        createMapperState(),
      )
      expect(events[0]).not.toHaveProperty('ambient')
      expect(events[0]).not.toHaveProperty('skipTranscript')
    })
  })

  describe('assistant messages', () => {
    it('emits message:text streaming=true for text blocks', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: { id: 'm1', content: [{ type: 'text', text: 'hello world' }] },
        }),
        createMapperState(),
      )
      expect(events[0]).toEqual({ kind: 'message:text', messageId: 'm1', text: 'hello world', streaming: true })
    })

    it('emits message:thinking for thinking blocks', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: { id: 'm1', content: [{ type: 'thinking', thinking: 'pondering' }] },
        }),
        createMapperState(),
      )
      expect(events[0]).toEqual({ kind: 'message:thinking', messageId: 'm1', text: 'pondering' })
    })

    it('emits tool:call for tool_use blocks', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: {
            id: 'm1',
            content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { path: '/x' } }],
          },
        }),
        createMapperState(),
      )
      expect(events[0]).toEqual({
        kind: 'tool:call',
        messageId: 'm1',
        toolCallId: 'tu-1',
        name: 'Read',
        input: { path: '/x' },
      })
    })

    it('emits message:end and clears openMessages on stop_reason end_turn', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: {
            id: 'm1',
            content: [{ type: 'text', text: 'done' }],
            stop_reason: 'end_turn',
          },
        }),
        state,
      )
      expect(events.find((e) => e.kind === 'message:end')).toEqual({ kind: 'message:end', messageId: 'm1' })
      expect(state.openMessages.has('m1')).toBe(false)
    })

    it('closes a previous open message when a new messageId arrives', () => {
      const state = createMapperState()
      mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: { id: 'm1', content: [{ type: 'text', text: 'first' }] },
        }),
        state,
      )
      const events = mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: { id: 'm2', content: [{ type: 'text', text: 'second' }] },
        }),
        state,
      )
      expect(events[0]).toEqual({ kind: 'message:end', messageId: 'm1' })
      expect(state.openMessages.has('m1')).toBe(false)
      expect(state.openMessages.has('m2')).toBe(true)
    })

    it('emits session:brainstorm-complete when text contains the marker', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: {
            id: 'm1',
            content: [{ type: 'text', text: 'all good [BRAINSTORM_COMPLETE]' }],
          },
        }),
        createMapperState(),
      )
      expect(events.some((e) => e.kind === 'session:brainstorm-complete')).toBe(true)
    })
  })

  describe('user tool_result messages', () => {
    it('emits tool:result for tool_result blocks', () => {
      const events = mapSdkMessage(
        asMsg({
          type: 'user',
          session_id: 's',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'output text', is_error: false }],
          },
        }),
        createMapperState(),
      )
      expect(events[0]).toEqual({
        kind: 'tool:result',
        toolCallId: 'tu-1',
        output: 'output text',
        isError: false,
      })
    })
  })

  describe('result message', () => {
    it('emits usage with token counts and closes open messages', () => {
      const state = createMapperState()
      // Open a message first
      mapSdkMessage(
        asMsg({
          type: 'assistant',
          session_id: 's',
          message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] },
        }),
        state,
      )
      const events = mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'success',
          session_id: 's',
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 3,
          },
          total_cost_usd: 0.01,
        }),
        state,
      )
      expect(events.find((e) => e.kind === 'message:end')).toEqual({ kind: 'message:end', messageId: 'm1' })
      const usage = events.find((e) => e.kind === 'usage')
      expect(usage).toEqual({
        kind: 'usage',
        inputTokens: 10,
        outputTokens: 20,
        cacheRead: 5,
        cacheWrite: 3,
        costUsd: 0.01,
      })
      expect(state.openMessages.size).toBe(0)
    })

    it('does not emit a deferred event for stop_reason=tool_deferred (handled by canUseTool)', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'success',
          stop_reason: 'tool_deferred',
          deferred_tool_use: { id: 'toolu_01abc', name: 'AskUserQuestion', input: {} },
        }),
        state,
      )
      // No deferred event kind exists anymore — the canUseTool callback in
      // engine.ts is the source of truth for AskUserQuestion / permission
      // pauses. The result message just closes any open messages.
      expect(events.find((e) => e.kind.startsWith('session:user-input-requested'))).toBeUndefined()
    })

    it('surfaces an error event and sets sawErrorResult for error_max_turns', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'error_max_turns',
          session_id: 's',
          usage: { input_tokens: 1, output_tokens: 2 },
          error: 'reached max turns',
        }),
        state,
      )
      const error = events.find((e) => e.kind === 'error')
      expect(error).toBeDefined()
      expect(error).toMatchObject({ kind: 'error', category: 'other' })
      expect((error as { message: string }).message).toContain('error_max_turns')
      expect((error as { message: string }).message).toContain('reached max turns')
      // usage event must still be emitted afterwards
      expect(events.find((e) => e.kind === 'usage')).toBeDefined()
      expect(state.sawErrorResult).toBe(true)
    })

    it('treats unknown error_* subtypes as errors (forward-compat)', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'error_brand_new_failure_mode',
          session_id: 's',
        }),
        state,
      )
      expect(events.find((e) => e.kind === 'error')).toBeDefined()
      expect(state.sawErrorResult).toBe(true)
    })

    it('treats error_during_execution as a clean stop when userInterrupted is set', () => {
      // A user-initiated interrupt makes the SDK end the run with a
      // `result` whose subtype is `error_during_execution`. That is not an
      // agent failure — it must not surface an `error` event or flag
      // `sawErrorResult` (which would push the workspace into `error`).
      const state = createMapperState()
      state.userInterrupted = true
      const events = mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'error_during_execution',
          session_id: 's',
          usage: { input_tokens: 1, output_tokens: 2 },
        }),
        state,
      )
      expect(events.find((e) => e.kind === 'error')).toBeUndefined()
      expect(state.sawErrorResult).toBe(false)
      // usage is still reported for the interrupted run
      expect(events.find((e) => e.kind === 'usage')).toBeDefined()
    })

    it('still surfaces error_during_execution as an error when not interrupted', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'error_during_execution',
          session_id: 's',
        }),
        state,
      )
      expect(events.find((e) => e.kind === 'error')).toBeDefined()
      expect(state.sawErrorResult).toBe(true)
    })

    it('does not flag sawErrorResult on success subtype', () => {
      const state = createMapperState()
      mapSdkMessage(
        asMsg({
          type: 'result',
          subtype: 'success',
          session_id: 's',
          usage: { input_tokens: 1, output_tokens: 2 },
        }),
        state,
      )
      expect(state.sawErrorResult).toBe(false)
    })

    it('treats a success subtype with is_error as a failed result carrying the API error text', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded' }),
        state,
      )
      const errEvent = events.find((e) => e.kind === 'error') as
        | { kind: 'error'; category: string; message: string }
        | undefined
      expect(errEvent?.category).toBe('other')
      expect(errEvent?.message).toContain('API Error: 529 overloaded')
      expect(state.sawErrorResult).toBe(true)
    })

    it('routes a success subtype with is_error and a quota text through the quota path', () => {
      const state = createMapperState()
      const events = mapSdkMessage(
        asMsg({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached.' }),
        state,
      )
      const errors = events.filter((e) => e.kind === 'error') as Array<{ kind: 'error'; category: string }>
      expect(errors).toHaveLength(1)
      expect(errors[0].category).toBe('quota')
    })

    it('keeps a success subtype with is_error a clean stop when userInterrupted is set', () => {
      const state = createMapperState()
      state.userInterrupted = true
      const events = mapSdkMessage(
        asMsg({ type: 'result', subtype: 'success', is_error: true, result: 'Request was aborted.' }),
        state,
      )
      expect(events.find((e) => e.kind === 'error')).toBeUndefined()
      expect(state.sawErrorResult).toBe(false)
    })
  })
})

describe('mapSdkMessage — error result subtype quota discriminator', () => {
  it('flags out-of-extra-usage errors as category=quota', () => {
    const subtype = [...KNOWN_ERROR_RESULT_SUBTYPES][0]
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({
        type: 'result',
        subtype,
        error: "You're out of extra usage · resets 1:30pm (Europe/Paris)",
      }),
      state,
    )
    const errEvent = events.find((e) => e.kind === 'error')
    expect(errEvent).toBeDefined()
    expect((errEvent as { kind: 'error'; category: string }).category).toBe('quota')
  })

  it('flags rate-limit errors as category=quota', () => {
    const subtype = [...KNOWN_ERROR_RESULT_SUBTYPES][0]
    const state = createMapperState()
    const events = mapSdkMessage(asMsg({ type: 'result', subtype, error: 'rate limit reached, retry later' }), state)
    const errEvent = events.find((e) => e.kind === 'error') as { kind: 'error'; category: string } | undefined
    expect(errEvent?.category).toBe('quota')
  })

  it('flags "Claude AI usage limit reached" errors as category=quota', () => {
    const subtype = [...KNOWN_ERROR_RESULT_SUBTYPES][0]
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({ type: 'result', subtype, error: 'Claude AI usage limit reached. Resets at 1:30pm.' }),
      state,
    )
    const errEvent = events.find((e) => e.kind === 'error') as { kind: 'error'; category: string } | undefined
    expect(errEvent?.category).toBe('quota')
  })

  it('keeps category=other for generic error subtypes', () => {
    const subtype = [...KNOWN_ERROR_RESULT_SUBTYPES][0]
    const state = createMapperState()
    const events = mapSdkMessage(asMsg({ type: 'result', subtype, error: 'some unexpected internal failure' }), state)
    const errEvent = events.find((e) => e.kind === 'error') as { kind: 'error'; category: string } | undefined
    expect(errEvent?.category).toBe('other')
  })
})

describe('mapSdkMessage — structured quota signals from the SDK', () => {
  // SDKAssistantMessage carries a typed `error` field — `'rate_limit'` and
  // `'billing_error'` are explicit quota signals.
  it('emits error/quota when assistant message has error="rate_limit"', () => {
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({
        type: 'assistant',
        error: 'rate_limit',
        message: { id: 'msg-1', content: [] },
      }),
      state,
    )
    const errEvent = events.find((e) => e.kind === 'error') as { kind: 'error'; category: string } | undefined
    expect(errEvent?.category).toBe('quota')
    expect(state.sawErrorResult).toBe(true)
  })

  it('emits error/quota when assistant message has error="billing_error"', () => {
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({ type: 'assistant', error: 'billing_error', message: { id: 'msg-1', content: [] } }),
      state,
    )
    const errEvent = events.find((e) => e.kind === 'error') as { kind: 'error'; category: string } | undefined
    expect(errEvent?.category).toBe('quota')
  })

  it('does not emit error/quota for non-quota assistant errors', () => {
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({ type: 'assistant', error: 'invalid_request', message: { id: 'msg-1', content: [] } }),
      state,
    )
    expect(events.find((e) => e.kind === 'error')).toBeUndefined()
    expect(state.sawErrorResult).toBe(false)
  })

  // SDKRateLimitInfo.status === 'rejected' means the request was outright
  // blocked by Anthropic — the most explicit quota signal available.
  it('emits error/quota when rate_limit_event has status="rejected"', () => {
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          rateLimitType: 'five_hour',
          utilization: 1,
          resetsAt: 1714521600,
        },
      }),
      state,
    )
    const errEvent = events.find((e) => e.kind === 'error') as { kind: 'error'; category: string } | undefined
    const rateEvent = events.find((e) => e.kind === 'rate_limit') as
      | { kind: 'rate_limit'; info: { status?: string } }
      | undefined
    expect(rateEvent).toBeDefined()
    expect(rateEvent?.info.status).toBe('rejected')
    expect(errEvent?.category).toBe('quota')
    expect(state.sawErrorResult).toBe(true)
  })

  it('does NOT emit error/quota when rate_limit_event status is "allowed_warning"', () => {
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85 },
      }),
      state,
    )
    expect(events.find((e) => e.kind === 'error')).toBeUndefined()
    expect(state.sawErrorResult).toBe(false)
  })

  // One-shot guard across signal types: structured signal first, then text
  // fallback must not duplicate the error emission.
  it('does not double-emit when both rate_limit_event(rejected) and quota text appear', () => {
    const state = createMapperState()
    const first = mapSdkMessage(
      asMsg({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
      }),
      state,
    )
    const second = mapSdkMessage(
      asMsg({
        type: 'assistant',
        message: {
          id: 'msg-1',
          content: [{ type: 'text', text: "You're out of extra usage" }],
        },
      }),
      state,
    )
    expect(first.filter((e) => e.kind === 'error')).toHaveLength(1)
    expect(second.filter((e) => e.kind === 'error')).toHaveLength(0)
  })
})

describe('tryEmitQuota — cross-surface one-shot guard', () => {
  // The stderr handler in engine.ts and the SDK iterator share a single
  // MapperState. Both surfaces calling tryEmitQuota must result in a single
  // error/quota emission, otherwise handleQuota fires twice → retryCount
  // doubles and the persisted backoff row gets overwritten.
  it('emits a single error event when stderr fires before the SDK signal', () => {
    const state = createMapperState()
    const captured: AgentEvent[] = []
    const emit = (ev: AgentEvent) => captured.push(ev)

    // 1) stderr quota match
    tryEmitQuota(state, emit, 'rate_limit_exceeded')
    // 2) SDK iterator surfaces a structured quota signal in the same run
    const sdkEvents = mapSdkMessage(
      asMsg({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
      }),
      state,
    )

    const stderrErrors = captured.filter((e) => e.kind === 'error')
    const sdkErrors = sdkEvents.filter((e) => e.kind === 'error')
    expect(stderrErrors).toHaveLength(1)
    expect(sdkErrors).toHaveLength(0)
    expect(state.quotaErrorEmitted).toBe(true)
    expect(state.sawErrorResult).toBe(true)
  })

  it('emits a single error event when the SDK signal fires before stderr', () => {
    const state = createMapperState()
    const captured: AgentEvent[] = []
    const emit = (ev: AgentEvent) => captured.push(ev)

    // 1) SDK iterator emits structured quota first
    const sdkEvents = mapSdkMessage(
      asMsg({ type: 'assistant', error: 'rate_limit', message: { id: 'msg-1', content: [] } }),
      state,
    )
    // 2) stderr matches afterwards (CLI lag-write)
    tryEmitQuota(state, emit, "You're out of extra usage")

    expect(sdkEvents.filter((e) => e.kind === 'error')).toHaveLength(1)
    expect(captured.filter((e) => e.kind === 'error')).toHaveLength(0)
  })
})

describe('mapSdkMessage — quota detected in assistant text', () => {
  // Build a minimal `assistant`-typed SDKMessage carrying a single text block.
  // The SDK sometimes streams the canonical "You're out of extra usage..."
  // string this way (no `result.error`), so we must catch it here too.
  function assistantTextMsg(text: string, opts: { stop?: boolean; messageId?: string } = {}): Record<string, unknown> {
    return {
      type: 'assistant',
      message: {
        id: opts.messageId ?? 'msg-1',
        content: [{ type: 'text', text }],
        ...(opts.stop ? { stop_reason: 'end_turn' } : {}),
      },
    }
  }

  it('emits an error/quota event when assistant text matches the quota pattern', () => {
    const state = createMapperState()
    const events = mapSdkMessage(
      asMsg(assistantTextMsg("You're out of extra usage · resets 1:20pm (Europe/Paris)")),
      state,
    )
    const errEvent = events.find((e) => e.kind === 'error') as
      | { kind: 'error'; category: string; message: string }
      | undefined
    expect(errEvent).toBeDefined()
    expect(errEvent?.category).toBe('quota')
  })

  it('flips sawErrorResult so engine surfaces session:ended.reason=error', () => {
    const state = createMapperState()
    mapSdkMessage(asMsg(assistantTextMsg('Claude AI usage limit reached. Resets at 1:30pm.')), state)
    expect(state.sawErrorResult).toBe(true)
  })

  it('emits the error event only once even if the pattern reappears in later text', () => {
    const state = createMapperState()
    const first = mapSdkMessage(asMsg(assistantTextMsg("You're out of extra usage · resets 1:20pm")), state)
    const second = mapSdkMessage(
      asMsg(assistantTextMsg("Still: you're out of extra usage", { messageId: 'msg-2' })),
      state,
    )
    expect(first.filter((e) => e.kind === 'error')).toHaveLength(1)
    expect(second.filter((e) => e.kind === 'error')).toHaveLength(0)
  })

  it.each([
    'PR mise à jour. Le premier sous-agent était mort sur un rate limit ; la surveillance est relancée.',
    'Fixed HTTP 429 handling in the API client.',
    'The response contained "quota exceeded", but the retry succeeded.',
    "You're out of extra usage is the message we now detect in our tests.",
  ])('does not treat an explanation as a quota notice: %s', (text) => {
    const state = createMapperState()
    const events = mapSdkMessage(asMsg(assistantTextMsg(text)), state)
    expect(events.some((event) => event.kind === 'error')).toBe(false)
    expect(state.sawErrorResult).toBe(false)
  })

  it('does not flag normal assistant text', () => {
    const state = createMapperState()
    const events = mapSdkMessage(asMsg(assistantTextMsg('Working on the file…')), state)
    expect(events.find((e) => e.kind === 'error')).toBeUndefined()
    expect(state.sawErrorResult).toBe(false)
  })

  it('still streams the message:text event normally alongside the quota error', () => {
    const state = createMapperState()
    const events = mapSdkMessage(asMsg(assistantTextMsg("You're out of extra usage")), state)
    const textEvent = events.find((e) => e.kind === 'message:text')
    const errEvent = events.find((e) => e.kind === 'error')
    expect(textEvent).toBeDefined()
    expect(errEvent).toBeDefined()
  })
})
