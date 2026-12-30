import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  prs: {} as Record<string, Record<string, unknown>>,
  setupScript: '',
  setupExit: 0,
  queue: false,
  queued: false,
  notion: {},
}))
vi.mock('../server/services/agent/orchestrator.js', () => ({
  startAgent: vi.fn(),
  hasController: () => false,
  hasParallelReviewController: () => false,
  isShuttingDown: () => false,
}))
vi.mock('../server/services/auto-loop-service.js', () => ({
  queueInitialLaunch: vi.fn((_id: string, _start: (workspace: Workspace) => void) => state.queue),
  isInitialLaunchQueued: () => state.queued,
  block: vi.fn(),
  disable: vi.fn(),
}))
vi.mock('../server/services/notion-service.js', async (original) => ({
  ...(await original<object>()),
  updateNotionStatus: vi.fn(async () => {}),
}))
vi.mock('../server/services/dev-server-service.js', () => ({ stopDevServer: vi.fn(), getStatus: vi.fn() }))
vi.mock('../server/services/terminal-service.js', () => ({ destroyTerminal: vi.fn() }))
vi.mock('../server/services/lifecycle-hook-service.js', () => ({ onPrMerged: vi.fn(async () => {}) }))
vi.mock('../server/services/setup-script-service.js', () => ({
  runSetupScript: vi.fn(async () => ({ exitCode: state.setupExit })),
}))
vi.mock('../server/services/settings-service.js', () => ({
  getGlobalSettings: () => ({ autoPurgeOnPrMerged: false, cascadeOnPrMerged: false }),
  getEffectiveSettings: () => ({ setupScript: state.setupScript, ...state.notion }),
}))
vi.mock('../server/services/forge/resolve.js', () => ({ resolveForge: () => 'github' }))
vi.mock('../server/services/forge/registry.js', () => ({
  getForgeProvider: () => ({
    id: 'github',
    capabilities: {},
    isAvailable: async () => ({ available: true }),
    getPrStatus: async (_path: string, branch: string) => state.prs[branch] ?? null,
  }),
}))
vi.mock('../server/services/websocket-service.js', () => ({
  broadcastAll: vi.fn(),
  emit: vi.fn(),
  emitEphemeral: vi.fn(),
}))

import { closeDb, getDb } from '../server/db/index.js'
import { initSchema } from '../server/db/schema.js'
import { startAgent } from '../server/services/agent/orchestrator.js'
import { queueInitialLaunch } from '../server/services/auto-loop-service.js'
import { updateNotionStatus } from '../server/services/notion-service.js'
import { _resetForTest, checkPrStatuses } from '../server/services/pr-watcher-service.js'
import { runSetupScript } from '../server/services/setup-script-service.js'
import {
  _resetTicketBlockersForTest,
  releaseReadyWorkspaces,
  releaseWorkspace,
} from '../server/services/ticket-blocker-service.js'
import { acquireUpdateMaintenance, releaseUpdateMaintenance } from '../server/services/update-maintenance-service.js'
import { broadcastAll, emit } from '../server/services/websocket-service.js'
import {
  createWorkspace,
  getWorkspace,
  setInitialPrompt,
  setWorkspaceTicketBlock,
  updateWorkspaceStatus,
  type Workspace,
} from '../server/services/workspace-service.js'

const page = (n: number) => `https://www.notion.so/Ticket-${n.toString(16).padStart(32, '0')}`
let root: string
let project: string
let waiting: string

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim()
}
function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), file)
  g(cwd, 'add', '.')
  g(cwd, 'commit', '-qm', file)
}
function pr(branch: string, prState: string, base = 'main') {
  state.prs[branch] = {
    base,
    number: 7,
    url: 'https://github.com/o/r/pull/7',
    state: prState,
    title: branch,
    reviewDecision: null,
    ci: { rollup: null, checks: [] },
    mergeable: 'MERGEABLE',
    readyToMerge: false,
  }
}
function add(n: number): string {
  const branch = `feature/${n}`
  const worktreePath = join(root, `w${n}`)
  g(project, 'worktree', 'add', '-q', '-b', branch, worktreePath)
  return createWorkspace({
    name: `TK-${n}`,
    projectPath: project,
    sourceBranch: 'main',
    workingBranch: branch,
    worktreePath,
    notionUrl: page(n),
  }).id
}
/** The blocker's work reaches the source branch on origin. */
function mergeOnOrigin(): void {
  commit(project, 'from-blocker')
  g(project, 'push', '-q', 'origin', 'main')
}
const outputs = () => vi.mocked(emit).mock.calls.map(([id, , payload]) => [id, (payload as { text: string }).text])
const settle = async () => {
  await checkPrStatuses()
  await releaseReadyWorkspaces()
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kobo-blockers-')))
  project = join(root, 'project')
  g(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  g(root, 'clone', '-q', 'origin.git', 'project')
  g(project, 'config', 'user.name', 't')
  g(project, 'config', 'user.email', 't@example.com')
  g(project, 'checkout', '-qB', 'main')
  commit(project, 'base')
  g(project, 'push', '-q', 'origin', 'main')
  g(project, 'fetch', '-q')
  closeDb()
  initSchema(getDb(join(root, 'kobo.db')))
  Object.assign(state, { prs: {}, setupScript: '', setupExit: 0, queue: false, queued: false, notion: {} })
  _resetForTest()
  _resetTicketBlockersForTest()
  vi.clearAllMocks()
  add(1)
  waiting = add(2)
  setInitialPrompt(waiting, 'the mission')
  updateWorkspaceStatus(waiting, 'idle')
  setWorkspaceTicketBlock(waiting, {
    tickets: [{ url: page(1), title: 'TK-1 | First', merged: false }],
    effort: 'high',
    runSetup: true,
  })
})
afterEach(() => {
  closeDb()
  rmSync(root, { recursive: true, force: true })
})

