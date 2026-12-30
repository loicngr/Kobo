import { withWorkspaceLifecycleGuard } from '../utils/workspace-lifecycle-guard.js'

// src/server/services/change-source-branch-service.ts

import * as path from 'node:path'
import { runBoundedProcess } from '../utils/bounded-process.js'
import * as gitOps from '../utils/git-ops.js'
import { withGitRepoLock } from '../utils/git-repo-lock.js'
import { getAgentStatus, hasParallelReviewController } from './agent/orchestrator.js'
import { getForgeProvider } from './forge/registry.js'
import { resolveForge } from './forge/resolve.js'
import { getAllPrSnapshots } from './pr-watcher-service.js'
import { getEffectiveSettings } from './settings-service.js'
import { getWorkspace, updateWorkspaceSourceBranch } from './workspace-service.js'

/** Above this many proper commits, refuse and ask for a manual rebase. */
export const MAX_PROPER_COMMITS = 50

/** Label written by `stashPush` and read back by `stashPop` — see F27. */
const STASH_LABEL = 'kobo-change-source-branch'

/** Wall-clock limit on the custom change-source-branch script. */
const SCRIPT_TIMEOUT_MS = 5 * 60 * 1000

export interface ChangeSourceBranchResult {
  status: 'done' | 'aligned' | 'conflict' | 'too-many' | 'dirty'
  /** True when the working branch has a remote upstream — its history was rewritten. */
  forcePushNeeded: boolean
  /** Number of proper commits replayed (0 for the aligned path). */
  commitCount: number
  /** Non-fatal problems worth showing the user (e.g. the backup rotation could not run). */
  warnings?: string[]
}

/**
 * Rotate the backup branches, best-effort. Called on EVERY exit path that has
 * already created one — a conflict is precisely the case that repeats, and
 * rotating only on full success let the failure scenario grow without bound.
 * Returns the warnings so a caller can surface them instead of burying them in
 * the server log; never throws, since the outcome being returned (or the error
 * being rethrown) always matters more than the housekeeping.
 */
function rotateBackupBranches(worktreePath: string, workingBranch: string): string[] {
  try {
    const { warnings } = gitOps.pruneBackupBranches(worktreePath, workingBranch, BACKUP_BRANCHES_KEPT)
    for (const warning of warnings) console.warn(`[change-source-branch] ${warning}`)
    return warnings
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn(`[change-source-branch] backup rotation failed: ${message}`)
    return [`Backup branch rotation failed: ${message}`]
  }
}

/** Three kept means two levels of fallback beyond the branch just created. */
const BACKUP_BRANCHES_KEPT = 3

/**
 * Re-target a workspace onto `newBase`: reconstruct its working branch via
 * cherry-pick of its proper commits, update the `source_branch` metadata, and
 * change the PR base if a PR exists. Throws on validation failures (agent
 * running, unknown base). Returns a status discriminating the outcome.
 */
export async function changeSourceBranch(workspaceId: string, newBase: string): Promise<ChangeSourceBranchResult> {
  // Always acquire workspace ownership before the shared repository lock.
  return withWorkspaceLifecycleGuard(workspaceId, () => {
    const workspace = getWorkspace(workspaceId)
    if (!workspace) throw new Error(`Workspace '${workspaceId}' not found`)
    return withGitRepoLock(workspace.worktreePath, () => changeSourceBranchGuarded(workspaceId, newBase))
  })
}

