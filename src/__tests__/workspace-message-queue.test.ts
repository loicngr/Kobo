import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pending = vi.hoisted(() => ({ listener: undefined as ((id: string) => void) | undefined }))
vi.mock('../server/services/agent/orchestrator.js', () => ({
  assertImmediateMessageSupported: vi.fn(),
  canReceiveQueuedMessage: vi.fn(() => true),
  isParallelReviewSession: vi.fn((_ws: string, session: string) => session === 'review'),
  sendMessage: vi.fn(),
  startAgent: vi.fn(),
  isShuttingDown: vi.fn(() => false),
  isAgentUnavailableError: (s: string) => s.startsWith('No agent running'),
  getPendingInputs: vi.fn(() => []),
  answerPendingQuestion: vi.fn(),
  onPendingInputsChanged: (listener: (id: string) => void) => {
    pending.listener = listener
    return () => {
      pending.listener = undefined
    }
  },
}))
vi.mock('../server/services/auto-loop-service.js', () => ({
  getStatus: vi.fn(() => ({ auto_loop: false })),
  isInitialLaunchQueued: vi.fn(() => false),
  queueInstruction: vi.fn(() => true),
  disable: vi.fn(),
}))

import { closeDb, getDb } from '../server/db/index.js'
import { runMigrations } from '../server/db/migrations.js'
import workspaceMessagesRouter from '../server/routes/workspace-messages.js'
import {
  assertImmediateMessageSupported,
  canReceiveQueuedMessage,
  isShuttingDown,
  sendMessage,
  startAgent,
} from '../server/services/agent/orchestrator.js'
import { queueInstruction } from '../server/services/auto-loop-service.js'
import { reconcileMessageRequests } from '../server/services/mcp-message-request-service.js'
import * as quotaBackoffService from '../server/services/quota-backoff-service.js'
import * as reviewReturns from '../server/services/review-return-service.js'
import * as websocket from '../server/services/websocket-service.js'
import { executeWorkspaceDialogueTool } from '../server/services/workspace-dialogue-service.js'
import { getGroupMessageBatch, startGroupMessageBatch } from '../server/services/workspace-group-message-service.js'
import {
  drainMessageQueue,
  startMessageQueue,
  stopMessageQueue,
} from '../server/services/workspace-message-queue-service.js'
import {
  holdQueuedMessages,
  reconcileQueuedMessages,
  releaseHeldMessages,
} from '../server/services/workspace-message-queue-store.js'
import { archiveWorkspace, unarchiveWorkspace } from '../server/services/workspace-service.js'

let directory: string
const source = { kind: 'mcp' as const, clientName: 'claude', transport: 'stdio' as const, workspaceId: 'other' }
const send = (input: Record<string, unknown> = {}) =>
  executeWorkspaceDialogueTool('send_workspace_message', { workspace_id: 'ws', content: 'hello', ...input }, source)
const status = (value: string) => getDb().prepare("UPDATE workspaces SET status=? WHERE id='ws'").run(value)
const queued = () => getDb().prepare('SELECT state FROM workspace_message_queue ORDER BY rowid').pluck().all()
const session = (id: string) =>
  getDb().prepare("INSERT INTO agent_sessions(id,workspace_id,started_at) VALUES (?,'ws','1')").run(id)
const group = (n: number) => `6f1c5f64-1f0f-4c0e-9d0a-${String(n).padStart(12, '0')}`
const addWorkspace = (id: string) =>
  getDb()
    .prepare(
      "INSERT INTO workspaces(id,name,project_path,source_branch,working_branch,status,created_at,updated_at) VALUES (?,?,'/tmp','main','b','awaiting-user','now','now')",
    )
    .run(id, id)
