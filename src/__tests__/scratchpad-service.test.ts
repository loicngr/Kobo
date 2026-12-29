import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import {
  createScratchpadShare,
  deleteScratchpadFile,
  getScratchpadFile,
  listScratchpadFiles,
  readScratchpadText,
  resolveScratchpadShare,
  revokeScratchpadShare,
  saveScratchpadFile,
  saveScratchpadFromWorktree,
  scratchpadFilePath,
} from '../server/services/scratchpad-service.js'

vi.mock('../server/services/websocket-service.js', () => ({ broadcastAll: vi.fn() }))

let home: string
const files = () => readdirSync(join(home, 'scratchpad')).sort()
beforeEach(() => {
  closeDb()
  home = mkdtempSync(join(tmpdir(), 'kobo-scratchpad-test-'))
  vi.stubEnv('KOBO_HOME', home)
  mkdirSync(join(home, 'worktree'))
  const db = getDb(join(home, 'test.db'))
  initSchema(db)
  for (const id of ['w1', 'w2'])
    db.prepare(
      'INSERT INTO workspaces (id,name,project_path,source_branch,working_branch,worktree_path,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, `Name ${id}`, '/tmp', 'main', id, join(home, 'worktree'), 'now', 'now')
})
afterEach(() => {
  closeDb()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  rmSync(home, { recursive: true, force: true })
})

describe('scratchpad', () => {
  it.each([
    ['plan.md', '# Plan', 'markdown'],
    ['query.sql', 'select 1', 'text'],
    ['page.html', '<script>1</script>', 'text'],
    ['logo.svg', '<svg/>', 'text'],
    ['shot.png', Buffer.from([0x89, 0x50, 0, 1]), 'image'],
    ['dump.bin', Buffer.from([0, 1, 2]), 'binary'],
    ['latin1.txt', Buffer.from([0x63, 0xe9]), 'binary'],
  ])('stores %s with the right kind', (name, content, kind) => {
    const file = saveScratchpadFile({ name, data: Buffer.from(content) }, 'w1')
    expect(file).toMatchObject({ name, kind, workspaceId: 'w1', workspaceName: 'Name w1', share: null })
    expect(files()).toEqual([basename(scratchpadFilePath(file))])
  })

  it('never uses the given name as a path', () => {
    const file = saveScratchpadFile({ name: '../../etc/pass\nwd', data: Buffer.from('x') }, 'w1')
    expect(file.name).toBe('passwd')
    expect(files()).toEqual([basename(scratchpadFilePath(file))])
  })

  it('replaces a file in place, only for the workspace that made it', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('v1') }, 'w1')
    expect(() => saveScratchpadFile({ id: file.id, name: 'a.md', data: Buffer.from('v2') }, 'w2')).toThrow('not found')
    const next = saveScratchpadFile({ id: file.id, name: 'a.txt', data: Buffer.from('v2!') }, 'w1')
    expect(next).toMatchObject({ id: file.id, name: 'a.txt', kind: 'text', size: 3 })
    expect(readScratchpadText(file.id).content).toBe('v2!')
    expect(files()).toEqual([basename(scratchpadFilePath(next))])
  })

  it('copies a worktree file and refuses to leave the worktree', async () => {
    writeFileSync(join(home, 'worktree', 'report.md'), 'hello')
    writeFileSync(join(home, 'secret'), 'secret')
    symlinkSync(join(home, 'secret'), join(home, 'worktree', 'link'))
    expect(await saveScratchpadFromWorktree({ path: 'report.md' }, 'w1')).toMatchObject({ name: 'report.md', size: 5 })
    await expect(saveScratchpadFromWorktree({ path: '../secret' }, 'w1')).rejects.toThrow('not found in the worktree')
    await expect(saveScratchpadFromWorktree({ path: 'link' }, 'w1')).rejects.toThrow('not found in the worktree')
  })

  it('reads text by slices without cutting a character', () => {
    const file = saveScratchpadFile({ name: 'a.txt', data: Buffer.from('aéb') }, 'w1')
    expect(readScratchpadText(file.id, 0, 2)).toEqual({ content: 'aé', total: 3, nextOffset: 2 })
    expect(readScratchpadText(file.id, 2, 2)).toEqual({ content: 'b', total: 3, nextOffset: null })
    const binary = saveScratchpadFile({ name: 'a.bin', data: Buffer.from([0]) }, 'w1')
    expect(() => readScratchpadText(binary.id)).toThrow('not a text file')
  })

  it('deletes the row and the file, agents only their own', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('x') }, 'w1')
    expect(() => deleteScratchpadFile(file.id, 'w2')).toThrow('not found')
    deleteScratchpadFile(file.id)
    expect(files()).toEqual([])
    expect(listScratchpadFiles().files).toEqual([])
  })

  it('survives the deletion of its workspace', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('x') }, 'w1')
    getDb().prepare("DELETE FROM workspaces WHERE id = 'w1'").run()
    expect(getScratchpadFile(file.id)).toMatchObject({ workspaceId: null, workspaceName: 'Name w1' })
    expect(existsSync(scratchpadFilePath(file))).toBe(true)
  })

  it('refuses an empty or oversized file and a full scratchpad', () => {
    expect(() => saveScratchpadFile({ name: 'a', data: Buffer.alloc(0) }, 'w1')).toThrow('empty')
    expect(() => saveScratchpadFile({ name: 'a', data: Buffer.alloc(50 * 1024 * 1024 + 1) }, 'w1')).toThrow('50 MB')
    const file = saveScratchpadFile({ name: 'a', data: Buffer.from('x') }, 'w1')
    getDb()
      .prepare('UPDATE scratchpad_files SET size = ?')
      .run(1024 * 1024 * 1024)
    expect(() => saveScratchpadFile({ name: 'b', data: Buffer.from('x') }, 'w1')).toThrow('full')
    // Replacing the file that fills it frees the space first.
    expect(saveScratchpadFile({ id: file.id, name: 'a', data: Buffer.from('y') }, 'w1').size).toBe(1)
  })
})

