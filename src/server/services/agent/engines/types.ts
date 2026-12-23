import type { KoboLaunchInstructions } from '../../../../shared/launch-instructions.js'
import type { QuestionSelections } from '../../../../shared/question-selections.js'
import type { SessionContextReading } from '../../../../shared/session-context-usage.js'
import type { WorkflowSnapshot } from '../../../../shared/workflow-runs.js'
import type { EffectiveSettings } from '../../settings-service.js'

// ── Engine contract ───────────────────────────────────────────────────────────

/**
 * Substring an engine's error message must contain once its session has
 * fully ended and it can no longer receive a message. The Claude engine
 * throws `Claude agent is no longer running`; the Codex engine's
 * post-session-end guard in `codex/engine.ts` reuses this same substring so a
 * single already-recognized `isAgentUnavailableError` pattern in the
 * orchestrator covers both engines, instead of growing that list with a
 * fourth, engine-specific string. Kept here — a module neither engine's
 * business logic depends on — purely to give the two call sites a shared
 * anchor; it is not itself part of the `AgentEngine` interface.
 */
export const AGENT_NO_LONGER_RUNNING_TEXT = 'agent is no longer running'

/**
 * Known engine identifiers. Expand this union when new engines are added.
 * The registry still accepts plain strings at its resolve boundary because DB
 * values are untyped — validation happens at workspace creation via
 * `listEngines()` (see `workspace-service.ts` / `mapWorkspace`).
 */
export type EngineId = 'claude-code' | 'codex' | 'mistral-vibe'

export interface AgentEngine {
  readonly id: EngineId
  readonly displayName: string
  readonly capabilities: EngineCapabilities
  start(options: StartOptions, onEvent: (ev: AgentEvent) => void): Promise<EngineProcess>
}

export type PendingUserInputResponse =
  | { kind: 'question'; answers: Record<string, string>; response?: string; selections?: QuestionSelections }
  | { kind: 'question-cancel'; reason?: string }
  | { kind: 'permission-allow' }
  | { kind: 'permission-deny'; reason?: string }

export class PendingUserInputValidationError extends Error {
  constructor() {
    super('Invalid response for pending user input')
    this.name = 'PendingUserInputValidationError'
  }
}

export interface EngineProcess {
  /** Resolves once the initial native conversation/turn is accepted; rejects on launch failure. */
  readonly ready?: Promise<void>
  /** Optional stronger receipt when initialization does not prove that the initial prompt was consumed. */
  readonly initialPromptAccepted?: Promise<void>
  readonly pid: number | undefined
  readonly engineSessionId: string | undefined
  /**
   * Resolves only once the runtime has actually closed. A watchdog may emit
   * session:ended before this; an unconfirmed shutdown leaves it pending.
   * Optional for legacy engines/test doubles; both built-in engines expose it.
   */
  readonly closed?: Promise<void>
  sendMessage(text: string): void | Promise<void>
  /** Compact the live native conversation if supported without interrupting its work. */
  compactContext?(): Promise<void>
  /** Atomically queue a wakeup only after a turn ended waiting on background work. */
  sendWakeupIfWaiting?(text: string): boolean
  interrupt(): void
  /**
   * Stop running sub-agents without interrupting the main turn. `ids` are
   * canonical sub-agent ids (task id or tool call id); without ids, every
   * tracked running sub-agent is stopped. Returns the number of sub-agents a
   * stop was requested for. Omitted by engines that cannot stop one sub-agent.
   */
  stopSubagents?(ids?: string[]): number
  /** Stop one SDK background task by task id (Claude workflow runs). */
  stopTask?(taskId: string): Promise<void>
  stop(): Promise<void>
  /** Non-consuming synchronous lookup in the same live map used by resolution. */
  hasPendingUserInput?(toolCallId: string): boolean
  /**
   * Resolve a pending `canUseTool` callback by `toolCallId`. Returns true if
   * a pending entry was found and resolved, false if no entry exists for the
   * given id (already resolved, never registered, or different session).
   * Invalid answers may throw without consuming the existing callback.
   */
  resolvePendingUserInput(toolCallId: string, response: PendingUserInputResponse): boolean
  /** Pause engine idle detection while a managed tool awaits the operator. */
  setMcpQuestionPending?(pending: boolean): void
  /**
   * Optional liveness probe used by the orchestrator watchdog. Engines that
   * don't expose a `pid` (e.g. SDK in-process engines) can implement this so
   * the watchdog has a signal beyond `isProcessAlive(pid)`. When omitted, the
   * watchdog falls back to the pid-based check.
   */
  isAlive?(): boolean
}

