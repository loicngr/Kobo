import { spawn } from 'node:child_process'
import { createJsonRpcPeer } from '../codex/jsonrpc/peer.js'

const REQUEST_TIMEOUT_MS = 20_000

/**
 * Tell Vibe that its saved conversations now work in `cwd`. ACP `session/load` ignores the new folder:
 * every command of the resumed conversation would fail in the old one. Returns the ids Vibe did not move.
 */
export async function relocateVibeSessions(sessionIds: string[], cwd: string): Promise<string[]> {
  if (!sessionIds.length) return []
  const child = spawn('vibe-app-server', [], { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  const gone = new Promise<never>((_, reject) => {
    child.once('error', reject)
    child.once('exit', () => reject(new Error('vibe-app-server exited')))
  })
  gone.catch(() => {})
  const peer = createJsonRpcPeer({
    stdin: child.stdin,
    stdout: child.stdout,
    onNotification: () => {},
    onServerRequest: (id) => peer.respondError(id, -32601, 'Not supported'),
    onError: () => {},
  })
  const call = (method: string, params: unknown) =>
    Promise.race([gone, peer.request(method, params, REQUEST_TIMEOUT_MS)])
  const failed: string[] = []
  try {
    await call('initialize', { clientInfo: { name: 'kobo', version: '1' } })
    peer.notify('initialized', {})
    for (const sessionId of sessionIds) {
      try {
        await call('session/relocate', { sessionId, cwd })
      } catch {
        failed.push(sessionId)
      }
    }
    return failed
  } catch {
    // Older Vibe versions do not ship this server.
    return sessionIds
  } finally {
    peer.close()
    child.kill()
  }
}
