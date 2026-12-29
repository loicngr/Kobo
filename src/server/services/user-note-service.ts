import { nanoid } from 'nanoid'
import {
  AGENT_NOTES_PER_WORKSPACE,
  NOTE_BODY_LIMIT,
  NOTE_IMPORTANCES,
  NOTE_TITLE_LIMIT,
  type NoteImportance,
  type NotesChangedPayload,
  type UserNote,
  type UserNotesPage,
} from '../../shared/user-notes.js'
import { getDb } from '../db/index.js'
import { broadcastAll } from './websocket-service.js'

export class UserNoteError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message)
  }
}

interface NoteRow {
  id: string
  workspace_id: string | null
  workspace_name: string | null
  session_id: string | null
  author: 'user' | 'agent'
  title: string
  body: string
  importance: NoteImportance
  created_at: string
  updated_at: string
  read_at: string | null
}

// The explicit alias comes after n.*, so the current workspace name wins over the stored one.
const SELECT = `SELECT n.*, COALESCE(w.name, n.workspace_name) AS workspace_name
  FROM user_notes n LEFT JOIN workspaces w ON w.id = n.workspace_id`

function toNote(row: NoteRow): UserNote {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    sessionId: row.session_id,
    author: row.author,
    title: row.title,
    body: row.body,
    importance: row.importance,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    readAt: row.read_at,
  }
}

export function readNote(id: string): UserNote {
  const row = getDb().prepare(`${SELECT} WHERE n.id = ?`).get(id) as NoteRow | undefined
  if (!row) throw new UserNoteError(`Note '${id}' not found`, 404)
  return toNote(row)
}

/** An agent only reaches the notes agents left from its own workspace. */
export function readScopedNote(id: string, agentWorkspaceId?: string): UserNote {
  const note = readNote(id)
  if (agentWorkspaceId !== undefined && (note.author !== 'agent' || note.workspaceId !== agentWorkspaceId))
    throw new UserNoteError(`Note '${id}' not found`, 404)
  return note
}

/** Later than every stored change, so `updated_at` also tells versions of the same millisecond apart. */
function nextTimestamp(): string {
  const last = getDb().prepare('SELECT MAX(updated_at) FROM user_notes').pluck().get() as string | null
  return new Date(Math.max(Date.now(), last ? Date.parse(last) + 1 : 0)).toISOString()
}

function countUnreadNotes(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM user_notes WHERE read_at IS NULL').get() as { n: number }).n
}

function countUnreadByWorkspace(): Record<string, number> {
  const rows = getDb()
    .prepare(
      'SELECT workspace_id AS id, COUNT(*) AS n FROM user_notes WHERE read_at IS NULL AND workspace_id IS NOT NULL GROUP BY 1',
    )
    .all() as { id: string; n: number }[]
  return Object.fromEntries(rows.map(({ id, n }) => [id, n]))
}

function changed(note?: UserNote): void {
  const payload: NotesChangedPayload = { unread: countUnreadNotes() }
  if (note) {
    const { id, workspaceId, workspaceName, title, importance } = note
    payload.note = { id, workspaceId, workspaceName, title, importance }
  }
  broadcastAll('notes:changed', payload)
}

function fieldsOf(input: unknown, keys: string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserNoteError('Expected an object')
  const unknown = Object.keys(input).find((key) => !keys.includes(key))
  if (unknown) throw new UserNoteError(`Unknown field: ${unknown}`)
  return input as Record<string, unknown>
}

function validTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!title || title.length > NOTE_TITLE_LIMIT)
    throw new UserNoteError(`Note title must be 1 to ${NOTE_TITLE_LIMIT} characters`)
  return title
}

function validBody(value: unknown): string {
  if (typeof value !== 'string' || value.length > NOTE_BODY_LIMIT)
    throw new UserNoteError(`Note body is limited to ${NOTE_BODY_LIMIT} characters`)
  // Leading spaces are Markdown: they can open a code block.
  return value.trimEnd()
}

function validImportance(value: unknown): NoteImportance {
  if (!NOTE_IMPORTANCES.includes(value as NoteImportance))
    throw new UserNoteError(`Note importance must be one of: ${NOTE_IMPORTANCES.join(', ')}`)
  return value as NoteImportance
}

