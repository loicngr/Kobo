import fs from 'node:fs'
import type { WorkspaceFamilyMember } from '../../shared/workspace-family.js'
import { assertAgentStopped } from '../utils/agent-stop-result.js'
import { fetchSourceBranchAsync } from '../utils/git-ops.js'
import { withGitRepoLock } from '../utils/git-repo-lock.js'
import { isWorkspaceLifecycleBusy, withWorkspaceLifecycleGuard } from '../utils/workspace-lifecycle-guard.js'
import { hasController, hasParallelReviewController, stopAgentAndWait } from './agent/orchestrator.js'
import { stopDevServer } from './dev-server-service.js'
import { getForgeProvider } from './forge/registry.js'
import { resolveForge } from './forge/resolve.js'
import { deriveReadyToMerge, type PrSnapshot } from './forge/types.js'
import { computeGitStats, type GitStatsResult } from './git-stats-service.js'
import { putBackKeptAiFor } from './kept-ai-service.js'
import * as lifecycleHookService from './lifecycle-hook-service.js'
import { getGlobalSettings } from './settings-service.js'
import { destroyTerminal } from './terminal-service.js'
import { recordTicketMerged, releaseReadyWorkspaces, reportTicketClosed } from './ticket-blocker-service.js'
import { broadcastAll, emitEphemeral } from './websocket-service.js'
import { getWorkspaceFamily, isWorkspaceDescendantOf } from './workspace-family-service.js'
import {
  archiveWorkspace,
  getWorkspace,
  listArchivedWorkspaces,
  listWorkspaces,
  markWorkspaceUnread,
  restoreWorktreeFromDisk,
  updateWorkspaceSourceBranch,
  type Workspace,
} from './workspace-service.js'
import { purgeWorktree } from './worktree-purge-service.js'
import { isMatchingWorkspaceWorktree } from './worktree-service.js'

// ── PR Watcher ────────────────────────────────────────────────────────────────
// Polls GitHub every POLL_INTERVAL_MS to detect merged/closed PRs and
// automatically archive the corresponding workspace.
//
// Only archives on a STATE TRANSITION from OPEN → CLOSED/MERGED.
// If a PR is already closed/merged when first seen (e.g. after unarchive),
// it is recorded but NOT acted upon — prevents re-archiving manually
// unarchived workspaces.

const POLL_INTERVAL_MS = 30 * 1000 // 30 seconds
const WORKSPACE_CHECK_CONCURRENCY = 4

let timer: ReturnType<typeof setTimeout> | null = null
/** Latched by `stopPrWatcher` so a tick already in flight does not re-arm. */
let stopped = false
let checking = false

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++]
      await worker(item)
    }
  })
  await Promise.all(workers)
}

/** Latest snapshot for the UI, including explicit refreshes. */
const lastKnownPr = new Map<string, PrSnapshot>()
/** Only the watcher consumes transitions; refreshing the UI must not consume a merge. */
const lastProcessedPr = new Map<string, PrSnapshot>()

function recordProcessedPr(workspaceId: string, snapshot: PrSnapshot, displayedAtStart: PrSnapshot | undefined): void {
  const previous = lastProcessedPr.get(workspaceId)
  // A refresh completed during this tick's Git work may already have newer data.
  if (lastKnownPr.get(workspaceId) === displayedAtStart) lastKnownPr.set(workspaceId, snapshot)
  // Keep notification history through a recalculation, while the public snapshot
  // still blocks merging until the forge has actually confirmed mergeability.
  const keepReadiness =
    previous?.number === snapshot.number &&
    previous.url === snapshot.url &&
    previous.readyToMerge &&
    snapshot.mergeable === 'UNKNOWN' &&
    deriveReadyToMerge({ ...snapshot, mergeable: 'MERGEABLE' })
  lastProcessedPr.set(workspaceId, keepReadiness ? { ...snapshot, readyToMerge: true } : snapshot)
}

/** Latest git-stats snapshot per workspace, refreshed each watcher tick. */
const lastKnownGitStats = new Map<string, GitStatsResult>()
const activeChecks = new Map<string, Set<{ invalidated: boolean }>>()