async function changeSourceBranchGuarded(workspaceId: string, newBase: string): Promise<ChangeSourceBranchResult> {
  const workspace = getWorkspace(workspaceId)
  if (!workspace) throw new Error(`Workspace '${workspaceId}' not found`)

  if (getAgentStatus(workspaceId) !== null || hasParallelReviewController(workspaceId)) {
    throw new Error('Cannot change the source branch while the agent is running — stop it first')
  }

  const oldBase = workspace.sourceBranch
  const trimmedNew = newBase.trim()
  if (!trimmedNew) throw new Error('New source branch is required')
  if (trimmedNew === oldBase) throw new Error(`The source branch is already '${oldBase}'`)

  const worktreePath = workspace.worktreePath
  const workingBranch = workspace.workingBranch

  const effective = getEffectiveSettings(workspace.projectPath)
  const customScript = effective.changeSourceBranchScript?.trim() ?? ''
  if (customScript.length > 0) {
    // Un script personnalisé remplace la STRATEGIE, jamais les GARANTIES.
    // Le script par défaut fait `git reset --hard`, qui détruit sans recours
    // le travail non commité et les fichiers non suivis. Le chemin intégré
    // sait mettre de côté puis restaurer quand la branche est alignée ; un
    // script arbitraire étant une boîte noire, on ne peut pas le supposer —
    // donc tout worktree sale est refusé ici, sans exception.
    // Fail-closed: `worktreeHasChanges` swallows any git failure and reports
    // "clean" (see its doc comment), which is exactly wrong on a destructive
    // path — an unknown state must never be read as "safe to reset --hard".
    // `worktreeHasChangesStrict` lets the error through instead, and here we
    // treat that failure the same as "dirty": refuse rather than guess.
    let dirty: boolean
    try {
      dirty = gitOps.worktreeHasChangesStrict(worktreePath)
    } catch (err) {
      console.error('[change-source-branch] could not determine worktree state, refusing as a precaution:', err)
      dirty = true
    }
    if (dirty) {
      return { status: 'dirty', forcePushNeeded: false, commitCount: 0 }
    }
    // A stale index.lock makes every git write fail half-way through, and the
    // raw git message tells the user nothing. Typical origin: a setup/cleanup
    // script SIGKILLed at its timeout during a commit. Both paths hold the lock.
    gitOps.assertNoIndexLock(worktreePath)
    gitOps.assertCurrentBranch(worktreePath, workingBranch)
    // The default script lists the commits to keep against this ref, and reads a missing one as "nothing to keep".
    if (/origin\/\$\{?KOBO_OLD_BASE\b/.test(customScript)) {
      await gitOps.fetchAllBranchesAsync(worktreePath)
      if (!gitOps.commitExists(worktreePath, `refs/remotes/origin/${oldBase}`))
        throw new Error(
          `The current source branch '${oldBase}' is not on origin, so the commits to keep cannot be determined. Push that branch first.`,
        )
    }
    return runCustomScript(workspace, oldBase, trimmedNew, effective.changeSourceBranchScript)
  }

  // Both strategies run under the repository lock: it fetches,
  // resets and cherry-picks, all of which touch the COMMON git dir shared by
  // every worktree of the project. A concurrent fetch from the PR watcher
  // during the cherry-pick leaves it aborted mid-way.
  return runBuiltInStrategy(workspaceId, worktreePath, workingBranch, workspace.projectPath, oldBase, trimmedNew)
}

/** The built-in cherry-pick strategy. Always called under the repository lock. */
async function runBuiltInStrategy(
  workspaceId: string,
  worktreePath: string,
  workingBranch: string,
  projectPath: string,
  oldBase: string,
  trimmedNew: string,
): Promise<ChangeSourceBranchResult> {
  // Index-lock guard FIRST, and here rather than at the entry point: the
  // repository lock above may have queued us for a while, so a check made at
  // request time describes a state that no longer holds — it would miss a lock
  // taken since, or report one that has been released in the meantime.
  gitOps.assertNoIndexLock(worktreePath)

  // Fetch every branch so all `origin/*` refs are current: the proper-commit
  // computation and the `reset --hard` target both depend on fresh refs.
  // Best-effort — offline still lets us proceed with whatever is local, and
  // the branchExists check below is the authoritative gate for the new base
  // (it throws a clean error, mapped to a 400, rather than a raw fetch error).
  try {
    await gitOps.fetchAllBranchesAsync(worktreePath)
  } catch {
    // offline / no remote — proceed with local refs
  }
  assertWorkspaceUnchanged(workspaceId, worktreePath, workingBranch, oldBase)
  gitOps.assertCurrentBranch(worktreePath, workingBranch)
  if (getAgentStatus(workspaceId) !== null || hasParallelReviewController(workspaceId))
    throw new Error('Cannot change the source branch while the agent is running')
  if (!gitOps.branchExists(worktreePath, trimmedNew, 'origin')) {
    throw new Error(`Source branch 'origin/${trimmedNew}' does not exist`)
  }

  const commits = gitOps.listProperCommits(worktreePath, workingBranch, trimmedNew, oldBase)
  const forcePushNeeded = gitOps.branchExists(worktreePath, workingBranch, 'origin')

  if (commits.length > MAX_PROPER_COMMITS) {
    return { status: 'too-many', forcePushNeeded, commitCount: commits.length }
  }

  const isAligned = commits.length === 0
  // Fail-closed, same rule as the custom-script path above: an indeterminate
  // worktree state must never be read as "nothing to lose". Refuse right
  // here, before either branch below — in particular before the
  // `isAligned && dirty` stash path, since stashing a state we could not
  // inspect would be worse than refusing outright.
  let dirty: boolean
  try {
    dirty = gitOps.worktreeHasChangesStrict(worktreePath)
  } catch (err) {
    console.error('[change-source-branch] could not determine worktree state, refusing as a precaution:', err)
    return { status: 'dirty', forcePushNeeded, commitCount: commits.length }
  }

  if (!isAligned && dirty) {
    return { status: 'dirty', forcePushNeeded, commitCount: commits.length }
  }

  const stashed = isAligned && dirty
  if (stashed) gitOps.stashPush(worktreePath, STASH_LABEL)

  try {
    gitOps.reconstructBranchOnto(worktreePath, workingBranch, trimmedNew, commits)
  } catch (err) {
    if (err instanceof gitOps.GitConflictError) {
      // Record the new base even when conflicted: the cherry-pick is left in
      // progress for the agent (or the cancel-source-change route) to resolve
      // or abort. `stashed` is always false here — a conflict needs commits,
      // the stash path is aligned-only — so no stash is stranded.
      updateWorkspaceSourceBranch(workspaceId, trimmedNew)
      return {
        status: 'conflict',
        forcePushNeeded,
        commitCount: commits.length,
        warnings: emptyToUndefined(rotateBackupBranches(worktreePath, workingBranch)),
      }
    }
    // Non-conflict failure (e.g. the `reset --hard` itself failed) — best
    // effort restore of the stash before letting the error propagate, same
    // as the original `finally` did, so the user doesn't lose uncommitted
    // work on an unrelated failure.
    if (stashed) {
      try {
        gitOps.stashPop(worktreePath, STASH_LABEL)
      } catch {
        /* best-effort — the original error is more relevant than this one */
      }
    }
    // The backup branch is created first, so it exists even when the reset that
    // follows blew up. Rotate before rethrowing; its own warnings can only be
    // logged here, the error is what reaches the caller.
    rotateBackupBranches(worktreePath, workingBranch)
    throw err
  }

  // The reset/reconstruct already landed on disk at this point. Update the
  // DB's source_branch BEFORE attempting the stash pop: if the pop conflicts
  // (the stashed local edits collide with the new base's content), the
  // worktree and DB must not disagree about which base it's on — the user
  // resolves the stash conflict manually, same as a cherry-pick conflict.
  updateWorkspaceSourceBranch(workspaceId, trimmedNew)

  if (stashed) {
    try {
      gitOps.stashPop(worktreePath, STASH_LABEL)
    } catch {
      return {
        status: 'conflict',
        forcePushNeeded,
        commitCount: commits.length,
        warnings: emptyToUndefined(rotateBackupBranches(worktreePath, workingBranch)),
      }
    }
  }

  // The pr-watcher adopts the PR's base as source branch: a PR left on the old
  // base silently undoes this change, so a failed update must reach the user.
  let prBaseWarning: string | undefined
  try {
    const provider = getForgeProvider(resolveForge(projectPath))
    if (provider.capabilities.canChangePrBase) {
      const pr = await provider.getPrStatus(worktreePath, workingBranch)
      if (pr) await provider.changePrBase(worktreePath, trimmedNew)
      // Providers answer null for "no PR" and for a failed lookup alike; the
      // watcher's last snapshot tells the two apart.
      else if (getAllPrSnapshots()[workspaceId]?.state === 'OPEN') throw new Error('the open PR could not be read')
    }
  } catch (err) {
    console.error('[change-source-branch] PR base update failed (non-fatal):', err)
    prBaseWarning = `The PR base could not be updated to '${trimmedNew}' (${err instanceof Error ? err.message : String(err)}). Update it on the forge, or the workspace will return to the PR's base.`
  }

  // Each backup pins a whole previous history and git can never reclaim it.
  const warnings = [...rotateBackupBranches(worktreePath, workingBranch), ...(prBaseWarning ? [prBaseWarning] : [])]

  return {
    status: isAligned ? 'aligned' : 'done',
    forcePushNeeded,
    commitCount: commits.length,
    warnings: emptyToUndefined(warnings),
  }
}

/** Keep `warnings` out of the JSON response entirely when there is nothing to say. */
function emptyToUndefined(warnings: string[]): string[] | undefined {
  return warnings.length > 0 ? warnings : undefined
}

/** Spawn the script with `bash -c`, return the standard result on exit 0, throw on non-zero. */
async function runCustomScript(
  workspace: { id: string; name: string; worktreePath: string; projectPath: string; workingBranch: string },
  oldBase: string,
  newBase: string,
  script: string,
): Promise<ChangeSourceBranchResult> {
  const forgeId = resolveForge(workspace.projectPath)
  const projectName = path.basename(workspace.projectPath)
  // Best-effort PR/MR lookup — '' on no PR / missing CLI / forge='none'.
  let prNumber = ''
  try {
    const provider = getForgeProvider(forgeId)
    const snapshot = await provider.getPrStatus(workspace.worktreePath, workspace.workingBranch)
    if (snapshot?.number) prNumber = String(snapshot.number)
  } catch (err) {
    console.warn('[change-source-branch] PR lookup failed, KOBO_PR_NUMBER will be empty:', err)
  }
  assertWorkspaceUnchanged(workspace.id, workspace.worktreePath, workspace.workingBranch, oldBase)
  gitOps.assertCurrentBranch(workspace.worktreePath, workspace.workingBranch)
  if (gitOps.worktreeHasChangesStrict(workspace.worktreePath))
    return { status: 'dirty', forcePushNeeded: false, commitCount: 0 }
  if (getAgentStatus(workspace.id) !== null || hasParallelReviewController(workspace.id))
    throw new Error('Cannot change the source branch while the agent is running')
  try {
    await runBoundedProcess('bash', ['-c', script], {
      cwd: workspace.worktreePath,
      timeoutMs: SCRIPT_TIMEOUT_MS,
      env: {
        ...process.env,
        KOBO_NEW_BASE: newBase,
        KOBO_OLD_BASE: oldBase,
        KOBO_WORKING_BRANCH: workspace.workingBranch,
        KOBO_WORKTREE_PATH: workspace.worktreePath,
        KOBO_PROJECT_PATH: workspace.projectPath,
        KOBO_PROJECT_NAME: projectName,
        KOBO_WORKSPACE_ID: workspace.id,
        KOBO_WORKSPACE_NAME: workspace.name,
        KOBO_FORGE: forgeId,
        KOBO_PR_NUMBER: prNumber,
      },
    })
  } catch (err) {
    throw new Error(`Custom change-source-branch script failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  updateWorkspaceSourceBranch(workspace.id, newBase)
  return { status: 'done', forcePushNeeded: false, commitCount: 0 }
}

/** Async lookups must not authorize mutations using obsolete workspace metadata. */
function assertWorkspaceUnchanged(id: string, worktreePath: string, branch: string, sourceBranch: string): void {
  const current = getWorkspace(id)
  if (
    !current ||
    current.archivedAt ||
    current.worktreePurgedAt ||
    current.worktreePath !== worktreePath ||
    current.workingBranch !== branch ||
    current.sourceBranch !== sourceBranch
  ) {
    throw new Error('Workspace changed during source-branch validation; retry the operation')
  }
}
