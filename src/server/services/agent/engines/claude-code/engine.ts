import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  type CanUseTool,
  type HookCallback,
  type McpStdioServerConfig,
  type Options,
  type PermissionResult,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { nanoid } from 'nanoid'
import { getKoboPromptCapabilities } from '../../../../../shared/launch-instructions.js'
import { PROGRESS_BAR_PROMPT } from '../../../../../shared/progress-bar-prompts.js'
import { isProgressBarTool } from '../../../../../shared/progress-bar-tools.js'
import { isSubagentTask } from '../../../../../shared/subagent-classification.js'
import { isUserContentTool } from '../../../../../shared/user-content-tools.js'
import { isWorkspacePermissionAllowed } from '../../../workspace-permission-policy-service.js'
import { createStreamingBatcher } from '../../streaming-batcher.js'
import { createTurnLiveness } from '../../turn-liveness.js'
import { contextUsageEvent, NOT_ENOUGH_MESSAGES_TO_COMPACT } from '../context-usage.js'
import { observeNativeSpawn } from '../native-spawn.js'
import {
  AGENT_NO_LONGER_RUNNING_TEXT,
  type AgentEngine,
  type AgentEvent,
  type EngineProcess,
  type StartOptions,
} from '../types.js'
import { CLAUDE_CODE_CAPABILITIES } from './capabilities.js'
import { createMapperState, mapSdkMessage, QUOTA_PATTERN, tryEmitQuota } from './event-mapper.js'
import { buildClaudeOptions } from './options-builder.js'
import { buildCompactionSessionStartOutput } from './precompact-hook.js'
import { createProgressReportingHook } from './progress-reporting-hook.js'
import { resolveClaudeBinaryPath } from './resolve-binary.js'
import { buildStopHookOutput } from './stop-hook.js'

type McpStdioServerConfigWithAlwaysLoad = McpStdioServerConfig & { alwaysLoad: boolean }

/**
 * Grace window between the SDK's terminal `result` message and the generator
 * reaching `done`. A healthy run closes within milliseconds; if the generator
 * stays parked past this (a hung subagent task or stuck MCP/teardown), the
 * post-result drain watchdog force-emits `session:ended` so the orchestrator
 * and auto-loop are not frozen forever.
 */
export const RESULT_DRAIN_TIMEOUT_MS = 15_000
/**
 * Deadline for a stream that stops reporting ANY activity. The former
 * text-only guard was re-armed solely on a message with text and no tool call
 * — the minority shape — so a run frozen mid-tool-call had no timer at all,
 * `isAlive()` kept answering true, and the workspace stayed `executing`
 * forever with zero trace. Exported so tests never hard-code the value.
 */
export const CLAUDE_STREAM_IDLE_TIMEOUT_MS = 120_000
/**
 * Idle ceiling while a FOREGROUND tool call is in flight (tool:call seen, no
 * tool:result yet). A long Bash run — a test suite, a CI-poll sleep — emits no
 * SDK message until its tool_result, so the short deadline would kill a
 * healthy session mid-tool (the "random session stops" bug). A genuinely dead
 * stream is still reaped once this longer ceiling elapses.
 */
export const CLAUDE_TOOL_IDLE_TIMEOUT_MS = 30 * 60_000
/** Absolute ceiling on a context compaction, independent of tool idle time. */
export const COMPACTION_STALL_TIMEOUT_MS = 10 * 60_000
// Safety net for a subagent whose terminal `task_notification` carries a
// status outside the mapper's known-terminal set (SDK schema drift) — it
// never clears `activeSubagentToolCallIds`, which otherwise blocks
// `inputStream.close()`/the result-drain watchdog forever. Generous window:
// legitimate subagents can run for several minutes.
export const SUBAGENT_STALL_TIMEOUT_MS = 10 * 60_000
/** After the last background subagent completes, the CLI normally resumes the
 *  parent on its own. Closing the input before that continuation starts makes
 *  every permission request of it fail with "Stream closed", so wait this long
 *  for a parent message before draining a stream that did not continue. */
export const BACKGROUND_CONTINUATION_GRACE_MS = 60_000
/** A `result` does not always end the stream: resuming a session killed
 *  mid-turn first settles the interrupted turn with an empty result, then
 *  runs the new prompt right away. Wait this long for a follow-up before
 *  closing the input it still needs for permission requests. */
export const RESULT_CONTINUATION_GRACE_MS = 3_000
const MAX_PENDING_USER_MESSAGES = 20

function toMcpServersMap(specs: StartOptions['mcpServers']): Options['mcpServers'] | undefined {
  if (!specs || specs.length === 0) return undefined
  const map: Record<string, McpStdioServerConfigWithAlwaysLoad> = {}
  for (const s of specs) {
    // `alwaysLoad: true` is required: without it, MCP tools sit behind the
    // SDK's ToolSearch indirection that — even under bypassPermissions —
    // surfaces a "haven't granted it yet" gate. With it, MCP tools behave
    // like built-ins, matching pre-SDK CLI behaviour.
    map[s.name] = { type: 'stdio', command: s.command, args: s.args, env: s.env, alwaysLoad: true }
  }
  return map
}

interface PendingResolver {
  resolve: (result: PermissionResult) => void
  /**
   * Detaches the abort listener. The signal lives as long as the session, so
   * without this every resolved permission leaves a listener behind — memory
   * that grows with the number of tool calls, plus Node's
   * MaxListenersExceededWarning masking real leaks.
   */
  cleanup?: () => void
  /** The original input the SDK passed to canUseTool — used to echo back questions on resolve. */
  input: Record<string, unknown>
  requestKind: 'question' | 'permission'
}

class ClaudeInputStream implements AsyncIterable<SDKUserMessage> {
  private readonly messages: Array<{ message: SDKUserMessage; forced: boolean }>
  private waiting?: () => void
  private closed = false
  private queuedForcedMessages = 0
  private readonly unansweredMessages = new Set<string>()
  private readonly initialUuid: string
  private initialYielded = false
  private acceptInitial!: () => void
  private rejectInitial!: (error: Error) => void
  readonly initialPromptAccepted = new Promise<void>((resolve, reject) => {
    this.acceptInitial = resolve
    this.rejectInitial = reject
  })

  constructor(initialPrompt: string) {
    const initial = this.toUserMessage(initialPrompt)
    this.initialUuid = initial.uuid!
    this.messages = [{ message: initial, forced: false }]
    void this.initialPromptAccepted.catch(() => {})
  }

  send(text: string): string {
    if (this.closed) throw new Error('Claude input stream is closed')
    if (this.queuedForcedMessages >= MAX_PENDING_USER_MESSAGES) {
      throw new Error(`Claude input queue is full (max ${MAX_PENDING_USER_MESSAGES} messages)`)
    }
    const message = this.toUserMessage(text)
    this.messages.push({ message, forced: true })
    this.queuedForcedMessages++
    const wake = this.waiting
    this.waiting = undefined
    wake?.()
    return message.uuid!
  }