it('starts a waiting ticket on the merged code once the pull request of its blocker is merged', async () => {
  state.setupScript = 'npm ci'
  pr('feature/1', 'OPEN')
  await settle()
  expect(startAgent).not.toHaveBeenCalled()

  mergeOnOrigin()
  pr('feature/1', 'MERGED')
  vi.mocked(runSetupScript).mockImplementationOnce(async (_id, path) => {
    // The setup script already sees the work of the blocker.
    expect(existsSync(join(path, 'from-blocker'))).toBe(true)
    return { exitCode: 0 }
  })
  await settle()
  expect(startAgent).toHaveBeenCalledTimes(1)
  expect(vi.mocked(startAgent).mock.calls[0]?.slice(0, 3)).toEqual([waiting, join(root, 'w2'), 'the mission'])
  expect(vi.mocked(startAgent).mock.calls[0]?.[7]).toBe('high')
  expect(runSetupScript).toHaveBeenCalledTimes(1)
  expect(getWorkspace(waiting)?.ticketBlock).toBeNull()
  await settle()
  expect(startAgent).toHaveBeenCalledTimes(1)
})

it('moves the Notion ticket to "in progress" only when its agent starts', async () => {
  state.notion = { notionStatusProperty: 'Statut', notionInProgressStatus: 'En cours' }
  await settle()
  expect(updateNotionStatus).not.toHaveBeenCalled()
  await releaseWorkspace(waiting, { byUser: true })
  expect(updateNotionStatus).toHaveBeenCalledExactlyOnceWith(page(2), 'Statut', 'En cours')
})

it('notices a pull request merged while Kōbō was stopped', async () => {
  mergeOnOrigin()
  pr('feature/1', 'MERGED')
  await settle()
  expect(startAgent).toHaveBeenCalledTimes(1)
})

it('keeps waiting for the other blockers and for a merge into its own source branch', async () => {
  setWorkspaceTicketBlock(waiting, {
    tickets: [
      { url: page(1), title: 'TK-1', merged: false },
      { url: page(3), title: 'TK-3', merged: false },
    ],
    effort: null,
    runSetup: true,
  })
  pr('feature/1', 'MERGED', 'another-branch')
  await settle()
  expect(getWorkspace(waiting)?.ticketBlock?.tickets.map((ticket) => ticket.merged)).toEqual([false, false])
  pr('feature/1', 'MERGED')
  await settle()
  expect(getWorkspace(waiting)?.ticketBlock?.tickets.map((ticket) => ticket.merged)).toEqual([true, false])
  expect(broadcastAll).toHaveBeenCalledWith(
    'workspace:ticket-block',
    expect.objectContaining({ workspaceId: waiting, workspaceName: 'TK-2', status: 'idle' }),
  )
  expect(startAgent).not.toHaveBeenCalled()
})

it('stays blocked and warns once when the pull request is closed without being merged', async () => {
  pr('feature/1', 'OPEN')
  await settle()
  pr('feature/1', 'CLOSED')
  await settle()
  await settle()
  expect(startAgent).not.toHaveBeenCalled()
  expect(
    outputs().filter(([id, text]) => id === waiting && text?.includes('closed without being merged')),
  ).toHaveLength(1)
  expect(broadcastAll).toHaveBeenCalledWith(
    'workspace:ticket-block',
    expect.objectContaining({ workspaceId: waiting, closedTicket: 'TK-1 | First' }),
  )
})

