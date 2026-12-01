import { afterAll, beforeAll, expect, it } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import workspaces from '../server/routes/workspaces.js'
import { isWorkspaceDescendantOf } from '../server/services/workspace-family-service.js'

beforeAll(() => {
  const db = getDb()
  initSchema(db)
  db.exec(`INSERT INTO sprints VALUES ('s','Sprint',0,'now','now');
    INSERT INTO workspaces(id,name,source_branch,working_branch,project_path,created_at,updated_at,archived_at,sprint_id,parent_workspace_id)
    VALUES ('root','Workflow','main','workflow','/repo','now','now',NULL,NULL,NULL),
           ('run','Run','main','run','/repo','now','now','archived','s','root'),
           ('child','Sub-run','run','sub-run','/repo','now','now',NULL,NULL,'run'),
           ('other','Unrelated','main','other','/repo','now','now',NULL,NULL,NULL)`)
})
afterAll(closeDb)

function preview(body: unknown) {
  return workspaces.request('/family-preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

it('previews all generations once in descendant-first order, including archived workspaces', async () => {
  const response = await preview({ workspaceIds: ['run', 'root', 'run'] })
  expect(response.status).toBe(200)
  const { members } = await response.json()
  expect(members.map((member: { id: string }) => member.id)).toEqual(['child', 'run', 'root'])
  expect(members[1]).toEqual({
    id: 'run',
    name: 'Run',
    sourceBranch: 'main',
    workingBranch: 'run',
    archivedAt: 'archived',
    sprintId: 's',
    parentWorkspaceId: 'root',
  })
  expect((await (await preview({ workspaceIds: ['child', 'other'] })).json()).members).toHaveLength(2)
})

it('rejects a stale selection without returning a partial family', async () => {
  const response = await preview({ workspaceIds: ['root', 'missing'] })
  expect(response.status).toBe(404)
  expect(await response.json()).toHaveProperty('error')
})

it.each([{}, null, { workspaceIds: [] }, { workspaceIds: 'root' }, { workspaceIds: ['root', '  '] }])(
  'rejects invalid family selections',
  async (body) => {
    expect((await preview(body)).status).toBe(400)
  },
)

it('checks current ancestry even when only a grandparent link changed', () => {
  const db = getDb()
  expect(isWorkspaceDescendantOf('child', 'root')).toBe(true)
  expect(isWorkspaceDescendantOf('other', 'root')).toBe(false)
  db.exec('BEGIN')
  try {
    db.prepare("UPDATE workspaces SET parent_workspace_id = NULL WHERE id = 'run'").run()
    expect(isWorkspaceDescendantOf('child', 'root')).toBe(false)
    expect(isWorkspaceDescendantOf('child', 'run')).toBe(true)
  } finally {
    db.exec('ROLLBACK')
  }
})
