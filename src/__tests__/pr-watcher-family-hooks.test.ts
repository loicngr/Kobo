import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { _resetForTest, checkPrStatuses } from '../server/services/pr-watcher-service.js'
import { _setSettingsPath, updateGlobalSettings, upsertProject } from '../server/services/settings-service.js'
import { emit } from '../server/services/websocket-service.js'
import { createWorkspace, getWorkspace } from '../server/services/workspace-service.js'
import { resetDb } from './helpers/reset-db.js'

const getPrStatus = vi.hoisted(() => vi.fn())
vi.mock('../server/services/forge/registry.js', () => ({ getForgeProvider: () => ({ getPrStatus }) }))
vi.mock('../server/services/forge/resolve.js', () => ({ resolveForge: () => 'github' }))
vi.mock('../server/utils/git-ops.js', () => ({ fetchSourceBranchAsync: vi.fn() }))
vi.mock('../server/services/git-stats-service.js', () => ({ computeGitStats: vi.fn() }))
vi.mock('../server/services/agent/orchestrator.js', () => ({
  hasController: () => false,
  hasParallelReviewController: () => false,
  stopAgentAndWait: async () => 'not-running',
}))
vi.mock('../server/services/dev-server-service.js', () => ({ stopDevServer: vi.fn() }))
vi.mock('../server/services/terminal-service.js', () => ({ destroyTerminal: vi.fn() }))

let root: string
afterEach(() => {
  _resetForTest()
  closeDb()
  rmSync(root, { recursive: true, force: true })
})

it('runs each descendant’s effective merge hook once in its worktree with the triggering PR', async () => {
  root = (await resetDb()).tmpDir
  _setSettingsPath(join(root, 'settings.json'))
  const hook = (label: string) =>
    `printf '%s|%s|%s|%s|%s\\n' ${label} "$WORKSPACE_ID" "$PWD" "$KOBO_PR_NUMBER" "$KOBO_PR_URL"`
  updateGlobalSettings({ prMergedScript: hook('global') })
  const project = join(root, 'project')
  const otherProject = join(root, 'other-project')
  upsertProject(otherProject, { prMergedScript: hook('project') })
  function workspace(name: string, projectPath: string, parentWorkspaceId?: string) {
    const worktreePath = join(projectPath, name)
    mkdirSync(worktreePath, { recursive: true })
    return createWorkspace({
      name,
      projectPath,
      sourceBranch: 'main',
      workingBranch: name,
      worktreePath,
      parentWorkspaceId,
    })
  }
  const parent = workspace('parent', project)
  const child = workspace('child', otherProject, parent.id)
  const grandchild = workspace('grandchild', project, child.id)
  const unrelated = workspace('unrelated', otherProject)
  const eventId = emit(grandchild.id, 'user:message', { content: 'Keep my history' }, undefined, {
    requirePersistence: true,
  })
  const url = 'https://example.test/pull/42'
  let state = 'OPEN'
  getPrStatus.mockImplementation(async (_path, branch) =>
    branch === parent.workingBranch ? { state, base: 'main', number: 42, url } : null,
  )

  const receipts = getDb()
    .prepare("SELECT json_extract(payload, '$.text') FROM ws_events WHERE type = 'hook:pr-merged:output'")
    .pluck()
  await checkPrStatuses()
  expect(receipts.all()).toEqual([])
  state = 'MERGED'
  await checkPrStatuses()
  await checkPrStatuses()
  await vi.waitFor(() => {
    expect(receipts.all().sort()).toEqual(
      [parent, child, grandchild]
        .map((ws) =>
          [ws.id === child.id ? 'project' : 'global', ws.id, realpathSync(ws.worktreePath), 42, url].join('|'),
        )
        .sort(),
    )
  })
  for (const ws of [parent, child, grandchild]) {
    expect(getWorkspace(ws.id)).toMatchObject({
      archivedAt: expect.any(String),
      parentWorkspaceId: ws.parentWorkspaceId,
    })
  }
  expect(getWorkspace(unrelated.id)?.archivedAt).toBeNull()
  expect(getDb().prepare('SELECT workspace_id, payload FROM ws_events WHERE id = ?').get(eventId)).toEqual({
    workspace_id: grandchild.id,
    payload: JSON.stringify({ content: 'Keep my history' }),
  })
})

it('archives a new workspace a descendant creates while earlier siblings are running their hooks', async () => {
  root = (await resetDb()).tmpDir
  _setSettingsPath(join(root, 'settings.json'))
  const projectPath = join(root, 'project')
  const gate = join(root, 'gate')
  updateGlobalSettings({
    prMergedScript: `case "$BRANCH_NAME" in hold*) while [ ! -f "${gate}" ]; do sleep 0.02; done;; esac
printf '%s' "$KOBO_PR_URL"`,
  })
  function workspace(name: string, parentWorkspaceId?: string) {
    const worktreePath = join(projectPath, name)
    mkdirSync(worktreePath, { recursive: true })
    return createWorkspace({
      name,
      projectPath,
      sourceBranch: 'main',
      workingBranch: name,
      worktreePath,
      parentWorkspaceId,
    })
  }
  const parent = workspace('parent')
  const four = [1, 2, 3, 4].map((n) => workspace(`hold${n}`, parent.id))
  const manager = workspace('working-manager', parent.id)
  let state = 'OPEN'
  getPrStatus.mockImplementation(async (_path, branch) =>
    branch === 'parent' ? { state, base: 'main', number: 1, url: 'https://example.test/1' } : null,
  )
  await checkPrStatuses()
  state = 'MERGED'
  const tick = checkPrStatuses()
  let late: typeof parent
  try {
    await vi.waitFor(() => expect(four.every((ws) => getWorkspace(ws.id)!.archivedAt)).toBe(true))
    expect(getWorkspace(manager.id)!.archivedAt).toBeNull()
    late = workspace('late-child', manager.id)
  } finally {
    writeFileSync(gate, 'release')
    await tick
  }
  expect(getWorkspace(manager.id)!.archivedAt).toBeTruthy()
  await checkPrStatuses()
  expect(getWorkspace(late!.id)!.archivedAt).toBeTruthy()
  expect(
    getDb()
      .prepare(
        "SELECT json_extract(payload, '$.text') FROM ws_events WHERE workspace_id = ? AND type = 'hook:pr-merged:output'",
      )
      .pluck()
      .all(late!.id),
  ).toEqual(['https://example.test/1'])
})
