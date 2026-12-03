import type { SlackIgnoreReason, SlackReceipt } from '../../../shared/slack-inbound-outcome.js'
import { getDb } from '../../db/index.js'

export type SlackMessageState =
  | 'queued'
  | 'dispatching'
  | 'delivered'
  | 'rejected'
  | 'unknown'
  | 'awaiting-files'
  | 'context'
  | 'sent'

export interface SlackFileRef {
  id: string
  name: string
  mimetype: string
  size: number
  url: string
}

export interface SlackMessageRow {
  channelId: string
  ts: string
  threadTs: string
  workspaceId: string
  userId: string | null
  userName: string | null
  text: string
  direction: 'in' | 'out'
  state: SlackMessageState
  files: SlackFileRef[]
  createdAt: string
  /** Labels of the buttons on a bot message, in posting order. */
  buttons?: string[]
  /** On a bot message with buttons: true once answered or closed. */
  buttonsClosed?: boolean
  /** Set on a bot message with buttons and on its click rows. */
  multiple?: boolean
  /** On a click row: the ts of the clicked bot message. The row ts is not a real Slack ts. */
  clickOf?: string
}

interface DbRow {
  channel_id: string
  ts: string
  thread_ts: string
  workspace_id: string
  user_id: string | null
  user_name: string | null
  text: string
  direction: 'in' | 'out'
  state: SlackMessageState
  files: string
  created_at: string
  buttons: string | null
  answered_at: string | null
  buttons_multiple: number
  click_of: string | null
}

function parseFiles(raw: string): SlackFileRef[] {
  try {
    const files = JSON.parse(raw) as unknown
    return Array.isArray(files) ? (files as SlackFileRef[]) : []
  } catch {
    return [] // a corrupt row must not stall the queue
  }
}

function parseLabels(raw: string): string[] {
  try {
    const labels = JSON.parse(raw) as unknown
    return Array.isArray(labels) ? labels.filter((l): l is string => typeof l === 'string') : []
  } catch {
    return []
  }
}

function toRow(r: DbRow): SlackMessageRow {
  return {
    channelId: r.channel_id,
    ts: r.ts,
    threadTs: r.thread_ts,
    workspaceId: r.workspace_id,
    userId: r.user_id,
    userName: r.user_name,
    text: r.text,
    direction: r.direction,
    state: r.state,
    files: parseFiles(r.files),
    createdAt: r.created_at,
    ...(r.buttons !== null ? { buttons: parseLabels(r.buttons), buttonsClosed: r.answered_at !== null } : {}),
    ...(r.buttons !== null || r.click_of !== null ? { multiple: r.buttons_multiple === 1 } : {}),
    ...(r.click_of !== null ? { clickOf: r.click_of } : {}),
  }
}

/** Returns false when (channel, ts) is already stored. */
export function insertSlackMessage(row: Omit<SlackMessageRow, 'createdAt'>): boolean {
  const now = new Date().toISOString()
  return (
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO slack_messages
         (channel_id, ts, thread_ts, workspace_id, user_id, user_name, text, direction, state, files, created_at, updated_at,
          buttons, buttons_multiple, click_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.channelId,
        row.ts,
        row.threadTs,
        row.workspaceId,
        row.userId,
        row.userName,
        row.text,
        row.direction,
        row.state,
        JSON.stringify(row.files),
        now,
        now,
        row.buttons ? JSON.stringify(row.buttons) : null,
        row.multiple ? 1 : 0,
        row.clickOf ?? null,
      ).changes === 1
  )
}

export function setSlackMessageState(
  channelId: string,
  ts: string,
  workspaceId: string,
  from: SlackMessageState,
  state: SlackMessageState,
): boolean {
  return (
    getDb()
      .prepare(
        'UPDATE slack_messages SET state = ?, updated_at = ? WHERE channel_id = ? AND ts = ? AND workspace_id=? AND state=?',
      )
      .run(state, new Date().toISOString(), channelId, ts, workspaceId, from).changes === 1
  )
}

export function getSlackMessageState(
  channelId: string,
  ts: string,
  workspaceId?: string,
): SlackMessageState | undefined {
  return getDb()
    .prepare('SELECT state FROM slack_messages WHERE channel_id=? AND ts=? AND (? IS NULL OR workspace_id=?)')
    .pluck()
    .get(channelId, ts, workspaceId ?? null, workspaceId ?? null) as SlackMessageState | undefined
}