  close(): void {
    this.rejectInitial(new Error('Claude ended before confirming consumption of the initial prompt'))
    this.closed = true
    const wake = this.waiting
    this.waiting = undefined
    wake?.()
  }

  isAwaitingResult(uuid: string): boolean {
    return this.unansweredMessages.has(uuid) || this.messages.some(({ message }) => message.uuid === uuid)
  }

  hasUnansweredInput(): boolean {
    return this.queuedForcedMessages > 0 || this.unansweredMessages.size > 0
  }

  /** Only provider-correlated foreground frames acknowledge this new prompt, never init/history/children. */
  acknowledgeInitialInput(message: SDKMessage): void {
    if (!this.initialYielded || ('parent_tool_use_id' in message && message.parent_tool_use_id != null)) return
    if (!['assistant', 'stream_event', 'result', 'user'].includes(message.type)) return
    const frame = message as { type: string; uuid?: string; user_message_uuid?: string; user_message_uuids?: string[] }
    const ids = [...(frame.user_message_uuids ?? []), ...(frame.user_message_uuid ? [frame.user_message_uuid] : [])]
    if (frame.type === 'user' && frame.uuid) ids.push(frame.uuid)
    if (ids.includes(this.initialUuid)) this.acceptInitial()
  }

  acknowledgeResult(result: { user_message_uuid?: string; user_message_uuids?: string[] }): void {
    // One Claude turn can consume several queued prompts. A result counts
    // turns, not messages: only retire the sends explicitly covered by it.
    const ids = [...(result.user_message_uuids ?? []), ...(result.user_message_uuid ? [result.user_message_uuid] : [])]
    if (result.user_message_uuids !== undefined || result.user_message_uuid !== undefined) {
      for (const id of ids) this.unansweredMessages.delete(id)
    } else {
      // A legacy result can acknowledge an already delivered input, never a
      // future one (e.g. an interrupted turn's result on resume).
      const oldest = this.unansweredMessages.values().next().value
      if (oldest) this.unansweredMessages.delete(oldest)
    }
    const wake = this.waiting
    this.waiting = undefined
    wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void, undefined> {
    while (!this.closed || this.messages.length > 0) {
      // The SDK echoes at most 64 consumed UUIDs per result. Backpressure
      // prevents losing correlation without guessing which inputs were read.
      if (!this.closed && this.unansweredMessages.size >= 64) {
        await new Promise<void>((resolve) => {
          this.waiting = resolve
        })
        continue
      }
      const next = this.messages.shift()
      if (next) {
        if (next.forced) this.queuedForcedMessages--
        this.unansweredMessages.add(next.message.uuid!)
        if (next.message.uuid === this.initialUuid) this.initialYielded = true
        yield next.message
        continue
      }
      await new Promise<void>((resolve) => {
        this.waiting = resolve
      })
    }
  }

  private toUserMessage(text: string): SDKUserMessage {
    return { type: 'user', uuid: randomUUID(), message: { role: 'user', content: text }, parent_tool_use_id: null }
  }
}

/** Generation can be active without any user-visible mapped event. */
function hasStreamingContent(msg: SDKMessage): boolean {
  if (msg.type !== 'stream_event' || msg.event.type !== 'content_block_delta') return false
  const delta = msg.event.delta
  switch (delta.type) {
    case 'text_delta':
      return delta.text.length > 0
    case 'thinking_delta':
      return delta.thinking.length > 0
    case 'input_json_delta':
      return delta.partial_json.length > 0
    case 'signature_delta':
      return delta.signature.length > 0
    default:
      return false
  }
}

export function createClaudeCodeEngine(): AgentEngine {
  return {
    id: 'claude-code',
    displayName: 'Claude Code',
    capabilities: CLAUDE_CODE_CAPABILITIES,
    async start(options: StartOptions, onEvent): Promise<EngineProcess> {
      if (options.compactOnly && !options.resumeFromEngineSessionId)
        throw new Error('Compaction requires a native session to resume')
      const abortController = new AbortController()
      const mapperState = createMapperState()
      // Active sub-agents keyed by their canonical id (SDK task id when known,
      // else the tool call id), which is also the id passed to `q.stopTask`.
      // One task can surface under both ids (relaunch, kill/restart), so
      // running and terminal events must resolve to the same entry.
      const activeSubagentTaskIds = new Set<string>()
      // tool call id -> SDK task id, learned from events carrying both.
      const subagentTaskIdByToolCallId = new Map<string, string>()
      // Ambient tasks (SDK `ambient`, e.g. Monitor watchers) are not activity:
      // they never enter `activeSubagentTaskIds`, so they never block
      // turn:completed, keep the input open or arm the stall watchdog. They are
      // tracked apart only so a user interrupt still stops them.
      const ambientSubagentTaskIds = new Set<string>()
      // Canonical ids whose last lifecycle event was terminal: a late
      // `progress` for them is ignored, only a `started` relaunch revives them.
      const terminalSubagentTaskIds = new Set<string>()
      const trackSubagentProgress = (ev: Extract<AgentEvent, { kind: 'subagent:progress' }>): void => {
        if (ev.taskId) {
          subagentTaskIdByToolCallId.set(ev.toolCallId, ev.taskId)
          // Merge an entry first tracked under its tool call id alone.
          if (ev.toolCallId !== ev.taskId) {
            activeSubagentTaskIds.delete(ev.toolCallId)
            ambientSubagentTaskIds.delete(ev.toolCallId)
            if (terminalSubagentTaskIds.delete(ev.toolCallId)) terminalSubagentTaskIds.add(ev.taskId)
          }
        }
        const taskId = ev.taskId ?? subagentTaskIdByToolCallId.get(ev.toolCallId)
        const key = taskId ?? ev.toolCallId
        if (ev.status !== 'running') {
          activeSubagentTaskIds.delete(key)
          ambientSubagentTaskIds.delete(key)
          terminalSubagentTaskIds.add(key)
          return
        }
        if (ev.phase === 'progress' && terminalSubagentTaskIds.has(key)) return
        terminalSubagentTaskIds.delete(key)
        if (ev.ambient) {
          activeSubagentTaskIds.delete(key)
          ambientSubagentTaskIds.add(key)
        } else {
          ambientSubagentTaskIds.delete(key)
          activeSubagentTaskIds.add(key)
        }
      }
      // Foreground tool calls currently awaiting their tool_result. Cleared on
      // every `result` message: a turn cannot end with a tool still in flight.
      const pendingToolCallIds = new Set<string>()

      // Pending canUseTool callbacks, keyed by SDK ctx.toolUseID.
      const pendingResolvers = new Map<string, PendingResolver>()

      let mcpQuestionPending = false
      const waitingForUser = () => mcpQuestionPending || pendingResolvers.size > 0

      let isInteractive = options.agentPermissionMode === 'interactive'
      let exitedPlan = false
      const promptCapabilities = getKoboPromptCapabilities(
        options.mcpServers?.find((server) => server.name === 'kobo-tasks')?.env,
      )

      const canUseTool: CanUseTool = (toolName, input, ctx) => {
        const toolCallId =
          typeof ctx.toolUseID === 'string' && ctx.toolUseID.length > 0 ? ctx.toolUseID : `tu_${nanoid()}`

        // Progress reports modify operational metadata only, with a dedicated launch capability.
        if (
          toolName.startsWith('mcp__kobo-tasks__') &&
          isProgressBarTool(toolName.slice('mcp__kobo-tasks__'.length)) &&
          options.mcpServers?.some((server) => server.name === 'kobo-tasks' && server.env.KOBO_PROGRESS_SESSION_TOKEN)
        )
          return Promise.resolve<PermissionResult>({ behavior: 'allow', updatedInput: input })

        // Automatic-return reviews and handoff reports must also refuse
        // questions, so they finish without waiting on user input. Only their
        // managed report capabilities and progress metadata are exceptions.
        if (options.readOnly) {
          // This capability-scoped report changes orchestration metadata only.
          // The backend validates its token and current reviewer session again.
          if (
            (toolName === 'mcp__kobo-tasks__submit_session_handoff' && promptCapabilities.handoff) ||
            (toolName === 'mcp__kobo-tasks__submit_final_review' &&
              options.mcpServers?.some(
                (server) =>
                  server.name === 'kobo-tasks' &&
                  server.env.KOBO_FINAL_REVIEW_TOKEN &&
                  server.env.KOBO_FINAL_REVIEW_SESSION_ID,
              ))
          )
            return Promise.resolve<PermissionResult>({ behavior: 'allow', updatedInput: input })
          return Promise.resolve<PermissionResult>({
            behavior: 'deny',
            message:
              'This is a read-only review/report session: do not modify anything or ask the user. Put the finding in your final report instead.',
            interrupt: false,
          })
        }

        // Notes, pins and scratchpad files are left for an absent user: an approval would block the agent.
        // A share link gives access to others, so an Interactive user still approves it.
        if (
          toolName.startsWith('mcp__kobo-tasks__') &&
          isUserContentTool(toolName.slice('mcp__kobo-tasks__'.length)) &&
          toolName !== 'mcp__kobo-tasks__create_share_link'
        )
          return Promise.resolve<PermissionResult>({ behavior: 'allow', updatedInput: input })

        if (toolName === 'ExitPlanMode') {
          if (!ctx.signal.aborted && options.onExitPlanMode?.()) {
            isInteractive = true
            exitedPlan = true
            return Promise.resolve<PermissionResult>({
              behavior: 'allow',
              updatedInput: input,
              updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }],
            })
          }
          return Promise.resolve<PermissionResult>({
            behavior: 'deny',
            message:
              'Remain in Plan mode. Automatic exit is disabled or unavailable. The user can enable automatic Plan exit in Kōbō Settings → Agents, or explicitly select permissions in Kōbō and start a new launch before implementation.',
            interrupt: false,
          })
        }

        // Non-interactive modes: the SDK has already applied its permissionMode
        // rules before reaching us, so allow through unchanged. AskUserQuestion
        // is the exception — it always defers to the user.
        if (toolName !== 'AskUserQuestion' && !isInteractive) {
          return Promise.resolve<PermissionResult>({ behavior: 'allow', updatedInput: input })
        }
        if (
          toolName !== 'AskUserQuestion' &&
          isWorkspacePermissionAllowed(options.workspaceId, { engine: 'claude-code', toolName, payload: input })
        ) {
          return Promise.resolve<PermissionResult>({ behavior: 'allow', updatedInput: input })
        }

        const requestKind: 'question' | 'permission' = toolName === 'AskUserQuestion' ? 'question' : 'permission'

        return new Promise<PermissionResult>((resolve, reject) => {
          const resolver: PendingResolver = { resolve, input, requestKind }
          pendingResolvers.set(toolCallId, resolver)
          // A user decision is intentional inactivity — suspend the deadline
          // rather than cancel it, so it resumes the moment the card is answered.
          turnLiveness.pause()
          clearSubagentStallWatchdog()

          const onAbort = (): void => {
            if (pendingResolvers.get(toolCallId) === resolver) {
              pendingResolvers.delete(toolCallId)
              reevaluateLivenessPause()
              if (settlementPending) armContinuationGrace(RESULT_CONTINUATION_GRACE_MS)
              const abortError = new Error('Pending user input aborted')
              abortError.name = 'AbortError'
              reject(abortError)
            }
          }
          if (ctx.signal.aborted) {
            onAbort()
            return
          }
          ctx.signal.addEventListener('abort', onAbort, { once: true })
          resolver.cleanup = () => ctx.signal.removeEventListener('abort', onAbort)

          onEvent({
            kind: 'session:user-input-requested',
            requestKind,
            toolCallId,
            toolName,
            payload: input,
          })
        })
      }

      // Both maxTokens and rawMaxTokens describe Claude Code's compaction
      // window. Existing tool hooks also report the model capacity mid-turn.
      const modelWindows = new Map<string, number>()
      const withModelWindow =
        (hook: HookCallback): HookCallback =>
        (input, toolId, context) => {
          const capacity = input.context_window?.context_window_size
          if (!input.agent_id && input.model && capacity) recordModelWindow(input.session_id, input.model, capacity)
          return hook(input, toolId, context)
        }

      // Re-inject the workspace's task/criteria reminder after a compaction.
      // The current Claude Code hook schema dropped PreCompact's
      // hookSpecificOutput, so the old `{ hookEventName: 'PreCompact', … }`
      // return is rejected at runtime with a ZodError. We use SessionStart
      // instead — it fires with `source: 'compact'` after compaction and does
      // support `additionalContext`. `buildCompactionSessionStartOutput` gates
      // on the compact source so normal startup/resume/clear inject nothing.
      const hooks: Options['hooks'] = {
        ...(options.mcpServers?.some((server) => server.name === 'kobo-tasks' && server.env.KOBO_PROGRESS_SESSION_TOKEN)
          ? {
              PostToolUse: [{ hooks: [withModelWindow(createProgressReportingHook())] }],
              SubagentStart: [
                {
                  hooks: [
                    async () => ({
                      hookSpecificOutput: {
                        hookEventName: 'SubagentStart' as const,
                        additionalContext: PROGRESS_BAR_PROMPT,
                      },
                    }),
                  ],
                },
              ],
            }
          : {}),
        SessionStart: [
          {
            hooks: [
              async (input) => {
                const source = (input as { source?: string }).source ?? ''
                return buildCompactionSessionStartOutput(options.workspaceId, source)
              },
            ],
          },
        ],
        // Only offer durable follow-up advice when this launch can schedule it.
        Stop: [
          {
            hooks: [
              withModelWindow(async (input) =>
                buildStopHookOutput(options.workspaceId, input as Parameters<typeof buildStopHookOutput>[1], {
                  canScheduleWakeup:
                    !options.readOnly &&
                    (exitedPlan || options.agentPermissionMode !== 'plan') &&
                    !promptCapabilities.handoff &&
                    !promptCapabilities.finalReview,
                  autoLoop: options.autoLoop,
                }),
              ),
            ],
          },
        ],
      }

      const {
        options: sdkOptions,
        effectivePrompt,
        koboInstructions,
      } = buildClaudeOptions({
        prompt: options.prompt,
        model: options.model,
        effort: options.effort,
        agentPermissionMode: options.agentPermissionMode ?? 'bypass',
        readOnly: options.readOnly,
        autoLoop: options.autoLoop,
        autoCompactWindow: options.autoCompactWindow,
        resumeFromEngineSessionId: options.resumeFromEngineSessionId,
        workingDir: options.workingDir,
        mcpServers: toMcpServersMap(options.mcpServers),
        hooks: options.compactOnly ? { SessionStart: hooks.SessionStart } : hooks,
        canUseTool,
        stderr: (data: string) => {
          // QUOTA_PATTERN covers the canonical surfaces (rate_limit,
          // out of extra usage, usage limit, quota exceeded). The 429+rate
          // combo is a CLI-only HTTP-level surface that the SDK never emits
          // structurally, so it stays as a separate guard alongside.
          const lower = data.toLowerCase()
          const isQuota = QUOTA_PATTERN.test(data) || (lower.includes('429') && lower.includes('rate'))
          if (isQuota) {
            // Share `mapperState.quotaErrorEmitted` with the SDK iterator so
            // a single run that surfaces quota via BOTH stderr AND a
            // structured SDK signal (assistant.error / rate_limit_event)
            // does not double-fire `handleQuota` (which would double the
            // retryCount and overwrite the persisted backoff row).
            // `safeEmit` is declared below, before the SDK can report stderr.
            tryEmitQuota(mapperState, (ev) => safeEmit(ev), data)
          } else if (lower.includes('no conversation found with session id')) {
            safeEmit({ kind: 'error', category: 'resume_failed', message: data })
          } else if (data.trim().length > 0) {
            console.warn(`[claude-engine stderr] ${data}`)
          }
        },
        env: options.env,
      })
      try {
        options.onPromptPrepared?.(koboInstructions)
      } catch {
        console.warn('[claude-engine] Could not persist prepared launch instructions')
      }
      sdkOptions.abortController = abortController
      // SDK cleanup has its own bounded wait. Iterator completion alone does
      // not prove that its runtime exited: retain writer ownership until both.
      let runtimeRunning = false
      let runtimeClosed: Promise<void> = Promise.resolve()
      sdkOptions.spawnClaudeCodeProcess = ({ command, args, cwd, env, signal }) => {
        const child = observeNativeSpawn(
          () => spawn(command, args, { cwd, env, signal, windowsHide: true, stdio: 'pipe' }),
          options.onNativeSpawn,
        )
        runtimeRunning = true
        runtimeClosed = new Promise<void>((resolve) => {
          const exited = () => {
            runtimeRunning = false
            resolve()
          }
          child.once('exit', exited)
          child.once('error', () => {
            // A failed spawn has no process; an abort/kill error does not
            // establish that an already spawned runtime has actually exited.
            if (child.pid === undefined) exited()
          })
        })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (data: string) => sdkOptions.stderr?.(data))
        child.stderr.on('error', () => {})
        return child
      }

