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
}

export interface NotionTicketGroup {
  title: string
  relations: NotionGroupRelation[]
  /** Relations whose tickets are listed. */
  selected: string[]
  tickets: NotionGroupTicket[]
  /** Linked pages the integration could not read. */
  unreadable: number
}

export interface GroupTicketInput {
  url: string
  title: string
}
