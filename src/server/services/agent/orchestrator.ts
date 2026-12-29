import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { nanoid } from 'nanoid'
import { parseQuestionSelections, type QuestionSelections } from '../../../shared/question-selections.js'
import { renderWorkflowPolicy } from '../../../shared/workflow-policy.js'
import type { MessageSource } from '../../../shared/workspace-message-types.js'
import { getDb } from '../../db/index.js'
import { assertAgentStopped, type StopAgentOutcome } from '../../utils/agent-stop-result.js'
import {
  ensureKoboHome,
  getCompiledMcpServerPath,
  getKoboHome,
  getMcpServerSourcePath,
  getSkillsPath,
} from '../../utils/paths.js'
import {
  assertWorkspaceLifecycleAvailable,
  withWorkspaceLifecycleGuard,
  workspaceLifecycleReason,
} from '../../utils/workspace-lifecycle-guard.js'
import {
  cancelAutoLoopFinalReview,
  getAutoLoopReviewLaunch,
  isAutoLoopReview,
  prepareAutoLoopReviewReturn,
  retryAutoLoopReviewReturn,
} from '../auto-loop-final-review-service.js'
import { listLoopMessages, settleLoopMessages } from '../auto-loop-message-service.js'
import * as autoLoopService from '../auto-loop-service.js'
import * as cleanupScriptService from '../cleanup-script-service.js'
import * as cronService from '../cron-service.js'
import { resolveForge } from '../forge/resolve.js'
import {
  createInternalMcpCapability,
  type InternalMcpCapability,
  resolveInternalMcpCapability,
  revokeInternalMcpCapability,
} from '../internal-mcp-capability-service.js'
import * as lifecycleHookService from '../lifecycle-hook-service.js'
import {
  advanceMemoryConversationEpoch,
  allocateMemoryConversationKey,
  allowMemoryCapabilityWrites,
  bindMemoryNativeConversation,
  createMemoryCapability,
  getMemoryCapability,
  revokeMemoryCapability,
} from '../memory-agent-runtime.js'
import {
  buildMemoryContext,
  markMemoryContextFailed,
  markMemoryContextInitialized,
  markMemoryContextSubmitted,
} from '../memory-context-service.js'
import {
  getParallelReview,
  getParallelReviewStatus,
  reconcileParallelReviews,
  setParallelReviewPhase,
  settleParallelReviewReturn,
} from '../parallel-review-service.js'
import {
  closeProgressCapability,
  createProgressCapability,
  type ProgressCapability,
  revokeProgressCapability,
} from '../progress-bar-runtime.js'
import * as quotaBackoffService from '../quota-backoff-service.js'
import { cancelReviewLaunch } from '../review-launch-runtime.js'
import {
  buildReviewReturnPrompt,
  claimReviewReturn,
  completeReviewReturn,
  getReviewReturn,
  listReviewReturns,
  restoreReviewConfiguration,
  setReviewReturnPhase,
} from '../review-return-service.js'
import { activateSession, SESSION_RECENCY_ORDER } from '../session-activity-service.js'
import { requestHandoffStop, suspendHandoffTransfers } from '../session-handoff-runtime.js'
import { getEffectiveSettings, getGlobalSettings } from '../settings-service.js'
import { isUpdateMaintenanceActive } from '../update-maintenance-service.js'
import { refreshNow } from '../usage/poller.js'
import * as wakeupService from '../wakeup-service.js'
import { emit, emitEphemeral } from '../websocket-service.js'
import { interruptWorkflowRunsForSession } from '../workflow-run-service.js'
import { holdQueuedMessages, releaseHeldMessages } from '../workspace-message-queue-store.js'
import * as permissionPolicyService from '../workspace-permission-policy-service.js'
import {
  getWorkspace as getWs,
  markWorkspaceUnread,
  updateWorkspaceEngineConfiguration,
  updateWorkspaceStatus,
  type WorkspaceStatus,
} from '../workspace-service.js'
import { assertEngineConfigurationSupported } from './engines/configuration.js'
import { resolveEngine } from './engines/registry.js'
import {
  AGENT_NO_LONGER_RUNNING_TEXT,
  type AgentEvent,
  type McpServerSpec,
  type RateLimitInfo,
  type StartOptions,
} from './engines/types.js'
import { routeEvent } from './event-router.js'
import { buildIntegrationMcpServers, integrationMcpPrompt } from './integration-mcp.js'
import { SessionController, type StopCause } from './session-controller.js'

// ── Types ──────────────────────────────────────────────────────────────────────

/** The value returned synchronously from startAgent — mirrors today's shape. */
export interface StartAgentResult {
  agentSessionId: string
  /** Always undefined immediately — pid becomes available after engine.start resolves. */
  pid: number | undefined
}

export interface InterruptAgentOptions {
  expectedSessionId?: string
  disableAutoLoop?: boolean
}

export type InterruptAgentErrorCode = 'no_agent_running' | 'session_not_active' | 'interrupt_failed'

export class InterruptAgentError extends Error {
  constructor(
    message: string,
    readonly code: InterruptAgentErrorCode,
  ) {
    super(message)
    this.name = 'InterruptAgentError'
  }
}

export type StopSubagentsErrorCode = 'no_agent_running' | 'unsupported' | 'subagent_not_running'

export class StopSubagentsError extends Error {
  constructor(
    message: string,
    readonly code: StopSubagentsErrorCode,
  ) {
    super(message)
    this.name = 'StopSubagentsError'
  }
}

// ── State ──────────────────────────────────────────────────────────────────────

/** Actual bound port of the running backend — set at startup via setBackendPort() */
let backendPort: number = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 3000

/** Called from index.ts once the HTTP server is listening so MCP children can reach it. */
export function setBackendPort(port: number): void {
  backendPort = port
}

/** Current bound port of the running backend. */
export function getBackendPort(): number {
  return backendPort
}

/** workspaceId -> SessionController */
const controllers = new Map<string, SessionController>()
const parallelReviewControllers = new Map<string, SessionController>()
const parallelReviewDispatchAttempts = new Map<string, symbol>()
const parallelPending = new Map<string, PendingItem[]>()
const parallelCompacting = new WeakSet<SessionController>()
const manualCompactions = new WeakSet<SessionController>()
const stoppedSessionCompactions = new Map<string, SessionController>()
const pendingTerminalControllers = new WeakSet<SessionController>()
const finalizedControllers = new WeakSet<SessionController>()
/** Replacements waiting for the previous controller to release its worktree. */
const pendingStarts = new Map<string, SessionController>()
let shuttingDown = false
let capacityTimer: ReturnType<typeof setTimeout> | undefined
const stoppedCapacityOwners = new Set<string>()

export function notifyCapacityAvailable(stoppedWorkspaceId?: string): void {
  if (isShuttingDown()) return
  if (stoppedWorkspaceId) stoppedCapacityOwners.add(stoppedWorkspaceId)
  if (capacityTimer) return
  // Let the stopping caller finish disabling/archiving before scheduling other work.
  capacityTimer = setTimeout(() => {
    capacityTimer = undefined
    const excluded = new Set(stoppedCapacityOwners)
    stoppedCapacityOwners.clear()
    if (isShuttingDown()) return
    try {
      resumePendingReviewReturns()
      autoLoopService.resumeWaitingWorkspaces(excluded)
    } catch (err) {
      console.error('[orchestrator] capacity resume failed:', err)
    }
  }, 0)
  capacityTimer.unref?.()
}

interface SessionLifecycleOwnership {
  owner: SessionController
  ownerEnded: boolean
  supersededControllers: Set<SessionController>
}

/**
 * Latest controller generation per persisted session row. A resumed run can
 * reuse an agentSessionId while its predecessor is still draining events, so
 * controller-map membership alone is not a durable ownership signal.
 */
const sessionLifecycleOwners = new Map<string, Map<string, SessionLifecycleOwnership>>()

function registerSessionLifecycleOwner(
  workspaceId: string,
  agentSessionId: string,
  controller: SessionController,
): void {
  const workspaceOwners = sessionLifecycleOwners.get(workspaceId) ?? new Map<string, SessionLifecycleOwnership>()
  const existing = workspaceOwners.get(agentSessionId)
  if (existing) {
    if (!existing.ownerEnded) existing.supersededControllers.add(existing.owner)
    existing.owner = controller
    existing.ownerEnded = false
  } else {
    workspaceOwners.set(agentSessionId, {
      owner: controller,
      ownerEnded: false,
      supersededControllers: new Set(),
    })
  }
  sessionLifecycleOwners.set(workspaceId, workspaceOwners)
}

function getSessionLifecycleOwnership(
  workspaceId: string,
  agentSessionId: string,
): SessionLifecycleOwnership | undefined {
  return sessionLifecycleOwners.get(workspaceId)?.get(agentSessionId)
}

function deleteSessionLifecycleOwnershipIfSettled(workspaceId: string, agentSessionId: string): void {
  const workspaceOwners = sessionLifecycleOwners.get(workspaceId)
  const ownership = workspaceOwners?.get(agentSessionId)
  if (!workspaceOwners || !ownership?.ownerEnded || ownership.supersededControllers.size > 0) return
  workspaceOwners.delete(agentSessionId)
  if (workspaceOwners.size === 0) sessionLifecycleOwners.delete(workspaceId)
}

function markSessionLifecycleOwnerEnded(
  workspaceId: string,
  agentSessionId: string,
  controller: SessionController | undefined,
): void {
  const ownership = getSessionLifecycleOwnership(workspaceId, agentSessionId)
  if (!controller || !ownership || ownership.owner !== controller) return
  ownership.ownerEnded = true
  deleteSessionLifecycleOwnershipIfSettled(workspaceId, agentSessionId)
}

function settleSupersededSessionController(
  workspaceId: string,
  agentSessionId: string,
  controller: SessionController,
): void {
  const ownership = getSessionLifecycleOwnership(workspaceId, agentSessionId)
  if (!ownership) return
  ownership.supersededControllers.delete(controller)
  deleteSessionLifecycleOwnershipIfSettled(workspaceId, agentSessionId)
}

export const FALLBACK_CONTROLLER_TURNOVER_TIMEOUT_MS = 2_000
export const FALLBACK_CONTROLLER_TURNOVER_POLL_MS = 25

/** workspaceId -> last engine session ID (for resume) */
const sessionIds = new Map<string, string>()

/**
 * A pending item is either an AskUserQuestion (kind: 'question') or an
 * interactive permission request (kind: 'permission'). Items are queued
 * FIFO per workspace; the head is what the UI surfaces.
 */
export type PendingItem =
  | { kind: 'question'; agentSessionId: string; toolCallId: string; toolName: string; input: unknown }
  | { kind: 'permission'; agentSessionId: string; toolCallId: string; toolName: string; toolInput: unknown }

/** workspaceId -> FIFO queue of pending items */
const pendingQueue = new Map<string, PendingItem[]>()

const pendingListeners = new Set<(workspaceId: string) => void>()
/** Called synchronously after any pending-input change; listeners must not block, their errors are swallowed. */
export function onPendingInputsChanged(listener: (workspaceId: string) => void): () => void {
  pendingListeners.add(listener)
  return () => pendingListeners.delete(listener)
}
function notifyPendingChanged(workspaceId: string): void {
  for (const listener of pendingListeners) {
    try {
      listener(workspaceId)
    } catch {
      // A listener never affects the orchestrator.
    }
  }
}

/**
 * workspaceId -> the workspace status held BEFORE we transitioned to
 * `awaiting-user` because the SDK is awaiting an answer via canUseTool.
 * Restored when the user answers so an agent paused mid-`brainstorming`
 * returns to that status instead of being yanked to `executing`.
 */
const preAwaitStatus = new Map<string, WorkspaceStatus>()
/** The lifecycle phase hidden by this controller's temporary compaction. */
const preCompactionStatus = new Map<SessionController, WorkspaceStatus>()

function finishCompaction(workspaceId: string, controller: SessionController): void {
  const previous = preCompactionStatus.get(controller)
  preCompactionStatus.delete(controller)
  if (getWs(workspaceId)?.status !== 'compacting') return
  const restored = peekPending(workspaceId)
    ? 'awaiting-user'
    : previous === 'awaiting-user'
      ? consumePreAwaitStatus(workspaceId)
      : (previous ?? 'executing')
  updateWorkspaceStatus(workspaceId, restored)
  dispatchParallelReviewReturnInBackground(workspaceId)
}

export function assertWorkspaceNotCompacting(workspaceId: string): void {
  if (getWs(workspaceId)?.status === 'compacting') {
    throw new Error('Workspace is compacting its context; wait until compaction finishes before sending a message')
  }
}

function enqueuePending(workspaceId: string, item: PendingItem): void {
  const arr = pendingQueue.get(workspaceId) ?? []
  arr.push(item)
  pendingQueue.set(workspaceId, arr)
  notifyPendingChanged(workspaceId)
}

function peekPending(workspaceId: string): PendingItem | undefined {
  return pendingQueue.get(workspaceId)?.[0]
}

function dequeuePending(workspaceId: string): PendingItem | undefined {
  const arr = pendingQueue.get(workspaceId)
  if (!arr || arr.length === 0) return undefined
  const head = arr.shift()
  if (arr.length === 0) pendingQueue.delete(workspaceId)
  notifyPendingChanged(workspaceId)
  return head
}

/**
 * Remove persisted `session:user-input-requested` events for a given
 * toolCallId from `ws_events`, so a future F5 / WS reconnect doesn't
 * resurrect a question the user has already answered or cancelled.
 */
function purgePersistedUserInputRequest(workspaceId: string, toolCallId: string, sessionId: string): void {
  try {
    const db = getDb()
    db.prepare(
      `DELETE FROM ws_events
       WHERE workspace_id = ?
         AND type = 'agent:event'
         AND json_extract(payload, '$.kind') = 'session:user-input-requested'
         AND json_extract(payload, '$.toolCallId') = ? AND session_id = ?`,
    ).run(workspaceId, toolCallId, sessionId)
  } catch (err) {
    console.error('[orchestrator] Failed to purge persisted user-input-requested:', err)
  }
}

/**
 * Remove every persisted `session:user-input-requested` event tied to a
 * specific session — used when the session is killed (stopAgent / archive /
 * delete) so a future F5 doesn't resurrect panels that no longer have a live
 * canUseTool callback to resolve.
 */
function purgeAllPersistedUserInputRequests(workspaceId: string, agentSessionId: string): void {
  try {
    const db = getDb()
    db.prepare(
      `DELETE FROM ws_events
       WHERE workspace_id = ?
         AND session_id = ?
         AND type = 'agent:event'
         AND json_extract(payload, '$.kind') = 'session:user-input-requested'`,
    ).run(workspaceId, agentSessionId)
  } catch (err) {
    console.error('[orchestrator] Failed to purge persisted user-input-requested (session-wide):', err)
  }
}

/**
 * Snapshot the workspace's current status so that on resolve we can restore
 * it. Idempotent: when called while already in `awaiting-user` we keep the
 * FIRST pre-await status (defensive against multiple requests before reply).
 */
function rememberPreAwaitStatus(workspaceId: string): void {
  if (preAwaitStatus.has(workspaceId)) return
  const ws = getWs(workspaceId)
  if (!ws) return
  if (ws.status === 'awaiting-user') return
  if (ws.status === 'compacting') {
    const controller = controllers.get(workspaceId)
    const previous = controller && preCompactionStatus.get(controller)
    if (previous && previous !== 'awaiting-user') preAwaitStatus.set(workspaceId, previous)
    return
  }
  preAwaitStatus.set(workspaceId, ws.status)
}

/**
 * Pop the snapshotted status from the pre-await map. Returns `'executing'`
 * if no snapshot exists — that's the safe default for a session that started
 * in `executing` and asked the user immediately.
 */
function consumePreAwaitStatus(workspaceId: string): WorkspaceStatus {
  const remembered = preAwaitStatus.get(workspaceId)
  preAwaitStatus.delete(workspaceId)
  return remembered ?? 'executing'
}

function clearPendingForSession(workspaceId: string, agentSessionId: string): void {
  const arr = pendingQueue.get(workspaceId)
  if (arr) {
    const filtered = arr.filter((item) => item.agentSessionId !== agentSessionId)
    // The session ended before the user answered.
    if (filtered.length < arr.length) holdQueuedMessages(workspaceId)
    if (filtered.length === 0) pendingQueue.delete(workspaceId)
    else pendingQueue.set(workspaceId, filtered)
  }
  if (!pendingQueue.has(workspaceId)) {
    preAwaitStatus.delete(workspaceId)
  }
  if (arr) notifyPendingChanged(workspaceId)
}

