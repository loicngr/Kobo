import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initSchema } from '../server/db/schema.js'

// We use a fresh in-memory DB for each test by resetting the singleton
let tmpDir: string
let dbPath: string

async function resetDb() {
  const { closeDb } = await import('../server/db/index.js')
  closeDb()
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-ws-svc-test-'))
  dbPath = path.join(tmpDir, 'test.db')

  // Pre-create and migrate the DB before the singleton picks it up
  const db = new Database(dbPath)
  db.pragma('journal_mode=WAL')
  db.pragma('foreign_keys=ON')
  initSchema(db)
  db.close()
}

beforeEach(async () => {
  await resetDb()
  // Now import getDb with our pre-created path
  const { getDb } = await import('../server/db/index.js')
  getDb(dbPath)
})

afterEach(async () => {
  const { closeDb } = await import('../server/db/index.js')
  closeDb()
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

it('persists and broadcasts only the latest context measurement for its owning session', async ({ onTestFinished }) => {
  const socket = await import('../server/services/websocket-service.js')
  const broadcast = vi.spyOn(socket, 'emitEphemeral')
  onTestFinished(() => {
    broadcast.mockRestore()
  })
  const { createWorkspace, createIdleSession, listSessions } = await import('../server/services/workspace-service.js')
  const { routeEvent } = await import('../server/services/agent/event-router.js')
  const { getDb } = await import('../server/db/index.js')
  const input = { name: 'Context', projectPath: '/project', sourceBranch: 'main', workingBranch: 'context' }
  const workspace = createWorkspace(input)
  const otherWorkspace = createWorkspace({ ...input, workingBranch: 'other' })
  const session = createIdleSession(workspace.id)
  const sibling = createIdleSession(workspace.id)
  const report = (workspaceId: string, usedTokens: number, maxTokens = 200_000) =>
    routeEvent(workspaceId, session.id, { kind: 'session:context-usage', usedTokens, maxTokens })
  broadcast.mockClear()
  report(workspace.id, 100_000)
  report(workspace.id, 10_000)
  report(otherWorkspace.id, 50)
  report(workspace.id, -1)
  report(workspace.id, 1, 0)
  const latest = listSessions(workspace.id).find(({ id }) => id === session.id)?.contextUsage
  expect(latest).toEqual({ revision: 2, usedTokens: 10_000, maxTokens: 200_000, measuredAt: expect.any(String) })
  expect(broadcast).toHaveBeenCalledTimes(2)
  expect(broadcast).toHaveBeenLastCalledWith(workspace.id, 'session:context-usage', latest, session.id)
  routeEvent(workspace.id, session.id, {
    kind: 'session:context-usage',
    usedTokens: 374704,
    maxTokens: 441840,
    modelContextWindow: 1000000,
  })
  const withWindow = listSessions(workspace.id).find(({ id }) => id === session.id)?.contextUsage
  expect(withWindow).toMatchObject({ revision: 3, maxTokens: 441840, modelContextWindow: 1000000 })
  expect(broadcast).toHaveBeenLastCalledWith(workspace.id, 'session:context-usage', withWindow, session.id)
  report(workspace.id, 100)
  expect(listSessions(workspace.id).find(({ id }) => id === session.id)?.contextUsage).not.toHaveProperty(
    'modelContextWindow',
  )
  expect(listSessions(workspace.id).find(({ id }) => id === sibling.id)?.contextUsage).toBeUndefined()
  expect(getDb().prepare('SELECT count(*) FROM ws_events WHERE session_id=?').pluck().get(session.id)).toBe(0)
})

describe('createWorkspace()', () => {
  it('keeps children linked across reads and archive, and detaches them when the parent is deleted', async () => {
    const { archiveWorkspace, createWorkspace, deleteWorkspace, getWorkspace, listWorkspaces } = await import(
      '../server/services/workspace-service.js'
    )
    const input = { name: 'Workflow', projectPath: '/project', sourceBranch: 'main', workingBranch: 'workflow' }
    const parent = createWorkspace(input)
    const child = createWorkspace({ ...input, workingBranch: 'run', parentWorkspaceId: parent.id })
    expect(parent.parentWorkspaceId).toBeNull()
    expect(child.parentWorkspaceId).toBe(parent.id)
    archiveWorkspace(parent.id)
    expect(listWorkspaces()).toEqual([expect.objectContaining({ id: child.id, parentWorkspaceId: parent.id })])
    deleteWorkspace(parent.id)
    expect(getWorkspace(child.id)).toMatchObject({ workingBranch: 'run', parentWorkspaceId: null })
    expect(() => createWorkspace({ ...input, parentWorkspaceId: parent.id })).toThrow()
  })

  it('crée un workspace et retourne un objet avec les bons champs', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Mon projet',
      projectPath: '/tmp/projet',
      sourceBranch: 'main',
      workingBranch: 'feature/test',
    })

    expect(ws.id).toBeTruthy()
    expect(ws.name).toBe('Mon projet')
    expect(ws.projectPath).toBe('/tmp/projet')
    expect(ws.sourceBranch).toBe('main')
    expect(ws.workingBranch).toBe('feature/test')
    expect(ws.status).toBe('created')
    expect(ws.notionUrl).toBeNull()
    expect(ws.notionPageId).toBeNull()
    expect(ws.model).toBe('auto')
    expect(ws.reasoningEffort).toBe('auto')
    expect(ws.createdAt).toBeTruthy()
    expect(ws.updatedAt).toBeTruthy()
  })

  it('utilise les valeurs par défaut pour model', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Test',
      projectPath: '/tmp/x',
      sourceBranch: 'main',
      workingBranch: 'feat/x',
    })
    expect(ws.model).toBe('auto')
    expect(ws.reasoningEffort).toBe('auto')
  })

  it('accepte les champs optionnels notionUrl, notionPageId, model, reasoningEffort', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Notion WS',
      projectPath: '/tmp/n',
      sourceBranch: 'main',
      workingBranch: 'feat/notion',
      notionUrl: 'https://www.notion.so/page-abc',
      notionPageId: 'abc123',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
    })
    expect(ws.notionUrl).toBe('https://www.notion.so/page-abc')
    expect(ws.notionPageId).toBe('abc123')
    expect(ws.model).toBe('claude-sonnet-4-6')
    expect(ws.reasoningEffort).toBe('high')
  })

  it('accepte et persiste brainstormModel', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Brainstorm WS',
      projectPath: '/tmp/b',
      sourceBranch: 'main',
      workingBranch: 'feat/brainstorm',
      model: 'claude-sonnet-4-6',
      brainstormModel: 'claude-opus-4-8',
    })
    expect(ws.model).toBe('claude-sonnet-4-6')
    expect(ws.brainstormModel).toBe('claude-opus-4-8')
  })

  it('brainstormModel est null par défaut', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'No Brainstorm WS',
      projectPath: '/tmp/nb',
      sourceBranch: 'main',
      workingBranch: 'feat/no-brainstorm',
    })
    expect(ws.brainstormModel).toBeNull()
  })

  it('génère un ID unique pour chaque workspace', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws1 = createWorkspace({ name: 'A', projectPath: '/a', sourceBranch: 'main', workingBranch: 'f1' })
    const ws2 = createWorkspace({ name: 'B', projectPath: '/b', sourceBranch: 'main', workingBranch: 'f2' })
    expect(ws1.id).not.toBe(ws2.id)
  })

  it('persists sentryUrl and returns it on read', async () => {
    const { createWorkspace, getWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'with-sentry',
      projectPath: '/tmp/proj',
      sourceBranch: 'main',
      workingBranch: 'feat/x',
      sentryUrl: 'https://my-org.sentry.io/issues/12345/',
    })
    expect(ws.sentryUrl).toBe('https://my-org.sentry.io/issues/12345/')

    const fetched = getWorkspace(ws.id)
    expect(fetched?.sentryUrl).toBe('https://my-org.sentry.io/issues/12345/')
  })

  it('defaults sentryUrl to null when not provided', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'no-sentry',
      projectPath: '/tmp/proj',
      sourceBranch: 'main',
      workingBranch: 'feat/y',
    })
    expect(ws.sentryUrl).toBeNull()
  })

  it('computes worktreePath from convention when not provided, owned=true', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Default WT',
      projectPath: '/tmp/proj',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    expect(ws.worktreePath).toBe('/tmp/proj/.worktrees/feature/x')
    expect(ws.worktreeOwned).toBe(true)
  })

  it('computes worktreePath from a custom worktreesPath when provided', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Custom WT',
      projectPath: '/tmp/proj',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
      worktreesPath: '$HOME/kobo/worktress',
    })
    expect(ws.worktreePath).toBe(`${process.env.HOME}/kobo/worktress/feature/x`)
    expect(ws.worktreeOwned).toBe(true)
  })

  it('keeps an explicit worktreePath verbatim with owned=false', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Reused WT',
      projectPath: '/tmp/proj',
      sourceBranch: 'main',
      workingBranch: 'feature/y',
      worktreePath: '/elsewhere/foo',
      worktreeOwned: false,
    })
    expect(ws.worktreePath).toBe('/elsewhere/foo')
    expect(ws.worktreeOwned).toBe(false)
  })
})

