import fs from 'node:fs/promises'
import path from 'node:path'
import { getDb } from '../db/index.js'
import * as gitOps from '../utils/git-ops.js'
import { withGitRepoLock } from '../utils/git-repo-lock.js'
import { withWorkspaceLifecycleGuard } from '../utils/workspace-lifecycle-guard.js'
import { resolveWorktreesRoot } from '../utils/worktree-paths.js'
import { relocateVibeSessions } from './agent/engines/mistral-vibe/relocate.js'
import { clearStaleEngineSessionId, getAgentStatus, hasParallelReviewController } from './agent/orchestrator.js'
import { getStatus as getDevServerStatus } from './dev-server-service.js'
import { getForgeProvider } from './forge/registry.js'
import { resolveForge } from './forge/resolve.js'
import { getAllPrSnapshots, invalidateWorkspacePrCaches, refreshPrSnapshot } from './pr-watcher-service.js'
import { destroyTerminal } from './terminal-service.js'
import { broadcastAll } from './websocket-service.js'
import {
  getWorkspace,
  listWorkspaces,
  updateWorkingBranch,
  updateWorkspacePrUrl,
  updateWorkspaceSourceBranch,
  updateWorktreePath,
  type Workspace,
} from './workspace-service.js'
import { excludeFromProjectGit, listWorktrees } from './worktree-service.js'

export class WorkspaceCheckoutError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'WorkspaceCheckoutError'
  }
}

export interface WorkspaceCheckoutResult {
  workspace: Workspace
  /** Open pull request attached to the branch now checked out. */
  pullRequest: { number: number; url: string; base: string } | null
}

function requireWorkspace(id: string): Workspace {
  const workspace = getWorkspace(id)
  if (!workspace) throw new WorkspaceCheckoutError('not_found', `Workspace '${id}' not found`, 404)
  return workspace
}

/** Nothing may be using the checkout while its branch or its folder changes. */
async function requireIdleCheckout(id: string): Promise<Workspace> {
  const workspace = requireWorkspace(id)
  if (workspace.archivedAt || workspace.worktreePurgedAt)
    throw new WorkspaceCheckoutError('archived', 'Restore this workspace before changing its checkout')
  if (!workspace.worktreeOwned)
    throw new WorkspaceCheckoutError(
      'external_worktree',
      'Not available for attached external worktrees. Manage them with git directly.',
      400,
    )
  if (getAgentStatus(id) !== null || hasParallelReviewController(id))
    throw new WorkspaceCheckoutError('agent_running', 'Stop the agent before changing the checkout')
  await assertDevServerStopped(workspace)
  return workspace
}

/** Docker instances are found by branch name: once it changed, Kōbō could no longer stop a running one. */
export async function assertDevServerStopped({ id, projectPath, workingBranch }: Workspace): Promise<void> {
  const { status } = await getDevServerStatus(projectPath, workingBranch, id)
  if (status === 'queued' || status === 'starting' || status === 'running' || status === 'stopping')
    throw new WorkspaceCheckoutError('dev_server_running', 'Stop the development server before changing the checkout')
}

function broadcastCheckout({ id, workingBranch, sourceBranch, worktreePath }: Workspace): void {
  broadcastAll('workspace:checkout-updated', { workspaceId: id, workingBranch, sourceBranch, worktreePath })
}

/** Refuse whenever a checkout could mix or lose work. Call under the repository lock. */
async function assertSafeToSwitch(worktreePath: string): Promise<void> {
  gitOps.assertNoIndexLock(worktreePath)
  const operation = gitOps.getOngoingGitOperation(worktreePath)
  if (operation)
    throw new WorkspaceCheckoutError('operation_in_progress', `Finish or abort the ongoing ${operation} first`)
  if (gitOps.worktreeHasChangesStrict(worktreePath))
    throw new WorkspaceCheckoutError('dirty_worktree', 'Commit or stash your changes before switching branch')
  if (
    (await gitOps.getCheckedOutBranchAsync(worktreePath)) === null &&
    !(await gitOps.isHeadOnABranchAsync(worktreePath))
  )
    throw new WorkspaceCheckoutError(
      'detached_commits',
      'The worktree is on commits that belong to no branch. Create a branch there first, or they would be lost.',
    )
}

