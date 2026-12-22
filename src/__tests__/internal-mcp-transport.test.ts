import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { runMigrations } from '../server/db/migrations.js'
import internalMcp from '../server/routes/internal-mcp.js'
import * as agent from '../server/services/agent/orchestrator.js'
import {
  createInternalMcpCapability,
  revokeInternalMcpCapability,
} from '../server/services/internal-mcp-capability-service.js'
import { createProgressCapability } from '../server/services/progress-bar-runtime.js'
import { _setSettingsPath, updateGlobalSettings } from '../server/services/settings-service.js'
import { createSprint } from '../server/services/sprint-service.js'
import { createIdleSession } from '../server/services/workspace-service.js'

let directory: string
const app = new Hono().route('/api/internal-mcp', internalMcp)
beforeEach(() => {
  closeDb()
  directory = mkdtempSync(join(tmpdir(), 'kobo-managed-security-'))
  _setSettingsPath(join(directory, 'settings.json'))
  runMigrations(getDb(join(directory, 'test.db')))
  getDb()
    .prepare(
      "INSERT INTO workspaces(id,name,project_path,source_branch,working_branch,created_at,updated_at) VALUES ('own','own','/tmp','main','feature',datetime('now'),datetime('now'))",
    )
    .run()
})
afterEach(() => {
  closeDb()
  rmSync(directory, { recursive: true, force: true })
})

