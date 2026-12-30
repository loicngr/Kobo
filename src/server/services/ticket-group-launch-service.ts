import { findTicketLoop, type GroupTicketInput, MAX_GROUP_TICKETS, type TicketRef } from '../../shared/ticket-group.js'
import { slugifyBranchSegment } from '../utils/git-ops.js'
import { deferUntilWorkspaceAvailable, isWorkspaceLifecycleBusy } from '../utils/workspace-lifecycle-guard.js'
import { isShuttingDown } from './agent/orchestrator.js'
import type { NotionPageContent } from './notion-service.js'
import { parseNotionUrl } from './notion-service.js'
import { beginWorkspaceCreation } from './update-maintenance-service.js'
import { emit } from './websocket-service.js'
import { getWorkspace, type Workspace } from './workspace-service.js'

const MAX_GROUP_CONTENT_CHARS = 8000

/** Appended to the initial prompt when the user chose to start the agents later. */
export const WAIT_BEFORE_WORK_PROMPT = `\n\n## Do not start yet

The user chose not to start the work at creation. Everything above describes the mission for later. In this turn, do not call any tool, read files, plan, delegate, schedule a wakeup or message another workspace: reply with one short message confirming that you have read the mission, then end your turn. Begin only when a later message from the user, or from the parent workspace if there is one, tells you to start.\n`

/** Validate the tickets of a creation request; throws a user-facing message. */
export function parseGroupTickets(value: unknown): GroupTicketInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('groupTickets must be a non-empty array')
  if (value.length > MAX_GROUP_TICKETS)
    throw new Error(`A ticket group can launch at most ${MAX_GROUP_TICKETS} tickets`)
  const parseRef = (entry: unknown): TicketRef => {
    const { url, title } = (entry ?? {}) as Record<string, unknown>
    if (typeof url !== 'string' || typeof title !== 'string' || !title.trim())
      throw new Error('Each group ticket needs a url and a title')
    parseNotionUrl(url)
    return { url, title: title.trim() }
  }
  const seen = new Set<string>()
  const tickets = value.map((entry): GroupTicketInput => {
    const ticket = parseRef(entry)
    const id = parseNotionUrl(ticket.url)
    if (seen.has(id)) throw new Error(`Duplicate group ticket: ${ticket.title}`)
    seen.add(id)
    const { blockedBy } = entry as { blockedBy?: unknown }
    if (blockedBy === undefined) return ticket
    if (!Array.isArray(blockedBy) || blockedBy.length > MAX_GROUP_TICKETS)
      throw new Error('blockedBy must be a list of tickets')
    return blockedBy.length ? { ...ticket, blockedBy: blockedBy.map(parseRef) } : ticket
  })
  const loop = findTicketLoop(tickets)
  if (loop) throw new Error(`These tickets block each other: ${loop.map((ticket) => ticket.title).join(' → ')}`)
  return tickets
}

/** Which tickets wait, for the agents: Kōbō starts them, nobody has to poll or relay. */
function groupOrder(tickets: GroupTicketInput[]): string {
  const waits = tickets.flatMap((ticket) =>
    ticket.blockedBy?.length
      ? [`- ${ticket.title} waits for ${ticket.blockedBy.map((blocker) => blocker.title).join(', ')}`]
      : [],
  )
  return waits.length
    ? `\n\n### Order\n\nKōbō starts these sub-workspaces by itself, once the pull requests of the tickets they wait for are merged into their source branch. Until then they refuse messages.\n\n${waits.join('\n')}`
    : ''
}

