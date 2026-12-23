import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/services/websocket-service.js', () => ({ emit: vi.fn() }))
vi.mock('../server/services/workspace-service.js', () => ({ getWorkspace: vi.fn() }))
vi.mock('../server/services/agent/orchestrator.js', () => ({ isShuttingDown: vi.fn(() => false) }))

import { isShuttingDown } from '../server/services/agent/orchestrator.js'
import { blocksToText, readTicketGroup } from '../server/services/notion-service.js'
import {
  buildGroupMasterContext,
  buildGroupTicketContext,
  groupTicketBranch,
  launchGroupTickets,
  parseGroupTickets,
} from '../server/services/ticket-group-launch-service.js'
import { acquireUpdateMaintenance, releaseUpdateMaintenance } from '../server/services/update-maintenance-service.js'
import { emit } from '../server/services/websocket-service.js'
import { getWorkspace } from '../server/services/workspace-service.js'
import { reserveWorkspaceLifecycle } from '../server/utils/workspace-lifecycle-guard.js'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const uuid = (n: number) => hex(n).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
const url = (n: number) => `https://www.notion.so/Ticket-${hex(n)}`
const tickets = [
  { url: url(1), title: 'TK-1 | [Back] Première étape' },
  { url: url(2), title: 'TK-2 | Second' },
]
const group = { title: 'My group', ticketId: '', status: '', goal: '', todos: [], gherkinFeatures: [], content: 'Why' }

beforeEach(() => vi.clearAllMocks())