/** Also cancels stale results from checks that started before restoration. */
export function invalidateWorkspacePrCaches(workspaceId: string): void {
  lastKnownPr.delete(workspaceId)
  lastProcessedPr.delete(workspaceId)
  lastKnownGitStats.delete(workspaceId)
  for (const check of activeChecks.get(workspaceId) ?? []) check.invalidated = true
}

/**
 * Read-only snapshot map, keyed by workspace id. Used by the drawer indicator
 * AND the Git panel. Workspaces without a known PR are absent.
 */
export function getAllPrSnapshots(): Record<string, PrSnapshot> {
  const out: Record<string, PrSnapshot> = {}
  for (const [id, snap] of lastKnownPr) {
    out[id] = snap
  }
  return out
}

/** Read-only git-stats map, keyed by workspace id. Used by the bulk
 *  `/api/workspaces/info` endpoint. */
export function getAllGitStats(): Record<string, GitStatsResult> {
  const out: Record<string, GitStatsResult> = {}
  for (const [id, s] of lastKnownGitStats) {
    out[id] = s
  }
  return out
}

/** Drops a single workspace's cached PR snapshot — called when PR-watch is
 *  disabled for it, so a stale "Ready to merge"-style badge doesn't linger
 *  after the toggle (the watcher loop skips, rather than clears, a disabled
 *  workspace's entry, so this must be done explicitly by the caller). */
export function clearPrSnapshotCache(workspaceId: string): void {
  lastKnownPr.delete(workspaceId)
  lastProcessedPr.delete(workspaceId)
  for (const check of activeChecks.get(workspaceId) ?? []) check.invalidated = true
}

/**
 * Test-only escape hatch — drops the in-memory cache so each test starts
 * from a clean slate. Not part of the public API.
 */
export function _resetForTest(): void {
  lastKnownPr.clear()
  lastProcessedPr.clear()
  lastKnownGitStats.clear()
  pendingMerges.clear()
  mergeReceipts.clear()
}

/**
 * Flip a workspace to unread (DB + WS event) on a PR-attention transition.
 * Best-effort: a failure here must never break the watcher loop.
 */
function markUnread(workspaceId: string): void {
  try {
    markWorkspaceUnread(workspaceId)
    emitEphemeral(workspaceId, 'workspace:unread', { hasUnread: true })
  } catch (err) {
    console.error('[pr-watcher] markUnread failed:', err instanceof Error ? err.message : err)
  }
}

async function autoRestoreManuallyRecreatedWorktrees(archived: Workspace[]): Promise<void> {
  for (const ws of archived) {
    if (!ws.worktreePurgedAt || !ws.worktreeOwned || isWorkspaceLifecycleBusy(ws.id)) continue
    if (!fs.existsSync(ws.worktreePath)) continue
    try {
      await withWorkspaceLifecycleGuard(ws.id, async () => {
        const current = getWorkspace(ws.id)
        if (!current?.worktreePurgedAt || !current.worktreeOwned) return
        if (!(await isMatchingWorkspaceWorktree(current))) return
        const warnings = await putBackKeptAiFor(current)
        for (const warning of warnings) {
          console.warn(`[pr-watcher] auto-restore of '${ws.name}': ${warning}`)
        }
        const restored = restoreWorktreeFromDisk(ws.id)
        invalidateWorkspacePrCaches(ws.id)
        emitEphemeral(ws.id, 'workspace:worktree-restored', { workspace: restored })
        if (warnings.length > 0) {
          // Global: a purged workspace is archived, so a tab is usually not subscribed to it.
          try {
            broadcastAll('workspace:restore-warnings', {
              workspaceId: ws.id,
              workspaceName: ws.name,
              warnings,
            })
          } catch (err) {
            console.error(`[pr-watcher] restore-warnings broadcast failed for '${ws.name}':`, err)
          }
        }
        console.log(`[pr-watcher] auto-restored worktree for workspace '${ws.name}' (manual restore detected)`)
      })
    } catch (err) {
      console.error(`[pr-watcher] auto-restore failed for '${ws.name}':`, err instanceof Error ? err.message : err)
    }
  }
}