describe('getWorkspace(id)', () => {
  it('retourne le workspace si trouvé', async () => {
    const { createWorkspace, getWorkspace } = await import('../server/services/workspace-service.js')
    const created = createWorkspace({ name: 'Get me', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const found = getWorkspace(created.id)
    expect(found).not.toBeNull()
    expect(found?.id).toBe(created.id)
    expect(found?.name).toBe('Get me')
  })

  it("retourne null si le workspace n'existe pas", async () => {
    const { getWorkspace } = await import('../server/services/workspace-service.js')
    const result = getWorkspace('non-existent-id')
    expect(result).toBeNull()
  })
})

describe('listWorkspaces()', () => {
  it('retourne tous les workspaces ordonnés par updated_at DESC', async () => {
    const { createWorkspace, listWorkspaces } = await import('../server/services/workspace-service.js')
    createWorkspace({ name: 'Premier', projectPath: '/a', sourceBranch: 'main', workingBranch: 'b1' })
    createWorkspace({ name: 'Deuxième', projectPath: '/b', sourceBranch: 'main', workingBranch: 'b2' })

    const workspaces = listWorkspaces()
    expect(workspaces.length).toBeGreaterThanOrEqual(2)
    // Tous les workspaces sont des objets valides
    workspaces.forEach((ws) => {
      expect(ws.id).toBeTruthy()
      expect(ws.name).toBeTruthy()
    })
  })

  it('retourne un tableau vide si aucun workspace', async () => {
    const { listWorkspaces } = await import('../server/services/workspace-service.js')
    const workspaces = listWorkspaces()
    expect(workspaces).toEqual([])
  })
})

describe('updateWorkspaceStatus(id, status)', () => {
  it('met à jour le status et updated_at', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Update', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const updatedAt = ws.updatedAt

    // Petite pause pour garantir un timestamp différent
    await new Promise((r) => setTimeout(r, 10))

    const updated = updateWorkspaceStatus(ws.id, 'extracting')
    expect(updated.status).toBe('extracting')
    expect(updated.updatedAt >= updatedAt).toBe(true)
  })

  it('refuse une branche source que git lirait comme une option', async () => {
    // Ce champ est persiste puis atteint `git fetch origin <sourceBranch>` en
    // argument nu. Le garde vit ici pour couvrir tous les ecrivains, y compris
    // le pr-watcher qui reprend la base annoncee par la forge.
    const { createWorkspace, updateWorkspaceSourceBranch } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Bad base', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })

    expect(() => updateWorkspaceSourceBranch(ws.id, '--upload-pack=/tmp/evil.sh')).toThrow(/Invalid source branch/)
    const { getWorkspace } = await import('../server/services/workspace-service.js')
    expect(getWorkspace(ws.id)?.sourceBranch).toBe('main')
  })

  it('autorise quota → error, la sortie de secours quand le backoff ne peut pas etre arme', async () => {
    // Sans cette transition, le filet de securite de l'orchestrateur est
    // inoperant : le workspace reste bloque en quota, sans timer arme et sans
    // banniere, puisque QuotaBackoffBanner exige une ligne de backoff.
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Quota escape', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    updateWorkspaceStatus(ws.id, 'brainstorming')
    updateWorkspaceStatus(ws.id, 'executing')
    updateWorkspaceStatus(ws.id, 'quota')

    const updated = updateWorkspaceStatus(ws.id, 'error')

    expect(updated.status).toBe('error')
  })

  it('autorise la self-transition extracting → extracting', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Self-transition', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    updateWorkspaceStatus(ws.id, 'extracting')
    const updated = updateWorkspaceStatus(ws.id, 'extracting')
    expect(updated.status).toBe('extracting')
  })

  it('autorise la self-transition error → error (no-op, ne throw pas)', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Error self-transition',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'b',
    })
    updateWorkspaceStatus(ws.id, 'idle')
    updateWorkspaceStatus(ws.id, 'error')
    expect(() => updateWorkspaceStatus(ws.id, 'error')).not.toThrow()
  })

  it('autorise la self-transition completed → completed (no-op)', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Completed self-transition',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'b',
    })
    updateWorkspaceStatus(ws.id, 'brainstorming')
    updateWorkspaceStatus(ws.id, 'completed')
    expect(() => updateWorkspaceStatus(ws.id, 'completed')).not.toThrow()
  })

  it('lève une erreur sur une transition invalide', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Bad transition', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    // created → completed is not a valid transition
    expect(() => updateWorkspaceStatus(ws.id, 'completed')).toThrow(/Invalid status transition/)
  })

  it("lève une erreur si le workspace n'existe pas", async () => {
    const { updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceStatus('ghost-id', 'idle')).toThrow(/not found/)
  })

  it('autorise executing → awaiting-user', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Defer 1', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    updateWorkspaceStatus(ws.id, 'brainstorming')
    updateWorkspaceStatus(ws.id, 'executing')
    const updated = updateWorkspaceStatus(ws.id, 'awaiting-user')
    expect(updated.status).toBe('awaiting-user')
  })

  it('autorise awaiting-user → executing (resume path)', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Defer 2', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    updateWorkspaceStatus(ws.id, 'brainstorming')
    updateWorkspaceStatus(ws.id, 'executing')
    updateWorkspaceStatus(ws.id, 'awaiting-user')
    const updated = updateWorkspaceStatus(ws.id, 'executing')
    expect(updated.status).toBe('executing')
  })

  it('autorise awaiting-user → idle', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Defer 3', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    updateWorkspaceStatus(ws.id, 'brainstorming')
    updateWorkspaceStatus(ws.id, 'executing')
    updateWorkspaceStatus(ws.id, 'awaiting-user')
    const updated = updateWorkspaceStatus(ws.id, 'idle')
    expect(updated.status).toBe('idle')
  })

  it('rejette created → awaiting-user (seul executing peut handover)', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Defer 4', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    expect(() => updateWorkspaceStatus(ws.id, 'awaiting-user')).toThrow(/Invalid status transition/)
  })

  it('allows brainstorming and extracting to fall into quota', async () => {
    const { createWorkspace, updateWorkspaceStatus, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    // An auto-loop workspace with a distinct brainstormModel spends its first
    // session in `brainstorming`. Refusing the transition there silently lost
    // the quota backoff that had just been armed.
    const brainstorming = createWorkspace({
      name: 'Q1',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/q1',
    })
    updateWorkspaceStatus(brainstorming.id, 'brainstorming')
    updateWorkspaceStatus(brainstorming.id, 'quota')
    expect(getWorkspace(brainstorming.id)?.status).toBe('quota')

    const extracting = createWorkspace({
      name: 'Q2',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/q2',
    })
    updateWorkspaceStatus(extracting.id, 'extracting')
    updateWorkspaceStatus(extracting.id, 'quota')
    expect(getWorkspace(extracting.id)?.status).toBe('quota')
  })

  it('allows a resumed quota-backoff session to hit an interactive tool approval', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    // A quota-backoff retry can resume straight into a tool-approval /
    // interactive-question request before its status flips to `executing` —
    // production hit "Invalid status transition from 'quota' to
    // 'awaiting-user'" here.
    const ws = createWorkspace({ name: 'Quota resume', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    updateWorkspaceStatus(ws.id, 'brainstorming')
    updateWorkspaceStatus(ws.id, 'executing')
    updateWorkspaceStatus(ws.id, 'quota')
    const updated = updateWorkspaceStatus(ws.id, 'awaiting-user')
    expect(updated.status).toBe('awaiting-user')
  })
})