async function assertBranchFree(workspace: Workspace, branch: string): Promise<void> {
  const own = await fs.realpath(workspace.worktreePath)
  for (const worktree of await listWorktrees(workspace.projectPath)) {
    if (worktree.branch !== branch) continue
    if ((await fs.realpath(worktree.path).catch(() => worktree.path)) === own) continue
    throw new WorkspaceCheckoutError('branch_in_use', `Branch '${branch}' is already checked out in '${worktree.path}'`)
  }
}

/** Tell every tab, then look for the open pull request of the branch. Call after the lifecycle guard is released. */
export async function publishCheckout(id: string): Promise<WorkspaceCheckoutResult> {
  let pullRequest: WorkspaceCheckoutResult['pullRequest'] = null
  try {
    const found = await refreshPrSnapshot(id)
    // Null also means that the lookup failed or was overtaken, so it never detaches anything here.
    if (found?.state === 'OPEN') {
      pullRequest = { number: found.number, url: found.url, base: found.base }
      updateWorkspacePrUrl(id, found.url)
    }
  } catch (err) {
    // The checkout itself succeeded.
    console.error(`[workspace-checkout] pull request lookup failed for '${id}':`, err)
  }
  const workspace = requireWorkspace(id)
  broadcastCheckout(workspace)
  return { workspace, pullRequest }
}

/** Check out another branch in the workspace's worktree. The folder does not move. */
export async function switchWorkspaceBranch(
  id: string,
  input: { branch: string; create?: boolean; sourceBranch?: string },
): Promise<WorkspaceCheckoutResult> {
  const { branch, create = false, sourceBranch } = input
  if (!(create ? gitOps.isValidBranchName(branch) : gitOps.isSafeGitRefName(branch)))
    throw new WorkspaceCheckoutError('invalid_branch', `Invalid branch name: ${branch}`, 400)
  if (sourceBranch !== undefined && !gitOps.isValidBranchName(sourceBranch))
    throw new WorkspaceCheckoutError('invalid_branch', `Invalid source branch name: ${sourceBranch}`, 400)

  await withWorkspaceLifecycleGuard(id, async () => {
    const workspace = await requireIdleCheckout(id)
    const { worktreePath } = workspace
    const source = sourceBranch ?? workspace.sourceBranch
    if (branch === source)
      throw new WorkspaceCheckoutError('same_as_source', `'${branch}' is the source branch of this workspace`, 400)
    await withGitRepoLock(worktreePath, async () => {
      await assertSafeToSwitch(worktreePath)
      // Best-effort: offline, the branches already known locally remain usable.
      await gitOps.fetchAllBranchesAsync(worktreePath).catch(() => {})
      const exists = gitOps.branchExists(worktreePath, branch)
      if (create && exists) throw new WorkspaceCheckoutError('branch_exists', `Branch '${branch}' already exists`)
      if (!create && !exists)
        throw new WorkspaceCheckoutError('branch_not_found', `Branch '${branch}' does not exist`, 404)
      if ((create || sourceBranch !== undefined) && !gitOps.branchExists(worktreePath, source))
        throw new WorkspaceCheckoutError('branch_not_found', `Source branch '${source}' does not exist`, 404)
      await assertBranchFree(workspace, branch)
      await gitOps.switchBranchAsync(worktreePath, branch, create ? source : undefined)
      recordWorkingBranch(id, branch)
      if (sourceBranch !== undefined) updateWorkspaceSourceBranch(id, sourceBranch)
    })
  })
  return publishCheckout(id)
}

/** Put the recorded branch back in the worktree after something else checked out another one. */
export async function restoreWorkspaceBranch(id: string): Promise<WorkspaceCheckoutResult> {
  await withWorkspaceLifecycleGuard(id, async () => {
    const workspace = await requireIdleCheckout(id)
    const { worktreePath, workingBranch } = workspace
    await withGitRepoLock(worktreePath, async () => {
      if ((await gitOps.getCheckedOutBranchAsync(worktreePath)) === workingBranch) return
      await assertSafeToSwitch(worktreePath)
      if (!gitOps.branchExists(worktreePath, workingBranch))
        throw new WorkspaceCheckoutError('branch_not_found', `Branch '${workingBranch}' no longer exists`, 404)
      await assertBranchFree(workspace, workingBranch)
      await gitOps.switchBranchAsync(worktreePath, workingBranch)
      invalidateWorkspacePrCaches(id)
    })
  })
  return publishCheckout(id)
}