      // Override the SDK's libc-blind binary resolution on Linux glibc — see
      // resolve-binary.ts for the full rationale. No-op on macOS/Windows/musl.
      const explicitBinary = resolveClaudeBinaryPath()
      if (explicitBinary) sdkOptions.pathToClaudeCodeExecutable = explicitBinary

      const inputStream = new ClaudeInputStream(options.compactOnly ? '/compact' : effectivePrompt)
      const q = query({ prompt: inputStream, options: sdkOptions })
      let queryCloseRequested = false
      const terminateQuery = (): void => {
        if (queryCloseRequested) return
        queryCloseRequested = true
        inputStream.close()
        abortController.abort()
        turnLiveness.stop()
        clearContinuationGrace()
        clearResultDrainWatchdog()
        clearSubagentStallWatchdog()
        clearCompactionStallTimer()
        // Abort alone can leave the SDK iterator parked. close() explicitly
        // tears down its transport/process. Ownership still waits for closed.
        try {
          q.close?.()
        } catch (error) {
          console.warn('[claude-engine] SDK transport close failed:', error)
        }
      }
      // Best-effort SDK stop of one background task; failures are ignored.
      const requestStopTask = (taskId: string): void => {
        try {
          void q.stopTask(taskId).catch(() => {
            /* best-effort */
          })
        } catch {
          /* best-effort */
        }
      }

