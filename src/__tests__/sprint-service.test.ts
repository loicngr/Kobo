import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import sprintRoutes from '../server/routes/sprints.js'
import workspaceRoutes from '../server/routes/workspaces.js'
import { _setSettingsPath, updateGlobalSettings } from '../server/services/settings-service.js'
import * as sprints from '../server/services/sprint-service.js'
import { archiveWorkspace, createWorkspace, getWorkspace } from '../server/services/workspace-service.js'
import { reserveWorkspaceLifecycle } from '../server/utils/workspace-lifecycle-guard.js'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-sprint-'))
  _setSettingsPath(path.join(dir, 'settings.json'))
  const file = path.join(dir, 'db.sqlite')
  const db = new Database(file)
  initSchema(db)
  db.close()
  getDb(file)
})
afterEach(() => {
  closeDb()
  fs.rmSync(dir, { recursive: true, force: true })
})
it('manages sprints atomically and protects assigned workspaces', async () => {
  const first = sprints.createSprint(' First ')
  const second = sprints.createSprint('Second')
  expect(first.name).toBe('First')
  expect(sprints.renameSprint(first.id, 'Renamed').name).toBe('Renamed')
  expect(() => sprints.createSprint(' '.repeat(3))).toThrow()
  expect(() => sprints.reorderSprints([first.id])).toThrow()
  expect(() => sprints.reorderSprints([first.id, 'unknown'])).toThrow()
  expect(() => sprints.reorderSprints([first.id, first.id])).toThrow()
  expect(sprints.listSprints().map((s) => s.id)).toEqual([first.id, second.id])
  expect(sprints.reorderSprints([second.id, first.id]).map((s) => s.id)).toEqual([second.id, first.id])
  const workspace = createWorkspace({
    name: 'test',
    projectPath: '/tmp/repo',
    sourceBranch: 'main',
    workingBranch: 'branch',
  })
  await sprints.assignSprint(workspace.id, first.id)
  getDb()
    .prepare('UPDATE workspaces SET archived_at = ?, worktree_purged_at = ? WHERE id = ?')
    .run('archived', 'purged', workspace.id)
  const guard = reserveWorkspaceLifecycle(workspace.id)
  expect(() => sprints.deleteSprint(first.id)).toThrow()
  guard.release()
  expect(sprints.deleteSprint(first.id)).toEqual([workspace.id])
  expect(getWorkspace(workspace.id)).toMatchObject({
    sprintId: null,
    archivedAt: 'archived',
    worktreePurgedAt: 'purged',
  })
  await expect(sprints.assignSprint(workspace.id, 'missing')).rejects.toThrow()
})

it('validates sprint routes and rejects partial reorders', async () => {
  const create = await sprintRoutes.request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'First' }),
  })
  expect(create.status).toBe(201)
  const { sprint } = await create.json()
  const invalid = await sprintRoutes.request('/reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [] }),
  })
  expect(invalid.status).toBe(400)
  expect((await (await sprintRoutes.request('/')).json()).sprints.map((item: { id: string }) => item.id)).toEqual([
    sprint.id,
  ])
  expect(
    (
      await sprintRoutes.request(`/${sprint.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'X', unexpected: true }),
      })
    ).status,
  ).toBe(400)
  expect((await sprintRoutes.request(`/${sprint.id}`, { method: 'DELETE' })).status).toBe(200)
})

it('blocks sprint operations while disabled and preserves the catalogue and deletion snapshots', async () => {
  const sprint = sprints.createSprint('Original')
  const input = { name: 'test', projectPath: dir, sourceBranch: 'main', workingBranch: 'branch' }
  const workspace = createWorkspace({ ...input, sprintId: sprint.id })
  updateGlobalSettings({ sprintsEnabled: false })
  const request = (method: string, body: unknown) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  for (const response of [
    await sprintRoutes.request('/'),
    await sprintRoutes.request('/', request('POST', { name: 'New' })),
    await sprintRoutes.request(`/${sprint.id}`, request('PATCH', { name: 'Changed' })),
    await sprintRoutes.request('/reorder', request('POST', { ids: [sprint.id] })),
    await sprintRoutes.request(`/${sprint.id}`, { method: 'DELETE' }),
    await workspaceRoutes.request(`/${workspace.id}/sprint`, request('PATCH', { sprintId: sprint.id })),
    await workspaceRoutes.request(`/${workspace.id}/sprint`, request('PATCH', { sprintId: null })),
    await workspaceRoutes.request('/', request('POST', { sprintId: sprint.id })),
  ]) {
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/sprints are disabled/i) })
  }
  expect(() => createWorkspace({ ...input, sprintId: sprint.id })).toThrow(/sprints are disabled/i)
  expect(createWorkspace({ ...input, workingBranch: 'other', sprintId: null }).sprintId).toBeNull()
  expect(createWorkspace({ ...input, workingBranch: 'another' }).sprintId).toBeNull()
  const { id, archivedAt } = archiveWorkspace(workspace.id)
  expect(await (await workspaceRoutes.request('/archived')).json()).toMatchObject([
    { id, archivedAt, sprintId: sprint.id },
  ])
  updateGlobalSettings({ sprintsEnabled: true })
  expect(await (await sprintRoutes.request('/')).json()).toEqual({ sprints: [sprint] })
  expect((await sprints.assignSprint(workspace.id, null)).sprintId).toBeNull()
})