export interface StartOptions {
  onNativeSpawn?: (state: 'busy' | 'started') => void
  /** Global inactivity watchdog opt-in. Undefined/false leaves long silent work running. */
  watchdogEnabled?: boolean
  /** Claude Code only: context window, in tokens, at which it compacts. 0 or undefined keeps Claude's own. */
  autoCompactWindow?: number
  /** Authorizes a live Claude Plan exit and synchronizes backend capabilities. */
  onExitPlanMode?: () => boolean
  workspaceId: string
  workingDir: string
  prompt: string
  model?: string
  effort?: string
  /**
   * Unified SDK-aligned permission mode. Maps 1:1 to the SDK:
   *   - 'plan'        → SDK 'plan' (read-only).
   *   - 'bypass'      → SDK 'bypassPermissions' (+ allowDangerouslySkipPermissions).
   *   - 'strict'      → SDK 'acceptEdits' (auto-accept edits, allow-list rest).
   *   - 'interactive' → SDK 'default' + Kōbō PreToolUse defer hook.
   */
  agentPermissionMode?: 'plan' | 'bypass' | 'strict' | 'interactive'
  /**
   * Review session with an automatic return: never modify the worktree and
   * never wait on the user, so the session ends and hands its report back.
   */
  readOnly?: boolean
  /** Whether Kōbō already owns autonomous continuation for this launch. */
  autoLoop?: boolean
  /** Application-owned instructions prepared by the actual engine builder, before dispatch. */
  onPromptPrepared?: (instructions: KoboLaunchInstructions) => void
  resumeFromEngineSessionId?: string
  /** Run only native compaction on the existing conversation. Requires its resume id. */
  compactOnly?: boolean
  backendUrl: string
  koboHome: string
  settings: EffectiveSettings
  mcpServers?: McpServerSpec[]
  env?: NodeJS.ProcessEnv
}

export interface McpServerSpec {
  name: string
  command: string
  args: string[]
  env: Record<string, string>
}

export interface EngineCapabilities {
  models: Array<{ id: string; label: string }>
  effortLevels?: Array<{ id: string; label: string }>
  permissionModes: Array<'plan' | 'bypass' | 'strict' | 'interactive'>
  supportsResume: boolean
  supportsMcp: boolean
  supportsLiveSteering: boolean
  supportsReadOnly: boolean
  supportsSkills: boolean
  /**
   * Whether the engine surfaces sub-agent spawn/progress events to Kōbō.
   *
   * Claude Code emits `subagent:progress` events via the SDK Task tool, so the
   * SUB-AGENTS panel and the AgentBusyBanner are populated. The Codex SDK
   * internally spawns sub-agents through `functions.spawn_agent` /
   * `functions.wait_agent` but does NOT expose them as ThreadEvents — Kōbō has
   * no visibility, so the UI should hide the panel rather than show an empty
   * shell that's misleading.
   */
  supportsSubagents: boolean
  /**
   * Whether the engine exposes structured rate-limit / quota info that Kōbō
   * can surface in the QuotaFooter at the bottom of the chat.
   *
   * Claude SDK emits `rate_limit_event` items with bucket usage percentages
   * and reset timestamps. The Codex SDK has no equivalent → the footer would
   * stay stuck on "Loading…" indefinitely. The UI should hide it.
   */
  supportsQuotaStatus: boolean
}

// ── Event model ───────────────────────────────────────────────────────────────

export type AgentEventOrigin = { kind: 'subagent'; toolCallId?: string; threadId?: string }

export interface RateLimitBucket {
  id: string
  label?: string
  usedPct: number
  resetsAt?: string
  details?: string
}

export interface RateLimitInfo {
  buckets: RateLimitBucket[]
  /**
   * Verbatim of `SDKRateLimitInfo.status` from the Claude SDK. `'rejected'`
   * means the request was blocked because the user is out of quota — the
   * orchestrator surfaces this as a quota error.
   */
  status?: 'allowed' | 'allowed_warning' | 'rejected'
}

export type AgentEvent = { sessionRole?: 'parallel-review' } & AgentEventPayload