it.each([true, false])(
  'enforces backend permissions and revocation through real stdio (readOnly=%s)',
  async (readOnly) => {
    const sprint = createSprint('Sprint')
    getDb().prepare("UPDATE workspaces SET sprint_id = ? WHERE id = 'own'").run(sprint.id)
    getDb()
      .prepare(
        "INSERT INTO workspaces(id,name,project_path,source_branch,working_branch,created_at,updated_at) VALUES ('other','other','/tmp','main','other',datetime('now'),datetime('now'))",
      )
      .run()
    const session = createIdleSession('own')
    const progress = createProgressCapability('own', session.id)
    const cap = createInternalMcpCapability({
      workspaceId: 'own',
      sessionId: session.id,
      readOnly,
      restricted: readOnly,
      env: { KOBO_PROGRESS_SESSION_TOKEN: progress.token },
    })
    const listener = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    if (!listener.listening) await new Promise<void>((resolve) => listener.once('listening', resolve))
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('Missing listener')
    const client = new Client({ name: 'managed-security-test', version: '1' })
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['--import', 'tsx', 'src/mcp-server/kobo-tasks-server.ts'],
          env: {
            PATH: process.env.PATH ?? '',
            KOBO_WORKSPACE_ID: 'own',
            KOBO_MCP_SESSION_TOKEN: cap.token,
            KOBO_BACKEND_URL: `http://127.0.0.1:${address.port}`,
          },
          stderr: 'pipe',
        }),
      )
      const tools = (await client.listTools()).tools
      const names = tools.map((tool) => tool.name)
      expect(tools.find((tool) => tool.name === 'list_workspaces')?.inputSchema.properties?.sprint_id).toMatchObject({
        type: 'string',
      })
      if (!readOnly)
        expect(tools.find((tool) => tool.name === 'log_thought')?.inputSchema.properties).not.toHaveProperty(
          'sprint_id',
        )
      const filtered = await client.callTool({ name: 'list_workspaces', arguments: { sprint_id: sprint.id } })
      expect(JSON.parse((filtered.content as { text: string }[])[0].text)).toEqual([
        expect.objectContaining({ id: 'own', sprintId: sprint.id }),
      ])
      expect(names.filter((name) => name === 'set_workspace_status')).toHaveLength(readOnly ? 0 : 1)
      const changed = await client.callTool({ name: 'set_workspace_status', arguments: { status: 'brainstorming' } })
      expect(changed.isError === true).toBe(readOnly)
      if (!readOnly) {
        const rejected = await client.callTool({
          name: 'schedule_wakeup',
          arguments: { delaySeconds: 60, prompt: 'x'.repeat(100_001) },
        })
        expect(rejected.isError).toBe(true)
        expect(JSON.stringify(rejected.content)).toContain('100000')
        expect(getDb().prepare('SELECT 1 FROM pending_wakeups').get()).toBeUndefined()
        expect(tools.find((tool) => tool.name === 'schedule_wakeup')?.inputSchema.properties?.prompt).toMatchObject({
          maxLength: 100_000,
        })
        expect(getDb().prepare("SELECT status FROM workspaces WHERE id='own'").get()).toEqual({
          status: 'brainstorming',
        })
        expect(
          (
            await client.callTool({
              name: 'set_workspace_status',
              arguments: { workspace_id: 'other', status: 'error' },
            })
          ).isError,
        ).toBe(true)
        expect(
          (
            await client.callTool({
              name: 'set_workspace_status',
              arguments: { status: 'compacting' },
            })
          ).isError,
        ).toBe(true)
      }
      expect(names).toContain('list_sprints')
      expect(names).toContain('get_workspace_sprint')
      expect(names.includes('assign_workspace_sprint')).toBe(!readOnly)
      for (const name of ['create_sprint', 'rename_sprint', 'reorder_sprints', 'delete_sprint'])
        expect(names.includes(name)).toBe(!readOnly)
      const list = await client.callTool({ name: 'list_sprints', arguments: {} })
      expect(JSON.parse((list.content as { text: string }[])[0].text)).toEqual({
        sprints: [{ id: sprint.id, name: sprint.name }],
      })
      const assigned = await client.callTool({ name: 'assign_workspace_sprint', arguments: { sprint_id: sprint.id } })
      expect(assigned.isError === true).toBe(readOnly)
      expect(
        (
          await client.callTool({
            name: 'assign_workspace_sprint',
            arguments: { workspace_id: 'other', sprint_id: sprint.id },
          })
        ).isError,
      ).toBe(true)
      const createdSprint = await client.callTool({ name: 'create_sprint', arguments: { name: 'New sprint' } })
      expect(createdSprint.isError === true).toBe(readOnly)
      const createdSprintId = readOnly
        ? sprint.id
        : JSON.parse((createdSprint.content as { text: string }[])[0].text).sprint.id
      for (const [name, args] of [
        ['rename_sprint', { sprint_id: createdSprintId, name: 'Renamed' }],
        ['reorder_sprints', { ids: readOnly ? [sprint.id] : [createdSprintId, sprint.id] }],
        ['delete_sprint', { sprint_id: createdSprintId }],
      ] as const) {
        const result = await client.callTool({ name, arguments: args })
        expect(result.isError === true).toBe(readOnly)
      }
      expect(getDb().prepare('SELECT name FROM sprints ORDER BY sort_order').all()).toEqual([{ name: 'Sprint' }])
      updateGlobalSettings({ sprintsEnabled: false, agentWorkspaceLifecycleEnabled: true })
      const disabled = (await client.listTools()).tools
      expect(disabled.some((tool) => tool.name.includes('sprint'))).toBe(false)
      for (const name of readOnly ? ['list_workspaces'] : ['list_workspaces', 'create_workspace'])
        expect(disabled.find((tool) => tool.name === name)?.inputSchema.properties).not.toHaveProperty('sprint_id')
      for (const [name, args] of [
        ['list_sprints', {}],
        ['get_workspace_sprint', {}],
        ['assign_workspace_sprint', { sprint_id: null }],
        ['delete_sprint', { sprint_id: sprint.id }],
        ['list_workspaces', { sprint_id: sprint.id }],
      ] as const)
        expect((await client.callTool({ name, arguments: args })).isError).toBe(true)
      expect((await client.callTool({ name: 'list_workspaces', arguments: {} })).isError).not.toBe(true)
      updateGlobalSettings({ sprintsEnabled: true, agentWorkspaceLifecycleEnabled: false })
      expect((await client.listTools()).tools).toEqual(tools)
      const restored = await client.callTool({ name: 'get_workspace_sprint', arguments: {} })
      expect(JSON.parse((restored.content as { text: string }[])[0].text)).toMatchObject({ sprintId: sprint.id })
      expect(names.includes('create_task')).toBe(!readOnly)
      expect(names).toContain('list_tasks')
      const created = await client.callTool({
        name: 'create_task',
        arguments: { title: 'Synthetic permission regression' },
      })
      expect(created.isError === true).toBe(readOnly)
      expect(getDb().prepare('SELECT count(*) n FROM tasks').get()).toEqual({ n: readOnly ? 0 : 1 })
      const bar = await client.callTool({
        name: 'create_progress_bar',
        arguments: { activity_key: 'audit', label: 'Synthetic check' },
      })
      expect(bar.isError).not.toBe(true)
      revokeInternalMcpCapability(cap.token)
      expect((await client.callTool({ name: 'create_task', arguments: { title: 'After stop' } })).isError).toBe(true)
      expect((await client.callTool({ name: 'list_tasks', arguments: {} })).isError).toBe(true)
      expect((await client.callTool({ name: 'list_sprints', arguments: {} })).isError).toBe(true)
      expect(
        (
          await client.callTool({
            name: 'create_progress_bar',
            arguments: { activity_key: 'late', label: 'After stop' },
          })
        ).isError,
      ).toBe(true)
      expect(getDb().prepare('SELECT count(*) n FROM tasks').get()).toEqual({ n: readOnly ? 0 : 1 })
      expect(getDb().prepare('SELECT count(*) n FROM session_progress_bars').get()).toEqual({ n: 1 })
    } finally {
      revokeInternalMcpCapability(cap.token)
      await client.close()
      await new Promise<void>((resolve) => listener.close(() => resolve()))
    }
  },
  15000,
)

