import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import {
  createUserNote,
  deleteUserNote,
  listUserNotes,
  markUserNotesRead,
  updateUserNote,
} from '../server/services/user-note-service.js'
import { broadcastAll } from '../server/services/websocket-service.js'

vi.mock('../server/services/websocket-service.js', () => ({ broadcastAll: vi.fn() }))

const agent = { workspaceId: 'w1', sessionId: 's1' }
let directory: string
beforeEach(() => {
  vi.clearAllMocks()
  closeDb()
  directory = mkdtempSync(join(tmpdir(), 'kobo-notes-test-'))
  const db = getDb(join(directory, 'test.db'))
  initSchema(db)
  for (const id of ['w1', 'w2'])
    db.prepare(
      'INSERT INTO workspaces (id,name,project_path,source_branch,working_branch,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run(id, `Name ${id}`, '/tmp', 'main', id, 'now', 'now')
  db.prepare('INSERT INTO agent_sessions (id,workspace_id,started_at) VALUES (?,?,?)').run('s1', 'w1', '1')
})
afterEach(() => {
  vi.useRealTimers()
  closeDb()
  rmSync(directory, { recursive: true, force: true })
})

describe('user notes', () => {
  it('stores an agent note as unread, with its origin, and broadcasts it', () => {
    const note = createUserNote({ title: '  Need a decision ', body: 'A or B?', importance: 'important' }, agent)
    expect(note).toMatchObject({
      title: 'Need a decision',
      body: 'A or B?',
      author: 'agent',
      importance: 'important',
      workspaceId: 'w1',
      workspaceName: 'Name w1',
      sessionId: 's1',
      readAt: null,
    })
    // The user's own note is already read.
    createUserNote({ title: 'mine', body: 'x' })
    expect(listUserNotes().unreadByWorkspace).toEqual({ w1: 1 })
    expect(broadcastAll).toHaveBeenCalledWith('notes:changed', {
      unread: 1,
      note: {
        id: note.id,
        workspaceId: 'w1',
        workspaceName: 'Name w1',
        title: 'Need a decision',
        importance: 'important',
      },
    })
  })

  it('keeps a note the user writes read and out of the unread count', () => {
    const note = createUserNote({ title: 'Buy milk' })
    expect(note).toMatchObject({ author: 'user', workspaceId: null, body: '', importance: 'normal' })
    expect(note.readAt).not.toBeNull()
    expect(listUserNotes().unread).toBe(0)
    expect(broadcastAll).toHaveBeenCalledWith('notes:changed', { unread: 0 })
  })

  it('lists unread notes with the important ones first', () => {
    const first = createUserNote({ title: 'first', importance: 'important' }, agent)
    const second = createUserNote({ title: 'second' }, agent)
    const read = createUserNote({ title: 'read' }, agent)
    updateUserNote(read.id, { read: true })
    expect(listUserNotes({ unread: true }).notes.map((n) => n.id)).toEqual([first.id, second.id])
    expect(listUserNotes().notes).toHaveLength(3)
    expect(listUserNotes({ limit: 2 }).hasMore).toBe(true)
  })

  it('marks read only what the user had on screen', () => {
    // Same millisecond for both notes.
    vi.useFakeTimers({ toFake: ['Date'] })
    createUserNote({ title: 'seen' }, agent)
    const { notes } = listUserNotes()
    createUserNote({ title: 'arrived meanwhile' }, agent)
    expect(markUserNotesRead(notes[0].updatedAt)).toEqual({ unread: 1 })
    expect(notes).toHaveLength(1)
    expect(listUserNotes({ unread: true }).notes[0].title).toBe('arrived meanwhile')
  })

  it('makes a note unread again when the agent changes it', () => {
    const note = createUserNote({ title: 'Report', body: 'v1' }, agent)
    updateUserNote(note.id, { read: true })
    const updated = updateUserNote(note.id, { body: 'v2' }, 'w1')
    expect(updated.readAt).toBeNull()
    expect(updated.body).toBe('v2')
  })

  it('limits an agent to the agent notes of its own workspace', () => {
    const mine = createUserNote({ title: 'mine' }, agent)
    const personal = createUserNote({ title: 'personal' })
    expect(() => updateUserNote(mine.id, { title: 'x' }, 'w2')).toThrow(`Note '${mine.id}' not found`)
    expect(() => updateUserNote(personal.id, { title: 'x' }, 'w1')).toThrow('not found')
    expect(() => deleteUserNote(personal.id, 'w1')).toThrow('not found')
    deleteUserNote(mine.id, 'w1')
    expect(listUserNotes().notes.map((n) => n.id)).toEqual([personal.id])
  })

  it('does not let the user rewrite what an agent said', () => {
    const note = createUserNote({ title: 'agent' }, agent)
    expect(() => updateUserNote(note.id, { body: 'edited' })).toThrow('written by an agent')
  })

  it('survives the deletion of its workspace', () => {
    createUserNote({ title: 'keep me' }, agent)
    getDb().prepare("DELETE FROM workspaces WHERE id = 'w1'").run()
    expect(listUserNotes().notes[0]).toMatchObject({ workspaceId: null, sessionId: null, workspaceName: 'Name w1' })
  })

  it.each([
    [{ title: ' ' }],
    [{ title: 'x'.repeat(201) }],
    [{ title: 'x', body: 'x'.repeat(20_001) }],
    [{ title: 'x', importance: 'urgent' }],
    [{ title: 'x', extra: 1 }],
    [null],
  ])('refuses invalid input %#', (input) => {
    expect(() => createUserNote(input, agent)).toThrow()
    expect(listUserNotes().notes).toEqual([])
  })

  it('caps the notes one workspace can leave', () => {
    const insert = getDb().prepare(
      "INSERT INTO user_notes (id,workspace_id,author,title,body,importance,created_at,updated_at) VALUES (?,'w1','agent','t','','normal','1','1')",
    )
    for (let i = 0; i < 200; i++) insert.run(`n${i}`)
    expect(() => createUserNote({ title: 'one more' }, agent)).toThrow('limited to 200')
    expect(createUserNote({ title: 'mine' }).author).toBe('user')
  })

  it('does not mark as read a version the user has not seen', () => {
    const seen = createUserNote({ title: 'Report', body: 'v1' }, agent)
    updateUserNote(seen.id, { body: 'v2' }, 'w1')
    expect(() => updateUserNote(seen.id, { read: true, seen: seen.updatedAt })).toThrow('changed')
    const [current] = listUserNotes({ unread: true }).notes
    expect(updateUserNote(seen.id, { read: true, seen: current.updatedAt }).readAt).not.toBeNull()
  })

  it('keeps the indentation of a body that starts with a code block', () => {
    expect(createUserNote({ title: 'Code', body: '    let a = 1\n' }, agent).body).toBe('    let a = 1')
    expect(createUserNote({ title: 'Empty', body: ' \n ' }, agent).body).toBe('')
  })
})