describe('scratchpad sharing', () => {
  it('stores a hash only, resolves the link, and a new link replaces the old one', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('x') }, 'w1')
    const first = createScratchpadShare(file.id, 7)
    expect(first.token).toMatch(/^[\w-]{43}$/)
    expect(first.file.share?.expiresAt).toBeTruthy()
    expect(JSON.stringify(getDb().prepare('SELECT * FROM scratchpad_files').all())).not.toContain(first.token)
    expect(resolveScratchpadShare(first.token)?.id).toBe(file.id)
    const second = createScratchpadShare(file.id, null)
    expect(second.file.share?.expiresAt).toBeNull()
    expect(resolveScratchpadShare(first.token)).toBeNull()
    expect(resolveScratchpadShare(second.token)?.id).toBe(file.id)
    expect(revokeScratchpadShare(file.id).share).toBeNull()
    expect(resolveScratchpadShare(second.token)).toBeNull()
  })

  it('expires, and refuses an unknown duration', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') })
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('x') }, 'w1')
    const { token } = createScratchpadShare(file.id, 1)
    vi.setSystemTime(new Date('2026-01-01T23:59:59Z'))
    expect(resolveScratchpadShare(token)).not.toBeNull()
    vi.setSystemTime(new Date('2026-01-02T00:00:01Z'))
    expect(resolveScratchpadShare(token)).toBeNull()
    expect(getScratchpadFile(file.id).share).toBeNull()
    for (const days of [0, 2, '7', undefined]) expect(() => createScratchpadShare(file.id, days)).toThrow('duration')
  })

  it('keeps the previous version when the database refuses the replacement at commit', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('v1') }, 'w1')
    getDb().exec(`CREATE TABLE late (id TEXT REFERENCES workspaces(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER late_failure AFTER UPDATE ON scratchpad_files BEGIN INSERT INTO late VALUES ('missing'); END`)
    expect(() => saveScratchpadFile({ id: file.id, name: 'b.md', data: Buffer.from('v2') }, 'w1')).toThrow(
      'FOREIGN KEY',
    )
    expect(getScratchpadFile(file.id)).toEqual(file)
    expect(readScratchpadText(file.id).content).toBe('v1')
    expect(files()).toHaveLength(1)
  })

  it('gives every version its own file, even within the same millisecond', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = saveScratchpadFile({ name: 'a.md', data: Buffer.from('v1') }, 'w1')
    const second = saveScratchpadFile({ id: first.id, name: 'a.md', data: Buffer.from('v2') }, 'w1')
    expect(scratchpadFilePath(second)).not.toBe(scratchpadFilePath(first))
    expect(existsSync(scratchpadFilePath(first))).toBe(false)
  })

  it('keeps the file listed when its content cannot be removed', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('v1') }, 'w1')
    rmSync(scratchpadFilePath(file))
    mkdirSync(scratchpadFilePath(file))
    expect(() => deleteScratchpadFile(file.id)).toThrow()
    expect(getScratchpadFile(file.id).id).toBe(file.id)
  })

  it('saves nothing when its agent is stopped while the worktree file is read', async () => {
    writeFileSync(join(home, 'worktree', 'late.md'), 'late')
    const stopped = () => {
      throw new Error('launch revoked')
    }
    await expect(saveScratchpadFromWorktree({ path: 'late.md' }, 'w1', stopped)).rejects.toThrow('launch revoked')
    expect(listScratchpadFiles().files).toEqual([])
  })

  it('reads the content once for successive slices of the same version', () => {
    const file = saveScratchpadFile({ name: 'a.md', data: Buffer.from('abcdef') }, 'w1')
    expect(readScratchpadText(file.id, 0, 3).content).toBe('abc')
    writeFileSync(scratchpadFilePath(file), 'XXXXXX')
    expect(readScratchpadText(file.id, 3, 3).content).toBe('def')
    saveScratchpadFile({ id: file.id, name: 'a.md', data: Buffer.from('new') }, 'w1')
    expect(readScratchpadText(file.id).content).toBe('new')
  })
})