it('rejects caller supplied flags, targets and missing capabilities', async () => {
  const cap = createInternalMcpCapability({
    workspaceId: 'own',
    sessionId: 'session',
    readOnly: true,
    restricted: true,
  })
  const response = await app.request('/api/internal-mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Kobo-Mcp-Session': cap.token },
    body: JSON.stringify({
      method: 'call',
      name: 'create_task',
      arguments: { title: 'No', readOnly: false, workspace_id: 'other' },
    }),
  })
  expect(response.status).toBe(403)
  expect(
    (await app.request('/api/internal-mcp', { method: 'POST', body: JSON.stringify({ method: 'list' }) })).status,
  ).toBe(403)
  revokeInternalMcpCapability(cap.token)
})

it('rechecks launch revocation after receiving a request body', async () => {
  const cap = createInternalMcpCapability({
    workspaceId: 'own',
    sessionId: 'session',
    readOnly: false,
    restricted: false,
  })
  let bodyStarted!: () => void
  const reading = new Promise<void>((resolve) => {
    bodyStarted = resolve
  })
  let finishBody!: () => void
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        finishBody = () => {
          controller.enqueue(
            new TextEncoder().encode(
              JSON.stringify({ method: 'call', name: 'create_task', arguments: { title: 'Too late' } }),
            ),
          )
          controller.close()
        }
      },
      pull() {
        bodyStarted()
      },
    },
    { highWaterMark: 0 },
  )
  const pending = app.fetch(
    new Request('http://localhost/api/internal-mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Kobo-Mcp-Session': cap.token },
      body,
      duplex: 'half',
    } as RequestInit),
  )
  await reading
  revokeInternalMcpCapability(cap.token)
  finishBody()
  expect((await pending).status).toBe(403)
  expect(getDb().prepare('SELECT count(*) n FROM tasks').get()).toEqual({ n: 0 })
})

it('rejects invalid capabilities before consuming a large or slow body', async () => {
  let consumed = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        consumed = true
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const response = await app.fetch(
    new Request('http://localhost/api/internal-mcp', {
      method: 'POST',
      headers: { 'X-Kobo-Mcp-Session': 'invalid' },
      body,
      duplex: 'half',
    } as RequestInit),
  )
  expect(response.status).toBe(403)
  expect(consumed).toBe(false)
})

it('treats search query text as data rather than a request path', async () => {
  const cap = createInternalMcpCapability({
    workspaceId: 'own',
    sessionId: 'session',
    readOnly: true,
    restricted: true,
  })
  try {
    const response = await app.request('/api/internal-mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Kobo-Mcp-Session': cap.token },
      body: JSON.stringify({ method: 'call', name: 'search_codebase', arguments: { query: '../src' } }),
    })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.isError).not.toBe(true)
    expect(JSON.parse(result.content[0].text)).toMatchObject({ query: '../src', results: [] })
  } finally {
    revokeInternalMcpCapability(cap.token)
  }
})

it('lists workspace lifecycle tools to a writable launch only while the agent switch is on', async () => {
  const covered = [
    'create_workspace',
    'delete_workspace',
    'archive_workspace',
    'unarchive_workspace',
    'purge_workspace_worktree',
    'restore_workspace',
  ]
  const cap = createInternalMcpCapability({
    workspaceId: 'own',
    sessionId: 'session',
    readOnly: false,
    restricted: false,
  })
  const list = async () => {
    const response = await app.request('/api/internal-mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Kobo-Mcp-Session': cap.token },
      body: JSON.stringify({ method: 'list' }),
    })
    return ((await response.json()) as { tools: { name: string }[] }).tools.map((tool) => tool.name)
  }
  const off = await list()
  for (const name of covered) expect(off).not.toContain(name)
  expect(off).toContain('add_workspace_tags')
  updateGlobalSettings({ agentWorkspaceLifecycleEnabled: true })
  const on = await list()
  for (const name of covered) expect(on).toContain(name)
  revokeInternalMcpCapability(cap.token)
})