type MergedPr = Pick<PrSnapshot, 'number' | 'url'>
interface MergeReceipts {
  hooks: Map<string, Promise<void>>
  lastHook?: Promise<void>
  nativeUrl?: string
  stopUnconfirmedAtArchive?: string
}
const mergeReceipts = new Map<string, MergeReceipts>()

function getMergeReceipts(id: string): MergeReceipts {
  const receipts = mergeReceipts.get(id) ?? { hooks: new Map() }
  mergeReceipts.set(id, receipts)
  return receipts
}

/** The same forge merge can be observed several polls apart by a workspace and its ancestors. */
function startMergeHook(id: string, pr: MergedPr, native = false): Promise<void> {
  const receipts = getMergeReceipts(id)
  if (native && receipts.nativeUrl !== pr.url) {
    emitEphemeral(id, 'pr:merged', { prNumber: pr.number, prUrl: pr.url })
    receipts.nativeUrl = pr.url
  }
  const existing = receipts.hooks.get(pr.url)
  if (existing) return existing
  const run = () => lifecycleHookService.onPrMerged(id, { prNumber: pr.number, prUrl: pr.url })
  const hook = (receipts.lastHook ? receipts.lastHook.then(run) : run()).catch((error) =>
    console.error(`[pr-watcher] merge hook failed for '${id}':`, error),
  )
  receipts.hooks.set(pr.url, hook)
  receipts.lastHook = hook
  return hook
}

function busyForAutoArchive(workspace: Workspace): boolean {
  return (
    ['extracting', 'brainstorming', 'executing', 'compacting'].includes(workspace.status) ||
    hasController(workspace.id) ||
    hasParallelReviewController(workspace.id)
  )
}

interface MergeFamily {
  root: WorkspaceFamilyMember
  pr: MergedPr
  cascade: boolean
  purge: boolean
  isCurrent: () => boolean
  purges: Map<string, string>
  members: Map<string, WorkspaceFamilyMember>
  completed: Set<string>
  warned: Set<string>
}

const pendingMerges = new Set<MergeFamily>()
let mergeWork: Promise<void> | null = null
let anotherPoll = false

function inMergeScope(family: MergeFamily, id: string): boolean {
  return (
    family.isCurrent() &&
    (id === family.root.id || (getGlobalSettings().cascadeOnPrMerged && isWorkspaceDescendantOf(id, family.root.id)))
  )
}

function reportCascadeFailure(family: MergeFamily, id: string, name: string, error: unknown): void {
  if (family.warned.has(id)) return
  family.warned.add(id)
  console.error(`[pr-watcher] merge cascade from '${family.root.id}' failed for '${id}':`, error)
  broadcastAll('workspace:merge-cascade-failed', {
    workspaceId: id,
    workspaceName: name,
    parentId: family.root.id,
    prUrl: family.pr.url,
  })
}

function warnDevServerStop(workspace: Pick<Workspace, 'id' | 'name'>, error: unknown): void {
  console.warn(
    `[pr-watcher] dev server stop unconfirmed for '${workspace.name}':`,
    error instanceof Error ? error.message : error,
  )
  broadcastAll('workspace:dev-server-stop-unconfirmed', { workspaceId: workspace.id, workspaceName: workspace.name })
}

async function stopDevServerForArchive(workspace: Workspace): Promise<boolean> {
  try {
    await stopDevServer(workspace.id)
    return true
  } catch (error) {
    warnDevServerStop(workspace, error)
    return false
  }
}