/** Global deduplication survives a thread's rerouting; recovery only exposes the workspace's own receipt. */
export function hasPriorSlackDelivery(channelId: string, ts: string): boolean {
  return (
    getDb().prepare('SELECT 1 FROM slack_delivery_receipts WHERE channel_id=? AND ts=? LIMIT 1').get(channelId, ts) !==
    undefined
  )
}

export function priorSlackDelivery(workspaceId: string, channelId: string, ts: string) {
  return getDb()
    .prepare('SELECT state FROM slack_delivery_receipts WHERE workspace_id=? AND channel_id=? AND ts=?')
    .pluck()
    .get(workspaceId, channelId, ts) as 'delivered' | 'unknown' | undefined
}

/**
 * queued -> dispatching, only while the row still belongs to the workspace and that workspace still
 * holds the channel. A false result means the message was rejected, expired or unlinked meanwhile.
 */
export function claimSlackMessageForDispatch(channelId: string, ts: string, workspaceId: string): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE slack_messages SET state = 'dispatching', updated_at = ?
         WHERE channel_id = ? AND ts = ? AND workspace_id = ? AND state = 'queued'
         AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND slack_channel_id = ?)`,
      )
      .run(new Date().toISOString(), channelId, ts, workspaceId, workspaceId, channelId).changes === 1
  )
}

/** dispatching -> delivered; never overwrites any other state. */
export function markSlackMessageDelivered(channelId: string, ts: string, workspaceId: string): boolean {
  const db = getDb()
  const changed = db
    .prepare(
      "UPDATE slack_messages SET state = 'delivered', updated_at = ? WHERE channel_id = ? AND ts = ? AND workspace_id=? AND state = 'dispatching'",
    )
    .run(new Date().toISOString(), channelId, ts, workspaceId).changes
  if (changed) {
    if (ts.endsWith(':files'))
      db.prepare(`UPDATE slack_messages SET files=(SELECT files FROM slack_messages
        WHERE channel_id=? AND ts=? AND workspace_id=?) WHERE channel_id=? AND ts=? AND workspace_id=? AND state='delivered'`).run(
        channelId,
        ts,
        workspaceId,
        channelId,
        ts.slice(0, -6),
        workspaceId,
      )
    return true
  }
  return (
    db
      .prepare(
        "UPDATE slack_delivery_receipts SET state='delivered' WHERE channel_id=? AND ts=? AND workspace_id=? AND state='unknown'",
      )
      .run(channelId, ts, workspaceId).changes === 1
  )
}

/**
 * Replaces a `context` row (stored from a thread fetch before its own event arrived) with the real
 * message. Returns false when the existing row is anything but `context`.
 */
export function promoteSlackContextMessage(row: Omit<SlackMessageRow, 'createdAt'>): boolean {
  const now = new Date().toISOString()
  return (
    getDb()
      .prepare(
        `UPDATE slack_messages SET thread_ts = ?, user_id = ?, user_name = ?, text = ?, direction = ?, state = ?,
         files = ?, buttons = ?, created_at = ?, updated_at = ?
         WHERE channel_id = ? AND ts = ? AND workspace_id = ? AND state = 'context'`,
      )
      .run(
        row.threadTs,
        row.userId,
        row.userName,
        row.text,
        row.direction,
        row.state,
        JSON.stringify(row.files),
        row.buttons ? JSON.stringify(row.buttons) : null,
        now,
        now,
        row.channelId,
        row.ts,
        row.workspaceId,
      ).changes === 1
  )
}

export function getSlackThreadWorkspaceId(channelId: string, threadTs: string): string | undefined {
  return getDb()
    .prepare(`SELECT m.workspace_id FROM slack_messages m JOIN workspaces w
    ON w.id=m.workspace_id AND w.slack_channel_id=m.channel_id
    WHERE m.channel_id=@channelId AND m.thread_ts=@threadTs
    UNION ALL SELECT workspace_id FROM slack_unlinked_threads WHERE channel_id=@channelId AND thread_ts=@threadTs
    UNION ALL SELECT workspace_id FROM slack_delivery_receipts WHERE channel_id=@channelId AND ts=@threadTs
    LIMIT 1`)
    .pluck()
    .get({ channelId, threadTs }) as string | undefined
}

export function isTrackedThread(channelId: string, threadTs: string, workspaceId?: string): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 FROM slack_messages WHERE channel_id = ? AND thread_ts = ?
         AND (? IS NULL OR workspace_id=?) AND ((direction = 'in' AND state IN ('queued', 'dispatching', 'delivered')) OR (direction = 'out' AND state = 'sent'))
         LIMIT 1`,
      )
      .get(channelId, threadTs, workspaceId ?? null, workspaceId ?? null) !== undefined
  )
}

