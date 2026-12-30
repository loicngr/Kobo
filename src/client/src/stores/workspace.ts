import { defineStore } from 'pinia'
import { is } from 'quasar'
import type { PendingAttachment } from 'src/composables/use-chat-attachments'
import { disposeTerminalEntry } from 'src/services/terminal-registry'
import { getWorkspaceQueueHost } from 'src/services/workspace-queue-bridge'
import {
  ApiError,
  ApiTimeoutError,
  apiFetch,
  apiFetchOk,
  apiFetchResponse,
  apiFetchResponseForStatus,
  apiResponseError,
} from 'src/utils/api'
import { awaitCreationOutcome, CreationConnectionLostError } from 'src/utils/creation-outcome'
import { isAbortError } from 'src/utils/latest-request'
import { isWorkspacePane } from 'src/utils/split-workspace'
import { effectScope, watch } from 'vue'
import type { AutoLoopFinalReviewStatus, AutoLoopReviewConfiguration } from '../../../shared/auto-loop-review'
import type { AutoLoopRuntime, QueuedAutoLoopMessage } from '../../../shared/auto-loop-types'
import { codexEffortAllowed } from '../../../shared/codex-models'
import type { MergeMethod } from '../../../shared/forge-merge'
import { isSessionContextUsage, type SessionContextUsage } from '../../../shared/session-context-usage'
import type { SlackQuestionMirror } from '../../../shared/slack-question-mirror'
import { isSubagentTask } from '../../../shared/subagent-classification'
import type { GroupTicketInput, TicketBlock } from '../../../shared/ticket-group'
import type { WorkflowPolicy } from '../../../shared/workflow-policy'
import type { WorkspaceFamilySnapshot } from '../../../shared/workspace-family'
import {
  DEFAULT_WORKSPACE_NOTIFICATION_PREFS,
  normalizeWorkspaceNotificationPrefs,
  showsDrawerSignals,
  type WorkspaceNotificationPrefs,
} from '../../../shared/workspace-notifications'
import type { ProviderId, UsageSnapshot } from '../types/usage'
import { getCurrentSession } from '../utils/current-session'
import { hasPrAttention, isMergeabilityPending } from '../utils/pr-status'
import { isBusyStatus } from '../utils/workspace-status'
import { useAgentStreamStore } from './agent-stream'
import { useAutoLoopReviewStore } from './auto-loop-review'
import { useParallelReviewStore } from './parallel-review'
import { useWebSocketStore } from './websocket'

export interface Workspace {
  parentWorkspaceId?: string | null
  workflowPolicy?: WorkflowPolicy
  id: string
  name: string
  sprintId: string | null
  slackChannelId: string | null
  /** Absent on older payloads: treated as nothing muted. */
  notificationPrefs?: WorkspaceNotificationPrefs
  /** Tickets to wait for before the first launch; null when the workspace may start. */
  ticketBlock?: TicketBlock | null
  /** Absent on payloads older than the setting: treated as 'never'. */
  slackTriggerText?: string | null
  slackQuestionMirror?: SlackQuestionMirror
  projectPath: string
  sourceBranch: string
  workingBranch: string
  status: string
  notionUrl: string | null
  sentryUrl: string | null
  notionPageId: string | null
  model: string
  engine: string
  reasoningEffort: string
  /** Unified SDK-aligned permission mode (plan | bypass | strict | interactive). */
  agentPermissionMode: 'plan' | 'bypass' | 'strict' | 'interactive'
  devServerStatus: string
  hasUnread: boolean
  archivedAt: string | null
  favoritedAt: string | null
  prWatchDisabledAt: string | null
  tags: string[]
  description: string | null
  agentDescription: string | null
  /**
   * Brainstorm prompt persisted at workspace-creation time so a setup-script
   * crash doesn't lose the user's input. Non-null until the agent successfully
   * ingests it via POST /:id/start (server clears it then).
   */
  initialPrompt: string | null
  /** pr.updatedAt at the time the user clicked "Marquer comme vu" on the
   *  changes-requested badge. Null = never dismissed. The badge is hidden
   *  until the watcher observes a fresher pr.updatedAt. */
  prChangesDismissedAt: string | null
  /** Same as `prChangesDismissedAt` but for the CI failure badge. */
  prCiFailureDismissedAt: string | null
  /** ISO timestamp when the worktree was purged from disk. Null = present. */
  worktreePurgedAt: string | null
  /** JSON blob (string) with restore metadata captured at purge time. */
  worktreePurgeRestoreData: string | null
  autoLoop: boolean
  autoLoopReady: boolean
  noProgressStreak: number
  worktreePath: string
  worktreeOwned: boolean
  createdAt: string
  updatedAt: string
}

/**
 * Server-side memory truth about an agent controller, never derived from the
 * `status` column. See `getAgentLiveness` / `getAllAgentLiveness` in
 * `orchestrator.ts` — this is the exact shape those serialize.
 */
export interface AgentLiveness {
  status: 'running' | 'stopping'
  agentSessionId: string
  startedAt: string
  lastEventAt: string
}