async function applyMergedPrs(id: string, families: MergeFamily[]): Promise<void> {
  if (isWorkspaceLifecycleBusy(id) || activeChecks.has(id)) return // Retry on a subsequent poll under the original snapshot.
  return withWorkspaceLifecycleGuard(id, async () => {
    const current = getWorkspace(id)
    const valid = families.filter((family) => {
      const expected = family.members.get(id)!
      if (
        current &&
        !current.worktreePurgedAt &&
        current.archivedAt === expected.archivedAt &&
        current.parentWorkspaceId === expected.parentWorkspaceId &&
        current.workingBranch === expected.workingBranch &&
        inMergeScope(family, id)
      )
        return true
      family.completed.add(id)
      return false
    })
    if (!current || !valid.length) return
    let canPurge = true
    if (!current.archivedAt) {
      assertAgentStopped(await stopAgentAndWait(id, undefined, 'archive'))
      canPurge = await stopDevServerForArchive(current)
      await destroyTerminal(id)
    }
    const applicable = valid.filter((family) => inMergeScope(family, id))
    let archivedAt = current.archivedAt
    if (applicable.length) {
      const hooks = Promise.all(applicable.map((family) => startMergeHook(id, family.pr)))
      try {
        if (!archivedAt) {
          const archived = archiveWorkspace(id)
          archivedAt = archived.archivedAt
          if (archivedAt && !canPurge) getMergeReceipts(id).stopUnconfirmedAtArchive = archivedAt
          invalidateWorkspacePrCaches(id)
          emitEphemeral(id, 'workspace:archived', {
            workspace: archived,
            reason: 'Ancestor PR merged',
            prUrl: applicable[0].pr.url,
          })
        }
      } finally {
        // Keep the checkout guarded until both the native and inherited merge scripts finish.
        await hooks
      }
      for (const family of applicable) {
        if (archivedAt && family.purge) family.purges.set(id, archivedAt)
      }
    }
    for (const family of valid) family.completed.add(id)
  })
}

/** Rediscover after each batch: a still-active descendant can create another workspace during teardown. */
async function drainMergedPrs(): Promise<void> {
  const tried = new Map<MergeFamily, Set<string>>()
  const lookupFailures = new Set<MergeFamily>()
  while (pendingMerges.size) {
    const targets = new Map<string, MergeFamily[]>()
    for (const family of pendingMerges) {
      const { root } = family
      if (!family.isCurrent()) {
        pendingMerges.delete(family)
        continue
      }
      if (family.cascade && getGlobalSettings().cascadeOnPrMerged && !lookupFailures.has(family)) {
        try {
          for (const member of getWorkspaceFamily([root.id]) ?? []) {
            if (member.id !== root.id && !family.members.has(member.id)) family.members.set(member.id, member)
          }
        } catch (error) {
          lookupFailures.add(family)
          reportCascadeFailure(family, root.id, root.name, error)
        }
      }
      const attempts = tried.get(family) ?? new Set<string>()
      tried.set(family, attempts)
      for (const id of family.members.keys()) {
        if (family.completed.has(id) || attempts.has(id)) continue
        attempts.add(id)
        const list = targets.get(id) ?? []
        list.push(family)
        targets.set(id, list)
      }
    }
    if (!targets.size) break
    await runBounded([...targets], WORKSPACE_CHECK_CONCURRENCY, async ([id, families]) => {
      try {
        await applyMergedPrs(id, families)
      } catch (error) {
        for (const family of families) reportCascadeFailure(family, id, family.members.get(id)!.name, error)
      }
    })
  }
  // If two families target the same worktree, wait for both sets of hooks and purge only once.
  const purgeIds = new Set([...pendingMerges].flatMap((family) => [...family.purges.keys()]))
  await runBounded([...purgeIds], WORKSPACE_CHECK_CONCURRENCY, async (id) => {
    const families = [...pendingMerges].filter((family) => family.purges.has(id))
    const currentArchive = getWorkspace(id)?.archivedAt
    const eligible = families.filter((family) => family.purges.get(id) === currentArchive && inMergeScope(family, id))
    if (
      currentArchive &&
      eligible.length &&
      getGlobalSettings().autoPurgeOnPrMerged &&
      mergeReceipts.get(id)?.stopUnconfirmedAtArchive !== currentArchive
    ) {
      if (
        isWorkspaceLifecycleBusy(id) ||
        [...pendingMerges].some((family) => family.members.has(id) && !family.completed.has(id))
      )
        return
      try {
        const result = await purgeWorktree(id, currentArchive)
        if (result.outcome === 'dev-server-stop-failed') {
          getMergeReceipts(id).stopUnconfirmedAtArchive = currentArchive
          warnDevServerStop(eligible[0]!.members.get(id)!, result.warnings.join('; '))
        } else if (!['purged', 'already-purged', 'cancelled'].includes(result.outcome))
          console.warn(`[pr-watcher] auto-purge for '${id}' ended as '${result.outcome}':`, result.warnings.join('; '))
      } catch (error) {
        for (const family of eligible) reportCascadeFailure(family, id, family.members.get(id)!.name, error)
        return
      }
    }
    for (const family of families) family.purges.delete(id)
  })
  for (const family of tried.keys()) {
    if (!lookupFailures.has(family) && !family.purges.size && family.completed.size === family.members.size)
      pendingMerges.delete(family)
  }
}

