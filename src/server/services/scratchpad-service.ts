import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { nanoid } from 'nanoid'
import {
  SCRATCHPAD_DESCRIPTION_LIMIT,
  SCRATCHPAD_FILE_BYTES,
  SCRATCHPAD_NAME_LIMIT,
  SCRATCHPAD_SHARE_DAYS,
  SCRATCHPAD_TOTAL_BYTES,
  type ScratchpadFile,
  type ScratchpadFilesPage,
  type ScratchpadKind,
} from '../../shared/scratchpad.js'
import { getDb } from '../db/index.js'
import { getScratchpadDir } from '../utils/paths.js'
import { readWorktreeFile, WorktreeFileError } from '../utils/worktree-file.js'
import { broadcastAll } from './websocket-service.js'

export class ScratchpadError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 413 = 400,
  ) {
    super(message)
  }
}

interface FileRow {
  id: string
  workspace_id: string | null
  workspace_name: string | null
  name: string
  description: string
  kind: ScratchpadKind
  size: number
  created_at: string
  updated_at: string
  share_token_hash: string | null
  share_created_at: string | null
  share_expires_at: string | null
}

/** Raster formats only: SVG can hold scripts, so it stays a text file. */
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
}

// The explicit alias comes after f.*, so the current workspace name wins over the stored one.
const SELECT = `SELECT f.*, COALESCE(w.name, f.workspace_name) AS workspace_name
  FROM scratchpad_files f LEFT JOIN workspaces w ON w.id = f.workspace_id`

const expired = (row: FileRow) => row.share_expires_at !== null && row.share_expires_at <= new Date().toISOString()
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

function toFile(row: FileRow): ScratchpadFile {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    workspaceName: row.workspace_name,
    name: row.name,
    description: row.description,
    kind: row.kind,
    size: row.size,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    share:
      row.share_token_hash && row.share_created_at && !expired(row)
        ? { createdAt: row.share_created_at, expiresAt: row.share_expires_at }
        : null,
  }
}

export function getScratchpadFile(id: string): ScratchpadFile {
  const row = getDb().prepare(`${SELECT} WHERE f.id = ?`).get(id) as FileRow | undefined
  if (!row) throw new ScratchpadError(`Scratchpad file '${id}' not found`, 404)
  return toFile(row)
}

/** Every workspace may read every file; only the one that made it may change it. */
function ownedFile(id: string, agentWorkspaceId?: string): ScratchpadFile {
  const file = getScratchpadFile(id)
  if (agentWorkspaceId !== undefined && file.workspaceId !== agentWorkspaceId)
    throw new ScratchpadError(`Scratchpad file '${id}' not found among the files of this workspace`, 404)
  return file
}

/**
 * One file per version, so a version is never overwritten and never read under the name of another one.
 * Both parts come from the database, never from the caller's text or the file name.
 */
export function scratchpadFilePath(file: Pick<ScratchpadFile, 'id' | 'updatedAt'>): string {
  return path.join(getScratchpadDir(), `${file.id}.${Date.parse(file.updatedAt)}`)
}

export function scratchpadContentType(file: ScratchpadFile): string {
  if (file.kind === 'image') return IMAGE_TYPES[path.extname(file.name).toLowerCase()] ?? 'application/octet-stream'
  return file.kind === 'binary' ? 'application/octet-stream' : 'text/plain; charset=utf-8'
}

function displayName(value: string): string {
  const name = value
    .replace(/\p{Cc}/gu, '')
    .replace(/^.*[\\/]/, '')
    .trim()
  if (!name || name.length > SCRATCHPAD_NAME_LIMIT)
    throw new ScratchpadError(`File name must be 1 to ${SCRATCHPAD_NAME_LIMIT} characters`)
  return name
}

function detectKind(name: string, data: Buffer): ScratchpadKind {
  const extension = path.extname(name).toLowerCase()
  if (Object.hasOwn(IMAGE_TYPES, extension)) return 'image'
  if (data.includes(0)) return 'binary'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return 'binary'
  }
  return extension === '.md' || extension === '.markdown' ? 'markdown' : 'text'
}

