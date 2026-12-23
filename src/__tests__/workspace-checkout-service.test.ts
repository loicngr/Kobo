import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  agent: null as string | null,
  devServer: 'stopped',
  pr: null as Record<string, unknown> | null,
  lookupFails: false,
  available: true,
}))
vi.mock('../server/services/agent/orchestrator.js', () => ({
  getAgentStatus: () => state.agent,
  hasController: () => state.agent !== null,
  hasParallelReviewController: () => false,
  clearStaleEngineSessionId: vi.fn(),
}))
vi.mock('../server/services/agent/engines/mistral-vibe/relocate.js', () => ({
  relocateVibeSessions: vi.fn(async () => []),
}))
vi.mock('../server/services/dev-server-service.js', () => ({
  getStatus: async () => ({ status: state.devServer }),
  stopDevServer: vi.fn(),
}))
vi.mock('../server/services/forge/resolve.js', () => ({ resolveForge: () => 'github' }))
vi.mock('../server/services/forge/registry.js', () => ({
  getForgeProvider: () => ({
    id: 'github',
    capabilities: {},
    isAvailable: async () => ({ available: state.available }),
    // Like a real forge, only answers for the branch that has the pull request.
    getPrStatus: async (_path: string, branch: string) =>
      !state.lookupFails && state.pr?.head === branch ? state.pr : null,
  }),
}))
vi.mock('../server/services/websocket-service.js', () => ({
  broadcastAll: vi.fn(),
  emit: vi.fn(),
  emitEphemeral: vi.fn(),
}))

import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import { relocateVibeSessions } from '../server/services/agent/engines/mistral-vibe/relocate.js'
import { clearStaleEngineSessionId } from '../server/services/agent/orchestrator.js'
import { _resetForTest, checkPrStatuses } from '../server/services/pr-watcher-service.js'
import { broadcastAll } from '../server/services/websocket-service.js'
import {
  findMovedWorktree,
  followRenamedSource,
  moveWorkspaceWorktree,
  publishCheckout,
  renameGitBranch,
  restoreWorkspaceBranch,
  switchWorkspaceBranch,
} from '../server/services/workspace-checkout-service.js'
import { createWorkspace, getWorkspace, updateWorkspacePrUrl } from '../server/services/workspace-service.js'