/** Cached list of available slash commands — persisted to <KOBO_HOME>/skills.json */
let availableSkills: string[] = (() => {
  try {
    const data = JSON.parse(readFileSync(getSkillsPath(), 'utf-8'))
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
})()

/** workspaceId -> retry count (for quota backoff) */
const retryCounts = new Map<string, number>()
const retryReasons = new Map<string, quotaBackoffService.QuotaBackoffReason>()
const quotaLookups = new Map<string, symbol>()
/** Multiple error surfaces and the terminal watchdog can describe one incident. */
const transientRecoveryControllers = new WeakSet<SessionController>()

/** Tracks agent sessions that failed due to a stale --resume session ID. */
const resumeFailedSessions = new Map<string, Set<string>>()

// ── Watchdog ──────────────────────────────────────────────────────────────────

const WATCHDOG_INTERVAL_MS = 30_000

let watchdogTimer: ReturnType<typeof setInterval> | null = null

/**
 * Grace window for a controller whose `engine.start` has not resolved yet.
 * `engineProcess` is undefined during that window, so there is no probe to
 * call — and concluding "dead" from a missing pid is exactly the dormant bug
 * that would kill every new session the day the start path becomes blocking.
 */
const CONTROLLER_STARTUP_GRACE_MS = 60_000

function runWatchdog(): void {
  for (const [workspaceId, controller] of parallelReviewControllers) {
    if (controller.status === 'stopping' || pendingTerminalControllers.has(controller)) continue
    const process = controller.engineProcess
    if (
      (!process && Date.now() - controller.startedAt >= CONTROLLER_STARTUP_GRACE_MS) ||
      process?.isAlive?.() === false
    ) {
      handleParallelReviewEvent(workspaceId, controller, {
        kind: 'error',
        category: 'other',
        message: 'Review runtime stopped responding',
      })
      void stopParallelReview(workspaceId, controller.agentSessionId)
    }
  }
  for (const [workspaceId, ctrl] of controllers) {
    // D1 — a controller already in `stopping` state is being torn down by
    // `stopController`/`stopAgentAndWait`, which has its own bounded deadline
    // (STOP_AGENT_TIMEOUT_MS). A deadline alone never evicts the controller. Before D1 this branch could never see a stopping controller —
    // the entry was removed from `controllers` synchronously, before
    // `ctrl.stop()` was even awaited. Now that the entry survives the whole
    // stop, a slow-but-honest voluntary stop (the engine's iterator already
    // closed, `isAlive()` already reporting `false`, well within the 15s
    // window) must not be raced here: doing so would report a false "Agent
    // process died unexpectedly", force the workspace to `error`, and set an
    // unread badge — all on a stop the user explicitly asked for.
    if (ctrl.status === 'stopping' || pendingTerminalControllers.has(ctrl)) continue

    const ep = ctrl.engineProcess

    if (!ep) {
      // engine.start is still in flight — stay silent until the grace window
      // closes, then treat a controller that never produced a process as dead.
      if (Date.now() - ctrl.startedAt < CONTROLLER_STARTUP_GRACE_MS) continue
      console.error(
        `[watchdog] Controller for workspace '${workspaceId}' produced no engine process within ${CONTROLLER_STARTUP_GRACE_MS}ms — cleaning up`,
      )
      // The start may still complete and acquire a process. Keep ownership
      // until its stop is confirmed instead of dispatching a second writer.
      void stopAgentAndWait(workspaceId, STOP_AGENT_TIMEOUT_MS, 'replacement')
        .then((outcome) => {
          if (outcome === 'timeout' || outcome === 'failed') {
            autoLoopService.block(workspaceId, 'engine-start-timeout')
          } else if (getWs(workspaceId)?.autoLoop && !shuttingDown) {
            scheduleTransientAutoLoopRecovery(workspaceId, ctrl)
          }
        })
        .catch((err) => console.error(`[watchdog] Cleanup failed for workspace '${workspaceId}':`, err))
      continue
    } else {
      // D1 — the pid is never a liveness criterion. The Claude engine exposes
      // none, and a pid recycled after a machine restart reads as alive. An
      // engine that cannot answer is presumed alive: only an explicit `false`
      // triggers the cleanup below.
      if (ep.isAlive?.() !== false) continue
      console.error(`[watchdog] Agent engine for workspace '${workspaceId}' reports dead — cleaning up`)
    }

    // Use the same terminal path as an engine watchdog: it preserves the
    // loop's retry intent and releases capacity only after actual closure.
    try {
      handleEvent(workspaceId, ctrl.agentSessionId, ctrl, {
        kind: 'error',
        category: 'other',
        message: 'Agent process died unexpectedly',
      })
      handleEvent(workspaceId, ctrl.agentSessionId, ctrl, {
        kind: 'session:ended',
        reason: getWs(workspaceId)?.autoLoop ? 'watchdog' : 'error',
        exitCode: null,
      })
    } catch (err) {
      console.warn('[watchdog] Failed to recover a dead agent:', err)
      autoLoopService.block(workspaceId, 'engine-recovery-failed')
    }
  }
}

/**
 * Boot-time reconciliation. D1 — the `controllers` map is THE liveness source
 * of truth, and it is empty by definition at this point: every row implying a
 * live agent is therefore orphaned, unconditionally, with no probe to run.
 *
 * The former `isProcessAlive(row.pid)` guard was wrong in both directions. The
 * Claude engine never exposes a pid, so the column stayed NULL and the probe
 * never ran for the default engine. And after a machine restart, a pid
 * recycled by an unrelated program read as "still alive" — pinning the session
 * as running forever, with no controller and no watchdog to ever clean it up.
 *
 * Called once at boot, BEFORE `startWatchdog`.
 */
export function reconcileOrphanSessions(): void {
  reconcileParallelReviews()
  const now = new Date().toISOString()

  try {
    const db = getDb()
    const result = db
      .prepare("UPDATE agent_sessions SET status = 'error', ended_at = ? WHERE status = 'running'")
      .run(now)
    if (result.changes > 0) {
      console.log(`[orchestrator] Reconciled ${result.changes} orphan agent_sessions row(s) at boot.`)
    }
  } catch (err) {
    console.error('[orchestrator] Failed to reconcile orphan agent_sessions at boot:', err)
  }

  // Same reasoning for the workspaces themselves: a status that implies a live
  // agent has no controller left to drive it, so the UI would show "the agent
  // is busy" forever with the chat input disabled.
  //
  // Raw SQL on purpose: `updateWorkspaceStatus` lives in a module that forms a
  // cycle with this one and may not be initialised this early. Every
  // transition performed here (executing / brainstorming / extracting /
  // awaiting-user → idle) is allowed by VALID_TRANSITIONS anyway.
  try {
    const db = getDb()
    const result = db
      .prepare(
        `UPDATE workspaces SET status = 'idle', updated_at = ?
          WHERE status IN ('executing', 'brainstorming', 'extracting', 'awaiting-user', 'compacting')`,
      )
      .run(now)
    if (result.changes > 0) {
      console.log(`[orchestrator] Reconciled ${result.changes} orphan workspace status(es) at boot.`)
    }
  } catch (err) {
    console.error('[orchestrator] Failed to reconcile orphan workspace statuses at boot:', err)
  }

  // The dev-server children died with the previous server run too, so a
  // `running` / `starting` column is exactly as false as an orphan agent
  // status — and the health page counts it.
  try {
    const db = getDb()
    const result = db
      .prepare(
        `UPDATE workspaces SET dev_server_status = 'stopped', updated_at = ?
          WHERE dev_server_status IN ('running', 'starting')`,
      )
      .run(now)
    if (result.changes > 0) {
      console.log(`[orchestrator] Reconciled ${result.changes} orphan dev_server_status value(s) at boot.`)
    }
  } catch (err) {
    console.error('[orchestrator] Failed to reconcile dev_server_status at boot:', err)
  }
}

/** Start the watchdog (called once from server bootstrap). */
export function startWatchdog(): void {
  if (watchdogTimer) return
  watchdogTimer = setInterval(runWatchdog, WATCHDOG_INTERVAL_MS)
  watchdogTimer.unref?.()
}

/** Stop the watchdog (for clean shutdown / tests). */
export function stopWatchdog(): void {
  if (watchdogTimer) {
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }
}

// ── Engine + settings helpers ─────────────────────────────────────────────────

function readWorkspaceEngineId(workspaceId: string): string {
  const db = getDb()
  try {
    const row = db
      .prepare<[string], { engine?: string } | undefined>('SELECT engine FROM workspaces WHERE id = ?')
      .get(workspaceId)
    return row?.engine ?? 'claude-code'
  } catch (err) {
    // Guard against a test DB or mid-migration DB where the column doesn't
    // exist yet. Only treat "no such column" as a benign fallback; every
    // other DB error propagates so we don't silently mask real failures.
    const message = err instanceof Error ? err.message : String(err)
    if (message.includes('no such column: engine')) {
      console.warn(`[orchestrator] 'engine' column missing on workspaces, defaulting to claude-code`)
      return 'claude-code'
    }
    throw err
  }
}

function readEffectiveSettingsSafe(projectPath: string): ReturnType<typeof getEffectiveSettings> {
  try {
    return getEffectiveSettings(projectPath)
  } catch (err) {
    console.warn('[orchestrator] Failed to load settings, using defaults:', err)
    return {
      model: 'auto',
      dangerouslySkipPermissions: true,
      prPromptTemplate: '',
      reviewPromptTemplate: '',
      ciFixPromptTemplate: '',
      notionInitialPromptTemplate: '',
      sentryInitialPromptTemplate: '',
      gitConventions: '',
      sourceBranch: 'main',
      devServer: null,
      setupScript: '',
      cleanupScript: '',
      cleanupScriptMode: 'no-tasks',
      cleanupScriptOnlyOnChanges: false,
      archiveScript: '',
      changeSourceBranchScript: '',
      sessionEndedScript: '',
      shutdownScript: '',
      prMergedScript: '',
      autoLoopDisabledScript: '',
      notionStatusProperty: '',
      notionInProgressStatus: '',
    }
  }
}

function buildMcpServers(
  workspaceId: string,
  internalCapability?: string,
  launchEnv?: Record<string, string | undefined>,
): McpServerSpec[] {
  const mcpServerCompiled = getCompiledMcpServerPath()
  const mcpServerSource = getMcpServerSourcePath()
  return [
    {
      name: 'kobo-tasks',
      command: mcpServerCompiled ? 'node' : 'npx',
      args: mcpServerCompiled ? [mcpServerCompiled] : ['tsx', mcpServerSource],
      env: {
        ...(Object.fromEntries(
          Object.entries(launchEnv ?? {}).filter(
            ([key, value]) => key !== 'KOBO_NETWORK_TOKEN' && typeof value === 'string',
          ),
        ) as Record<string, string>),
        KOBO_WORKSPACE_ID: workspaceId,
        ...(internalCapability ? { KOBO_MCP_SESSION_TOKEN: internalCapability } : {}),
        KOBO_BACKEND_URL: `http://127.0.0.1:${backendPort}`,
      },
    },
  ]
}

function isBitbucketProject(projectPath: string): boolean {
  try {
    return resolveForge(projectPath) === 'bitbucket-community'
  } catch {
    return false
  }
}

function buildAgentEnv(projectPath: string): NodeJS.ProcessEnv | undefined {
  if (!isBitbucketProject(projectPath)) return undefined
  const global = getGlobalSettings()
  if (!global.bitbucketToken) return undefined
  return {
    ...process.env,
    BKT_HOST: 'https://bitbucket.org',
    BKT_TOKEN: global.bitbucketToken,
    BKT_USERNAME: global.bitbucketUsername,
  }
}

function buildAgentPrompt(prompt: string, projectPath: string | undefined): string {
  if (!projectPath || !isBitbucketProject(projectPath)) return prompt
  return [
    '[Kōbō Bitbucket] Bitbucket credentials are available through the `bkt` CLI in this session.',
    'Use `bkt pr edit <number> --body <description>` and `bkt pr comment <number> --body <comment>` for PR updates.',
    'Do not call the Bitbucket REST API with curl or reuse BKT_TOKEN as a Bearer token: Bitbucket Cloud API tokens require the bkt CLI authentication flow.',
    '',
    prompt,
  ].join('\n')
}

// ── DB session row helpers ────────────────────────────────────────────────────

/** Every column of an `agent_sessions` row, as read before a launch reuses it. */
type SessionRowSnapshot = Record<string, unknown>

interface AgentSessionRow {
  id: string
  engine_session_id: string | null
  engine: string | null
}

function resolveSessionForResume(
  workspaceId: string,
  existingSessionId: string | undefined,
  model: string | undefined,
  engineId: string,
): {
  agentSessionId: string
  engineSessionId: string | undefined
  existed: boolean
  /** Full row as it was before this call reused it, for a refused launch. */
  previous?: SessionRowSnapshot
} {
  const db = getDb()
  let lastSession: (AgentSessionRow & SessionRowSnapshot) | undefined
  if (existingSessionId) {
    lastSession = db
      .prepare(
        'SELECT * FROM agent_sessions WHERE id = ? AND workspace_id = ? AND engine_session_id IS NOT NULL LIMIT 1',
      )
      .get(existingSessionId, workspaceId) as typeof lastSession
    if (!lastSession) {
      throw new Error(
        `Cannot resume session '${existingSessionId}' for workspace '${workspaceId}': ` +
          'session not found or has no associated engine conversation',
      )
    }
    if ((lastSession.engine ?? 'claude-code') !== engineId) {
      throw new Error(
        `Cannot resume session '${existingSessionId}' with engine '${engineId}': the conversation belongs to '${lastSession.engine}'`,
      )
    }
  } else {
    lastSession = db
      .prepare(
        `SELECT * FROM agent_sessions WHERE workspace_id = ? AND role = 'primary' AND COALESCE(engine, 'claude-code') = ? AND activation_order >= 0 ORDER BY ${SESSION_RECENCY_ORDER} LIMIT 1`,
      )
      .get(workspaceId, engineId) as typeof lastSession
  }

  // A failed latest conversation must start fresh, not silently fall back to
  // an older, unrelated conversation whose native ID is still valid.
  // A workspace can now contain conversations from multiple engines. The
  // unscoped in-memory ID may belong to the reviewer, so only trust its DB row.
  const engineSessionId = lastSession?.engine_session_id

  if (engineSessionId) {
    const existingId =
      lastSession?.id ??
      (
        db
          .prepare('SELECT id FROM agent_sessions WHERE engine_session_id = ? ORDER BY started_at DESC LIMIT 1')
          .get(engineSessionId) as { id: string } | undefined
      )?.id
    const agentSessionId = existingId ?? nanoid()
    if (existingId) {
      db.prepare('UPDATE agent_sessions SET status = ?, ended_at = NULL, model = ? WHERE id = ?').run(
        'running',
        model ?? null,
        agentSessionId,
      )
    } else {
      db.prepare(
        'INSERT INTO agent_sessions (id, workspace_id, pid, status, engine_session_id, model, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(agentSessionId, workspaceId, null, 'running', engineSessionId, model ?? null, new Date().toISOString())
    }
    return { agentSessionId, engineSessionId, existed: Boolean(existingId), previous: lastSession }
  }

  // No engine session to resume — fall through to fresh session creation
  const agentSessionId = nanoid()
  db.prepare(
    'INSERT INTO agent_sessions (id, workspace_id, pid, status, model, started_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(agentSessionId, workspaceId, null, 'running', model ?? null, new Date().toISOString())
  return { agentSessionId, engineSessionId: undefined, existed: false }
}

function reuseOrCreateFreshSession(
  workspaceId: string,
  existingSessionId: string | undefined,
  model: string | undefined,
  engine: string,
): string {
  const db = getDb()
  if (existingSessionId) {
    const result = db
      .prepare(
        'UPDATE agent_sessions SET status = ?, started_at = ?, ended_at = NULL, model = ?, engine = ? WHERE id = ? AND workspace_id = ?',
      )
      .run('running', new Date().toISOString(), model ?? null, engine, existingSessionId, workspaceId)
    if (result.changes === 0) {
      throw new Error(`Agent session '${existingSessionId}' not found for workspace '${workspaceId}'`)
    }
    return existingSessionId
  }
  const agentSessionId = nanoid()
  db.prepare(
    'INSERT INTO agent_sessions (id, workspace_id, pid, engine, status, model, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(agentSessionId, workspaceId, null, engine, 'running', model ?? null, new Date().toISOString())
  return agentSessionId
}

// ── Event handler ─────────────────────────────────────────────────────────────

/**
 * Snapshots of task completion and task state at `session:started`, read back
 * at `session:ended` for auto-loop stall detection. A task moved to
 * `in_progress` is meaningful progress even if it is not done yet.
 */
interface TaskProgressSnapshot {
  doneCount: number
  stateSignature: string
}

const taskProgressSnapshots = new Map<string, Map<string, TaskProgressSnapshot>>()

function createTaskProgressSnapshot(workspaceId: string): TaskProgressSnapshot {
  return {
    doneCount: getDoneTaskCount(workspaceId),
    stateSignature: getTaskStateSignature(workspaceId),
  }
}

function rememberTaskProgressSnapshot(
  workspaceId: string,
  agentSessionId: string,
  snapshot: TaskProgressSnapshot = createTaskProgressSnapshot(workspaceId),
): void {
  const workspaceSnapshots = taskProgressSnapshots.get(workspaceId) ?? new Map<string, TaskProgressSnapshot>()
  workspaceSnapshots.set(agentSessionId, snapshot)
  taskProgressSnapshots.set(workspaceId, workspaceSnapshots)
}

function parseTaskProgressSnapshot(value: string | null): TaskProgressSnapshot | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as Partial<TaskProgressSnapshot>
    if (typeof parsed.doneCount !== 'number' || typeof parsed.stateSignature !== 'string') return undefined
    return { doneCount: parsed.doneCount, stateSignature: parsed.stateSignature }
  } catch {
    return undefined
  }
}

function captureTaskProgressBaseline(workspaceId: string, agentSessionId: string): void {
  const snapshot = createTaskProgressSnapshot(workspaceId)
  rememberTaskProgressSnapshot(workspaceId, agentSessionId, snapshot)
  try {
    getDb()
      .prepare('UPDATE agent_sessions SET task_progress_baseline = ? WHERE id = ?')
      .run(JSON.stringify(snapshot), agentSessionId)
    const baseline = JSON.parse(snapshot.stateSignature || '[]') as Array<{ id: string; status: string }>
    const insert = getDb().prepare(
      'INSERT OR IGNORE INTO auto_loop_progress (workspace_id, task_id, milestone) VALUES (?, ?, ?)',
    )
    for (const task of baseline) insert.run(workspaceId, task.id, taskMilestone(task.status))
  } catch (err) {
    console.warn('[orchestrator] Failed to persist task progress baseline:', err)
  }
}

function ensureTaskProgressBaseline(workspaceId: string, agentSessionId: string): void {
  if (taskProgressSnapshots.get(workspaceId)?.has(agentSessionId)) return
  try {
    const row = getDb().prepare('SELECT task_progress_baseline FROM agent_sessions WHERE id = ?').get(agentSessionId) as
      | { task_progress_baseline: string | null }
      | undefined
    if (row?.task_progress_baseline) return
  } catch {
    // The in-memory fallback below is still useful in narrow unit-test and
    // bootstrap windows where the persisted session row is unavailable.
  }
  captureTaskProgressBaseline(workspaceId, agentSessionId)
}

function consumeTaskProgressSnapshot(workspaceId: string, agentSessionId: string): TaskProgressSnapshot | undefined {
  const workspaceSnapshots = taskProgressSnapshots.get(workspaceId)
  const memorySnapshot = workspaceSnapshots?.get(agentSessionId)
  workspaceSnapshots?.delete(agentSessionId)
  if (workspaceSnapshots?.size === 0) taskProgressSnapshots.delete(workspaceId)

  try {
    const db = getDb()
    const readAndClear = db.transaction((id: string) => {
      const row = db.prepare('SELECT task_progress_baseline FROM agent_sessions WHERE id = ?').get(id) as
        | { task_progress_baseline: string | null }
        | undefined
      db.prepare('UPDATE agent_sessions SET task_progress_baseline = NULL WHERE id = ?').run(id)
      return row?.task_progress_baseline ?? null
    })
    const persistedSnapshot = parseTaskProgressSnapshot(readAndClear(agentSessionId))
    if (persistedSnapshot) return persistedSnapshot
  } catch (err) {
    console.warn('[orchestrator] Failed to consume task progress baseline:', err)
  }
  return memorySnapshot
}

function rememberResumeFailed(workspaceId: string, agentSessionId: string): void {
  const workspaceSessions = resumeFailedSessions.get(workspaceId) ?? new Set<string>()
  workspaceSessions.add(agentSessionId)
  resumeFailedSessions.set(workspaceId, workspaceSessions)
}

function consumeResumeFailed(workspaceId: string, agentSessionId: string): boolean {
  const workspaceSessions = resumeFailedSessions.get(workspaceId)
  const hadResumeFailure = workspaceSessions?.delete(agentSessionId) ?? false
  if (workspaceSessions?.size === 0) resumeFailedSessions.delete(workspaceId)
  return hadResumeFailure
}

function getDoneTaskCount(workspaceId: string): number {
  try {
    const db = getDb()
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM tasks WHERE workspace_id = ? AND status = ?')
      .get(workspaceId, 'done') as { c: number }
    return row.c
  } catch (err) {
    // Best-effort: DB closed during async teardown, or missing schema. Fall back
    // to 0 so auto-loop's done-delta stays correct (no progress).
    console.warn('[orchestrator] getDoneTaskCount failed, returning 0:', err)
    return 0
  }
}

function getTaskStateSignature(workspaceId: string): string {
  try {
    const db = getDb()
    const rows = db
      .prepare('SELECT id, status FROM tasks WHERE workspace_id = ? ORDER BY id')
      .all(workspaceId) as Array<{ id: string; status: string }>
    return JSON.stringify(rows)
  } catch (err) {
    console.warn('[orchestrator] getTaskStateSignature failed, returning empty state:', err)
    return ''
  }
}

function taskMilestone(status: string): number {
  return status === 'done' ? 2 : status === 'in_progress' ? 1 : 0
}

/** Credit each forward task milestone only once during the current loop cycle. */
function consumeMonotoneTaskProgress(workspaceId: string, snapshot: TaskProgressSnapshot | undefined): number {
  if (!snapshot) return 0
  try {
    const before = new Map(
      (JSON.parse(snapshot.stateSignature || '[]') as Array<{ id: string; status: string }>).map((task) => [
        task.id,
        taskMilestone(task.status),
      ]),
    )
    const db = getDb()
    return db.transaction(() => {
      const rows = db
        .prepare(`SELECT tasks.id, tasks.status, COALESCE(auto_loop_progress.milestone, 0) AS milestone
        FROM tasks LEFT JOIN auto_loop_progress ON auto_loop_progress.workspace_id = tasks.workspace_id
        AND auto_loop_progress.task_id = tasks.id WHERE tasks.workspace_id = ?`)
        .all(workspaceId) as Array<{
        id: string
        status: string
        milestone: number
      }>
      const record = db.prepare(`INSERT INTO auto_loop_progress (workspace_id, task_id, milestone) VALUES (?, ?, ?)
        ON CONFLICT(workspace_id, task_id) DO UPDATE SET milestone = MAX(milestone, excluded.milestone)`)
      let progressed = false
      for (const task of rows) {
        const milestone = taskMilestone(task.status)
        if (milestone > (before.get(task.id) ?? 0) && milestone > task.milestone) progressed = true
        record.run(workspaceId, task.id, milestone)
      }
      return progressed ? 1 : 0
    })()
  } catch (err) {
    console.warn('[orchestrator] Failed to record monotone task progress:', err)
    return 0
  }
}

/** Clear the in-memory done-count snapshot for a workspace (called on delete). */
export function forgetTasksDoneSnapshot(workspaceId: string): void {
  taskProgressSnapshots.delete(workspaceId)
}

/** Drop the resume-failed flag for a workspace (called on delete). */
export function forgetResumeFailed(workspaceId: string): void {
  resumeFailedSessions.delete(workspaceId)
}

/** Public reconnect snapshot: select DTO fields and detach nested JSON inputs. */
export function getPendingInputs(workspaceId: string): PendingItem[] {
  return [...(pendingQueue.get(workspaceId) ?? []), ...(parallelPending.get(workspaceId) ?? [])].map((item) => {
    const identity = {
      agentSessionId: item.agentSessionId,
      toolCallId: item.toolCallId,
      toolName: item.toolName,
    }
    // Engine tool inputs are JSON. Serialization also strips accidental callbacks.
    const input = JSON.parse(JSON.stringify((item.kind === 'question' ? item.input : item.toolInput) ?? null))
    return item.kind === 'question'
      ? { kind: 'question', ...identity, input }
      : { kind: 'permission', ...identity, toolInput: input }
  })
}

/** Drop the pending question/permission queue for a workspace (called on delete). */
export function forgetPendingQueue(workspaceId: string): void {
  pendingQueue.delete(workspaceId)
  notifyPendingChanged(workspaceId)
}

/** Drop the pre-await status snapshot for a workspace (called on delete). */
export function forgetPreAwaitStatus(workspaceId: string): void {
  preAwaitStatus.delete(workspaceId)
}

/** Drop the cached engine session id for a workspace (called on delete). */
export function forgetSessionId(workspaceId: string): void {
  sessionIds.delete(workspaceId)
  sessionLifecycleOwners.delete(workspaceId)
}

function handleEvent(
  workspaceId: string,
  agentSessionId: string,
  sourceController: SessionController | undefined,
  ev: AgentEvent,
  terminalAfterClose = false,
): void {
  if (sourceController && !terminalAfterClose) {
    if (ev.kind === 'session:ended') {
      if (pendingTerminalControllers.has(sourceController) || finalizedControllers.has(sourceController)) return
      if (
        controllers.get(workspaceId) === sourceController &&
        getReviewReturn(workspaceId, agentSessionId) &&
        ev.reason === 'completed' &&
        (ev.exitCode === 0 || ev.exitCode === null)
      ) {
        setReviewReturnPhase(
          workspaceId,
          'ready',
          null,
          isAutoLoopReview(workspaceId, agentSessionId)
            ? undefined
            : buildReviewReturnPrompt(workspaceId, agentSessionId),
        )
      }
      // Real engines may announce their logical result before their writer
      // exits. Delay all terminal effects, including review return and quota
      // retries, until SessionController confirms closure.
      if (!sourceController.isClosed && (sourceController.engineProcess?.closed || !sourceController.engineProcess)) {
        pendingTerminalControllers.add(sourceController)
        const closeDeadline = setTimeout(() => {
          if (controllers.get(workspaceId) === sourceController && !sourceController.isClosed) {
            autoLoopService.block(workspaceId, 'engine-stop-unconfirmed')
            // Report only: the controller keeps ownership until real closure.
            if (!shuttingDown)
              routeEvent(workspaceId, agentSessionId, {
                kind: 'error',
                category: 'other',
                code: 'engine_close_unconfirmed',
                message:
                  'The agent ended its turn but its process has not confirmed shutdown. The workspace stays busy until it does; stop the agent if this persists.',
              })
          }
        }, STOP_AGENT_TIMEOUT_MS)
        closeDeadline.unref?.()
        void sourceController.closed
          .then(() => {
            clearTimeout(closeDeadline)
            pendingTerminalControllers.delete(sourceController)
            finalizedControllers.add(sourceController)
            handleEvent(workspaceId, agentSessionId, sourceController, ev, true)
          })
          .catch((err) => {
            clearTimeout(closeDeadline)
            console.error('[orchestrator] Terminal recovery failed:', err)
            autoLoopService.block(workspaceId, 'engine-recovery-failed')
          })
        return
      }
      finalizedControllers.add(sourceController)
    } else if (pendingTerminalControllers.has(sourceController) || finalizedControllers.has(sourceController)) {
      return
    }
  }
  const registeredController = controllers.get(workspaceId)
  const hasReplacement =
    sourceController !== undefined && registeredController !== undefined && registeredController !== sourceController
  const sourceNoLongerOwnsWorkspace = sourceController !== undefined && registeredController !== sourceController
  const lifecycleOwnership = getSessionLifecycleOwnership(workspaceId, agentSessionId)
  const sourceIsSuperseded =
    sourceController !== undefined &&
    lifecycleOwnership !== undefined &&
    lifecycleOwnership.owner !== sourceController &&
    lifecycleOwnership.supersededControllers.has(sourceController)

  // An EVICTED controller (replaced, or timed out past STOP_AGENT_TIMEOUT_MS)
  // can continue draining buffered engine events after it has lost ownership.
  // Drop every stale non-terminal event before it reaches persistence/live
  // delivery, including the gap where no replacement is registered yet. A
  // terminal event still records session-local history; it carries a durable
  // marker only when a different controller now owns the workspace, or when
  // the latest owner already ended, so replay does not depend on transient
  // browser state.
  //
  // This does NOT cover the `stopping` window (D1): a controller mid-stop
  // stays registered as its own workspace's owner, so its events are real and
  // reach persistence/delivery below unconditionally. What must NOT happen is
  // any side effect that could resurrect the session the user just told to
  // stop — see `sourceControllerIsStopping` further down.
  if (sourceNoLongerOwnsWorkspace && ev.kind !== 'session:ended') return
  if (sourceController && ev.kind === 'session:started') {
    const conversationKey = controllerMemoryConversationKeys.get(sourceController)
    if (conversationKey) bindMemoryNativeConversation(conversationKey, ev.engineSessionId)
  }
  if (sourceController && ev.kind === 'session:ended' && terminalAfterClose)
    revokeControllerCapabilities(sourceController)
  // A controller already told to stop (D1) keeps emitting real events until it
  // actually dies — they are persisted and broadcast like any other (see
  // `routeEvent` below, unconditional). But a handful of side effects here
  // would re-arm or re-open a session the user just stopped: a new wakeup, a
  // new cron, a quota/auto-loop backoff, or a status bounce back into
  // `awaiting-user`/`executing`. Every branch that does one of those must
  // check this guard.
  const sourceControllerIsStopping = sourceController?.status === 'stopping'
  if (sourceControllerIsStopping && ev.kind === 'session:compacting') return
  const routedEvent =
    ev.kind === 'session:ended' && (hasReplacement || sourceIsSuperseded) ? { ...ev, superseded: true } : ev
  routeEvent(workspaceId, agentSessionId, routedEvent)
  const launch = sourceController ? launchOptions.get(sourceController) : undefined
  if (ev.kind === 'error') launch?.onError?.(ev.message)
  // Summary turns can read and report, but must not drive loop/quota/scheduler side effects.
  if (
    launch?.handoffGeneration &&
    !['session:started', 'session:ended', 'session:user-input-requested'].includes(ev.kind)
  )
    return

  if (
    sourceController &&
    !sourceControllerIsStopping &&
    controllers.get(workspaceId) === sourceController &&
    pendingStarts.get(workspaceId) === undefined
  ) {
    const compaction = memoryCompactionStates.get(sourceController) ?? { active: false, compactedWithoutId: false }
    if (ev.kind === 'session:compacting' && ev.active) {
      compaction.active = true
      compaction.compactedWithoutId = false
      if (ev.compactionId) compaction.activeId = ev.compactionId
      memoryCompactionStates.set(sourceController, compaction)
    } else if (ev.kind === 'session:compacted') {
      const duplicateId = ev.compactionId !== undefined && ev.compactionId === compaction.lastId
      const hasDistinctSignal =
        ev.compactionId !== undefined ? !duplicateId : compaction.active || !compaction.compactedWithoutId
      if (hasDistinctSignal) {
        const conversationKey = controllerMemoryConversationKeys.get(sourceController)
        if (conversationKey) advanceMemoryConversationEpoch(conversationKey)
        if (ev.compactionId) compaction.lastId = ev.compactionId
        compaction.compactedWithoutId = true
      }
      compaction.active = false
      compaction.activeId = undefined
      memoryCompactionStates.set(sourceController, compaction)
    }
  }

  if (sourceController && !sourceControllerIsStopping) {
    if (ev.kind === 'session:compacting' && ev.active) {
      const status = getWs(workspaceId)?.status
      if (status && ['extracting', 'brainstorming', 'executing', 'awaiting-user'].includes(status)) {
        preCompactionStatus.set(sourceController, status)
        updateWorkspaceStatus(workspaceId, 'compacting')
      }
    } else if (
      (ev.kind === 'session:compacting' && !ev.active) ||
      ev.kind === 'session:compacted' ||
      ev.kind === 'error'
    ) {
      finishCompaction(workspaceId, sourceController)
    }
  }

  // A fresh tool invocation proves this controller resumed working (for
  // example after an account change). Tool results can still drain after a
  // rejection, so they must never count as recovery.
  if (ev.kind === 'tool:call' && !sourceControllerIsStopping && getWs(workspaceId)?.status === 'quota') {
    updateWorkspaceStatus(workspaceId, 'executing')
    quotaBackoffService.cancel(workspaceId, 'completed')
    resetAutoLoopRetries(workspaceId)
    emitEphemeral(workspaceId, 'agent:quota-recovered', {})
  }

  if (ev.kind === 'rate_limit') {
    latestRateLimitInfo.set(workspaceId, ev.info)
  }

  // The normal start path captures this synchronously before engine.start.
  // Keep an idempotent fallback for engines/tests that emit session:started
  // without first going through startAgent.
  if (ev.kind === 'session:started') {
    ensureTaskProgressBaseline(workspaceId, agentSessionId)
  }

  // Legacy fallback: the built-in `ScheduleWakeup` tool (CLI tradition) isn't
  // declared by the SDK, so we intercept the tool:call event and apply the
  // side-effect ourselves. Agents should prefer `kobo__schedule_wakeup` —
  // logged here so we can monitor remaining usage.
  if (ev.kind === 'tool:call' && ev.name === 'ScheduleWakeup') {
    const input = ev.input as Record<string, unknown> | undefined
    const delay = typeof input?.delaySeconds === 'number' ? input.delaySeconds : 0
    const prompt = typeof input?.prompt === 'string' ? input.prompt : ''
    const reason = typeof input?.reason === 'string' ? input.reason : undefined
    if (delay > 0 && prompt && !sourceControllerIsStopping) {
      try {
        wakeupService.schedule(workspaceId, delay, prompt, reason, agentSessionId)
        console.warn(
          `[orchestrator] Legacy ScheduleWakeup intercepted for workspace '${workspaceId}' — agent should use kobo__schedule_wakeup instead.`,
        )
      } catch (err) {
        console.error(`[orchestrator] Legacy ScheduleWakeup failed for workspace '${workspaceId}':`, err)
      }
    }
  }

  // Same legacy bridge for the SDK's native `CronCreate`. The native tool is
  // session-only (the cron dies when the agent session exits and is not
  // persisted to disk), which makes it useless for any real "schedule a
  // recurring trigger" need. We intercept the tool:call and arm an equivalent
  // kobo cron in parallel — persistent across restarts, owned by the backend.
  if (ev.kind === 'tool:call' && ev.name === 'CronCreate') {
    const input = ev.input as Record<string, unknown> | undefined
    const prompt = typeof input?.prompt === 'string' ? input.prompt : ''
    // The SDK's exact field name has drifted across versions — try the most
    // likely candidates. If none match we log the input shape so the user
    // can extend this list.
    const expression =
      (typeof input?.cron === 'string' && input.cron) ||
      (typeof input?.schedule === 'string' && input.schedule) ||
      (typeof input?.expression === 'string' && input.expression) ||
      ''
    if (prompt && expression) {
      if (!sourceControllerIsStopping) {
        console.warn(
          `[orchestrator] Native CronCreate intercepted for workspace '${workspaceId}' — armed equivalent kobo cron. Prefer kobo__cron_create.`,
        )
        try {
          cronService.arm(workspaceId, {
            expression,
            prompt,
            label: 'from-native-CronCreate',
            agentSessionId,
          })
        } catch (err) {
          console.error('[orchestrator] Failed to mirror native CronCreate as kobo cron:', err)
        }
      }
    } else if (prompt || input) {
      console.warn(
        `[orchestrator] Native CronCreate intercepted but unrecognised input shape (workspace '${workspaceId}'):`,
        Object.keys(input ?? {}),
      )
    }
  }

  // Native `CronDelete` and `CronList` are noisy but harmless to ignore.
  // The native cron is session-only so deletion is moot once the session
  // ends; the kobo equivalents (kobo__cron_delete / kobo__cron_list) are
  // the persistent path. Log to track usage and avoid silent confusion.
  if (ev.kind === 'tool:call' && (ev.name === 'CronDelete' || ev.name === 'CronList')) {
    console.warn(
      `[orchestrator] Native ${ev.name} called on workspace '${workspaceId}' — has no effect on kobo crons. Use kobo__${ev.name === 'CronDelete' ? 'cron_delete' : 'cron_list'} instead.`,
    )
  }

  if (ev.kind === 'skills:discovered') {
    availableSkills = ev.skills
    try {
      ensureKoboHome()
      writeFileSync(getSkillsPath(), JSON.stringify(availableSkills))
    } catch (err) {
      console.error('[orchestrator] Failed to persist skills:', err)
    }
  }
  // The `[BRAINSTORM_COMPLETE]` marker is produced by both engine mappers from
  // assistant text, so it can arrive during `stop()`'s own drain — same class
  // of bug as `session:started`'s executing-bounce (D1). The whole block is
  // nothing but this status transition (no separate bookkeeping to preserve),
  // so it is entirely behind the guard; the event itself is still
  // persisted/broadcast unconditionally via `routeEvent` above.
  if (
    ev.kind === 'session:brainstorm-complete' &&
    !sourceControllerIsStopping &&
    getWs(workspaceId)?.status !== 'compacting'
  ) {
    try {
      const ws = getWs(workspaceId)
      if (ws && ws.status !== 'executing') {
        updateWorkspaceStatus(workspaceId, 'executing')
      }
    } catch (err) {
      console.error('[orchestrator] Failed to transition to executing:', err)
    }
  }
  const transferring = workspaceLifecycleReason(workspaceId) === 'session-handoff'
  const returningReview =
    (ev.kind === 'error' || ev.kind === 'session:ended') && !!getReviewReturn(workspaceId, agentSessionId)
  const quotaError = ev.kind === 'error' && (ev.category === 'quota' || /\b429\b/.test(ev.message))
  if (quotaError && !sourceControllerIsStopping && !transferring) {
    void handleQuota(workspaceId, agentSessionId)
  }
  if (
    ev.kind === 'error' &&
    !quotaError &&
    ev.category !== 'resume_failed' &&
    TRANSIENT_SERVER_ERROR_PATTERN.test(ev.message) &&
    !returningReview &&
    !transferring &&
    getWs(workspaceId)?.autoLoop &&
    !sourceControllerIsStopping
  ) {
    scheduleTransientAutoLoopRecovery(workspaceId, sourceController)
  }
  if (ev.kind === 'error' && ev.category === 'resume_failed') {
    rememberResumeFailed(workspaceId, agentSessionId)
    clearStaleEngineSessionId(workspaceId, agentSessionId)
  }
  if (ev.kind === 'session:ended') {
    if (sourceIsSuperseded && sourceController) {
      settleSupersededSessionController(workspaceId, agentSessionId, sourceController)
      return
    }
    markSessionLifecycleOwnerEnded(workspaceId, agentSessionId, sourceController)

    const isResumeFailed = consumeResumeFailed(workspaceId, agentSessionId)

    const snapshot = consumeTaskProgressSnapshot(workspaceId, agentSessionId)

    clearPendingForSession(workspaceId, agentSessionId)
    // A completed/failed SDK session cannot resolve canUseTool anymore. Drop
    // its persisted prompts too, otherwise a reconnect resurrects a panel
    // whose backend callback has already been discarded.
    purgeAllPersistedUserInputRequests(workspaceId, agentSessionId)

    if (transferring) {
      onSessionEnded(workspaceId, agentSessionId, sourceController, ev.exitCode, ev.reason, isResumeFailed)
      launch?.onEnded?.(ev)
      if (workspaceLifecycleReason(workspaceId) === 'session-handoff') {
        if (!launch?.handoffGeneration) {
          settleLoopMessages(workspaceId, agentSessionId, ev.reason === 'completed')
          if (listLoopMessages(workspaceId).some((message) => message.state === 'unknown'))
            autoLoopService.block(workspaceId, 'message-delivery-unknown')
        }
        notifyCapacityAvailable(workspaceId)
        return
      }
      // A target can finish before its ready/start promise settles. Its callback
      // completed the transfer and released ownership: process this actual work
      // session through the ordinary terminal/auto-loop path below exactly once.
    }

    // A watchdog end means Kōbō forced the stream closed after the engine
    // failed to drain. It is neither a clean completion nor evidence of an
    // agent stall. Move auto-loop work onto the existing persisted, bounded
    // transient-retry path before lifecycle cleanup observes the status.
    //
    // `!hasReplacement` is load-bearing: this recovery is workspace-scoped,
    // not session-scoped, and it runs BEFORE onSessionEnded's own superseded
    // guard. Without it, an old session timing out would flip the workspace
    // that a NEW session is already running into `quota` and arm a backoff.
    // This is not covered by `sourceControllerIsStopping`: `runWatchdog`'s
    // dead-engine branch evicts a controller from the map WITHOUT ever
    // calling `.stop()` on it, so an old controller can still be 'running'
    // by the time its own drain watchdog reports a late `session:ended`.
    const watchdogRecovery =
      !returningReview &&
      !hasReplacement &&
      ev.reason === 'watchdog' &&
      getWs(workspaceId)?.autoLoop === true &&
      autoLoopService.getStatus(workspaceId).state !== 'blocked'
    // A drain watchdog can fire mid-`stop()`: `stopController` already cancelled
    // any pending quota backoff (`quotaBackoffService.cancel(id, 'user')`), and
    // re-arming one here would resurrect a session the user just stopped — the
    // same `sourceControllerIsStopping` guard as every other revive side effect
    // in this function. `watchdogRecovery` itself stays computed unguarded: the
    // `onSessionEnded` call below independently bails out via its own
    // `wasStopping` check before its later `if (watchdogRecovery) return` use
    // could matter.
    if (watchdogRecovery && !sourceControllerIsStopping) {
      console.warn(`[auto-loop] watchdog recovery scheduled for workspace '${workspaceId}'`)
      scheduleTransientAutoLoopRecovery(workspaceId, sourceController)
    }

    // Must run BEFORE autoLoopService.onSessionEnded → spawnNextIteration →
    // startAgent, otherwise startAgent throws "Agent already running" because
    // the just-ended controller is still in the map.
    const ownsWorkspaceLifecycle = onSessionEnded(
      workspaceId,
      agentSessionId,
      sourceController,
      ev.exitCode,
      ev.reason,
      isResumeFailed,
    )

    // A technical stop deliberately skips normal loop continuation, but its
    // instructions still need a definitive delivery state after closure.
    // A superseded controller must never settle a replacement's instructions.
    let instructionIntake = false
    if (!hasReplacement) {
      instructionIntake = settleLoopMessages(workspaceId, agentSessionId, ev.reason === 'completed') > 0
      if (listLoopMessages(workspaceId).some((message) => message.state === 'unknown')) {
        restoreReviewConfiguration(workspaceId, agentSessionId)
        autoLoopService.block(workspaceId, 'message-delivery-unknown')
        if (ownsWorkspaceLifecycle) notifyCapacityAvailable(workspaceId)
        return
      }
    }
    if (!ownsWorkspaceLifecycle) return
    const progressDelta = consumeMonotoneTaskProgress(workspaceId, snapshot)

    if (returningReview) {
      const pending = getReviewReturn(workspaceId, agentSessionId)
      if (pending && sourceController?.stopCause !== 'shutdown' && sourceController?.stopCause !== 'review-recovery') {
        if (quotaBackoffService.getPending(workspaceId)) {
          setReviewReturnPhase(workspaceId, 'reviewing')
          notifyCapacityAvailable(workspaceId)
          return
        }
        if ((ev.reason === 'completed' || ev.reason === 'watchdog') && (ev.exitCode === null || ev.exitCode === 0)) {
          try {
            const prompt =
              prepareAutoLoopReviewReturn(workspaceId, agentSessionId) ??
              buildReviewReturnPrompt(workspaceId, agentSessionId)
            setReviewReturnPhase(workspaceId, 'ready', null, prompt)
            resumePendingReviewReturns(workspaceId)
          } catch (error) {
            restoreReviewConfiguration(workspaceId, agentSessionId, true)
            setReviewReturnPhase(workspaceId, 'blocked', error instanceof Error ? error.message : String(error))
          }
        } else {
          restoreReviewConfiguration(workspaceId, agentSessionId, true)
          setReviewReturnPhase(
            workspaceId,
            'blocked',
            'The review ended before completion. Retry the review or cancel the return.',
          )
        }
      }
      notifyCapacityAvailable(workspaceId)
      return
    }

    if (watchdogRecovery) {
      notifyCapacityAvailable(workspaceId)
      return
    }

    // resume_failed exits with an error but the workspace is fine (stale id
    // cleared, next iteration will start fresh) — report 'completed' to
    // auto-loop so it continues.
    const effectiveReason = isResumeFailed ? 'completed' : ev.reason
    // Capture the auto-loop flag BEFORE autoLoopService.onSessionEnded —
    // disable() clears it, and the cleanup hook needs to know whether this was
    // a mid-loop session (never cleans) or a standalone one.
    const wasAutoLoop = autoLoopService.getStatus(workspaceId).auto_loop
    // Durable manual reviews also wait for capacity. Wake them before admitting
    // another auto-loop iteration now that this controller has actually closed.
    resumePendingReviewReturns()
    autoLoopService.onSessionEnded(workspaceId, effectiveReason, progressDelta, instructionIntake, agentSessionId)
    // A slot just freed. Any auto-loop workspace parked on the concurrency
    // limit has no session of its own to bring it back; this one does it.
    autoLoopService.resumeWaitingWorkspaces()
    cleanupScriptService.onSessionEnded(workspaceId, effectiveReason, { wasAutoLoop })
  }

  if (ev.kind === 'session:user-input-requested' && !sourceControllerIsStopping) {
    if (ev.requestKind === 'question') {
      enqueuePending(workspaceId, {
        kind: 'question',
        agentSessionId,
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        input: ev.payload,
      })
    } else {
      enqueuePending(workspaceId, {
        kind: 'permission',
        agentSessionId,
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        toolInput: ev.payload,
      })
    }
    rememberPreAwaitStatus(workspaceId)
    try {
      if (getWs(workspaceId)?.status !== 'compacting') updateWorkspaceStatus(workspaceId, 'awaiting-user')
    } catch (err) {
      console.warn('[orchestrator] Failed to transition to awaiting-user:', err)
    }
  }
  if (ev.kind === 'session:started' && ev.engineSessionId) {
    sessionIds.set(workspaceId, ev.engineSessionId)
    try {
      const db = getDb()
      db.prepare('UPDATE agent_sessions SET engine_session_id = ?, model = COALESCE(?, model) WHERE id = ?').run(
        ev.engineSessionId,
        ev.model ?? null,
        agentSessionId,
      )
    } catch (err) {
      console.error('[orchestrator] Failed to persist engine session id:', err)
    }
    // Transition terminal states (completed/idle/error/quota) → executing so
    // the frontend's `sessionActive` flips and streaming messages get the
    // typing spinner. Skip while the source controller is stopping — this
    // would bounce a workspace the user just stopped back into `executing`.
    if (!sourceControllerIsStopping) {
      try {
        const ws = getWs(workspaceId)
        if (
          ws &&
          (ws.status === 'completed' || ws.status === 'idle' || ws.status === 'error' || ws.status === 'quota')
        ) {
          updateWorkspaceStatus(workspaceId, 'executing')
        }
      } catch (err) {
        // Transition may be invalid for some edge states — best-effort.
        console.warn('[orchestrator] Could not transition workspace to executing on session:started:', err)
      }
    }
  }
}

/**
 * Sessions whose session-ended hook already ran. Two paths can report the
 * same end — the watchdog's dead-engine sweep, then the engine's own late
 * `session:ended` — and the user's script must run once per session, not
 * once per report. Bounded: cleared past a size no single process reaches.
 */
const sessionEndedHookFired = new Set<string>()

function fireSessionEndedHook(
  workspaceId: string,
  agentSessionId: string,
  reason: 'completed' | 'error' | 'killed' | 'watchdog',
  exitCode: number | null,
  controller: SessionController | undefined,
): void {
  if (sessionEndedHookFired.has(agentSessionId)) return
  if (sessionEndedHookFired.size > 10_000) sessionEndedHookFired.clear()
  sessionEndedHookFired.add(agentSessionId)
  // The worktree is about to be removed by the very operation that stopped
  // this session; a script spawned in it would lose its cwd mid-run.
  const cause = controller?.stopCause
  if (cause === 'delete' || cause === 'purge') return
  void lifecycleHookService.onSessionEnded(workspaceId, {
    sessionId: agentSessionId,
    reason,
    exitCode,
    stopCause: controller?.status === 'stopping' ? (cause ?? 'user') : '',
    // Read BEFORE auto-loop reacts to this end (which may disable it): the
    // hook wants to know whether the next iteration is about to start.
    autoLoopActive: getWs(workspaceId)?.autoLoop === true,
  })
}

function onSessionEnded(
  workspaceId: string,
  agentSessionId: string,
  sourceController: SessionController | undefined,
  exitCode: number | null,
  reason: 'completed' | 'error' | 'killed' | 'watchdog',
  resumeFailed = false,
): boolean {
  // Update the agent_sessions row
  try {
    const db = getDb()
    // `status` only distinguishes completed from error, by exit code. Keep the
    // reason too: "the watchdog force-ended it", "the user stopped it" and "it
    // finished on its own" all landed on the same two values, so after the fact
    // nothing could say why a session stopped.
    db.prepare('UPDATE agent_sessions SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?').run(
      exitCode === 0 ? 'completed' : 'error',
      new Date().toISOString(),
      reason,
      agentSessionId,
    )
  } catch (err) {
    console.error('[orchestrator] Failed to update agent_sessions on exit:', err)
  }

  const registeredController = controllers.get(workspaceId)
  const isSuperseded =
    sourceController !== undefined && registeredController !== undefined && registeredController !== sourceController
  if (sourceController) preCompactionStatus.delete(sourceController)
  if (isSuperseded) return false

  if (workspaceLifecycleReason(workspaceId) === 'session-handoff') {
    if (registeredController === sourceController && sourceController?.status !== 'stopping')
      controllers.delete(workspaceId)
    return false
  }

  // A superseded end (above) is a session that was replaced, not one that
  // ended; everything past this point is a real end the user may want to act
  // on, whatever the reason — the script reads KOBO_SESSION_END_REASON.
  fireSessionEndedHook(workspaceId, agentSessionId, reason, exitCode, sourceController)

  const currentWorkspace = getWs(workspaceId)
  const preserveQuotaBackoff = currentWorkspace?.status === 'quota'
  const wasStopping = sourceController?.status === 'stopping'

  if (!wasStopping && registeredController === sourceController) {
    controllers.delete(workspaceId)
  }

  if (!preserveQuotaBackoff) {
    resetAutoLoopRetries(workspaceId)
  }

  if (wasStopping) return false

  // When the session hit quota, handleQuota() already transitioned the
  // workspace to `quota` and armed the retry via quotaBackoffService.
  // Preserve that pending backoff in the quota path; otherwise clear any
  // stale entry (defensive — shouldn't normally exist on a non-quota end).
  if (!preserveQuotaBackoff) {
    quotaBackoffService.cancel(workspaceId, 'completed')
  }

  if (preserveQuotaBackoff) {
    try {
      markWorkspaceUnread(workspaceId)
      emitEphemeral(workspaceId, 'workspace:unread', { hasUnread: true })
    } catch {
      // best-effort
    }
    return true
  }

  // `reason` is authoritative (with the SDK engine `exitCode` is often null,
  // so reason='error'+exitCode=null would otherwise map wrongly to 'completed').
  // `resumeFailed` is benign: stale id cleared, next iteration starts fresh.
  // A watchdog closure leaves the workspace idle unless the engine actually
  // failed. Auto-loop watchdog recovery keeps its bounded quota backoff via
  // the preserveQuotaBackoff branch above.
  const isErrorOutcome = !resumeFailed && (reason === 'error' || (exitCode !== null && exitCode !== 0))
  const targetStatus: WorkspaceStatus = isErrorOutcome ? 'error' : reason === 'watchdog' ? 'idle' : 'completed'
  // Skip the transition when the workspace is already in a terminal state.
  // This happens when stopAgent (or an equivalent caller) synchronously
  // normalised the status before the engine's async stop emitted session:ended
  // — typically `awaiting-user → idle`. Without this guard we'd attempt e.g.
  // `idle → completed` and log a benign error on every such manual stop.
  const currentStatus = currentWorkspace?.status
  const alreadyTerminal =
    currentStatus === 'idle' || currentStatus === 'completed' || currentStatus === 'error' || currentStatus === 'quota'
  if (!alreadyTerminal) {
    try {
      updateWorkspaceStatus(workspaceId, targetStatus)
    } catch (err) {
      console.error('[orchestrator] Failed to update workspace status on exit:', err)
    }
  }
  try {
    markWorkspaceUnread(workspaceId)
    emitEphemeral(workspaceId, 'workspace:unread', { hasUnread: true })
  } catch {
    // best-effort
  }
  return true
}

export interface AgentLaunchOptions {
  parallelReview?: { engine: string }
  /** Resume an exact source without rewriting the workspace configuration. */
  engineOverride?: string
  lifecycleOwner?: symbol
  mcpEnv?: Record<string, string>
  /** Generation turns must not settle instructions or advance loop progress. */
  handoffGeneration?: boolean
  /** Persist the prepared initial launch text, excluding memory bodies and secrets. */
  persistInitialPrompt?: boolean
  requireInputAcceptance?: boolean
  onStarted?: () => void
  onError?: (message: string) => void
  onEnded?: (event: Extract<AgentEvent, { kind: 'session:ended' }>) => void
}
const launchOptions = new WeakMap<SessionController, AgentLaunchOptions>()
const controllerProgressCapabilities = new WeakMap<SessionController, ProgressCapability>()
const controllerInternalMcpCapabilities = new WeakMap<SessionController, string>()
const controllerMemoryCapabilities = new WeakMap<SessionController, string>()
const controllerMemoryConversationKeys = new WeakMap<SessionController, string>()
const controllerMemoryContextIds = new WeakMap<SessionController, string>()
const memoryCompactionStates = new WeakMap<
  SessionController,
  {
    active: boolean
    compactedWithoutId: boolean
    activeId?: string
    lastId?: string
  }
>()

function revokeControllerCapabilities(controller: SessionController): void {
  mcpQuestions.get(controller)?.reject(new Error('Workspace session ended'))
  const internalToken = controllerInternalMcpCapabilities.get(controller)
  if (internalToken) revokeInternalMcpCapability(internalToken)
  controllerInternalMcpCapabilities.delete(controller)
  const progress = controllerProgressCapabilities.get(controller)
  if (progress) revokeProgressCapability(progress.token)
  const token = controllerMemoryCapabilities.get(controller)
  if (!token) return
  revokeMemoryCapability(token)
  controllerMemoryCapabilities.delete(controller)
}

const reviewReturnDispatchOwners = new Map<string, symbol>()

/** Resume durable review work only after the previous runtime has closed and admission allows it. */
export function resumePendingReviewReturns(onlyWorkspaceId?: string): void {
  if (isShuttingDown()) return
  resumePendingParallelReviewReturns()
  for (const pending of listReviewReturns()) {
    const id = pending.workspaceId
    if (onlyWorkspaceId && onlyWorkspaceId !== id) continue
    if (pending.phase === 'unknown' || pending.phase === 'blocked' || pending.phase === 'dispatching') continue
    const workspace = getWs(id)
    if (!workspace || !autoLoopService.canStartAutomatically(id)) continue
    try {
      if (pending.phase === 'ready') {
        const originalSession = getDb()
          .prepare('SELECT engine_session_id, engine FROM agent_sessions WHERE id = ? AND workspace_id = ?')
          .get(pending.originalSessionId, id) as { engine_session_id: string | null; engine: string | null } | undefined
        if (
          !originalSession?.engine_session_id ||
          (originalSession.engine && originalSession.engine !== pending.original.engine)
        )
          throw new Error('The original session cannot be resumed. Cancel the return and inspect the review report.')
        const prompt =
          pending.returnPrompt ??
          prepareAutoLoopReviewReturn(id, pending.reviewSessionId) ??
          buildReviewReturnPrompt(id, pending.reviewSessionId)
        setReviewReturnPhase(id, 'ready', null, prompt)
        restoreReviewConfiguration(id, undefined, true)
        const dispatchOwner = Symbol('review-return')
        reviewReturnDispatchOwners.set(id, dispatchOwner)
        startAgent(
          id,
          workspace.worktreePath,
          prompt,
          // Configured Auto resumes native state, including older durable returns.
          pending.original.engine === 'mistral-vibe' && pending.original.model === 'auto'
            ? pending.original.model
            : (pending.original.sessionModel ?? pending.original.model),
          true,
          pending.original.agentPermissionMode,
          pending.originalSessionId,
          // Vibe pins source thinking in its saved session; iteration effort is only workspace intent.
          pending.original.engine === 'mistral-vibe' ? 'auto' : pending.original.reasoningEffort,
          () => {
            if (!claimReviewReturn(id)) throw new Error('The review return is already being dispatched')
          },
          {
            requireInputAcceptance: true,
            onStarted: () => {
              if (reviewReturnDispatchOwners.get(id) !== dispatchOwner) return
              reviewReturnDispatchOwners.delete(id)
              completeReviewReturn(id)
              if (!controllers.has(id) && !getReviewReturn(id)) autoLoopService.resumeWaitingWorkspaces()
            },
            onError: (message) => {
              if (reviewReturnDispatchOwners.get(id) === dispatchOwner) setReviewReturnPhase(id, 'unknown', message)
            },
          },
        )
        updateWorkspaceStatus(id, 'executing')
        emit(id, 'user:message', { content: prompt, sender: 'system-prompt' }, pending.originalSessionId)
      } else {
        const session = getDb()
          .prepare('SELECT engine_session_id FROM agent_sessions WHERE id = ? AND workspace_id = ?')
          .get(pending.reviewSessionId, id) as { engine_session_id: string | null } | undefined
        if (!session) throw new Error('The review session no longer exists')
        const extra = getAutoLoopReviewLaunch(id, pending.reviewSessionId)
        const reviewMode = pending.review.engine === 'mistral-vibe' ? pending.review.agentPermissionMode : 'plan'
        const prompt = session.engine_session_id
          ? 'Kōbō was restarted during this report-only review. Continue the review in this same session and finish with a standalone findings summary. Do not modify, create or delete files, commit, push, or mutate memory or workspace state. Respect any native approval requests.' +
            (extra?.promptSuffix ?? '')
          : pending.reviewPrompt
        if (!prompt)
          throw new Error(
            'The review was interrupted before its native session was saved and has no durable launch prompt. Cancel and launch a new review.',
          )
        updateWorkspaceEngineConfiguration(
          id,
          pending.review.engine,
          pending.review.model,
          pending.review.reasoningEffort,
          reviewMode,
        )
        emitEphemeral(id, 'workspace:configuration', { ...pending.review, agentPermissionMode: reviewMode })
        startAgent(
          id,
          workspace.worktreePath,
          prompt,
          pending.review.model,
          !!session.engine_session_id,
          reviewMode,
          pending.reviewSessionId,
          pending.review.reasoningEffort,
          undefined,
          { mcpEnv: extra?.mcpEnv },
        )
        updateWorkspaceStatus(id, 'executing')
        emit(id, 'user:message', { content: prompt, sender: 'system-prompt' }, pending.reviewSessionId)
      }
    } catch (error) {
      restoreReviewConfiguration(id, undefined, true)
      setReviewReturnPhase(id, 'blocked', error instanceof Error ? error.message : String(error))
    }
  }
}

export function retryReviewReturn(workspaceId: string): void {
  if (getAgentStatus(workspaceId)) throw new Error('Stop the active agent before retrying the review return')
  const pending = getReviewReturn(workspaceId)
  if (!pending) throw new Error('No review return is pending')
  if (isAutoLoopReview(workspaceId, pending.reviewSessionId))
    retryAutoLoopReviewReturn(workspaceId, !pending.returnPrompt)
  setReviewReturnPhase(workspaceId, pending.returnPrompt ? 'ready' : 'reviewing')
  resumePendingReviewReturns(workspaceId)
}

export function cancelReviewReturn(workspaceId: string): void {
  reviewReturnDispatchOwners.delete(workspaceId)
  cancelReviewLaunch(workspaceId)
  cancelAutoLoopFinalReview(workspaceId, 'review-return-cancelled')
  if (!getReviewReturn(workspaceId)) return
  restoreReviewConfiguration(workspaceId)
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Spawn an agent (via the resolved engine) for a workspace. Returns
 * synchronously with the DB agent session id. The PID becomes available only
 * after `engine.start` resolves — callers should subscribe to WS events or
 * query the controller via `_getControllers()` for tests.
 */
function launchAgent(
  refused: RefusedLaunch,
  workspaceId: string,
  workingDir: string,
  prompt: string,
  model?: string,
  resume = false,
  agentPermissionMode?: 'plan' | 'bypass' | 'strict' | 'interactive',
  existingSessionId?: string,
  reasoningEffort?: string,
  beforeDispatch?: () => void,
  launch?: AgentLaunchOptions,
): StartAgentResult {
  if (isUpdateMaintenanceActive()) throw new Error('Cannot start an agent during update maintenance')
  if (shuttingDown) throw new Error('Cannot start an agent while the server is shutting down')
  assertWorkspaceLifecycleAvailable(workspaceId, launch?.lifecycleOwner)
  const workspace = getWs(workspaceId)
  if (!workspace) throw new Error(`Workspace '${workspaceId}' not found`)
  if (!launch?.parallelReview) assertWorkspaceNotCompacting(workspaceId)
  if (workspace.archivedAt) throw new Error(`Workspace '${workspaceId}' is archived`)
  if (workspace.worktreePurgedAt) throw new Error(`Workspace '${workspaceId}' worktree is purged`)
  if (workspace.ticketBlock) throw new Error(`Workspace '${workspaceId}' is waiting for another ticket`)

  const registry = launch?.parallelReview ? parallelReviewControllers : controllers
  const engineId = launch?.parallelReview?.engine ?? launch?.engineOverride ?? readWorkspaceEngineId(workspaceId)
  if (!launch?.parallelReview && existingSessionId && isParallelReviewSession(workspaceId, existingSessionId))
    throw new Error('Parallel review sessions cannot be resumed as the primary agent')
  const engine = resolveEngine(engineId)
  const restricted =
    !!launch?.parallelReview ||
    !!launch?.handoffGeneration ||
    launch?.mcpEnv?.KOBO_REVIEW_ONLY === '1' ||
    !!launch?.mcpEnv?.KOBO_FINAL_REVIEW_TOKEN ||
    getReviewReturn(workspaceId, existingSessionId) !== null
  assertEngineConfigurationSupported(engine, {
    model: model ?? workspace.model,
    reasoningEffort: reasoningEffort ?? workspace.reasoningEffort,
    agentPermissionMode: agentPermissionMode ?? workspace.agentPermissionMode,
    readOnly:
      !!launch?.handoffGeneration ||
      (restricted && engineId !== 'mistral-vibe') ||
      (agentPermissionMode ?? workspace.agentPermissionMode) === 'plan',
  })

  // "For this turn" never survives a new agent session.
  if (!launch?.parallelReview) permissionPolicyService.clearTurnPermissions(workspaceId)
  // Zombie detection: an SDK iterator hung on a never-resolved canUseTool
  // callback can leave its controller in the map after the workspace is
  // logically idle. Evict it instead of refusing the new session.
  //
  // A controller already stopping keeps ownership until its stop completes;
  // callers replacing it must await stopAgentAndWait before starting again.
  let zombieEviction: Promise<void> = Promise.resolve()
  const existingCtrl = registry.get(workspaceId)
  if (existingCtrl) {
    if (launch?.parallelReview) throw new Error('A parallel review is already running')
    if (existingCtrl.status === 'stopping') throw new Error('Agent is still stopping; retry after its stop completes')
    const wsForCheck = getWs(workspaceId)
    const status = wsForCheck?.status
    const isLogicallyDone = status === 'idle' || status === 'completed' || status === 'error' || status === 'quota'
    if (isLogicallyDone) {
      console.warn(
        `[orchestrator] Evicting zombie controller for workspace '${workspaceId}' (status=${status}, controller=${existingCtrl.status}) before starting fresh session`,
      )
      // The new engine must not touch the worktree while the zombie may still
      // be writing to it — a zombie that ignores its own stop is exactly the
      // case this path exists for. An unconfirmed stop fails the replacement.
      zombieEviction = stopAgentAndWait(workspaceId, undefined, 'replacement').then(assertAgentStopped)
      // Drop any queued pending items + persisted user-input-requested events
      // tied to the zombie's agentSessionId so the new session doesn't inherit
      // a stale queue and so a future sync replay doesn't resurrect them.
      try {
        clearPendingForSession(workspaceId, existingCtrl.agentSessionId)
        preAwaitStatus.delete(workspaceId)
        const db = getDb()
        db.prepare(
          `DELETE FROM ws_events
           WHERE workspace_id = ?
             AND session_id = ?
             AND type = 'agent:event'
             AND json_extract(payload, '$.kind') = 'session:user-input-requested'`,
        ).run(workspaceId, existingCtrl.agentSessionId)
      } catch (err) {
        console.warn('[orchestrator] Failed to purge zombie pending state:', err)
      }
    } else {
      throw new Error(`Agent already running for workspace '${workspaceId}'`)
    }
  }

  const ws = getWs(workspaceId)

  let agentSessionId: string
  let resumeFromEngineSessionId: string | undefined

  if (resume) {
    const r = resolveSessionForResume(workspaceId, existingSessionId, model, engineId)
    refused.previous = r.previous
    agentSessionId = r.agentSessionId
    resumeFromEngineSessionId = r.engineSessionId
    // Keep older DB rows attributable even when they were created pre-migration.
    getDb().prepare('UPDATE agent_sessions SET engine = ? WHERE id = ?').run(engineId, agentSessionId)
  } else {
    if (existingSessionId)
      refused.previous = getDb()
        .prepare('SELECT * FROM agent_sessions WHERE id = ? AND workspace_id = ?')
        .get(existingSessionId, workspaceId) as SessionRowSnapshot | undefined
    agentSessionId = reuseOrCreateFreshSession(workspaceId, existingSessionId, model, engineId)
  }
  refused.sessionId = agentSessionId

  // Persist before the asynchronous engine can emit its first event. This
  // survives a Kōbō restart and does not depend on SDK system:init delivery.
  if (launch?.parallelReview)
    getDb().prepare("UPDATE agent_sessions SET role='parallel-review' WHERE id=?").run(agentSessionId)
  else {
    activateSession(workspaceId, agentSessionId)
    captureTaskProgressBaseline(workspaceId, agentSessionId)
  }

  const settings = ws ? readEffectiveSettingsSafe(ws.projectPath) : readEffectiveSettingsSafe(workingDir)

  // Native review grants stay restricted independently of filesystem permissions.
  const readOnly = !!launch?.handoffGeneration || (restricted && engineId !== 'mistral-vibe')
  const effectivePermissionMode = readOnly ? 'plan' : (agentPermissionMode ?? ws?.agentPermissionMode ?? 'bypass')
  const memoryDispatchId = nanoid()
  const memoryCapability = createMemoryCapability({
    dispatchId: memoryDispatchId,
    workspaceId,
    sessionId: agentSessionId,
    engine: engine.id,
    // A resume continues its prior native conversation; a fresh dispatch starts
    // a separate context even if application session selection is reused.
    conversationKey: allocateMemoryConversationKey({
      sessionId: agentSessionId,
      engine: engine.id,
      ...(resumeFromEngineSessionId ? { nativeConversationId: resumeFromEngineSessionId } : {}),
    }),
    readOnly: effectivePermissionMode === 'plan' || restricted,
  })

  const progressCapability = createProgressCapability(workspaceId, agentSessionId)
  const internalMcpCapability = createInternalMcpCapability({
    workspaceId,
    sessionId: agentSessionId,
    readOnly: effectivePermissionMode === 'plan' || restricted,
    restricted,
    env: {
      ...launch?.mcpEnv,
      ...(restricted && engineId === 'mistral-vibe' ? { KOBO_REVIEW_ONLY: '1' } : {}),
      KOBO_MEMORY_SESSION_TOKEN: memoryCapability.token,
      KOBO_PROGRESS_SESSION_TOKEN: progressCapability.token,
      // Prompt composition only; Slack tool authorization never reads it.
      KOBO_SLACK_CHANNEL_ID: (getGlobalSettings().slackEnabled === true && ws?.slackChannelId) || undefined,
    },
  })

  const unavailableIntegrations: Array<'notion' | 'sentry'> = []
  const integrationServers = buildIntegrationMcpServers(getGlobalSettings(), engine.id, (name) =>
    unavailableIntegrations.push(name),
  )
  const options: StartOptions = {
    workspaceId,
    watchdogEnabled: getGlobalSettings().agentWatchdogEnabled === true,
    autoCompactWindow: getGlobalSettings().claudeAutoCompactWindow,
    onExitPlanMode: () => {
      if (
        engine.id !== 'claude-code' ||
        readOnly ||
        restricted ||
        shuttingDown ||
        controller.isClosed ||
        controller.status === 'stopping' ||
        registry.get(workspaceId) !== controller ||
        getGlobalSettings().autoExitPlanMode !== true
      )
        return false
      const current = getWs(workspaceId)
      if (!current || current.archivedAt || current.worktreePurgedAt) return false
      // Validate both launch tokens before changing any permission.
      if (!getMemoryCapability(memoryCapability.token)) return false
      const capability = resolveInternalMcpCapability(internalMcpCapability.token)
      const updated = updateWorkspaceEngineConfiguration(
        workspaceId,
        current.engine,
        current.model,
        current.reasoningEffort,
        'interactive',
      )
      allowMemoryCapabilityWrites(memoryCapability.token)
      capability.readOnly = false
      emitEphemeral(workspaceId, 'workspace:configuration', {
        engine: updated.engine,
        model: updated.model,
        reasoningEffort: updated.reasoningEffort,
        agentPermissionMode: updated.agentPermissionMode,
      })
      return true
    },
    workingDir,
    prompt: buildAgentPrompt(
      `${ws ? renderWorkflowPolicy(ws.workflowPolicy) : ''}\n${integrationMcpPrompt(integrationServers, unavailableIntegrations)}\n${prompt}`,
      ws?.projectPath,
    ),
    model,
    effort: reasoningEffort,
    // Cascade: explicit caller override → workspace setting → 'bypass'.
    agentPermissionMode: effectivePermissionMode,
    readOnly,
    autoLoop: !launch?.parallelReview && ws?.autoLoop === true,
    resumeFromEngineSessionId,
    backendUrl: `http://127.0.0.1:${backendPort}`,
    koboHome: (() => {
      try {
        return getKoboHome()
      } catch {
        return ''
      }
    })(),
    settings,
    mcpServers: [
      ...buildMcpServers(workspaceId, internalMcpCapability.token, internalMcpCapability.env),
      ...integrationServers,
    ],
    env: ws ? buildAgentEnv(ws.projectPath) : undefined,
  }

  // Snapshot only application-owned launch instructions. Memory is appended
  // later for provider delivery and stays out of the persistent chat event.
  if (launch?.persistInitialPrompt) {
    const initialContext = options.prompt
    let recorded = false
    options.onPromptPrepared = (instructions) => {
      if (
        recorded ||
        shuttingDown ||
        controller.isClosed ||
        controller.status === 'stopping' ||
        registry.get(workspaceId) !== controller
      )
        return
      emit(
        workspaceId,
        'user:message',
        {
          sender: 'system-prompt',
          content: [
            '# Prepared Kōbō launch instructions',
            'Application instructions prepared for this launch; provider delivery is not guaranteed. The provider’s own system preset is not shown. Retrieved memory is tracked separately in the Memory panel.',
            instructions.promptPrefix,
            instructions.systemAppend,
            initialContext,
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
        agentSessionId,
        { requirePersistence: true },
      )
      recorded = true
      // Keep the recoverable mission until the snapshot is durable; a delayed
      // launch must never erase a replacement prompt saved in the meantime.
      getDb()
        .prepare('UPDATE workspaces SET initial_prompt = NULL, updated_at = ? WHERE id = ? AND initial_prompt = ?')
        .run(new Date().toISOString(), workspaceId, prompt)
    }
  }

  try {
    beforeDispatch?.()
  } catch (error) {
    revokeInternalMcpCapability(internalMcpCapability.token)
    revokeMemoryCapability(memoryCapability.token)
    revokeProgressCapability(progressCapability.token)
    throw error
  }
  const dispatchEvent = (ev: AgentEvent) =>
    launch?.parallelReview
      ? handleParallelReviewEvent(workspaceId, controller, ev)
      : handleEvent(workspaceId, agentSessionId, controller, ev)
  let controller: SessionController
  controller = new SessionController(workspaceId, agentSessionId, engine, (ev) => dispatchEvent(ev))
  controllerInternalMcpCapabilities.set(controller, internalMcpCapability.token)
  controllerProgressCapabilities.set(controller, progressCapability)
  controllerMemoryCapabilities.set(controller, memoryCapability.token)
  controllerMemoryConversationKeys.set(controller, memoryCapability.conversationKey)
  // This promise settles only after the controller confirms actual process
  // closure, covering direct stop() paths that do not emit session:ended.
  void controller.closed
    .then(() => {
      revokeControllerCapabilities(controller)
      closeProgressCapability(progressCapability)
      controllerProgressCapabilities.delete(controller)
      // Same closed-database guard as progress bars: no engine means no running workflow.
      if (progressCapability.database.open) interruptWorkflowRunsForSession(agentSessionId)
      if (launch?.parallelReview) {
        setImmediate(() => {
          if (
            !shuttingDown &&
            parallelReviewControllers.get(workspaceId) === controller &&
            !pendingTerminalControllers.has(controller)
          )
            handleParallelReviewEvent(workspaceId, controller, {
              kind: 'session:ended',
              reason: 'error',
              exitCode: null,
            })
        })
      }
    })
    .catch((error) => console.error('[progress-bars] Failed to finalize closed launch', error))
  if (launch) launchOptions.set(controller, launch)
  if (!launch?.parallelReview) registerSessionLifecycleOwner(workspaceId, agentSessionId, controller)
  if (!existingCtrl) registry.set(workspaceId, controller)
  else pendingStarts.set(workspaceId, controller)

  // Kick off engine.start asynchronously, BEHIND the zombie eviction so the
  // new engine never runs concurrently with the one it replaces. Errors
  // surface as error events.
  void zombieEviction
    .then(() => {
      // An explicit stop can cancel this replacement while its predecessor
      // still owns the worktree. Its session row was already finalized there.
      if (existingCtrl && controller.status === 'stopping') return
      if (pendingStarts.get(workspaceId) === controller) pendingStarts.delete(workspaceId)
      assertWorkspaceLifecycleAvailable(workspaceId, launch?.lifecycleOwner)
      const current = getWs(workspaceId)
      if (!current || current.archivedAt || current.worktreePurgedAt)
        throw new Error('Workspace is no longer available')
      const registered = registry.get(workspaceId)
      if (registered && registered !== controller) throw new Error('Agent is still stopping')
      registry.set(workspaceId, controller)
      const memoryContext = launch?.handoffGeneration
        ? undefined
        : buildMemoryContext({
            workspaceId,
            sessionId: agentSessionId,
            engine: engine.id,
            dispatchId: memoryDispatchId,
            conversationKey: memoryCapability.conversationKey,
            resume: Boolean(resumeFromEngineSessionId),
            readOnly: effectivePermissionMode === 'plan' || restricted,
            mode: getGlobalSettings().memoryMode,
          })
      if (memoryContext) {
        controllerMemoryContextIds.set(controller, memoryContext.recordId)
        options.prompt = `${options.prompt}\n\n${memoryContext.prompt}`
        markMemoryContextSubmitted(memoryContext.recordId)
      }
      return controller.start(options)
    })
    .then(async () => {
      const ready = controller.engineProcess?.ready
      const contextId = controllerMemoryContextIds.get(controller)
      if (ready && contextId) {
        void ready.then(
          () => {
            if (!shuttingDown && !controller.isClosed && registry.get(workspaceId) === controller)
              markMemoryContextInitialized(contextId)
          },
          () => {
            if (!shuttingDown && !controller.isClosed && registry.get(workspaceId) === controller)
              markMemoryContextFailed(contextId)
          },
        )
      }
      // The working agent runs again: what waited since its last stop may reach it. A reviewer releases nothing.
      if (!restricted)
        void Promise.resolve(ready).then(
          () => {
            if (!shuttingDown && !controller.isClosed && registry.get(workspaceId) === controller)
              releaseHeldMessages(workspaceId)
          },
          () => {},
        )
      const pid = controller.pid
      if (pid !== undefined && !shuttingDown && !controller.isClosed && registry.get(workspaceId) === controller) {
        try {
          const db = getDb()
          db.prepare('UPDATE agent_sessions SET pid = ? WHERE id = ?').run(pid, agentSessionId)
        } catch (err) {
          console.error('[orchestrator] Failed to update pid:', err)
        }
      }
      if (launch?.onStarted && ready) await ready
      if (launch?.requireInputAcceptance && controller.engineProcess?.initialPromptAccepted) {
        try {
          await controller.engineProcess.initialPromptAccepted
        } catch (error) {
          launch.onError?.(error instanceof Error ? error.message : String(error))
          return
        }
      }
      if (!shuttingDown && controller.status !== 'stopping') launch?.onStarted?.()
    })
    .catch((err) => {
      revokeControllerCapabilities(controller)
      // A failed eviction or pre-start check never reaches engine.start: without
      // this the session:ended below waits forever on a closure nobody confirms.
      controller.abandonUnstarted()
      if (shuttingDown || (registry.get(workspaceId) !== controller && pendingStarts.get(workspaceId) !== controller))
        return
      const contextId = controllerMemoryContextIds.get(controller)
      if (contextId) markMemoryContextFailed(contextId)
      if (existingCtrl && controller.status === 'stopping') return
      console.error('[orchestrator] engine.start failed:', err)
      const message = err instanceof Error ? err.message : String(err)
      dispatchEvent({
        kind: 'error',
        category: 'spawn_failed',
        message,
      })
      dispatchEvent({
        kind: 'session:ended',
        reason: 'error',
        exitCode: null,
      })
    })
    .finally(() => {
      if (pendingStarts.get(workspaceId) === controller) pendingStarts.delete(workspaceId)
    })

  return { agentSessionId, pid: undefined }
}

/** Filled by `launchAgent` once it has written its session row. */
interface RefusedLaunch {
  sessionId?: string
  /** The reused row before the launch touched it; absent for a new row. */
  previous?: SessionRowSnapshot
}

type StartAgentArgs = Parameters<typeof launchAgent> extends [RefusedLaunch, ...infer Rest] ? Rest : never

/**
 * `launchAgent` writes its session row before `beforeDispatch` and the launch
 * options can still refuse the start. No controller exists at that point, so
 * nothing would ever close the row: undo it here. The zombie eviction it may
 * have begun is left alone, the workspace was already logically idle.
 *
 * The pending `workspaces.initial_prompt` needs no undo: it is only cleared by
 * `onPromptPrepared`, which the engine calls after a successful dispatch.
 */
export function startAgent(...args: StartAgentArgs): StartAgentResult {
  const refused: RefusedLaunch = {}
  try {
    return launchAgent(refused, ...args)
  } catch (error) {
    const { sessionId, previous } = refused
    if (sessionId) {
      try {
        const db = getDb()
        if (previous) {
          // Column names come from the row itself (schema), never from input.
          const columns = Object.keys(previous).filter((column) => column !== 'id')
          db.prepare(
            `UPDATE agent_sessions SET ${columns.map((column) => `${column} = @${column}`).join(', ')} WHERE id = @id`,
          ).run(previous)
        } else
          db.prepare(
            "UPDATE agent_sessions SET status = 'error', ended_at = ?, end_reason = 'error', activation_order = -1 WHERE id = ?",
          ).run(new Date().toISOString(), sessionId)
        taskProgressSnapshots.get(args[0])?.delete(sessionId)
      } catch (rollbackError) {
        console.error('[orchestrator] Failed to close the session of a refused launch:', rollbackError)
      }
    }
    throw error
  }
}

export class SessionCompactionError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 503 = 409,
    readonly code?: 'engine-executable-busy',
  ) {
    super(message)
  }
}

export async function compactSessionContext(workspaceId: string, sessionId: string): Promise<void> {
  const workspace = getWs(workspaceId)
  const session = getDb()
    .prepare('SELECT engine, engine_session_id, role, model, status FROM agent_sessions WHERE workspace_id=? AND id=?')
    .get(workspaceId, sessionId) as
    | (Pick<AgentSessionRow, 'engine' | 'engine_session_id'> & { role: string; model: string | null; status: string })
    | undefined
  if (!workspace || !session) throw new SessionCompactionError('Session not found in this workspace', 404)
  assertWorkspaceLifecycleAvailable(workspaceId)
  if (isShuttingDown() || workspace.archivedAt || workspace.worktreePurgedAt)
    throw new SessionCompactionError('The workspace is unavailable for compaction')
  const engineId = session.engine ?? 'claude-code'
  if (engineId !== 'claude-code' && engineId !== 'codex') throw new SessionCompactionError('Unsupported engine')
  const reviewer = session.role === 'parallel-review'
  const queue = reviewer ? parallelPending : pendingQueue
  if (queue.get(workspaceId)?.some((item) => item.agentSessionId === sessionId))
    throw new SessionCompactionError('Answer the pending question or permission before compacting')

  const live = (reviewer ? parallelReviewControllers : controllers).get(workspaceId)
  if (live?.agentSessionId === sessionId) {
    if (!live.engineProcess?.compactContext)
      throw new SessionCompactionError('Wait for the current agent to finish before compacting this conversation')
    if (
      !live.runningLlm ||
      pendingTerminalControllers.has(live) ||
      pendingStarts.has(workspaceId) ||
      manualCompactions.has(live) ||
      (reviewer ? parallelCompacting.has(live) : ['awaiting-user', 'compacting'].includes(workspace.status))
    )
      throw new SessionCompactionError('The session is stopping, waiting for input, or already compacting')
    manualCompactions.add(live)
    try {
      await live.engineProcess.compactContext()
    } finally {
      manualCompactions.delete(live)
    }
    return
  }

  const nativeId = session.engine_session_id
  if (
    reviewer ||
    session.status === 'running' ||
    !nativeId ||
    controllers.has(workspaceId) ||
    parallelReviewControllers.has(workspaceId) ||
    pendingStarts.has(workspaceId)
  )
    throw new SessionCompactionError('Wait for workspace agents to finish before compacting this conversation')

  // Maintenance owns the worktree until native closure, without reopening the session or firing end hooks.
  await withWorkspaceLifecycleGuard(workspaceId, async () => {
    let compacted = false
    const engine = resolveEngine(engineId)
    const options: StartOptions = {
      workspaceId,
      workingDir: workspace.worktreePath,
      prompt: '',
      model: session.model ?? undefined,
      readOnly: true,
      agentPermissionMode: 'plan',
      compactOnly: true,
      resumeFromEngineSessionId: nativeId,
      backendUrl: `http://127.0.0.1:${backendPort}`,
      koboHome: getKoboHome(),
      settings: readEffectiveSettingsSafe(workspace.projectPath),
      watchdogEnabled: true,
    }
    try {
      for (let attempt = 0; ; attempt++) {
        let busy = false
        let started = false
        let failure: string | undefined
        const controller = new SessionController(workspaceId, sessionId, engine, (event) => {
          if (
            event.kind === 'session:started' ||
            event.kind === 'session:compacting' ||
            event.kind === 'session:compacted'
          )
            started = true
          if (event.kind === 'error') failure = event.message
          if (event.kind === 'session:compacted' && !compacted) {
            compacted = true
            advanceMemoryConversationEpoch(
              allocateMemoryConversationKey({ sessionId, engine: engineId, nativeConversationId: nativeId }),
            )
            routeEvent(workspaceId, sessionId, event)
          }
          if (event.kind === 'session:compacting' || event.kind === 'session:context-usage')
            routeEvent(workspaceId, sessionId, event)
        })
        stoppedSessionCompactions.set(workspaceId, controller)
        try {
          await controller.start({
            ...options,
            onNativeSpawn(state) {
              if (state === 'started') started = true
              else busy = true
            },
          })
          await controller.closed
          if (!compacted) throw new Error(failure ?? 'The engine closed without confirming compaction')
          return
        } catch (error) {
          if (!busy || started) throw error
          if (attempt < 3) await delay(150 * 2 ** attempt)
          if (controller.status === 'stopping' || isShuttingDown())
            throw new SessionCompactionError('Compaction was stopped')
          if (attempt === 3)
            throw new SessionCompactionError(
              'The engine executable is being updated. Try again shortly.',
              503,
              'engine-executable-busy',
            )
        }
      }
    } finally {
      stoppedSessionCompactions.delete(workspaceId)
      routeEvent(workspaceId, sessionId, { kind: 'session:compacting', active: false })
    }
  })
}

/**
 * Soft-interrupt the running agent by sending SIGINT. The session remains
 * alive — the current tool call is aborted and the agent waits for the next
 * user message.
 */
export function interruptAgent(workspaceId: string, options: InterruptAgentOptions = {}): void {
  if (options.expectedSessionId && isParallelReviewSession(workspaceId, options.expectedSessionId)) {
    const reviewer = parallelReviewControllers.get(workspaceId)
    if (!reviewer || reviewer.agentSessionId !== options.expectedSessionId || reviewer.status !== 'running')
      throw new InterruptAgentError('Review session is no longer active', 'session_not_active')
    reviewer.interrupt()
    return
  }
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) {
    throw new InterruptAgentError(`No agent running for workspace '${workspaceId}'`, 'no_agent_running')
  }
  if (options.expectedSessionId !== undefined && ctrl.agentSessionId !== options.expectedSessionId) {
    throw new InterruptAgentError(
      `Session '${options.expectedSessionId}' is not active for workspace '${workspaceId}'`,
      'session_not_active',
    )
  }
  try {
    ctrl.interrupt()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new InterruptAgentError(
      `Failed to interrupt agent for workspace '${workspaceId}': ${message}`,
      'interrupt_failed',
    )
  }
  if (options.disableAutoLoop && autoLoopService.getStatus(workspaceId).auto_loop) {
    autoLoopService.disable(workspaceId, 'user-action')
  }
}

/** Stop a workflow run through the live controller of its own session. */
export async function stopWorkflowTask(
  workspaceId: string,
  sessionId: string,
  taskId: string,
): Promise<'requested' | 'no-controller'> {
  const ctrl = [controllers.get(workspaceId), parallelReviewControllers.get(workspaceId)].find(
    (candidate) => candidate?.agentSessionId === sessionId && !candidate.isClosed,
  )
  if (!ctrl) return 'no-controller'
  return (await ctrl.stopTask(taskId)) ? 'requested' : 'no-controller'
}

/**
 * Stop one running sub-agent (by its canonical id: task id or tool call id)
 * or, without id, every running sub-agent. The main turn keeps running.
 * Returns the number of sub-agents a stop was requested for.
 */
export function stopSubagents(workspaceId: string, id?: string): number {
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) {
    throw new StopSubagentsError(`No agent running for workspace '${workspaceId}'`, 'no_agent_running')
  }
  let stopped: number | undefined
  try {
    stopped = ctrl.stopSubagents(id === undefined ? undefined : [id])
  } catch (err) {
    // A controller whose engine has not started yet has nothing to stop.
    const message = err instanceof Error ? err.message : String(err)
    throw new StopSubagentsError(`No agent running for workspace '${workspaceId}': ${message}`, 'no_agent_running')
  }
  if (stopped === undefined) {
    throw new StopSubagentsError(
      `The agent engine of workspace '${workspaceId}' cannot stop a single sub-agent`,
      'unsupported',
    )
  }
  if (id !== undefined && stopped === 0) {
    throw new StopSubagentsError(
      `Sub-agent '${id}' is not running for workspace '${workspaceId}'`,
      'subagent_not_running',
    )
  }
  return stopped
}

/** Bound the caller's wait, retaining ownership until actual engine shutdown. */
export const STOP_AGENT_TIMEOUT_MS = 15_000

export type { StopAgentOutcome } from '../../utils/agent-stop-result.js'

async function stopController(workspaceId: string, ctrl: SessionController, cause: StopCause = 'user'): Promise<void> {
  revokeControllerCapabilities(ctrl)
  ctrl.stopCause = cause
  restoreReviewConfiguration(workspaceId, ctrl.agentSessionId, cause === 'shutdown' || cause === 'review-recovery')
  preCompactionStatus.delete(ctrl)

  // Normalize the state synchronously so callers (archive, delete, manual
  // stop) see a clean workspace immediately — without waiting for the async
  // controller.stop() → session:ended round-trip, which onSessionEnded skips
  // entirely for a controller already in `stopping` state (see `wasStopping`
  // there). Every status that implies a live agent must be covered here —
  // the same four covered by boot-time reconciliation — or a manual stop
  // from `executing`/`brainstorming`/`extracting` leaves the workspace
  // stuck showing "agent busy" with nothing left to ever clear it.
  //   1. drop queued pending items for this session,
  //   2. purge persisted `session:user-input-requested` events so a F5 can't
  //      resurrect zombie panels,
  //   3. transition the workspace out of the active status (→ idle) so
  //      badges and unarchive don't leave a stuck status.
  // Steps 1-2 are `awaiting-user`-specific: they only make sense when the
  // session actually left a pending question/permission behind.
  const wsBefore = getWs(workspaceId)
  const activeStatuses: WorkspaceStatus[] = ['executing', 'brainstorming', 'extracting', 'awaiting-user', 'compacting']
  if (wsBefore && activeStatuses.includes(wsBefore.status)) {
    if (wsBefore.status === 'awaiting-user' || wsBefore.status === 'compacting') {
      clearPendingForSession(workspaceId, ctrl.agentSessionId)
      purgeAllPersistedUserInputRequests(workspaceId, ctrl.agentSessionId)
    }
    try {
      updateWorkspaceStatus(workspaceId, 'idle')
    } catch (err) {
      console.warn(`[orchestrator] Failed to normalize ${wsBefore.status} → idle on stop:`, err)
    }
  }

  // D1 — the controller stays REGISTERED for the whole stop, in `stopping`
  // state. Removing it up-front (as we used to) made the only "is an agent
  // running?" signal of the system lie for the entire teardown window: cron
  // and auto-loop could start a second agent on the same worktree, and delete
  // could pull the worktree from under a process still writing to it.
  await ctrl.stop()
  if (controllers.get(workspaceId) === ctrl) {
    controllers.delete(workspaceId)
    notifyCapacityAvailable(workspaceId)
  }
}

/**
 * Race an arbitrary promise against a bounded deadline. Resolves to the
 * winner's value; if the deadline wins, `onTimeout()` supplies the value
 * instead. The timer is always cleared. Single source of
 * truth for the "stop, but not forever" pattern: both `stopWithTimeout` and
 * `stopAgentAndWait` used to hand-roll their own `Promise.race` + timer, two
 * copies of the same logic that could silently drift apart.
 */
async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Stop the agent and wait for it to actually die. Every caller that mutates
 * the worktree afterwards — delete, archive, purge, setup script, engine
 * switch — MUST use this: the fire-and-forget `stopAgent` returns while the
 * engine may still be writing files.
 */
export async function stopAgentAndWait(
  workspaceId: string,
  timeoutMs: number = STOP_AGENT_TIMEOUT_MS,
  /** Only `user` disables auto-loop; technical stops preserve its persisted intent. */
  cause: StopCause = 'user',
): Promise<StopAgentOutcome> {
  const compact = stoppedSessionCompactions.get(workspaceId)
  const compactStop = compact?.stop()
  const stopReviewer = ['user', 'delete', 'purge', 'archive', 'setup', 'shutdown'].includes(cause)
  const reviewer = stopReviewer ? parallelReviewControllers.get(workspaceId) : undefined
  const reviewStop = reviewer ? stopParallelReviewController(workspaceId, reviewer, cause) : Promise.resolve()
  if (stopReviewer && cause !== 'shutdown' && getParallelReview(workspaceId)) cancelParallelReviewReturn(workspaceId)
  if (['user', 'delete', 'purge', 'archive'].includes(cause)) cancelReviewReturn(workspaceId)
  const finishHandoffStop = ['user', 'delete', 'purge', 'archive'].includes(cause)
    ? requestHandoffStop(workspaceId)
    : undefined
  const pending = pendingStarts.get(workspaceId)
  let pendingStop = Promise.resolve()
  if (pending) {
    pendingStarts.delete(workspaceId)
    revokeControllerCapabilities(pending)
    pending.stopCause = cause
    pendingStop = pending.stop().then(() => {
      handleEvent(workspaceId, pending.agentSessionId, pending, {
        kind: 'session:ended',
        reason: 'killed',
        exitCode: null,
      })
    })
  }
  const ctrl = controllers.get(workspaceId)
  const controllerStop = ctrl ? stopController(workspaceId, ctrl, cause) : Promise.resolve()
  // Cancel synchronously, including schedules whose controller already exited.
  // A Promise executor contains DB failures within the bounded stop outcome.
  // Shutdown only suspends timers: persisted intent belongs to the next boot.
  const cancelSchedules = new Promise<void>((resolve) => {
    if (cause !== 'shutdown') {
      if (cause === 'user' || cause === 'setup') holdQueuedMessages(workspaceId)
      if (cause !== 'handoff') wakeupService.cancel(workspaceId, 'stopped')
      quotaBackoffService.cancel(workspaceId, 'user')
    }
    resolve()
  })
  // Mark every controller as stopping before the disable hook can run. Persist
  // the user's intent even for a loop waiting for capacity with no controller.
  const disableLoop =
    cause === 'user'
      ? Promise.resolve().then(() => autoLoopService.disable(workspaceId, 'user-action'))
      : Promise.resolve()

  const outcome = await raceWithTimeout<StopAgentOutcome>(
    Promise.all([pendingStop, controllerStop, reviewStop, compactStop, cancelSchedules, disableLoop]).then(
      () => (ctrl || pending || reviewer || compact ? ('stopped' as const) : ('not-running' as const)),
      (err) => {
        console.error(`[orchestrator] controller.stop failed for '${workspaceId}':`, err)
        return 'failed' as const
      },
    ),
    timeoutMs,
    () => 'timeout',
  )
  if (outcome === 'timeout') {
    console.error(`[orchestrator] Agent '${workspaceId}' did not stop within ${timeoutMs}ms; retaining its controller`)
  }
  finishHandoffStop?.(outcome)
  return outcome
}

/**
 * Fire-and-forget stop, for the few callers that cannot await (WebSocket
 * handlers). Anything that touches the worktree afterwards must call
 * `stopAgentAndWait` instead. Escalation is the engine's business — Kōbō has
 * no graduated SIGTERM/SIGKILL path of its own.
 */
export function stopAgent(workspaceId: string): void {
  const ctrl = controllers.get(workspaceId)
  if (!ctrl && !parallelReviewControllers.has(workspaceId) && !stoppedSessionCompactions.has(workspaceId)) {
    throw new Error(`No agent running for workspace '${workspaceId}'`)
  }
  void stopAgentAndWait(workspaceId).catch((err) => {
    console.error('[orchestrator] stopAgent failed:', err)
  })
}

/** Stop every live engine before process shutdown, with a bounded wait per engine. */
export async function stopAllAgents(timeoutMs = 3_000): Promise<void> {
  quotaBackoffService.suspendForShutdown()
  wakeupService.suspendForShutdown()
  cronService.suspendForShutdown()
  shuttingDown = true
  suspendHandoffTransfers()
  if (capacityTimer) clearTimeout(capacityTimer)
  capacityTimer = undefined
  stoppedCapacityOwners.clear()
  // No per-workspace try/catch here: unlike the pre-D1 shutdown path,
  // `stopAgentAndWait` never rejects — every internal failure (a rejecting
  // `controller.stop()`, or the bounded deadline firing) is already converted
  // into a logged, returned `StopAgentOutcome`
  // instead of a thrown error. A wrapping catch here would be unreachable
  // dead code pretending to guard against a failure mode that can't occur.
  await Promise.all([...agentWorkspaceIds()].map((workspaceId) => stopAgentAndWait(workspaceId, timeoutMs, 'shutdown')))
}

export function getRunningLlms(workspaceId: string) {
  const primary = controllers.get(workspaceId)?.runningLlm
  const review = parallelReviewControllers.get(workspaceId)?.runningLlm
  return [
    ...(primary ? [{ role: 'primary', ...primary }] : []),
    ...(review ? [{ role: 'parallel-review', ...review }] : []),
  ]
}

/** All three maps are keyed by workspace id: a primary and its parallel reviewer count once. */
function agentWorkspaceIds(): Set<string> {
  return new Set([
    ...controllers.keys(),
    ...pendingStarts.keys(),
    ...parallelReviewControllers.keys(),
    ...stoppedSessionCompactions.keys(),
  ])
}

/**
 * Operator-requested stop before a host update. Same `shutdown` cause as
 * process shutdown (durable intent is kept), but Kōbō itself keeps running:
 * no `shuttingDown`, no scheduler suspension, so a refused update leaves
 * the server fully operational.
 */
export async function stopAgentsForUpdate(
  timeoutMs = STOP_AGENT_TIMEOUT_MS,
): Promise<{ stopped: number; unconfirmed: number }> {
  const outcomes = await Promise.all(
    [...agentWorkspaceIds()].map((workspaceId) => stopAgentAndWait(workspaceId, timeoutMs, 'shutdown')),
  )
  const unconfirmed = outcomes.filter((outcome) => outcome === 'timeout' || outcome === 'failed').length
  return { stopped: outcomes.length - unconfirmed, unconfirmed }
}

/** Automatic continuations must preserve their durable intent during teardown. */
export function isShuttingDown(): boolean {
  return shuttingDown || isUpdateMaintenanceActive()
}

/** Distinct workspaces with a live, starting or reviewing controller (update trigger check). */
export function agentCountForUpdate(): number {
  return agentWorkspaceIds().size
}

/**
 * Reservation predicate after a confirmed forced stop: no runtime and no running
 * session row. Workspace status is not consulted; startup reconciliation settles it.
 */
export function isIdleForForcedUpdate(): boolean {
  if (shuttingDown || agentWorkspaceIds().size) return false
  return !getDb().prepare("SELECT 1 FROM agent_sessions WHERE status = 'running' LIMIT 1").get()
}

/** Used synchronously by update reservation; include runtimes still closing and pending replacements. */
export function isIdleForUpdate(): boolean {
  return (
    isIdleForForcedUpdate() &&
    !getDb()
      .prepare(
        "SELECT 1 FROM workspaces WHERE status IN ('extracting','brainstorming','executing','compacting') LIMIT 1",
      )
      .get()
  )
}

export function resumeAfterUpdateMaintenance(): void {
  notifyCapacityAvailable('')
}

/** Deliver a scheduled check without stopping background work or cancelling the wakeup as user input. */
export function sendWakeupIfWaiting(workspaceId: string, content: string, expectedSessionId?: string): boolean {
  if (workspaceLifecycleReason(workspaceId) === 'session-handoff') return false
  const ctrl = controllers.get(workspaceId)
  if (ctrl?.status !== 'running') return false
  if (expectedSessionId && ctrl.agentSessionId !== expectedSessionId) return false
  const workspace = getWs(workspaceId)
  if (!workspace || workspace.archivedAt || workspace.worktreePurgedAt) return false
  if (workspace.status === 'awaiting-user' || workspace.status === 'quota' || workspace.status === 'compacting')
    return false
  if (!ctrl.engineProcess?.sendWakeupIfWaiting?.(content)) return false
  emit(workspaceId, 'user:message', { content, sender: 'system-prompt' }, ctrl.agentSessionId)
  return true
}

/**
 * Deliver a due wakeup to the session that is currently working, the same way
 * a forced chat message steers it. Resolves false when nothing was delivered
 * (human input pending, compaction, wrong session, engine without live
 * steering): the caller keeps the wakeup and retries later.
 */
export async function deliverWakeupToActiveSession(
  workspaceId: string,
  content: string,
  expectedSessionId?: string,
): Promise<boolean> {
  if (sendWakeupIfWaiting(workspaceId, content, expectedSessionId)) return true
  if (workspaceLifecycleReason(workspaceId) === 'session-handoff') return false
  const ctrl = controllers.get(workspaceId)
  if (ctrl?.status !== 'running') return false
  if (expectedSessionId && ctrl.agentSessionId !== expectedSessionId) return false
  const workspace = getWs(workspaceId)
  if (!workspace || workspace.archivedAt || workspace.worktreePurgedAt) return false
  if (workspace.status === 'awaiting-user' || workspace.status === 'quota' || workspace.status === 'compacting')
    return false
  try {
    ctrl.assertImmediateMessageSupported()
  } catch {
    return false
  }
  await ctrl.sendMessage(content)
  emit(workspaceId, 'user:message', { content, sender: 'system-prompt' }, ctrl.agentSessionId)
  return true
}

/** Reject unsupported steering before saving attachments or recording dispatch. */
export function assertImmediateMessageSupported(workspaceId: string): void {
  controllers.get(workspaceId)?.assertImmediateMessageSupported()
}

/** False while a question waits for its answer, or while the controller starts, stops or closes. */
export function canReceiveQueuedMessage(workspaceId: string): boolean {
  if (shuttingDown || pendingQueue.get(workspaceId)?.length || pendingStarts.has(workspaceId)) return false
  const controller = controllers.get(workspaceId)
  return !controller || (controller.status !== 'stopping' && !pendingTerminalControllers.has(controller))
}

/** Write a user message to the running agent. */
export async function sendMessage(
  workspaceId: string,
  content: string,
  expectedSessionId?: string,
  beforeDispatch?: () => void,
): Promise<void> {
  assertWorkspaceLifecycleAvailable(workspaceId)
  if (expectedSessionId && isParallelReviewSession(workspaceId, expectedSessionId)) {
    await sendParallelReviewMessage(workspaceId, expectedSessionId, content, beforeDispatch)
    return
  }
  assertWorkspaceNotCompacting(workspaceId)
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) {
    throw new Error(`No agent running for workspace '${workspaceId}'`)
  }
  if (expectedSessionId && ctrl.agentSessionId !== expectedSessionId) {
    throw new Error(`Session '${expectedSessionId}' is not active for workspace '${workspaceId}'`)
  }
  ctrl.assertImmediateMessageSupported()
  // A pending wakeup survives chat: only Stop, archive, delete or an explicit cancel removes it.
  await ctrl.sendMessage(content, beforeDispatch)
}

