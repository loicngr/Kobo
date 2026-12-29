import { mkdtempSync, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import { securityHeadersMiddleware } from '../server/middleware/security-headers-middleware.js'
import scratchpadRouter, { shareRouter } from '../server/routes/scratchpad.js'
import notesRouter from '../server/routes/user-notes.js'
import { setListeningHost } from '../server/services/network-access-service.js'
import { saveScratchpadFile } from '../server/services/scratchpad-service.js'
import { _setSettingsPath, updateNetworkAccessSettings } from '../server/services/settings-service.js'
import { createUserNote } from '../server/services/user-note-service.js'

vi.mock('../server/services/websocket-service.js', () => ({ broadcastAll: vi.fn() }))

const app = new Hono()
app.use('*', securityHeadersMiddleware())
app.route('/api/notes', notesRouter)
app.route('/api/scratchpad', scratchpadRouter)
app.route('/api/share', shareRouter)
const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })

let home: string
beforeEach(() => {
  closeDb()
  home = mkdtempSync(join(tmpdir(), 'kobo-user-content-routes-'))
  vi.stubEnv('KOBO_HOME', home)
  _setSettingsPath(join(home, 'settings.json'))
  const db = getDb(join(home, 'test.db'))
  initSchema(db)
  db.prepare(
    'INSERT INTO workspaces (id,name,project_path,source_branch,working_branch,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
  ).run('w1', 'w1', '/tmp', 'main', 'w1', 'now', 'now')
})
afterEach(() => {
  closeDb()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})
const save = (name: string, content: string | Buffer) => saveScratchpadFile({ name, data: Buffer.from(content) }, 'w1')

describe('/api/notes', () => {
  it('lists, creates, edits, reads and deletes', async () => {
    const agentNote = createUserNote({ title: 'agent' }, { workspaceId: 'w1', sessionId: 'none' })
    const mine = await (await send('POST', '/api/notes', { title: 'mine' })).json()
    expect(mine.author).toBe('user')
    expect((await (await send('GET', '/api/notes?unread=1')).json()).notes).toHaveLength(1)
    expect((await send('PATCH', `/api/notes/${mine.id}`, { body: 'text' })).status).toBe(200)
    expect((await send('PATCH', `/api/notes/${agentNote.id}`, { body: 'text' })).status).toBe(409)
    expect(await (await send('POST', '/api/notes/read-all', { through: agentNote.updatedAt })).json()).toEqual({
      unread: 0,
    })
    expect(await (await send('GET', `/api/notes/${agentNote.id}`)).json()).toMatchObject({
      id: agentNote.id,
      readAt: expect.any(String),
    })
    expect((await send('DELETE', `/api/notes/${mine.id}`)).status).toBe(200)
    expect((await send('GET', `/api/notes/${mine.id}`)).status).toBe(404)
    expect((await send('DELETE', `/api/notes/${mine.id}`)).status).toBe(404)
    expect((await send('POST', '/api/notes', '{')).status).toBe(400)
    expect((await send('GET', '/api/notes?limit=0')).status).toBe(400)
  })
})

describe('/api/scratchpad and /api/share', () => {
  it.each([
    ['page.html', '<script>alert(1)</script>', 'text/plain; charset=utf-8', 'inline'],
    ['logo.svg', '<svg onload="x"/>', 'text/plain; charset=utf-8', 'inline'],
    ['shot.png', Buffer.from([0x89, 0x50]), 'image/png', 'inline'],
    ['tool.exe', Buffer.from([0x4d, 0]), 'application/octet-stream', 'attachment'],
  ])('never serves %s as an active document', async (name, content, type, disposition) => {
    const file = save(name, content)
    const link = await (await send('POST', `/api/scratchpad/${file.id}/share`, { days: 1 })).json()
    for (const path of [`/api/scratchpad/${file.id}/content`, link.path]) {
      const response = await send('GET', path)
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe(type)
      expect(response.headers.get('Content-Disposition')).toMatch(new RegExp(`^${disposition};`))
      expect(response.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(content))
      expect((await send('GET', `${path}?download=1`)).headers.get('Content-Disposition')).toMatch(/^attachment;/)
    }
  })

  it('never mixes two versions of a file replaced while it is read', async () => {
    const file = save('a.md', 'old text')
    const read = vi.spyOn(fs, 'readFile').mockImplementationOnce(async (path) => {
      read.mockRestore()
      saveScratchpadFile({ id: file.id, name: 'b.bin', data: Buffer.from([0, 1]) }, 'w1')
      return fs.readFile(path as string)
    })
    const response = await send('GET', `/api/scratchpad/${file.id}/content`)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Disposition')).toContain('b.bin')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from([0, 1]))
  })

  it('encodes the file name', async () => {
    const file = save('résumé "1"; x.txt', 'x')
    const header = (await send('GET', `/api/scratchpad/${file.id}/content`)).headers.get('Content-Disposition')
    expect(header).toBe(`inline; filename="download"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%221%22%3B%20x.txt`)
  })

  it('stops serving a revoked, replaced or deleted file, with the same answer as an unknown link', async () => {
    const file = save('a.md', 'x')
    const first = await (await send('POST', `/api/scratchpad/${file.id}/share`, { days: null })).json()
    const second = await (await send('POST', `/api/scratchpad/${file.id}/share`, { days: 7 })).json()
    const unknown = await send('GET', `/api/share/${'a'.repeat(43)}`)
    expect(unknown.status).toBe(404)
    const body = await unknown.text()
    const gone = await send('GET', first.path)
    expect([gone.status, await gone.text()]).toEqual([404, body])
    expect((await send('GET', second.path)).status).toBe(200)
    expect((await (await send('DELETE', `/api/scratchpad/${file.id}/share`)).json()).share).toBeNull()
    expect((await send('GET', second.path)).status).toBe(404)
    const last = await (await send('POST', `/api/scratchpad/${file.id}/share`, { days: 7 })).json()
    expect((await send('GET', last.path)).status).toBe(200)
    expect((await send('DELETE', `/api/scratchpad/${file.id}`)).status).toBe(200)
    expect((await send('GET', last.path)).status).toBe(404)
    expect((await send('GET', `/api/scratchpad/${file.id}/content`)).status).toBe(404)
  })

  it('says whether other devices can open the link', async () => {
    const file = save('a.md', 'x')
    const share = async () => (await send('POST', `/api/scratchpad/${file.id}/share`, { days: 1 })).json()
    expect(await share()).toMatchObject({ localOnly: true, baseUrl: null })
    updateNetworkAccessSettings({ networkAccessEnabled: true, networkAccessBehindProxy: true })
    vi.stubEnv('KOBO_NETWORK_ACCESS_PROXY_HOST', 'kobo.example.com')
    // The setting applies at the next start: until then only this device reaches Kōbō.
    setListeningHost('127.0.0.1')
    expect(await share()).toMatchObject({ localOnly: true, baseUrl: null })
    setListeningHost(undefined)
    expect(await share()).toMatchObject({ localOnly: false, baseUrl: 'https://kobo.example.com' })
  })

  it('refuses bad input', async () => {
    const file = save('a.md', 'x')
    expect((await send('POST', `/api/scratchpad/${file.id}/share`, { days: 3 })).status).toBe(400)
    expect((await send('POST', `/api/scratchpad/${file.id}/share`, '{')).status).toBe(400)
    expect((await send('GET', '/api/scratchpad/nope/content')).status).toBe(404)
    expect((await (await send('GET', '/api/scratchpad')).json()).files).toHaveLength(1)
  })
})