function groupHeader(
  group: NotionPageContent,
  groupUrl: string,
  tickets: GroupTicketInput[],
  currentUrl?: string,
): string {
  const content = (group.content ?? '').trim()
  const list = tickets.map(
    (ticket) => `- ${ticket.title} - ${ticket.url}${ticket.url === currentUrl ? ' (this one)' : ''}`,
  )
  return [
    content &&
      `### Group content (imported from Notion)\n\nTop-level text only, possibly incomplete. Full page: ${groupUrl}\n\n${content.slice(0, MAX_GROUP_CONTENT_CHARS)}${
        content.length > MAX_GROUP_CONTENT_CHARS ? '\n\n[Truncated]' : ''
      }`,
    `### Tickets of the group\n\n${list.join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function buildGroupMasterContext(
  group: NotionPageContent,
  groupUrl: string,
  tickets: GroupTicketInput[],
  /** Set when the sub-workspaces start from the master's own branch. */
  base?: { branch: string; target: string },
): string {
  return `## Ticket group: you are the master workspace

This workspace manages the ticket group "${group.title}" (${groupUrl}), for example an epic or a project. Every ticket below gets its own sub-workspace, with its own worktree, branch and agent. The sub-workspaces implement the tickets; you manage them.

${groupHeader(group, groupUrl, tickets)}${groupOrder(tickets)}

### Your role

- Kōbō creates the sub-workspaces in the background, one after another. Find them with \`list_workspaces\`, passing your own workspace ID (from \`get_workspace_info\`) as \`parent_workspace_id\`. Creation can take a while: do not conclude too early that one is missing. Creation errors are shown to the user, not to you: if a ticket still has no sub-workspace once the others are at work, ask the user. Do not create it yourself.
- Work out the order and dependencies between tickets, settle shared decisions, and give each sub-workspace what it needs with \`send_workspace_message\` when the session permits it.
- Follow their progress with \`read_workspace_messages\`, check that their results fit together, and report progress, blockers and conflicts to the user. Do not poll repeatedly: only a limited number of agents run at once and yours takes one of the places, so end your turn instead of waiting for them. A sub-workspace whose agent has not started yet refuses messages; send them later.
- Do not implement the tickets in this worktree. Where a later section asks for a plan or an implementation, it means planning and carrying out this coordination.${
    base
      ? `
- The sub-workspaces start from your branch \`${base.branch}\`, and their pull requests target it. Origin does not have it until someone pushes it: push it before they open their pull requests if your permissions and Git instructions allow it, otherwise ask the user to. Pull it after each merge. The work of the group then reaches \`${base.target}\` through the pull request of your branch.`
      : ''
  }`
}

export function buildGroupTicketContext(
  group: NotionPageContent,
  groupUrl: string,
  tickets: GroupTicketInput[],
  ticket: GroupTicketInput,
  master: Pick<Workspace, 'id' | 'name'>,
  fromMasterBranch = false,
): string {
  return `## Ticket group: you are a sub-workspace

This workspace handles one ticket of the ticket group "${group.title}" (${groupUrl}). Its parent, "${master.name}" (workspace ID ${master.id}), is the master workspace that manages every sub-workspace of the group.

${groupHeader(group, groupUrl, tickets, ticket.url)}${
  ticket.blockedBy?.length
    ? `\n\nThis ticket waited for: ${ticket.blockedBy.map((blocker) => blocker.title).join(', ')}. Kōbō starts you once their pull requests are merged into your source branch, unless the user chose to start you earlier: check that their work is in your branch before relying on it.`
    : ''
}

### Your role

- Handle only your own ticket. The other tickets have their own sub-workspace.
- Follow the coordination instructions of the master workspace, within your current permissions and the user's instructions.
- When the session permits it, tell the master with \`send_workspace_message\` when you are blocked, when you depend on another ticket, when a decision affects the group, and when your ticket is finished.${
    fromMasterBranch
      ? `
- Your source branch is the branch of the master workspace. Your pull request targets it. While origin does not have it, compare your work with the local branch, and ask the master to push it before you open the pull request: do not push it yourself or target another branch.`
      : ''
  }`
}

/** Ends the group context of the sub-workspaces, and of the master so it coordinates with them in mind. */
export function groupInstructionsSection(instructions?: string): string {
  const text = instructions?.trim()
  return text ? `\n\n### Instructions for every sub-workspace, from the user\n\n${text}` : ''
}

/** `feature/TK-12--title`, the format the create page uses for a single Notion ticket. */
export function groupTicketBranch(title: string, groupBranch: string): string {
  const slash = groupBranch.indexOf('/')
  const prefix = slash >= 0 ? groupBranch.slice(0, slash + 1) : 'feature/'
  const ticketId = title.match(/[A-Z]+-\d+/i)?.[0]
  const slug = slugifyBranchSegment(ticketId ? title.replace(ticketId, '') : title).toLowerCase()
  return prefix + ([ticketId?.toUpperCase(), slug].filter(Boolean).join('--') || 'task')
}

/**
 * Create one sub-workspace per ticket through the regular creation route, one at a time:
 * each may run a setup script. Outcomes are stored in the master's conversation.
 *
 * shortcut: the queue lives in memory, so a restart drops the tickets not created yet;
 * persist it if groups regularly outlive a restart.
 */
export async function launchGroupTickets(input: {
  master: Pick<Workspace, 'id' | 'name'>
  tickets: GroupTicketInput[]
  create: (ticket: GroupTicketInput) => Promise<Response>
}): Promise<void> {
  const { master, tickets, create } = input
  const report = (text: string): void => {
    emit(master.id, 'setup:output', { text: `[kobo] ${text}` })
  }
  // Held for the whole batch so an update cannot slip in between two tickets.
  const release = beginWorkspaceCreation()
  let created = 0
  let index = 0
  const stop = (reason: string) =>
    report(
      `Ticket group: stopped, ${reason}. Not created: ${tickets
        .slice(index)
        .map((ticket) => ticket.title)
        .join('; ')}`,
    )
  // Another operation on the master (handoff, switch) makes the route refuse children for a while.
  const masterAvailable = () =>
    new Promise<void>((resolve) => {
      if (!deferUntilWorkspaceAvailable(master.id, resolve)) resolve()
    })
  try {
    report(`Ticket group: creating ${tickets.length} sub-workspace(s)...`)
    for (; index < tickets.length; index++) {
      const ticket = tickets[index]
      const position = `${index + 1}/${tickets.length}`
      try {
        let response: Response
        do {
          await masterAvailable()
          if (isShuttingDown()) return stop('Kōbō is shutting down')
          const current = getWorkspace(master.id)
          if (!current) return
          if (current.archivedAt) return stop('the master workspace is archived')
          response = await create(ticket)
        } while (response.status === 409 && isWorkspaceLifecycleBusy(master.id))
        const payload = (await response.json().catch(() => null)) as { error?: string; status?: string } | null
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        created++
        report(
          payload?.status === 'error'
            ? `Ticket group ${position}: "${ticket.title}" created, but its setup script failed; its agent was not started.`
            : `Ticket group ${position}: "${ticket.title}" created${payload?.status === 'idle' ? ', waiting for a free agent slot' : ''}.`,
        )
      } catch (err) {
        report(
          `Ticket group ${position}: "${ticket.title}" FAILED: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    report(`Ticket group: done, ${created}/${tickets.length} sub-workspace(s) created.`)
  } catch (err) {
    console.error(`[ticket-group] launch for master '${master.id}' stopped:`, err)
  } finally {
    release?.()
  }
}
