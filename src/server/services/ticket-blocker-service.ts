import { fastForwardToSourceAsync } from '../utils/git-ops.js'
import { withGitRepoLock } from '../utils/git-repo-lock.js'
import { isWorkspaceLifecycleBusy, withWorkspaceLifecycleGuard } from '../utils/workspace-lifecycle-guard.js'
import * as agentManager from './agent/orchestrator.js'
import * as autoLoopService from './auto-loop-service.js'
import { parseNotionUrl, updateNotionStatus } from './notion-service.js'
import { getEffectiveSettings } from './settings-service.js'
import { runSetupScript } from './setup-script-service.js'
import { beginWorkspaceCreation, isUpdateMaintenanceActive } from './update-maintenance-service.js'
import { broadcastAll, emit } from './websocket-service.js'
import {
  getWorkspace,
  listTicketBlockedWorkspaces,
  setWorkspaceTicketBlock,
  updateWorkspaceStatus,
  type Workspace,
} from './workspace-service.js'

/** Last reported reason per workspace: a failed release is retried on every watcher tick. */
const reported = new Map<string, string>()
let releasing = false

export function _resetTicketBlockersForTest(): void {
  reported.clear()
  releasing = false
}

const say = (workspaceId: string, text: string) => emit(workspaceId, 'setup:output', { text: `[kobo] ${text}` })

/** Every tab: the drawer shows the tickets a workspace waits for. */
function publish(id: string, closedTicket?: string): void {
  const workspace = getWorkspace(id)
  if (!workspace) return
  broadcastAll('workspace:ticket-block', {
    workspaceId: id,
    workspaceName: workspace.name,
    status: workspace.status,
    ticketBlock: workspace.ticketBlock,
    ...(closedTicket ? { closedTicket } : {}),
  })
}

/** The first launch of a workspace. Its saved prompt is cleared only once the engine recorded it. */
export function startInitialAgent(workspace: Workspace, prompt: string, effort?: string | null): void {
  agentManager.startAgent(
    workspace.id,
    workspace.worktreePath,
    prompt,
    workspace.autoLoop && workspace.brainstormModel ? workspace.brainstormModel : workspace.model,
    false,
    workspace.agentPermissionMode,
    undefined,
    effort || workspace.reasoningEffort,
    undefined,
    { persistInitialPrompt: true },
  )
}

function notionId(url: string | null): string | null {
  try {
    return url ? parseNotionUrl(url) : null
  } catch {
    return null
  }
}

/** Workspaces of the same project that still wait for the ticket `blocker` handles. */
function waitingFor(blocker: Workspace) {
  const id = notionId(blocker.notionUrl)
  if (!id) return []
  return listTicketBlockedWorkspaces().flatMap((workspace) => {
    if (workspace.projectPath !== blocker.projectPath) return []
    const ticket = workspace.ticketBlock.tickets.find((entry) => !entry.merged && notionId(entry.url) === id)
    return ticket ? [{ workspace, ticket }] : []
  })
}

/** Based on the state, not on a transition: the merge may have happened while Kōbō was stopped. */
export function recordTicketMerged(blocker: Workspace, base: string): void {
  for (const { workspace, ticket } of waitingFor(blocker)) {
    // Merged elsewhere, its work is not in the branch this workspace starts from.
    if (workspace.sourceBranch !== base) continue
    ticket.merged = true
    setWorkspaceTicketBlock(workspace.id, workspace.ticketBlock)
    publish(workspace.id)
  }
}

export function reportTicketClosed(blocker: Workspace): void {
  for (const { workspace, ticket } of waitingFor(blocker)) {
    say(
      workspace.id,
      `The pull request of "${ticket.title}" was closed without being merged. This workspace keeps waiting; start it yourself if it no longer depends on that ticket.`,
    )
    publish(workspace.id, ticket.title)
  }
}

