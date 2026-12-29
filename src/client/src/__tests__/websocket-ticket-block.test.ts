import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('quasar', () => ({ Notify: { create: vi.fn() } }))
vi.mock('src/utils/notifications', () => ({ notify: vi.fn() }))

import { Notify } from 'quasar'
import { useWaitingMessagesStore } from '../stores/waiting-messages'
import { useWebSocketStore } from '../stores/websocket'
import { useWorkspaceStore, type Workspace } from '../stores/workspace'

const ticketBlock = { tickets: [{ url: 'u1', title: 'TK-1 | First', merged: false }], effort: null, runSetup: true }
const send = (payload: object) =>
  useWebSocketStore()._routeMessage({
    type: 'workspace:ticket-block',
    payload: { workspaceId: 'w2', workspaceName: 'TK-2 | Second', status: 'idle', ticketBlock, ...payload },
  } as never)

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([])),
  )
  useWorkspaceStore().workspaces = [{ id: 'w2', name: 'TK-2 | Second', status: 'idle', ticketBlock } as Workspace]
})

it('follows the tickets a workspace waits for without a word', () => {
  send({ status: 'extracting', ticketBlock: null })
  expect(useWorkspaceStore().workspaces[0]).toMatchObject({ status: 'extracting', ticketBlock: null })
  expect(Notify.create).not.toHaveBeenCalled()
})

it('counts the messages a workspace cannot receive yet, on every screen', () => {
  useWebSocketStore()._routeMessage({
    type: 'workspace:waiting-messages',
    payload: { workspaceId: 'w2', count: 2, held: false },
  } as never)
  expect(useWaitingMessagesStore().waiting).toEqual({ w2: { count: 2, held: false } })
})

it('warns when a pull request it depends on is closed without being merged', () => {
  send({ closedTicket: 'TK-1 | First' })
  expect(vi.mocked(Notify.create).mock.calls[0]?.[0]).toMatchObject({
    type: 'warning',
    message: expect.stringMatching(/TK-1.*TK-2 \| Second/),
    timeout: 0,
  })
})