const chat = () =>
  (
    getDb().prepare("SELECT payload FROM ws_events WHERE type='user:message' ORDER BY rowid").pluck().all() as string[]
  ).map((payload) => JSON.parse(payload).content as string)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(sendMessage).mockReset()
  vi.mocked(sendMessage).mockImplementation(async (_ws, _content, _session, beforeDispatch) => {
    beforeDispatch?.()
  })
  vi.mocked(assertImmediateMessageSupported).mockReset()
  vi.mocked(canReceiveQueuedMessage).mockReset().mockReturnValue(true)
  vi.mocked(isShuttingDown).mockReset().mockReturnValue(false)
  closeDb()
  directory = mkdtempSync(join(tmpdir(), 'kobo-message-queue-'))
  const db = getDb(join(directory, 'test.db'))
  runMigrations(db)
  for (const id of ['ws', 'other'])
    db.prepare(
      "INSERT INTO workspaces(id,name,project_path,source_branch,working_branch,status,created_at,updated_at) VALUES (?,?,'/tmp','main','work','awaiting-user','now','now')",
    ).run(id, id)
  startMessageQueue()
})
afterEach(async () => {
  await stopMessageQueue()
  closeDb()
  rmSync(directory, { recursive: true, force: true })
})

describe('messages to a workspace that waits for its user', () => {
  it('keeps them, then delivers them in order once the user has answered', async () => {
    expect(await send({ content: 'first' })).toMatchObject({ accepted: true, queued: true })
    await send({ content: 'second' })
    await drainMessageQueue('ws')
    expect(sendMessage).not.toHaveBeenCalled()
    status('executing')
    await drainMessageQueue('ws')
    expect(vi.mocked(sendMessage).mock.calls.map((call) => call[1])).toEqual([
      expect.stringMatching(/sender workspace: other[\s\S]*sent at 20[\s\S]*first$/),
      expect.stringMatching(/second$/),
    ])
    expect(chat()).toHaveLength(2)
    expect(queued()).toEqual([])
  })

  it('delivers as soon as the pending question disappears', async () => {
    await send()
    status('executing')
    pending.listener?.('ws')
    await vi.waitFor(() => expect(chat()).toHaveLength(1))
  })

  it('does not let a later message overtake those already waiting', async () => {
    await send({ content: 'first' })
    status('executing')
    expect(await send({ content: 'second' })).toMatchObject({ queued: true })
    await vi.waitFor(() => expect(chat()).toHaveLength(2))
    expect(chat()[0]).toMatch(/first$/)
  })

  it('still refuses attachments, archived workspaces and a full queue, and keeps reviews direct', async () => {
    const attachments = [{ name: 'a.txt', mime_type: 'text/plain', data_base64: 'YQ==' }]
    await expect(send({ attachments })).rejects.toThrow('attachments')
    session('review')
    await send({ session_id: 'review' })
    expect(sendMessage).toHaveBeenCalledOnce()
    for (let i = 0; i < 50; i++) await send()
    await expect(send()).rejects.toThrow('50 messages')
    getDb().exec("UPDATE workspaces SET archived_at='now'")
    await expect(send()).rejects.toThrow('Restore')
  })

  it('waits while the engine is busy, and never blocks the queue forever on a refused message', async () => {
    session('gone')
    await send({ session_id: 'gone' })
    await send({ content: 'next' })
    status('executing')
    vi.mocked(assertImmediateMessageSupported).mockImplementation(() => {
      throw new Error('busy')
    })
    for (let i = 0; i < 10; i++) await drainMessageQueue('ws')
    expect(queued()).toEqual(['queued', 'queued'])
    vi.mocked(assertImmediateMessageSupported).mockReset()
    vi.mocked(sendMessage).mockImplementation(async (_ws, _content, session, beforeDispatch) => {
      if (session) throw new Error('Session is not active')
      beforeDispatch?.()
    })
    for (let i = 0; i < 5; i++) await drainMessageQueue('ws')
    expect(chat()).toEqual([expect.stringMatching(/next$/)])
    expect(queued()).toEqual([])
  })

  it('never sends again a message the engine may have received', async () => {
    vi.mocked(sendMessage).mockImplementationOnce(async (_ws, _content, _session, beforeDispatch) => {
      beforeDispatch?.()
      throw new Error('Connection lost')
    })
    await send({ idempotency_key: 'k' })
    status('executing')
    await drainMessageQueue('ws')
    await drainMessageQueue('ws')
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(await send({ idempotency_key: 'k' })).toMatchObject({ accepted: false, code: 'delivery_unknown' })
  })

  it('gives the outcome when the same key is sent again', async () => {
    const first = await send({ idempotency_key: 'k' })
    expect(first).toMatchObject({ accepted: true, queued: true })
    expect(await send({ idempotency_key: 'k' })).toMatchObject({ accepted: true, queued: true, replayed: true })
    expect(queued()).toHaveLength(1)
    status('executing')
    await drainMessageQueue('ws')
    const delivered = await send({ idempotency_key: 'k' })
    expect(delivered).toMatchObject({ accepted: true, replayed: true, eventId: expect.any(String) })
    expect(delivered).not.toHaveProperty('queued')
  })

  it('survives a restart, except for a delivery it interrupted', async () => {
    await send({ idempotency_key: 'interrupted' })
    await send({ idempotency_key: 'waiting' })
    getDb().exec(`UPDATE workspace_message_queue SET state='dispatching' WHERE rowid=1;
      UPDATE mcp_message_requests SET state='dispatching', result_json=NULL WHERE idempotency_key='interrupted'`)
    reconcileMessageRequests(getDb())
    reconcileQueuedMessages(getDb())
    // The question is lost with the process, not answered: the message waits for the agent to run again.
    expect(queued()).toEqual(['held'])
    expect(await send({ idempotency_key: 'interrupted' })).toMatchObject({ code: 'delivery_unknown' })
    expect(await send({ idempotency_key: 'waiting' })).toMatchObject({ queued: true })
  })

  it('does not restart an agent the user stopped, until that agent runs again', async () => {
    await send()
    holdQueuedMessages('ws')
    status('idle')
    await drainMessageQueue('ws')
    expect([vi.mocked(sendMessage).mock.calls.length, vi.mocked(startAgent).mock.calls.length]).toEqual([0, 0])
    status('executing')
    releaseHeldMessages('ws')
    await drainMessageQueue('ws')
    expect(chat()).toHaveLength(1)
  })

  it('rejects what waits for a workspace archived meanwhile', async () => {
    await send({ idempotency_key: 'k' })
    holdQueuedMessages('ws')
    archiveWorkspace('ws')
    unarchiveWorkspace('ws')
    expect(queued()).toEqual([])
    expect(await send({ idempotency_key: 'k' })).toMatchObject({ accepted: false, code: 'delivery_rejected' })
  })

  it('goes to the next iteration when an auto-loop was enabled meanwhile', async () => {
    await send()
    getDb().exec("UPDATE workspaces SET auto_loop=1, status='executing' WHERE id='ws'")
    await drainMessageQueue('ws')
    expect(queueInstruction).toHaveBeenCalledOnce()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(queued()).toEqual([])
  })

  it('queues group messages too', async () => {
    const id = '6f1c5f64-1f0f-4c0e-9d0a-3d3f8c1b2a10'
    startGroupMessageBatch({ requestId: id, workspaceIds: ['ws'], content: 'hello' })
    await vi.waitFor(() => expect(getGroupMessageBatch(id)).toMatchObject({ complete: true }))
    expect(getGroupMessageBatch(id)?.recipients[0]).toMatchObject({ state: 'queued' })
    status('executing')
    await drainMessageQueue('ws')
    expect(chat()).toEqual([expect.stringMatching(/hello$/)])
  })

  const notices = () =>
    getDb()
      .prepare("SELECT json_extract(payload,'$.text') FROM ws_events WHERE workspace_id='ws' AND type='setup:output'")
      .pluck()
      .all()

  it('reports the final outcome of a waiting group message in its receipt', async () => {
    startGroupMessageBatch({ requestId: group(21), workspaceIds: ['ws'], content: 'delivered' })
    startGroupMessageBatch({ requestId: group(22), workspaceIds: ['ws'], content: 'refused' })
    vi.mocked(sendMessage).mockImplementation(async (_ws, content, _session, beforeDispatch) => {
      if (content.includes('refused')) throw new Error('Not possible')
      beforeDispatch?.()
    })
    status('executing')
    for (let i = 0; i < 6; i++) await drainMessageQueue('ws')
    expect(getGroupMessageBatch(group(21))?.recipients[0]).toMatchObject({ state: 'sent' })
    expect(getGroupMessageBatch(group(22))?.recipients[0]).toMatchObject({ state: 'rejected', error: 'Not possible' })
    expect(queued()).toEqual([])
  })

  it('refuses a waiting group message when the auto-loop mode changed', async () => {
    startGroupMessageBatch({ requestId: group(23), workspaceIds: ['ws'], content: 'hello' })
    getDb().exec("UPDATE workspaces SET auto_loop=1 WHERE id='ws'")
    status('executing')
    await drainMessageQueue('ws')
    expect(queueInstruction).not.toHaveBeenCalled()
    expect(getGroupMessageBatch(group(23))?.recipients[0]).toMatchObject({
      state: 'rejected',
      error: expect.stringContaining('Auto-loop mode changed'),
    })
  })

  it('names a lost message in the conversation, since its sender was told not to send it again', async () => {
    await send({ content: 'the API moved' })
    vi.mocked(sendMessage).mockRejectedValue(new Error('Not possible'))
    status('executing')
    for (let i = 0; i < 5; i++) await drainMessageQueue('ws')
    expect(queued()).toEqual([])
    await vi.waitFor(() => expect(notices()).toHaveLength(1))
    expect(notices()[0]).toMatch(/other[\s\S]*Not possible[\s\S]*the API moved/)
  })

  it('reports a group delivery interrupted by a restart as uncertain', async () => {
    startGroupMessageBatch({ requestId: group(24), workspaceIds: ['ws'], content: 'hello' })
    getDb().exec("UPDATE workspace_message_queue SET state='dispatching'")
    reconcileQueuedMessages(getDb())
    expect(queued()).toEqual([])
    expect(getGroupMessageBatch(group(24))?.recipients[0]).toMatchObject({ state: 'unknown' })
  })

  it('waits for the real answer, whatever the status says', async () => {
    await send()
    status('executing')
    vi.mocked(canReceiveQueuedMessage).mockReturnValue(false)
    await drainMessageQueue('ws')
    expect([sendMessage, startAgent].map((f) => vi.mocked(f).mock.calls.length)).toEqual([0, 0])
    // Asked again while the message was being prepared: not counted as a refusal.
    for (let i = 0; i < 8; i++) {
      vi.mocked(canReceiveQueuedMessage).mockReturnValueOnce(true)
      await drainMessageQueue('ws')
    }
    expect(sendMessage).toHaveBeenCalledTimes(8)
    expect(queued()).toEqual(['queued'])
  })

  it('waits for the end of a quota delay and of a review that returns to its conversation', async () => {
    await send()
    status('idle')
    const quota = vi.spyOn(quotaBackoffService, 'getPending').mockReturnValue({} as never)
    await drainMessageQueue('ws')
    quota.mockRestore()
    const review = vi.spyOn(reviewReturns, 'getReviewReturn').mockReturnValue({} as never)
    await drainMessageQueue('ws')
    review.mockRestore()
    expect(sendMessage).not.toHaveBeenCalled()
    await drainMessageQueue('ws')
    expect(chat()).toHaveLength(1)
  })

  it('refuses an unknown session, and never gives a message to another one', async () => {
    await expect(send({ session_id: 'nope' })).rejects.toThrow("Session 'nope' not found")
    session('s1')
    await send({ session_id: 's1' })
    getDb().exec("UPDATE workspaces SET auto_loop=1, status='executing' WHERE id='ws'")
    await drainMessageQueue('ws')
    expect(queueInstruction).not.toHaveBeenCalled()
    expect(sendMessage).toHaveBeenCalledWith('ws', expect.any(String), 's1', expect.any(Function))
  })

  it('delivers the longest accepted text to an auto-loop', async () => {
    await send({ content: 'x'.repeat(100_000) })
    getDb().exec("UPDATE workspaces SET auto_loop=1, status='executing' WHERE id='ws'")
    await drainMessageQueue('ws')
    expect(vi.mocked(queueInstruction).mock.calls[0][1].length).toBeLessThanOrEqual(100_000)
  })

  it('still refuses messages during compaction, even behind others', async () => {
    await send()
    status('compacting')
    await expect(send()).rejects.toThrow('compacting')
  })

  it('delivers nothing once Kōbō is stopping', async () => {
    await send()
    status('executing')
    vi.mocked(sendMessage).mockImplementationOnce(async (_ws, _content, _session, beforeDispatch) => {
      void stopMessageQueue()
      beforeDispatch?.()
    })
    await drainMessageQueue('ws')
    expect(queued()).toEqual(['queued'])
  })

  it('keeps a message held while its last attempt was failing', async () => {
    await send()
    status('executing')
    vi.mocked(sendMessage).mockImplementation(async () => {
      throw new Error('not ready')
    })
    for (let i = 0; i < 4; i++) await drainMessageQueue('ws')
    vi.mocked(sendMessage).mockImplementation(async () => {
      holdQueuedMessages('ws')
      throw new Error('not ready')
    })
    await drainMessageQueue('ws')
    expect(queued()).toEqual(['held'])
    // The attempts survive a restart.
    reconcileQueuedMessages(getDb())
    releaseHeldMessages('ws')
    vi.mocked(sendMessage).mockImplementation(async () => {
      throw new Error('not ready')
    })
    await drainMessageQueue('ws')
    expect(queued()).toEqual([])
  })

  it('drops a message whose request was settled by an older version', async () => {
    await send({ idempotency_key: 'k' })
    getDb().exec("UPDATE mcp_message_requests SET state='unknown'")
    reconcileMessageRequests(getDb())
    reconcileQueuedMessages(getDb())
    expect(queued()).toEqual([])
    expect(await send({ idempotency_key: 'k' })).toMatchObject({ accepted: false, code: 'delivery_unknown' })
  })

  it('saves every waiting recipient of a group at once, in order with the other messages', async () => {
    const ids = ['ws', 'a', 'b', 'c', 'd']
    for (const id of ids.slice(1)) addWorkspace(id)
    getDb().exec("UPDATE workspaces SET auto_loop=1 WHERE id='ws'")
    await send({ content: 'first' })
    const batch = startGroupMessageBatch({ requestId: group(1), workspaceIds: ids, content: 'second' })
    expect(batch.recipients.map((r) => r.state)).toEqual(ids.map(() => 'queued'))
    expect(batch.complete).toBe(true)
    expect(queued()).toHaveLength(6)
    expect(queueInstruction).not.toHaveBeenCalled()
    status('executing')
    await drainMessageQueue('ws')
    expect(vi.mocked(queueInstruction).mock.calls.map((call) => call[1].split('\n').at(-1))).toEqual([
      'first',
      'second',
    ])
  })

  it('delivers to three workspaces at a time', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e']
    for (const id of ids) addWorkspace(id)
    startGroupMessageBatch({ requestId: group(2), workspaceIds: ids, content: 'hello' })
    getDb().exec("UPDATE workspaces SET status='executing'")
    await stopMessageQueue()
    let active = 0
    let most = 0
    vi.mocked(sendMessage).mockImplementation(async (_ws, _content, _session, beforeDispatch) => {
      most = Math.max(most, ++active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      beforeDispatch?.()
      active--
    })
    startMessageQueue()
    await vi.waitFor(() => expect(chat()).toHaveLength(5))
    expect(most).toBe(3)
  })

  it('shows what waits, and tells every client when it changes', async () => {
    const read = async (path: string) => (await workspaceMessagesRouter.request(path)).json()
    const broadcast = vi.spyOn(websocket, 'broadcastAll')
    const told = () =>
      broadcast.mock.calls.filter(([type]) => type === 'workspace:waiting-messages').map(([, payload]) => payload)
    await send({ content: 'first' })
    await send({ content: 'second' })
    expect(await read('/waiting')).toEqual({ ws: { count: 2, held: false } })
    expect(await read('/waiting/ws')).toEqual([
      { id: expect.any(String), createdAt: expect.any(String), content: 'first', held: false, source },
      expect.objectContaining({ content: 'second' }),
    ])
    expect(await read('/waiting/other')).toEqual([])
    expect(told().at(-1)).toEqual({ workspaceId: 'ws', count: 2, held: false })
    holdQueuedMessages('ws')
    await Promise.resolve()
    expect(told().at(-1)).toEqual({ workspaceId: 'ws', count: 2, held: true })
    expect((await read('/waiting/ws'))[0].held).toBe(true)
    releaseHeldMessages('ws')
    status('executing')
    await drainMessageQueue('ws')
    await Promise.resolve()
    expect(told().at(-1)).toEqual({ workspaceId: 'ws', count: 0, held: false })
    expect(await read('/waiting')).toEqual({})
    broadcast.mockRestore()
  })
})