describe('deleteWorkspace(id)', () => {
  it('supprime le workspace', async () => {
    const { createWorkspace, deleteWorkspace, getWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Delete me', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    deleteWorkspace(ws.id)
    expect(getWorkspace(ws.id)).toBeNull()
  })

  it("ne lève pas d'erreur si le workspace n'existe pas", async () => {
    const { deleteWorkspace } = await import('../server/services/workspace-service.js')
    expect(() => deleteWorkspace('non-existent')).not.toThrow()
  })

  it('purges in-memory orchestrator state on delete', async () => {
    const { createWorkspace, deleteWorkspace } = await import('../server/services/workspace-service.js')
    const orchestrator = await import('../server/services/agent/orchestrator.js')
    const ws = createWorkspace({
      name: 'Cleanup',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'b-cleanup',
    })

    // Seed pending state directly into the orchestrator's internal Maps.
    orchestrator
      ._getPendingQueue()
      .set(ws.id, [
        { kind: 'question', agentSessionId: 's-zombie', toolCallId: 'tu-1', toolName: 'AskUserQuestion', input: {} },
      ])
    orchestrator._getSessionIds().set(ws.id, 'engine-sess-id')

    deleteWorkspace(ws.id)

    expect(orchestrator._getPendingQueue().has(ws.id)).toBe(false)
    expect(orchestrator._getSessionIds().has(ws.id)).toBe(false)
  })
})

describe('createTask(workspaceId, data)', () => {
  it("lève une erreur si le workspace n'existe pas", async () => {
    const { createTask } = await import('../server/services/workspace-service.js')
    expect(() => createTask('non-existent-ws-id', { title: 'Orphan task' })).toThrow(/Workspace not found/)
  })

  it('crée une tâche dans le workspace', async () => {
    const { createWorkspace, createTask } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const task = createTask(ws.id, { title: 'Ma tâche' })

    expect(task.id).toBeTruthy()
    expect(task.workspaceId).toBe(ws.id)
    expect(task.title).toBe('Ma tâche')
    expect(task.status).toBe('pending')
    expect(task.isAcceptanceCriterion).toBe(false)
    expect(task.sortOrder).toBe(0)
  })

  it('accepte isAcceptanceCriterion et sortOrder', async () => {
    const { createWorkspace, createTask } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const task = createTask(ws.id, { title: 'AC', isAcceptanceCriterion: true, sortOrder: 5 })

    expect(task.isAcceptanceCriterion).toBe(true)
    expect(task.sortOrder).toBe(5)
  })
})

describe('listTasks(workspaceId)', () => {
  it('retourne les tâches ordonnées par sort_order', async () => {
    const { createWorkspace, createTask, listTasks } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    createTask(ws.id, { title: 'Tâche C', sortOrder: 3 })
    createTask(ws.id, { title: 'Tâche A', sortOrder: 1 })
    createTask(ws.id, { title: 'Tâche B', sortOrder: 2 })

    const tasks = listTasks(ws.id)
    expect(tasks.length).toBe(3)
    expect(tasks[0].title).toBe('Tâche A')
    expect(tasks[1].title).toBe('Tâche B')
    expect(tasks[2].title).toBe('Tâche C')
  })

  it('retourne un tableau vide si aucune tâche', async () => {
    const { createWorkspace, listTasks } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    expect(listTasks(ws.id)).toEqual([])
  })
})

describe('updateTaskStatus(taskId, status)', () => {
  it('met à jour le status de la tâche', async () => {
    const { createWorkspace, createTask, updateTaskStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const task = createTask(ws.id, { title: 'Task' })

    const updated = updateTaskStatus(task.id, 'in_progress')
    expect(updated.status).toBe('in_progress')
  })

  it("lève une erreur si la tâche n'existe pas", async () => {
    const { updateTaskStatus } = await import('../server/services/workspace-service.js')
    expect(() => updateTaskStatus('ghost-task-id', 'done')).toThrow(/not found/)
  })
})

describe('updateTaskTitle(taskId, title)', () => {
  it("met à jour le titre d'une task", async () => {
    const { createWorkspace, createTask, updateTaskTitle, listTasks } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const task = createTask(ws.id, { title: 'Original', isAcceptanceCriterion: false })
    const updated = updateTaskTitle(task.id, 'Updated title')
    expect(updated.title).toBe('Updated title')
    expect(updated.id).toBe(task.id)
    const fetched = listTasks(ws.id)[0]
    expect(fetched.title).toBe('Updated title')
  })

  it("lève une erreur si la task n'existe pas pour updateTaskTitle", async () => {
    const { updateTaskTitle } = await import('../server/services/workspace-service.js')
    expect(() => updateTaskTitle('nonexistent', 'New')).toThrow(/not found/)
  })

  it('lève une erreur si le title est vide', async () => {
    const { createWorkspace, createTask, updateTaskTitle } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const task = createTask(ws.id, { title: 'Test', isAcceptanceCriterion: false })
    expect(() => updateTaskTitle(task.id, '')).toThrow(/empty/)
    expect(() => updateTaskTitle(task.id, '   ')).toThrow(/empty/)
  })
})

describe('deleteTask(taskId)', () => {
  it('supprime une task', async () => {
    const { createWorkspace, createTask, deleteTask, listTasks } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const task = createTask(ws.id, { title: 'To delete', isAcceptanceCriterion: false })
    deleteTask(task.id)
    expect(listTasks(ws.id)).toHaveLength(0)
  })

  it("ne lève pas d'erreur si la task à supprimer n'existe pas", async () => {
    const { deleteTask } = await import('../server/services/workspace-service.js')
    expect(() => deleteTask('nonexistent')).not.toThrow()
  })
})

describe('listSessions(workspaceId)', () => {
  it('retourne un tableau vide si aucune session', async () => {
    const { createWorkspace, listSessions } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    expect(listSessions(ws.id)).toEqual([])
  })

  it('retourne les sessions ordonnees par started_at DESC', async () => {
    const { createWorkspace, listSessions } = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })

    const db = getDb()
    db.prepare('INSERT INTO agent_sessions (id, workspace_id, pid, status, started_at) VALUES (?, ?, ?, ?, ?)').run(
      's1',
      ws.id,
      123,
      'completed',
      '2024-01-01T00:00:00Z',
    )
    db.prepare('INSERT INTO agent_sessions (id, workspace_id, pid, status, started_at) VALUES (?, ?, ?, ?, ?)').run(
      's2',
      ws.id,
      456,
      'running',
      '2024-01-02T00:00:00Z',
    )

    const sessions = listSessions(ws.id)
    expect(sessions.length).toBe(2)
    expect(sessions[0].id).toBe('s2')
    expect(sessions[1].id).toBe('s1')
    expect(sessions[0].workspaceId).toBe(ws.id)
    expect(sessions[0].pid).toBe(456)
    expect(sessions[0].status).toBe('running')
  })
})

describe('getLatestSession(workspaceId)', () => {
  it('retourne null si aucune session', async () => {
    const { createWorkspace, getLatestSession } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    expect(getLatestSession(ws.id)).toBeNull()
  })

  it('retourne la session la plus recente', async () => {
    const { createWorkspace, getLatestSession } = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })

    const db = getDb()
    db.prepare(
      'INSERT INTO agent_sessions (id, workspace_id, pid, engine_session_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', ws.id, 123, 'claude-abc', 'completed', '2024-01-01T00:00:00Z')
    db.prepare(
      'INSERT INTO agent_sessions (id, workspace_id, pid, engine_session_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s2', ws.id, 456, 'claude-def', 'running', '2024-01-02T00:00:00Z')

    const latest = getLatestSession(ws.id)
    expect(latest).not.toBeNull()
    expect(latest?.id).toBe('s2')
    expect(latest?.engineSessionId).toBe('claude-def')
  })
})

describe('getActiveSession(workspaceId)', () => {
  it('selects the original conversation after its resumed summary ends', async () => {
    const { createWorkspace, getActiveSession, listSessions } = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const insert = getDb().prepare(
      'INSERT INTO agent_sessions (id, workspace_id, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?)',
    )
    insert.run('original', ws.id, 'completed', '2026-09-17T09:00:00Z', '2026-09-17T10:06:00Z')
    insert.run('review', ws.id, 'completed', '2026-09-17T10:00:00Z', '2026-09-17T10:05:00Z')
    expect(getActiveSession(ws.id)?.id).toBe('original')
    expect(listSessions(ws.id).map((session) => session.id)).toEqual(['review', 'original'])
  })

  it('retourne null si aucune session', async () => {
    const { createWorkspace, getActiveSession } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    expect(getActiveSession(ws.id)).toBeNull()
  })

  it('ignore les sessions idle meme si elles sont plus recentes', async () => {
    const { createWorkspace, getActiveSession } = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })

    const db = getDb()
    // Completed session at T0
    db.prepare(
      'INSERT INTO agent_sessions (id, workspace_id, pid, engine_session_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-completed', ws.id, 100, 'claude-A', 'completed', '2024-01-01T00:00:00Z')
    // Idle session at T1 (more recent than the completed one)
    db.prepare(
      'INSERT INTO agent_sessions (id, workspace_id, pid, engine_session_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-idle', ws.id, null, null, 'idle', '2024-01-02T00:00:00Z')

    const active = getActiveSession(ws.id)
    expect(active?.id).toBe('s-completed')
  })

  it('privilegie la session running sur les completed plus recentes', async () => {
    const { createWorkspace, getActiveSession } = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })

    const db = getDb()
    db.prepare(
      'INSERT INTO agent_sessions (id, workspace_id, pid, engine_session_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-running', ws.id, 100, 'claude-R', 'running', '2024-01-01T00:00:00Z')
    db.prepare(
      'INSERT INTO agent_sessions (id, workspace_id, pid, engine_session_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-completed', ws.id, 200, 'claude-C', 'completed', '2024-01-02T00:00:00Z')

    const active = getActiveSession(ws.id)
    expect(active?.id).toBe('s-running')
  })

  it('retourne null si toutes les sessions sont idle', async () => {
    const { createWorkspace, createIdleSession, getActiveSession } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    createIdleSession(ws.id)
    createIdleSession(ws.id)
    expect(getActiveSession(ws.id)).toBeNull()
  })
})

