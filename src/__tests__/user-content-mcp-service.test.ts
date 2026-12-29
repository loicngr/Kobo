import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import {
  listScratchpadFiles,
  resolveScratchpadShare,
  scratchpadFilePath,
} from '../server/services/scratchpad-service.js'
import { _setSettingsPath } from '../server/services/settings-service.js'
import { executeUserContentTool } from '../server/services/user-content-mcp-service.js'
import { listUserNotes, updateUserNote } from '../server/services/user-note-service.js'

vi.mock('../server/services/websocket-service.js', () => ({ broadcastAll: vi.fn() }))

let home: string
const w1 = { workspaceId: 'w1', sessionId: 's1' }
const w2 = { workspaceId: 'w2', sessionId: 's2' }
const call = async (name: string, args: unknown, caller = w1) => {
  const result = await executeUserContentTool(name, args, caller)
  const text = (result.content[0] as { text: string }).text
  return result.isError ? { error: text } : JSON.parse(text)
}
beforeEach(() => {
  closeDb()
  home = mkdtempSync(join(tmpdir(), 'kobo-user-content-test-'))
  vi.stubEnv('KOBO_HOME', home)
  _setSettingsPath(join(home, 'settings.json'))
  const db = getDb(join(home, 'test.db'))
  initSchema(db)
  for (const [id, session] of [
    ['w1', 's1'],
    ['w2', 's2'],
  ]) {
    db.prepare(
      'INSERT INTO workspaces (id,name,project_path,source_branch,working_branch,worktree_path,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, id, '/tmp', 'main', id, home, 'now', 'now')
    db.prepare('INSERT INTO agent_sessions (id,workspace_id,started_at) VALUES (?,?,?)').run(session, id, '1')
  }
})
afterEach(() => {
  closeDb()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe('user content MCP tools', () => {
  it('runs the life of a note, bound to the launch workspace', async () => {
    const note = await call('leave_note_for_user', { title: 'Decide', body: 'A or B', importance: 'important' })
    expect(note).toMatchObject({ note_id: expect.any(String), title: 'Decide', read: false })
    updateUserNote(note.note_id, { read: true })
    expect((await call('list_notes_for_user', {})).notes[0].read).toBe(true)
    expect((await call('update_note_for_user', { note_id: note.note_id, body: 'B' })).read).toBe(false)
    expect((await call('list_notes_for_user', {}, w2)).notes).toEqual([])
    expect((await call('delete_note_for_user', { note_id: note.note_id }, w2)).error).toContain('not found')
    expect(await call('delete_note_for_user', { note_id: note.note_id })).toEqual({ deleted: true })
    expect(listUserNotes().notes).toEqual([])
  })

  it('shares files between workspaces but keeps changes to the owner', async () => {
    const file = await call('save_scratchpad_file', { name: 'plan.md', content: '# Plan', description: 'v1' })
    expect(file).toMatchObject({ file_id: expect.any(String), name: 'plan.md', kind: 'markdown', size: 6 })
    expect((await call('list_scratchpad_files', {}, w2)).files[0]).toMatchObject({ file_id: file.file_id, mine: false })
    expect(await call('read_scratchpad_file', { file_id: file.file_id }, w2)).toMatchObject({
      content: '# Plan',
      next_offset: null,
    })
    expect((await call('delete_scratchpad_file', { file_id: file.file_id }, w2)).error).toContain('not found')
    await call('save_scratchpad_file', { file_id: file.file_id, content: '# Plan 2' })
    expect(listScratchpadFiles().files).toEqual([
      expect.objectContaining({ name: 'plan.md', description: 'v1', size: 8 }),
    ])
    expect(await call('delete_scratchpad_file', { file_id: file.file_id })).toEqual({ deleted: true })
  })

  it('gives a working link to a file of this workspace, for a week by default', async () => {
    const { file_id } = await call('save_scratchpad_file', { name: 'plan.md', content: '# Plan' })
    const shared = await call('create_share_link', { file_id })
    expect(shared).toMatchObject({ file_id, name: 'plan.md', this_device_only: true })
    expect(shared.url).toMatch(/^http:\/\/localhost:\d+\/api\/share\/[\w-]{43}$/)
    const tokenOf = (url: string) => url.split('/').at(-1) as string
    expect(resolveScratchpadShare(tokenOf(shared.url))?.id).toBe(file_id)
    expect(Math.round((Date.parse(shared.expires_at) - Date.now()) / 86_400_000)).toBe(7)
    expect((await call('list_scratchpad_files', {})).files[0].shared).toBe(true)

    expect((await call('create_share_link', { file_id }, w2)).error).toContain('not found')
    expect((await call('create_share_link', { file_id, days: null })).error).toBeTruthy()
    // The refused calls left the link alone; a new one replaces it.
    expect(resolveScratchpadShare(tokenOf(shared.url))).not.toBeNull()
    await call('create_share_link', { file_id, days: 1 })
    expect(resolveScratchpadShare(tokenOf(shared.url))).toBeNull()
  })

  it('shares a copy of a note left by this workspace', async () => {
    const { note_id } = await call('leave_note_for_user', { title: 'Choix A/B', body: 'Prendre **A**' })
    expect((await call('create_share_link', { note_id }, w2)).error).toContain('not found')
    expect(listScratchpadFiles().files).toEqual([])
    const shared = await call('create_share_link', { note_id })
    const file = resolveScratchpadShare(shared.url.split('/').at(-1))!
    expect(file).toMatchObject({ id: shared.file_id, name: 'Choix A-B.md', kind: 'markdown' })
    expect(readFileSync(scratchpadFilePath(file), 'utf8')).toBe('# Choix A/B\n\nPrendre **A**\n')
    // A refused duration must not leave a copy behind.
    expect((await call('create_share_link', { note_id, days: 2 })).error).toBeTruthy()
    expect(listScratchpadFiles().files).toHaveLength(1)
  })

  it('copies a worktree file', async () => {
    writeFileSync(join(home, 'dump.bin'), Buffer.from([0, 1]))
    expect(await call('save_scratchpad_file', { path: 'dump.bin' })).toMatchObject({ name: 'dump.bin', kind: 'binary' })
  })

  it('pins and unpins', async () => {
    getDb()
      .prepare('INSERT INTO ws_events VALUES (?,?,?,?,?,?)')
      .run(
        'e1',
        'w1',
        'agent:event',
        JSON.stringify({ kind: 'message:text', messageId: 'm', text: 'Done', streaming: false }),
        's1',
        'now',
      )
    const pin = await call('pin_message', {})
    expect(pin).toMatchObject({ pin_id: expect.any(String), preview: 'Done' })
    expect((await call('list_pinned_messages', {})).pins).toHaveLength(1)
    expect(await call('unpin_message', { pin_id: pin.pin_id })).toEqual({ unpinned: true })
  })

  it.each([
    ['leave_note_for_user', { title: 'x', workspace_id: 'w2' }],
    ['leave_note_for_user', {}],
    ['leave_note_for_user', []],
    ['update_note_for_user', { title: 'x' }],
    ['save_scratchpad_file', { name: 'a.md' }],
    ['save_scratchpad_file', { name: 'a.md', content: 'x', path: 'y' }],
    ['save_scratchpad_file', { content: 'x' }],
    ['save_scratchpad_file', { name: 'a', content: 'x'.repeat(500_001) }],
    ['read_scratchpad_file', { file_id: 'x', offset: -1 }],
    ['create_share_link', {}],
    ['create_share_link', { file_id: 'x', note_id: 'y' }],
    ['pin_message', { text: 5 }],
    ['invented', {}],
  ])('refuses invalid input: %s %#', async (name, args) => {
    expect((await call(name, args)).error).toBeTruthy()
    expect(listUserNotes().notes).toEqual([])
    expect(listScratchpadFiles().files).toEqual([])
  })

  it('hides unexpected failures', async () => {
    closeDb()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    getDb(join(home, 'empty.db'))
    expect(await call('list_notes_for_user', {})).toEqual({ error: 'Kōbō could not complete this request' })
  })
})