describe('readTicketGroup', () => {
  const ticketPage = (id: string, statusId: string, extra = {}) => ({
    object: 'page',
    url: `https://www.notion.so/${id.replace(/-/g, '')}`,
    parent: { data_source_id: 'tickets-schema' },
    properties: {
      Nom: { type: 'title', title: [{ plain_text: `Ticket ${id.slice(-1)}` }] },
      Statut: { type: 'status', status: { id: statusId, name: statusId } },
    },
    ...extra,
  })
  const epicPage = {
    object: 'page',
    properties: {
      Nom: { type: 'title', title: [{ plain_text: 'My group' }] },
      Ticket: { id: 'a', type: 'relation', relation: [{ id: uuid(1) }], has_more: true },
      TicketV2: { id: 'b', type: 'relation', relation: [{ id: uuid(2) }, { id: uuid(3) }], has_more: false },
      Orientation: { id: 'c', type: 'relation', relation: [{ id: uuid(9) }], has_more: false },
    },
  }
  const call = vi.fn(async (tool: string, args: object): Promise<unknown> => {
    const input = args as Record<string, string>
    if (tool === 'API-retrieve-a-data-source')
      return {
        properties: {
          Statut: {
            status: {
              groups: [
                { name: 'To-do', option_ids: ['todo'] },
                { name: 'Complete', option_ids: ['ok'] },
              ],
            },
          },
        },
      }
    if (tool === 'API-retrieve-a-page-property')
      return input.start_cursor
        ? { results: [{ relation: { id: uuid(2) } }], has_more: false }
        : { results: [{ relation: { id: uuid(1) } }], has_more: true, next_cursor: 'next' }
    if (input.page_id === uuid(100)) return epicPage
    if (input.page_id === uuid(1)) return ticketPage(uuid(1), 'ok')
    if (input.page_id === uuid(2)) return ticketPage(uuid(2), 'todo')
    return { status: 404, object: 'error', code: 'object_not_found' }
  })

  it('merges the selected relations across pages and flags completed tickets', async () => {
    const result = await readTicketGroup(call, url(100), ['Ticket', 'TicketV2'])
    expect(result.title).toBe('My group')
    expect(result.relations.map((relation) => relation.name)).toEqual(['Ticket', 'TicketV2', 'Orientation'])
    expect(result.tickets.map(({ title, done }) => ({ title, done }))).toEqual([
      { title: 'Ticket 1', done: true },
      { title: 'Ticket 2', done: false },
    ])
    // Ticket 3 is not shared with the integration: reported, not silently dropped.
    expect(result.unreadable).toBe(1)
  })

  it('lists the relations without reading any ticket when none is selected', async () => {
    const result = await readTicketGroup(call, url(100), [])
    expect(result.relations).toHaveLength(3)
    expect(result.tickets).toEqual([])
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('fails when the transport dies instead of reporting every ticket as unreadable', async () => {
    const dying = async (tool: string, args: object) => {
      if ((args as { page_id?: string }).page_id === uuid(100)) return epicPage
      throw new Error(`callMcpTool('${tool}') timed out after 30s`)
    }
    await expect(readTicketGroup(dying, url(100), ['TicketV2'])).rejects.toThrow('timed out')
  })

  it('fails instead of losing a ticket Notion refused to serve for now', async () => {
    const limited = async (tool: string, args: object) =>
      (args as { page_id?: string }).page_id === uuid(2)
        ? { status: 429, object: 'error', code: 'rate_limited' }
        : call(tool, args)
    await expect(readTicketGroup(limited, url(100), ['TicketV2'])).rejects.toThrow('rate_limited')
  })

  it('returns the relations it applied, ignoring outer spaces in saved names', async () => {
    const result = await readTicketGroup(call, url(100), ['TicketV2 ', 'Unknown'])
    expect(result.selected).toEqual(['TicketV2'])
    expect(result.tickets).toHaveLength(1)
  })

  it('keeps the text of top-level blocks', () => {
    const rich = (text: string) => ({ rich_text: [{ plain_text: text }] })
    expect(
      blocksToText([
        { type: 'heading_2', heading_2: rich('Goal') },
        { type: 'paragraph', paragraph: rich('') },
        { type: 'bulleted_list_item', bulleted_list_item: rich('one') },
        { type: 'child_database', child_database: { title: 'x' } },
      ]),
    ).toBe('## Goal\n- one')
  })
})

describe('ticket group launch', () => {
  it('validates tickets', () => {
    expect(parseGroupTickets(tickets)).toEqual(tickets)
    expect(() => parseGroupTickets([])).toThrow('non-empty')
    expect(() => parseGroupTickets([{ url: 'https://example.com', title: 'x' }])).toThrow('Notion URL')
    expect(() => parseGroupTickets([tickets[0], { ...tickets[0] }])).toThrow('Duplicate')
    expect(() => parseGroupTickets([{ url: url(1), title: ' ' }])).toThrow('url and a title')
  })

  it('names branches after the ticket, with the prefix of the group branch', () => {
    expect(groupTicketBranch(tickets[0].title, 'fix/my-group')).toBe('fix/TK-1--back-premiere-etape')
    expect(groupTicketBranch('Sans numéro', 'feature/x')).toBe('feature/sans-numero')
    expect(groupTicketBranch('***', 'feature/x')).toBe('feature/task')
  })

  it('gives the master and the sub-workspaces the group and their role', () => {
    const master = buildGroupMasterContext(group, url(100), tickets)
    expect(master).toContain('master workspace')
    expect(master).toContain('Why')
    for (const ticket of tickets) expect(master).toContain(ticket.title)
    const child = buildGroupTicketContext(group, url(100), tickets, tickets[1], { id: 'm1', name: 'Master' })
    expect(child).toContain('workspace ID m1')
    expect(child).toContain(`${tickets[1].url} (this one)`)
    expect(child).not.toContain(`${tickets[0].url} (this one)`)
  })

  it('creates tickets in order, continues after a failure and blocks updates meanwhile', async () => {
    vi.mocked(getWorkspace).mockReturnValue({ archivedAt: null } as never)
    const order: string[] = []
    await launchGroupTickets({
      master: { id: 'm1', name: 'Master' },
      tickets,
      create: async (ticket) => {
        order.push(ticket.title)
        expect(acquireUpdateMaintenance('update', () => true)).toBe('busy')
        return order.length === 1
          ? Response.json({ error: 'no branch' }, { status: 422 })
          : Response.json({ status: 'brainstorming' }, { status: 201 })
      },
    })
    expect(order).toEqual(tickets.map((ticket) => ticket.title))
    const output = vi.mocked(emit).mock.calls.map(([, , payload]) => (payload as { text: string }).text)
    expect(output[1]).toContain('FAILED: no branch')
    expect(output.at(-1)).toContain('1/2')
    expect(acquireUpdateMaintenance('update', () => true)).toBe('acquired')
    releaseUpdateMaintenance('update')
  })

  it('waits while the master is busy, even when it becomes busy during a creation', async () => {
    vi.mocked(getWorkspace).mockReturnValue({ archivedAt: null } as never)
    let reservation = reserveWorkspaceLifecycle('m1')
    const create = vi.fn(async () => Response.json({}, { status: 201 }))
    create.mockImplementationOnce(async () => {
      reservation = reserveWorkspaceLifecycle('m1')
      return Response.json({ error: 'Parent workspace is unavailable' }, { status: 409 })
    })
    const launch = launchGroupTickets({ master: { id: 'm1', name: 'Master' }, tickets: [tickets[0]], create })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(create).not.toHaveBeenCalled()
    reservation.release()
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 5))
    reservation.release()
    await launch
    expect(create).toHaveBeenCalledTimes(2)
    expect(vi.mocked(emit).mock.calls.some(([, , payload]) => JSON.stringify(payload).includes('FAILED'))).toBe(false)
  })

  it('stops creating workspaces once Kōbō shuts down and names what is missing', async () => {
    vi.mocked(getWorkspace).mockReturnValue({ archivedAt: null } as never)
    vi.mocked(isShuttingDown).mockReturnValueOnce(false).mockReturnValueOnce(true)
    const create = vi.fn(async () => Response.json({}, { status: 201 }))
    await launchGroupTickets({ master: { id: 'm1', name: 'Master' }, tickets, create })
    expect(create).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(emit).mock.calls.at(-1))).toContain('TK-2 | Second')
  })

  it('stops when the master is archived or deleted', async () => {
    const create = vi.fn(async () => Response.json({}, { status: 201 }))
    const master = { id: 'm1', name: 'Master' }
    vi.mocked(getWorkspace)
      .mockReturnValueOnce({ archivedAt: null } as never)
      .mockReturnValueOnce(null)
    await launchGroupTickets({ master, tickets, create })
    expect(create).toHaveBeenCalledTimes(1)
    vi.mocked(getWorkspace).mockReturnValueOnce({ archivedAt: '2026-01-01' } as never)
    await launchGroupTickets({ master, tickets, create })
    expect(create).toHaveBeenCalledTimes(1)
  })
})