let root: string
let project: string
let worktree: string
let id: string

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim()
}
function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), file)
  g(cwd, 'add', '.')
  g(cwd, 'commit', '-qm', file)
  return g(cwd, 'rev-parse', 'HEAD')
}
function openPr(head: string, base = 'main', number = 7, prState = 'OPEN') {
  state.pr = {
    head,
    base,
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state: prState,
    title: head,
    reviewDecision: null,
    ci: { rollup: null, checks: [] },
    mergeable: 'MERGEABLE',
    readyToMerge: false,
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kobo-checkout-')))
  project = join(root, 'project')
  worktree = join(project, '.worktrees', 'feature', 'a')
  g(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  g(root, 'clone', '-q', 'origin.git', 'project')
  g(project, 'config', 'user.name', 't')
  g(project, 'config', 'user.email', 't@example.com')
  g(project, 'checkout', '-qB', 'main')
  commit(project, 'base')
  g(project, 'push', '-q', 'origin', 'main', 'main:develop', 'main:feature/remote')
  g(project, 'fetch', '-q')
  g(project, 'worktree', 'add', '-q', '-b', 'feature/a', worktree)
  closeDb()
  initSchema(getDb(join(root, 'kobo.db')))
  Object.assign(state, { agent: null, devServer: 'stopped', pr: null, lookupFails: false, available: true })
  _resetForTest()
  vi.clearAllMocks()
  id = createWorkspace({
    name: 'A',
    projectPath: project,
    sourceBranch: 'main',
    workingBranch: 'feature/a',
    worktreePath: worktree,
  }).id
})
afterEach(() => {
  closeDb()
  rmSync(root, { recursive: true, force: true })
})

it('switches to a branch that only origin has and attaches its open pull request', async () => {
  openPr('feature/remote', 'develop')
  const result = await switchWorkspaceBranch(id, { branch: 'feature/remote' })
  expect(g(worktree, 'branch', '--show-current')).toBe('feature/remote')
  expect(result.pullRequest).toEqual({ number: 7, url: 'https://github.com/o/r/pull/7', base: 'develop' })
  expect(getWorkspace(id)).toMatchObject({
    workingBranch: 'feature/remote',
    // The base of the pull request is the source branch.
    sourceBranch: 'develop',
    prUrl: 'https://github.com/o/r/pull/7',
    worktreePath: worktree,
  })
  expect(broadcastAll).toHaveBeenCalledWith(
    'workspace:checkout-updated',
    expect.objectContaining({ workspaceId: id, workingBranch: 'feature/remote', sourceBranch: 'develop' }),
  )
})

it('creates a branch from another source branch and detaches the previous pull request', async () => {
  g(project, 'checkout', '-q', '--detach', 'origin/develop')
  const tip = commit(project, 'merged-work')
  g(project, 'push', '-q', 'origin', 'HEAD:develop')
  openPr('feature/remote')
  await switchWorkspaceBranch(id, { branch: 'feature/remote' })
  const result = await switchWorkspaceBranch(id, { branch: 'feature/next', create: true, sourceBranch: 'develop' })
  expect(result.pullRequest).toBeNull()
  expect(getWorkspace(id)).toMatchObject({ workingBranch: 'feature/next', sourceBranch: 'develop', prUrl: null })
  expect(g(worktree, 'rev-parse', 'HEAD')).toBe(tip)
})

it('does not archive the workspace when the branch it moves to is already merged', async () => {
  openPr('feature/a')
  await checkPrStatuses()
  openPr('feature/remote', 'main', 8, 'MERGED')
  expect((await switchWorkspaceBranch(id, { branch: 'feature/remote' })).pullRequest).toBeNull()
  await checkPrStatuses()
  expect(getWorkspace(id)?.archivedAt).toBeNull()
})

it('refuses to switch when work could be mixed or lost', async () => {
  const to = (branch: string, more = {}) => switchWorkspaceBranch(id, { branch, ...more })
  await expect(to('main')).rejects.toMatchObject({ code: 'same_as_source' })
  await expect(to('--force')).rejects.toMatchObject({ code: 'invalid_branch', status: 400 })
  await expect(to('nope')).rejects.toMatchObject({ code: 'branch_not_found', status: 404 })
  await expect(to('feature/remote', { create: true })).rejects.toMatchObject({ code: 'branch_exists' })
  await expect(to('x', { create: true, sourceBranch: 'nope' })).rejects.toMatchObject({ code: 'branch_not_found' })
  g(project, 'worktree', 'add', '-q', '-b', 'feature/b', join(root, 'b'))
  await expect(to('feature/b')).rejects.toMatchObject({ code: 'branch_in_use' })
  state.agent = 'running'
  await expect(to('feature/remote')).rejects.toMatchObject({ code: 'agent_running' })
  Object.assign(state, { agent: null, devServer: 'running' })
  await expect(to('feature/remote')).rejects.toMatchObject({ code: 'dev_server_running' })
  state.devServer = 'stopped'
  writeFileSync(join(worktree, 'draft'), 'x')
  await expect(to('feature/remote')).rejects.toMatchObject({ code: 'dirty_worktree' })
  rmSync(join(worktree, 'draft'))
  g(worktree, 'checkout', '-q', '--detach')
  commit(worktree, 'orphan')
  await expect(to('feature/remote')).rejects.toMatchObject({ code: 'detached_commits' })
  expect(getWorkspace(id)?.workingBranch).toBe('feature/a')
})

it('puts the recorded branch back in the worktree', async () => {
  g(worktree, 'switch', '-q', '-c', 'other')
  await restoreWorkspaceBranch(id)
  expect(g(worktree, 'branch', '--show-current')).toBe('feature/a')
})

it('moves the folder with its uncommitted files and keeps it out of the project status', async () => {
  writeFileSync(join(worktree, 'draft'), 'kept')
  const moved = await moveWorkspaceWorktree(id, 'elsewhere/deep/a')
  const target = join(project, 'elsewhere', 'deep', 'a')
  expect(moved.worktreePath).toBe(target)
  expect(readFileSync(join(target, 'draft'), 'utf-8')).toBe('kept')
  expect(existsSync(worktree)).toBe(false)
  expect(g(target, 'branch', '--show-current')).toBe('feature/a')
  expect(g(project, 'status', '--porcelain')).not.toContain('elsewhere')
})

it('moves the Vibe conversations with the folder and lets go of those Vibe cannot move', async () => {
  const add = getDb().prepare(
    'INSERT INTO agent_sessions (id, workspace_id, status, engine, engine_session_id, started_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  for (const [sid, engine] of [
    ['v1', 'mistral-vibe'],
    ['v2', 'mistral-vibe'],
    ['c1', 'codex'],
  ])
    add.run(sid, id, 'completed', engine, `native-${sid}`, '2026-01-01')
  vi.mocked(relocateVibeSessions).mockResolvedValueOnce(['native-v2'])
  const target = join(root, 'new-place')
  await moveWorkspaceWorktree(id, target)
  expect(relocateVibeSessions).toHaveBeenCalledWith(['native-v1', 'native-v2'], target)
  expect(vi.mocked(clearStaleEngineSessionId).mock.calls).toEqual([[id, 'v2']])
  expect(broadcastAll).toHaveBeenCalledWith('workspace:conversation-reset', { workspaceId: id, workspaceName: 'A' })
})

it('refuses unsafe destinations without moving anything', async () => {
  const other = join(root, 'b')
  g(project, 'worktree', 'add', '-q', '-b', 'feature/b', other)
  mkdirSync(join(root, 'taken'))
  for (const [path, code] of [
    ['', 'invalid_path'],
    ['../up', 'invalid_path'],
    [join(other, 'nested'), 'invalid_path'],
    [join(worktree, 'nested'), 'invalid_path'],
    [join(project, '.git', 'x'), 'invalid_path'],
    [join(root, 'taken'), 'path_exists'],
    [project, 'path_exists'],
  ])
    await expect(moveWorkspaceWorktree(id, path!), path).rejects.toMatchObject({ code })
  expect(getWorkspace(id)?.worktreePath).toBe(worktree)
  expect(existsSync(worktree)).toBe(true)
})