      let resolveReady!: () => void
      let rejectReady!: (error: Error) => void
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve
        rejectReady = reject
      })
      // Legacy callers do not await readiness; still observe an early rejection.
      void ready.catch(() => {})
      let discoveredSessionId: string | undefined

      // A throwing onEvent handler (e.g. DB query against a closed connection
      // during async test teardown) must not escape as an unhandled rejection.
      const emitDirect = (ev: AgentEvent): void => {
        try {
          if (ev.kind === 'session:started') resolveReady()
          if (ev.kind === 'error') rejectReady(new Error(ev.message))
          if (ev.kind === 'session:ended')
            rejectReady(new Error('Claude ended before confirming session initialization'))
          onEvent(ev)
        } catch (err) {
          console.error('[claude-engine] onEvent handler threw:', err)
        }
      }
      const streamingBatcher = createStreamingBatcher(emitDirect)
      const safeEmit = (ev: AgentEvent): void => streamingBatcher.push(ev)

      let iteratorRunning = false
      let userInterrupted = false
      // Normal post-result disposal is distinct from a watchdog/user abort.
      // The SDK can wait for an `idle` state even after stdin's iterable ends.
      let settledCloseRequested = false
      let completedResponses = 0
      let waitingForBackground = false
      let turnCompletedEmittedForResponse = 0

      // `result` is the Claude Agent SDK's per-turn completion signal. Keep
      // it distinct from iterator completion: the SDK may still drain
      // informational events afterwards, while Kōbō must retain the session
      // for orchestration and auto-loop until `session:ended`.
      const emitTurnCompletedIfSettled = (): void => {
        if (
          completedResponses === 0 ||
          completedResponses === turnCompletedEmittedForResponse ||
          activeSubagentTaskIds.size > 0 ||
          waitingForUser() ||
          isCompacting ||
          pendingToolCallIds.size > 0 ||
          inputStream.hasUnansweredInput()
        ) {
          return
        }
        turnCompletedEmittedForResponse = completedResponses
        safeEmit({ kind: 'turn:completed' })
      }

      // Guard so the post-result drain watchdog and the natural loop exit (or
      // catch block) never both emit `session:ended` for the same run.
      let sessionEndedEmitted = false
      let manualCompact: { uuid: string; confirmed: boolean; resolve(): void; reject(error: Error): void } | undefined
      let isCompacting = false
      let settlementPending = false
      let readingContext = false
      let contextChanged = false
      let lastContext: Extract<AgentEvent, { kind: 'session:context-usage' }> | undefined
      function recordModelWindow(sessionId: string, model: string, capacity: number): void {
        if (sessionId && discoveredSessionId && sessionId !== discoveredSessionId) return
        if (!Number.isSafeInteger(capacity) || capacity <= 0 || modelWindows.get(model) === capacity) return
        modelWindows.set(model, capacity)
        // A compact-only command can finish before another context read is possible.
        if (lastContext?.model === model && !sessionEndedEmitted && !queryCloseRequested)
          safeEmit({ ...lastContext, modelContextWindow: capacity })
      }
      async function refreshContext(): Promise<void> {
        if (!q.getContextUsage) return
        contextChanged = true
        if (readingContext) return
        readingContext = true
        try {
          while (contextChanged && !sessionEndedEmitted && !queryCloseRequested) {
            contextChanged = false
            try {
              const summary = await q.getContextUsage({ detail: 'summary' })
              const event = contextUsageEvent(summary.totalTokens, summary.maxTokens)
              // A newer response or compaction took place while the SDK was answering.
              if (!event || contextChanged || sessionEndedEmitted || queryCloseRequested) continue
              if (typeof summary.model === 'string' && summary.model) {
                event.model = summary.model
                event.engineSessionId = discoveredSessionId
                const capacity = modelWindows.get(summary.model)
                if (capacity) event.modelContextWindow = capacity
              }
              lastContext = event
              safeEmit(event)
            } catch {
              // Telemetry can be unavailable while the CLI is starting or closing.
            }
          }
        } finally {
          readingContext = false
        }
      }

      const emitSessionEnded = (
        reason: 'completed' | 'error' | 'killed' | 'watchdog',
        exitCode: number | null,
      ): void => {
        if (sessionEndedEmitted) return
        sessionEndedEmitted = true
        safeEmit({ kind: 'session:ended', reason, exitCode })
      }

      // Post-result drain watchdog. The SDK emits a terminal `result` message
      // when the turn completes; the generator should then reach `done`
      // near-instantly. If it stays parked (a hung subagent task or stuck
      // teardown), the `for await` below would wait forever — `session:ended`
      // would never fire, freezing the orchestrator and the auto-loop. Once a
      // `result` is observed with no background subagent still running, we arm
      // a timer that force-emits `session:ended` with the result's own outcome,
      // then aborts the generator best-effort. A result emitted while a
      // background subagent is active is not terminal: the SDK can still emit
      // its task notification and an automatic continuation turn.
      let resultDrainTimer: ReturnType<typeof setTimeout> | undefined
      // D2 — one shared liveness module for both engines. Armed before the
      // first SDK message, re-armed on meaningful progress, suspended while a human
      // decision or a background subagent is outstanding, stopped in `finally`.
      const turnLiveness = createTurnLiveness({
        enabled: options.watchdogEnabled === true,
        timeoutMs: CLAUDE_STREAM_IDLE_TIMEOUT_MS,
        onTimeout() {
          // The armed deadline tracks whether a foreground tool call is in
          // flight (see `turnLiveness.setTimeoutMs` below) — log the duration
          // that actually elapsed, not always the shorter baseline, so the
          // watchdog's own diagnostic message stays trustworthy.
          const timeoutMs = pendingToolCallIds.size > 0 ? CLAUDE_TOOL_IDLE_TIMEOUT_MS : CLAUDE_STREAM_IDLE_TIMEOUT_MS
          console.warn(`[claude-engine] SDK stream reported no activity for ${timeoutMs}ms — forcing session:ended`)
          if (userInterrupted) emitSessionEnded('killed', null)
          else if (mapperState.sawErrorResult) emitSessionEnded('error', null)
          else {
            safeEmit({
              kind: 'error',
              category: 'other',
              message:
                'Session force-ended by the liveness watchdog: no SDK activity within the deadline. If the agent was legitimately busy, this is a bug worth reporting.',
              code: 'stream_idle_timeout',
            })
            emitSessionEnded('watchdog', null)
          }
          terminateQuery()
        },
      })
      // The single source of truth for "should the idle deadline be paused
      // right now" — a background subagent, a pending permission/question
      // card, or an in-progress compaction can each legitimately keep the
      // stream quiet for minutes; their own dedicated watchdogs own those
      // windows. Every call site that changes one of these three conditions
      // must re-evaluate through this helper, not duplicate the check.
      const reevaluateLivenessPause = (): void => {
        if (waitingForUser() || activeSubagentTaskIds.size === 0) clearSubagentStallWatchdog()
        else if (!subagentStallTimer) armSubagentStallWatchdog()
        if (activeSubagentTaskIds.size > 0 || waitingForUser() || isCompacting) turnLiveness.pause()
        else turnLiveness.resume()
      }
      // Backstop for a compaction that never reports completion (stuck
      // `session:compacting` with `active: true` forever): `isCompacting`
      // pauses `turnLiveness` indefinitely, and a wedged-but-alive generator
      // never trips `isAlive()`'s own sweep either. End it at the absolute
      // ceiling instead of adding another tool-aware idle window afterward.
      let compactionStallTimer: ReturnType<typeof setTimeout> | undefined
      const clearCompactionStallTimer = (): void => {
        if (!compactionStallTimer) return
        clearTimeout(compactionStallTimer)
        compactionStallTimer = undefined
      }
      const armCompactionStallTimer = (): void => {
        if (!options.watchdogEnabled || compactionStallTimer) return
        compactionStallTimer = setTimeout(() => {
          compactionStallTimer = undefined
          if (!isCompacting) return
          console.warn(
            `[claude-engine] Compaction still reported active ${COMPACTION_STALL_TIMEOUT_MS}ms after it started — closing the session.`,
          )
          isCompacting = false
          safeEmit({ kind: 'session:compacting', active: false })
          safeEmit({
            kind: 'error',
            category: 'other',
            code: 'compaction_stall_timeout',
            message: 'Session force-ended: context compaction stopped reporting completion (watchdog).',
          })
          emitSessionEnded('watchdog', null)
          terminateQuery()
        }, COMPACTION_STALL_TIMEOUT_MS)
        compactionStallTimer.unref?.()
      }
      const armResultDrainWatchdog = (): void => {
        if (!options.watchdogEnabled || resultDrainTimer) return
        resultDrainTimer = setTimeout(() => {
          console.warn(
            `[claude-engine] SDK generator still open ${RESULT_DRAIN_TIMEOUT_MS}ms after 'result' — forcing session:ended`,
          )
          if (userInterrupted) emitSessionEnded('killed', null)
          else if (mapperState.sawErrorResult) emitSessionEnded('error', null)
          else {
            safeEmit({
              kind: 'error',
              category: 'other',
              message: 'Session force-ended: the SDK generator stayed open after its final result (drain watchdog).',
              code: 'result_drain_timeout',
            })
            emitSessionEnded('watchdog', null)
          }
          terminateQuery()
        }, RESULT_DRAIN_TIMEOUT_MS)
        resultDrainTimer.unref?.()
      }
      const clearResultDrainWatchdog = (): void => {
        if (!resultDrainTimer) return
        clearTimeout(resultDrainTimer)
        resultDrainTimer = undefined
      }

      // Drain for a stream that may still continue: after a result, or after
      // the last background subagent completed. Any new init or parent
      // message cancels it, and that continuation's own `result` re-arms it.
      let continuationGraceTimer: ReturnType<typeof setTimeout> | undefined
      const clearContinuationGrace = (): void => {
        if (!continuationGraceTimer) return
        clearTimeout(continuationGraceTimer)
        continuationGraceTimer = undefined
      }
      const armContinuationGrace = (delayMs: number): void => {
        clearContinuationGrace()
        continuationGraceTimer = setTimeout(() => {
          continuationGraceTimer = undefined
          if (
            completedResponses === 0 ||
            !settlementPending ||
            activeSubagentTaskIds.size > 0 ||
            waitingForUser() ||
            pendingToolCallIds.size > 0 ||
            isCompacting ||
            inputStream.hasUnansweredInput()
          )
            return
          // Settled only now: a result the CLI follows up on (e.g. a resumed
          // turn's empty result) must not hide the busy banner meanwhile.
          emitTurnCompletedIfSettled()
          inputStream.close()
          armResultDrainWatchdog()
          // Closing the input iterable alone leaves the SDK in waitForRunEnd
          // when its last session state is still running. Dispose explicitly,
          // but let the iterator confirm actual closure before session:ended.
          // The drain watchdog now guards a FAILED close, not normal cleanup.
          if (!settledCloseRequested && typeof q.close === 'function') {
            settledCloseRequested = true
            try {
              q.close()
            } catch (error) {
              settledCloseRequested = false
              console.warn('[claude-engine] Post-result SDK close failed:', error)
            }
          }
        }, delayMs)
        continuationGraceTimer.unref?.()
      }

      // Safety net for the "waiting on a background subagent" branch below:
      // if `activeSubagentToolCallIds` never empties (a missed/unrecognised
      // terminal notification), the workspace would otherwise stay `executing`
      // forever. Force the drain through once this fires.
      let subagentStallTimer: ReturnType<typeof setTimeout> | undefined
      const clearSubagentStallWatchdog = (): void => {
        if (!subagentStallTimer) return
        clearTimeout(subagentStallTimer)
        subagentStallTimer = undefined
      }
      // Runs from the first task_started, including before the first result.
      // Human waits suspend it independently; genuine activity restarts it.
      const armSubagentStallWatchdog = (): void => {
        clearSubagentStallWatchdog()
        if (!options.watchdogEnabled) return
        if (waitingForUser() || activeSubagentTaskIds.size === 0) return
        const hasAgent = [...activeSubagentTaskIds].some((id) =>
          isSubagentTask({ taskType: mapperState.taskTypes.get(id) }),
        )
        // Shell/workflow/MCP jobs do not emit agent progress during a long
        // command. Give them the same silence allowance as foreground tools.
        const timeoutMs = hasAgent ? SUBAGENT_STALL_TIMEOUT_MS : CLAUDE_TOOL_IDLE_TIMEOUT_MS
        subagentStallTimer = setTimeout(() => {
          subagentStallTimer = undefined
          if (waitingForUser() || activeSubagentTaskIds.size === 0) return
          console.warn(`[claude-engine] No background activity for ${timeoutMs}ms — forcing session:ended`)
          safeEmit({
            kind: 'error',
            category: 'other',
            message: hasAgent
              ? 'Session force-ended: background subagents stopped reporting activity (watchdog).'
              : 'Session force-ended: background tools stopped reporting activity (watchdog).',
            code: hasAgent ? 'subagent_stall_timeout' : 'background_task_stall_timeout',
          })
          emitSessionEnded('watchdog', null)
          terminateQuery()
        }, timeoutMs)
        subagentStallTimer.unref?.()
      }

      const iteratorPromise = (async () => {
        iteratorRunning = true
        turnLiveness.start()
        try {
          for await (const msg of q as AsyncIterable<SDKMessage>) {
            inputStream.acknowledgeInitialInput(msg)
            const events = mapSdkMessage(msg, mapperState)
            const isForeground = !('parent_tool_use_id' in msg && msg.parent_tool_use_id != null)
            if (isForeground && msg.type === 'result') {
              for (const [model, usage] of Object.entries(msg.modelUsage ?? {})) {
                if (usage?.contextWindow) recordModelWindow(msg.session_id, model, usage.contextWindow)
              }
            }
            const streamingContent = hasStreamingContent(msg)
            const foregroundProgress =
              isForeground &&
              (streamingContent ||
                events.some(
                  (ev) =>
                    ev.kind === 'message:text' ||
                    ev.kind === 'message:thinking' ||
                    ev.kind === 'tool:call' ||
                    ev.kind === 'tool:result',
                ))
            // A parent continuation owns the foreground again. Background
            // progress notifications alone do not end the between-turn wait.
            if (foregroundProgress) {
              waitingForBackground = false
              settlementPending = false
              clearContinuationGrace()
              clearResultDrainWatchdog()
            } else if (msg.type === 'system' && (msg as { subtype?: string }).subtype === 'init') {
              // A new run starts on this stream (e.g. after a resumed turn's empty result).
              clearContinuationGrace()
              settlementPending = false
              clearResultDrainWatchdog()
            }
            for (const ev of events) {
              if (ev.kind === 'subagent:progress') trackSubagentProgress(ev)
            }
            if (
              activeSubagentTaskIds.size > 0 &&
              (events.some(
                (ev) =>
                  // An ambient watcher's progress is not proof that a real
                  // sub-agent advanced: it must not reset the stall bound.
                  (ev.kind === 'subagent:progress' && !ev.ambient) ||
                  ev.kind === 'message:text' ||
                  ev.kind === 'message:thinking' ||
                  ev.kind === 'tool:call' ||
                  ev.kind === 'tool:result',
              ) ||
                ('parent_tool_use_id' in msg && msg.parent_tool_use_id != null))
            )
              armSubagentStallWatchdog()
            for (const ev of events) {
              if (ev.kind === 'session:compacting') {
                const wasCompacting = isCompacting
                isCompacting = ev.active
                if (ev.active) {
                  clearContinuationGrace()
                  clearResultDrainWatchdog()
                  armCompactionStallTimer()
                } else {
                  clearCompactionStallTimer()
                  if (wasCompacting && settlementPending) armContinuationGrace(RESULT_CONTINUATION_GRACE_MS)
                }
              }
              // Older SDKs can emit only compact_boundary, without a trailing
              // status update. This boundary marks compaction as complete.
              else if (ev.kind === 'session:compacted') {
                if (manualCompact && isForeground) manualCompact.confirmed = true
                isCompacting = false
                clearCompactionStallTimer()
                if (settlementPending) armContinuationGrace(RESULT_CONTINUATION_GRACE_MS)
              }
            }
            // Actual foreground output proves work resumed even if the SDK
            // omitted its trailing status/compact_boundary message. Tool results
            // and background progress can drain during compaction, so exclude them.
            if (
              isCompacting &&
              !('parent_tool_use_id' in msg && msg.parent_tool_use_id != null) &&
              events.some(
                (ev) => ev.kind === 'message:text' || ev.kind === 'message:thinking' || ev.kind === 'tool:call',
              )
            ) {
              isCompacting = false
              clearCompactionStallTimer()
              safeEmit({ kind: 'session:compacting', active: false })
            }
            for (const ev of events) {
              if (isForeground && ev.kind === 'tool:call') pendingToolCallIds.add(ev.toolCallId)
              else if (isForeground && ev.kind === 'tool:result') pendingToolCallIds.delete(ev.toolCallId)
            }
            // After a settled result, the last background completion drains
            // the stream only if the parent does not continue (see
            // BACKGROUND_CONTINUATION_GRACE_MS): its continuation still needs
            // the input for permission requests.
            // `waitingForBackground` (set by a settled result) keeps this normal
            // completion path independent of the opt-in stall watchdog timer.
            if (
              (subagentStallTimer || waitingForBackground) &&
              activeSubagentTaskIds.size === 0 &&
              !inputStream.hasUnansweredInput()
            ) {
              waitingForBackground = false
              clearSubagentStallWatchdog()
              armContinuationGrace(BACKGROUND_CONTINUATION_GRACE_MS)
            }
            for (const ev of events) {
              if (ev.kind === 'session:started') {
                if (discoveredSessionId !== ev.engineSessionId) {
                  modelWindows.clear()
                  lastContext = undefined
                }
                discoveredSessionId = ev.engineSessionId
              }
              safeEmit(ev)
            }
            const compacted = events.some((ev) => ev.kind === 'session:compacted')
            if (options.compactOnly) {
              // Read the new occupancy before this one-command session closes.
              if (isForeground && compacted) await refreshContext()
            } else if (
              isForeground &&
              (compacted ||
                msg.type === 'assistant' ||
                msg.type === 'result' ||
                events.some((ev) => ev.kind === 'session:started' || (ev.kind === 'session:compacting' && !ev.active)))
            ) {
              void refreshContext()
            }
            // Transport metadata is not forward progress. In particular a
            // stream of trailing notifications must not defeat shutdown.
            if (
              foregroundProgress ||
              msg.type === 'result' ||
              events.some((ev) => ev.kind === 'subagent:progress' && !ev.ambient)
            )
              turnLiveness.activity()
            // A background subagent or a pending permission card can stay
            // legitimately quiet for minutes; their own dedicated watchdogs
            // own those windows, so suspend the turn deadline meanwhile.
            // A FOREGROUND tool call in flight keeps the deadline armed but
            // stretched to the tool-aware ceiling.
            turnLiveness.setTimeoutMs(
              pendingToolCallIds.size > 0 ? CLAUDE_TOOL_IDLE_TIMEOUT_MS : CLAUDE_STREAM_IDLE_TIMEOUT_MS,
            )
            reevaluateLivenessPause()
            if (msg.type === 'result') {
              waitingForBackground = false
              settlementPending = true
              clearContinuationGrace()
              pendingToolCallIds.clear()
              turnLiveness.setTimeoutMs(CLAUDE_STREAM_IDLE_TIMEOUT_MS)
              completedResponses++
              inputStream.acknowledgeResult(msg as { user_message_uuid?: string; user_message_uuids?: string[] })
              // Claude reports a refused /compact as a successful local command without a boundary.
              const tooShort =
                isForeground && msg.subtype === 'success' && msg.result === NOT_ENOUGH_MESSAGES_TO_COMPACT
              if (options.compactOnly && tooShort)
                safeEmit({ kind: 'error', category: 'other', message: NOT_ENOUGH_MESSAGES_TO_COMPACT })
              if (manualCompact && !inputStream.isAwaitingResult(manualCompact.uuid)) {
                if (manualCompact.confirmed) manualCompact.resolve()
                else if (tooShort) manualCompact.reject(new Error(NOT_ENOUGH_MESSAGES_TO_COMPACT))
                else manualCompact.reject(new Error('Claude did not confirm context compaction'))
                manualCompact = undefined
              }
              // A queued forced message starts the next response on this same SDK stream.
              if (!inputStream.hasUnansweredInput()) {
                if (activeSubagentTaskIds.size === 0) {
                  clearSubagentStallWatchdog()
                  armContinuationGrace(RESULT_CONTINUATION_GRACE_MS)
                } else {
                  waitingForBackground = true
                  armSubagentStallWatchdog()
                }
              }
            }
          }
          // If the SDK ended with a `result.subtype === 'error_*'`, the
          // event-mapper already surfaced an `error` event but the iterator
          // still terminated naturally. Reflect that in the session:ended
          // reason so the orchestrator transitions the workspace to `error`.
          // A user soft-interrupt also drains naturally (the SDK emits
          // `error_during_execution`, which the mapper suppresses) — report
          // it as `killed`, consistent with the catch-block abort path.
          const endReason = userInterrupted ? 'killed' : mapperState.sawErrorResult ? 'error' : 'completed'
          emitSessionEnded(endReason, endReason === 'completed' ? 0 : null)
        } catch (err) {
          // Treat any abort we triggered (stop() → abortController.abort()) as
          // a clean kill. The SDK sometimes throws a generic Error with message
          // "Claude Code process aborted by user" instead of a typed AbortError.
          const error = err as Error
          const isAbort =
            userInterrupted ||
            error.name === 'AbortError' ||
            abortController.signal.aborted ||
            /aborted by user|process aborted|abortError|ede_diagnostic/i.test(error.message ?? '')
          if (isAbort) {
            if (settledCloseRequested && !userInterrupted && !abortController.signal.aborted) {
              const reason = mapperState.sawErrorResult ? 'error' : 'completed'
              emitSessionEnded(reason, reason === 'completed' ? 0 : null)
            } else emitSessionEnded('killed', null)
          } else {
            safeEmit({
              kind: 'error',
              category: 'spawn_failed',
              message: error.message,
            })
            emitSessionEnded('error', null)
          }
        } finally {
          manualCompact?.reject(new Error('Claude ended before confirming context compaction'))
          streamingBatcher.close()
          // The post-result drain watchdog (if armed) is moot once the
          // iterator has exited — clear it so a healthy run never triggers a
          // stray abort after it already ended.
          clearResultDrainWatchdog()
          clearContinuationGrace()
          turnLiveness.stop()
          clearSubagentStallWatchdog()
          clearCompactionStallTimer()
          // Drain any callback still pending (SDK terminated while awaiting an
          // answer). canUseTool's abort path covers signalled stops; this
          // covers natural iterator completion.
          for (const resolver of pendingResolvers.values()) {
            try {
              resolver.cleanup?.()
              resolver.resolve({ behavior: 'deny', message: 'session ended', interrupt: false })
            } catch {
              // best-effort
            }
          }
          pendingResolvers.clear()
          iteratorRunning = false
          inputStream.close()
        }
      })()

      const engineProcess: EngineProcess = {
        ready,
        initialPromptAccepted: inputStream.initialPromptAccepted,
        closed: iteratorPromise.then(() => runtimeClosed),
        get pid() {
          return undefined
        },
        get engineSessionId() {
          return discoveredSessionId
        },
        isAlive(): boolean {
          return iteratorRunning || runtimeRunning
        },
        sendMessage(text: string) {
          if (!iteratorRunning || queryCloseRequested || settledCloseRequested || sessionEndedEmitted)
            throw new Error(`Claude ${AGENT_NO_LONGER_RUNNING_TEXT}`)
          inputStream.send(text)
          armSubagentStallWatchdog()
        },
        async compactContext() {
          if (!iteratorRunning || queryCloseRequested || settledCloseRequested || sessionEndedEmitted)
            throw new Error(`Claude ${AGENT_NO_LONGER_RUNNING_TEXT}`)
          if (manualCompact || isCompacting) throw new Error('Context compaction is already in progress')
          const uuid = inputStream.send('/compact')
          armSubagentStallWatchdog()
          await new Promise<void>((resolve, reject) => {
            manualCompact = { uuid, confirmed: false, resolve, reject }
          })
        },
        sendWakeupIfWaiting(text: string): boolean {
          if (
            !iteratorRunning ||
            abortController.signal.aborted ||
            mapperState.sawErrorResult ||
            !waitingForBackground ||
            activeSubagentTaskIds.size === 0 ||
            pendingToolCallIds.size > 0 ||
            waitingForUser() ||
            isCompacting ||
            inputStream.hasUnansweredInput()
          )
            return false
          inputStream.send(text)
          waitingForBackground = false
          // Sending a new turn restarts, but never removes, the stall bound.
          armSubagentStallWatchdog()
          return true
        },
        stopSubagents(ids?: string[]): number {
          const isRunning = (taskId: string): boolean =>
            (activeSubagentTaskIds.has(taskId) || ambientSubagentTaskIds.has(taskId)) &&
            isSubagentTask({ taskType: mapperState.taskTypes.get(taskId) })
          const targets = new Set<string>()
          if (ids === undefined) {
            for (const taskId of [...activeSubagentTaskIds, ...ambientSubagentTaskIds]) {
              if (isRunning(taskId)) targets.add(taskId)
            }
          } else {
            for (const id of ids) {
              // A card id is the SDK task id, or the tool call id when the
              // task id was not known yet: resolve both to the tracked entry.
              const taskId = isRunning(id) ? id : subagentTaskIdByToolCallId.get(id)
              if (taskId && isRunning(taskId)) targets.add(taskId)
            }
          }
          // The main turn keeps running: only the targeted tasks are stopped.
          // Their terminal notification clears the tracking as usual.
          for (const taskId of targets) requestStopTask(taskId)
          return targets.size
        },
        stopTask(taskId: string): Promise<void> {
          return q.stopTask(taskId)
        },
        interrupt() {
          userInterrupted = true
          // The SDK ends an interrupted run by emitting a `result` with
          // subtype `error_during_execution` through the normal iterator —
          // the mapper needs this flag to treat it as a clean stop.
          mapperState.userInterrupted = true
          // The soft interrupt below only ends the foreground turn — a
          // background subagent task keeps running unless told to stop via
          // its own API, which would otherwise leave the Stop button
          // appearing to do nothing for up to SUBAGENT_STALL_TIMEOUT_MS.
          for (const taskId of [...activeSubagentTaskIds, ...ambientSubagentTaskIds]) requestStopTask(taskId)
          const qq = q as unknown as { interrupt?: () => unknown }
          if (typeof qq.interrupt === 'function') {
            try {
              const r = qq.interrupt()
              if (r && typeof (r as Promise<unknown>).catch === 'function') {
                ;(r as Promise<unknown>).catch(() => {
                  /* ignore */
                })
              }
            } catch {
              abortController.abort()
            }
          } else {
            abortController.abort()
          }
        },
        async stop() {
          terminateQuery()
          try {
            await iteratorPromise
          } catch {
            // swallow — best effort
          }
        },
        setMcpQuestionPending(pending) {
          mcpQuestionPending = pending
          if (iteratorRunning && !abortController.signal.aborted) reevaluateLivenessPause()
        },
        hasPendingUserInput(toolCallId): boolean {
          return pendingResolvers.has(toolCallId)
        },
        resolvePendingUserInput(toolCallId, response): boolean {
          const resolver = pendingResolvers.get(toolCallId)
          if (!resolver) return false
          pendingResolvers.delete(toolCallId)
          resolver.cleanup?.()
          // Re-evaluate rather than unconditionally resuming: a sibling
          // request, a still-active subagent, or an in-progress compaction
          // may each still have their own legitimate reason to keep the
          // deadline paused.
          reevaluateLivenessPause()

          if (response.kind === 'question') {
            // Echo the original questions array + answers so the SDK
            // reconstructs the AskUserQuestion tool input.
            const original = resolver.input
            const questions = (original as { questions?: unknown }).questions
            resolver.resolve({
              behavior: 'allow',
              updatedInput: {
                ...(typeof questions !== 'undefined' ? { questions } : {}),
                answers: response.answers,
                ...(response.response !== undefined ? { response: response.response } : {}),
              },
            })
            return true
          }
          if (response.kind === 'question-cancel') {
            // Deny so the agent gets an error tool_result and can adapt.
            resolver.resolve({
              behavior: 'deny',
              message: response.reason ?? 'User cancelled the question',
              interrupt: false,
            })
            return true
          }
          if (response.kind === 'permission-allow') {
            resolver.resolve({ behavior: 'allow', updatedInput: resolver.input })
            return true
          }
          // permission-deny
          resolver.resolve({
            behavior: 'deny',
            message: response.reason ?? 'denied by user',
            interrupt: false,
          })
          return true
        },
      }
      return engineProcess
    },
  }
}