/** The next poll can check the forge while scripts and stops from this batch are still running. */
function processMergedPrs(): Promise<void> {
  if (mergeWork) {
    anotherPoll = true
    return mergeWork
  }
  if (!pendingMerges.size) return Promise.resolve()
  mergeWork = (async () => {
    do {
      anotherPoll = false
      await drainMergedPrs()
    } while (anotherPoll && pendingMerges.size)
  })()
    .catch((error) => console.error('[pr-watcher] merge processing failed:', error))
    .finally(() => {
      mergeWork = null
    })
  return mergeWork
}

export async function checkPrStatuses(waitForMergeWork = true): Promise<void> {
  const merged: MergeFamily[] = []
  const archived = listArchivedWorkspaces()
  await autoRestoreManuallyRecreatedWorktrees(archived)
  const workspaces = listWorkspaces(false) // non-archived only

  // An archived checkout can still receive an ancestor merge. Release receipts once it is removed.
  const intact = new Set([...workspaces, ...archived].filter((ws) => !ws.worktreePurgedAt).map((ws) => ws.id))
  for (const id of mergeReceipts.keys()) {
    if (!intact.has(id)) mergeReceipts.delete(id)
  }

  // Clean up entries for workspaces that no longer exist
  for (const id of new Set([...lastKnownPr.keys(), ...lastProcessedPr.keys()])) {
    if (!workspaces.some((ws) => ws.id === id)) {
      lastKnownPr.delete(id)
      lastProcessedPr.delete(id)
    }
  }
  for (const id of lastKnownGitStats.keys()) {
    if (!workspaces.some((ws) => ws.id === id)) {
      lastKnownGitStats.delete(id)
    }
  }

  await runBounded(workspaces, WORKSPACE_CHECK_CONCURRENCY, async (ws) => {
    // Without this guard, every git/forge spawn below fails with ENOENT and
    // floods the logs when a worktree was deleted externally.
    if (isWorkspaceLifecycleBusy(ws.id) || !fs.existsSync(ws.worktreePath)) return
    const displayedAtStart = lastKnownPr.get(ws.id)
    const check = { invalidated: false }
    const checks = activeChecks.get(ws.id) ?? new Set<{ invalidated: boolean }>()
    checks.add(check)
    activeChecks.set(ws.id, checks)
    const stale = () => {
      const current = getWorkspace(ws.id)
      return (
        check.invalidated ||
        isWorkspaceLifecycleBusy(ws.id) ||
        !current ||
        current.archivedAt !== ws.archivedAt ||
        current.worktreePurgedAt !== ws.worktreePurgedAt
      )
    }

    try {
      // Opt-out: skip the forge call entirely for a workspace with PR-watch
      // disabled — no PR-status fetch, no auto-archive/purge, no PR-derived
      // badges. Git stats (below) still run every tick regardless; the
      // existing `if (!pr) continue` further down already handles a null
      // `pr` correctly (same path taken by a workspace with no PR yet).
      const pr = ws.prWatchDisabledAt
        ? null
        : await getForgeProvider(resolveForge(ws.projectPath)).getPrStatus(ws.worktreePath, ws.workingBranch)

      if (stale()) return

      // Detect a PR base change BEFORE computing git stats so the new base
      // is used in commitCount / behindCount / diffStats. Otherwise the
      // user keeps seeing stale ahead/behind counts vs the OLD base until
      // the next tick (30s later) — when the user re-targeted the PR via
      // `gh pr edit --base …`, the lag was painful and confusing.
      let baseTransitionedFrom: string | null = null
      if (pr?.state === 'OPEN' && pr.base) {
        const prevBase = ws.sourceBranch
        if (prevBase !== pr.base) {
          try {
            updateWorkspaceSourceBranch(ws.id, pr.base)
            ws.sourceBranch = pr.base
            baseTransitionedFrom = prevBase
            console.log(`[pr-watcher] PR base changed for workspace '${ws.name}': ${prevBase} → ${pr.base}`)
          } catch (err) {
            console.error(
              `[pr-watcher] updateWorkspaceSourceBranch failed for '${ws.name}':`,
              err instanceof Error ? err.message : err,
            )
            // Leave the cache untouched so the next tick retries — and skip
            // stats too, since they'd be computed against the stale base.
            return
          }
        }
      }

      // Git stats — best-effort, cached independently of the PR-transition
      // logic below. Its own try/catch so a git failure neither skips PR
      // transitions nor poisons other workspaces.
      try {
        // AWAITED, and serialised on the repository's common git dir: remote
        // refs live there, shared by every worktree of the project. Firing this
        // without awaiting made the stats below read the refs from BEFORE the
        // fetch, so ahead/behind counters were always one tick stale; firing it
        // concurrently across four worktrees made them fight over the same file
        // lock, with the error swallowed.
        await withGitRepoLock(ws.worktreePath, () => fetchSourceBranchAsync(ws.worktreePath, ws.sourceBranch))
        if (stale()) return
        const stats = await computeGitStats(ws, pr)
        if (stale()) return
        lastKnownGitStats.set(ws.id, stats)
      } catch (err) {
        console.error(`[pr-watcher] computeGitStats failed for '${ws.name}':`, err instanceof Error ? err.message : err)
      }

      if (stale() || !pr) return
      if (pr.state === 'MERGED') recordTicketMerged(ws, pr.base || ws.sourceBranch)

      const processed = lastProcessedPr.get(ws.id)
      const prev = processed?.number === pr.number && processed.url === pr.url ? processed : undefined
      // We delay updating `lastKnownPr` until after the actions succeed.
      // Setting it eagerly would poison the cache: if updateWorkspaceSourceBranch
      // throws (transient DB issue, race with workspace deletion), the cache
      // already holds the new base and the user never sees the toast — the
      // next tick computes `prev.base === pr.base` and treats it as no-op.

      // Archive on a transition FROM OPEN to CLOSED/MERGED. Skips the
      // base-change detection below — archiving wins.
      if (prev?.state === 'OPEN' && (pr.state === 'MERGED' || pr.state === 'CLOSED')) {
        // Started here, awaited just before the purge below: the worktree is
        // still on disk at this point, and a hook that deploys or tags from it
        // must not have the ground removed under it by auto-purge.
        if (pr.state === 'MERGED') void startMergeHook(ws.id, pr, true)
        else reportTicketClosed(ws)
        // A live controller (including an agent awaiting input) must keep its workspace and descendants.
        // Consume the transition even if it becomes busy while stopping the dev server or terminal.
        const keepBusyWorkspace = (current: Workspace) => {
          if (!busyForAutoArchive(current)) return false
          recordProcessedPr(ws.id, pr, displayedAtStart)
          return true
        }
        if (keepBusyWorkspace(ws)) return
        console.log(`[pr-watcher] PR ${pr.state.toLowerCase()} for workspace '${ws.name}' — archiving`)

        // Best-effort cleanup (same as manual archive): stop dev server + terminal.
        // Agent is already not running here (guarded above).
        const canPurge = await stopDevServerForArchive(ws)
        if (stale()) return
        const current = getWorkspace(ws.id)
        if (!current || keepBusyWorkspace(current)) return
        const archived = await withWorkspaceLifecycleGuard(ws.id, async () => {
          await destroyTerminal(ws.id)
          const latest = getWorkspace(ws.id)
          if (!latest || check.invalidated || latest.archivedAt || keepBusyWorkspace(latest)) return null
          return archiveWorkspace(ws.id)
        })
        if (!archived) return
        if (archived.archivedAt && !canPurge) getMergeReceipts(ws.id).stopUnconfirmedAtArchive = archived.archivedAt
        lastKnownPr.delete(ws.id)
        lastProcessedPr.delete(ws.id)
        emitEphemeral(ws.id, 'workspace:archived', {
          reason: `PR ${pr.state.toLowerCase()}`,
          prUrl: pr.url,
        })

        // Only MERGED — closed-without-merge keeps the worktree so the user
        // can inspect / push fixes.
        if (pr.state === 'MERGED') {
          const { autoPurgeOnPrMerged, cascadeOnPrMerged } = getGlobalSettings()
          const archivedAt = archived.archivedAt
          if (archivedAt && (cascadeOnPrMerged || autoPurgeOnPrMerged)) {
            merged.push({
              root: archived,
              pr,
              cascade: cascadeOnPrMerged,
              purge: autoPurgeOnPrMerged,
              isCurrent: () => !check.invalidated && getWorkspace(ws.id)?.archivedAt === archivedAt,
              purges: new Map(),
              members: new Map(autoPurgeOnPrMerged ? [[ws.id, archived]] : []),
              completed: new Set(),
              warned: new Set(),
            })
          }
        }
        return // do not run base-change detection on a workspace we just archived
      }

      // Review, CI, mergeability, and readiness transitions (only on OPEN PRs;
      // first-sight is silent). Each check is independent so simultaneous
      // state changes emit every applicable event.
      if (pr.state === 'OPEN' && prev) {
        const payload = { prNumber: pr.number, prUrl: pr.url }

        if (prev.reviewDecision !== 'CHANGES_REQUESTED' && pr.reviewDecision === 'CHANGES_REQUESTED') {
          emitEphemeral(ws.id, 'pr:changes-requested', payload)
          markUnread(ws.id)
        }
        if (prev.reviewDecision !== 'APPROVED' && pr.reviewDecision === 'APPROVED') {
          emitEphemeral(ws.id, 'pr:approved', payload)
        }
        if (prev.ci.rollup !== 'FAILURE' && pr.ci.rollup === 'FAILURE') {
          emitEphemeral(ws.id, 'pr:ci-failed', payload)
          markUnread(ws.id)
        }
        if (prev.ci.rollup === 'FAILURE' && pr.ci.rollup === 'SUCCESS') {
          emitEphemeral(ws.id, 'pr:ci-recovered', payload)
        }
        if (prev.mergeable !== 'CONFLICTING' && pr.mergeable === 'CONFLICTING') {
          emitEphemeral(ws.id, 'pr:merge-conflict', payload)
          markUnread(ws.id)
        }
        const notBusy = !['extracting', 'brainstorming', 'executing', 'compacting'].includes(ws.status)
        if (notBusy && !prev.readyToMerge && pr.readyToMerge) {
          emitEphemeral(ws.id, 'pr:ready-to-merge', payload)
          markUnread(ws.id)
        }
      }

      // Cache the snapshot for the next tick. For non-OPEN PRs (closed /
      // merged) we preserve the previous `base` if the fresh snapshot is
      // missing one — keeps the OPEN→CLOSED/MERGED archiving logic stable.
      if (pr.state !== 'OPEN' || !pr.base) {
        const next: PrSnapshot = pr.base ? pr : { ...pr, base: prev?.base ?? pr.base }
        recordProcessedPr(ws.id, next, displayedAtStart)
        return
      }
      recordProcessedPr(ws.id, pr, displayedAtStart)

      // Emit the base-change event AFTER the snapshot is committed so a
      // sync:response replay on reconnect sees a consistent state. The
      // DB update + ws.sourceBranch mutation already happened above
      // (before computeGitStats).
      if (baseTransitionedFrom !== null) {
        emitEphemeral(ws.id, 'pr:base-changed', {
          oldBase: baseTransitionedFrom,
          newBase: pr.base,
          prUrl: pr.url,
        })
      }
    } catch (err) {
      console.error(
        `[pr-watcher] Failed to check PR for workspace '${ws.name}':`,
        err instanceof Error ? err.message : err,
      )
    } finally {
      checks.delete(check)
      if (!checks.size) activeChecks.delete(ws.id)
    }
  })
  // Native PR notifications and hooks take precedence over a cascade archiving the same workspace.
  for (const family of merged) pendingMerges.add(family)
  const completion = processMergedPrs()
  if (waitForMergeWork) await completion
}