describe('getWorkspaceWithTasks(id)', () => {
  it('retourne le workspace avec ses tâches', async () => {
    const { createWorkspace, createTask, getWorkspaceWithTasks } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    createTask(ws.id, { title: 'T1' })
    createTask(ws.id, { title: 'T2' })

    const result = getWorkspaceWithTasks(ws.id)
    expect(result).not.toBeNull()
    expect(result?.id).toBe(ws.id)
    expect(result?.tasks.length).toBe(2)
  })

  it("retourne null si le workspace n'existe pas", async () => {
    const { getWorkspaceWithTasks } = await import('../server/services/workspace-service.js')
    expect(getWorkspaceWithTasks('ghost')).toBeNull()
  })

  it('les tâches du workspace sont supprimées en cascade', async () => {
    const { createWorkspace, createTask, deleteWorkspace, listTasks } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'WS', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    createTask(ws.id, { title: 'T1' })
    deleteWorkspace(ws.id)
    // Après suppression, les tâches orphelines ne doivent plus exister
    expect(listTasks(ws.id)).toEqual([])
  })
})

// ── I6: updateWorkspaceName / updateWorkspaceModel / updateWorkspacePermissionMode throw on missing workspace ──

describe('updateWorkspaceName() throws when workspace not found', () => {
  it("lève une erreur si le workspace n'existe pas", async () => {
    const { updateWorkspaceName } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceName('nonexistent', 'New Name')).toThrow(/not found/)
  })
})

describe('updateWorkspaceModel() throws when workspace not found', () => {
  it("lève une erreur si le workspace n'existe pas", async () => {
    const { updateWorkspaceModel } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceModel('nonexistent', 'claude-sonnet-4-20250514')).toThrow(/not found/)
  })
})

describe('updateWorkspaceSourceBranch()', () => {
  it('updates the source branch and returns the updated row', async () => {
    const { createWorkspace, updateWorkspaceSourceBranch, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'rebase target',
      projectPath: '/tmp/proj',
      sourceBranch: 'develop',
      workingBranch: 'feature/test',
    })
    const updated = updateWorkspaceSourceBranch(ws.id, 'main')
    expect(updated.sourceBranch).toBe('main')
    expect(getWorkspace(ws.id)?.sourceBranch).toBe('main')
  })

  it('throws when the workspace does not exist', async () => {
    const { updateWorkspaceSourceBranch } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceSourceBranch('nonexistent', 'main')).toThrow(/not found/)
  })

  it('rejects an empty source branch', async () => {
    const { createWorkspace, updateWorkspaceSourceBranch } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'empty branch test',
      projectPath: '/tmp/proj-empty',
      sourceBranch: 'develop',
      workingBranch: 'feature/test',
    })
    expect(() => updateWorkspaceSourceBranch(ws.id, '   ')).toThrow(/empty/i)
  })
})

describe('updateWorkspaceReasoningEffort() throws when workspace not found', () => {
  it("lève une erreur si le workspace n'existe pas", async () => {
    const { updateWorkspaceReasoningEffort } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceReasoningEffort('nonexistent', 'high')).toThrow(/not found/)
  })
})

describe('updateWorkspaceReasoningEffort()', () => {
  it('met à jour le niveau de raisonnement', async () => {
    const { createWorkspace, updateWorkspaceReasoningEffort } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Reasoning', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    const updated = updateWorkspaceReasoningEffort(ws.id, 'max')
    expect(updated.reasoningEffort).toBe('max')
  })
})

describe('updateWorkspaceFields()', () => {
  it('updates multiple fields in one operation', async () => {
    const { createWorkspace, updateWorkspaceFields } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Original', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })

    const updated = updateWorkspaceFields(ws.id, {
      model: 'new-model',
      reasoningEffort: 'high',
      name: '  New   name  ',
      description: '  concise  ',
    })

    expect(updated).toMatchObject({
      model: 'new-model',
      reasoningEffort: 'high',
      name: 'New name',
      description: 'concise',
    })
  })

  it('does not persist an earlier field when a later field is invalid', async () => {
    const { createWorkspace, getWorkspace, updateWorkspaceFields } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'Original',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'b',
      model: 'original-model',
    })

    expect(() => updateWorkspaceFields(ws.id, { model: 'new-model', description: 'x'.repeat(201) })).toThrow(/200/)
    expect(getWorkspace(ws.id)?.model).toBe('original-model')
  })
})

describe('updateAgentPermissionMode() throws when workspace not found', () => {
  it("lève une erreur si le workspace n'existe pas", async () => {
    const { updateAgentPermissionMode } = await import('../server/services/workspace-service.js')
    expect(() => updateAgentPermissionMode('nonexistent', 'plan')).toThrow(/not found/)
  })
})

// ── Gap 8: toutes les transitions de status valides ───────────────────────────

describe('updateWorkspaceStatus() — transitions clés non couvertes', () => {
  it('executing → quota', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'T1', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    // created → idle → executing → quota
    updateWorkspaceStatus(ws.id, 'idle')
    updateWorkspaceStatus(ws.id, 'executing')
    const updated = updateWorkspaceStatus(ws.id, 'quota')
    expect(updated.status).toBe('quota')
  })

  it('quota → executing', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'T2', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    // created → idle → executing → quota → executing
    updateWorkspaceStatus(ws.id, 'idle')
    updateWorkspaceStatus(ws.id, 'executing')
    updateWorkspaceStatus(ws.id, 'quota')
    const updated = updateWorkspaceStatus(ws.id, 'executing')
    expect(updated.status).toBe('executing')
  })

  it('error → idle', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'T3', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    // created → error → idle
    updateWorkspaceStatus(ws.id, 'error')
    const updated = updateWorkspaceStatus(ws.id, 'idle')
    expect(updated.status).toBe('idle')
  })

  it('brainstorming → completed', async () => {
    const { createWorkspace, updateWorkspaceStatus } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'T4', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    // created → brainstorming → completed
    updateWorkspaceStatus(ws.id, 'brainstorming')
    const updated = updateWorkspaceStatus(ws.id, 'completed')
    expect(updated.status).toBe('completed')
  })
})

describe('archiveWorkspace()', () => {
  it('sets archivedAt on an active workspace', async () => {
    const { createWorkspace, archiveWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'To archive',
      projectPath: '/tmp/a',
      sourceBranch: 'main',
      workingBranch: 'feat/a',
    })
    expect(ws.archivedAt).toBeNull()

    const archived = archiveWorkspace(ws.id)
    expect(archived.archivedAt).toBeTruthy()
    expect(typeof archived.archivedAt).toBe('string')
    expect(new Date(archived.archivedAt!).toString()).not.toBe('Invalid Date')
  })

  it('preserves status when archiving', async () => {
    const { createWorkspace, updateWorkspaceStatus, archiveWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'Keeps status',
      projectPath: '/tmp/b',
      sourceBranch: 'main',
      workingBranch: 'feat/b',
    })
    updateWorkspaceStatus(ws.id, 'idle')
    const archived = archiveWorkspace(ws.id)
    expect(archived.status).toBe('idle')
  })

  it('throws when workspace not found', async () => {
    const { archiveWorkspace } = await import('../server/services/workspace-service.js')
    expect(() => archiveWorkspace('nope')).toThrow(/not found/)
  })

  it('throws when already archived', async () => {
    const { createWorkspace, archiveWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Twice',
      projectPath: '/tmp/c',
      sourceBranch: 'main',
      workingBranch: 'feat/c',
    })
    archiveWorkspace(ws.id)
    expect(() => archiveWorkspace(ws.id)).toThrow(/already archived/)
  })
})