/** Start every workspace whose tickets are all merged. Called on each watcher tick, so a restart loses nothing. */
export async function releaseReadyWorkspaces(): Promise<void> {
  if (releasing) return
  releasing = true
  try {
    for (const { id, ticketBlock, worktreePurgedAt } of listTicketBlockedWorkspaces()) {
      if (agentManager.isShuttingDown() || isUpdateMaintenanceActive()) return
      if (worktreePurgedAt || !ticketBlock.tickets.every((ticket) => ticket.merged)) continue
      if (isWorkspaceLifecycleBusy(id) || autoLoopService.isInitialLaunchQueued(id)) continue
      try {
        await releaseWorkspace(id)
        reported.delete(id)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (reported.get(id) !== message) say(id, message)
        reported.set(id, message)
      }
    }
  } finally {
    releasing = false
  }
}

/**
 * Update the branch, run the setup script on that code, then start the agent.
 * `byUser` starts at once whatever the tickets, like any manual launch.
 */
export async function releaseWorkspace(id: string, { byUser = false } = {}): Promise<void> {
  // An update of Kōbō must not begin halfway, and nothing may start during one.
  const finish = beginWorkspaceCreation()
  if (!finish) throw new Error('Kōbō is being updated; start this workspace again in a moment')
  try {
    if (!getWorkspace(id)?.ticketBlock) throw new Error(`Workspace '${id}' is not waiting for a ticket`)
    const prepared =
      autoLoopService.isInitialLaunchQueued(id) || (await withWorkspaceLifecycleGuard(id, () => prepare(id, byUser)))
    const workspace = getWorkspace(id)
    if (!prepared || !workspace || agentManager.isShuttingDown()) return
    // The block stays until this very moment: the queue is lost on restart, the block is not.
    const start = (current: Workspace) => {
      setWorkspaceTicketBlock(id, null)
      updateWorkspaceStatus(id, 'brainstorming')
      publish(id)
      startInitialAgent(current, current.initialPrompt ?? '', current.ticketBlock?.effort)
      const { notionStatusProperty, notionInProgressStatus } = getEffectiveSettings(current.projectPath)
      if (current.notionUrl && notionStatusProperty && notionInProgressStatus)
        updateNotionStatus(current.notionUrl, notionStatusProperty, notionInProgressStatus).catch((err) =>
          console.error('[ticket-blocker] Failed to update Notion status:', err),
        )
    }
    if (byUser || !autoLoopService.queueInitialLaunch(id, start)) start(workspace)
    else say(id, 'The tickets it waited for are merged. Waiting for a free agent slot.')
  } finally {
    finish()
  }
}

/** Returns false when the setup script failed: the usual Start button then retries it. */
async function prepare(id: string, byUser: boolean): Promise<boolean> {
  const workspace = getWorkspace(id)
  if (!workspace?.ticketBlock) return false
  if (workspace.archivedAt || workspace.worktreePurgedAt) throw new Error('Restore the workspace before starting it')
  const { worktreePath, sourceBranch } = workspace
  try {
    await withGitRepoLock(worktreePath, () => fastForwardToSourceAsync(worktreePath, sourceBranch))
  } catch (err) {
    console.error(`[ticket-blocker] could not update '${id}' from '${sourceBranch}':`, err)
    const problem = `The branch could not be updated from '${sourceBranch}'`
    if (!byUser)
      throw new Error(`${problem}, so the agent was not started. Kōbō tries again; you can also start it yourself.`)
    say(id, `${problem}: the agent starts on its current code.`)
  }
  const { setupScript } = getEffectiveSettings(workspace.projectPath)
  if (!workspace.ticketBlock.runSetup || !setupScript) return true
  updateWorkspaceStatus(id, 'extracting')
  publish(id)
  say(id, 'Running setup script...')
  const succeeded = await runSetupScript(id, worktreePath, setupScript, {
    workspaceName: workspace.name,
    branchName: workspace.workingBranch,
    sourceBranch,
    projectPath: workspace.projectPath,
  }).then(
    ({ exitCode }) => exitCode === 0,
    () => false,
  )
  if (!succeeded && agentManager.isShuttingDown()) return false
  updateWorkspaceStatus(id, succeeded ? 'idle' : 'error')
  if (!succeeded) {
    setWorkspaceTicketBlock(id, null)
    autoLoopService.block(id, 'Setup failed; fix the setup script and retry the initial launch.')
    say(id, 'Setup script failed: the agent was NOT started. Fix the script and click Start to retry.')
  }
  publish(id)
  return succeeded
}