/**
 * On-demand refresh of a single workspace's PR snapshot. Bypasses the 30s tick.
 * Publishes the snapshot and synchronizes the PR base. Lifecycle transitions
 * remain pending for the watcher, including OPEN → MERGED after a UI merge.
 *
 * Returns the fresh snapshot, or null if the workspace has no PR (cache entry
 * cleared in that case). Throws if the workspace doesn't exist.
 */
export async function refreshPrSnapshot(workspaceId: string): Promise<PrSnapshot | null> {
  const ws = getWorkspace(workspaceId)
  if (!ws) throw new Error(`Workspace '${workspaceId}' not found`)

  if (isWorkspaceLifecycleBusy(workspaceId)) return null
  const check = { invalidated: false }
  const checks = activeChecks.get(workspaceId) ?? new Set<{ invalidated: boolean }>()
  checks.add(check)
  activeChecks.set(workspaceId, checks)
  try {
    const snap = await getForgeProvider(resolveForge(ws.projectPath)).getPrStatus(ws.worktreePath, ws.workingBranch)
    const current = getWorkspace(workspaceId)
    if (
      check.invalidated ||
      isWorkspaceLifecycleBusy(workspaceId) ||
      !current ||
      current.archivedAt !== ws.archivedAt ||
      current.worktreePurgedAt !== ws.worktreePurgedAt
    )
      return null
    if (snap === null) {
      lastKnownPr.delete(workspaceId)
      return null
    }
    // Mirror the watcher's base-change detection so a manual refresh fixes a
    // stale `sourceBranch` (typical scenario: user ran `gh pr edit --base …`
    // and clicks the GitPanel refresh button instead of waiting for the next
    // 30s tick). Best-effort: a DB write failure here leaves the snapshot
    // cached but the metadata stale — the watcher will retry on its own.
    if (snap.state === 'OPEN' && snap.base && snap.base !== ws.sourceBranch) {
      try {
        updateWorkspaceSourceBranch(workspaceId, snap.base)
        emitEphemeral(workspaceId, 'pr:base-changed', {
          oldBase: ws.sourceBranch,
          newBase: snap.base,
          prUrl: snap.url,
        })
      } catch (err) {
        console.error(
          `[pr-watcher] updateWorkspaceSourceBranch (refresh) failed for '${ws.name}':`,
          err instanceof Error ? err.message : err,
        )
      }
    }
    lastKnownPr.set(workspaceId, snap)
    const processed = lastProcessedPr.get(workspaceId)
    if (
      !ws.prWatchDisabledAt &&
      !current.prWatchDisabledAt &&
      (processed?.number !== snap.number || processed.url !== snap.url)
    )
      lastProcessedPr.set(workspaceId, snap)
    return snap
  } finally {
    checks.delete(check)
    if (!checks.size) activeChecks.delete(workspaceId)
  }
}