export function saveScratchpadFile(
  input: { id?: string; name: string; description?: string; data: Buffer },
  workspaceId: string,
): ScratchpadFile {
  const { data } = input
  const current = input.id === undefined ? undefined : ownedFile(input.id, workspaceId)
  const name = displayName(input.name)
  const description = (input.description ?? current?.description ?? '').trim()
  if (description.length > SCRATCHPAD_DESCRIPTION_LIMIT)
    throw new ScratchpadError(`Description is limited to ${SCRATCHPAD_DESCRIPTION_LIMIT} characters`)
  if (!data.length) throw new ScratchpadError('The file is empty')
  if (data.length > SCRATCHPAD_FILE_BYTES) throw new ScratchpadError('Scratchpad files are limited to 50 MB', 413)
  const db = getDb()
  const { used } = db.prepare('SELECT COALESCE(SUM(size), 0) AS used FROM scratchpad_files').get() as { used: number }
  if (used - (current?.size ?? 0) + data.length > SCRATCHPAD_TOTAL_BYTES)
    throw new ScratchpadError('The scratchpad is full (1 GB): delete files you no longer need', 413)
  const workspace = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as
    | { name: string }
    | undefined
  if (!workspace) throw new ScratchpadError(`Workspace '${workspaceId}' not found`, 404)

  const id = current?.id ?? nanoid()
  const kind = detectKind(name, data)
  // Later than the version it replaces, which must keep its own file until the row is committed.
  const now = new Date(Math.max(Date.now(), current ? Date.parse(current.updatedAt) + 1 : 0)).toISOString()
  const stored = scratchpadFilePath({ id, updatedAt: now })
  fs.mkdirSync(getScratchpadDir(), { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(stored, data, { mode: 0o600 })
    db.transaction(() => {
      if (current)
        db.prepare('UPDATE scratchpad_files SET name=?, description=?, kind=?, size=?, updated_at=? WHERE id=?').run(
          name,
          description,
          kind,
          data.length,
          now,
          id,
        )
      else
        db.prepare(
          `INSERT INTO scratchpad_files (id,workspace_id,workspace_name,name,description,kind,size,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        ).run(id, workspaceId, workspace.name, name, description, kind, data.length, now, now)
    })()
  } catch (error) {
    fs.rmSync(stored, { force: true })
    throw error
  }
  if (current)
    try {
      fs.rmSync(scratchpadFilePath(current), { force: true })
    } catch (error) {
      console.warn(`[scratchpad] Could not remove the previous version of '${id}':`, error)
    }
  broadcastAll('scratchpad:changed', {})
  return getScratchpadFile(id)
}

export async function saveScratchpadFromWorktree(
  input: { id?: string; name?: string; description?: string; path: string },
  workspaceId: string,
  /** Throws when the agent was stopped while its file was read. */
  assertActive: () => void = () => {},
): Promise<ScratchpadFile> {
  const { path: relativePath, ...rest } = input
  const row = getDb().prepare('SELECT worktree_path FROM workspaces WHERE id = ?').get(workspaceId) as
    | { worktree_path: string | null }
    | undefined
  let data: Buffer
  try {
    data = await readWorktreeFile(row?.worktree_path ?? undefined, relativePath, SCRATCHPAD_FILE_BYTES)
  } catch (error) {
    if (!(error instanceof WorktreeFileError)) throw error
    if (error.code === 'too-large') throw new ScratchpadError('Scratchpad files are limited to 50 MB', 413)
    if (error.code === 'empty') throw new ScratchpadError('The file is empty')
    throw new ScratchpadError(`File not found in the worktree: ${relativePath}`, 404)
  }
  assertActive()
  return saveScratchpadFile({ ...rest, name: rest.name ?? relativePath, data }, workspaceId)
}

export function listScratchpadFiles(options: { limit?: number; offset?: number } = {}): ScratchpadFilesPage {
  const { limit = 50, offset = 0 } = options
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
    throw new ScratchpadError('Invalid pagination')
  const rows = getDb()
    .prepare(`${SELECT} ORDER BY f.updated_at DESC, f.rowid DESC LIMIT ? OFFSET ?`)
    .all(limit + 1, offset) as FileRow[]
  return { files: rows.slice(0, limit).map(toFile), hasMore: rows.length > limit }
}

/** The file an agent is reading slice by slice, so a large one is not decoded again for each slice. */
let lastRead: { path: string; text: string; timer: NodeJS.Timeout } | undefined

function readText(file: ScratchpadFile): string {
  const stored = scratchpadFilePath(file)
  const text = lastRead?.path === stored ? lastRead.text : fs.readFileSync(stored, 'utf8')
  clearTimeout(lastRead?.timer)
  const timer = setTimeout(() => {
    lastRead = undefined
  }, 60_000)
  timer.unref()
  lastRead = { path: stored, text, timer }
  return text
}

export function readScratchpadText(
  id: string,
  offset = 0,
  limit = 20_000,
): { content: string; total: number; nextOffset: number | null } {
  const file = getScratchpadFile(id)
  if (file.kind !== 'markdown' && file.kind !== 'text')
    throw new ScratchpadError(`Scratchpad file '${id}' is not a text file`)
  const text = readText(file)
  let end = Math.min(offset + limit, text.length)
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end++
  return { content: text.slice(offset, end), total: text.length, nextOffset: end < text.length ? end : null }
}

export function deleteScratchpadFile(id: string, agentWorkspaceId?: string): void {
  const file = ownedFile(id, agentWorkspaceId)
  // Together: a file that cannot be removed stays listed, so the deletion can be tried again.
  getDb().transaction(() => {
    getDb().prepare('DELETE FROM scratchpad_files WHERE id = ?').run(id)
    fs.rmSync(scratchpadFilePath(file), { force: true })
  })()
  broadcastAll('scratchpad:changed', {})
}

/** Creates the one active link of a file; a previous link stops working. `null` never expires. */
export function createScratchpadShare(
  id: string,
  days: unknown,
  agentWorkspaceId?: string,
): { file: ScratchpadFile; token: string } {
  if (days !== null && !(SCRATCHPAD_SHARE_DAYS as readonly unknown[]).includes(days))
    throw new ScratchpadError('Unknown share duration')
  ownedFile(id, agentWorkspaceId)
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  getDb()
    .prepare('UPDATE scratchpad_files SET share_token_hash=?, share_created_at=?, share_expires_at=? WHERE id=?')
    .run(
      hashToken(token),
      new Date(now).toISOString(),
      days === null ? null : new Date(now + (days as number) * 86_400_000).toISOString(),
      id,
    )
  broadcastAll('scratchpad:changed', {})
  return { file: getScratchpadFile(id), token }
}

export function revokeScratchpadShare(id: string): ScratchpadFile {
  getScratchpadFile(id)
  getDb()
    .prepare(
      'UPDATE scratchpad_files SET share_token_hash=NULL, share_created_at=NULL, share_expires_at=NULL WHERE id=?',
    )
    .run(id)
  broadcastAll('scratchpad:changed', {})
  return getScratchpadFile(id)
}

export function resolveScratchpadShare(token: string): ScratchpadFile | null {
  const row = getDb().prepare(`${SELECT} WHERE f.share_token_hash = ?`).get(hashToken(token)) as FileRow | undefined
  return row && !expired(row) ? toFile(row) : null
}