describe('unarchiveWorkspace()', () => {
  it('clears archivedAt and preserves status', async () => {
    const { createWorkspace, updateWorkspaceStatus, archiveWorkspace, unarchiveWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'Restore me',
      projectPath: '/tmp/r',
      sourceBranch: 'main',
      workingBranch: 'feat/r',
    })
    updateWorkspaceStatus(ws.id, 'idle')
    archiveWorkspace(ws.id)
    const restored = unarchiveWorkspace(ws.id)
    expect(restored.archivedAt).toBeNull()
    expect(restored.status).toBe('idle')
  })

  it('throws when workspace not found', async () => {
    const { unarchiveWorkspace } = await import('../server/services/workspace-service.js')
    expect(() => unarchiveWorkspace('nope')).toThrow(/not found/)
  })

  it('throws when not archived', async () => {
    const { createWorkspace, unarchiveWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Active',
      projectPath: '/tmp/x',
      sourceBranch: 'main',
      workingBranch: 'feat/x',
    })
    expect(() => unarchiveWorkspace(ws.id)).toThrow(/not archived/)
  })
})

describe('listWorkspaces() and listArchivedWorkspaces()', () => {
  it('listWorkspaces() defaults to excluding archived', async () => {
    const { createWorkspace, archiveWorkspace, listWorkspaces } = await import(
      '../server/services/workspace-service.js'
    )
    const active = createWorkspace({
      name: 'Active',
      projectPath: '/tmp/a1',
      sourceBranch: 'main',
      workingBranch: 'feat/a1',
    })
    const toArchive = createWorkspace({
      name: 'Archived',
      projectPath: '/tmp/a2',
      sourceBranch: 'main',
      workingBranch: 'feat/a2',
    })
    archiveWorkspace(toArchive.id)

    const list = listWorkspaces()
    expect(list.map((w) => w.id)).toContain(active.id)
    expect(list.map((w) => w.id)).not.toContain(toArchive.id)
  })

  it('listWorkspaces(true) includes archived', async () => {
    const { createWorkspace, archiveWorkspace, listWorkspaces } = await import(
      '../server/services/workspace-service.js'
    )
    const toArchive = createWorkspace({
      name: 'Archived',
      projectPath: '/tmp/a3',
      sourceBranch: 'main',
      workingBranch: 'feat/a3',
    })
    archiveWorkspace(toArchive.id)
    const list = listWorkspaces(true)
    expect(list.map((w) => w.id)).toContain(toArchive.id)
  })

  it('listArchivedWorkspaces() returns only archived, sorted by archived_at DESC', async () => {
    const { createWorkspace, archiveWorkspace, listArchivedWorkspaces } = await import(
      '../server/services/workspace-service.js'
    )
    const first = createWorkspace({
      name: 'First archived',
      projectPath: '/tmp/la1',
      sourceBranch: 'main',
      workingBranch: 'feat/la1',
    })
    archiveWorkspace(first.id)
    await new Promise((r) => setTimeout(r, 10))
    const second = createWorkspace({
      name: 'Second archived',
      projectPath: '/tmp/la2',
      sourceBranch: 'main',
      workingBranch: 'feat/la2',
    })
    archiveWorkspace(second.id)
    const active = createWorkspace({
      name: 'Still active',
      projectPath: '/tmp/la3',
      sourceBranch: 'main',
      workingBranch: 'feat/la3',
    })

    const archived = listArchivedWorkspaces()
    expect(archived.map((w) => w.id)).toEqual([second.id, first.id])
    expect(archived.map((w) => w.id)).not.toContain(active.id)
  })

  it('getWorkspace() still returns archived workspaces', async () => {
    const { createWorkspace, archiveWorkspace, getWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Hidden but gettable',
      projectPath: '/tmp/hg',
      sourceBranch: 'main',
      workingBranch: 'feat/hg',
    })
    archiveWorkspace(ws.id)
    const found = getWorkspace(ws.id)
    expect(found).not.toBeNull()
    expect(found?.archivedAt).toBeTruthy()
  })
})

describe('markWorkspaceRead() / markWorkspaceUnread()', () => {
  it('new workspace has hasUnread = false by default', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'Unread test',
      projectPath: '/tmp/ur',
      sourceBranch: 'main',
      workingBranch: 'feat/ur',
    })
    expect(ws.hasUnread).toBe(false)
  })

  it('markWorkspaceUnread sets has_unread to 1', async () => {
    const { createWorkspace, getWorkspace, markWorkspaceUnread } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'Mark unread',
      projectPath: '/tmp/mu',
      sourceBranch: 'main',
      workingBranch: 'feat/mu',
    })
    markWorkspaceUnread(ws.id)
    const found = getWorkspace(ws.id)
    expect(found?.hasUnread).toBe(true)
  })

  it('markWorkspaceRead sets has_unread to 0', async () => {
    const { createWorkspace, getWorkspace, markWorkspaceUnread, markWorkspaceRead } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'Mark read',
      projectPath: '/tmp/mr',
      sourceBranch: 'main',
      workingBranch: 'feat/mr',
    })
    markWorkspaceUnread(ws.id)
    markWorkspaceRead(ws.id)
    const found = getWorkspace(ws.id)
    expect(found?.hasUnread).toBe(false)
  })
})

describe('createIdleSession()', () => {
  it('insère une session idle et la retourne avec name=null', async () => {
    const { createWorkspace, createIdleSession } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'WS',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'bci1',
    })
    const session = createIdleSession(ws.id)
    expect(session.id).toBeTruthy()
    expect(session.workspaceId).toBe(ws.id)
    expect(session.status).toBe('idle')
    expect(session.pid).toBeNull()
    expect(session.engineSessionId).toBeNull()
    expect(session.name).toBeNull()
    expect(session.endedAt).toBeNull()
  })

  it('est visible dans listSessions()', async () => {
    const { createWorkspace, createIdleSession, listSessions } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'WS',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'bci2',
    })
    createIdleSession(ws.id)
    const sessions = listSessions(ws.id)
    expect(sessions.length).toBe(1)
    expect(sessions[0].status).toBe('idle')
    expect(sessions[0].name).toBeNull()
  })
})

describe('setFavorite / unsetFavorite', () => {
  it('setFavorite sets favoritedAt to an ISO timestamp and bumps updatedAt', async () => {
    const { createWorkspace, setFavorite } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Fav', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    expect(ws.favoritedAt).toBeNull()

    await new Promise((r) => setTimeout(r, 10))

    const favorited = setFavorite(ws.id)
    expect(favorited.favoritedAt).not.toBeNull()
    expect(typeof favorited.favoritedAt).toBe('string')
    expect(new Date(favorited.favoritedAt!).toString()).not.toBe('Invalid Date')
    expect(favorited.updatedAt > ws.updatedAt).toBe(true)
  })

  it('setFavorite is idempotent — calling twice refreshes the timestamp', async () => {
    const { createWorkspace, setFavorite } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Fav2', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b2' })

    const first = setFavorite(ws.id)
    expect(first.favoritedAt).not.toBeNull()

    await new Promise((r) => setTimeout(r, 10))

    const second = setFavorite(ws.id)
    expect(second.favoritedAt).not.toBeNull()
    // The second call must have produced a strictly later timestamp
    expect(second.favoritedAt! > first.favoritedAt!).toBe(true)
  })

  it("setFavorite throws Workspace '<id>' not found on unknown id", async () => {
    const { setFavorite } = await import('../server/services/workspace-service.js')
    expect(() => setFavorite('ghost-id')).toThrow("Workspace 'ghost-id' not found")
  })

  it('unsetFavorite clears favoritedAt and bumps updatedAt', async () => {
    const { createWorkspace, setFavorite, unsetFavorite } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'Unfav', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b3' })

    const favorited = setFavorite(ws.id)
    expect(favorited.favoritedAt).not.toBeNull()

    await new Promise((r) => setTimeout(r, 10))

    const unfavorited = unsetFavorite(ws.id)
    expect(unfavorited.favoritedAt).toBeNull()
    expect(unfavorited.updatedAt > favorited.updatedAt).toBe(true)
  })

  it('unsetFavorite is idempotent on a non-favorite (returns workspace with favoritedAt === null)', async () => {
    const { createWorkspace, unsetFavorite } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'NonFav', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b4' })
    expect(ws.favoritedAt).toBeNull()

    const before = ws.updatedAt

    await new Promise((r) => setTimeout(r, 10))

    const result = unsetFavorite(ws.id)
    expect(result.favoritedAt).toBeNull()
    // updated_at still gets bumped even on a non-favorite
    expect(result.updatedAt).not.toBe(before)
  })

  it("unsetFavorite throws Workspace '<id>' not found on unknown id", async () => {
    const { unsetFavorite } = await import('../server/services/workspace-service.js')
    expect(() => unsetFavorite('ghost-id')).toThrow("Workspace 'ghost-id' not found")
  })
})