it('finds a worktree moved outside Kōbō', async () => {
  expect(await findMovedWorktree(getWorkspace(id)!)).toBeNull()
  g(project, 'worktree', 'move', worktree, join(root, 'moved'))
  expect(await findMovedWorktree(getWorkspace(id)!)).toBe(join(root, 'moved'))
})

it('never adopts the folder of another workspace', async () => {
  const other = join(root, 'b')
  g(project, 'worktree', 'remove', worktree)
  g(project, 'worktree', 'add', '-q', other, 'feature/a')
  expect(await findMovedWorktree(getWorkspace(id)!)).toBe(other)
  createWorkspace({ name: 'B', projectPath: project, sourceBranch: 'main', workingBranch: 'x', worktreePath: other })
  expect(await findMovedWorktree(getWorkspace(id)!)).toBeNull()
})

it('keeps the attached pull request when a lookup fails', async () => {
  updateWorkspacePrUrl(id, 'https://github.com/o/r/pull/7')
  state.lookupFails = true
  await publishCheckout(id)
  expect(getWorkspace(id)?.prUrl).toBe('https://github.com/o/r/pull/7')
})

it('moves the workspaces built on a renamed branch to its new name', async () => {
  const child = createWorkspace({ name: 'C', projectPath: project, sourceBranch: 'feature/a', workingBranch: 'c' }).id
  g(worktree, 'push', '-q', 'origin', 'feature/a')
  g(worktree, 'branch', '-m', 'feature/new')
  // origin still has the old name: the child keeps a valid source.
  followRenamedSource(getWorkspace(id)!, 'feature/new')
  expect(getWorkspace(child)?.sourceBranch).toBe('feature/a')
  g(worktree, 'push', '-q', 'origin', ':feature/a')
  followRenamedSource(getWorkspace(id)!, 'feature/new')
  expect(getWorkspace(child)?.sourceBranch).toBe('feature/new')
})

it('renames the branch on origin only when nothing is lost', async () => {
  const remote = () => g(project, 'ls-remote', '--heads', 'origin')
  const rename = (name = 'feature/new') => renameGitBranch(getWorkspace(id)!, name, true)
  g(worktree, 'push', '-q', '-u', 'origin', 'feature/a')
  openPr('feature/a')
  await expect(rename()).rejects.toMatchObject({ code: 'open_pull_request' })
  await expect(renameGitBranch(getWorkspace(id)!, 'feature/new', false)).rejects.toMatchObject({
    code: 'open_pull_request',
  })
  // The forge does not answer, but Kōbō already knew the pull request.
  updateWorkspacePrUrl(id, 'https://github.com/o/r/pull/7')
  state.lookupFails = true
  await expect(rename()).rejects.toMatchObject({ code: 'open_pull_request' })
  updateWorkspacePrUrl(id, null)
  state.available = false
  await expect(rename()).rejects.toMatchObject({ code: 'pull_request_unknown' })
  Object.assign(state, { available: true, lookupFails: false })
  // A pull request targets the branch.
  const child = createWorkspace({ name: 'C', projectPath: project, sourceBranch: 'feature/a', workingBranch: 'c' }).id
  openPr('c', 'feature/a')
  await publishCheckout(child)
  await expect(rename()).rejects.toMatchObject({ code: 'open_pull_request' })
  state.pr = null
  await publishCheckout(child)
  // Someone else pushed to the branch.
  const other = join(root, 'other')
  g(root, 'clone', '-q', '-b', 'feature/a', 'origin.git', 'other')
  g(other, 'config', 'user.name', 't')
  g(other, 'config', 'user.email', 't@example.com')
  commit(other, 'theirs')
  g(other, 'push', '-q')
  await expect(rename()).rejects.toMatchObject({ code: 'remote_ahead' })
  g(worktree, 'pull', '-q')
  // origin rejects the push: the local rename is undone.
  g(join(root, 'origin.git'), 'config', 'receive.denyDeletes', 'true')
  await expect(rename()).rejects.toThrow()
  expect(g(worktree, 'branch', '--show-current')).toBe('feature/a')
  expect(remote()).not.toContain('refs/heads/feature/new')
  g(join(root, 'origin.git'), 'config', 'receive.denyDeletes', 'false')
  await rename()
  expect(g(worktree, 'branch', '--show-current')).toBe('feature/new')
  expect(g(worktree, 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/feature/new')
  expect(remote()).toContain('refs/heads/feature/new')
  expect(remote()).not.toContain('refs/heads/feature/a')
})

it('renames locally when origin does not have the branch', async () => {
  await renameGitBranch(getWorkspace(id)!, 'feature/new', true)
  expect(g(worktree, 'branch', '--show-current')).toBe('feature/new')
})
