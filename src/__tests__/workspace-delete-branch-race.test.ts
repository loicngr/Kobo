import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDb } from '../server/db/index.js'
import routes from '../server/routes/workspaces.js'
import { _setSettingsPath } from '../server/services/settings-service.js'
import { executeWorkspaceLifecycleTool } from '../server/services/workspace-lifecycle-mcp-service.js'
import { createWorkspace, getWorkspace } from '../server/services/workspace-service.js'
import { isWorkspaceLifecycleBusy } from '../server/utils/workspace-lifecycle-guard.js'
import { resetDb } from './helpers/reset-db.js'

const gate = vi.hoisted(() => ({
  reached: () => {},
  stop: Promise.resolve(),
}))
vi.mock('../server/services/agent/orchestrator.js', async (original) => ({
  ...(await original()),
  stopAgentAndWait: async () => {
    gate.reached()
    await gate.stop
    return 'not-running'
  },
}))
let tmpDir: string
beforeEach(async () => {
  ;({ tmpDir } = await resetDb())
  _setSettingsPath(path.join(tmpDir, 'settings.json'))
})
afterEach(() => {
  closeDb()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

it.each(['rename-branch', 'resync-branch'])(
  'rejects %s while a confirmed deletion waits for agent closure',
  async (operation) => {
    const repo = path.join(tmpDir, 'repo')
    fs.mkdirSync(repo)
    const git = (args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' })
    git(['init', '-b', 'main'])
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init'])
    const tree = path.join(repo, '.worktrees', 'feature', 'original')
    git(['worktree', 'add', '-b', 'feature/original', tree])
    const workspace = createWorkspace({
      name: 'race fixture',
      projectPath: repo,
      sourceBranch: 'main',
      workingBranch: 'feature/original',
      worktreePath: tree,
    })
    let release!: () => void
    gate.stop = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      gate.reached = resolve
    })
    const dispatch = async (url: string, init: RequestInit) =>
      routes.request(`http://local${url.slice('/api/workspaces'.length)}`, init)
    const deletion = executeWorkspaceLifecycleTool(
      'delete_workspace',
      {
        workspace_id: workspace.id,
        confirm_delete: true,
        confirmation_branch: 'feature/original',
      },
      dispatch,
    )
    await waiting
    try {
      expect(isWorkspaceLifecycleBusy(workspace.id)).toBe(true)
      const response = await routes.request(`http://local/${workspace.id}/${operation}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newName: 'feature/replaced' }),
      })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'workspace-busy' })
      expect(getWorkspace(workspace.id)?.workingBranch).toBe('feature/original')
      expect(fs.existsSync(tree)).toBe(true)
    } finally {
      release()
      await deletion
    }
    expect(getWorkspace(workspace.id)).toBeNull()
    expect(fs.existsSync(tree)).toBe(false)
    expect(isWorkspaceLifecycleBusy(workspace.id)).toBe(false)
  },
)

function familyFixture(name: string, parentWorkspaceId?: string) {
  return createWorkspace({
    name,
    projectPath: tmpDir,
    sourceBranch: 'main',
    workingBranch: name,
    worktreePath: path.join(tmpDir, name),
    worktreeOwned: false,
    parentWorkspaceId,
  })
}

it.each(['archive', 'delete'])('rejects a detached descendant before a confirmed %s', async (action) => {
  const root = familyFixture('root')
  const middle = familyFixture('middle', root.id)
  const parent = familyFixture('parent', middle.id)
  const child = familyFixture('child', parent.id)
  const remove = await routes.request(`/${middle.id}`, {
    method: 'DELETE',
    body: JSON.stringify({ confirmParentOnly: true }),
  })
  expect(remove.status).toBe(204)
  expect(getWorkspace(child.id)?.parentWorkspaceId).toBe(parent.id)
  const result = await routes.request(`/${child.id}${action === 'archive' ? '/archive' : ''}`, {
    method: action === 'archive' ? 'POST' : 'DELETE',
    body: JSON.stringify({ family: { ancestors: [parent.id, middle.id, root.id], children: [] } }),
  })
  expect(result.status).toBe(409)
  expect(getWorkspace(child.id)?.archivedAt).toBeNull()
})

it('pins the confirmed lineage until a descendant finishes stopping', async () => {
  const root = familyFixture('root')
  const parent = familyFixture('parent', root.id)
  const child = familyFixture('child', parent.id)
  let release!: () => void
  gate.stop = new Promise((resolve) => {
    release = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    gate.reached = resolve
  })
  const deletion = routes.request(`/${child.id}`, {
    method: 'DELETE',
    body: JSON.stringify({ family: { ancestors: [parent.id, root.id], children: [] } }),
  })
  await waiting
  try {
    expect(isWorkspaceLifecycleBusy(root.id)).toBe(true)
    const concurrent = await routes.request(`/${root.id}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirmParentOnly: true }),
    })
    expect(concurrent.status).toBe(409)
    expect(getWorkspace(parent.id)?.parentWorkspaceId).toBe(root.id)
  } finally {
    release()
    await deletion
  }
  expect(isWorkspaceLifecycleBusy(root.id)).toBe(false)
})

it.each(['archive_workspace', 'delete_workspace'])('checks for newly arrived children at %s dispatch', async (name) => {
  const parent = familyFixture('parent')
  const dispatch = async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') familyFixture('late-child', parent.id)
    return routes.request(url.slice('/api/workspaces'.length), init)
  }
  const args =
    name === 'archive_workspace'
      ? { workspace_id: parent.id }
      : {
          workspace_id: parent.id,
          confirm_delete: true,
          confirmation_branch: parent.workingBranch,
        }
  await expect(executeWorkspaceLifecycleTool(name, args, dispatch)).rejects.toMatchObject({
    status: 409,
    stage: 'confirm-family',
  })
  expect(getWorkspace(parent.id)?.archivedAt).toBeNull()
})

it('derives visibility of children from the trusted workspace grant at mutation time', async () => {
  const parent = familyFixture('parent')
  const child = familyFixture('child', parent.id)
  const url = `/${parent.id}/archive`
  expect(
    (await routes.request(url, { method: 'POST', body: JSON.stringify({ visibleWorkspaceIds: [parent.id] }) })).status,
  ).toBe(409)
  const response = await routes.request(
    url,
    { method: 'POST' },
    { workspaceMcp: true, visibleWorkspaceIds: [parent.id] },
  )
  expect(response.status).toBe(200)
  expect(getWorkspace(child.id)?.archivedAt).toBeNull()
})