/**
 * Deliver a prompt without racing a controller that is already shutting down.
 * A failed steering attempt is ambiguous until the captured controller leaves
 * the registry: only its removal authorizes a caller to start a resume.
 */
export type FallbackDeliveryResult = { status: 'sent'; sessionId: string } | { status: 'stopped' }

export async function sendMessageForFallback(workspaceId: string, content: string): Promise<FallbackDeliveryResult> {
  assertWorkspaceLifecycleAvailable(workspaceId)
  assertWorkspaceNotCompacting(workspaceId)
  const capturedController = controllers.get(workspaceId)
  if (!capturedController) return { status: 'stopped' }
  try {
    await capturedController.sendMessage(content)
    return { status: 'sent', sessionId: capturedController.agentSessionId }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    assertWorkspaceLifecycleAvailable(workspaceId)
    assertWorkspaceNotCompacting(workspaceId)
    const deadline = Date.now() + FALLBACK_CONTROLLER_TURNOVER_TIMEOUT_MS
    while (controllers.get(workspaceId) === capturedController) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for agent controller turnover for workspace '${workspaceId}' (delivery failed: ${reason})`,
          { cause: error },
        )
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(FALLBACK_CONTROLLER_TURNOVER_POLL_MS, remaining))
      })
    }

    const replacementController = controllers.get(workspaceId)
    if (!replacementController) return { status: 'stopped' }
    assertWorkspaceLifecycleAvailable(workspaceId)
    assertWorkspaceNotCompacting(workspaceId)
    await replacementController.sendMessage(content)
    return { status: 'sent', sessionId: replacementController.agentSessionId }
  }
}

/**
 * Error shapes that all mean the same thing to a chat sender: this workspace
 * has no agent able to receive a message right now, so the correct reaction is
 * to resume a session — never to reject and drop what the user typed.
 *
 * `Claude input stream is closed` / `Claude agent is no longer running` are
 * exactly what the Claude engine throws after a one-prompt-one-turn session
 * closed its stdin. The former literal `includes('No agent running')` test
 * missed both, and the message vanished with no feedback at all.
 *
 * The third pattern is built from `AGENT_NO_LONGER_RUNNING_TEXT`
 * (`engines/types.ts`) rather than hardcoded again here: the Codex engine's
 * `sendMessage` throws `Codex ${AGENT_NO_LONGER_RUNNING_TEXT}` once its
 * session has fully ended (JSON-RPC peer closed, child killed) and a message
 * arrives afterward — the same "resume, don't reject" situation Claude hits,
 * reusing this one already-recognized shape instead of adding a fourth,
 * engine-specific string to maintain here.
 *
 * Deliberately EXCLUDED: `SessionController is stopping` and
 * `SessionController not started` (Claude), and Codex's own
 * `Codex session is not ready to receive a message` (thrown before its first
 * turn is established). Resuming any of those would spawn a second agent on
 * a worktree that is mid-teardown or mid-startup, or mask a genuine startup
 * failure behind a resume loop. Those stay visible rejections.
 */
const AGENT_UNAVAILABLE_PATTERNS = [
  /no agent running/i,
  /input stream is closed/i,
  new RegExp(AGENT_NO_LONGER_RUNNING_TEXT, 'i'),
] as const

export function isParallelReviewSession(workspaceId: string, sessionId: string): boolean {
  return !!getDb()
    .prepare("SELECT 1 FROM agent_sessions WHERE workspace_id=? AND id=? AND role='parallel-review'")
    .get(workspaceId, sessionId)
}

export function isParallelReviewCompacting(workspaceId: string): boolean {
  const controller = parallelReviewControllers.get(workspaceId)
  return !!controller && parallelCompacting.has(controller)
}

export function hasParallelReviewController(workspaceId: string): boolean {
  return parallelReviewControllers.has(workspaceId)
}

function handleParallelReviewEvent(workspaceId: string, controller: SessionController, event: AgentEvent): void {
  if (shuttingDown || parallelReviewControllers.get(workspaceId) !== controller || finalizedControllers.has(controller))
    return
  const sessionId = controller.agentSessionId
  if (event.kind === 'session:ended') {
    if (pendingTerminalControllers.has(controller)) return
    pendingTerminalControllers.add(controller)
    const report = getParallelReview(workspaceId)
    if (
      report?.reviewSessionId === sessionId &&
      report.phase === 'reviewing' &&
      event.reason === 'completed' &&
      !controller.stopCause &&
      (event.exitCode === 0 || event.exitCode === null)
    )
      setParallelReviewPhase(workspaceId, 'closing', null, buildReviewReturnPrompt(workspaceId, sessionId))
    // A result is not a process exit: retain ownership and all lifecycle guards until closure.
    void controller.closed
      .then(() => {
        if (parallelReviewControllers.get(workspaceId) !== controller) return
        finalizedControllers.add(controller)
        parallelReviewControllers.delete(workspaceId)
        parallelPending.delete(workspaceId)
        notifyPendingChanged(workspaceId)
        if (shuttingDown) return
        purgeAllPersistedUserInputRequests(workspaceId, sessionId)
        routeEvent(workspaceId, sessionId, { ...event, sessionRole: 'parallel-review' })
        getDb()
          .prepare('UPDATE agent_sessions SET status=?, ended_at=?, end_reason=? WHERE id=?')
          .run(event.reason === 'completed' ? 'completed' : 'error', new Date().toISOString(), event.reason, sessionId)
        const pending = getParallelReview(workspaceId)
        if (pending?.reviewSessionId === sessionId && ['reviewing', 'closing', 'ready'].includes(pending.phase)) {
          if (
            event.reason === 'completed' &&
            !controller.stopCause &&
            (event.exitCode === 0 || event.exitCode === null)
          ) {
            setParallelReviewPhase(
              workspaceId,
              pending.returnToSession ? 'ready' : 'completed',
              null,
              buildReviewReturnPrompt(workspaceId, sessionId),
            )
            dispatchParallelReviewReturnInBackground(workspaceId)
            // Forced update stop (Kōbō keeps running): settle a saved report as startup recovery would,
            // so a refused update never leaves it stuck in `closing`. Delivery waits for admission.
          } else if (controller.stopCause === 'shutdown' && pending.phase === 'closing' && pending.returnPrompt)
            setParallelReviewPhase(workspaceId, pending.returnToSession ? 'ready' : 'completed')
          else setParallelReviewPhase(workspaceId, 'interrupted', 'Review did not complete')
        }
        notifyCapacityAvailable()
      })
      .catch((error) => console.error('[parallel-review] Closure failed', error))
    return
  }
  if (pendingTerminalControllers.has(controller)) return
  routeEvent(workspaceId, sessionId, { ...event, sessionRole: 'parallel-review' })
  if (event.kind === 'session:started') {
    getDb()
      .prepare('UPDATE agent_sessions SET engine_session_id=?, model=COALESCE(?, model) WHERE id=?')
      .run(event.engineSessionId, event.model ?? null, sessionId)
    const key = controllerMemoryConversationKeys.get(controller)
    if (key) bindMemoryNativeConversation(key, event.engineSessionId)
  }
  if (controller.status === 'stopping') return
  if (event.kind === 'session:compacting') {
    if (event.active) {
      parallelCompacting.add(controller)
      const state = memoryCompactionStates.get(controller) ?? { active: false, compactedWithoutId: false }
      state.active = true
      memoryCompactionStates.set(controller, state)
    } else parallelCompacting.delete(controller)
  }
  if (event.kind === 'session:compacted') {
    parallelCompacting.delete(controller)
    const key = controllerMemoryConversationKeys.get(controller)
    const state = memoryCompactionStates.get(controller)
    if (
      key &&
      (event.compactionId ? event.compactionId !== state?.lastId : !state || state.active || !state.compactedWithoutId)
    ) {
      advanceMemoryConversationEpoch(key)
      memoryCompactionStates.set(controller, { active: false, compactedWithoutId: true, lastId: event.compactionId })
    }
  }
  if (event.kind === 'session:compacting' || event.kind === 'session:compacted') {
    const status = getParallelReviewStatus(workspaceId)
    if (status) emitEphemeral(workspaceId, 'review:parallel-status', status)
  }
  if (event.kind === 'session:user-input-requested') {
    const items = parallelPending.get(workspaceId) ?? []
    if (!items.some((item) => item.toolCallId === event.toolCallId)) {
      items.push(
        event.requestKind === 'question'
          ? {
              kind: 'question',
              agentSessionId: sessionId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.payload,
            }
          : {
              kind: 'permission',
              agentSessionId: sessionId,
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              toolInput: event.payload,
            },
      )
      parallelPending.set(workspaceId, items)
      notifyPendingChanged(workspaceId)
    }
  }
}

function resolveParallelInput(
  workspaceId: string,
  sessionId: string,
  toolCallId: string | undefined,
  kind: 'question' | 'permission',
  response: import('./engines/types.js').PendingUserInputResponse,
): void {
  const controller = parallelReviewControllers.get(workspaceId)
  if (!controller || controller.agentSessionId !== sessionId || controller.status !== 'running')
    throw new Error('Review session is no longer active')
  const items = parallelPending.get(workspaceId) ?? []
  const index = items.findIndex(
    (item) => item.agentSessionId === sessionId && item.kind === kind && item.toolCallId === toolCallId,
  )
  if (index < 0 || !toolCallId) throw new Error('No matching review input request')
  if (!controller.engineProcess?.resolvePendingUserInput(toolCallId, response))
    throw new Error('No pending review callback')
  items.splice(index, 1)
  notifyPendingChanged(workspaceId)
  getDb()
    .prepare(
      "DELETE FROM ws_events WHERE workspace_id=? AND session_id=? AND type='agent:event' AND json_extract(payload, '$.kind')='session:user-input-requested' AND json_extract(payload, '$.toolCallId')=?",
    )
    .run(workspaceId, sessionId, toolCallId)
}

async function sendParallelReviewMessage(
  workspaceId: string,
  sessionId: string,
  content: string,
  beforeDispatch?: () => void,
): Promise<void> {
  const controller = parallelReviewControllers.get(workspaceId)
  const check = () => {
    assertWorkspaceLifecycleAvailable(workspaceId)
    if (
      !controller ||
      parallelReviewControllers.get(workspaceId) !== controller ||
      controller.agentSessionId !== sessionId ||
      controller.status !== 'running' ||
      pendingTerminalControllers.has(controller) ||
      controller.isClosed
    )
      throw new Error('Review session is no longer active; no message was sent')
    if (parallelCompacting.has(controller) || parallelPending.get(workspaceId)?.length)
      throw new Error('Review is waiting for input or compacting')
  }
  check()
  await controller!.sendMessage(content, () => {
    check()
    beforeDispatch?.()
  })
}

async function stopParallelReviewController(
  workspaceId: string,
  controller: SessionController,
  cause: StopCause,
): Promise<void> {
  revokeControllerCapabilities(controller)
  controller.stopCause = cause
  await controller.stop()
  if (parallelReviewControllers.get(workspaceId) === controller) {
    // Engines are allowed to close without a final event.
    handleParallelReviewEvent(workspaceId, controller, { kind: 'session:ended', reason: 'killed', exitCode: null })
    await controller.closed
    parallelReviewControllers.delete(workspaceId)
  }
}

export async function stopParallelReview(
  workspaceId: string,
  sessionId: string,
  timeoutMs = STOP_AGENT_TIMEOUT_MS,
): Promise<StopAgentOutcome> {
  const controller = parallelReviewControllers.get(workspaceId)
  if (!controller || controller.agentSessionId !== sessionId) throw new Error('Review session is no longer active')
  return raceWithTimeout(
    stopParallelReviewController(workspaceId, controller, 'user').then(
      () => 'stopped' as const,
      () => 'failed' as const,
    ),
    timeoutMs,
    () => 'timeout' as const,
  )
}

export async function dispatchParallelReviewReturn(workspaceId: string): Promise<void> {
  if (isShuttingDown()) return
  const pending = getParallelReview(workspaceId)
  if (!pending?.returnToSession || pending.phase !== 'ready' || !pending.returnPrompt) return
  const workspace = getWs(workspaceId)
  if (!workspace || workspace.archivedAt || workspace.worktreePurgedAt || workspaceLifecycleReason(workspaceId)) return
  if (parallelReviewControllers.has(workspaceId)) return
  const controller = controllers.get(workspaceId)
  if (
    controller &&
    (controller.agentSessionId !== pending.originalSessionId ||
      controller.status !== 'running' ||
      pendingTerminalControllers.has(controller) ||
      controller.isClosed)
  )
    return
  if (controller && (workspace.status === 'compacting' || workspace.status === 'awaiting-user')) return
  if (controller && !resolveEngine(pending.original.engine).capabilities.supportsLiveSteering) return
  if (!controller && !autoLoopService.canStartAutomatically(workspaceId)) return
  const source = getDb()
    .prepare("SELECT engine_session_id, engine FROM agent_sessions WHERE workspace_id=? AND id=? AND role='primary'")
    .get(workspaceId, pending.originalSessionId) as
    | { engine_session_id: string | null; engine: string | null }
    | undefined
  if (
    !source ||
    (!controller && !source.engine_session_id) ||
    (source.engine && source.engine !== pending.original.engine)
  ) {
    setParallelReviewPhase(workspaceId, 'blocked', 'The original session no longer exists or cannot be resumed')
    return
  }
  const attempt = Symbol('parallel-review-return')
  parallelReviewDispatchAttempts.set(workspaceId, attempt)
  setParallelReviewPhase(workspaceId, 'dispatching')
  const isCurrentAttempt = () => {
    if (isShuttingDown() || parallelReviewDispatchAttempts.get(workspaceId) !== attempt) return false
    const current = getParallelReview(workspaceId)
    return current?.reviewSessionId === pending.reviewSessionId && current.phase === 'dispatching'
  }
  const finishAttempt = (phase: 'completed' | 'unknown' | 'blocked', error: string | null = null) => {
    if (!isCurrentAttempt()) return false
    parallelReviewDispatchAttempts.delete(workspaceId)
    return settleParallelReviewReturn(workspaceId, pending.reviewSessionId, phase, error)
  }
  let attempted = false
  try {
    if (controller) {
      await controller.sendMessage(pending.returnPrompt, () => {
        if (controllers.get(workspaceId) !== controller || controller.isClosed || !isCurrentAttempt())
          throw new Error('The original session changed before delivery')
        assertWorkspaceLifecycleAvailable(workspaceId)
        assertWorkspaceNotCompacting(workspaceId)
        if (getWs(workspaceId)?.status === 'awaiting-user') throw new Error('The original session is awaiting input')
        attempted = true
      })
      if (!finishAttempt('completed')) return
      emit(
        workspaceId,
        'user:message',
        { content: pending.returnPrompt, sender: 'system-prompt' },
        pending.originalSessionId,
      )
    } else {
      startAgent(
        workspaceId,
        workspace.worktreePath,
        pending.returnPrompt,
        pending.original.model,
        true,
        pending.original.agentPermissionMode,
        pending.originalSessionId,
        pending.original.engine === 'mistral-vibe' ? 'auto' : pending.original.reasoningEffort,
        () => {
          if (!isCurrentAttempt()) throw new Error('Review return attempt is no longer active')
        },
        {
          engineOverride: pending.original.engine,
          requireInputAcceptance: true,
          onStarted: () => {
            finishAttempt('completed')
          },
          onError: (message) => {
            finishAttempt('unknown', message)
          },
        },
      )
      updateWorkspaceStatus(workspaceId, 'executing')
      emit(
        workspaceId,
        'user:message',
        { content: pending.returnPrompt, sender: 'system-prompt' },
        pending.originalSessionId,
      )
    }
  } catch (error) {
    finishAttempt(attempted ? 'unknown' : 'blocked', error instanceof Error ? error.message : String(error))
  }
}

/** Fire-and-forget callers: an unhandled rejection would shut the whole server down. */
function dispatchParallelReviewReturnInBackground(workspaceId: string): void {
  void dispatchParallelReviewReturn(workspaceId).catch((error) =>
    console.error(`[parallel-review] Report return failed for workspace '${workspaceId}':`, error),
  )
}

export function resumePendingParallelReviewReturns(): void {
  for (const row of getDb().prepare("SELECT workspace_id FROM parallel_reviews WHERE phase='ready'").all() as {
    workspace_id: string
  }[])
    dispatchParallelReviewReturnInBackground(row.workspace_id)
}

export function retryParallelReviewReturn(workspaceId: string, expectedSessionId?: string): void {
  const pending = getParallelReview(workspaceId)
  if (expectedSessionId && pending?.reviewSessionId !== expectedSessionId) throw new Error('Review session changed')
  if (!pending?.returnToSession || !pending.returnPrompt || !['blocked', 'unknown', 'ready'].includes(pending.phase))
    throw new Error('No retryable review return')
  parallelReviewDispatchAttempts.delete(workspaceId)
  setParallelReviewPhase(workspaceId, 'ready')
  dispatchParallelReviewReturnInBackground(workspaceId)
}

export function cancelParallelReviewReturn(workspaceId: string, expectedSessionId?: string): void {
  const pending = getParallelReview(workspaceId)
  if (expectedSessionId && pending?.reviewSessionId !== expectedSessionId) throw new Error('Review session changed')
  parallelReviewDispatchAttempts.delete(workspaceId)
  if (!pending) return
  getDb().prepare('UPDATE parallel_reviews SET return_to_session=0 WHERE workspace_id=?').run(workspaceId)
  setParallelReviewPhase(workspaceId, ['reviewing', 'closing'].includes(pending.phase) ? pending.phase : 'completed')
}

export function isAgentUnavailableError(message: string): boolean {
  return AGENT_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(message))
}

/**
 * Render the user's answer to an AskUserQuestion as a markdown chat
 * message. Each question becomes a bullet line `**<question>** → <answer>`.
 * Empty answers are skipped — questions the user didn't fill won't appear.
 */
function formatDeferredAnswerForChat(questions: unknown, answers: Record<string, string>): string {
  if (!Array.isArray(questions)) return ''
  const lines: string[] = []
  for (const q of questions) {
    if (!q || typeof q !== 'object') continue
    if ((q as { isSecret?: unknown }).isSecret === true) continue
    const questionText =
      typeof (q as { question?: unknown }).question === 'string' ? (q as { question: string }).question : null
    if (!questionText) continue
    const questionId = typeof (q as { id?: unknown }).id === 'string' ? (q as { id: string }).id : questionText
    const answer = answers[questionId] ?? answers[questionText]
    if (!answer) continue
    lines.push(`- **${questionText}** → ${answer}`)
  }
  return lines.length > 0 ? lines.join('\n') : ''
}

interface McpAnswer {
  answer: string
  selections?: string[]
}

const mcpQuestions = new WeakMap<
  SessionController,
  {
    id: string
    resolve: (answer: McpAnswer) => void
    reject: (error: Error) => void
  }
>()

export async function askWorkspaceUser(
  { workspaceId, sessionId, token }: InternalMcpCapability,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<McpAnswer> {
  const { question, options = [], multi_select = false } = args
  if (
    Object.keys(args).some((key) => !['question', 'options', 'multi_select'].includes(key)) ||
    typeof question !== 'string' ||
    !question.trim() ||
    question.length > 2000 ||
    !Array.isArray(options) ||
    options.length > 10 ||
    options.some(
      (label) => typeof label !== 'string' || !label.trim() || label.length > 120 || label === '__KOBO_OTHER__',
    ) ||
    new Set(options).size !== options.length ||
    typeof multi_select !== 'boolean' ||
    (multi_select && !options.length)
  )
    throw new Error('Invalid question, options or multi_select')
  const ctrl = controllers.get(workspaceId)
  if (
    !ctrl?.engineProcess ||
    ctrl.agentSessionId !== sessionId ||
    !ctrl.runningLlm ||
    controllerInternalMcpCapabilities.get(ctrl) !== token
  )
    throw new Error('Workspace session is no longer active')
  if (peekPending(workspaceId) || mcpQuestions.has(ctrl)) throw new Error('Workspace already has pending user input')
  signal.throwIfAborted()
  const id = nanoid()
  const engineProcess = ctrl.engineProcess
  const abort = () => mcpQuestions.get(ctrl)?.reject(new Error('Question request disconnected'))
  try {
    return await new Promise<McpAnswer>((resolve, reject) => {
      mcpQuestions.set(ctrl, { id, resolve, reject })
      engineProcess.setMcpQuestionPending?.(true)
      signal.addEventListener('abort', abort, { once: true })
      handleEvent(workspaceId, sessionId, ctrl, {
        kind: 'session:user-input-requested',
        requestKind: 'question',
        toolCallId: id,
        toolName: 'ask_user_question',
        payload: {
          questions: [
            {
              id: 'answer',
              question,
              options: options.map((label) => ({ label })),
              multiSelect: multi_select,
              ...(!options.length ? { freeText: true, minLength: 1, isOther: false } : {}),
            },
          ],
        },
      })
    })
  } finally {
    signal.removeEventListener('abort', abort)
    mcpQuestions.delete(ctrl)
    engineProcess.setMcpQuestionPending?.(false)
    if (controllers.get(workspaceId) === ctrl && peekPending(workspaceId)?.toolCallId === id) {
      finishPendingInput(workspaceId, ctrl, id)
    }
    emitEphemeral(workspaceId, 'workspace:question-closed', { toolCallId: id }, sessionId)
  }
}

/** Remove the answered or withdrawn head and restore its workspace phase. */
function finishPendingInput(workspaceId: string, ctrl: SessionController, id: string) {
  dequeuePending(workspaceId)
  purgePersistedUserInputRequest(workspaceId, id, ctrl.agentSessionId)
  const restoreTo = peekPending(workspaceId) ? 'awaiting-user' : consumePreAwaitStatus(workspaceId)
  try {
    if (getWs(workspaceId)?.status === 'compacting') preCompactionStatus.set(ctrl, restoreTo)
    else updateWorkspaceStatus(workspaceId, restoreTo)
  } catch (err) {
    console.warn(`[orchestrator] Failed to transition awaiting-user → ${restoreTo}:`, err)
  }
  dispatchParallelReviewReturnInBackground(workspaceId)
}

/**
 * Answer a pending AskUserQuestion by resolving the engine's `canUseTool`
 * callback with the user's answers. The SDK iterator continues on its own
 * once the callback resolves — no resume / re-spawn needed.
 */
export async function answerPendingQuestion(
  workspaceId: string,
  answers: Record<string, string>,
  expectedToolCallId?: string,
  opts?: {
    awaitingFreeForm?: boolean
    response?: string
    source?: MessageSource
    selections?: QuestionSelections
    sessionId?: string
  },
): Promise<void> {
  if (opts?.sessionId && isParallelReviewSession(workspaceId, opts.sessionId)) {
    resolveParallelInput(workspaceId, opts.sessionId, expectedToolCallId, 'question', {
      kind: 'question',
      answers,
      response: opts.response,
      selections: opts.selections,
    })
    return
  }
  if (opts?.sessionId && controllers.get(workspaceId)?.agentSessionId !== opts.sessionId)
    throw new Error('Question session is no longer active')
  const head = peekPending(workspaceId)
  if (!head) {
    // Self-heal an orphan `awaiting-user` (queue empty but status not restored,
    // typically after a server restart). Default to `idle` rather than
    // `executing` since there's no live agent here.
    try {
      const ws = getWs(workspaceId)
      if (ws?.status === 'awaiting-user') {
        const remembered = preAwaitStatus.get(workspaceId)
        preAwaitStatus.delete(workspaceId)
        const restoreTo: WorkspaceStatus = remembered ?? 'idle'
        updateWorkspaceStatus(workspaceId, restoreTo)
      }
    } catch (err) {
      console.warn('[orchestrator] Self-heal awaiting-user → idle failed:', err)
    }
    throw new Error(`No deferred tool use pending for workspace '${workspaceId}'`)
  }
  if (head.kind !== 'question') {
    throw new Error(`Expected a deferred question at the head of the queue, got '${head.kind}'`)
  }
  // Race protection: head may have rotated between the panel opening and
  // submit (previous defer cancelled, new one queued).
  if (expectedToolCallId && head.toolCallId !== expectedToolCallId) {
    throw new Error(
      `Pending question changed: expected toolCallId '${expectedToolCallId}', current head is '${head.toolCallId}'`,
    )
  }
  const ws = getWs(workspaceId)
  if (!ws) {
    throw new Error(`Workspace '${workspaceId}' not found`)
  }
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) {
    throw new Error(`No agent running for workspace '${workspaceId}'`)
  }
  const engineProcess = ctrl.engineProcess
  if (!engineProcess) {
    throw new Error(`Agent for workspace '${workspaceId}' has no active engine process`)
  }

  if (ctrl.agentSessionId !== head.agentSessionId || ctrl.status !== 'running') {
    throw new Error(`Pending question session '${head.agentSessionId}' is no longer active`)
  }
  const selections = parseQuestionSelections(opts?.selections)
  const mcp = mcpQuestions.get(ctrl)
  if (mcp?.id === head.toolCallId) {
    if (typeof answers.answer !== 'string' || !answers.answer.trim()) throw new Error('A text answer is required')
    mcp.resolve({ answer: answers.answer, ...(selections?.answer ? { selections: selections.answer } : {}) })
  } else if (
    !engineProcess.resolvePendingUserInput(head.toolCallId, {
      kind: 'question',
      answers,
      ...(opts?.response !== undefined ? { response: opts.response } : {}),
      ...(selections !== undefined ? { selections } : {}),
    })
  ) {
    throw new Error(`No pending callback for toolCallId '${head.toolCallId}'`)
  }

  finishPendingInput(workspaceId, ctrl, head.toolCallId)

  // "Other" means the user owes a free-form clarification in their next chat
  // message. If auto-loop is active, the agent finishing its turn would
  // otherwise chain the next iteration before that clarification arrives — so
  // pause the loop. The user re-enables it manually after clarifying.
  if (opts?.awaitingFreeForm && autoLoopService.getStatus(workspaceId).auto_loop) {
    try {
      autoLoopService.disable(workspaceId, 'awaiting-clarification')
    } catch (err) {
      console.error('[orchestrator] Failed to disable auto-loop on awaiting-clarification:', err)
    }
  }

  const questions = (head.input as { questions?: unknown } | null)?.questions
  try {
    const formatted = formatDeferredAnswerForChat(questions, answers)
    if (formatted) {
      emit(
        workspaceId,
        'user:message',
        { content: formatted, sender: 'user', ...(opts?.source ? { source: opts.source } : {}) },
        head.agentSessionId,
      )
    }
  } catch (err) {
    console.error('[orchestrator] Failed to emit user:message for question answer:', err)
  }
}

/**
 * Answer a pending interactive permission request by resolving the engine's
 * `canUseTool` callback with allow/deny.
 */
export async function answerPendingPermission(
  workspaceId: string,
  decision: {
    toolCallId: string
    decision: 'allow' | 'deny'
    reason?: string
    scope?: 'once' | 'turn' | 'operation' | 'tool'
    sessionId?: string
  },
): Promise<void> {
  if (decision.sessionId && isParallelReviewSession(workspaceId, decision.sessionId)) {
    if (decision.scope && decision.scope !== 'once')
      throw new Error('Parallel review approvals are scoped to this invocation only')
    resolveParallelInput(
      workspaceId,
      decision.sessionId,
      decision.toolCallId,
      'permission',
      decision.decision === 'allow'
        ? { kind: 'permission-allow' }
        : { kind: 'permission-deny', reason: decision.reason },
    )
    return
  }
  if (decision.sessionId && controllers.get(workspaceId)?.agentSessionId !== decision.sessionId)
    throw new Error('Permission session is no longer active')
  const head = peekPending(workspaceId)
  if (!head) {
    // Self-heal an orphan `awaiting-user` (see answerPendingQuestion).
    try {
      const ws = getWs(workspaceId)
      if (ws?.status === 'awaiting-user') {
        const remembered = preAwaitStatus.get(workspaceId)
        preAwaitStatus.delete(workspaceId)
        updateWorkspaceStatus(workspaceId, remembered ?? 'idle')
      }
    } catch (err) {
      console.warn('[orchestrator] Self-heal awaiting-user → idle failed:', err)
    }
    throw new Error(`No deferred tool use pending for workspace '${workspaceId}'`)
  }
  if (head.kind !== 'permission') {
    throw new Error(`Expected a deferred permission at the head of the queue, got '${head.kind}'`)
  }
  if (head.toolCallId !== decision.toolCallId) {
    throw new Error(`Decision toolCallId '${decision.toolCallId}' does not match head toolCallId '${head.toolCallId}'`)
  }
  const ws = getWs(workspaceId)
  if (!ws) {
    throw new Error(`Workspace '${workspaceId}' not found`)
  }
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) {
    throw new Error(`No agent running for workspace '${workspaceId}'`)
  }
  const engineProcess = ctrl.engineProcess
  if (!engineProcess) {
    throw new Error(`Agent for workspace '${workspaceId}' has no active engine process`)
  }

  const response =
    decision.decision === 'allow'
      ? ({ kind: 'permission-allow' } as const)
      : ({ kind: 'permission-deny', reason: decision.reason } as const)
  if (ctrl.agentSessionId !== head.agentSessionId || ctrl.status !== 'running') {
    throw new Error(`Pending permission session '${head.agentSessionId}' is no longer active`)
  }
  const request = {
    engine: ctrl.engineId,
    toolName: head.toolName,
    payload: head.toolInput,
  }
  if (
    decision.decision === 'allow' &&
    decision.scope === 'operation' &&
    !permissionPolicyService.isOperationApprovalAvailable(request)
  ) {
    throw new Error('Exact operation details are unavailable')
  }
  if (
    decision.decision === 'allow' &&
    (decision.scope === 'operation' || decision.scope === 'tool' || decision.scope === 'turn')
  ) {
    if (!engineProcess.hasPendingUserInput) {
      throw new Error('Cannot remember permission without a live callback check')
    }
    if (!engineProcess.hasPendingUserInput(decision.toolCallId)) {
      throw new Error(`No pending callback for toolCallId '${decision.toolCallId}'`)
    }
  }
  if (decision.decision === 'allow' && (decision.scope === 'operation' || decision.scope === 'tool')) {
    permissionPolicyService.createWorkspacePermissionRule(workspaceId, request, decision.scope)
  }
  if (decision.decision === 'allow' && decision.scope === 'turn') {
    permissionPolicyService.allowPermissionForTurn(workspaceId, request)
  }
  const resolved = engineProcess.resolvePendingUserInput(decision.toolCallId, response)
  if (!resolved) {
    throw new Error(`No pending callback for toolCallId '${decision.toolCallId}'`)
  }

  finishPendingInput(workspaceId, ctrl, head.toolCallId)
}

/**
 * Cancel a pending question without answering: resolves the SDK callback
 * with `behavior: 'deny'` so the agent receives an error tool_result and
 * can adapt (proceed with defaults, re-ask, or abandon). The session
 * keeps running — Cancel ≠ Stop.
 */
export async function cancelPendingQuestion(
  workspaceId: string,
  reason?: string,
  expectedToolCallId?: string,
  sessionId?: string,
): Promise<void> {
  if (sessionId && isParallelReviewSession(workspaceId, sessionId)) {
    resolveParallelInput(workspaceId, sessionId, expectedToolCallId, 'question', { kind: 'question-cancel', reason })
    return
  }
  if (sessionId && controllers.get(workspaceId)?.agentSessionId !== sessionId)
    throw new Error('Question session is no longer active')
  const head = peekPending(workspaceId)
  if (!head) {
    // Self-heal an orphan `awaiting-user` (see answerPendingQuestion).
    try {
      const ws = getWs(workspaceId)
      if (ws?.status === 'awaiting-user') {
        const remembered = preAwaitStatus.get(workspaceId)
        preAwaitStatus.delete(workspaceId)
        updateWorkspaceStatus(workspaceId, remembered ?? 'idle')
      }
    } catch (err) {
      console.warn('[orchestrator] Self-heal awaiting-user → idle failed:', err)
    }
    throw new Error(`No deferred tool use pending for workspace '${workspaceId}'`)
  }
  if (head.kind !== 'question') {
    throw new Error(`Expected a deferred question at the head of the queue, got '${head.kind}'`)
  }
  if (expectedToolCallId && head.toolCallId !== expectedToolCallId) throw new Error('Pending question changed')
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) {
    throw new Error(`No agent running for workspace '${workspaceId}'`)
  }
  const engineProcess = ctrl.engineProcess
  if (!engineProcess) {
    throw new Error(`Agent for workspace '${workspaceId}' has no active engine process`)
  }

  const mcp = mcpQuestions.get(ctrl)
  if (mcp?.id === head.toolCallId) {
    mcp.reject(new Error(reason || 'Question cancelled by user'))
  } else if (!engineProcess.resolvePendingUserInput(head.toolCallId, { kind: 'question-cancel', reason })) {
    throw new Error(`No pending callback for toolCallId '${head.toolCallId}'`)
  }

  finishPendingInput(workspaceId, ctrl, head.toolCallId)
}

/** @deprecated use `answerPendingQuestion` instead. Kept for legacy callers/tests. */
export async function resumeDeferredQuestion(workspaceId: string, answers: Record<string, string>): Promise<void> {
  return answerPendingQuestion(workspaceId, answers)
}

/** @deprecated use `answerPendingPermission` instead. Kept for legacy callers/tests. */
export async function resumeDeferredPermission(
  workspaceId: string,
  decision: { toolCallId: string; decision: 'allow' | 'deny'; reason?: string },
): Promise<void> {
  return answerPendingPermission(workspaceId, decision)
}

/** @deprecated alias kept for older tests. */
export async function resumeDeferredToolUse(workspaceId: string, answers: Record<string, string>): Promise<void> {
  return answerPendingQuestion(workspaceId, answers)
}

/** @internal test-only */
export function _getPendingQueue(): Map<string, PendingItem[]> {
  return pendingQueue
}

/**
 * @internal test-only — legacy shim. Returns a Map<workspaceId, PendingItem>
 * containing only the head of each queue (question kind only) flattened to the
 * pre-queue shape so older tests keep passing without rewriting. New tests
 * should use `_getPendingQueue` instead.
 */
export function _getPendingDeferred(): Map<
  string,
  { toolCallId: string; toolName: string; input: unknown; agentSessionId: string }
> {
  const out = new Map<string, { toolCallId: string; toolName: string; input: unknown; agentSessionId: string }>()
  for (const [wid, arr] of pendingQueue) {
    const head = arr[0]
    if (head?.kind !== 'question') continue
    out.set(wid, {
      toolCallId: head.toolCallId,
      toolName: head.toolName,
      input: head.input,
      agentSessionId: head.agentSessionId,
    })
  }
  return out
}

/** In-memory status of the agent for a workspace, or null if not running. */
export function getAgentStatus(workspaceId: string): 'running' | 'stopping' | null {
  return controllers.get(workspaceId)?.status ?? null
}

/** True when an agent controller is currently running for the workspace. */
export function hasController(workspaceId: string): boolean {
  return controllers.has(workspaceId)
}

/** How many agent sessions are live right now, across every workspace. */
export function runningAgentCount(): number {
  return controllers.size + parallelReviewControllers.size
}

/** The agent_session_id of the active controller for the workspace, if any. */
export function getActiveSessionId(workspaceId: string): string | undefined {
  return controllers.get(workspaceId)?.agentSessionId
}

/** Number of currently running controllers. */
export function getRunningCount(): number {
  return controllers.size + parallelReviewControllers.size
}

/**
 * D1 — liveness is memory, not a column. Serializing it is what lets the
 * client stop inferring "an agent is running" from `workspaces.status`: a
 * workspace stuck in `executing` with no controller is an orphan, and only
 * this shape can say so.
 */
export interface AgentLiveness {
  status: 'running' | 'stopping'
  agentSessionId: string
  startedAt: string
  lastEventAt: string
}

/** Liveness for one workspace, or `null` when no controller owns it. */
export function getAgentLiveness(workspaceId: string): AgentLiveness | null {
  const ctrl = controllers.get(workspaceId)
  if (!ctrl) return null
  return {
    status: ctrl.status,
    agentSessionId: ctrl.agentSessionId,
    startedAt: new Date(ctrl.startedAt).toISOString(),
    lastEventAt: new Date(ctrl.lastEventAt).toISOString(),
  }
}

/** Liveness for every live controller, keyed by workspace id. */
export function getAllAgentLiveness(): Record<string, AgentLiveness> {
  const out: Record<string, AgentLiveness> = {}
  for (const workspaceId of controllers.keys()) {
    const liveness = getAgentLiveness(workspaceId)
    if (liveness) out[workspaceId] = liveness
  }
  return out
}

/** Kobo built-in slash commands injected into the skill list (without leading /). */
const KOBO_COMMANDS = ['kobo-check-progress', 'kobo-prep-autoloop']

/** Cached list of slash commands discovered from the last agent init, plus Kobo built-ins. */
export function getAvailableSkills(): string[] {
  return [...KOBO_COMMANDS, ...availableSkills]
}

// ── Quota handling ────────────────────────────────────────────────────────────

/**
 * Last `rate_limit.info` received per workspace. Used by handleQuota to
 * schedule the backoff at the actual reset time instead of a hardcoded
 * exponential. In-memory only — rebuilt on the next rate_limit event after
 * a server restart.
 */
const latestRateLimitInfo = new Map<string, RateLimitInfo>()

/** Clear the rate-limit info cache for a workspace (called on deleteWorkspace). */
export function forgetRateLimitInfo(workspaceId: string): void {
  latestRateLimitInfo.delete(workspaceId)
}

/**
 * Invalidate only the failed session. Other conversations (especially a
 * pending review's source) remain valid and must stay explicitly resumable.
 */
export function clearStaleEngineSessionId(workspaceId: string, agentSessionId: string): void {
  try {
    const db = getDb()
    db.prepare('UPDATE agent_sessions SET engine_session_id = NULL WHERE workspace_id = ? AND id = ?').run(
      workspaceId,
      agentSessionId,
    )
    sessionIds.delete(workspaceId)
  } catch (err) {
    console.error('[orchestrator] Failed to clear stale engine session ID:', err)
  }
}

/** Return shape for computeQuotaBackoffMs — callers need delay + observability fields. */
export interface QuotaBackoff {
  delayMs: number
  resetsAt?: string
  source: 'rate_limit_info' | 'usage_api' | 'fallback_ladder'
}

/** Retryable upstream failures for an auto-loop iteration (not coding errors). */
export const TRANSIENT_SERVER_ERROR_PATTERN =
  /\b(?:http\s*)?(?:500|502|503|504)\b|internal server error|bad gateway|gateway timeout|service unavailable|temporarily unavailable|overloaded|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EPIPE)\b|fetch failed|network (?:error|connection)|connection (?:reset|closed|terminated)|socket hang up|request timed out|stopped reporting activity/i

const QUOTA_SAFETY_MARGIN_MS = 30_000
// Weekly and monthly provider windows are legitimate. The scheduler chunks
// long delays so they never overflow Node's signed 32-bit timeout.
const QUOTA_MAX_BACKOFF_MS = 366 * 24 * 60 * 60 * 1000
const QUOTA_SATURATION_THRESHOLD_PCT = 95

/**
 * Fallback backoff ladder (in minutes) used when the `rate_limit` info
 * isn't usable. Indexed by `retryCount`; anything past the last entry
 * clamps to the final value (5 h). Genuine quota retries retain their intent
 * until recovery, including when no provider reset time is available.
 */
const QUOTA_FALLBACK_LADDER_MINUTES = [15, 30, 60, 180, 300] as const

/**
 * Compute the delay before retrying a workspace hit by quota.
 *
 * Prefers (1) the `resetsAt` of the saturated bucket with the furthest-future
 * reset reported by the agent's `rate_limit` event, then (1.5) the official
 * Anthropic usage API (`five_hour` bucket) when it reports saturation, and
 * finally (2) a fixed ladder (15 → 30 → 60 → 180 → 300 min) whenever neither
 * source is usable.
 */
export async function computeQuotaBackoffMs(
  workspaceId: string,
  retryCount: number,
  preferQuotaReset = true,
): Promise<QuotaBackoff> {
  if (!preferQuotaReset) {
    const idx = Math.min(Math.max(0, retryCount), QUOTA_FALLBACK_LADDER_MINUTES.length - 1)
    return { delayMs: QUOTA_FALLBACK_LADDER_MINUTES[idx] * 60 * 1000, source: 'fallback_ladder' }
  }
  // 1. Prefer the rate_limit event from the agent stream — most recent + most precise.
  const info = latestRateLimitInfo.get(workspaceId)
  if (info?.buckets?.length) {
    const candidates = info.buckets
      .filter((b) => b.usedPct >= QUOTA_SATURATION_THRESHOLD_PCT && typeof b.resetsAt === 'string')
      .map((b) => ({ resetsAt: b.resetsAt as string, ts: new Date(b.resetsAt as string).getTime() }))
      .filter((x) => !Number.isNaN(x.ts))
      .sort((a, b) => b.ts - a.ts)

    const chosen = candidates[0]
    if (chosen) {
      const delta = chosen.ts - Date.now() + QUOTA_SAFETY_MARGIN_MS
      if (delta > 0 && delta <= QUOTA_MAX_BACKOFF_MS) {
        return { delayMs: delta, resetsAt: chosen.resetsAt, source: 'rate_limit_info' }
      }
    }
  }

  // 1.5. Try the official usage API (Claude subscription). Best-effort; never throws.
  try {
    const snap =
      (getWs(workspaceId)?.engine ?? 'claude-code') === 'claude-code' ? await refreshNow('claude-code') : null
    if (snap) {
      const fiveHour = snap.buckets
        .filter((b) => b.usedPct >= QUOTA_SATURATION_THRESHOLD_PCT && b.resetsAt)
        .sort((a, b) => Date.parse(b.resetsAt!) - Date.parse(a.resetsAt!))[0]
      if (
        fiveHour &&
        typeof fiveHour.usedPct === 'number' &&
        fiveHour.usedPct >= QUOTA_SATURATION_THRESHOLD_PCT &&
        typeof fiveHour.resetsAt === 'string'
      ) {
        const resetTs = Date.parse(fiveHour.resetsAt)
        const delta = resetTs - Date.now() + QUOTA_SAFETY_MARGIN_MS
        if (delta > 0 && delta <= QUOTA_MAX_BACKOFF_MS) {
          return { delayMs: delta, resetsAt: fiveHour.resetsAt, source: 'usage_api' }
        }
      }
    }
  } catch (err) {
    console.warn('[orchestrator] computeQuotaBackoffMs — usage API call failed:', err)
  }

  // 2. Hard-coded ladder.
  const idx = Math.min(Math.max(0, retryCount), QUOTA_FALLBACK_LADDER_MINUTES.length - 1)
  const backoffMinutes = QUOTA_FALLBACK_LADDER_MINUTES[idx]
  return { delayMs: backoffMinutes * 60 * 1000, source: 'fallback_ladder' }
}

/** @internal test-only — re-export of `computeQuotaBackoffMs` to anchor a stable seam. */
export const _computeQuotaBackoffMs = computeQuotaBackoffMs

/** @internal Test-only. */
export function _test_setRateLimitInfo(workspaceId: string, info: RateLimitInfo): void {
  latestRateLimitInfo.set(workspaceId, info)
}

async function handleQuota(workspaceId: string, _agentSessionId?: string): Promise<void> {
  try {
    updateWorkspaceStatus(workspaceId, 'quota')
  } catch (err) {
    // Never silent: a refused transition here loses the backoff two lines down.
    console.warn(`[orchestrator] Could not transition workspace '${workspaceId}' to quota:`, err)
  }

  // Everything below reads the settings file, the workspace row and the
  // backoff table. Both call sites are fire-and-forget (`void handleQuota(…)`)
  // and the process treats an unhandled rejection as fatal, so a transient
  // failure here must not escape: hitting a quota while the database is busy
  // would otherwise kill Kōbō and every agent running under it.
  try {
    const retryCount = retryCounts.get(workspaceId) ?? 0
    const generation = Symbol('quota-lookup')
    quotaLookups.set(workspaceId, generation)
    retryCounts.set(workspaceId, retryCount + 1)
    retryReasons.set(workspaceId, 'quota')
    // Establish durable ownership BEFORE the usage provider can yield. A
    // restart or failed lookup retains this conservative fallback deadline.
    const fallbackIndex = Math.min(retryCount, QUOTA_FALLBACK_LADDER_MINUTES.length - 1)
    quotaBackoffService.arm(workspaceId, QUOTA_FALLBACK_LADDER_MINUTES[fallbackIndex] * 60_000, {
      resetsAt: null,
      source: 'fallback_ladder',
      reason: 'quota',
      retryCount: retryCount + 1,
    })
    const isCurrentFallback = quotaBackoffService.captureTimerGuard(workspaceId)
    const { delayMs, resetsAt, source } = await computeQuotaBackoffMs(workspaceId, retryCount)
    // A stop, recovery, replacement or newer quota may supersede this lookup.
    if (quotaLookups.get(workspaceId) !== generation) return
    quotaLookups.delete(workspaceId)
    if (!isCurrentFallback() || getWs(workspaceId)?.status !== 'quota') return

    // The quotaBackoffService owns the timer + the persistent row + the
    // 'agent:quota-backoff' WS emit. Hand off everything to it.
    quotaBackoffService.arm(workspaceId, delayMs, {
      resetsAt: resetsAt ?? null,
      source,
      reason: 'quota',
      retryCount: retryCount + 1,
    })
  } catch (err) {
    console.error(`[orchestrator] Could not arm the quota backoff for workspace '${workspaceId}':`, err)
    // The status was already moved to 'quota' above, and the banner offering
    // "resume now" only renders once a backoff row exists. Leaving it there
    // would strand the workspace waiting on a timer nobody armed, with the
    // console line as its only trace. 'error' has a banner of its own.
    failVisibly(workspaceId)
  }
}

/**
 * Last resort when retry scheduling fails: retain loop intent in a visible
 * blocked state so an explicit human resume can recover it.
 */
function failVisibly(workspaceId: string): void {
  try {
    autoLoopService.block(workspaceId, 'retry-unavailable')
  } catch (err) {
    console.error(`[orchestrator] Could not disable the auto-loop for workspace '${workspaceId}':`, err)
  }
  try {
    updateWorkspaceStatus(workspaceId, 'error')
  } catch {
    // An already-terminal status refusing this transition is fine.
  }
}

/** First retry after a transient failure (watchdog recovery, HTTP 500). The
 *  quota ladder's 15-minute floor is tuned for real quota windows — a forced
 *  kill or a server blip deserves a much faster first attempt. */
const TRANSIENT_FIRST_RETRY_MS = 2 * 60_000

/** Charge an incident once, until this controller demonstrably starts working again. */
function scheduleTransientAutoLoopRecovery(workspaceId: string, controller?: SessionController): void {
  if (controller && transientRecoveryControllers.has(controller)) return
  // Preserve whichever backoff already owns the next start, including a real
  // provider quota followed by its engine's drain-watchdog diagnostic.
  if (getWs(workspaceId)?.status === 'quota' && quotaBackoffService.getPending(workspaceId)) return
  if (controller) transientRecoveryControllers.add(controller)
  void handleTransientAutoLoopFailure(workspaceId)
}

/**
 * Use the same persisted retry path for temporary upstream failures (HTTP 500
 * and overloads) while deliberately ignoring quota-reset data: a server error
 * is unrelated to the user's quota window and follows the fallback ladder.
 */
async function handleTransientAutoLoopFailure(workspaceId: string): Promise<void> {
  try {
    updateWorkspaceStatus(workspaceId, 'quota')
  } catch (err) {
    console.warn(
      `[orchestrator] Could not transition workspace '${workspaceId}' to quota for a transient failure:`,
      err,
    )
  }

  // Same reasoning as handleQuota: fire-and-forget call sites plus a fatal
  // unhandled-rejection policy mean a failure here must stay contained.
  try {
    const retryCount = retryReasons.get(workspaceId) === 'quota' ? 0 : (retryCounts.get(workspaceId) ?? 0)
    const maxRetries = getGlobalSettings().autoLoopMaxRetries ?? 5
    if (retryCount >= maxRetries) {
      autoLoopService.block(workspaceId, 'retry-exhausted')
      try {
        updateWorkspaceStatus(workspaceId, 'error')
      } catch {
        // The loop is disabled even if an already-terminal status rejects this transition.
      }
      return
    }
    const idx = Math.min(retryCount, QUOTA_FALLBACK_LADDER_MINUTES.length - 1)
    const delayMs = QUOTA_FALLBACK_LADDER_MINUTES[idx] * 60_000
    const effectiveDelayMs = retryCount === 0 ? Math.min(delayMs, TRANSIENT_FIRST_RETRY_MS) : delayMs
    retryCounts.set(workspaceId, retryCount + 1)
    retryReasons.set(workspaceId, 'transient')
    quotaBackoffService.arm(workspaceId, effectiveDelayMs, {
      resetsAt: null,
      source: 'fallback_ladder',
      reason: 'transient',
      retryCount: retryCount + 1,
    })
  } catch (err) {
    console.error(`[orchestrator] Could not arm the transient retry for workspace '${workspaceId}':`, err)
    failVisibly(workspaceId)
  }
}

/** @internal test-only — re-export of `handleQuota` for direct testing. */
export const _handleQuota = handleQuota

/** @internal test-only — re-export of the transient auto-loop retry handler. */
export const _handleTransientAutoLoopFailure = handleTransientAutoLoopFailure

/**
 * Rebuild the in-memory `retryCounts` map from the persisted `pending_quota_backoffs`
 * rows. Called from `index.ts` at boot, before `quotaBackoffService.restoreOnBoot`.
 * Without this, an arm() after restart would compute the next backoff from
 * `retryCount=0`, undoing the ladder progression.
 */
export function restoreRetryCountsFromDb(): void {
  for (const pending of quotaBackoffService.listPending()) {
    retryCounts.set(pending.workspaceId, pending.retryCount)
    retryReasons.set(pending.workspaceId, pending.reason)
  }
}

/** An explicit human resume starts a new bounded transient-recovery attempt. */
export function resetAutoLoopRetries(workspaceId: string): void {
  retryCounts.delete(workspaceId)
  retryReasons.delete(workspaceId)
  quotaLookups.delete(workspaceId)
  const controller = controllers.get(workspaceId)
  if (controller) transientRecoveryControllers.delete(controller)
}

// One-time wire: when the persisted backoff timer fires (or a row is
// restored at boot), hand the workspace off to auto-loop. The auto-loop
// service decides whether to spawn the next iteration or fall back to a
// manual resume.
//
// IMPORTANT — behavioural contract: only auto-loop workspaces auto-resume
// after a quota backoff. `onQuotaBackoffExpired` no-ops if `auto_loop !== 1`
// (see auto-loop-service). Workspaces hit by quota WITHOUT auto-loop stay
// in `quota` status until manual user action (resume / new message) or an
// explicitly scheduled wakeup/cron resumes them after expiry. Without either intent,
// firing a fresh agent run in the user's absence would surprise them.
quotaBackoffService.setOnFireCallback((workspaceId, pending) => {
  autoLoopService.onQuotaBackoffExpired(workspaceId, pending)
})

// ── Testing utilities ─────────────────────────────────────────────────────────

/** @internal test-only */
export function _getControllers(): Map<string, SessionController> {
  return controllers
}

/** @internal test-only */
export function _getRetryCounts(): Map<string, number> {
  return retryCounts
}

/** @internal test-only */
export function _getSessionIds(): Map<string, string> {
  return sessionIds
}

/** @internal test-only — runs a single watchdog sweep synchronously. */
export function _runWatchdogForTest(): void {
  runWatchdog()
}

/** Test-only export. Not part of the public module API. */
export const __test__ = {
  getSessionLifecycleOwnerCount(workspaceId: string): number {
    return sessionLifecycleOwners.get(workspaceId)?.size ?? 0
  },
  handleEvent(workspaceId: string, agentSessionId: string, ev: AgentEvent): void {
    const sourceController = controllers.get(workspaceId)
    if (sourceController && sourceController.agentSessionId !== agentSessionId) {
      throw new Error(`Session '${agentSessionId}' is not active for workspace '${workspaceId}'`)
    }
    handleEvent(workspaceId, agentSessionId, sourceController, ev)
  },
  handleQuota,
}
