import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { nanoid } from 'nanoid'
import type { McpAttachment } from '../../shared/mcp-attachments.js'

export type MessageRequestResult =
  | { accepted: true; requestId: string; sessionId?: string; eventId: string; queued?: undefined; replayed?: boolean }
  | { accepted: true; requestId: string; queued: true; message: string; replayed?: boolean }
  | {
      accepted: false
      requestId: string
      code: 'in_progress' | 'delivery_unknown' | 'idempotency_conflict' | 'delivery_rejected'
      message: string
    }
type State = 'reserved' | 'dispatching' | 'accepted' | 'rejected' | 'unknown'
interface Row {
  request_id: string
  fingerprint: string
  state: State
  result_json: string | null
}

export function reserveMessageRequest(
  db: Database.Database,
  workspaceId: string,
  key: string,
  content: string,
  sessionId?: string,
  attachments?: readonly McpAttachment[],
  senderWorkspaceId?: string,
): { fresh: true; requestId: string } | { fresh: false; requestId: string; result: MessageRequestResult } {
  // Keep text-only fingerprints compatible with receipts issued before attachment support.
  const identity: unknown[] = [content, sessionId ?? null]
  if (attachments?.length)
    identity.push(
      attachments.map((file) => [
        file.name,
        file.mime_type,
        createHash('sha256').update(file.data_base64).digest('hex'),
      ]),
    )
  // Old rows cannot distinguish managed senders. Preserve their original replay semantics.
  const legacyFingerprint = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([senderWorkspaceId ?? null, legacyFingerprint]))
    .digest('hex')
  return db
    .transaction(() => {
      const requestId = `mcp-${nanoid()}`
      const now = new Date().toISOString()
      const inserted = db
        .prepare(`INSERT INTO mcp_message_requests(workspace_id,idempotency_key,request_id,fingerprint,state,created_at,updated_at)
      VALUES (?,?,?,?,'reserved',?,?) ON CONFLICT(workspace_id,idempotency_key) DO NOTHING`)
        .run(workspaceId, key, requestId, fingerprint, now, now)
      if (inserted.changes) return { fresh: true as const, requestId }
      const row = db
        .prepare(
          'SELECT request_id,fingerprint,state,result_json FROM mcp_message_requests WHERE workspace_id=? AND idempotency_key=?',
        )
        .get(workspaceId, key) as Row
      let result: MessageRequestResult
      if (row.fingerprint !== fingerprint && row.fingerprint !== legacyFingerprint)
        result = {
          accepted: false,
          requestId: row.request_id,
          code: 'idempotency_conflict',
          message: 'This key was already used by another sender or for different content, session or attachments',
        }
      else if (row.result_json) {
        result = JSON.parse(row.result_json) as MessageRequestResult
        if (result.accepted) result = { ...result, replayed: true }
      } else
        result = {
          accepted: false,
          requestId: row.request_id,
          code: row.state === 'unknown' ? 'delivery_unknown' : 'in_progress',
          message:
            row.state === 'unknown'
              ? 'Delivery may have occurred; inspect history before sending a new request'
              : 'This request is still in progress; retry the same key to check its outcome',
        }
      return { fresh: false as const, requestId: row.request_id, result }
    })
    .immediate()
}

/** Queued messages without a key have no row here. */
export function isMessageRequestPending(db: Database.Database, requestId: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM mcp_message_requests WHERE request_id=? AND state IN ('reserved','dispatching')")
    .get(requestId)
}

/** The request stays reserved: its outcome replaces this answer once the message leaves the queue. */
export function markMessageQueued(db: Database.Database, result: MessageRequestResult): void {
  db.prepare("UPDATE mcp_message_requests SET result_json=?,updated_at=? WHERE request_id=? AND state='reserved'").run(
    JSON.stringify(result),
    new Date().toISOString(),
    result.requestId,
  )
}

export function markMessageDispatching(db: Database.Database, requestId: string): void {
  const result = db
    .prepare(
      "UPDATE mcp_message_requests SET state='dispatching',result_json=NULL,updated_at=? WHERE request_id=? AND state='reserved'",
    )
    .run(new Date().toISOString(), requestId)
  if (result.changes !== 1) throw new Error('MCP request is no longer reserved')
}

export function finishMessageRequest(
  db: Database.Database,
  requestId: string,
  state: 'accepted' | 'rejected' | 'unknown',
  result: MessageRequestResult,
): void {
  const changed = db
    .prepare(`UPDATE mcp_message_requests SET state=?,result_json=?,event_id=?,session_id=?,updated_at=?
    WHERE request_id=? AND state IN ('reserved','dispatching')`)
    .run(
      state,
      JSON.stringify(result),
      result.accepted && !result.queued ? result.eventId : null,
      result.accepted && !result.queued ? (result.sessionId ?? null) : null,
      new Date().toISOString(),
      requestId,
    )
  if (changed.changes !== 1) throw new Error('MCP request is no longer pending')
}

/** Backend startup only: never assume an interrupted engine delivery did not happen. Messages still in the queue are safe. */
export function reconcileMessageRequests(db: Database.Database): void {
  db.prepare(
    `UPDATE mcp_message_requests SET state='unknown',updated_at=? WHERE state IN ('reserved','dispatching')
      AND request_id NOT IN (SELECT id FROM workspace_message_queue WHERE state<>'dispatching')`,
  ).run(new Date().toISOString())
}
