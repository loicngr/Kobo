import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { relocateVibeSessions } from '../server/services/agent/engines/mistral-vibe/relocate.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kobo-vibe-relocate-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

// Same order rules as Vibe 3.1.5: initialize, then the initialized notification, then requests.
const SERVER = `#!${process.execPath}
let ready = false
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  require('node:fs').appendFileSync("LOG", line + '\\n')
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialized') ready = true
  if (id === undefined) return
  const ok = method === 'initialize' || (ready && params.sessionId !== 'unknown')
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(ok ? { result: {} } : { error: { code: 'x', message: 'no' } }) }))
})
`

it('moves each conversation and reports those Vibe refuses', async () => {
  const log = join(dir, 'log')
  writeFileSync(join(dir, 'vibe-app-server'), SERVER.replace('LOG', log))
  chmodSync(join(dir, 'vibe-app-server'), 0o755)
  vi.stubEnv('PATH', dir)
  expect(await relocateVibeSessions(['a', 'unknown', 'b'], dir)).toEqual(['unknown'])
  const moved = readFileSync(log, 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(moved.at(-1)).toMatchObject({ method: 'session/relocate', params: { sessionId: 'b', cwd: dir } })
})

it('reports every conversation when Vibe has no such server', async () => {
  vi.stubEnv('PATH', dir)
  expect(await relocateVibeSessions(['a'], dir)).toEqual(['a'])
  expect(await relocateVibeSessions([], dir)).toEqual([])
})