describe('pr-watch opt-out', () => {
  it('setPrWatchDisabled sets a timestamp', async () => {
    const { createWorkspace, setPrWatchDisabled } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'W', projectPath: '/tmp/w', sourceBranch: 'main', workingBranch: 'feat/w' })
    expect(ws.prWatchDisabledAt).toBeNull()
    const updated = setPrWatchDisabled(ws.id)
    expect(updated.prWatchDisabledAt).not.toBeNull()
  })

  it('setPrWatchEnabled clears the timestamp', async () => {
    const { createWorkspace, setPrWatchDisabled, setPrWatchEnabled } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'W2', projectPath: '/tmp/w2', sourceBranch: 'main', workingBranch: 'feat/w2' })
    setPrWatchDisabled(ws.id)
    const updated = setPrWatchEnabled(ws.id)
    expect(updated.prWatchDisabledAt).toBeNull()
  })

  it('setPrWatchDisabled throws on unknown workspace id', async () => {
    const { setPrWatchDisabled } = await import('../server/services/workspace-service.js')
    expect(() => setPrWatchDisabled('nonexistent')).toThrow(/not found/)
  })

  it('setPrWatchEnabled throws on unknown workspace id', async () => {
    const { setPrWatchEnabled } = await import('../server/services/workspace-service.js')
    expect(() => setPrWatchEnabled('nonexistent')).toThrow(/not found/)
  })
})

describe('renameSession()', () => {
  it('met à jour le name de la session', async () => {
    const { createWorkspace, createIdleSession, listSessions, renameSession } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'WS',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'brs1',
    })
    const session = createIdleSession(ws.id)
    renameSession(session.id, ws.id, 'Mon nom custom')
    const sessions = listSessions(ws.id)
    expect(sessions[0].name).toBe('Mon nom custom')
  })

  it('retourne la session mise à jour', async () => {
    const { createWorkspace, createIdleSession, renameSession } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'WS',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'brs2',
    })
    const session = createIdleSession(ws.id)
    const updated = renameSession(session.id, ws.id, 'Nouveau nom')
    expect(updated).not.toBeNull()
    expect(updated!.name).toBe('Nouveau nom')
  })

  it('retourne null si la session est introuvable', async () => {
    const { renameSession } = await import('../server/services/workspace-service.js')
    const result = renameSession('unknown-id', 'unknown-ws', 'test')
    expect(result).toBeNull()
  })

  it('retourne null si la session appartient à un autre workspace', async () => {
    const { createWorkspace, createIdleSession, renameSession } = await import(
      '../server/services/workspace-service.js'
    )
    const wsA = createWorkspace({
      name: 'WS-A',
      projectPath: '/pa',
      sourceBranch: 'main',
      workingBranch: 'brs-a',
    })
    const wsB = createWorkspace({
      name: 'WS-B',
      projectPath: '/pb',
      sourceBranch: 'main',
      workingBranch: 'brs-b',
    })
    const sessionA = createIdleSession(wsA.id)
    // Try to rename sessionA using wsB.id → must fail
    const result = renameSession(sessionA.id, wsB.id, 'pwned')
    expect(result).toBeNull()
  })
})

describe('deleteSession()', () => {
  it('deletes a stopped session and only its persisted events', async () => {
    const {
      createWorkspace,
      createIdleSession,
      deleteSession,
      getWorkspace,
      listSessions,
      updateWorkspaceEngineConfiguration,
    } = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = createWorkspace({
      name: 'delete-session',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'delete',
    })
    const session = createIdleSession(ws.id)
    const db = getDb()
    db.prepare(
      'INSERT INTO ws_events (id, workspace_id, type, payload, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('event-for-session', ws.id, 'user:message', '{"content":"remove"}', session.id, new Date().toISOString())
    db.prepare(
      'INSERT INTO ws_events (id, workspace_id, type, payload, session_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
    ).run('workspace-event', ws.id, 'agent:event', '{"kind":"message:text"}', new Date().toISOString())

    updateWorkspaceEngineConfiguration(ws.id, 'codex', 'gpt-5.6-terra', 'high', 'plan')
    const codexSession = createIdleSession(ws.id)
    expect(deleteSession(codexSession.id, ws.id)).toBe(true)
    expect(getWorkspace(ws.id)?.engine).toBe('claude-code')

    expect(deleteSession(session.id, ws.id)).toBe(true)
    expect(listSessions(ws.id)).toEqual([])
    expect(db.prepare("SELECT id FROM ws_events WHERE id = 'event-for-session'").get()).toBeUndefined()
    expect(db.prepare("SELECT id FROM ws_events WHERE id = 'workspace-event'").get()).toEqual({ id: 'workspace-event' })
  })
})

describe('setWorkspaceTags(id, tags)', () => {
  it('stores the normalized tag list on the workspace', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'tags-test', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    const updated = setWorkspaceTags(ws.id, ['bug', 'urgent'])
    expect(updated.tags).toEqual(['bug', 'urgent'])
  })

  it('trims whitespace and drops empty strings', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'trim', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    const updated = setWorkspaceTags(ws.id, ['  bug  ', '', '   ', 'feature'])
    expect(updated.tags).toEqual(['bug', 'feature'])
  })

  it('deduplicates identical tags (after trim)', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'dedupe', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    const updated = setWorkspaceTags(ws.id, ['bug', 'BUG', 'bug ', ' bug'])
    // Trim yields the same value; case mismatch is intentionally kept as-is (case-sensitive).
    expect(updated.tags).toEqual(['bug', 'BUG'])
  })

  it('drops tags longer than 50 characters', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'long', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    const updated = setWorkspaceTags(ws.id, ['ok', 'x'.repeat(51)])
    expect(updated.tags).toEqual(['ok'])
  })

  it('caps the total number of tags at 50', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'many', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    const hundred = Array.from({ length: 100 }, (_, i) => `tag-${i}`)
    const updated = setWorkspaceTags(ws.id, hundred)
    expect(updated.tags).toHaveLength(50)
    expect(updated.tags[0]).toBe('tag-0')
    expect(updated.tags[49]).toBe('tag-49')
  })

  it('silently filters non-string values from the input', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'mixed', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    // Tolerant normalization — but see the route test for the strict 400 rejection.
    const updated = setWorkspaceTags(ws.id, ['bug', 42 as unknown as string, 'urgent'])
    expect(updated.tags).toEqual(['bug', 'urgent'])
  })

  it('bumps updatedAt on write', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'ua', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    const before = ws.updatedAt
    await new Promise((r) => setTimeout(r, 10))
    const updated = setWorkspaceTags(ws.id, ['bug'])
    expect(updated.updatedAt).not.toBe(before)
  })

  it('throws "Workspace \'<id>\' not found" on unknown id', async () => {
    const { setWorkspaceTags } = await import('../server/services/workspace-service.js')
    expect(() => setWorkspaceTags('does-not-exist', ['bug'])).toThrow("Workspace 'does-not-exist' not found")
  })

  it('allows clearing tags by passing an empty array', async () => {
    const { createWorkspace, setWorkspaceTags } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'clear', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    setWorkspaceTags(ws.id, ['bug'])
    const cleared = setWorkspaceTags(ws.id, [])
    expect(cleared.tags).toEqual([])
  })
})

describe('updateAgentPermissionMode(id, mode)', () => {
  it('defaults to bypass on a freshly created workspace', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({ name: 'p', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    expect(ws.agentPermissionMode).toBe('bypass')
  })

  it('honors an explicit agentPermissionMode at creation time', async () => {
    const { createWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'p',
      projectPath: '/p',
      sourceBranch: 'main',
      workingBranch: 'f',
      agentPermissionMode: 'plan',
    })
    expect(ws.agentPermissionMode).toBe('plan')
  })

  it('flips the mode to strict and reads it back', async () => {
    const { createWorkspace, updateAgentPermissionMode, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'p', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    updateAgentPermissionMode(ws.id, 'strict')
    expect(getWorkspace(ws.id)?.agentPermissionMode).toBe('strict')
  })

  it('flips through interactive then back to bypass', async () => {
    const { createWorkspace, updateAgentPermissionMode, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'p', projectPath: '/p', sourceBranch: 'main', workingBranch: 'f' })
    updateAgentPermissionMode(ws.id, 'interactive')
    expect(getWorkspace(ws.id)?.agentPermissionMode).toBe('interactive')
    updateAgentPermissionMode(ws.id, 'bypass')
    expect(getWorkspace(ws.id)?.agentPermissionMode).toBe('bypass')
  })

  it('throws on unknown workspace id', async () => {
    const { updateAgentPermissionMode } = await import('../server/services/workspace-service.js')
    expect(() => updateAgentPermissionMode('nope', 'strict')).toThrow("Workspace 'nope' not found")
  })
})

