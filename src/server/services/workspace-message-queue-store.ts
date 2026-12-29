import type Database from 'better-sqlite3'
import type { MessageSource, WaitingMessage, WaitingSummary } from '../../shared/workspace-message-types.js'
import { getDb } from '../db/index.js'
import { finishMessageRequest, isMessageRequestPending } from './mcp-message-request-service.js'
import { emit } from './websocket-service.js'
import { updateRecipient } from './workspace-group-message-receipts.js'

/** Rows exist only while their message waits: delivered, refused and uncertain ones are deleted. */
export interface QueuedMessage {
  id: string
  workspaceId: string
  createdAt: string
  content: string
  sessionId?: string
  source?: MessageSource
  /** Its receipt, and the delivery mode fixed when it was submitted. */
  group?: { id: string; delivery: 'immediate' | 'next_iteration' }
}
export const UNCERTAIN_DELIVERY = 'Delivery may have occurred; inspect history before sending a new request'

interface Row {
  id: string
  workspace_id: string
  message_json: string
  created_at: string
}

let listener: ((workspaceId: string, summary: WaitingSummary) => void) | undefined
const changed = new Set<string>()

export function setWaitingMessagesListener(value: typeof listener): void {
  listener = value
}

/** Reported once the current transaction is over: transactions are synchronous. */
function reportChange(workspaceId: string): void {
  if (!changed.size)
    queueMicrotask(() => {
      const ids = [...changed]
      changed.clear()
      if (!listener) return
      try {
        const waiting = summarizeWaitingMessages()
        for (const id of ids) listener(id, waiting[id] ?? { count: 0, held: false })
      } catch (error) {
        console.error('[message-queue] Failed to report a change:', error)
      }
    })
  changed.add(workspaceId)
}

export function summarizeWaitingMessages(): Record<string, WaitingSummary> {
  const rows = getDb()
    .prepare("SELECT workspace_id id, COUNT(*) n, MAX(state='held') held FROM workspace_message_queue GROUP BY 1")
    .all() as { id: string; n: number; held: number }[]
  return Object.fromEntries(rows.map((row) => [row.id, { count: row.n, held: !!row.held }]))
}

export function listWaitingMessages(workspaceId: string): WaitingMessage[] {
  const rows = getDb()
    .prepare('SELECT * FROM workspace_message_queue WHERE workspace_id=? ORDER BY rowid')
    .all(workspaceId) as (Row & { state: string })[]
  return rows.map((row) => {
    const { content, source } = JSON.parse(row.message_json) as QueuedMessage
    return { id: row.id, createdAt: row.created_at, content, held: row.state === 'held', ...(source ? { source } : {}) }
  })
}

export function insertQueuedMessage(message: Omit<QueuedMessage, 'createdAt'>): void {
  const { id, workspaceId, ...content } = message
  getDb()
    .prepare('INSERT INTO workspace_message_queue(id, workspace_id, message_json, created_at) VALUES (?,?,?,?)')
    .run(id, workspaceId, JSON.stringify(content), new Date().toISOString())
  reportChange(workspaceId)
}

export function countQueuedMessages(workspaceId: string, onlyDeliverable = false): number {
  return getDb()
    .prepare(
      `SELECT COUNT(*) FROM workspace_message_queue WHERE workspace_id=? ${onlyDeliverable ? "AND state<>'held'" : ''}`,
    )
    .pluck()
    .get(workspaceId) as number
}

const readRow = (row: Row | undefined): QueuedMessage | undefined =>
  row && { ...JSON.parse(row.message_json), id: row.id, workspaceId: row.workspace_id, createdAt: row.created_at }

export function nextQueuedMessage(workspaceId: string): QueuedMessage | undefined {
  const row = getDb()
    .prepare("SELECT * FROM workspace_message_queue WHERE workspace_id=? AND state='queued' ORDER BY rowid LIMIT 1")
    .get(workspaceId) as Row | undefined
  return readRow(row)
}

export function workspacesWithQueuedMessages(): string[] {
  return getDb()
    .prepare("SELECT DISTINCT workspace_id FROM workspace_message_queue WHERE state='queued'")
    .pluck()
    .all() as string[]
}

/** False when the message was held or removed since it was read. */
export function claimQueuedMessage(id: string): boolean {
  return (
    getDb().prepare("UPDATE workspace_message_queue SET state='dispatching' WHERE id=? AND state='queued'").run(id)
      .changes === 1
  )
}