export interface Task {
  id: string
  workspaceId: string
  title: string
  status: string
  isAcceptanceCriterion: boolean
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface AgentSession {
  contextUsage?: SessionContextUsage
  role?: 'primary' | 'parallel-review'
  id: string
  workspaceId: string
  pid: number | null
  engineSessionId: string | null
  engine?: string | null
  status: string
  model?: string | null
  startedAt: string
  endedAt: string | null
  /** Negative values retain rolled-back targets in history without implicit selection. */
  activationOrder?: number
  name: string | null
}

export interface ActivityItem {
  id: string
  type: 'tool_use' | 'text' | 'system' | 'error' | 'raw'
  content: string
  timestamp: string
  sessionId?: string
  meta?: Record<string, unknown>
}

export interface CreateWorkspaceInput {
  sprintId?: string | null
  name: string
  projectPath: string
  sourceBranch: string
  workingBranch: string
  engine?: string
  notionUrl?: string
  model?: string
  brainstormModel?: string
  reasoningEffort?: string
  workflowPolicy?: Partial<WorkflowPolicy>
  agentPermissionMode?: 'plan' | 'bypass' | 'strict' | 'interactive'
  tasks?: string[]
  acceptanceCriteria?: string[]
  tags?: string[]
  autoLoop?: boolean
  autoLoopSessionMode?: 'per_task' | 'continuous'
  autoLoopFinalReview?: AutoLoopReviewConfiguration | null
  groupTickets?: GroupTicketInput[]
  groupInstructions?: string
  groupFromParentBranch?: boolean
  startWorking?: boolean
  // Client-generated channel id the caller subscribed to (via
  // websocketStore.subscribeChannel) *before* this call, so it can receive
  // `workspace:create-progress` / `workspace:create-failed` beats for a
  // workspace that doesn't have an id yet.
  creationId?: string
}

export interface PushResult {
  ok: true
  branch: string
  /** True when origin already had every commit: nothing was sent. */
  upToDate: boolean
}

// Older servers answered push routes with an empty body; treat that as a real push.
async function parsePushResult(res: Response): Promise<PushResult> {
  const data = (await res.json().catch(() => ({}))) as Partial<PushResult>
  return { ok: true, branch: data.branch ?? '', upToDate: data.upToDate === true }
}

export class WorkspaceActionError extends Error {
  code?: string
  /** Git operation named by an `operation_in_progress` 409 (merge / rebase / cherry-pick). */
  operation?: string
  constructor(message: string, code?: string, operation?: string) {
    super(message)
    this.name = 'WorkspaceActionError'
    this.code = code
    this.operation = operation
  }
}

export interface CheckoutResult {
  workspace: Workspace
  pullRequest: { number: number; url: string; base: string } | null
}

export interface OpenPrResult {
  prNumber: number
  prUrl: string
  messageSent: boolean
  warning?: string
}

export type SubagentStatus = 'running' | 'done' | 'failed' | 'stopped'

/** Lifecycle edge of a running sub-agent event (see `subagent:progress.phase`). */
export type SubagentPhase = 'started' | 'progress'

export interface Subagent {
  toolUseId: string
  /**
   * SDK task id, when known. A task can be reported under its tool_use_id or
   * only its task_id (relaunch, kill/restart); the card is keyed by
   * `taskId ?? toolUseId` so both forms reach the same card.
   */
  taskId?: string
  /** Codex child threads owned by this card. */
  threadIds?: string[]
  description: string
  taskType?: string
  /** Every non-running status is terminal. */
  status: SubagentStatus
  /**
   * SDK ambient task (e.g. a Monitor watcher): listed in the panel but never
   * counted as agent activity.
   */
  ambient?: boolean
  /**
   * Agent session hosting the sub-agent, when the event carried one. Lets a
   * `session:ended` finalize only that session's cards.
   */
  sessionId?: string
  lastToolName?: string
  lastDescription?: string
  totalTokens?: number
  toolUses?: number
  durationMs?: number
  startedAt: string
  updatedAt: string
}

export interface AgentTodo {
  content: string
  status: string
  activeForm?: string
  /** Originating TaskCreate tool-call id (Claude Code ≥ v0.3.142 Task tools). */
  id?: string
  /** Sequential `#N` parsed from the TaskCreate result, used to match TaskUpdate. */
  taskNumber?: number
}

/**
 * Normalize a Claude Code Task-tool status (`pending | running | completed |
 * failed | killed | paused`) to the vocabulary the AgentTodosPanel renders
 * (`pending | in_progress | completed`). Unknown values pass through.
 */
export function normalizeAgentTaskStatus(status: string): string {
  if (status === 'running') return 'in_progress'
  return status
}

/**
 * Set of `task_notification` status values that mark a subagent as finished.
 * Any other value (present or future) keeps the subagent in `running` — we
 * never regress UI state on an unknown status.
 */
const TERMINAL_TASK_NOTIFICATION_STATUSES = new Set(['completed', 'stopped', 'failed', 'cancelled'])

/**
 * Returns `true` when a Claude Code system event signals the end of a subagent's work.
 *
 * In-flight updates (dernier outil utilisé, progression) arrive via `task_progress`
 * and never call this function. Terminal lifecycle events arrive via
 * `task_notification` with a status field indicating WHY the subagent ended —
 * currently observed values: `completed`, `stopped`, `failed`. We match against
 * a whitelist so that any unknown status (e.g. a future `progressing` variant)
 * is treated conservatively as non-terminal.
 */
export function isSubagentTerminalEvent(subtype: string | undefined, status?: string | undefined): boolean {
  if (subtype !== 'task_notification') return false
  if (!status) return false
  return TERMINAL_TASK_NOTIFICATION_STATUSES.has(status)
}

export interface ForgeInfo {
  id: 'github' | 'gitlab' | 'bitbucket-community' | 'none'
  capabilities: {
    canCreatePr: boolean
    canChangePrBase: boolean
    canMergeRequest: boolean
    mergeMethods?: readonly MergeMethod[]
    canDeleteRemoteBranch: boolean
    requestTermShort: 'PR' | 'MR'
  }
  availability: { available: boolean; reason?: 'cli_missing' | 'not_authenticated' }
}

export interface GitStats {
  commitCount: number
  behindCount: number
  filesChanged: number
  insertions: number
  deletions: number
  prUrl: string | null
  prState: 'OPEN' | 'CLOSED' | 'MERGED' | null
  /**
   * Git operation the worktree is paused in (conflicted merge / rebase /
   * cherry-pick), refreshed by the 15 s poll. Optional until every server
   * reports it; absent means unknown, not "none".
   */
  ongoingOperation?: 'merge' | 'rebase' | 'cherry-pick' | null
  /** Branch really checked out, null when HEAD is detached. Absent means unknown. */
  currentBranch?: string | null
  unpushedCount: number // -1 = no upstream
  workingTree: { staged: number; modified: number; untracked: number }
  forge?: ForgeInfo
  /** Epoch ms (server clock) when these stats were computed. Used to merge the
   *  30s background poll monotonically — see `fetchWorkspacesInfo`. */
  computedAt?: number
}

export interface BranchCommit {
  sha: string
  shortSha: string
  subject: string
  author: string
  date: string
  isPushed: boolean
}

export interface Commit {
  sha: string
  shortSha: string
  subject: string
  author: string
  date: string
}

export interface PendingWakeup {
  targetAt: string
  reason?: string
}

export interface PendingDeferredToolUse {
  toolCallId: string
  toolName: string
  input: unknown
  /**
   * Kōbō agent_sessions row id of the session that emitted the deferred
   * tool call. Used to scope clear-on-session-end so a sibling session
   * finishing does not erase a still-valid pending entry.
   */
  agentSessionId: string | null
}

/**
 * Unified pending item: either an AskUserQuestion or an interactive
 * permission request. Items are queued FIFO per workspace; the head is
 * what the UI surfaces.
 */
export type PendingItem =
  | { kind: 'question'; agentSessionId: string | null; toolCallId: string; toolName: string; input: unknown }
  | { kind: 'permission'; agentSessionId: string | null; toolCallId: string; toolName: string; toolInput: unknown }

export interface AutoLoopStatus extends Partial<AutoLoopRuntime> {
  finalReview?: AutoLoopFinalReviewStatus
  retry_at?: string | null
  auto_loop: boolean
  auto_loop_ready: boolean
  no_progress_streak: number
  tasks_done: number
  tasks_total: number
  crons_count: number
}

export interface PrReviewer {
  login: string
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
}

export interface PrCiCheck {
  name: string
  conclusion: string | null
  status: string
  detailsUrl: string | null
  /** ISO dates from the forge; absent when the server predates them. */
  startedAt?: string | null
  completedAt?: string | null
}

export interface PrSnapshot {
  headSha?: string
  number: number
  title: string
  url: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  base: string
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  author: { login: string }
  assignees: Array<{ login: string }>
  reviewers: PrReviewer[]
  labels: Array<{ name: string; color: string }>
  ci: { rollup: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'CANCELLED' | 'NEUTRAL' | null; checks: PrCiCheck[] }
  updatedAt: string
  /**
   * Number of review threads still unresolved on the PR. GitHub keeps
   * `reviewDecision` at `CHANGES_REQUESTED` until the reviewer re-reviews or
   * dismisses, even after the author resolves every comment thread. The UI
   * combines this counter with `reviewDecision` to decide whether the PR is
   * truly blocking or merely flagged stale.
   */
  unresolvedReviewThreadsCount: number
  /** Computed in the backend: OPEN + CI all green + not blocked by changes-requested. */
  readyToMerge: boolean
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null
}

export interface PendingCron {
  validationError?: string
  id: string
  workspaceId: string
  expression: string
  prompt: string
  label: string | null
  agentSessionId: string | null
  nextFireAt: string
  lastFiredAt: string | null
  oneShot: boolean
  createdAt: string
}

const MAX_FEED_ITEMS = 5000
const activityHistoryReaders = new WeakMap<object, Map<string, number>>()

// Debounce window for `fetchPrSnapshots` called via `triggerGitRefresh`. The
// backend cache (pr-watcher) only updates on its own 30 s poll, so coalescing
// many git bumps into a single fetch costs nothing and keeps the network
// quiet during loops like repeated `git status`.
const PR_SNAPSHOTS_DEBOUNCE_MS = 500
let _prSnapshotsDebounceTimer: ReturnType<typeof setTimeout> | null = null

// Monotonic request counter for `fetchWorkspacesInfo` out-of-order response
// guarding — internal bookkeeping unrelated to reactive store state, so it
// lives as a module-level variable rather than a Pinia state field (mirrors
// `_prSnapshotsDebounceTimer` above).
let _workspacesInfoRequestToken = 0
let _prSnapshotsRequestToken = 0
let _workspaceEventVersion = 0
const _workspaceEventVersions = new Map<string, Map<keyof Workspace, number>>()

function markWorkspaceEvent(id: string, fields: (keyof Workspace)[]) {
  const versions = _workspaceEventVersions.get(id) ?? new Map<keyof Workspace, number>()
  const version = ++_workspaceEventVersion
  for (const field of fields) versions.set(field, version)
  _workspaceEventVersions.set(id, versions)
}

// An unread event can arrive while a completed session's HTTP snapshot is
// loading. Keep the live fields without losing unrelated changes like initialPrompt.
function mergeWorkspaceRead<T extends Partial<Workspace>>(
  incoming: T,
  current: Workspace | undefined,
  started: number,
): T {
  if (!current) return incoming
  for (const [field, version] of _workspaceEventVersions.get(current.id) ?? []) {
    if (version > started) Object.assign(incoming, { [field]: current[field] })
  }
  return incoming
}

function statusChangedSince(id: string, started: number): boolean {
  return (_workspaceEventVersions.get(id)?.get('status') ?? 0) > started
}

const _prSnapshotVersions = new Map<string, number>()
// Pending notification-prefs saves per workspace: bookkeeping for overlapping calls.
interface PrefsSave {
  /** Last value the server is known to hold. */
  confirmed: WorkspaceNotificationPrefs | undefined
  /** Latest value asked for. */
  wanted: WorkspaceNotificationPrefs
  /** Outcome shared by every caller of the run. */
  done: Promise<void>
}
const _prefsSaves = new Map<string, PrefsSave>()
// Per store: the ids it has a pending save for, and its single state subscription (alive only while non-empty).
const _prefsGuards = new WeakMap<object, { ids: Set<string>; stop: () => void }>()
function sameNotificationPrefs(a: WorkspaceNotificationPrefs, b: WorkspaceNotificationPrefs): boolean {
  return (Object.keys(DEFAULT_WORKSPACE_NOTIFICATION_PREFS) as (keyof WorkspaceNotificationPrefs)[]).every(
    (key) => a[key] === b[key],
  )
}
interface SessionRead {
  controller: AbortController
  navigation: boolean
  stale: boolean
  waiters: (() => void)[]
}
const _sessionReads = new WeakMap<object, Map<string, SessionRead>>()
function sessionReads(store: object): Map<string, SessionRead> {
  let reads = _sessionReads.get(store)
  if (!reads) {
    reads = new Map()
    _sessionReads.set(store, reads)
  }
  return reads
}
const _workspaceDetailsRequestVersions = new Map<string, number>()
const _pendingInputVersions = new Map<string, number>()
const _worktreeRestorations = new WeakMap<object, Map<string, Promise<{ warnings: string[] }>>>()

function markPrSnapshotChanged(workspaceId: string): void {
  _prSnapshotVersions.set(workspaceId, (_prSnapshotVersions.get(workspaceId) ?? 0) + 1)
}

function mergePrSnapshots(
  incoming: Record<string, PrSnapshot>,
  current: Record<string, PrSnapshot>,
  versionsAtStart: Map<string, number>,
): Record<string, PrSnapshot> {
  const next = { ...incoming }
  const ids = new Set([...Object.keys(incoming), ...Object.keys(current)])
  for (const id of ids) {
    const existing = current[id]
    const candidate = incoming[id]
    const changedDuringRequest = (_prSnapshotVersions.get(id) ?? 0) !== (versionsAtStart.get(id) ?? 0)
    const existingTimestamp = existing ? Date.parse(existing.updatedAt) : Number.NaN
    const candidateTimestamp = candidate ? Date.parse(candidate.updatedAt) : Number.NaN
    const existingIsNewer = Number.isFinite(existingTimestamp) && existingTimestamp > candidateTimestamp
    if (changedDuringRequest || existingIsNewer) {
      if (existing) next[id] = existing
      else delete next[id]
    }
  }
  return next
}

function engineToProviderId(engine: string | undefined): ProviderId | null {
  if (engine === 'claude-code') return 'claude-code'
  return null
}

export const useWorkspaceStore = defineStore('workspace', {
  state: () => ({
    workspaces: [] as Workspace[],
    selectedWorkspaceId: null as string | null,
    tasks: [] as Task[],
    activityFeeds: {} as Record<string, ActivityItem[]>,
    activityFeedIds: {} as Record<string, Set<string>>,
    activityCounts: {} as Record<
      string,
      { toolUses: number; agentMessages: number; userMessages: number; errors: number }
    >,
    subagents: {} as Record<string, Record<string, Subagent>>,
    agentTodos: {} as Record<string, AgentTodo[]>,
    sessions: [] as AgentSession[],
    loadingSessions: {} as Record<string, boolean>,
    sessionsErrors: {} as Record<string, string>,
    selectedSessionId: null as string | null,
    // A round trip back to the same selection still supersedes an older request.
    sessionNavigationVersion: 0,
    contextUsageByWorkspace: {} as Record<string, Record<string, SessionContextUsage>>,
    archivedWorkspaces: [] as Workspace[],
    archivedLoaded: false,
    restoringWorktreeIds: [] as string[],
    // Reads started before a lifecycle change must not overwrite its result.
    workspaceLifecycleVersion: 0,
    workspaceLifecycleVersions: {} as Record<string, number>,
    listRequestVersion: 0,
    archivedListRequestVersion: 0,
    loading: false,
    // Server message (or transport error) from the most recent failed
    // fetchWorkspaces/fetchArchivedWorkspaces/fetchWorkspacesInfo call. Null
    // means the last load succeeded — this is what lets the sidebar tell a
    // dead backend apart from a genuinely empty account, which used to render
    // identically.
    listLoadError: null as string | null,
    // Consecutive failures of the 30s `/api/workspaces/info` poll. The banner
    // only goes up on the second one: a single dropped poll (a laptop waking
    // up, a proxy blip) must not flash "backend is down" at a user whose
    // backend is fine. The initial load has no such delay — someone who just
    // opened the app is waiting for an answer.
    listPollFailureStreak: 0,
    // True when the last load of the ACTIVE list failed. Keeps a successful
    // archived load from clearing a banner it has no authority over:
    // `retryLoadWorkspaces` runs both loaders back to back.
    activeListLoadFailed: false,
    providerUsage: {} as Record<ProviderId, UsageSnapshot | undefined>,
    chatDraft: '',
    chatComposerDrafts: {} as Record<string, { text: string; attachments: PendingAttachment[] }>,
    queuedMessages: {} as Record<string, { content: string; sessionId: string }>,
    activeAgentSessionIds: {} as Record<string, string>,
    // A model turn may be complete while its engine stream is still draining.
    // Keep this UI-only state separate from persisted workspace status.
    settledAgentSessionIds: {} as Record<string, string>,
    gitRefreshTrigger: 0,
    gitStatsCache: {} as Record<string, GitStats>,
    pendingWakeups: {} as Record<string, PendingWakeup>,
    pendingQuotaBackoffs: {} as Record<
      string,
      { targetAt: string; resetsAt: string | null; source: string; reason: string }
    >,
    pendingDeferred: {} as Record<string, PendingDeferredToolUse>,
    pendingQueue: {} as Record<string, PendingItem[]>,
    prSnapshots: {} as Record<string, PrSnapshot>,
    autoLoopStates: {} as Record<string, AutoLoopStatus>,
    autoLoopMessages: {} as Record<string, QueuedAutoLoopMessage[]>,
    autoLoopMessageVersions: {} as Record<string, number>,
    autoLoopSnapshotVersion: 0,
    autoLoopMessageKeys: {} as Record<string, { content: string; id: string }>,
    autoLoopQueueTransfers: {} as Record<string, boolean>,
    crons: {} as Record<string, PendingCron[]>,
    // Live step of an in-flight POST /api/workspaces, fed by the ephemeral
    // `workspace:create-progress` events the server emits on the creationId
    // channel. Null whenever no creation is running.
    creationProgress: null as { creationId: string; step: string; index: number; total: number } | null,
    // Server-side memory truth. A workspace absent from this map has no agent,
    // whatever its `status` column says.
    agentLiveness: {} as Record<string, AgentLiveness>,
    // Whether `agentLiveness` reflects a liveness read that completed *after*
    // the workspace's current status took effect. Absence from `agentLiveness`
    // only means "confirmed no controller" once this is true — otherwise the
    // workspace simply hasn't been checked yet for its current status (e.g.
    // the HTTP round trip is still in flight right after a WebSocket status
    // flip). Set by `applyAgentLiveness` and `fetchWorkspacesInfo`, cleared by
    // `updateWorkspaceFromEvent` on every status change. See
    // `shouldWarnAgentNotRunning` in `utils/workspace-status.ts`.
    agentLivenessLoaded: {} as Record<string, boolean>,
  }),

  getters: {
    notificationPrefsOf:
      (state) =>
      (id: string): WorkspaceNotificationPrefs | undefined =>
        (state.workspaces.find((w) => w.id === id) ?? state.archivedWorkspaces.find((w) => w.id === id))
          ?.notificationPrefs,

    selectedWorkspace: (state) =>
      state.workspaces.find((w) => w.id === state.selectedWorkspaceId) ??
      state.archivedWorkspaces.find((w) => w.id === state.selectedWorkspaceId) ??
      null,

    // The local queue is drained only by the owning session's end event.
    otherRunningPrimaryId(state): string | undefined {
      const id = state.selectedWorkspaceId
      if (!id || !state.selectedSessionId) return
      const owner = state.agentLivenessLoaded[id]
        ? state.agentLiveness[id]?.agentSessionId
        : (state.activeAgentSessionIds[id] ??
          state.sessions.find((s) => s.workspaceId === id && s.role !== 'parallel-review' && s.status === 'running')
            ?.id)
      return owner === state.selectedSessionId ? undefined : owner
    },

    // A drawer-muted workspace is grouped by activity alone (running / idle), never as needing attention.
    needsAttention(state): Workspace[] {
      return state.workspaces.filter(
        (w) =>
          showsDrawerSignals(w.notificationPrefs) &&
          (['error', 'quota', 'awaiting-user'].includes(w.status) ||
            hasPrAttention(state.prSnapshots[w.id]) ||
            (!isBusyStatus(w.status) &&
              (!!state.prSnapshots[w.id]?.readyToMerge || isMergeabilityPending(state.prSnapshots[w.id])))),
      )
    },

    running(state): Workspace[] {
      return state.workspaces.filter(
        (w) =>
          isBusyStatus(w.status) &&
          (!showsDrawerSignals(w.notificationPrefs) || !hasPrAttention(state.prSnapshots[w.id])),
      )
    },

    idle(state): Workspace[] {
      return state.workspaces.filter((w) =>
        !showsDrawerSignals(w.notificationPrefs)
          ? !isBusyStatus(w.status)
          : ['completed', 'idle', 'created'].includes(w.status) &&
            !hasPrAttention(state.prSnapshots[w.id]) &&
            !state.prSnapshots[w.id]?.readyToMerge &&
            !isMergeabilityPending(state.prSnapshots[w.id]),
      )
    },

    favorites(state): Workspace[] {
      return state.workspaces.filter((w) => w.favoritedAt !== null)
    },

    currentAgentTodos: (state): AgentTodo[] => {
      if (!state.selectedWorkspaceId) return []
      return state.agentTodos[state.selectedWorkspaceId] ?? []
    },

    currentSubagents: (state): Subagent[] => {
      if (!state.selectedWorkspaceId) return []
      const map = state.subagents[state.selectedWorkspaceId] ?? {}
      return Object.values(map)
        .filter(isSubagentTask)
        .filter((sub) => !state.selectedSessionId || !sub.sessionId || sub.sessionId === state.selectedSessionId)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    },

    /**
     * Sub-agents of the selected workspace that mean "agent busy": running
     * and not ambient. Ambient watchers stay visible in the panel only.
     */
    currentBusySubagentCount(): number {
      return this.currentSubagents.filter((s) => s.status === 'running' && !s.ambient).length
    },

    activityFeed: (state) => {
      if (!state.selectedWorkspaceId) return []
      const items = state.activityFeeds[state.selectedWorkspaceId] ?? []
      // While fetchSessions hasn't loaded the list yet, fall back to showing
      // every item: this avoids a blank feed during the brief window between
      // workspace selection and session hydration, and also covers workspaces
      // that have no sessions at all (new workspace not yet started).
      if (!state.selectedSessionId) {
        return state.sessions.length === 0 ? items : []
      }
      // Resolve the engine_session_id of the selected session to also accept
      // legacy events that were tagged with the engine UUID before the
      // backfill migration (v6) had a chance to run.
      const selectedSession = state.sessions.find((s) => s.id === state.selectedSessionId)
      const legacyTag = selectedSession?.engineSessionId ?? null
      // Workspace-level events (setup script output, etc.) are persisted with
      // session_id=NULL because they fire before any agent session exists.
      // Only attach them to the very first session — otherwise every new
      // session re-replays the workspace creation logs.
      // sessions[] arrives sorted started_at DESC, so the oldest session is
      // the last element.
      const firstSessionId = state.sessions.length > 0 ? state.sessions[state.sessions.length - 1].id : null
      const isFirstSession = state.selectedSessionId === firstSessionId
      return items.filter((i) => {
        if (!i.sessionId) return isFirstSession
        return i.sessionId === state.selectedSessionId || (legacyTag !== null && i.sessionId === legacyTag)
      })
    },

    acceptanceCriteria: (state) => state.tasks.filter((t) => t.isAcceptanceCriterion),

    archived: (state) => state.archivedWorkspaces,

    currentProviderUsage(state): UsageSnapshot | null {
      const ws = state.workspaces.find((w) => w.id === state.selectedWorkspaceId)
      if (!ws) return null
      const providerId = engineToProviderId(ws.engine)
      if (!providerId) return null
      return state.providerUsage[providerId] ?? null
    },
  },

  actions: {
    clearWorkspaceLocalState(id: string) {
      delete this.contextUsageByWorkspace[id]
      delete this.chatComposerDrafts[id]
      delete this.activityFeeds[id]
      delete this.activityFeedIds[id]
      delete this.activityCounts[id]
      delete this.subagents[id]
      delete this.agentTodos[id]
      delete this.gitStatsCache[id]
      useParallelReviewStore().forget(id)
      delete this.pendingWakeups[id]
      delete this.pendingQuotaBackoffs[id]
      delete this.pendingDeferred[id]
      delete this.pendingQueue[id]
      delete this.prSnapshots[id]
      delete this.autoLoopStates[id]
      delete this.autoLoopMessages[id]
      delete this.autoLoopMessageKeys[id]
      delete this.crons[id]
      delete this.activeAgentSessionIds[id]
      for (const key of Object.keys(this.queuedMessages)) {
        if (key.startsWith(`${id}:`)) delete this.queuedMessages[key]
      }
      _workspaceEventVersions.delete(id)
      _prSnapshotVersions.delete(id)
      this.cancelSessionReads(id)
      delete this.sessionsErrors[id]
      _workspaceDetailsRequestVersions.delete(id)
      useAgentStreamStore().clear(id)
      localStorage.removeItem(`kobo:session:${id}`)
    },

    setCreationProgress(progress: { creationId: string; step: string; index: number; total: number }) {
      this.creationProgress = progress
    },

    clearCreationProgress() {
      this.creationProgress = null
    },

    _writeNotificationPrefs(id: string, value: WorkspaceNotificationPrefs | undefined) {
      this.updateWorkspaceFromEvent(id, { notificationPrefs: value })
      this.archivedWorkspaces = this.archivedWorkspaces.map((w) =>
        w.id === id ? { ...w, notificationPrefs: value } : w,
      )
    },

    /** Event from the server: while a save is pending it only refreshes the confirmed value. */
    applyNotificationPrefsEvent(id: string, prefs: WorkspaceNotificationPrefs) {
      const save = _prefsSaves.get(id)
      if (save) save.confirmed = prefs
      else this._writeNotificationPrefs(id, prefs)
    },

    /**
     * Optimistic, and serialised per workspace: never two PUTs in flight for one workspace, so replies
     * cannot arrive out of order. Calls made meanwhile coalesce into the latest wanted value and share
     * one outcome (resolved if the final value was saved, rejected if the final request failed).
     */
    setNotificationPrefs(id: string, prefs: WorkspaceNotificationPrefs): Promise<void> {
      const existing = _prefsSaves.get(id)
      // Clone: every call gets a distinct `wanted` (the runner compares references) and the caller cannot mutate it.
      prefs = { ...prefs }
      if (existing) {
        existing.wanted = prefs
        this._writeNotificationPrefs(id, prefs)
        return existing.done
      }
      const save = { confirmed: this.notificationPrefsOf(id), wanted: prefs } as PrefsSave
      _prefsSaves.set(id, save)
      this._guardPendingPrefs(id)
      this._writeNotificationPrefs(id, prefs)
      save.done = this._runNotificationPrefsSaves(id, save)
      return save.done
    },

    /**
     * The single enforcement point: while a save is pending, any mutation of the lists (whatever the writer)
     * puts the wanted value back on that workspace's rows. Synchronous, so no reader sees the stale value.
     */
    _guardPendingPrefs(id: string) {
      let guard = _prefsGuards.get(this)
      if (!guard) {
        const ids = new Set<string>()
        const reapply = () => {
          for (const pending of ids) {
            const wanted = _prefsSaves.get(pending)?.wanted
            if (!wanted) continue
            for (const list of [this.workspaces, this.archivedWorkspaces]) {
              const i = list.findIndex((w) => w.id === pending)
              const shown = i >= 0 ? list[i].notificationPrefs : undefined
              if (i >= 0 && !(shown && sameNotificationPrefs(shown, wanted))) {
                // An unknown starting value is learned from what the server answered: keep it for a rollback.
                const save = _prefsSaves.get(pending)
                if (save && !save.confirmed && shown) save.confirmed = { ...shown }
                list[i] = { ...list[i], notificationPrefs: wanted }
              }
            }
          }
        }
        // Only the two lists, rows included (depth 3: array, list, row keys): not the rest of the state.
        const scope = effectScope(true)
        scope.run(() => watch(() => [this.workspaces, this.archivedWorkspaces], reapply, { flush: 'sync', deep: 3 }))
        guard = { ids, stop: () => scope.stop() }
        _prefsGuards.set(this, guard)
      }
      guard.ids.add(id)
    },

    /** Ends the pending record (and the subscription with the last one) before the final writes. */
    _releasePendingPrefs(id: string) {
      _prefsSaves.delete(id)
      const guard = _prefsGuards.get(this)
      if (!guard) return
      guard.ids.delete(id)
      if (guard.ids.size === 0) {
        guard.stop()
        _prefsGuards.delete(this)
      }
    },

    async _runNotificationPrefsSaves(id: string, save: PrefsSave): Promise<void> {
      let failure: unknown
      let failed = false
      try {
        for (;;) {
          const sent = save.wanted
          failed = false
          try {
            const res = await apiFetchResponse(`/api/workspaces/${id}/notification-prefs`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(sent),
            })
            if (!res.ok) throw await apiResponseError(res)
            // A 2xx means the server accepted the value: an unreadable reply keeps what was sent.
            let value = sent
            try {
              const body = (await res.json()) as { notificationPrefs?: unknown } | null
              if (typeof body?.notificationPrefs === 'object' && body.notificationPrefs !== null)
                value = normalizeWorkspaceNotificationPrefs(body.notificationPrefs)
            } catch {
              /* keep the sent value */
            }
            save.confirmed = value
          } catch (err) {
            failed = true
            failure = err
          }
          // A newer value arrived meanwhile: it supersedes whatever just happened.
          if (save.wanted === sent) break
        }
        // Released first: the writes below (rollback or confirmed value) must not be overwritten by `wanted`.
        this._releasePendingPrefs(id)
        if (failed) {
          // Row unknown when the save began: only undo our own optimistic value, with the defaults.
          const shown = this.notificationPrefsOf(id)
          if (save.confirmed) this._writeNotificationPrefs(id, save.confirmed)
          else if (shown && sameNotificationPrefs(shown, save.wanted))
            this._writeNotificationPrefs(id, { ...DEFAULT_WORKSPACE_NOTIFICATION_PREFS })
          throw failure
        }
        if (this.notificationPrefsOf(id) !== save.confirmed && save.confirmed) {
          this._writeNotificationPrefs(id, save.confirmed)
        }
      } finally {
        this._releasePendingPrefs(id)
      }
    },

    async toggleFavorite(id: string) {
      // Resolve by id both before and after the network call — the workspace
      // array can be reordered (or the workspace removed) by a concurrent
      // WS event while the request is in flight. A captured index would write
      // the update to the wrong row.
      const before = this.workspaces.find((w) => w.id === id)
      if (!before) return
      const previous = before.favoritedAt
      const nextFavorited = previous === null
      const optimistic = nextFavorited ? new Date().toISOString() : null
      this.workspaces = this.workspaces.map((w) => (w.id === id ? { ...w, favoritedAt: optimistic } : w))
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}/favorite`, {
          method: nextFavorited ? 'POST' : 'DELETE',
        })
        if (!res.ok) throw await apiResponseError(res)
        const updated = (await res.json()) as Workspace
        this.workspaces = this.workspaces.map((w) => (w.id === id ? updated : w))
      } catch (err) {
        this.workspaces = this.workspaces.map((w) => (w.id === id ? { ...w, favoritedAt: previous } : w))
        throw err
      }
    },

    async togglePrWatch(id: string) {
      const before = this.workspaces.find((w) => w.id === id)
      if (!before) return
      const disabling = before.prWatchDisabledAt === null
      const optimistic = disabling ? new Date().toISOString() : null
      this.workspaces = this.workspaces.map((w) => (w.id === id ? { ...w, prWatchDisabledAt: optimistic } : w))
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}/pr-watch-disabled`, {
          method: disabling ? 'POST' : 'DELETE',
        })
        if (!res.ok) throw await apiResponseError(res)
        if (disabling) {
          const updated = (await res.json()) as Workspace
          this.workspaces = this.workspaces.map((w) => (w.id === id ? updated : w))
          delete this.prSnapshots[id]
          markPrSnapshotChanged(id)
        } else {
          const { workspace, prSnapshot } = (await res.json()) as {
            workspace: Workspace
            prSnapshot: PrSnapshot | null
          }
          this.workspaces = this.workspaces.map((w) => (w.id === id ? workspace : w))
          if (prSnapshot) this.prSnapshots[id] = prSnapshot
          else delete this.prSnapshots[id]
          markPrSnapshotChanged(id)
        }
      } catch (err) {
        this.workspaces = this.workspaces.map((w) =>
          w.id === id ? { ...w, prWatchDisabledAt: before.prWatchDisabledAt } : w,
        )
        throw err
      }
    },

    async setWorkspaceTags(id: string, tags: string[]) {
      const before = this.workspaces.find((w) => w.id === id)
      if (!before) return
      const previous = before.tags
      const optimistic = [...tags]
      this.workspaces = this.workspaces.map((w) => (w.id === id ? { ...w, tags: optimistic } : w))
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}/tags`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tags }),
        })
        if (!res.ok) throw await apiResponseError(res)
        const updated = (await res.json()) as Workspace
        this.workspaces = this.workspaces.map((w) => (w.id === id ? updated : w))
      } catch (err) {
        this.workspaces = this.workspaces.map((w) => (w.id === id ? { ...w, tags: previous } : w))
        throw err
      }
    },

    async fetchOrphanWorktrees(
      projectPath: string,
    ): Promise<Array<{ path: string; branch: string; head: string; suggestedSourceBranch: string }>> {
      return apiFetch(`/api/git/orphan-worktrees?projectPath=${encodeURIComponent(projectPath)}`, {
        cache: 'no-store',
      })
    },

    refreshWorkspacesAfterCreation() {
      // Discard active-list snapshots taken before creation while allowing the archive load to finish.
      ++_workspacesInfoRequestToken
      return this.fetchWorkspaces()
    },

    async fetchWorkspaces() {
      const requestVersion = ++this.listRequestVersion
      const eventsAtStart = _workspaceEventVersion
      const lifecycleVersion = this.workspaceLifecycleVersion
      this.loading = true
      try {
        const data = await apiFetch<{ workspaces?: Workspace[] } | Workspace[]>('/api/workspaces')
        if (requestVersion !== this.listRequestVersion || lifecycleVersion !== this.workspaceLifecycleVersion) return
        const current = new Map(this.workspaces.map((workspace) => [workspace.id, workspace]))
        this.workspaces = (Array.isArray(data) ? data : (data.workspaces ?? [])).map((workspace) =>
          mergeWorkspaceRead(workspace, current.get(workspace.id), eventsAtStart),
        )
        useWebSocketStore().reconcileWorkspaceSubscriptions()
        this.listLoadError = null
        this.activeListLoadFailed = false
        this.listPollFailureStreak = 0
        // Finalize orphan sub-agents for workspaces that came back in a
        // terminal state. Covers the rare case where `session:ended` was
        // missed (WS reconnect, browser tab returning from sleep, etc.)
        // and sub-agents still marked `running` keep AgentBusyBanner visible.
        for (const ws of this.workspaces) {
          useAgentStreamStore().setCompacting(ws.id, ws.status === 'compacting')
          if (['completed', 'idle', 'error', 'quota'].includes(ws.status)) {
            this.finalizeRunningSubagents(ws.id)
          }
        }
      } catch (err) {
        if (requestVersion !== this.listRequestVersion || lifecycleVersion !== this.workspaceLifecycleVersion) return
        // A dead backend and an empty account used to render identically.
        // Recording the failure — without touching `this.workspaces` — is
        // what lets the sidebar say which one it is, without wiping out a
        // list that was already showing on screen.
        this.listLoadError = err instanceof Error ? err.message : String(err)
        this.activeListLoadFailed = true
        console.error('[workspace store] fetchWorkspaces failed:', err)
      } finally {
        if (requestVersion === this.listRequestVersion) this.loading = false
      }
    },

    /** Re-runs the loaders behind the sidebar's Retry button after a failed load. */
    async retryLoadWorkspaces() {
      await this.fetchWorkspaces()
      if (this.archivedLoaded) await this.fetchArchivedWorkspaces()
    },

    async fetchArchivedWorkspaces() {
      const requestVersion = ++this.archivedListRequestVersion
      const eventsAtStart = _workspaceEventVersion
      const lifecycleVersion = this.workspaceLifecycleVersion
      try {
        const workspaces = await apiFetch<Workspace[]>('/api/workspaces/archived')
        if (requestVersion !== this.archivedListRequestVersion || lifecycleVersion !== this.workspaceLifecycleVersion)
          return
        const current = new Map(this.archivedWorkspaces.map((workspace) => [workspace.id, workspace]))
        this.archivedWorkspaces = workspaces.map((workspace) =>
          mergeWorkspaceRead(workspace, current.get(workspace.id), eventsAtStart),
        )
        this.archivedLoaded = true
        // This loader used to post the banner and never lift it, so a failure
        // survived the backend coming back. It clears its own failure — but
        // never one the active list raised, which it knows nothing about.
        if (!this.activeListLoadFailed) this.listLoadError = null
      } catch (err) {
        if (requestVersion !== this.archivedListRequestVersion || lifecycleVersion !== this.workspaceLifecycleVersion)
          return
        this.listLoadError = err instanceof Error ? err.message : String(err)
        console.error('[workspace store] fetchArchivedWorkspaces failed:', err)
      }
    },

    async fetchWorkspaceDetails(id: string) {
      const lifecycleVersion = this.workspaceLifecycleVersions[id] ?? 0
      const requestVersion = (_workspaceDetailsRequestVersions.get(id) ?? 0) + 1
      _workspaceDetailsRequestVersions.set(id, requestVersion)
      const eventVersionAtStart = _workspaceEventVersion
      try {
        const data = await apiFetch<{ workspace?: Workspace; tasks?: Task[] } & Partial<Workspace>>(
          `/api/workspaces/${id}`,
        )

        // Guard against stale response: user may have switched workspace while
        // this request was in flight.
        if (this.selectedWorkspaceId !== id || _workspaceDetailsRequestVersions.get(id) !== requestVersion) return

        // Lifecycle changes invalidate workspace metadata, not the first load
        // of tasks and liveness (which may belong to an unrelated workspace).
        if (lifecycleVersion === (this.workspaceLifecycleVersions[id] ?? 0)) {
          const incoming = mergeWorkspaceRead(
            data.workspace ?? data,
            this.selectedWorkspace ?? undefined,
            eventVersionAtStart,
          )
          if (typeof incoming.status === 'string') {
            useAgentStreamStore().setCompacting(id, incoming.status === 'compacting')
          }

          // Update workspace in whichever list it lives in (active or archived).
          const idx = this.workspaces.findIndex((w) => w.id === id)
          if (idx >= 0) {
            this.workspaces[idx] = { ...this.workspaces[idx], ...incoming }
          } else {
            const aIdx = this.archivedWorkspaces.findIndex((w) => w.id === id)
            if (aIdx >= 0) {
              this.archivedWorkspaces[aIdx] = { ...this.archivedWorkspaces[aIdx], ...incoming }
            } else if (incoming?.archivedAt) {
              this.archivedWorkspaces.unshift(incoming as Workspace)
            }
          }
        }

        // Update tasks
        if (data.tasks) {
          this.tasks = data.tasks
        }

        // `GET /:id` already serializes the in-memory controller liveness —
        // consume it here so the AgentLivenessChip doesn't have to wait for
        // the next 30s `fetchWorkspacesInfo` poll to stop showing a false
        // "no process" warning right after a legitimate start/status flip.
        if ('agentLiveness' in data && !statusChangedSince(id, eventVersionAtStart)) {
          this.applyAgentLiveness(id, data.agentLiveness as AgentLiveness | null)
        }
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 404 &&
          this.selectedWorkspaceId === id &&
          _workspaceDetailsRequestVersions.get(id) === requestVersion &&
          lifecycleVersion === (this.workspaceLifecycleVersions[id] ?? 0)
        ) {
          this.workspaces = this.workspaces.filter((workspace) => workspace.id !== id)
          this.archivedWorkspaces = this.archivedWorkspaces.filter((workspace) => workspace.id !== id)
          return false
        }
        console.error('[workspace store] fetchWorkspaceDetails failed:', err)
      }
    },

    /** Pure merge of a single workspace's liveness into the map — sets the
     *  entry when a controller is reported, removes it otherwise so a
     *  stopped/never-started agent doesn't linger as a stale "running".
     *  Always marks the workspace as loaded: a `GET /:id` response that
     *  reaches here — with or without a controller — is a completed,
     *  server-authoritative confirmation for this one workspace. */
    applyAgentLiveness(workspaceId: string, liveness: AgentLiveness | null | undefined) {
      this.agentLivenessLoaded = { ...this.agentLivenessLoaded, [workspaceId]: true }
      if (liveness) {
        this.agentLiveness = { ...this.agentLiveness, [workspaceId]: liveness }
        return
      }
      if (workspaceId in this.agentLiveness) {
        const next = { ...this.agentLiveness }
        delete next[workspaceId]
        this.agentLiveness = next
      }
    },

    async createWorkspace(input: CreateWorkspaceInput, attachments: readonly File[] = []) {
      try {
        let body: string | FormData = JSON.stringify(input)
        if (attachments.length > 0) {
          body = new FormData()
          body.append('workspace', JSON.stringify(input))
          for (const attachment of attachments) body.append('attachments', attachment)
        }
        // Kept on raw fetch on purpose: this is the only call that reads the
        // X-Kobo-Branch-Adjusted / X-Kobo-Source-Fallback response headers,
        // which apiFetch deliberately does not expose. The error path below
        // already reads the server message, so F43 does not apply here.
        let res = await apiFetchResponse('/api/workspaces', {
          method: 'POST',
          ...(typeof body === 'string' ? { headers: { 'Content-Type': 'application/json' } } : {}),
          body,
        }).catch((err: unknown) => {
          // fetch reports every network failure as a TypeError.
          if (input.creationId && (err instanceof TypeError || err instanceof ApiTimeoutError)) return null
          throw err
        })
        // Never sent again: Kōbō may well be creating it.
        if (input.creationId && (!res || res.status === 502 || res.status === 504))
          res = (await awaitCreationOutcome(input.creationId, (progress) => this.setCreationProgress(progress))) ?? res
        if (!res) throw new CreationConnectionLostError('The connection dropped during the creation')
        if (!res.ok) {
          // The server destroys what it created when a creation step fails —
          // every step past `create-record`, not just a couple of them — so
          // there is nothing to push into the list, only an error to show. It
          // names the step that broke, and says what the rollback could not
          // reach (setup-script side effects outside the worktree).
          const body = (await res.json().catch(() => ({}))) as { error?: unknown; step?: unknown }
          const message = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`
          throw new WorkspaceActionError(message, typeof body.step === 'string' ? body.step : undefined)
        }
        // The server appends a `-<HASH>` suffix to the working branch (and
        // matching worktree path) when the requested name was already taken.
        // The header is the cheapest way to signal that without changing the
        // JSON shape — the resolved branch is already on the returned workspace.
        const branchAdjusted = res.headers.get('X-Kobo-Branch-Adjusted') === '1'
        const sourceFallback = res.headers.get('X-Kobo-Source-Fallback') === 'local'
        const data = await res.json()
        const workspace = data.workspace ?? data
        this.invalidateWorkspaceLifecycleReads(workspace.id)
        // Dedup against a concurrent fetchWorkspaces() that may have already
        // inserted this workspace: events emitted by the create flow (setup
        // output, autoloop:enabled, …) can race the POST response and trigger
        // a list refresh that beats the push by a few ms. Without this guard
        // the sidebar shows the same workspace twice until F5.
        const idx = this.workspaces.findIndex((w) => w.id === workspace.id)
        if (idx >= 0) {
          this.workspaces[idx] = workspace
        } else {
          this.workspaces.push(workspace)
        }
        // When created with autoLoop=true, the server flipped auto_loop=1 in DB
        // but the event broadcast lands before this client is subscribed.
        // Refresh states explicitly so the toggle reflects the new row.
        if (input.autoLoop) {
          void this.fetchAutoLoopStates()
        }
        ;(workspace as Workspace & { _branchAdjusted?: boolean })._branchAdjusted = branchAdjusted
        ;(workspace as Workspace & { _sourceFallback?: boolean })._sourceFallback = sourceFallback
        return workspace as Workspace
      } catch (err) {
        console.error('[workspace store] createWorkspace failed:', err)
        throw err
      }
    },

    /** Start now a workspace that waits for other tickets. The setup script may run first. */
    async startBlockedWorkspace(id: string) {
      await apiFetch(`/api/workspaces/${id}/start-blocked`, { method: 'POST', timeoutMs: 0 })
      await this.fetchWorkspaces()
    },

    async startWorkspace(id: string, prompt?: string, agentSessionId?: string, resume?: boolean) {
      try {
        await apiFetch(`/api/workspaces/${id}/start`, {
          method: 'POST',
          body: { prompt, agentSessionId, resume },
        })
        await this.fetchWorkspaces()
      } catch (err) {
        console.error('[workspace store] startWorkspace failed:', err)
        throw err
      }
    },

    async previewEngineHandoff(id: string, engine: string): Promise<string> {
      const res = await apiFetchResponse(`/api/workspaces/${id}/engine-handoff-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      return body.handoff as string
    },

    async switchEngine(
      id: string,
      input: {
        engine: string
        model: string
        reasoningEffort: string
        agentPermissionMode: 'plan' | 'bypass' | 'strict' | 'interactive'
        handoff: string
      },
    ): Promise<{ sessionId: string }> {
      const res = await apiFetchResponse(`/api/workspaces/${id}/switch-engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      const updated = body.workspace as Workspace
      const idx = this.workspaces.findIndex((workspace) => workspace.id === id)
      if (idx >= 0) this.workspaces[idx] = updated
      await this.fetchSessions(id, body.sessionId)
      return { sessionId: body.sessionId as string }
    },

    async stopWorkspace(id: string) {
      try {
        await apiFetchOk(`/api/workspaces/${id}/stop`, {
          method: 'POST',
        })
        await this.fetchWorkspaces()
      } catch (err) {
        console.error('[workspace store] stopWorkspace failed:', err)
        throw err
      }
    },

    async interruptAgent(id: string, options: { expectedSessionId?: string; disableAutoLoop?: boolean } = {}) {
      try {
        const res = await apiFetchResponseForStatus(`/api/workspaces/${id}/interrupt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options),
        })
        if (!res.ok) {
          const body: unknown = await res.json().catch(() => undefined)
          const errorBody =
            typeof body === 'object' && body !== null && !Array.isArray(body)
              ? (body as Record<string, unknown>)
              : undefined
          const message = typeof errorBody?.error === 'string' ? errorBody.error : `HTTP ${res.status}`
          const responseCode = errorBody?.code
          const code =
            (res.status === 409 && (responseCode === 'no_agent_running' || responseCode === 'session_not_active')) ||
            (res.status === 500 && responseCode === 'interrupt_failed')
              ? responseCode
              : undefined
          throw new WorkspaceActionError(message, code)
        }
      } catch (err) {
        console.error('[workspace store] interruptAgent failed:', err)
        throw err
      }
    },

    /**
     * Stop one running sub-agent (`subagentId`: its card id, task id or tool
     * call id) or, without id, every running sub-agent. The main turn keeps
     * running; cards update through the `subagent:progress` stopped events.
     */
    async stopSubagents(id: string, subagentId?: string): Promise<number> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}/subagents/stop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(subagentId === undefined ? {} : { id: subagentId }),
        })
        const body: unknown = await res.json().catch(() => undefined)
        const record =
          typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : undefined
        if (!res.ok) {
          const message = typeof record?.error === 'string' ? record.error : `HTTP ${res.status}`
          const code = typeof record?.code === 'string' ? record.code : undefined
          throw new WorkspaceActionError(message, code)
        }
        return typeof record?.stopped === 'number' ? record.stopped : 0
      } catch (err) {
        console.error('[workspace store] stopSubagents failed:', err)
        throw err
      }
    },

    async deleteWorkspace(
      id: string,
      options?: {
        deleteLocalBranch?: boolean
        deleteRemoteBranch?: boolean
        confirmationBranch?: string
        expectedArchivedAt?: string | null
        expectedSprintId?: string | null
        family?: WorkspaceFamilySnapshot
      },
    ): Promise<{ warnings: string[] }> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options ?? {}),
        })
        if (!res.ok) throw await apiResponseError(res)

        // Status 204 = clean. Status 200 = delete succeeded but with warnings
        // (e.g. worktree dir couldn't be removed due to Docker-owned files).
        let warnings: string[] = []
        if (res.status === 200) {
          const body = (await res.json().catch(() => ({}))) as { warnings?: string[] }
          warnings = Array.isArray(body.warnings) ? body.warnings : []
        }

        this.applyWorkspaceDeletion(id)
        this.clearWorkspaceLocalState(id)
        disposeTerminalEntry(id)
        if (this.selectedWorkspaceId === id) {
          this.selectedWorkspaceId = null
          this.tasks = []
        }

        return { warnings }
      } catch (err) {
        console.error('[workspace store] deleteWorkspace failed:', err)
        throw err
      }
    },

    // Bulk-delete every archived workspace in one request. The backend never
    // aborts mid-batch — only successfully deleted rows release local state.
    async deleteAllArchived(options?: {
      deleteLocalBranch?: boolean
      deleteRemoteBranch?: boolean
    }): Promise<{ deleted: number; warnings: string[]; ids: string[] }> {
      try {
        const res = await apiFetchResponse('/api/workspaces/archived', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options ?? {}),
        })
        if (!res.ok) throw await apiResponseError(res)

        const body = (await res.json().catch(() => ({}))) as {
          deleted?: number
          deletedIds?: string[]
          warnings?: string[]
        }
        const deleted = typeof body.deleted === 'number' ? body.deleted : 0
        const warnings = Array.isArray(body.warnings) ? body.warnings : []

        const deletedIds = new Set(Array.isArray(body.deletedIds) ? body.deletedIds : [])
        const ids = [...deletedIds]
        this.archivedWorkspaces = this.archivedWorkspaces.filter((workspace) => !deletedIds.has(workspace.id))
        for (const id of ids) {
          this.invalidateWorkspaceLifecycleReads(id)
          this.clearWorkspaceLocalState(id)
          disposeTerminalEntry(id)
          if (this.selectedWorkspaceId === id) {
            this.selectedWorkspaceId = null
            this.tasks = []
          }
        }

        return { deleted, warnings, ids }
      } catch (err) {
        console.error('[workspace store] deleteAllArchived failed:', err)
        throw err
      }
    },

    async deleteArchivedSnapshots(options: {
      snapshots: Array<{ id: string; archivedAt: string; sprintId: string | null }>
      deleteLocalBranch?: boolean
      deleteRemoteBranch?: boolean
    }): Promise<{ deleted: number; warnings: string[]; ids: string[] }> {
      const res = await apiFetchResponse('/api/workspaces/archived', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options),
      })
      if (!res.ok) throw await apiResponseError(res)
      const body = (await res.json()) as { deleted: number; warnings: string[]; deletedIds?: string[] }
      const requestedIds = new Set(options.snapshots.map((snapshot) => snapshot.id))
      const ids = Array.isArray(body.deletedIds)
        ? [...new Set(body.deletedIds.filter((id) => typeof id === 'string' && requestedIds.has(id)))]
        : []
      await Promise.all([this.fetchArchivedWorkspaces(), this.fetchWorkspaces()])
      for (const id of ids) {
        this.clearWorkspaceLocalState(id)
        disposeTerminalEntry(id)
        if (this.selectedWorkspaceId === id) {
          this.selectedWorkspaceId = null
          this.tasks = []
        }
      }
      return { ...body, ids }
    },

    async updateModel(id: string, model: string) {
      const ws = this.workspaces.find((workspace) => workspace.id === id)
      const resetEffort = ws?.engine === 'codex' && !codexEffortAllowed(model, ws.reasoningEffort)
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, ...(resetEffort && { reasoningEffort: 'auto' }) }),
        })
        if (!res.ok) throw await apiResponseError(res)
        const updated = (await res.json()) as Workspace
        const idx = this.workspaces.findIndex((w) => w.id === id)
        if (idx >= 0) this.workspaces[idx] = updated
      } catch (err) {
        console.error('[workspace store] updateModel failed:', err)
        throw err
      }
    },

    async updateWorkspaceDescription(id: string, description: string | null) {
      const idx = this.workspaces.findIndex((w) => w.id === id)
      if (idx < 0) throw new Error(`Workspace '${id}' not found in store`)
      const previous = this.workspaces[idx].description
      // Optimistic update.
      this.workspaces[idx] = { ...this.workspaces[idx], description }
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description }),
        })
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string }
          throw new Error(body.error ?? `HTTP ${res.status}`)
        }
        const updated = (await res.json()) as Workspace
        this.workspaces = this.workspaces.map((workspace) =>
          workspace.id === id ? { ...workspace, ...updated } : workspace,
        )
      } catch (err) {
        // Revert optimistic update.
        const cur = this.workspaces.findIndex((w) => w.id === id)
        if (cur >= 0 && this.workspaces[cur].description === description) {
          this.workspaces[cur] = { ...this.workspaces[cur], description: previous }
        }
        throw err
      }
    },

    async updateReasoningEffort(id: string, reasoningEffort: string) {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reasoningEffort }),
        })
        if (!res.ok) throw await apiResponseError(res)
        const updated = (await res.json()) as Workspace
        const idx = this.workspaces.findIndex((w) => w.id === id)
        if (idx >= 0) this.workspaces[idx] = updated
      } catch (err) {
        console.error('[workspace store] updateReasoningEffort failed:', err)
        throw err
      }
    },

    /** Shared by the actions that change the branch or the folder of a worktree. */
    async _checkoutRequest<T>(id: string, route: string, body?: Record<string, unknown>): Promise<T> {
      const res = await apiFetchResponse(`/api/workspaces/${id}/${route}`, {
        method: 'POST',
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new WorkspaceActionError(data?.error ?? `HTTP ${res.status}`, data?.code)
      return data as T
    },

    _applyCheckout(updated: Workspace) {
      const { workingBranch, sourceBranch, worktreePath } = updated
      this.updateWorkspaceFromEvent(updated.id, { workingBranch, sourceBranch, worktreePath })
    },

    /**
     * Rename the working branch (on origin too with `renameRemote`) and its folder when it follows
     * the branch name. Throws a WorkspaceActionError whose code the UI translates.
     */
    async renameWorkspaceBranch(id: string, newName: string, renameRemote = false): Promise<Workspace> {
      const updated = await this._checkoutRequest<Workspace>(id, 'rename-branch', { newName, renameRemote })
      this._applyCheckout(updated)
      return updated
    },

    /** Check out another branch, or create it from the source branch, and attach its open pull request. */
    async switchWorkspaceBranch(
      id: string,
      input: { branch: string; create: boolean; sourceBranch?: string },
    ): Promise<CheckoutResult> {
      const result = await this._checkoutRequest<CheckoutResult>(id, 'switch-branch', input)
      this._applyCheckout(result.workspace)
      return result
    },

    async moveWorkspaceWorktree(id: string, path: string): Promise<Workspace> {
      const updated = await this._checkoutRequest<Workspace>(id, 'move-worktree', { path })
      this._applyCheckout(updated)
      return updated
    },

    /** Put the recorded branch back in the worktree; `resyncWorkspaceBranch` does the opposite. */
    async restoreWorkspaceBranch(id: string): Promise<void> {
      this._applyCheckout((await this._checkoutRequest<CheckoutResult>(id, 'restore-branch')).workspace)
    },

    /**
     * Make Kōbō follow the branch and folder git really uses. Also called after the agent renames
     * the branch from within the chat (e.g. `git branch -m …`).
     */
    async resyncWorkspaceBranch(
      id: string,
    ): Promise<{ changed: boolean; workingBranch: string; worktreePath?: string }> {
      const body = await this._checkoutRequest<{ changed: boolean; workingBranch: string; worktreePath?: string }>(
        id,
        'resync-branch',
      )
      if (body.changed)
        this.updateWorkspaceFromEvent(id, {
          workingBranch: body.workingBranch,
          ...(body.worktreePath ? { worktreePath: body.worktreePath } : {}),
        })
      return body
    },

    async updateAgentPermissionMode(id: string, agentPermissionMode: 'plan' | 'bypass' | 'strict' | 'interactive') {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentPermissionMode }),
        })
        if (!res.ok) throw await apiResponseError(res)
        const updated = (await res.json()) as Workspace
        const idx = this.workspaces.findIndex((w) => w.id === id)
        if (idx >= 0) this.workspaces[idx] = updated
      } catch (err) {
        console.error('[workspace store] updateAgentPermissionMode failed:', err)
        throw err
      }
    },

    /**
     * Partial update: the backend merges it into the workspace snapshot. It
     * answers 409 `workspace-busy` while an agent controller or a lifecycle
     * operation is still around, because a running session already received
     * its preferences in a prompt that cannot be taken back.
     */
    async updateWorkflowPolicy(id: string, workflowPolicy: Partial<WorkflowPolicy>): Promise<void> {
      const res = await apiFetchResponse(`/api/workspaces/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workflowPolicy }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string }
        throw new WorkspaceActionError(body.error ?? `HTTP ${res.status}`, body.code)
      }
      const updated = (await res.json()) as Workspace
      const idx = this.workspaces.findIndex((w) => w.id === id)
      if (idx >= 0) this.workspaces[idx] = updated
    },

    async pushBranch(id: string, options: { force?: boolean } = {}): Promise<PushResult> {
      const res = await apiFetchResponse(`/api/workspaces/${id}/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: options.force === true }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Push failed' }))
        throw new WorkspaceActionError(err.error ?? 'Push failed', err.code, err.operation)
      }
      return parsePushResult(res)
    },

    /** `POST /force-push`: the `--force-with-lease` path offered after a source-branch change. */
    async forcePushBranch(id: string): Promise<PushResult> {
      const res = await apiFetchResponse(`/api/workspaces/${id}/force-push`, { method: 'POST' })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Push failed' }))
        throw new WorkspaceActionError(err.error ?? 'Push failed', err.code, err.operation)
      }
      return parsePushResult(res)
    },

    async fetchGitStats(
      id: string,
      opts: { freshFetch?: boolean | 'auto'; signal?: AbortSignal } = {},
    ): Promise<GitStats> {
      const lifecycleVersion = this.workspaceLifecycleVersions[id] ?? 0
      const refresh = opts.freshFetch === true ? '1' : opts.freshFetch
      const url = `/api/workspaces/${id}/git-stats${refresh ? `?freshFetch=${refresh}` : ''}`
      const stats = await apiFetch<GitStats>(url, { signal: opts.signal, timeoutMs: 60_000 })
      const cached = this.gitStatsCache[id]
      if (
        !opts.signal?.aborted &&
        lifecycleVersion === (this.workspaceLifecycleVersions[id] ?? 0) &&
        (!cached || (stats.computedAt ?? 0) >= (cached.computedAt ?? 0))
      )
        this.gitStatsCache[id] = stats
      return stats
    },

    async fetchBranchDivergence(
      id: string,
      opts: { limit?: number; signal?: AbortSignal } = {},
    ): Promise<{ ahead: BranchCommit[]; behind: Commit[]; sourceBranch: string; workingBranch: string }> {
      const limit = opts.limit ?? 50
      const url = `/api/workspaces/${id}/branch-divergence?limit=${limit}`
      const res = await apiFetchResponse(url, { signal: opts.signal })
      if (!res.ok) throw await apiResponseError(res)
      return (await res.json()) as {
        ahead: BranchCommit[]
        behind: Commit[]
        sourceBranch: string
        workingBranch: string
      }
    },

    async openPullRequest(id: string): Promise<OpenPrResult> {
      const res = await apiFetchResponse(`/api/workspaces/${id}/open-pr`, { method: 'POST' })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new WorkspaceActionError(data?.error ?? 'Open PR failed', data?.code)
      }
      return data as OpenPrResult
    },

    async archiveWorkspace(id: string, family?: WorkspaceFamilySnapshot) {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}/archive`, {
          method: 'POST',
          ...(family ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ family }) } : {}),
        })
        if (!res.ok) throw await apiResponseError(res)
        const updated = (await res.json()) as Workspace
        // Optimistic: move from active → archived locally.
        // activityFeeds[id] is intentionally preserved (archive is reversible).
        this.workspaces = this.workspaces.filter((w) => w.id !== id)
        if (this.archivedLoaded) {
          this.archivedWorkspaces = [updated, ...this.archivedWorkspaces.filter((w) => w.id !== id)]
        }
        if (this.selectedWorkspaceId === id) {
          this.selectedWorkspaceId = null
          this.tasks = []
        }
        return updated
      } catch (err) {
        console.error('[workspace store] archiveWorkspace failed:', err)
        throw err
      }
    },

    invalidateWorkspaceLifecycleReads(id?: string) {
      this.workspaceLifecycleVersion += 1
      if (id) this.workspaceLifecycleVersions[id] = (this.workspaceLifecycleVersions[id] ?? 0) + 1
    },

    applyWorkspaceDeletion(id: string) {
      this.invalidateWorkspaceLifecycleReads(id)
      this.workspaces = this.workspaces.filter((workspace) => workspace.id !== id)
      this.archivedWorkspaces = this.archivedWorkspaces.filter((workspace) => workspace.id !== id)
      for (const workspace of [...this.workspaces, ...this.archivedWorkspaces]) {
        if (workspace.parentWorkspaceId === id) {
          workspace.parentWorkspaceId = null
          this.invalidateWorkspaceLifecycleReads(workspace.id)
        }
      }
      // Deletion also invalidates a first archive read that has not set archivedLoaded yet.
      if (this.archivedLoaded || this.archivedListRequestVersion > 0) void this.fetchArchivedWorkspaces()
    },

    applyRestoredWorkspace(workspace: Workspace) {
      this.invalidateWorkspaceLifecycleReads(workspace.id)
      const index = this.workspaces.findIndex((w) => w.id === workspace.id)
      if (index === -1) this.workspaces.unshift(workspace)
      else this.workspaces[index] = workspace
      this.archivedWorkspaces = this.archivedWorkspaces.filter((w) => w.id !== workspace.id)
    },

    restoreWorktree(id: string): Promise<{ warnings: string[] }> {
      let pending = _worktreeRestorations.get(this)
      if (!pending) {
        pending = new Map()
        _worktreeRestorations.set(this, pending)
      }
      const existing = pending.get(id)
      if (existing) return existing
      const lifecycleVersion = this.workspaceLifecycleVersions[id] ?? 0
      this.restoringWorktreeIds.push(id)
      const request = (async () => {
        try {
          const res = await apiFetchResponse(`/api/workspaces/${id}/restore-worktree`, { method: 'POST' })
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as { code?: string; error?: string }
            throw new WorkspaceActionError(body.error ?? `HTTP ${res.status}`, body.code)
          }
          const { workspace, warnings } = (await res.json()) as { workspace: Workspace; warnings?: unknown }
          // The restored event may already have applied this response, followed
          // by a newer archive/purge/delete. Never undo that later operation.
          if (lifecycleVersion === (this.workspaceLifecycleVersions[id] ?? 0)) {
            this.applyRestoredWorkspace(workspace)
          }
          // An older server omits the field; never trust anything but an array of strings.
          return { warnings: Array.isArray(warnings) ? warnings.filter((w): w is string => typeof w === 'string') : [] }
        } finally {
          this.restoringWorktreeIds = this.restoringWorktreeIds.filter((wid) => wid !== id)
          pending.delete(id)
        }
      })()
      pending.set(id, request)
      return request
    },

    async unarchiveWorkspace(id: string) {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${id}/unarchive`, { method: 'POST' })
        if (!res.ok) {
          if (res.status === 409) {
            const body = (await res.json().catch(() => ({}))) as { error?: string }
            const err = new Error(body.error ?? 'worktree-purged') as Error & { code?: string }
            err.code = 'worktree-purged'
            throw err
          }
          throw await apiResponseError(res)
        }
        const updated = (await res.json()) as Workspace
        this.archivedWorkspaces = this.archivedWorkspaces.filter((w) => w.id !== id)
        this.workspaces = [updated, ...this.workspaces.filter((w) => w.id !== id)]
        return updated
      } catch (err) {
        console.error('[workspace store] unarchiveWorkspace failed:', err)
        throw err
      }
    },

    async createTask(workspaceId: string, title: string, isAcceptanceCriterion: boolean) {
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, isAcceptanceCriterion }),
        })
        await this.fetchWorkspaceDetails(workspaceId)
      } catch (err) {
        console.error('[workspace store] createTask failed:', err)
        throw err
      }
    },

    async updateTaskTitle(workspaceId: string, taskId: string, title: string) {
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title }),
        })
        await this.fetchWorkspaceDetails(workspaceId)
      } catch (err) {
        console.error('[workspace store] updateTaskTitle failed:', err)
        throw err
      }
    },

    async deleteTask(workspaceId: string, taskId: string) {
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/tasks/${taskId}`, {
          method: 'DELETE',
        })
        await this.fetchWorkspaceDetails(workspaceId)
      } catch (err) {
        console.error('[workspace store] deleteTask failed:', err)
        throw err
      }
    },

    cancelSessionReads(id?: string) {
      for (const [workspaceId, read] of sessionReads(this)) {
        if (id && id !== workspaceId) continue
        read.controller.abort()
        sessionReads(this).delete(workspaceId)
        delete this.loadingSessions[workspaceId]
      }
    },

    async selectWorkspace(id: string, sessionId?: string, read?: AbortController) {
      this.cancelSessionReads()
      this.selectedWorkspaceId = id
      this.selectedSessionId = null
      this.sessions = []
      this.tasks = []
      // Acknowledge the visit independently of loading session details.
      void this.markRead(id)
      const detailsLoaded = this.fetchWorkspaceDetails(id)
      void useParallelReviewStore()
        .fetchStatus(id)
        .catch(() => {})
      const sessionsLoaded = this.fetchSessions(id, sessionId, read)
      void this.fetchPendingQuotaBackoff(id)
      // Pre-fetch git stats so template expansion has them available immediately
      // when the user selects a template — without this, variables like
      // {commit_count}/{pr_url} would stay as literal placeholders until the
      // user opens the Git panel.
      this.fetchGitStats(id).catch(() => {
        // Silent: git stats are best-effort for templates. GitPanel.vue will
        // surface its own error if the user opens it later.
      })
      // Re-subscribe to replay events if the feed is empty (e.g. after unarchive)
      if (isWorkspacePane) {
        useWebSocketStore().reconcileWorkspaceSubscriptions()
      } else if (!this.activityFeeds[id]?.length) {
        useWebSocketStore().subscribe(id)
      }
      const [details] = await Promise.all([detailsLoaded, sessionsLoaded])
      return details
    },

    applySessionContextUsage(workspaceId: string, sessionId: string, sample: unknown) {
      if (!isSessionContextUsage(sample)) return
      this.contextUsageByWorkspace[workspaceId] ??= {}
      const sessions = this.contextUsageByWorkspace[workspaceId]!
      if ((sessions[sessionId]?.revision ?? 0) < sample.revision) sessions[sessionId] = sample
    },

    refreshSessions(workspaceId: string) {
      if (workspaceId !== this.selectedWorkspaceId) return
      const pending = sessionReads(this).get(workspaceId)
      if (pending && !pending.controller.signal.aborted) pending.stale = true
      else return this.fetchSessions(workspaceId)
    },

    hasPendingSessionNavigation(workspaceId: string) {
      const read = sessionReads(this).get(workspaceId)
      return !!read?.navigation && !read.controller.signal.aborted
    },

    async fetchSessions(workspaceId: string, target?: string | null | (() => string), navigation?: AbortController) {
      const reads = sessionReads(this)
      const pending = reads.get(workspaceId)
      // Refresh callers need the updated list, but must leave an explicit route in charge of selection.
      if (!navigation && typeof target !== 'string' && pending?.navigation && !pending.controller.signal.aborted) {
        pending.stale = true
        return new Promise<void>((resolve) => pending.waiters.push(resolve))
      }
      const selectionAtStart = this.selectedSessionId
      pending?.controller.abort()
      const controller = navigation ?? new AbortController()
      const read: SessionRead = { controller, navigation: !!navigation && !!target, stale: false, waiters: [] }
      if (read.navigation) this.sessionNavigationVersion++
      const navigationAtStart = this.sessionNavigationVersion
      reads.set(workspaceId, read)
      this.loadingSessions[workspaceId] = true
      delete this.sessionsErrors[workspaceId]
      try {
        // A live change invalidates the snapshot, but not the pending navigation.
        let sessions: AgentSession[] = []
        do {
          read.stale = false
          try {
            const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/sessions`, { signal: controller.signal })
            if (!res.ok) throw await apiResponseError(res)
            sessions = await res.json()
          } catch (err) {
            if (!read.stale || controller.signal.aborted) throw err
          }
        } while (read.stale)

        // Guard against stale response: user may have switched workspace while
        // this request was in flight.
        if (controller.signal.aborted || reads.get(workspaceId) !== read) return
        for (const session of sessions) {
          if (session.role === 'parallel-review') useParallelReviewStore().remember(workspaceId, session.id)
        }
        if (this.selectedWorkspaceId !== workspaceId) return

        for (const session of sessions) this.applySessionContextUsage(workspaceId, session.id, session.contextUsage)
        this.sessions = sessions

        // A review can return to its source while the session list is loading.
        const forceSelectId = typeof target === 'function' ? target() : target
        const selectionUnchanged =
          this.selectedSessionId === selectionAtStart && this.sessionNavigationVersion === navigationAtStart
        // A cancelled first transfer has history, but no conversation to restore.
        if (selectionUnchanged && forceSelectId === null) {
          this.selectSession(null)
          return
        }

        // When auto-loop starts a new session, force-switch to it.
        if (selectionUnchanged && forceSelectId && this.sessions.some((s) => s.id === forceSelectId)) {
          this.selectSession(forceSelectId)
          return
        }

        // Auto-select only if no session is currently selected (or current selection is stale)
        const currentStillExists = this.selectedSessionId && this.sessions.some((s) => s.id === this.selectedSessionId)
        if (!currentStillExists) {
          const persisted = localStorage.getItem(`kobo:session:${workspaceId}`)
          const selectable = this.sessions.filter((session) => (session.activationOrder ?? 0) >= 0)
          const found = persisted ? selectable.find((s) => s.id === persisted) : null
          this.selectSession(found?.id ?? getCurrentSession(selectable)?.id ?? null)
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return
        if (reads.get(workspaceId) === read)
          this.sessionsErrors[workspaceId] = err instanceof Error ? err.message : String(err)
        console.error('[workspace store] fetchSessions failed:', err)
      } finally {
        if (reads.get(workspaceId) === read) {
          reads.delete(workspaceId)
          delete this.loadingSessions[workspaceId]
        }
        for (const resolve of read.waiters) resolve()
      }
    },

    selectSession(id: string | null) {
      if (this.selectedSessionId !== id) this.sessionNavigationVersion++
      this.selectedSessionId = id
      if (this.selectedWorkspaceId) {
        const key = `kobo:session:${this.selectedWorkspaceId}`
        if (id === null) localStorage.removeItem(key)
        else localStorage.setItem(key, id)
      }
    },

    async createSession(workspaceId: string) {
      const selectionAtStart = this.selectedSessionId
      const navigationAtStart = this.sessionNavigationVersion
      try {
        const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/sessions`, { method: 'POST' })
        if (!res.ok) {
          const body = await res.json().catch(() => ({}))
          throw new Error(body.error ?? `HTTP ${res.status}`)
        }
        const session: AgentSession = await res.json()
        if (this.selectedWorkspaceId === workspaceId) {
          if (this.loadingSessions[workspaceId]) this.refreshSessions(workspaceId)
          if (!this.sessions.some((item) => item.id === session.id)) this.sessions.unshift(session)
          if (this.selectedSessionId === selectionAtStart && this.sessionNavigationVersion === navigationAtStart)
            this.selectSession(session.id)
        }
        return session
      } catch (err) {
        console.error('[workspace store] createSession failed:', err)
        throw err
      }
    },

    async renameWorkspace(workspaceId: string, name: string) {
      const res = await apiFetchResponse(`/api/workspaces/${workspaceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const updated = (await res.json()) as Workspace
      const idx = this.workspaces.findIndex((w) => w.id === workspaceId)
      if (idx >= 0) {
        this.workspaces[idx] = { ...this.workspaces[idx], ...updated }
      }
      const aidx = this.archivedWorkspaces.findIndex((w) => w.id === workspaceId)
      if (aidx >= 0) {
        this.archivedWorkspaces[aidx] = { ...this.archivedWorkspaces[aidx], ...updated }
      }
    },

    async renameSession(workspaceId: string, sessionId: string, name: string) {
      const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      // The backend confirmed the rename (200). Update local state optimistically:
      // parse the response body, but fall back to the user-supplied name if the
      // body can't be parsed so the UI still reflects the committed change.
      const updated = (await res.json().catch(() => null)) as AgentSession | null
      const session = this.sessions.find((s) => s.id === sessionId)
      if (session) session.name = updated?.name ?? name
    },

    async deleteSession(workspaceId: string, sessionId: string): Promise<void> {
      const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/sessions/${sessionId}`, { method: 'DELETE' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      if (this.contextUsageByWorkspace[workspaceId]) delete this.contextUsageByWorkspace[workspaceId]![sessionId]
      const updated = body.workspace as Workspace | undefined
      if (updated) {
        const idx = this.workspaces.findIndex((workspace) => workspace.id === workspaceId)
        if (idx >= 0) this.workspaces[idx] = updated
      }
      if (this.selectedWorkspaceId === workspaceId) await this.fetchSessions(workspaceId)
    },

    retainActivityHistory(workspaceId: string): () => void {
      let readers = activityHistoryReaders.get(this)
      if (!readers) {
        readers = new Map()
        activityHistoryReaders.set(this, readers)
      }
      readers.set(workspaceId, (readers.get(workspaceId) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const remaining = (readers.get(workspaceId) ?? 1) - 1
        if (remaining > 0) readers.set(workspaceId, remaining)
        else {
          readers.delete(workspaceId)
          // History is inserted after live items; retain the newest messages when leaving it.
          this.activityFeeds[workspaceId]?.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
          this.trimActivityHistory(workspaceId)
        }
      }
    },

    trimActivityHistory(workspaceId: string) {
      if (activityHistoryReaders.get(this)?.has(workspaceId)) return
      const feed = this.activityFeeds[workspaceId]
      if (!feed || feed.length <= MAX_FEED_ITEMS) return
      const removed = feed.splice(0, feed.length - MAX_FEED_ITEMS)
      const idSet = this.activityFeedIds[workspaceId]
      for (const item of removed) idSet?.delete(item.id)
    },

    addActivityItem(workspaceId: string, item: ActivityItem) {
      if (!this.activityFeeds[workspaceId]) {
        this.activityFeeds[workspaceId] = []
      }
      if (!this.activityFeedIds[workspaceId]) {
        this.activityFeedIds[workspaceId] = new Set()
      }
      if (!this.activityCounts[workspaceId]) {
        this.activityCounts[workspaceId] = { toolUses: 0, agentMessages: 0, userMessages: 0, errors: 0 }
      }
      // Replays and script logs are not new agent replies.
      if (this.activityFeedIds[workspaceId].has(item.id)) return
      if (!item.meta?.sender || item.meta.sender === 'agent') {
        for (const existing of this.activityFeeds[workspaceId]) {
          if (existing.meta?.pending && (!item.sessionId || existing.sessionId === item.sessionId)) {
            existing.meta.pending = false
          }
        }
      }
      // Avoid duplicates (sync replay) — O(1) via Set
      if (!this.activityFeedIds[workspaceId].has(item.id)) {
        this.activityFeedIds[workspaceId].add(item.id)
        this.activityFeeds[workspaceId].push(item)
        // Increment activity counters
        const counts = this.activityCounts[workspaceId]
        if (item.type === 'tool_use') counts.toolUses++
        else if (item.type === 'error') counts.errors++
        if (item.meta?.sender === 'user') counts.userMessages++
        else if (item.type === 'text' && item.meta?.sender !== 'system-prompt') counts.agentMessages++
      }
      // Cap feed size to prevent unbounded memory growth
      this.trimActivityHistory(workspaceId)
    },

    removeActivityItem(workspaceId: string, itemId: string) {
      const feed = this.activityFeeds[workspaceId]
      const idSet = this.activityFeedIds[workspaceId]
      if (!feed || !idSet) return
      const idx = feed.findIndex((i) => i.id === itemId)
      if (idx < 0) return
      const [removed] = feed.splice(idx, 1)
      idSet.delete(itemId)
      // Revert activity counters
      const counts = this.activityCounts[workspaceId]
      if (counts && removed) {
        if (removed.type === 'tool_use') counts.toolUses = Math.max(0, counts.toolUses - 1)
        else if (removed.type === 'error') counts.errors = Math.max(0, counts.errors - 1)
        if (removed.meta?.sender === 'user') counts.userMessages = Math.max(0, counts.userMessages - 1)
        else if (removed.type === 'text' && removed.meta?.sender !== 'system-prompt')
          counts.agentMessages = Math.max(0, counts.agentMessages - 1)
      }
    },

    clearActivityFeed(workspaceId?: string) {
      if (workspaceId) {
        delete this.activityFeeds[workspaceId]
        delete this.activityFeedIds[workspaceId]
        delete this.activityCounts[workspaceId]
      } else {
        this.activityFeeds = {}
        this.activityFeedIds = {}
        this.activityCounts = {}
      }
    },

    applyUsageSnapshot(payload: { providerId: ProviderId; snapshot: UsageSnapshot }) {
      this.providerUsage[payload.providerId] = payload.snapshot
    },

    async requestUsageRefresh(providerId: ProviderId): Promise<void> {
      try {
        await apiFetchOk(`/api/usage/${providerId}/refresh`, { method: 'POST' })
        // Server broadcasts the result via WS — nothing else to do.
      } catch (err) {
        console.error('[workspace store] requestUsageRefresh failed:', err)
      }
    },

    triggerGitRefresh() {
      this.gitRefreshTrigger++
      this.schedulePrSnapshotsRefresh()
    },

    /**
     * Trailing-edge debounce for `fetchPrSnapshots`. `triggerGitRefresh` fires
     * on every git-matching Bash tool:call, which can be many per minute
     * (`git status` loops, etc.). A single pr-snapshots refetch per burst is
     * enough — the backend snapshot is updated only every 30 s by the
     * pr-watcher poll anyway.
     */
    schedulePrSnapshotsRefresh() {
      if (_prSnapshotsDebounceTimer !== null) clearTimeout(_prSnapshotsDebounceTimer)
      _prSnapshotsDebounceTimer = setTimeout(() => {
        _prSnapshotsDebounceTimer = null
        void this.fetchPrSnapshots()
      }, PR_SNAPSHOTS_DEBOUNCE_MS)
    },

    async fetchPrSnapshots(): Promise<void> {
      const requestToken = ++_prSnapshotsRequestToken
      const versionsAtStart = new Map(_prSnapshotVersions)
      try {
        const res = await apiFetchResponse('/api/workspaces/pr-states', { cache: 'no-store' })
        if (!res.ok) return
        const data = (await res.json()) as Record<string, PrSnapshot>
        if (requestToken !== _prSnapshotsRequestToken) return
        this.prSnapshots = mergePrSnapshots(data, this.prSnapshots, versionsAtStart)
      } catch (err) {
        console.error('[workspace-store] fetchPrSnapshots failed:', err)
      }
    },

    /**
     * Bulk 30s refresh — pulls `/api/workspaces/info` (server-cached, cheap)
     * and updates the workspace list, PR snapshots and git-stats cache in one
     * shot so every non-archived workspace stays ≤30s fresh.
     */
    async fetchWorkspacesInfo(): Promise<void> {
      const lifecycleVersion = this.workspaceLifecycleVersion
      // Overlapping polls (a slow prior request still in flight when the
      // next 30s tick fires) can resolve out of order. Only the response
      // to the MOST RECENTLY issued request is allowed to write state —
      // otherwise a late-arriving stale response can revert workspaces/
      // prSnapshots that a WebSocket event already brought up to date.
      const requestToken = ++_workspacesInfoRequestToken
      const eventVersionAtStart = _workspaceEventVersion
      const prVersionsAtStart = new Map(_prSnapshotVersions)
      const pendingAtStart = new Map(_pendingInputVersions)
      try {
        const data = await apiFetch<{
          workspaces: Workspace[]
          prSnapshots: Record<string, PrSnapshot>
          gitStats: Record<string, GitStats>
          agentLiveness?: Record<string, AgentLiveness>
          pendingInputs?: Record<string, PendingItem[]>
        }>('/api/workspaces/info', { cache: 'no-store' })
        // The backend answered: that is true whether or not this particular
        // response is still the freshest one, so lift the banner before the
        // staleness check below.
        this.listPollFailureStreak = 0
        this.activeListLoadFailed = false
        this.listLoadError = null
        if (requestToken !== _workspacesInfoRequestToken || lifecycleVersion !== this.workspaceLifecycleVersion) return
        if (data.pendingInputs) {
          for (const workspace of data.workspaces) {
            if ((_pendingInputVersions.get(workspace.id) ?? 0) !== (pendingAtStart.get(workspace.id) ?? 0)) continue
            const current = this.pendingQueue[workspace.id] ?? []
            const byId = new Map(current.map((item) => [`${item.agentSessionId}:${item.toolCallId}`, item]))
            // Question forms reset when their input changes. Reuse unchanged
            // items so polling does not erase an answer still being written.
            const incoming = (data.pendingInputs[workspace.id] ?? []).map((item) => {
              const previous = byId.get(`${item.agentSessionId}:${item.toolCallId}`)
              return previous && is.deepEqual(previous, item) ? previous : item
            })
            if (incoming.length === current.length && incoming.every((item, index) => item === current[index])) continue
            this.clearAllPending(workspace.id)
            for (const item of incoming) this.enqueuePending(workspace.id, item)
          }
        }
        // Absence confirms a stopped controller unless a newer status event
        // invalidated this poll and possibly triggered a more recent detail read.
        const liveness = data.agentLiveness ?? {}
        const loadedFromInfo = { ...this.agentLivenessLoaded }
        for (const { id } of data.workspaces) {
          if (statusChangedSince(id, eventVersionAtStart)) {
            if (this.agentLiveness[id]) liveness[id] = this.agentLiveness[id]
            else delete liveness[id]
          } else loadedFromInfo[id] = true
        }
        this.agentLiveness = liveness
        this.agentLivenessLoaded = loadedFromInfo
        const currentById = new Map(this.workspaces.map((workspace) => [workspace.id, workspace]))
        this.workspaces = data.workspaces.map((incoming) =>
          mergeWorkspaceRead(incoming, currentById.get(incoming.id), eventVersionAtStart),
        )
        for (const ws of this.workspaces) {
          useAgentStreamStore().setCompacting(ws.id, ws.status === 'compacting')
          if (['completed', 'idle', 'error', 'quota'].includes(ws.status)) {
            this.finalizeRunningSubagents(ws.id)
          }
        }
        this.prSnapshots = mergePrSnapshots(data.prSnapshots, this.prSnapshots, prVersionsAtStart)
        // Monotonic merge: the server's git-stats cache (lastKnownGitStats) lags
        // up to one pr-watcher tick (~30s) behind a just-completed git op, so a
        // freshly fetched on-demand snapshot can be newer than what this poll
        // carries. Never replace fresher local stats with an older poll snapshot
        // — otherwise the GitPanel reverts to the pre-op state until the user
        // hits refresh. Entries without `computedAt` are treated as oldest.
        const mergedStats = { ...this.gitStatsCache }
        for (const [wsId, incoming] of Object.entries(data.gitStats)) {
          const existing = mergedStats[wsId]
          if (!existing || (incoming.computedAt ?? 0) >= (existing.computedAt ?? 0)) {
            mergedStats[wsId] = incoming
          }
        }
        this.gitStatsCache = mergedStats
      } catch (err) {
        console.error('[workspace-store] fetchWorkspacesInfo failed:', err)
        // A backend that dies AFTER the initial load is the dominant real
        // case — the user leaves the tab open. The poll used to swallow that
        // entirely, leaving a list that looked live but was frozen. Record
        // the failure, and never touch `this.workspaces`: an error must not
        // wipe data that is still valid on screen.
        this.listPollFailureStreak += 1
        if (this.listPollFailureStreak >= 2) {
          this.activeListLoadFailed = true
          this.listLoadError = err instanceof Error ? err.message : String(err)
        }
      }
    },

    async refreshPrSnapshot(workspaceId: string): Promise<PrSnapshot | null> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/pr-snapshot/refresh/${workspaceId}`, { method: 'POST' })
        if (res.status === 404) {
          const next = { ...this.prSnapshots }
          delete next[workspaceId]
          this.prSnapshots = next
          markPrSnapshotChanged(workspaceId)
          return null
        }
        if (!res.ok) {
          console.error('[workspace-store] refreshPrSnapshot non-OK:', res.status)
          return null
        }
        const data = (await res.json()) as { snapshot: PrSnapshot }
        this.prSnapshots = { ...this.prSnapshots, [workspaceId]: data.snapshot }
        markPrSnapshotChanged(workspaceId)
        return data.snapshot
      } catch (err) {
        console.error('[workspace-store] refreshPrSnapshot failed:', err)
        return null
      }
    },

    async fetchAutoLoopStates(): Promise<void> {
      const version = ++this.autoLoopSnapshotVersion
      const reviews = useAutoLoopReviewStore()
      const reviewSnapshots = { ...reviews.finalReviews }
      try {
        const res = await apiFetchResponse('/api/workspaces/auto-loop-states', { cache: 'no-store' })
        if (!res.ok) return
        const data = (await res.json()) as Record<string, AutoLoopStatus>
        if (version === this.autoLoopSnapshotVersion) {
          for (const [id, status] of Object.entries(data)) {
            // Keep newer review events without discarding the rest of this snapshot.
            if (reviews.finalReviews[id] !== reviewSnapshots[id] && reviews.finalReviews[id])
              status.finalReview = reviews.finalReviews[id]
          }
          this.autoLoopStates = data
        }
      } catch (err) {
        console.error('[workspace-store] fetchAutoLoopStates failed:', err)
      }
    },

    async fetchAutoLoopMessages(id: string): Promise<void> {
      const version = (this.autoLoopMessageVersions[id] ?? 0) + 1
      this.autoLoopMessageVersions[id] = version
      const response = await apiFetchResponse(`/api/workspaces/${id}/auto-loop/messages`, { cache: 'no-store' })
      if (response.ok) {
        const messages = await response.json()
        if (this.autoLoopMessageVersions[id] === version) this.autoLoopMessages[id] = messages
      }
    },

    async queueAutoLoopMessage(id: string, content: string): Promise<void> {
      let delivery = this.autoLoopMessageKeys[id]
      if (!delivery || delivery.content !== content) {
        const key = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join('-')
        delivery = { content, id: key }
        this.autoLoopMessageKeys[id] = delivery
      }
      const response = await apiFetchResponseForStatus(`/api/workspaces/${id}/auto-loop/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, clientMessageId: delivery.id }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        throw new Error(body.error ?? `HTTP ${response.status}`)
      }
      delete this.autoLoopMessageKeys[id]
      // Delivery is already acknowledged: a failed list refresh must not restore a sent draft.
      await this.fetchAutoLoopMessages(id).catch(() => {})
    },

    async resolveAutoLoopMessage(
      id: string,
      messageId: number,
      action: 'cancel' | 'acknowledge' | 'retry',
    ): Promise<void> {
      const response = await apiFetchResponseForStatus(`/api/workspaces/${id}/auto-loop/messages/${messageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        throw new Error(body.error ?? `HTTP ${response.status}`)
      }
      await this.fetchAutoLoopMessages(id)
    },

    async enableAutoLoop(id: string): Promise<void> {
      const res = await apiFetchResponseForStatus(`/api/workspaces/${id}/auto-loop`, { method: 'POST' })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`)
      }
      await this.fetchAutoLoopStates()
    },

    async disableAutoLoop(id: string): Promise<void> {
      const res = await apiFetchResponseForStatus(`/api/workspaces/${id}/auto-loop`, { method: 'DELETE' })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`)
      }
      await this.fetchAutoLoopStates()
    },

    async forceAutoLoopReady(id: string): Promise<void> {
      await apiFetchOk(`/api/workspaces/${id}/auto-loop-ready`, { method: 'POST' })
      await this.fetchAutoLoopStates()
    },

    setAutoLoopState(id: string, state: AutoLoopStatus): void {
      this.autoLoopStates[id] = state
    },

    clearAutoLoopState(id: string): void {
      delete this.autoLoopStates[id]
      delete this.autoLoopMessages[id]
      delete this.autoLoopMessageKeys[id]
    },

    async fetchCrons(workspaceId: string): Promise<void> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/crons`)
        if (!res.ok) return
        const body = (await res.json()) as { crons: PendingCron[] }
        this.crons[workspaceId] = body.crons
      } catch (err) {
        console.error('[workspace-store] fetchCrons failed:', err)
      }
    },

    async cancelCron(workspaceId: string, cronId: string): Promise<void> {
      const prev = this.crons[workspaceId] ?? []
      this.crons[workspaceId] = prev.filter((c) => c.id !== cronId)
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/crons/${cronId}`, { method: 'DELETE' })
      } catch (err) {
        this.crons[workspaceId] = prev
        throw err
      }
    },

    async createCron(
      workspaceId: string,
      input: { expression: string; prompt: string; label?: string; mode: 'fresh' | 'resume'; oneShot: boolean },
    ): Promise<void> {
      const res = await apiFetchResponseForStatus(`/api/workspaces/${workspaceId}/crons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      await this.fetchCrons(workspaceId)
    },

    async scheduleManualWakeup(
      workspaceId: string,
      input: { delaySeconds: number; prompt: string; mode: 'fresh' | 'resume' },
    ): Promise<void> {
      const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/pending-wakeup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(body.error ?? `HTTP ${res.status}`)
      }
      const data = (await res.json()) as { ok: boolean; pending: PendingWakeup | null }
      if (data.pending) this.pendingWakeups[workspaceId] = data.pending
    },

    async fetchPendingWakeup(workspaceId: string): Promise<void> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/pending-wakeup`, { cache: 'no-store' })
        if (!res.ok) return
        const data = (await res.json()) as PendingWakeup | null
        if (data) this.pendingWakeups[workspaceId] = data
        else delete this.pendingWakeups[workspaceId]
      } catch (err) {
        console.error('[workspace-store] fetchPendingWakeup failed:', err)
      }
    },

    setPendingWakeup(workspaceId: string, wakeup: PendingWakeup): void {
      this.pendingWakeups[workspaceId] = wakeup
    },

    clearPendingWakeup(workspaceId: string): void {
      delete this.pendingWakeups[workspaceId]
    },

    async cancelPendingWakeup(workspaceId: string): Promise<void> {
      // Optimistic local clear — the `wakeup:cancelled` WS event will do the
      // same a moment later, but clearing now gives instant feedback. If the
      // DELETE fails (network, 500, etc.), re-fetch to restore the truth so
      // the banner doesn't lie about what the backend will actually do.
      const previous = this.pendingWakeups[workspaceId]
      delete this.pendingWakeups[workspaceId]
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/pending-wakeup`, { method: 'DELETE' })
      } catch (err) {
        console.error('[workspace-store] cancelPendingWakeup failed:', err)
        if (previous) {
          // Unconfirmed: the wakeup may still fire, so the banner comes back.
          // The re-fetch then drops it only if the server says it is gone.
          this.pendingWakeups[workspaceId] = previous
          await this.fetchPendingWakeup(workspaceId)
        }
        throw err
      }
    },

    async fetchPendingQuotaBackoff(workspaceId: string): Promise<void> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/quota-backoff`, { cache: 'no-store' })
        if (!res.ok) return
        const data = (await res.json()) as {
          targetAt: string
          resetsAt: string | null
          source: string
          reason?: string
        } | null
        if (data) {
          this.pendingQuotaBackoffs[workspaceId] = {
            ...data,
            reason: data.reason === 'transient' ? 'transient' : 'quota',
          }
        } else {
          delete this.pendingQuotaBackoffs[workspaceId]
        }
      } catch (err) {
        console.error('[workspace-store] fetchPendingQuotaBackoff failed:', err)
      }
    },

    setPendingQuotaBackoff(
      workspaceId: string,
      payload: { targetAt: string; resetsAt: string | null; source: string; reason: string },
    ): void {
      this.pendingQuotaBackoffs[workspaceId] = payload
    },

    clearPendingQuotaBackoff(workspaceId: string): void {
      delete this.pendingQuotaBackoffs[workspaceId]
    },

    async cancelQuotaBackoff(workspaceId: string): Promise<void> {
      const previous = this.pendingQuotaBackoffs[workspaceId]
      delete this.pendingQuotaBackoffs[workspaceId]
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/quota-backoff`, { method: 'DELETE' })
      } catch (err) {
        console.error('[workspace-store] cancelQuotaBackoff failed:', err)
        if (previous) {
          this.pendingQuotaBackoffs[workspaceId] = previous
          await this.fetchPendingQuotaBackoff(workspaceId)
        }
        throw err
      }
    },

    async resumeQuotaBackoffNow(workspaceId: string): Promise<void> {
      // A quota backoff cuts an active session's turn short mid-conversation.
      // Resuming it must behave like continuing an ended session from chat
      // (see ChatInput.vue's 'completed' | 'error' branch): reuse the same
      // engine session via `resume: true` instead of silently discarding its
      // context for a brand new one with a generic "continue" prompt.
      await this.fetchSessions(workspaceId)
      const mostRecent = getCurrentSession(this.sessions)
      if (mostRecent && (mostRecent.status === 'completed' || mostRecent.status === 'error')) {
        await this.startWorkspace(workspaceId, undefined, mostRecent.id, true)
      } else {
        await this.startWorkspace(workspaceId)
      }
    },

    /** Append an item to the pending queue for a workspace. */
    enqueuePending(workspaceId: string, item: PendingItem): void {
      _pendingInputVersions.set(workspaceId, (_pendingInputVersions.get(workspaceId) ?? 0) + 1)
      const arr = this.pendingQueue[workspaceId] ?? []
      // Dedup within the producing session — a `session:user-input-requested` event can land
      // twice (live arrival + replay before purge succeeded); without this
      // guard the panel would surface back-to-back for the same callback.
      if (
        arr.some(
          (existing) => existing.toolCallId === item.toolCallId && existing.agentSessionId === item.agentSessionId,
        )
      )
        return
      arr.push(item)
      this.pendingQueue[workspaceId] = arr
      if (item.kind === 'question') {
        this.pendingDeferred[workspaceId] = {
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          input: item.input,
          agentSessionId: item.agentSessionId,
        }
      }
    },

    /** Peek a session request; implicit callers retain the primary queue. */
    peekPending(workspaceId: string, sessionId?: string | null): PendingItem | undefined {
      return this.pendingQueue[workspaceId]?.find(
        (item) =>
          (!sessionId && !this.isParallelReviewSession(workspaceId, item.agentSessionId)) ||
          item.agentSessionId === sessionId ||
          (!item.agentSessionId && !this.isParallelReviewSession(workspaceId, sessionId)),
      )
    },

    /** Remove and return the head of the queue. */
    dequeuePending(workspaceId: string, toolCallId?: string, sessionId?: string | null): PendingItem | undefined {
      _pendingInputVersions.set(workspaceId, (_pendingInputVersions.get(workspaceId) ?? 0) + 1)
      const arr = this.pendingQueue[workspaceId]
      if (!arr || arr.length === 0) return undefined
      const index = toolCallId
        ? arr.findIndex((item) => item.toolCallId === toolCallId && item.agentSessionId === (sessionId ?? null))
        : 0
      if (index < 0) return undefined
      const [head] = arr.splice(index, 1)
      if (arr.length === 0) delete this.pendingQueue[workspaceId]
      // Mirror the legacy single-entry map for any caller still reading it.
      const newHead = this.pendingQueue[workspaceId]?.[0]
      if (newHead && newHead.kind === 'question') {
        this.pendingDeferred[workspaceId] = {
          toolCallId: newHead.toolCallId,
          toolName: newHead.toolName,
          input: newHead.input,
          agentSessionId: newHead.agentSessionId,
        }
      } else {
        delete this.pendingDeferred[workspaceId]
      }
      return head
    },

    /**
     * Drop every pending item owned by `agentSessionId`. Pass `null` to
     * leave the queue untouched (mirrors the original safety behaviour
     * where unscoped clears were opt-in).
     */
    clearPendingForSession(workspaceId: string, agentSessionId: string | null): void {
      _pendingInputVersions.set(workspaceId, (_pendingInputVersions.get(workspaceId) ?? 0) + 1)
      if (agentSessionId === null) return
      const arr = this.pendingQueue[workspaceId]
      if (!arr) return
      const filtered = arr.filter((it) => it.agentSessionId !== agentSessionId)
      if (filtered.length === 0) delete this.pendingQueue[workspaceId]
      else this.pendingQueue[workspaceId] = filtered
      // Sync legacy map.
      const cur = this.pendingDeferred[workspaceId]
      if (cur && cur.agentSessionId === agentSessionId) {
        delete this.pendingDeferred[workspaceId]
      }
    },

    /** Wipe the whole queue for a workspace (e.g. user explicit stop). */
    clearAllPending(workspaceId: string): void {
      _pendingInputVersions.set(workspaceId, (_pendingInputVersions.get(workspaceId) ?? 0) + 1)
      delete this.pendingQueue[workspaceId]
      delete this.pendingDeferred[workspaceId]
    },

    /** @deprecated use `enqueuePending` with `kind: 'question'`. */
    setPendingDeferred(workspaceId: string, payload: PendingDeferredToolUse): void {
      this.enqueuePending(workspaceId, {
        kind: 'question',
        agentSessionId: payload.agentSessionId,
        toolCallId: payload.toolCallId,
        toolName: payload.toolName,
        input: payload.input,
      })
    },

    /** @deprecated use `clearPendingForSession` / `clearAllPending` instead. */
    clearPendingDeferred(workspaceId: string, onlyIfSession: string | null = null): void {
      if (onlyIfSession === null) {
        this.clearAllPending(workspaceId)
        return
      }
      this.clearPendingForSession(workspaceId, onlyIfSession)
    },

    /** @deprecated use `peekPending` instead — returns the head only if it is a question. */
    getPendingDeferred(workspaceId: string): PendingDeferredToolUse | undefined {
      const head = this.peekPending(workspaceId)
      if (head?.kind !== 'question') return undefined
      return {
        toolCallId: head.toolCallId,
        toolName: head.toolName,
        input: head.input,
        agentSessionId: head.agentSessionId,
      }
    },

    /** Submit answers for a deferred AskUserQuestion. Dequeues optimistically on success. */
    async submitDeferredAnswer(
      workspaceId: string,
      answers: Record<string, string>,
      toolCallId?: string,
      awaitingFreeForm?: boolean,
      response?: string,
      selections?: Record<string, string[]>,
      sessionId?: string | null,
    ): Promise<void> {
      if (sessionId === undefined)
        sessionId = this.pendingQueue[workspaceId]?.find(
          (item) =>
            (!toolCallId || item.toolCallId === toolCallId) &&
            !this.isParallelReviewSession(workspaceId, item.agentSessionId),
        )?.agentSessionId
      toolCallId ??= this.peekPending(workspaceId, sessionId)?.toolCallId
      const question = this.pendingQueue[workspaceId]?.find(
        (item) => item.kind === 'question' && item.toolCallId === toolCallId && item.agentSessionId === sessionId,
      )
      const res = await apiFetchResponseForStatus(`/api/workspaces/${workspaceId}/deferred-tool-use/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          answers,
          toolCallId,
          awaitingFreeForm,
          response,
          selections,
          sessionId: sessionId ?? undefined,
        }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        const message = body.error ?? `HTTP ${res.status}`
        if (
          /no deferred tool use pending|no agent running|no active engine process|no pending callback|question session .*no longer active/i.test(
            message,
          )
        ) {
          // A closed callback cannot receive this answer. Keep non-secret replies editable for an explicit resend.
          if (question?.kind === 'question' && !this.isParallelReviewSession(workspaceId, sessionId ?? null)) {
            const questions = (
              question.input as { questions?: { id?: string; question: string; isSecret?: boolean }[] } | null
            )?.questions
            const text = questions
              ?.filter((q) => !q.isSecret && answers[q.id ?? q.question])
              .map((q) => `${q.question} → ${answers[q.id ?? q.question]}`)
              .join('\n')
            if (text) {
              const draft = this.chatComposerDrafts[workspaceId]
              this.chatComposerDrafts[workspaceId] = {
                text: draft?.text ? `${text}\n${draft.text}` : text,
                attachments: draft?.attachments ?? [],
              }
            }
          }
          this.dequeuePending(workspaceId, toolCallId, sessionId)
          void this.fetchWorkspaces()
        }
        throw new Error(message)
      }
      // Optimistic dequeue + status refresh: the backend resolved the SDK
      // callback synchronously but `session:started` lags the SDK warm-up.
      this.dequeuePending(workspaceId, toolCallId, sessionId)
      void this.fetchWorkspaces()
    },

    /**
     * Cancel a pending question without answering. The agent receives a
     * `behavior: 'deny'` tool_result and decides what to do — usually
     * proceeds with sensible defaults or skips the question altogether.
     * Does NOT stop the agent.
     */
    async cancelDeferredAnswer(
      workspaceId: string,
      reason?: string,
      toolCallId?: string,
      sessionId?: string | null,
    ): Promise<void> {
      if (sessionId === undefined)
        sessionId = this.pendingQueue[workspaceId]?.find(
          (item) =>
            (!toolCallId || item.toolCallId === toolCallId) &&
            !this.isParallelReviewSession(workspaceId, item.agentSessionId),
        )?.agentSessionId
      toolCallId ??= this.peekPending(workspaceId, sessionId)?.toolCallId
      const res = await apiFetchResponseForStatus(`/api/workspaces/${workspaceId}/deferred-tool-use/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason, toolCallId, sessionId: sessionId ?? undefined }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        const message = body.error ?? `HTTP ${res.status}`
        if (/no deferred tool use pending/i.test(message)) {
          console.warn('[workspace] cancelDeferredAnswer: backend has no pending — clearing zombie panel locally')
          this.dequeuePending(workspaceId, toolCallId, sessionId)
          void this.fetchWorkspaces()
          return
        }
        throw new Error(message)
      }
      this.dequeuePending(workspaceId, toolCallId, sessionId)
      void this.fetchWorkspaces()
    },

    /** Submit allow/deny for a deferred permission request. Dequeues optimistically on success. */
    async submitDeferredPermission(
      workspaceId: string,
      toolCallId: string,
      decision: 'allow' | 'deny',
      reason?: string,
      scope: 'once' | 'turn' | 'operation' | 'tool' = 'once',
      sessionId?: string | null,
    ): Promise<void> {
      if (sessionId === undefined)
        sessionId = this.pendingQueue[workspaceId]?.find(
          (item) =>
            (!toolCallId || item.toolCallId === toolCallId) &&
            !this.isParallelReviewSession(workspaceId, item.agentSessionId),
        )?.agentSessionId
      const res = await apiFetchResponseForStatus(`/api/workspaces/${workspaceId}/deferred-permission/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolCallId, decision, reason, scope, sessionId: sessionId ?? undefined }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`)
      }
      this.dequeuePending(workspaceId, toolCallId, sessionId)
      void this.fetchWorkspaces()
    },

    updateAgentTodos(workspaceId: string, todos: AgentTodo[]) {
      this.agentTodos[workspaceId] = todos
    },

    // --- Claude Code ≥ v0.3.142 Task tools (TaskCreate/TaskUpdate) ---
    // The agent's internal todo list moved from the snapshot-replace `TodoWrite`
    // tool to accumulating `TaskCreate`/`TaskUpdate` tools. We rebuild the same
    // `agentTodos` list the panel reads, keyed by the TaskCreate tool-call id.

    /** Append a todo from a `TaskCreate` tool call (status starts `pending`). */
    agentTaskCreate(
      workspaceId: string,
      toolCallId: string,
      input: { subject?: string; description?: string; activeForm?: string },
    ) {
      const list = this.agentTodos[workspaceId] ? [...this.agentTodos[workspaceId]] : []
      // Idempotent: a replayed event must not duplicate the row.
      if (list.some((t) => t.id === toolCallId)) return
      list.push({
        id: toolCallId,
        content: input.subject || input.description || '',
        status: 'pending',
        activeForm: input.activeForm,
      })
      this.agentTodos[workspaceId] = list
    },

    /** Record the sequential `#N` (from the TaskCreate result) on the row, so a
     *  later TaskUpdate can target it. Numbering is monotonic per workspace. */
    agentTaskSetNumber(workspaceId: string, toolCallId: string, taskNumber: number) {
      const list = this.agentTodos[workspaceId]
      if (!list) return
      this.agentTodos[workspaceId] = list.map((t) => (t.id === toolCallId ? { ...t, taskNumber } : t))
    },

    /** Apply a `TaskUpdate` (matched by `#N`). `status: 'deleted'` removes the
     *  row; any other status updates it (normalized to the panel vocabulary). */
    agentTaskUpdate(
      workspaceId: string,
      taskNumber: number,
      patch: { status?: string; content?: string; activeForm?: string },
    ) {
      const list = this.agentTodos[workspaceId]
      if (!list) return
      if (patch.status === 'deleted') {
        this.agentTodos[workspaceId] = list.filter((t) => t.taskNumber !== taskNumber)
        return
      }
      this.agentTodos[workspaceId] = list.map((t) =>
        t.taskNumber !== taskNumber
          ? t
          : {
              ...t,
              status: patch.status ? normalizeAgentTaskStatus(patch.status) : t.status,
              content: patch.content ?? t.content,
              activeForm: patch.activeForm ?? t.activeForm,
            },
      )
    },

    /**
     * Mark every subagent still in `running` state as `done` (failed and
     * stopped cards keep their terminal status). Called on
     * `session:ended` — the session is the unit that hosts subagents, so when
     * it ends, any subagent still reported as running is orphaned and must
     * not keep AgentBusyBanner visible. Preserves all other fields; only
     * flips status. No-op if the workspace has no subagents.
     *
     * With `sessionId`, only that session's cards (and cards with no known
     * session) are finalized, so a newer running session keeps its cards.
     */
    finalizeRunningSubagents(workspaceId: string, sessionId?: string | null) {
      const map = this.subagents[workspaceId]
      if (!map) return
      const now = new Date().toISOString()
      for (const toolUseId of Object.keys(map)) {
        const sub = map[toolUseId]
        if (sessionId && sub.sessionId && sub.sessionId !== sessionId) continue
        if (!sessionId && this.isParallelReviewSession(workspaceId, sub.sessionId)) continue
        if (sub.status === 'running') {
          map[toolUseId] = { ...sub, status: 'done', updatedAt: now }
        }
      }
    },

    upsertSubagent(
      workspaceId: string,
      data: Omit<Partial<Subagent>, 'sessionId'> & {
        toolUseId: string
        phase?: SubagentPhase
        sessionId?: string | null
      },
    ) {
      if (!this.subagents[workspaceId]) this.subagents[workspaceId] = {}
      const map = this.subagents[workspaceId]
      // A card matches when any of its ids (tool_use_id or task id) matches
      // any id of the event: running and terminal events for one task may
      // carry different ids. Several matches happen when two cards were
      // opened before the ids were linked; they are merged into one.
      const eventIds = new Set([data.toolUseId, ...(data.taskId ? [data.taskId] : [])])
      const matches = Object.entries(map)
        .filter(
          ([key, sub]) =>
            (!data.sessionId || !sub.sessionId || data.sessionId === sub.sessionId) &&
            (eventIds.has(key) || eventIds.has(sub.toolUseId) || (!!sub.taskId && eventIds.has(sub.taskId))),
        )
        .sort(([, a], [, b]) => a.startedAt.localeCompare(b.startedAt))
      const existing = matches[0]?.[1]
      const existingTerminal = !!existing && existing.status !== 'running'
      // A late task_progress arriving after the terminal event must not revive
      // the card; only a `started` edge (relaunch) reopens it. Events without
      // a phase (older history, Codex) keep reopening, as before.
      if (existingTerminal && data.status === 'running' && data.phase === 'progress') return
      for (const [key] of matches) delete map[key]
      const taskId = data.taskId ?? matches.map(([, sub]) => sub.taskId).find((id) => !!id)
      // Keep a real tool_use_id over the task-id fallback the mapper uses
      // when an event carries only the task id.
      const toolUseId = existing && data.toolUseId === taskId ? existing.toolUseId : data.toolUseId
      const now = new Date().toISOString()
      // A running event for a terminal card is a relaunch of the same task:
      // the card runs again instead of a second card being opened.
      const nextStatus = data.status ?? existing?.status ?? 'running'
      // A relaunch defines the classification afresh; other events inherit it
      // (the SDK flags ambient on task_started/task_notification only).
      const ambient = data.phase === 'started' ? data.ambient === true : (data.ambient ?? existing?.ambient)
      const sessionId = data.sessionId || existing?.sessionId
      const threadIds = data.threadIds?.length
        ? [...new Set([...(existing?.threadIds ?? []), ...data.threadIds])]
        : existing?.threadIds
      map[
        this.isParallelReviewSession(workspaceId, data.sessionId)
          ? `${data.sessionId}:${taskId ?? toolUseId}`
          : (taskId ?? toolUseId)
      ] = {
        toolUseId,
        ...(taskId ? { taskId } : {}),
        ...(threadIds?.length ? { threadIds } : {}),
        // Claude updates `description` with the current shell command during
        // progress. The launch description is the sub-agent's stable name.
        description:
          data.description && (!existing || data.phase === 'started' || !existing.description)
            ? data.description
            : (existing?.description ?? data.description ?? ''),
        taskType: data.taskType ?? existing?.taskType,
        status: nextStatus,
        ...(ambient ? { ambient: true } : {}),
        ...(sessionId ? { sessionId } : {}),
        lastToolName: data.lastToolName ?? existing?.lastToolName,
        lastDescription: data.lastDescription ?? existing?.lastDescription,
        totalTokens: data.totalTokens ?? existing?.totalTokens,
        toolUses: data.toolUses ?? existing?.toolUses,
        durationMs: data.durationMs ?? existing?.durationMs,
        startedAt: existing?.startedAt ?? now,
        updatedAt: now,
      }
    },

    /** Mark a workspace as read by calling the backend and updating local state. */
    async markRead(workspaceId: string) {
      const eventVersion = _workspaceEventVersions.get(workspaceId)?.get('hasUnread')
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/mark-read`, { method: 'POST' })
        // Preserve newer events; version this acknowledgement against older HTTP snapshots.
        if (_workspaceEventVersions.get(workspaceId)?.get('hasUnread') === eventVersion) {
          this.updateWorkspaceFromEvent(workspaceId, { hasUnread: false })
        }
      } catch (err) {
        console.error('[workspace store] markRead failed:', err)
      }
    },

    /** Purge a workspace's worktree from disk (auto-archives) while keeping
     *  the chat/session history queryable. Returns the warnings list so the
     *  caller can toast them. */
    async purgeWorktree(workspaceId: string): Promise<{ ok: true; warnings: string[] } | { ok: false; error: string }> {
      try {
        const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/purge-worktree`, { method: 'POST' })
        const data = await res.json()
        if (!res.ok) {
          return { ok: false, error: data.error ?? `HTTP ${res.status}` }
        }
        const updated = data.workspace as Workspace
        if (updated) {
          this.updateWorkspaceFromEvent(workspaceId, {
            archivedAt: updated.archivedAt,
            worktreePurgedAt: updated.worktreePurgedAt,
            worktreePurgeRestoreData: updated.worktreePurgeRestoreData,
          })
          if (updated.archivedAt && this.archivedLoaded) {
            const exists = this.archivedWorkspaces.some((w) => w.id === workspaceId)
            if (!exists) this.archivedWorkspaces.unshift(updated)
            this.workspaces = this.workspaces.filter((w) => w.id !== workspaceId)
            if (this.selectedWorkspaceId === workspaceId) {
              this.selectedWorkspaceId = null
              this.tasks = []
            }
          }
        }
        return { ok: true, warnings: (data.warnings as string[]) ?? [] }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        return { ok: false, error }
      }
    },

    /** Dismiss a PR attention badge (changes-requested or CI failure). The
     *  badge stays hidden until the watcher observes a fresher pr.updatedAt. */
    async dismissPrAttention(workspaceId: string, kind: 'changes-requested' | 'ci-failed') {
      const snapshot = this.prSnapshots[workspaceId]
      if (!snapshot) return
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/dismiss-pr-attention`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind, prUpdatedAt: snapshot.updatedAt }),
        })
        // Optimistic store update — the WS event will arrive shortly but the
        // sidebar should flip immediately on click.
        const patch =
          kind === 'changes-requested'
            ? { prChangesDismissedAt: snapshot.updatedAt }
            : { prCiFailureDismissedAt: snapshot.updatedAt }
        this.updateWorkspaceFromEvent(workspaceId, patch)
      } catch (err) {
        console.error('[workspace store] dismissPrAttention failed:', err)
      }
    },

    async restorePrAttention(workspaceId: string, kind: 'changes-requested' | 'ci-failed') {
      try {
        await apiFetchOk(`/api/workspaces/${workspaceId}/restore-pr-attention`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind }),
        })
        // Optimistic store update — clear the dismissed-at so the badge
        // resurfaces immediately on click.
        const patch = kind === 'changes-requested' ? { prChangesDismissedAt: null } : { prCiFailureDismissedAt: null }
        this.updateWorkspaceFromEvent(workspaceId, patch)
      } catch (err) {
        console.error('[workspace store] restorePrAttention failed:', err)
      }
    },

    queuedMessageKey(workspaceId: string, sessionId: string) {
      return `${workspaceId}:${sessionId}`
    },

    getQueuedMessage(workspaceId: string, sessionId: string | null | undefined) {
      return sessionId ? this.queuedMessages[this.queuedMessageKey(workspaceId, sessionId)] : undefined
    },

    queueMessage(workspaceId: string, content: string, sessionId: string) {
      const host = getWorkspaceQueueHost(this)
      if (host) return host.queue(workspaceId, content, sessionId)
      this.queuedMessages[this.queuedMessageKey(workspaceId, sessionId)] = { content, sessionId }
    },

    cancelQueuedMessage(workspaceId: string, sessionId: string | null | undefined) {
      const host = getWorkspaceQueueHost(this)
      if (host) return host.cancel(workspaceId, sessionId)
      if (sessionId) delete this.queuedMessages[this.queuedMessageKey(workspaceId, sessionId)]
    },

    async flushQueuedMessage(workspaceId: string, sessionId: string) {
      if (this.isParallelReviewSession(workspaceId, sessionId)) return
      const host = getWorkspaceQueueHost(this)
      if (host) return host.flush(workspaceId, sessionId)
      const queued = this.getQueuedMessage(workspaceId, sessionId)
      if (!queued) return
      if (
        this.autoLoopStates[workspaceId]?.auto_loop ??
        this.workspaces.find((workspace) => workspace.id === workspaceId)?.autoLoop
      ) {
        const key = this.queuedMessageKey(workspaceId, sessionId)
        if (this.autoLoopQueueTransfers[key]) return
        this.autoLoopQueueTransfers[key] = true
        try {
          await this.queueAutoLoopMessage(workspaceId, queued.content)
          if (this.getQueuedMessage(workspaceId, sessionId)?.content === queued.content)
            this.cancelQueuedMessage(workspaceId, sessionId)
        } catch {
          /* Keep the local queue until a durable receipt arrives. */
        } finally {
          delete this.autoLoopQueueTransfers[key]
        }
        return
      }
      const websocket = useWebSocketStore()
      if (websocket.isCompacting(workspaceId)) return
      this.cancelQueuedMessage(workspaceId, sessionId)
      websocket.sendChatMessage(workspaceId, queued.content, sessionId)
    },

    isParallelReviewSession(workspaceId: string, sessionId?: string | null): boolean {
      return (
        useParallelReviewStore().isReviewer(workspaceId, sessionId) ||
        this.sessions.some(
          (session) =>
            session.workspaceId === workspaceId && session.id === sessionId && session.role === 'parallel-review',
        )
      )
    },

    setActiveAgentSession(workspaceId: string, sessionId: string, replayed = false) {
      // Only a live start supersedes a confirmed absence or an outstanding liveness read.
      if (!replayed) {
        markWorkspaceEvent(workspaceId, ['status'])
        delete this.agentLivenessLoaded[workspaceId]
      }
      this.activeAgentSessionIds[workspaceId] = sessionId
      delete this.settledAgentSessionIds[workspaceId]
    },

    markAgentTurnSettled(workspaceId: string, sessionId: string) {
      if (this.activeAgentSessionIds[workspaceId] === sessionId) {
        this.settledAgentSessionIds[workspaceId] = sessionId
      }
    },

    isAgentTurnSettled(workspaceId: string): boolean {
      const sessionId = this.activeAgentSessionIds[workspaceId]
      return sessionId !== undefined && this.settledAgentSessionIds[workspaceId] === sessionId
    },

    clearActiveAgentSession(workspaceId: string, sessionId: string) {
      if (this.activeAgentSessionIds[workspaceId] === sessionId) {
        delete this.activeAgentSessionIds[workspaceId]
        delete this.settledAgentSessionIds[workspaceId]
      }
    },

    clearActiveAgentSessionOwner(workspaceId: string) {
      delete this.activeAgentSessionIds[workspaceId]
      delete this.settledAgentSessionIds[workspaceId]
    },

    updateWorkspaceFromEvent(workspaceId: string, data: Partial<Workspace>) {
      markWorkspaceEvent(workspaceId, Object.keys(data) as (keyof Workspace)[])
      const idx = this.workspaces.findIndex((w) => w.id === workspaceId)
      if (idx >= 0) {
        this.workspaces[idx] = { ...this.workspaces[idx], ...data }
      }
      // The status column flips instantly over WebSocket, but `agentLiveness`
      // only otherwise refreshes on the 30s `fetchWorkspacesInfo` poll — a
      // false "no process" warning would flash on the liveness chip for up to
      // 15s after every legitimate start. A single targeted read of the
      // already-selected workspace's `GET /:id` (which already serializes
      // liveness) closes that window without adding a new poll or a
      // dedicated WebSocket channel.
      if (data.status !== undefined) {
        useAgentStreamStore().setCompacting(workspaceId, data.status === 'compacting')
        // Any prior liveness confirmation predates this status change and
        // can no longer be trusted to describe it — e.g. a workspace that
        // was confirmed idle a moment ago flips to "executing" here, and
        // that stale "no controller" would otherwise be misread as
        // confirming the brand-new session is already dead. Forget it until
        // a fresh read lands.
        if (workspaceId in this.agentLivenessLoaded) {
          const nextLoaded = { ...this.agentLivenessLoaded }
          delete nextLoaded[workspaceId]
          this.agentLivenessLoaded = nextLoaded
        }
        if (workspaceId === this.selectedWorkspaceId) {
          void this.fetchWorkspaceDetails(workspaceId)
        }
      }
      // When agent stops, resolve pending messages and mark subagents as done
      if (data.status && ['completed', 'idle', 'error', 'quota'].includes(data.status)) {
        const feed = this.activityFeeds[workspaceId]
        if (feed) {
          for (const item of feed) {
            if (item.meta?.pending && !this.isParallelReviewSession(workspaceId, item.sessionId)) {
              item.meta.pending = false
            }
          }
        }
        const subs = this.subagents[workspaceId]
        if (subs) {
          for (const [id, sub] of Object.entries(subs) as [string, Subagent][]) {
            if (sub.status === 'running' && !this.isParallelReviewSession(workspaceId, sub.sessionId)) {
              subs[id] = { ...sub, status: 'done' }
            }
          }
        }
      }
    },
  },
})