it('lets two managed siblings discover each other and reply to their authenticated sender over stdio', async () => {
  const insert =
    getDb().prepare(`INSERT INTO workspaces(id,name,parent_workspace_id,project_path,source_branch,working_branch,created_at,updated_at)
    VALUES (?,?,?,'/tmp','main','run',datetime('now'),datetime('now'))`)
  insert.run('first', 'A', 'own')
  insert.run('second', 'B', 'own')
  insert.run('outsider', 'Unrelated', null)
  const listener = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
  if (!listener.listening) await new Promise<void>((resolve) => listener.once('listening', resolve))
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('Missing listener')
  const delivery = vi
    .spyOn(agent, 'sendMessage')
    .mockImplementation(async (_id, _text, _session, dispatch) => dispatch?.())
  const clients: Client[] = []
  const tokens: string[] = []
  async function connect(workspaceId: string, readOnly = false) {
    const cap = createInternalMcpCapability({
      workspaceId,
      sessionId: createIdleSession(workspaceId).id,
      readOnly,
      restricted: readOnly,
    })
    const client = new Client({ name: 'same-sdk-name', version: '1' })
    clients.push(client)
    tokens.push(cap.token)
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', 'src/mcp-server/kobo-tasks-server.ts'],
        env: {
          PATH: process.env.PATH ?? '',
          KOBO_WORKSPACE_ID: workspaceId,
          KOBO_MCP_SESSION_TOKEN: cap.token,
          KOBO_BACKEND_URL: backendUrl,
        },
        stderr: 'pipe',
      }),
    )
    return client
  }
  const backendUrl = `http://127.0.0.1:${address.port}`
  const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args })
  async function read(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await call(client, name, args)
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
    return JSON.parse((result.content as { text: string }[])[0].text)
  }
  try {
    const [first, second, plan] = await Promise.all([connect('first'), connect('second'), connect('first', true)])
    const info = await read(first, 'get_workspace_info')
    expect(info).toMatchObject({ id: 'first', parentWorkspaceId: 'own' })
    const family = await read(plan, 'list_workspaces', { parent_workspace_id: info.parentWorkspaceId })
    expect(family.map((ws: { id: string }) => ws.id).sort()).toEqual(['first', 'second'])
    expect((await call(first, 'list_workspaces', { parent_workspace_id: 'p'.repeat(201) })).isError).toBe(true)
    const target = family.find((ws: { id: string }) => ws.id !== info.id).id
    const args = { workspace_id: target, content: 'Please check the result.', idempotency_key: 'ask-once' }
    expect((await call(plan, 'send_workspace_message', args)).isError).toBe(true)
    expect((await call(first, 'send_workspace_message', { ...args, workspace_id: info.id })).isError).toBe(true)
    expect(
      (await call(first, 'send_workspace_message', { ...args, source: { workspaceId: 'outsider' } })).isError,
    ).toBe(true)
    expect(await read(first, 'send_workspace_message', args)).toMatchObject({ accepted: true })
    expect(await read(first, 'send_workspace_message', args)).toMatchObject({ replayed: true })
    const received = await read(second, 'read_workspace_messages', { workspace_id: target })
    expect(received.messages).toEqual([
      expect.objectContaining({
        text: args.content,
        source: expect.objectContaining({ kind: 'mcp', workspaceId: 'first' }),
      }),
    ])
    const replyTo = received.messages[0].source.workspaceId
    expect(
      await read(second, 'send_workspace_message', { workspace_id: replyTo, content: 'Confirmed.' }),
    ).toMatchObject({ accepted: true })
    const reply = await read(first, 'read_workspace_messages', { workspace_id: info.id })
    expect(reply.messages).toEqual([
      expect.objectContaining({ text: 'Confirmed.', source: expect.objectContaining({ workspaceId: target }) }),
    ])
    expect(delivery.mock.calls.map(([id, prompt]) => [id, prompt])).toEqual([
      ['second', '[Kōbō sender workspace: first]\n\nPlease check the result.'],
      ['first', '[Kōbō sender workspace: second]\n\nConfirmed.'],
    ])

    // Both direct delivery and queued auto-loop delivery must carry the authenticated reply address.
    getDb().prepare("UPDATE workspaces SET auto_loop=1 WHERE id='own'").run()
    const busy = vi.spyOn(agent, 'hasController').mockReturnValue(true)
    try {
      const group = { request_id: 'sibling-group', workspace_ids: ['second', 'own'], content: 'Shared update.' }
      await read(first, 'send_workspace_group_message', group)
      await vi.waitFor(async () => {
        const result = await read(first, 'get_workspace_group_message', { request_id: group.request_id })
        expect(result.recipients.map((r: { state: string }) => r.state).sort()).toEqual(['queued', 'sent'])
      })
      for (const id of group.workspace_ids) {
        const history = await read(second, 'read_workspace_messages', { workspace_id: id })
        expect(history.messages).toContainEqual(
          expect.objectContaining({
            text: group.content,
            source: expect.objectContaining({ workspaceId: info.id }),
          }),
        )
      }
      expect(delivery.mock.calls.map(([id, prompt]) => [id, prompt])).toContainEqual([
        'second',
        '[Kōbō sender workspace: first]\n\nShared update.',
      ])
    } finally {
      busy.mockRestore()
    }
  } finally {
    delivery.mockRestore()
    for (const token of tokens) revokeInternalMcpCapability(token)
    await Promise.all(clients.map((client) => client.close()))
    await new Promise<void>((resolve) => listener.close(() => resolve()))
  }
}, 15_000)