it('does not start on outdated code: it says why once, then retries', async () => {
  mergeOnOrigin()
  pr('feature/1', 'MERGED')
  g(project, 'remote', 'set-url', 'origin', join(root, 'gone.git'))
  await settle()
  await settle()
  expect(startAgent).not.toHaveBeenCalled()
  expect(outputs().filter(([id, text]) => id === waiting && text?.includes('could not be updated'))).toHaveLength(1)
  g(project, 'remote', 'set-url', 'origin', join(root, 'origin.git'))
  await settle()
  expect(startAgent).toHaveBeenCalledTimes(1)
})

describe('when the source branch was rewritten after the ticket was created', () => {
  const rewriteOnOrigin = () => {
    g(project, 'commit', '-q', '--amend', '-m', 'base, rewritten')
    commit(project, 'from-blocker')
    g(project, 'push', '-qf', 'origin', 'main')
    pr('feature/1', 'MERGED')
  }

  it('starts again from it, because nobody committed on the waiting branch', async () => {
    writeFileSync(join(root, 'w2', 'untracked'), 'kept')
    rewriteOnOrigin()
    await settle()
    expect(startAgent).toHaveBeenCalledTimes(1)
    expect(g(join(root, 'w2'), 'rev-parse', 'HEAD')).toBe(g(project, 'rev-parse', 'main'))
    expect(g(join(root, 'w2'), 'branch', '--show-current')).toBe('feature/2')
    expect(existsSync(join(root, 'w2', 'untracked'))).toBe(true)
  })

  it('leaves a branch that has commits of its own alone, and says so', async () => {
    commit(join(root, 'w2'), 'by-hand')
    const head = g(join(root, 'w2'), 'rev-parse', 'HEAD')
    rewriteOnOrigin()
    await settle()
    expect(startAgent).not.toHaveBeenCalled()
    expect(g(join(root, 'w2'), 'rev-parse', 'HEAD')).toBe(head)
    expect(outputs().some(([id, text]) => id === waiting && text?.includes('could not be updated'))).toBe(true)
  })
})

it('starts at once when the user asks, even without the merge or the network', async () => {
  state.queue = true
  g(project, 'remote', 'set-url', 'origin', join(root, 'gone.git'))
  await releaseWorkspace(waiting, { byUser: true })
  expect(startAgent).toHaveBeenCalledTimes(1)
  await expect(releaseWorkspace(waiting, { byUser: true })).rejects.toThrow('not waiting for a ticket')
})

it('keeps the mission for a retry when the setup script fails', async () => {
  Object.assign(state, { setupScript: 'exit 1', setupExit: 1 })
  mergeOnOrigin()
  pr('feature/1', 'MERGED')
  await settle()
  await settle()
  expect(startAgent).not.toHaveBeenCalled()
  expect(runSetupScript).toHaveBeenCalledTimes(1)
  expect(getWorkspace(waiting)).toMatchObject({ status: 'error', initialPrompt: 'the mission', ticketBlock: null })
})

it('waits for a free agent slot, and prepares the workspace again if Kōbō restarts meanwhile', async () => {
  Object.assign(state, { queue: true, setupScript: 'npm ci' })
  mergeOnOrigin()
  pr('feature/1', 'MERGED')
  await settle()
  state.queued = true
  await settle()
  expect(startAgent).not.toHaveBeenCalled()
  expect(runSetupScript).toHaveBeenCalledTimes(1)
  expect(getWorkspace(waiting)).toMatchObject({ status: 'idle', ticketBlock: { tickets: [{ merged: true }] } })

  // The queue only lives in memory.
  state.queued = false
  await settle()
  expect(queueInitialLaunch).toHaveBeenCalledTimes(2)
  const start = vi.mocked(queueInitialLaunch).mock.calls[1]![1]
  start(getWorkspace(waiting)!)
  expect(startAgent).toHaveBeenCalledTimes(1)
  expect(getWorkspace(waiting)?.ticketBlock).toBeNull()
})

it('lets the user skip the queue without preparing the workspace twice', async () => {
  Object.assign(state, { queued: true, setupScript: 'npm ci' })
  await releaseWorkspace(waiting, { byUser: true })
  expect(runSetupScript).not.toHaveBeenCalled()
  expect(startAgent).toHaveBeenCalledTimes(1)
})

it('neither starts during an update of Kōbō nor lets one begin while it prepares a workspace', async () => {
  mergeOnOrigin()
  pr('feature/1', 'MERGED')
  expect(acquireUpdateMaintenance('update', () => true)).toBe('acquired')
  await settle()
  expect(startAgent).not.toHaveBeenCalled()
  releaseUpdateMaintenance('update')

  state.setupScript = 'npm ci'
  vi.mocked(runSetupScript).mockImplementationOnce(async () => {
    expect(acquireUpdateMaintenance('update', () => true)).toBe('busy')
    return { exitCode: 0 }
  })
  await settle()
  expect(startAgent).toHaveBeenCalledTimes(1)
})