describe('updateWorktreePath(id, newPath)', () => {
  it('updates worktree_path and updated_at', async () => {
    const { createWorkspace, updateWorktreePath, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'Move me', projectPath: '/p', sourceBranch: 'main', workingBranch: 'b' })
    await new Promise((r) => setTimeout(r, 10))
    const updated = updateWorktreePath(ws.id, '/p/.worktrees/renamed')
    expect(updated.worktreePath).toBe('/p/.worktrees/renamed')
    expect(updated.updatedAt > ws.updatedAt).toBe(true)
    expect(getWorkspace(ws.id)?.worktreePath).toBe('/p/.worktrees/renamed')
  })

  it("throws when the workspace doesn't exist", async () => {
    const { updateWorktreePath } = await import('../server/services/workspace-service.js')
    expect(() => updateWorktreePath('ghost', '/x')).toThrow(/not found/)
  })
})

describe('updateWorkspaceDescription()', () => {
  it('updates the description and returns the updated workspace', async () => {
    const { createWorkspace, updateWorkspaceDescription, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    const updated = updateWorkspaceDescription(ws.id, 'Investigating SERVICE-1600')
    expect(updated.description).toBe('Investigating SERVICE-1600')
    expect(getWorkspace(ws.id)?.description).toBe('Investigating SERVICE-1600')
  })

  it('trims input', async () => {
    const { createWorkspace, updateWorkspaceDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    const updated = updateWorkspaceDescription(ws.id, '  hello  ')
    expect(updated.description).toBe('hello')
  })

  it('accepts exactly 200 chars after trim (whitespace padding does not count toward the limit)', async () => {
    const { createWorkspace, updateWorkspaceDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    const body = 'x'.repeat(200)
    const padded = `   ${body}   `
    const updated = updateWorkspaceDescription(ws.id, padded)
    expect(updated.description).toBe(body)
    expect(updated.description?.length).toBe(200)
  })

  it('clears the column when given empty string after trim', async () => {
    const { createWorkspace, updateWorkspaceDescription, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    updateWorkspaceDescription(ws.id, 'first value')
    const cleared = updateWorkspaceDescription(ws.id, '   ')
    expect(cleared.description).toBeNull()
    expect(getWorkspace(ws.id)?.description).toBeNull()
  })

  it('clears the column when given null', async () => {
    const { createWorkspace, updateWorkspaceDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    updateWorkspaceDescription(ws.id, 'first value')
    const cleared = updateWorkspaceDescription(ws.id, null)
    expect(cleared.description).toBeNull()
  })

  it('throws when description exceeds 200 chars after trim', async () => {
    const { createWorkspace, updateWorkspaceDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    const tooLong = 'x'.repeat(201)
    expect(() => updateWorkspaceDescription(ws.id, tooLong)).toThrowError(/200/)
  })

  it('throws when workspace not found', async () => {
    const { updateWorkspaceDescription } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceDescription('does-not-exist', 'hi')).toThrowError(/not found/)
  })
})

describe('updateWorkspaceAgentDescription()', () => {
  it('updates the agent_description and returns the updated workspace', async () => {
    const { createWorkspace, updateWorkspaceAgentDescription, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    const updated = updateWorkspaceAgentDescription(ws.id, 'Investigating SERVICE-1600')
    expect(updated.agentDescription).toBe('Investigating SERVICE-1600')
    expect(getWorkspace(ws.id)?.agentDescription).toBe('Investigating SERVICE-1600')
  })

  it('does NOT touch the user description', async () => {
    const { createWorkspace, updateWorkspaceDescription, updateWorkspaceAgentDescription, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    updateWorkspaceDescription(ws.id, 'user value')
    updateWorkspaceAgentDescription(ws.id, 'agent value')
    const fresh = getWorkspace(ws.id)
    expect(fresh?.description).toBe('user value')
    expect(fresh?.agentDescription).toBe('agent value')
  })

  it('trims input', async () => {
    const { createWorkspace, updateWorkspaceAgentDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    const updated = updateWorkspaceAgentDescription(ws.id, '  hello  ')
    expect(updated.agentDescription).toBe('hello')
  })

  it('clears the column when given empty string after trim', async () => {
    const { createWorkspace, updateWorkspaceAgentDescription, getWorkspace } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    updateWorkspaceAgentDescription(ws.id, 'first value')
    const cleared = updateWorkspaceAgentDescription(ws.id, '   ')
    expect(cleared.agentDescription).toBeNull()
    expect(getWorkspace(ws.id)?.agentDescription).toBeNull()
  })

  it('clears the column when given null', async () => {
    const { createWorkspace, updateWorkspaceAgentDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    updateWorkspaceAgentDescription(ws.id, 'first value')
    const cleared = updateWorkspaceAgentDescription(ws.id, null)
    expect(cleared.agentDescription).toBeNull()
  })

  it('throws when description exceeds 200 chars after trim', async () => {
    const { createWorkspace, updateWorkspaceAgentDescription } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    expect(() => updateWorkspaceAgentDescription(ws.id, 'x'.repeat(201))).toThrowError(/200/)
  })

  it('throws when workspace not found', async () => {
    const { updateWorkspaceAgentDescription } = await import('../server/services/workspace-service.js')
    expect(() => updateWorkspaceAgentDescription('does-not-exist', 'hi')).toThrowError(/not found/)
  })
})

describe('setInitialPrompt() / clearInitialPrompt()', () => {
  it('defaults initialPrompt to null on a fresh workspace', async () => {
    const { createWorkspace, getWorkspace } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    expect(getWorkspace(ws.id)?.initialPrompt).toBeNull()
  })

  it('persists the prompt and reads it back via getWorkspace()', async () => {
    const { createWorkspace, getWorkspace, setInitialPrompt } = await import('../server/services/workspace-service.js')
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    setInitialPrompt(ws.id, 'a long brainstorm prompt')
    expect(getWorkspace(ws.id)?.initialPrompt).toBe('a long brainstorm prompt')
  })

  it('clearInitialPrompt() resets the column to null', async () => {
    const { createWorkspace, getWorkspace, setInitialPrompt, clearInitialPrompt } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({
      name: 'W',
      projectPath: '/tmp/p',
      sourceBranch: 'main',
      workingBranch: 'feature/x',
    })
    setInitialPrompt(ws.id, 'pending')
    clearInitialPrompt(ws.id)
    expect(getWorkspace(ws.id)?.initialPrompt).toBeNull()
  })

  it('throws when workspace not found', async () => {
    const { setInitialPrompt } = await import('../server/services/workspace-service.js')
    expect(() => setInitialPrompt('does-not-exist', 'x')).toThrowError(/not found/)
  })
})

describe('archiveWorkspace + deleteWorkspace — cron cascade', () => {
  it('cancels all crons of a workspace on archive', async () => {
    const { createWorkspace, archiveWorkspace } = await import('../server/services/workspace-service.js')
    const cronService = await import('../server/services/cron-service.js')
    const ws = createWorkspace({ name: 'W', projectPath: '/tmp/p', sourceBranch: 'main', workingBranch: 'feature/x' })
    cronService.arm(ws.id, { expression: '@hourly', prompt: 'a' })
    cronService.arm(ws.id, { expression: '@daily', prompt: 'b' })
    expect(cronService.listForWorkspace(ws.id)).toHaveLength(2)

    archiveWorkspace(ws.id)

    expect(cronService.listForWorkspace(ws.id)).toHaveLength(0)
  })

  it('cancels all crons of a workspace on delete', async () => {
    const { createWorkspace, deleteWorkspace } = await import('../server/services/workspace-service.js')
    const cronService = await import('../server/services/cron-service.js')
    const ws = createWorkspace({ name: 'W', projectPath: '/tmp/p', sourceBranch: 'main', workingBranch: 'feature/x' })
    cronService.arm(ws.id, { expression: '@hourly', prompt: 'a' })
    expect(cronService.listForWorkspace(ws.id)).toHaveLength(1)

    deleteWorkspace(ws.id)

    expect(cronService.listForWorkspace(ws.id)).toHaveLength(0)
  })
})

describe('dismissPrAttention() / restorePrAttention()', () => {
  it('dismiss records the timestamp, restore clears it back to null', async () => {
    const { createWorkspace, getWorkspace, dismissPrAttention, restorePrAttention } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'W', projectPath: '/tmp/p', sourceBranch: 'main', workingBranch: 'feature/x' })
    expect(getWorkspace(ws.id)?.prCiFailureDismissedAt).toBeNull()

    dismissPrAttention(ws.id, 'ci-failed', '2026-06-11T10:00:00.000Z')
    expect(getWorkspace(ws.id)?.prCiFailureDismissedAt).toBe('2026-06-11T10:00:00.000Z')

    restorePrAttention(ws.id, 'ci-failed')
    expect(getWorkspace(ws.id)?.prCiFailureDismissedAt).toBeNull()
  })

  it('restore targets the right column per kind', async () => {
    const { createWorkspace, getWorkspace, dismissPrAttention, restorePrAttention } = await import(
      '../server/services/workspace-service.js'
    )
    const ws = createWorkspace({ name: 'W', projectPath: '/tmp/p', sourceBranch: 'main', workingBranch: 'feature/x' })
    dismissPrAttention(ws.id, 'changes-requested', '2026-06-11T10:00:00.000Z')
    dismissPrAttention(ws.id, 'ci-failed', '2026-06-11T10:00:00.000Z')

    restorePrAttention(ws.id, 'changes-requested')
    expect(getWorkspace(ws.id)?.prChangesDismissedAt).toBeNull()
    // The other column must be untouched.
    expect(getWorkspace(ws.id)?.prCiFailureDismissedAt).toBe('2026-06-11T10:00:00.000Z')
  })

  it('throws when the workspace does not exist', async () => {
    const { restorePrAttention } = await import('../server/services/workspace-service.js')
    expect(() => restorePrAttention('nope', 'ci-failed')).toThrow("Workspace 'nope' not found")
  })
})

describe('recomputeSessionMetrics()', () => {
  it('rebuilds a session metric row after events were deleted without the session', async () => {
    const { getDb } = await import('../server/db/index.js')
    const { recomputeSessionMetrics } = await import('../server/services/workspace-service.js')
    const db = getDb()
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO workspaces (id, name, project_path, source_branch, working_branch, model, created_at, updated_at)
       VALUES ('ws-1', 'w', '/tmp/w', 'main', 'feature/w', 'claude-opus-4-8', ?, ?)`,
    ).run(now, now)
    db.prepare(
      "INSERT INTO agent_sessions (id, workspace_id, status, started_at) VALUES ('s-1', 'ws-1', 'completed', ?)",
    ).run(now)
    const insert = db.prepare(
      'INSERT INTO ws_events (id, workspace_id, type, payload, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    insert.run('e1', 'ws-1', 'agent:event', '{"kind":"tool:call"}', 's-1', now)
    insert.run('e2', 'ws-1', 'agent:event', '{"kind":"tool:call"}', 's-1', now)
    insert.run('e3', 'ws-1', 'agent:event', '{"kind":"error"}', 's-1', now)

    expect(db.prepare('SELECT tool_calls, errors FROM session_event_metrics').get()).toEqual({
      tool_calls: 2,
      errors: 1,
    })

    // No AFTER DELETE trigger any more: the stored row goes stale on purpose.
    db.prepare("DELETE FROM ws_events WHERE id = 'e3'").run()
    expect(db.prepare('SELECT tool_calls, errors FROM session_event_metrics').get()).toEqual({
      tool_calls: 2,
      errors: 1,
    })

    recomputeSessionMetrics('ws-1', 's-1')
    expect(db.prepare('SELECT tool_calls, errors FROM session_event_metrics').get()).toEqual({
      tool_calls: 2,
      errors: 0,
    })
  })
})

describe('workspace workflow policy snapshots', () => {
  it('persists independent preferences and validates updates without modifying permissions', async () => {
    const { createWorkspace, getWorkspace, updateWorkspaceFields } = await import(
      '../server/services/workspace-service.js'
    )
    const workspace = createWorkspace({
      name: 'Policy',
      projectPath: '/repo',
      sourceBranch: 'main',
      workingBranch: 'policy',
      agentPermissionMode: 'plan',
      workflowPolicy: { commit: 'automatic' },
    })
    expect(getWorkspace(workspace.id)?.workflowPolicy).toEqual({
      commit: 'automatic',
      push: 'manual',
      publish: 'manual',
    })
    const updated = updateWorkspaceFields(workspace.id, {
      workflowPolicy: { commit: 'manual', push: 'automatic', publish: 'manual' },
    })
    expect(updated.agentPermissionMode).toBe('plan')
    expect(updated.workflowPolicy).toEqual({ commit: 'manual', push: 'automatic', publish: 'manual' })
    expect(() => updateWorkspaceFields(workspace.id, { workflowPolicy: { merge: 'automatic' } as never })).toThrow(
      'Invalid workflowPolicy',
    )
    expect(getWorkspace(workspace.id)?.workflowPolicy).toEqual(updated.workflowPolicy)
  })
})

describe('workspace notification prefs', () => {
  async function setup() {
    const svc = await import('../server/services/workspace-service.js')
    const { getDb } = await import('../server/db/index.js')
    const ws = svc.createWorkspace({ name: 'N', projectPath: '/tmp/n', sourceBranch: 'main', workingBranch: 'n' })
    return { svc, db: getDb(), ws }
  }
  const muted = { muteBrowser: true, muteSound: true, muteToast: false, muteDrawer: false, keepQuestions: true }

  it('maps NULL and invalid JSON to the default', async () => {
    const { svc, db, ws } = await setup()
    const def = { muteBrowser: false, muteSound: false, muteToast: false, muteDrawer: false, keepQuestions: false }
    expect(ws.notificationPrefs).toEqual(def)
    db.prepare("UPDATE workspaces SET notification_prefs = '{bad' WHERE id = ?").run(ws.id)
    expect(svc.getWorkspace(ws.id)?.notificationPrefs).toEqual(def)
  })

  it.each(['[]', '"muteSound"', '[{"muteSound":true}]'])('maps a stored %s to the default', async (raw) => {
    const { svc, db, ws } = await setup()
    db.prepare('UPDATE workspaces SET notification_prefs = ? WHERE id = ?').run(raw, ws.id)
    expect(svc.getWorkspace(ws.id)?.notificationPrefs).toEqual({
      muteBrowser: false,
      muteSound: false,
      muteToast: false,
      muteDrawer: false,
      keepQuestions: false,
    })
  })

  it('round-trips, reports changed, and leaves updated_at alone', async () => {
    const { svc, ws } = await setup()
    const first = svc.setWorkspaceNotificationPrefs(ws.id, muted)
    expect(first.changed).toBe(true)
    expect(first.workspace.notificationPrefs).toEqual(muted)
    expect(svc.getWorkspace(ws.id)?.notificationPrefs).toEqual(muted)
    expect(first.workspace.updatedAt).toBe(ws.updatedAt)
    expect(svc.setWorkspaceNotificationPrefs(ws.id, muted).changed).toBe(false)
  })

  it('stores NULL when set back to the default', async () => {
    const { svc, db, ws } = await setup()
    svc.setWorkspaceNotificationPrefs(ws.id, muted)
    const def = { muteBrowser: false, muteSound: false, muteToast: false, muteDrawer: false, keepQuestions: false }
    const result = svc.setWorkspaceNotificationPrefs(ws.id, def)
    expect(result.changed).toBe(true)
    expect(db.prepare('SELECT notification_prefs AS p FROM workspaces WHERE id = ?').get(ws.id)).toEqual({ p: null })
  })

  it('accepts an archived workspace and throws for an unknown one', async () => {
    const { svc, ws } = await setup()
    svc.archiveWorkspace(ws.id)
    expect(svc.setWorkspaceNotificationPrefs(ws.id, muted).changed).toBe(true)
    expect(() => svc.setWorkspaceNotificationPrefs('nope', muted)).toThrow("Workspace 'nope' not found")
  })

  it('is carried by the active and archived list payloads', async () => {
    const { svc, ws } = await setup()
    const other = svc.createWorkspace({ name: 'O', projectPath: '/tmp/o', sourceBranch: 'main', workingBranch: 'o' })
    svc.setWorkspaceNotificationPrefs(ws.id, muted)
    svc.setWorkspaceNotificationPrefs(other.id, muted)
    svc.archiveWorkspace(other.id)
    expect(svc.listWorkspaces().find((w) => w.id === ws.id)?.notificationPrefs).toEqual(muted)
    expect(svc.listArchivedWorkspaces()[0].notificationPrefs).toEqual(muted)
  })
})