export function nextQueuedSlackMessage(workspaceId: string): SlackMessageRow | undefined {
  const r = getDb()
    .prepare("SELECT * FROM slack_messages WHERE workspace_id = ? AND state = 'queued' ORDER BY ts ASC LIMIT 1")
    .get(workspaceId) as DbRow | undefined
  return r && toRow(r)
}

export function countQueuedSlackMessages(workspaceId: string): number {
  const r = getDb()
    .prepare("SELECT COUNT(*) AS n FROM slack_messages WHERE workspace_id = ? AND state = 'queued'")
    .get(workspaceId) as { n: number }
  return r.n
}

export function listWorkspacesWithQueuedSlackMessages(): string[] {
  return (
    getDb().prepare("SELECT DISTINCT workspace_id FROM slack_messages WHERE state = 'queued'").all() as {
      workspace_id: string
    }[]
  ).map((r) => r.workspace_id)
}

/** A bot message of this channel that carries buttons. */
export function getSlackButtonMessage(
  channelId: string,
  ts: string,
): (SlackMessageRow & { buttons: string[]; multiple: boolean; answered: boolean }) | undefined {
  const r = getDb()
    .prepare(
      "SELECT * FROM slack_messages WHERE channel_id = ? AND ts = ? AND direction = 'out' AND buttons IS NOT NULL",
    )
    .get(channelId, ts) as (DbRow & { answered_at: string | null }) | undefined
  if (!r) return undefined
  return {
    ...toRow(r),
    buttons: parseLabels(r.buttons ?? '[]'),
    multiple: r.buttons_multiple === 1,
    answered: r.answered_at !== null,
  }
}

/**
 * Closes the buttons of a message of this workspace and channel, once. Returns the ts of the queued clicks
 * it rejected, or null when the message was already answered or closed.
 */
export function closeSlackButtonMessage(
  channelId: string,
  ts: string,
  workspaceId: string,
  at = new Date().toISOString(),
): string[] | null {
  const db = getDb()
  // One transaction: the queued clicks of this message are rejected with the close, so no drain can deliver them.
  return db.transaction(() => {
    const won =
      db
        .prepare(
          `UPDATE slack_messages SET answered_at = ?, updated_at = ? WHERE channel_id = ? AND ts = ? AND workspace_id = ?
           AND direction = 'out' AND buttons IS NOT NULL AND answered_at IS NULL
           AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND slack_channel_id = ?)`,
        )
        .run(at, at, channelId, ts, workspaceId, workspaceId, channelId).changes === 1
    if (!won) return null
    return (
      db
        .prepare(
          "UPDATE slack_messages SET state = 'rejected', updated_at = ? WHERE channel_id = ? AND workspace_id = ? AND click_of = ? AND state = 'queued' RETURNING ts",
        )
        .all(at, channelId, workspaceId, ts) as { ts: string }[]
    )
      .map((r) => r.ts)
      .sort()
  })()
}

/**
 * Undoes a close made with exactly this `at`; a close or answer by anyone else is left alone. In the same
 * transaction, the clicks that close rejected go back to queued, each only while it is still rejected.
 */
export function reopenSlackButtonMessage(
  channelId: string,
  ts: string,
  workspaceId: string,
  at: string,
  rejectedClicks: string[],
): void {
  const db = getDb()
  db.transaction(() => {
    const reopened = db
      .prepare(
        'UPDATE slack_messages SET answered_at = NULL WHERE channel_id = ? AND ts = ? AND workspace_id = ? AND answered_at = ?',
      )
      .run(channelId, ts, workspaceId, at).changes
    if (!reopened) return
    const requeue = db.prepare(
      "UPDATE slack_messages SET state = 'queued', updated_at = ? WHERE channel_id = ? AND ts = ? AND workspace_id = ? AND click_of = ? AND state = 'rejected'",
    )
    const now = new Date().toISOString()
    for (const click of rejectedClicks) requeue.run(now, channelId, click, workspaceId, ts)
  })()
}

const LOST_CLICK = Symbol('lost click')

/**
 * Stores a click row for the bot message `messageTs`, only while that message still belongs to the
 * row workspace, the workspace still holds the channel and it is not answered or closed yet. With `claimAnswer`, a single-answer message is answered by compare-and-set in the
 * same transaction: of two racing clicks only one can win. Returns false for a losing, repeated or
 * stale click; nothing is stored then.
 */