/** `agent` comes from the launch capability, never from the input; without it the user is the author. */
export function createUserNote(input: unknown, agent?: { workspaceId: string; sessionId: string }): UserNote {
  const fields = fieldsOf(input, ['title', 'body', 'importance'])
  const title = validTitle(fields.title)
  const body = validBody(fields.body ?? '')
  const importance = validImportance(fields.importance ?? 'normal')
  const workspaceId = agent?.workspaceId ?? null
  const db = getDb()
  const id = nanoid()
  const now = nextTimestamp()
  db.transaction(() => {
    const workspace = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as
      | { name: string }
      | undefined
    if (agent) {
      if (!workspace) throw new UserNoteError(`Workspace '${workspaceId}' not found`, 404)
      const { n } = db
        .prepare("SELECT COUNT(*) AS n FROM user_notes WHERE workspace_id = ? AND author = 'agent'")
        .get(workspaceId) as { n: number }
      if (n >= AGENT_NOTES_PER_WORKSPACE)
        throw new UserNoteError(
          `A workspace is limited to ${AGENT_NOTES_PER_WORKSPACE} notes: update or delete an existing one`,
          409,
        )
    }
    db.prepare(
      `INSERT INTO user_notes (id,workspace_id,workspace_name,session_id,author,title,body,importance,created_at,updated_at,read_at)
       VALUES (?,?,?,(SELECT id FROM agent_sessions WHERE id = ?),?,?,?,?,?,?,?)`,
    ).run(
      id,
      workspaceId,
      workspace?.name ?? null,
      agent?.sessionId ?? null,
      agent ? 'agent' : 'user',
      title,
      body,
      importance,
      now,
      now,
      agent ? null : now,
    )
  })()
  const note = readNote(id)
  changed(agent ? note : undefined)
  return note
}

export function updateUserNote(id: string, input: unknown, agentWorkspaceId?: string): UserNote {
  const byAgent = agentWorkspaceId !== undefined
  const fields = fieldsOf(input, ['title', 'body', 'importance', ...(byAgent ? [] : ['read', 'seen'])])
  const current = readScopedNote(id, agentWorkspaceId)
  const now = nextTimestamp()
  const editsContent = ['title', 'body', 'importance'].some((key) => fields[key] !== undefined)
  if (!byAgent && editsContent && current.author === 'agent')
    throw new UserNoteError('This note was written by an agent and cannot be edited', 409)
  if (fields.read !== undefined && typeof fields.read !== 'boolean') throw new UserNoteError('read must be a boolean')
  if (fields.read === true && fields.seen !== undefined && fields.seen !== current.updatedAt)
    throw new UserNoteError('This note changed since you opened it', 409)
  if (!editsContent && fields.read === undefined) throw new UserNoteError('Nothing to update')
  const title = fields.title === undefined ? current.title : validTitle(fields.title)
  const body = fields.body === undefined ? current.body : validBody(fields.body)
  const importance = fields.importance === undefined ? current.importance : validImportance(fields.importance)
  let readAt = current.readAt
  // New content from an agent is something the user has not read yet.
  if (byAgent || fields.read === false) readAt = null
  else if (fields.read === true) readAt = current.readAt ?? now
  getDb()
    .prepare('UPDATE user_notes SET title=?, body=?, importance=?, updated_at=?, read_at=? WHERE id=?')
    .run(title, body, importance, editsContent ? now : current.updatedAt, readAt, id)
  const note = readNote(id)
  changed(byAgent ? note : undefined)
  return note
}

/** Marks read everything last changed up to `through`, so a note that arrives meanwhile stays unread. */
export function markUserNotesRead(through: unknown): { unread: number } {
  if (typeof through !== 'string' || Number.isNaN(Date.parse(through)))
    throw new UserNoteError('through must be a date')
  getDb()
    .prepare('UPDATE user_notes SET read_at = ? WHERE read_at IS NULL AND updated_at <= ?')
    .run(new Date().toISOString(), new Date(through).toISOString())
  changed()
  return { unread: countUnreadNotes() }
}

export function deleteUserNote(id: string, agentWorkspaceId?: string): void {
  readScopedNote(id, agentWorkspaceId)
  getDb().prepare('DELETE FROM user_notes WHERE id = ?').run(id)
  changed()
}

export function listUserNotes(
  options: { unread?: boolean; workspaceId?: string; limit?: number; offset?: number } = {},
): UserNotesPage {
  const { unread = false, workspaceId, limit = 50, offset = 0 } = options
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
    throw new UserNoteError('Invalid pagination')
  const where = [...(unread ? ['n.read_at IS NULL'] : []), ...(workspaceId ? ['n.workspace_id = ?'] : [])]
  const rows = getDb()
    .prepare(
      `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ${unread ? "n.importance = 'important' DESC," : ''} n.updated_at DESC, n.rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(...(workspaceId ? [workspaceId] : []), limit + 1, offset) as NoteRow[]
  return {
    notes: rows.slice(0, limit).map(toNote),
    hasMore: rows.length > limit,
    unread: countUnreadNotes(),
    unreadByWorkspace: countUnreadByWorkspace(),
  }
}