/**
 * Runs a single check while honouring the `checking` re-entrancy guard. Used
 * both by the immediate boot-time kick-off and by the periodic timer tick.
 */
async function runOneCheck(): Promise<void> {
  if (checking) return
  checking = true
  try {
    await checkPrStatuses(false)
  } catch (err) {
    console.error('[pr-watcher] Unexpected error in checkPrStatuses:', err)
  } finally {
    checking = false
  }
  // Not awaited: a setup script can take minutes, and polling must go on.
  void releaseReadyWorkspaces().catch((err) => console.error('[pr-watcher] Could not start waiting workspaces:', err))
}

function scheduleNext(): void {
  timer = setTimeout(async () => {
    await runOneCheck()
    // A stop can land while the tick above is awaiting a `gh` call, which takes
    // seconds. Without this the loop re-arms itself after shutdown was asked
    // for, and `startPrWatcher`'s `if (timer) return` then sees a live timer.
    if (stopped) return
    scheduleNext()
  }, POLL_INTERVAL_MS)
  timer.unref?.()
}

/** Start polling GitHub for merged/closed PRs to auto-archive workspaces. */
export function startPrWatcher(): void {
  if (timer) return
  stopped = false
  // Kick off an immediate check so the front-end has fresh PR data on boot
  // without waiting for the first 30s tick. Fire-and-forget; the recurring
  // loop is scheduled independently and the `checking` guard prevents overlap.
  void runOneCheck()
  scheduleNext()
}

/** Stop the PR watcher polling loop. */
export function stopPrWatcher(): void {
  stopped = true
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}