export function recordSlackClick(
  row: Omit<SlackMessageRow, 'createdAt'>,
  messageTs: string,
  claimAnswer: boolean,
): boolean {
  const db = getDb()
  const owned = `channel_id = ? AND ts = ? AND workspace_id = ? AND direction = 'out' AND buttons IS NOT NULL
    AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND slack_channel_id = ?)`
  const params = [row.channelId, messageTs, row.workspaceId, row.workspaceId, row.channelId]
  try {
    return db.transaction(() => {
      const message = db
        .prepare(`SELECT buttons_multiple FROM slack_messages WHERE ${owned} AND answered_at IS NULL`)
        .get(...params) as { buttons_multiple: number } | undefined
      if (!message) return false
      if (!insertSlackMessage(row)) return false
      const claimed =
        message.buttons_multiple === 1 ||
        !claimAnswer ||
        db
          .prepare(`UPDATE slack_messages SET answered_at = ?, updated_at = ? WHERE ${owned} AND answered_at IS NULL`)
          .run(new Date().toISOString(), new Date().toISOString(), ...params).changes === 1
      if (!claimed) throw LOST_CLICK // rolls the click row back with the transaction
      return true
    })()
  } catch (err) {
    if (err === LOST_CLICK) return false
    throw err
  }
}

export function countThreadMessagesBefore(
  channelId: string,
  threadTs: string,
  ts: string,
  workspaceId: string,
): number {
  const r = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM slack_messages WHERE channel_id = ? AND thread_ts = ? AND ts < ? AND workspace_id=?
       AND ts NOT LIKE '%:files' AND state IN ('delivered', 'sent', 'context')`,
    )
    .get(channelId, threadTs, ts, workspaceId) as { n: number }
  return r.n
}

/**
 * Newest page of the rows an agent may read, returned oldest first. Inbound rows that were not
 * delivered (queued, dispatching, rejected, unknown) are excluded: the agent must not act on them.
 */
export function listSlackThread(
  channelId: string,
  threadTs: string,
  opts: { limit: number; before?: string },
  workspaceId: string,
): SlackMessageRow[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM slack_messages WHERE channel_id = ? AND thread_ts = ? AND workspace_id=? AND (? IS NULL OR ts < ?)
       AND ts NOT LIKE '%:files' AND state IN ('delivered', 'sent', 'context')
       ORDER BY ts DESC LIMIT ?`,
    )
    .all(channelId, threadTs, workspaceId, opts.before ?? null, opts.before ?? null, opts.limit) as DbRow[]
  return rows.reverse().map(toRow)
}

function transition(from: SlackMessageState, to: SlackMessageState, extraWhere = '', params: unknown[] = []) {
  const db = getDb()
  return db.transaction(() => {
    const rows = db
      .prepare(`SELECT * FROM slack_messages WHERE state = ? ${extraWhere} ORDER BY ts ASC`)
      .all(from, ...params) as DbRow[]
    db.prepare(`UPDATE slack_messages SET state = ?, updated_at = ? WHERE state = ? ${extraWhere}`).run(
      to,
      new Date().toISOString(),
      from,
      ...params,
    )
    return rows.map((r) => toRow({ ...r, state: to }))
  })()
}

/** dispatching -> unknown (interrupted delivery is never replayed). */
export function reconcileSlackMessages(): SlackMessageRow[] {
  return transition('dispatching', 'unknown')
}

/** queued -> rejected for rows created before the cutoff. */
export function expireQueuedSlackMessages(olderThanIso: string): SlackMessageRow[] {
  return transition('queued', 'rejected', 'AND created_at < ?', [olderThanIso])
}

export function listSlackChannelWorkspaces(channelId: string): Array<{ id: string; slackTriggerText: string | null }> {
  return getDb()
    .prepare('SELECT id,slack_trigger_text AS slackTriggerText FROM workspaces WHERE slack_channel_id=? ORDER BY id')
    .all(channelId) as Array<{ id: string; slackTriggerText: string | null }>
}

export function setSlackTriggerText(workspaceId: string, text: string | null): void {
  const value = text?.trim() || null
  if (value && value.length > 250) throw new Error('Slack trigger text must be at most 250 characters')
  const changed = getDb()
    .prepare('UPDATE workspaces SET slack_trigger_text=? WHERE id=? AND slack_channel_id IS NOT NULL')
    .run(value, workspaceId).changes
  if (!changed) throw new Error('Workspace has no linked Slack channel')
}

/**
 * Links (or unlinks with null) the workspace's Slack channel. Changing the channel returns the
 * rows that were queued for the previous one and drops all stored messages of the workspace.
 */