type AgentEventPayload =
  // Lifecycle
  | { kind: 'session:started'; engineSessionId: string; model?: string }
  | {
      kind: 'session:ended'
      reason: 'completed' | 'error' | 'killed' | 'watchdog'
      exitCode: number | null
      superseded?: boolean
    }
  /**
   * The current model turn has produced its terminal result and no tracked
   * background work remains. The session may still be draining internally.
   * This is deliberately separate from `session:ended`, which remains the
   * authoritative lifecycle signal for orchestration and auto-loop.
   */
  | { kind: 'turn:completed' }
  | {
      kind: 'session:user-input-requested'
      requestKind: 'question' | 'permission'
      toolCallId: string
      toolName: string
      payload: unknown
    }
  | { kind: 'session:compacted'; compactionId?: string }
  // Transient live signal: the engine is compacting context now (`active: true`)
  // or has finished (`active: false`). Ephemeral — never persisted/replayed.
  | { kind: 'session:compacting'; active: boolean; compactionId?: string }
  | { kind: 'session:brainstorm-complete' }
  // Conversation
  | { kind: 'message:text'; messageId: string; text: string; streaming: boolean; origin?: AgentEventOrigin }
  // Explicit streaming thoughts carry deltas; absent/false preserves complete native blocks.
  | { kind: 'message:thinking'; messageId: string; text: string; streaming?: boolean; origin?: AgentEventOrigin }
  | { kind: 'message:end'; messageId: string; origin?: AgentEventOrigin }
  | { kind: 'message:raw'; content: string }
  | {
      kind: 'tool:call'
      messageId: string
      toolCallId: string
      name: string
      input: unknown
      origin?: AgentEventOrigin
    }
  | { kind: 'tool:result'; toolCallId: string; output: unknown; isError: boolean; origin?: AgentEventOrigin }
  // Subagent
  | {
      kind: 'subagent:progress'
      toolCallId: string
      /** Codex child threads owned by this launch (one launch may own several). */
      threadIds?: string[]
      /** Claude SDK task id, used by stopTask; Codex has no equivalent. */
      taskId?: string
      /** Every non-running status is terminal. */
      status: 'running' | 'done' | 'failed' | 'stopped'
      /**
       * Lifecycle edge of a running event: `started` (task_started, a launch or
       * relaunch) or `progress` (task_progress). Only `started` may reopen a
       * terminal task; a late `progress` after a terminal event is ignored.
       * Absent on older persisted events and on Codex: treated as a relaunch.
       */
      phase?: 'started' | 'progress'
      /**
       * Claude SDK ambient task (e.g. Monitor watchers): shown in the panel but
       * excluded from every "agent busy" indicator and from turn completion.
       */
      ambient?: boolean
      /** Claude SDK housekeeping task that the inline transcript should hide. */
      skipTranscript?: boolean
      description?: string
      taskType?: string
      lastToolName?: string
      totalTokens?: number
      toolUses?: number
      durationMs?: number
    }
  /**
   * Claude dynamic workflow run (task type `local_workflow`), in addition to its
   * `subagent:progress`. Routed to the workflow-run service and broadcast as the
   * ephemeral `workflow:run` event; never persisted to `ws_events`.
   */
  | {
      kind: 'workflow:update'
      toolCallId: string
      taskId?: string
      runId?: string
      resumeFromRunId?: string
      name?: string
      status?: 'running' | 'completed' | 'failed' | 'stopped'
      /** Only from the engine's own `Workflow` tool result. */
      scriptPath?: string
      transcriptDir?: string
      /** Absent when the message carried no (parsable) `workflow_progress`. */
      snapshot?: WorkflowSnapshot
      totalTokens?: number
      toolCalls?: number
      durationMs?: number
    }
  // Meta
  | ({ kind: 'session:context-usage' } & SessionContextReading)
  | { kind: 'skills:discovered'; skills: string[] }
  | {
      kind: 'usage'
      inputTokens: number
      outputTokens: number
      cacheRead?: number
      cacheWrite?: number
      costUsd?: number
    }
  | { kind: 'rate_limit'; info: RateLimitInfo }
  | { kind: 'mcp:status'; serverName: string; status: 'starting' | 'ready' | 'error'; message?: string }
  // Errors
  | {
      kind: 'error'
      category: 'quota' | 'spawn_failed' | 'parse_error' | 'resume_failed' | 'other'
      message: string
      /** Stable diagnostic identifier; independent of the human-readable message. */
      code?: string
    }

/** Every AgentEvent kind, as a const for exhaustive iteration in tests. */
export const ALL_AGENT_EVENT_KINDS = [
  'session:started',
  'session:ended',
  'turn:completed',
  'session:user-input-requested',
  'session:compacted',
  'session:compacting',
  'session:brainstorm-complete',
  'message:text',
  'message:thinking',
  'message:end',
  'message:raw',
  'tool:call',
  'tool:result',
  'subagent:progress',
  'workflow:update',
  'skills:discovered',
  'usage',
  'session:context-usage',
  'rate_limit',
  'error',
] as const

export type AgentEventKind = (typeof ALL_AGENT_EVENT_KINDS)[number]