export function deleteQueuedMessage(id: string): void {
  const workspaceId = getDb()
    .prepare('DELETE FROM workspace_message_queue WHERE id=? RETURNING workspace_id')
    .pluck()
    .get(id) as string | undefined
  if (workspaceId) reportChange(workspaceId)
}

/** Counts a refusal before dispatch, across restarts. Nothing is counted once the message is held or removed. */
export function countQueuedAttempt(id: string): number {
  return (
    (getDb()
      .prepare(
        "UPDATE workspace_message_queue SET attempts=attempts+1 WHERE id=? AND state='queued' RETURNING attempts",
      )
      .pluck()
      .get(id) as number | undefined) ?? 0
  )
}

/** A sender without a key or a receipt cannot learn the outcome: the conversation keeps the message. */
function reportLostMessage(message: QueuedMessage, state: 'rejected' | 'unknown', reason: string): void {
  const { workspaceId } = message
  const source = message.source?.kind === 'mcp' ? message.source : undefined
  const name =
    source?.workspaceId && getDb().prepare('SELECT name FROM workspaces WHERE id=?').pluck().get(source.workspaceId)
  const sender = name || source?.clientName || 'a group message'
  const outcome = state === 'rejected' ? 'was not delivered' : 'may not have reached the agent'
  queueMicrotask(() => {
    try {
      emit(workspaceId, 'setup:output', {
        text: `[kobo] A waiting message from ${sender} ${outcome}: ${reason}\n\n${message.content}`,
      })
    } catch (error) {
      console.error('[message-queue] Failed to report a lost message:', error)
    }
  })
}

/** Removes the message and records its outcome, for its sender and in the conversation. */
export function settleQueuedMessage(id: string, state: 'rejected' | 'unknown', message: string): void {
  const db = getDb()
  const queued = readRow(db.prepare('SELECT * FROM workspace_message_queue WHERE id=?').get(id) as Row | undefined)
  if (!queued) return
  db.transaction(() => {
    deleteQueuedMessage(id)
    if (queued.group) updateRecipient(queued.group.id, queued.workspaceId, state, message)
    if (isMessageRequestPending(db, id))
      finishMessageRequest(db, id, state, { accepted: false, requestId: id, code: `delivery_${state}`, message })
  })()
  reportLostMessage(queued, state, message)
  console.warn(`[message-queue] Message '${id}': delivery ${state}`)
}

/** Archiving a workspace gives up what waits for it. */
export function rejectQueuedMessages(workspaceId: string, reason: string): void {
  const ids = getDb()
    .prepare("SELECT id FROM workspace_message_queue WHERE workspace_id=? AND state<>'dispatching'")
    .pluck()
    .all(workspaceId) as string[]
  for (const id of ids) settleQueuedMessage(id, 'rejected', reason)
}

/** The agent stopped without an answer from the user: a message must not start it again. */
export function holdQueuedMessages(workspaceId: string): void {
  const { changes } = getDb()
    .prepare("UPDATE workspace_message_queue SET state='held' WHERE workspace_id=? AND state='queued'")
    .run(workspaceId)
  if (changes) reportChange(workspaceId)
}

export function releaseHeldMessages(workspaceId: string): void {
  const { changes } = getDb()
    .prepare("UPDATE workspace_message_queue SET state='queued' WHERE workspace_id=? AND state='held'")
    .run(workspaceId)
  if (changes) reportChange(workspaceId)
}

/** Startup only, after `reconcileMessageRequests`. */
export function reconcileQueuedMessages(db: Database.Database): void {
  db.transaction(() => {
    // An interrupted delivery may have reached the agent. An older version of Kōbō may have settled a request.
    const interrupted = db
      .prepare("SELECT id FROM workspace_message_queue WHERE state='dispatching'")
      .pluck()
      .all() as string[]
    for (const id of interrupted) settleQueuedMessage(id, 'unknown', UNCERTAIN_DELIVERY)
    db.prepare(
      "DELETE FROM workspace_message_queue WHERE id IN (SELECT request_id FROM mcp_message_requests WHERE state<>'reserved')",
    ).run()
    db.prepare(
      "UPDATE mcp_message_requests SET result_json=NULL WHERE state='unknown' AND json_extract(result_json,'$.queued')",
    ).run()
    // Pending questions are lost with the process, not answered: wait until the agent runs again.
    db.prepare("UPDATE workspace_message_queue SET state='held' WHERE state='queued'").run()
  })()
}