/** Resolve symbolic links in the part of the path that already exists. */
async function canonicalTarget(target: string): Promise<string> {
  try {
    return await fs.realpath(target)
  } catch {
    const parent = path.dirname(target)
    return parent === target ? target : path.join(await canonicalTarget(parent), path.basename(target))
  }
}

function isInside(parent: string, target: string): boolean {
  const relative = path.relative(parent, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Move the worktree folder. `rawPath` is absolute, starts with `~`, or is relative to the project. */
export async function moveWorkspaceWorktree(id: string, rawPath: string): Promise<Workspace> {
  if (!rawPath.trim()) throw new WorkspaceCheckoutError('invalid_path', 'A destination path is required', 400)
  const moved = await withWorkspaceLifecycleGuard(id, async () => {
    const workspace = await requireIdleCheckout(id)
    const { projectPath, worktreePath } = workspace
    let requested: string
    try {
      requested = resolveWorktreesRoot(projectPath, rawPath)
    } catch (err) {
      throw new WorkspaceCheckoutError('invalid_path', err instanceof Error ? err.message : 'Invalid path', 400)
    }
    const target = await canonicalTarget(requested)
    if (target === (await canonicalTarget(worktreePath))) return false
    const [main, ...others] = await listWorktrees(projectPath)
    // Inside another worktree, the folder would be deleted together with it.
    for (const worktree of others) {
      if (isInside(await canonicalTarget(worktree.path), target))
        throw new WorkspaceCheckoutError(
          'invalid_path',
          `The destination is inside the worktree '${worktree.path}'`,
          400,
        )
    }
    if (main && isInside(path.join(await canonicalTarget(main.path), '.git'), target))
      throw new WorkspaceCheckoutError('invalid_path', 'The destination is inside the Git directory', 400)
    if (await fs.lstat(target).catch(() => null))
      throw new WorkspaceCheckoutError('path_exists', `'${target}' already exists`)
    // Its shell would keep the old path.
    await destroyTerminal(id)
    await withGitRepoLock(projectPath, () => {
      gitOps.moveWorktree(projectPath, worktreePath, target)
      updateWorktreePath(id, target)
    })
    await moveConversations(workspace, target)
    await excludeFromProjectGit(projectPath, target).catch((err) =>
      console.error(`[workspace-checkout] could not exclude '${target}' from the project's git status:`, err),
    )
    return true
  })
  const workspace = requireWorkspace(id)
  if (moved) broadcastCheckout(workspace)
  return workspace
}

/**
 * Claude Code and Codex resume in the folder they are given; Vibe has to be told that it moved. A conversation
 * it cannot move would fail every command, so it is let go: the next message starts a fresh one.
 */
export async function moveConversations({ id, name }: Workspace, worktreePath: string): Promise<void> {
  const sessions = getDb()
    .prepare(
      "SELECT id, engine_session_id AS nativeId FROM agent_sessions WHERE workspace_id = ? AND engine = 'mistral-vibe' AND engine_session_id IS NOT NULL",
    )
    .all(id) as { id: string; nativeId: string }[]
  const failed = await relocateVibeSessions([...new Set(sessions.map((session) => session.nativeId))], worktreePath)
  if (!failed.length) return
  for (const session of sessions) if (failed.includes(session.nativeId)) clearStaleEngineSessionId(id, session.id)
  broadcastAll('workspace:conversation-reset', { workspaceId: id, workspaceName: name })
}

/** Where git now keeps the workspace's branch, for a worktree moved outside Kōbō. Null when nowhere. */
export async function findMovedWorktree(workspace: Workspace): Promise<string | null> {
  // A folder recorded by another workspace is not ours: purging this one would delete it.
  const taken = new Set(
    listWorkspaces(true).flatMap((other) => (other.id === workspace.id ? [] : [other.worktreePath])),
  )
  const [, ...linked] = await listWorktrees(workspace.projectPath)
  for (const { branch, path: folder } of linked) {
    if (branch !== workspace.workingBranch || folder === workspace.worktreePath || taken.has(folder)) continue
    if (await fs.stat(folder).catch(() => null)) return folder
  }
  return null
}

/** Record the branch now checked out, and forget the pull request of the previous one. */
export function recordWorkingBranch(id: string, branch: string): void {
  updateWorkingBranch(id, branch)
  updateWorkspacePrUrl(id, null)
  // Otherwise the previous branch's pull request would archive this workspace when it merges.
  invalidateWorkspacePrCaches(id)
}

/** Workspaces built on a branch that no longer exists under its old name follow the new one. */
export function followRenamedSource(workspace: Workspace, newName: string): void {
  const { projectPath, worktreePath, workingBranch: oldName } = workspace
  if (gitOps.branchExists(worktreePath, oldName)) return
  for (const other of listWorkspaces(true)) {
    if (other.projectPath !== projectPath || other.sourceBranch !== oldName) continue
    updateWorkspaceSourceBranch(other.id, newName)
    broadcastCheckout(requireWorkspace(other.id))
  }
}

const openPullRequest = (branch: string) =>
  new WorkspaceCheckoutError(
    'open_pull_request',
    `A pull request is open from or into '${branch}': renaming would close or detach it. Merge or close it first.`,
  )

/** Refuse a rename on origin that would lose something. Returns the remote commit, null when origin lacks the branch. */
async function checkOriginRename({ projectPath, worktreePath, workingBranch }: Workspace): Promise<string | null> {
  gitOps.assertCurrentBranch(worktreePath, workingBranch)
  const sha = await gitOps.getRemoteBranchShaAsync(worktreePath, workingBranch)
  if (!sha) return null
  const provider = getForgeProvider(resolveForge(projectPath))
  if (provider.id !== 'none' && !(await provider.isAvailable(worktreePath)).available)
    throw new WorkspaceCheckoutError(
      'pull_request_unknown',
      'The forge CLI is unavailable, so open pull requests cannot be checked. Renaming on origin could close one.',
    )
  // Forges close a pull request when its base disappears too.
  const snapshots = getAllPrSnapshots()
  const targeted = listWorkspaces().some((other) => {
    const snapshot = snapshots[other.id]
    return other.projectPath === projectPath && snapshot?.state === 'OPEN' && snapshot.base === workingBranch
  })
  if (targeted) throw openPullRequest(workingBranch)
  if (!(await gitOps.localBranchContainsRemoteAsync(worktreePath, workingBranch, sha)))
    throw new WorkspaceCheckoutError(
      'remote_ahead',
      `origin/${workingBranch} has commits you do not have locally. Pull them first.`,
    )
  return sha
}

/** Rename the branch in git, on origin too when asked. Nothing is renamed when either part fails. */
export async function renameGitBranch(workspace: Workspace, newName: string, renameRemote: boolean): Promise<void> {
  const { id, projectPath, worktreePath, workingBranch } = workspace
  await withGitRepoLock(worktreePath, async () => {
    // Even a local rename loses the pull request: forges and Kōbō find it by branch name. Null also means that the
    // lookup failed, so one already known is trusted, and one attached earlier too when origin is about to change.
    const pr = await getForgeProvider(resolveForge(projectPath)).getPrStatus(worktreePath, workingBranch)
    const known = getAllPrSnapshots()[id]?.state === 'OPEN' || (renameRemote && !!workspace.prUrl)
    if (pr ? pr.state === 'OPEN' : known) throw openPullRequest(workingBranch)
    const sha = renameRemote ? await checkOriginRename(workspace) : null
    gitOps.renameBranch(worktreePath, workingBranch, newName)
    if (!sha) return
    try {
      await gitOps.renameRemoteBranchAsync(worktreePath, workingBranch, newName, sha)
    } catch (err) {
      gitOps.renameBranch(worktreePath, newName, workingBranch)
      throw err
    }
    await gitOps
      .setUpstreamAsync(worktreePath, newName)
      .catch((err) => console.error('[workspace-checkout] could not track the renamed remote branch:', err))
  })
}
