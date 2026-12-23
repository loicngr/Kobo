/** Upper bound for one group: each ticket gets its own worktree and agent. */
export const MAX_GROUP_TICKETS = 100

/** Linked tickets read for one page, finished ones included: about 100 seconds at Notion's request rate. */
export const MAX_LINKED_TICKETS = 300

/** A relation property of the group page. Notion shows these as tabs, possibly under another label. */
export interface NotionGroupRelation {
  name: string
  count: number
  /** Notion returned only the first entries; `count` is a minimum. */
  more: boolean
}

export interface NotionGroupTicket {
  url: string
  title: string
  status: string
  /** The status belongs to Notion's "Complete" group. */
  done: boolean
  /** Unfinished tickets to wait for, read through `blockedBySelected`. Some may be outside the group. */
  blockedBy: TicketRef[]
}

export interface NotionTicketGroup {
  title: string
  relations: NotionGroupRelation[]
  /** Relations whose tickets are listed. */
  selected: string[]
  tickets: NotionGroupTicket[]
  /** Relations linking a ticket to other tickets of its database: the candidates for "blocked by". */
  ticketRelations: string[]
  blockedBySelected: string[]
  /** Linked pages the integration could not read. */
  unreadable: number
}

export interface TicketRef {
  url: string
  title: string
}

export interface GroupTicketInput extends TicketRef {
  /** The agent starts once the pull requests of these tickets are merged. */
  blockedBy?: TicketRef[]
}

/** Why a workspace has not started yet, and what its first launch needs. Null once it may start. */
export interface TicketBlock {
  tickets: Array<TicketRef & { merged: boolean }>
  /** Reasoning effort of the first session, when it differs from the workspace's. */
  effort: string | null
  runSetup: boolean
}

/** `TK-12` when the title has such an id, else the whole title. */
export function ticketLabel(title: string): string {
  return title.match(/[A-Z]+-\d+/i)?.[0].toUpperCase() ?? title
}

/** Short names of the tickets a workspace still waits for; empty once they are all merged. */
export function pendingTickets(block: TicketBlock | null | undefined): string {
  return (block?.tickets ?? [])
    .filter((ticket) => !ticket.merged)
    .map((ticket) => ticketLabel(ticket.title))
    .join(', ')
}

/** Tickets that wait for each other, first one repeated at the end; null when they can all start one day. */
export function findTicketLoop(tickets: GroupTicketInput[]): TicketRef[] | null {
  const byUrl = new Map(tickets.map((ticket) => [ticket.url, ticket]))
  const cleared = new Set<string>()
  const visit = (ticket: GroupTicketInput, path: GroupTicketInput[]): TicketRef[] | null => {
    const start = path.findIndex((entry) => entry.url === ticket.url)
    if (start >= 0) return [...path.slice(start), ticket]
    if (cleared.has(ticket.url)) return null
    for (const { url } of ticket.blockedBy ?? []) {
      const next = byUrl.get(url)
      const loop = next && visit(next, [...path, ticket])
      if (loop) return loop
    }
    cleared.add(ticket.url)
    return null
  }
  for (const ticket of tickets) {
    const loop = visit(ticket, [])
    if (loop) return loop
  }
  return null
}