export function setWorkspaceSlackChannel(workspaceId: string, channelId: string | null): SlackMessageRow[] {
  const db = getDb()
  return db.transaction(() => {
    const current = db.prepare('SELECT slack_channel_id FROM workspaces WHERE id = ?').get(workspaceId) as
      | { slack_channel_id: string | null }
      | undefined
    if (!current) throw new Error(`Workspace '${workspaceId}' not found`)
    if (current.slack_channel_id === channelId) return []
    const queued = (
      db
        .prepare("SELECT * FROM slack_messages WHERE workspace_id = ? AND state = 'queued' ORDER BY ts ASC")
        .all(workspaceId) as DbRow[]
    ).map(toRow)
    // Keep only the deduplication key when removing channel traffic. An in-flight send may already have reached the engine.
    db.prepare(`INSERT OR IGNORE INTO slack_delivery_receipts(workspace_id,channel_id,ts,state)
      SELECT workspace_id,channel_id,ts,CASE WHEN state='delivered' THEN 'delivered' ELSE 'unknown' END
      FROM slack_messages WHERE workspace_id=? AND direction='in' AND click_of IS NULL AND state IN ('delivered','dispatching','unknown')`).run(
      workspaceId,
    )
    // Retain only thread ownership, including outbound threads without an inbound delivery receipt.
    db.prepare(`INSERT OR IGNORE INTO slack_unlinked_threads(channel_id,thread_ts,workspace_id)
      SELECT DISTINCT channel_id,thread_ts,workspace_id FROM slack_messages WHERE workspace_id=?`).run(workspaceId)
    db.prepare('DELETE FROM slack_ignored_receipts WHERE workspace_id = ?').run(workspaceId)
    db.prepare('DELETE FROM slack_messages WHERE workspace_id = ?').run(workspaceId)
    db.prepare('UPDATE workspaces SET slack_channel_id = ?, slack_trigger_text=NULL WHERE id = ?').run(
      channelId,
      workspaceId,
    )
    return queued
  })()
}

const RECEIPT_LIMIT = 30

export function recordIgnoredReceipt(
  workspaceId: string,
  channel: string,
  ts: string,
  threadTs: string,
  reason: SlackIgnoreReason,
) {
  const db = getDb()
  db.transaction(() => {
    db.prepare(`INSERT INTO slack_ignored_receipts(workspace_id,channel_id,ts,thread_ts,reason,received_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,channel_id,ts) DO UPDATE SET reason=excluded.reason`).run(
      workspaceId,
      channel,
      ts,
      threadTs,
      reason,
      new Date().toISOString(),
    )
    db.prepare(`DELETE FROM slack_ignored_receipts WHERE rowid IN (SELECT rowid FROM slack_ignored_receipts
      WHERE workspace_id=? ORDER BY received_at DESC, ts DESC LIMIT -1 OFFSET ?)`).run(workspaceId, RECEIPT_LIMIT)
  })()
}

export function listSlackReceipts(workspaceId: string): SlackReceipt[] {
  return getDb()
    .prepare(`SELECT channel_id AS channelId, ts, thread_ts AS threadTs, created_at AS at,
    CASE state WHEN 'dispatching' THEN 'queued' WHEN 'unknown' THEN 'uncertain' ELSE state END AS outcome, NULL AS reason
    FROM slack_messages WHERE workspace_id=? AND direction='in' AND state!='context' AND ts NOT LIKE '%:files' AND click_of IS NULL
    UNION ALL SELECT channel_id, ts, thread_ts, received_at, 'ignored', reason FROM slack_ignored_receipts i
    WHERE workspace_id=? AND NOT EXISTS (SELECT 1 FROM slack_messages m WHERE m.channel_id=i.channel_id
      AND m.ts=i.ts AND m.workspace_id=i.workspace_id AND m.state!='context')
    ORDER BY at DESC, ts DESC LIMIT ?`)
    .all(workspaceId, workspaceId, RECEIPT_LIMIT) as SlackReceipt[]
}

export function queueLateFiles(row: {
  workspaceId: string
  channelId: string
  ts: string
  userId: string
  files: SlackFileRef[]
}): boolean {
  const now = new Date().toISOString()
  return (
    getDb()
      .prepare(`UPDATE slack_messages SET files=?,state='queued',created_at=?,updated_at=? WHERE workspace_id=?
    AND channel_id=? AND ts=? AND state='awaiting-files' AND user_id=?`)
      .run(JSON.stringify(row.files), now, now, row.workspaceId, row.channelId, `${row.ts}:files`, row.userId)
      .changes === 1
  )
}
