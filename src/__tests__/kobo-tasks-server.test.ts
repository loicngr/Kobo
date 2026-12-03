import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createManagedMcpDispatcher } from '../mcp-server/managed-mcp-dispatcher.js'

// Mock settings-service to avoid filesystem access during tests.
vi.mock('../server/services/settings-service.js', () => ({
  getGlobalSettings: vi.fn(() => ({
    worktreesPath: '',
    worktreesPrefixByProject: false,
  })),
  getProjectSettings: vi.fn(),
}))

// Mock websocket-service so cron-service's emitEphemeral does not require a real WS layer.
vi.mock('../server/services/websocket-service.js', () => ({
  emit: vi.fn(),
  emitEphemeral: vi.fn(),
}))

// Mock orchestrator so cron-service does not try to spawn agents during tests.
vi.mock('../server/services/agent/orchestrator.js', () => ({
  startAgent: vi.fn(),
  hasController: vi.fn(() => false),
  getRunningLlms: vi.fn(() => []),
}))

import {
  createTaskHandler,
  cronListHandler,
  deleteTaskHandler,
  getDevServerStatusHandler,
  getSessionUsageHandler,
  getSettingsHandler,
  getTicketSourcesHandler,
  getWorkspaceInfoHandler,
  listDocumentsHandler,
  listTasksHandler,
  listWorkspaceImagesHandler,
  listWorkspacesHandler,
  logThoughtHandler,
  markTaskDoneHandler,
  readDocumentHandler,
  setWorkspaceAgentDescriptionHandler,
  updateTaskHandler,
} from '../mcp-server/kobo-tasks-handlers.js'
import { closeDb, getDb } from '../server/db/index.js'
import { runMigrations } from '../server/db/migrations.js'
import { initSchema } from '../server/db/schema.js'
import { MASKED_SECRET } from '../shared/consts.js'
import { WORKSPACE_CREATION_TOOLS } from '../shared/workspace-creation-tools.js'
import { WORKSPACE_LIFECYCLE_TOOLS } from '../shared/workspace-lifecycle-tools.js'

describe('MCP tasks server handlers', () => {
  let tmpDir: string
  let dbPath: string
  let db: Database.Database
  const workspaceId = 'ws-test-1'

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-mcp-test-'))
    dbPath = path.join(tmpDir, 'test.db')
    db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    initSchema(db)

    const now = new Date().toISOString()
    db.prepare(
      'INSERT INTO workspaces (id, name, project_path, source_branch, working_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(workspaceId, 'Test WS', '/tmp', 'main', 'feature/test', 'idle', now, now)
    db.prepare(
      'INSERT INTO tasks (id, workspace_id, title, status, is_acceptance_criterion, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('task-1', workspaceId, 'Task A', 'pending', 0, 0, now, now)
    db.prepare(
      'INSERT INTO tasks (id, workspace_id, title, status, is_acceptance_criterion, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('task-2', workspaceId, 'Criterion 1', 'pending', 1, 1, now, now)
    db.prepare(
      'INSERT INTO workspaces (id, name, project_path, source_branch, working_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('other-ws', 'Other', '/tmp', 'main', 'feature/other', 'idle', now, now)
    db.prepare(
      'INSERT INTO tasks (id, workspace_id, title, status, is_acceptance_criterion, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('task-other', 'other-ws', 'Other task', 'pending', 0, 0, now, now)
  })

  afterEach(() => {
    db.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('listTasksHandler', () => {
    it('retourne les tasks du workspace courant uniquement', () => {
      const result = listTasksHandler(db, workspaceId)
      expect(result).toHaveLength(2)
      expect(result.map((t) => t.id).sort()).toEqual(['task-1', 'task-2'])
    })

    it('retourne des tasks avec tous les champs attendus', () => {
      const result = listTasksHandler(db, workspaceId)
      const task = result.find((t) => t.id === 'task-1')!
      expect(task).toMatchObject({
        id: 'task-1',
        title: 'Task A',
        status: 'pending',
        is_acceptance_criterion: false,
      })
    })

    it('distingue tasks et criteria via is_acceptance_criterion', () => {
      const result = listTasksHandler(db, workspaceId)
      const criterion = result.find((t) => t.id === 'task-2')!
      expect(criterion.is_acceptance_criterion).toBe(true)
    })

    it('retourne un array vide si workspace inexistant', () => {
      expect(listTasksHandler(db, 'nonexistent')).toEqual([])
    })
  })

  describe('markTaskDoneHandler', () => {
    it('marque une task comme done', () => {
      const result = markTaskDoneHandler(db, workspaceId, 'task-1')
      expect(result.success).toBe(true)
      expect(result.task.status).toBe('done')
      expect(result.task.id).toBe('task-1')

      const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get('task-1') as { status: string }
      expect(row.status).toBe('done')
    })

    it('lance une erreur si task_id nexiste pas', () => {
      expect(() => markTaskDoneHandler(db, workspaceId, 'nonexistent')).toThrow(/not found/)
    })

    it('lance une erreur si task appartient a un autre workspace', () => {
      expect(() => markTaskDoneHandler(db, workspaceId, 'task-other')).toThrow(/not found/)
    })

    it('met a jour updated_at', () => {
      const before = db.prepare('SELECT updated_at FROM tasks WHERE id = ?').get('task-1') as { updated_at: string }
      markTaskDoneHandler(db, workspaceId, 'task-1')
      const after = db.prepare('SELECT updated_at FROM tasks WHERE id = ?').get('task-1') as { updated_at: string }
      expect(after.updated_at >= before.updated_at).toBe(true)
    })
  })

  describe('createTaskHandler', () => {
    it('crée une tâche dans le workspace courant', () => {
      const task = createTaskHandler(db, workspaceId, { title: 'New task' })
      expect(task.title).toBe('New task')
      expect(task.status).toBe('pending')
      expect(task.is_acceptance_criterion).toBe(false)
      expect(task.id).toBeTruthy()
    })

    it('crée un critère d acceptation', () => {
      const task = createTaskHandler(db, workspaceId, { title: 'Crit', is_acceptance_criterion: true })
      expect(task.is_acceptance_criterion).toBe(true)
    })

    it('incrémente sort_order en fin de liste', () => {
      const task = createTaskHandler(db, workspaceId, { title: 'Last' })
      const row = db.prepare('SELECT sort_order FROM tasks WHERE id = ?').get(task.id) as { sort_order: number }
      expect(row.sort_order).toBe(2) // task-1=0, task-2=1, new=2
    })

    it('lance une erreur si title vide', () => {
      expect(() => createTaskHandler(db, workspaceId, { title: '' })).toThrow(/title is required/)
      expect(() => createTaskHandler(db, workspaceId, { title: '   ' })).toThrow(/title is required/)
    })

    it('lance une erreur si workspace inexistant', () => {
      expect(() => createTaskHandler(db, 'nonexistent', { title: 'x' })).toThrow(/Workspace .* not found/)
    })

    it('trim les espaces du title', () => {
      const task = createTaskHandler(db, workspaceId, { title: '  padded  ' })
      expect(task.title).toBe('padded')
    })
  })

  describe('updateTaskHandler', () => {
    it('met à jour le title', () => {
      const task = updateTaskHandler(db, workspaceId, 'task-1', { title: 'Renamed' })
      expect(task.title).toBe('Renamed')
    })

    it('met à jour le status', () => {
      const task = updateTaskHandler(db, workspaceId, 'task-1', { status: 'in_progress' })
      expect(task.status).toBe('in_progress')
    })

    it('rejette un status invalide', () => {
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', { status: 'todo' })).toThrow(/Invalid status/)
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', { status: 'done-maybe' })).toThrow(/Invalid status/)
    })

    it('accepte les trois status valides', () => {
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', { status: 'pending' })).not.toThrow()
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', { status: 'in_progress' })).not.toThrow()
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', { status: 'done' })).not.toThrow()
    })

    it('toggle is_acceptance_criterion', () => {
      const task = updateTaskHandler(db, workspaceId, 'task-1', { is_acceptance_criterion: true })
      expect(task.is_acceptance_criterion).toBe(true)
    })

    it('lance une erreur si aucun champ fourni', () => {
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', {})).toThrow(/No fields to update/)
    })

    it('lance une erreur si title vide', () => {
      expect(() => updateTaskHandler(db, workspaceId, 'task-1', { title: '   ' })).toThrow(/title cannot be empty/)
    })

    it('lance une erreur si task d un autre workspace', () => {
      expect(() => updateTaskHandler(db, workspaceId, 'task-other', { title: 'x' })).toThrow(/not found/)
    })

    it('lance une erreur si task inexistante', () => {
      expect(() => updateTaskHandler(db, workspaceId, 'nonexistent', { title: 'x' })).toThrow(/not found/)
    })
  })

  describe('deleteTaskHandler', () => {
    it('supprime une task', () => {
      const result = deleteTaskHandler(db, workspaceId, 'task-1')
      expect(result.success).toBe(true)
      expect(result.task_id).toBe('task-1')
      const row = db.prepare('SELECT id FROM tasks WHERE id = ?').get('task-1')
      expect(row).toBeUndefined()
    })

    it('lance une erreur si task inexistante', () => {
      expect(() => deleteTaskHandler(db, workspaceId, 'nonexistent')).toThrow(/not found/)
    })

    it('lance une erreur si task d un autre workspace', () => {
      expect(() => deleteTaskHandler(db, workspaceId, 'task-other')).toThrow(/not found/)
      // task-other doit toujours exister
      const row = db.prepare('SELECT id FROM tasks WHERE id = ?').get('task-other')
      expect(row).toBeDefined()
    })
  })

  describe('getDevServerStatusHandler', () => {
    it('retourne le status du workspace', () => {
      const result = getDevServerStatusHandler(db, workspaceId)
      expect(result.workspaceId).toBe(workspaceId)
      expect(result.status).toBe('stopped') // default
    })

    it('lance une erreur si workspace inexistant', () => {
      expect(() => getDevServerStatusHandler(db, 'nonexistent')).toThrow(/not found/)
    })

    it('reflète le status mis à jour en DB', () => {
      db.prepare('UPDATE workspaces SET dev_server_status = ? WHERE id = ?').run('running', workspaceId)
      expect(getDevServerStatusHandler(db, workspaceId).status).toBe('running')
    })
  })

  describe('getWorkspaceInfoHandler', () => {
    it('reports the creating workspace ID for a managed run and null for its root', () => {
      db.prepare('UPDATE workspaces SET parent_workspace_id = ? WHERE id = ?').run('other-ws', workspaceId)
      expect(getWorkspaceInfoHandler(db, workspaceId).parentWorkspaceId).toBe('other-ws')
      expect(getWorkspaceInfoHandler(db, 'other-ws').parentWorkspaceId).toBeNull()
    })

    it('retourne toutes les métadonnées du workspace', () => {
      const info = getWorkspaceInfoHandler(db, workspaceId)
      expect(info.id).toBe(workspaceId)
      expect(info.name).toBe('Test WS')
      expect(info.engine).toBe('claude-code')
      expect(info.reasoningEffort).toBe('auto')
      expect(info.projectPath).toBe('/tmp')
      expect(info.sourceBranch).toBe('main')
      expect(info.workingBranch).toBe('feature/test')
      expect(info.status).toBe('idle')
      expect(info.devServerStatus).toBe('stopped')
    })

    it('reports the configured LLM even when no agent is running', async () => {
      db.prepare('UPDATE workspaces SET engine = ?, model = ?, reasoning_effort = ? WHERE id = ?').run(
        'claude-code',
        'claude-sonnet-5-5',
        'high',
        workspaceId,
      )
      const dispatcher = createManagedMcpDispatcher({
        db,
        workspaceId,
        backendUrl: 'http://localhost',
        env: {},
        backendRequest: vi.fn(),
      })
      const result = (await dispatcher.callTool('get_workspace_info', {})) as { content: [{ text: string }] }
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        engine: 'claude-code',
        model: 'claude-sonnet-5-5',
        reasoningEffort: 'high',
        runningLlms: [],
      })
    })

    it('construit worktreePath depuis projectPath + workingBranch', () => {
      const info = getWorkspaceInfoHandler(db, workspaceId)
      expect(info.worktreePath).toBe('/tmp/.worktrees/feature/test')
    })

    it('lance une erreur si workspace inexistant', () => {
      expect(() => getWorkspaceInfoHandler(db, 'nonexistent')).toThrow(/not found/)
    })

    it('expose les flags autoLoop et autoLoopReady (false par défaut)', () => {
      const info = getWorkspaceInfoHandler(db, workspaceId)
      expect(info.autoLoop).toBe(false)
      expect(info.autoLoopReady).toBe(false)
    })

    it('expose autoLoop=true quand auto_loop=1 en DB', () => {
      db.prepare('UPDATE workspaces SET auto_loop = 1, auto_loop_ready = 1 WHERE id = ?').run(workspaceId)
      const info = getWorkspaceInfoHandler(db, workspaceId)
      expect(info.autoLoop).toBe(true)
      expect(info.autoLoopReady).toBe(true)
    })
  })

  describe('getSettingsHandler', () => {
    let settingsPath: string

    beforeEach(() => {
      settingsPath = path.join(tmpDir, 'settings.json')
    })

    it('retourne une shape par défaut si le fichier est absent (sans project_path)', () => {
      const result = getSettingsHandler(undefined) as { global: null; projects: unknown[]; error: string }
      expect(result.global).toBeNull()
      expect(result.projects).toEqual([])
      expect(result.error).toBeTruthy()
    })

    it('retourne une shape projet si le fichier est absent (avec project_path)', () => {
      const result = getSettingsHandler(undefined, '/some/path') as { global: null; project: null; error: string }
      expect(result.global).toBeNull()
      expect(result.project).toBeNull()
      expect(result.error).toBeTruthy()
    })

    it('lit le fichier de settings global', () => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          global: { defaultModelByEngine: { 'claude-code': 'auto', codex: 'auto' } },
          projects: [{ path: '/a', displayName: 'A' }],
        }),
      )
      const result = getSettingsHandler(settingsPath) as {
        global: { defaultModelByEngine: Record<string, string> }
        projects: unknown[]
      }
      expect(result.global.defaultModelByEngine['claude-code']).toBe('auto')
      expect(result.projects).toHaveLength(1)
    })

    it('blanchit les secrets pour que le prompt injecte ne puisse pas les exfiltrer', () => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          global: {
            defaultModelByEngine: { 'claude-code': 'auto', codex: 'auto' },
            notionMcpKey: 'ntn_secret_value',
            sentryMcpKey: 'sntrys_secret_value',
            bitbucketToken: 'bb_secret_value',
            networkAccessToken: 'lan_secret_value',
          },
          projects: [],
        }),
      )
      const result = getSettingsHandler(settingsPath) as {
        global: Record<string, unknown>
      }
      // Le masque plutot qu'une chaine vide : vide se lirait « non configure »
      // et l'agent proposerait de configurer l'integration.
      expect(result.global.notionMcpKey).toBe(MASKED_SECRET)
      expect(result.global.sentryMcpKey).toBe(MASKED_SECRET)
      expect(result.global.bitbucketToken).toBe(MASKED_SECRET)
      expect(result.global.networkAccessToken).toBe(MASKED_SECRET)
      // Le reste des réglages doit rester lisible : c'est l'intérêt de l'outil.
      expect((result.global.defaultModelByEngine as Record<string, string>)['claude-code']).toBe('auto')
      expect(JSON.stringify(result)).not.toContain('secret_value')
    })

    it('filtre par project_path', () => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          global: { defaultModelByEngine: { 'claude-code': 'auto', codex: 'auto' } },
          projects: [
            { path: '/a', displayName: 'A' },
            { path: '/b', displayName: 'B' },
          ],
        }),
      )
      const result = getSettingsHandler(settingsPath, '/b') as {
        project: { displayName: string } | null
      }
      expect(result.project?.displayName).toBe('B')
    })

    it('retourne project: null si le projet nexiste pas', () => {
      fs.writeFileSync(settingsPath, JSON.stringify({ global: {}, projects: [] }))
      const result = getSettingsHandler(settingsPath, '/unknown') as { project: null }
      expect(result.project).toBeNull()
    })

    it('throw si JSON invalide', () => {
      fs.writeFileSync(settingsPath, '{invalid json')
      expect(() => getSettingsHandler(settingsPath)).toThrow(/Failed to read settings/)
    })
  })

  describe('listWorkspaceImagesHandler', () => {
    let worktreePath: string
    let imagesDir: string

    beforeEach(() => {
      worktreePath = path.join(tmpDir, 'worktree')
      imagesDir = path.join(worktreePath, '.ai', 'images')
      fs.mkdirSync(imagesDir, { recursive: true })
    })

    it('retourne un array vide si index.json absent', () => {
      expect(listWorkspaceImagesHandler(worktreePath)).toEqual([])
    })

    it('retourne un array vide si worktreePath nexiste pas', () => {
      expect(listWorkspaceImagesHandler('/nonexistent/path')).toEqual([])
    })

    it('retourne un array vide si JSON invalide', () => {
      fs.writeFileSync(path.join(imagesDir, 'index.json'), '{invalid')
      expect(listWorkspaceImagesHandler(worktreePath)).toEqual([])
    })

    it('liste les images avec leurs métadonnées', () => {
      const entries = [
        { uid: 'abc123', originalName: 'screenshot.png', createdAt: '2026-04-05T12:00:00Z' },
        { uid: 'def456', originalName: 'photo.jpg', createdAt: '2026-04-05T13:00:00Z' },
      ]
      fs.writeFileSync(path.join(imagesDir, 'index.json'), JSON.stringify(entries))
      fs.writeFileSync(path.join(imagesDir, 'abc123.png'), 'fake image data')
      fs.writeFileSync(path.join(imagesDir, 'def456.jpg'), 'fake image data')

      const result = listWorkspaceImagesHandler(worktreePath)
      expect(result).toHaveLength(2)
      expect(result[0].uid).toBe('abc123')
      expect(result[0].originalName).toBe('screenshot.png')
      expect(result[0].relativePath).toBe('.ai/images/abc123.png')
      expect(result[1].relativePath).toBe('.ai/images/def456.jpg')
    })

    it('retourne relativePath vide si le fichier est absent mais listé dans index', () => {
      const entries = [{ uid: 'orphan', originalName: 'x.png', createdAt: '2026-04-05T12:00:00Z' }]
      fs.writeFileSync(path.join(imagesDir, 'index.json'), JSON.stringify(entries))
      // Pas de fichier orphan.png
      const result = listWorkspaceImagesHandler(worktreePath)
      expect(result[0].relativePath).toBe('')
    })
  })

  describe('getTicketSourcesHandler', () => {
    let worktreePath: string
    let thoughtsDir: string

    const notionMd = (url: string) => `# A Notion ticket\n\n## Source\n\n- Notion: ${url}\n- Retrieved: 2026-05-19\n`
    const sentryMd = (url: string) => `# Fix: a Sentry issue\n\n## Source\n- Sentry: ${url}\n- Retrieved: 2026-05-19\n`

    beforeEach(() => {
      worktreePath = path.join(tmpDir, 'ticket-wt')
      thoughtsDir = path.join(worktreePath, '.ai', 'thoughts')
      fs.mkdirSync(thoughtsDir, { recursive: true })
    })

    it('retourne [] si le dossier .ai/thoughts est absent', () => {
      expect(getTicketSourcesHandler(path.join(tmpDir, 'no-such-wt'))).toEqual([])
    })

    it('retourne [] si aucun fichier .md', () => {
      fs.writeFileSync(path.join(thoughtsDir, 'notes.txt'), 'ignored')
      expect(getTicketSourcesHandler(worktreePath)).toEqual([])
    })

    it('classe un fichier ticket Notion via le marqueur ## Source', () => {
      fs.writeFileSync(path.join(thoughtsDir, 'TK-1190.md'), notionMd('https://www.notion.so/abc'))
      const sources = getTicketSourcesHandler(worktreePath)
      expect(sources).toHaveLength(1)
      expect(sources[0].type).toBe('notion')
      expect(sources[0].url).toBe('https://www.notion.so/abc')
      expect(sources[0].content).toContain('# A Notion ticket')
    })

    it('classe un fichier ticket Sentry via le marqueur ## Source', () => {
      fs.writeFileSync(path.join(thoughtsDir, 'SENTRY-ACME-3.md'), sentryMd('https://acme.sentry.io/issues/42'))
      const sources = getTicketSourcesHandler(worktreePath)
      expect(sources).toHaveLength(1)
      expect(sources[0].type).toBe('sentry')
      expect(sources[0].url).toBe('https://acme.sentry.io/issues/42')
      expect(sources[0].content).toContain('# Fix: a Sentry issue')
    })

    it('retourne les deux sources typées pour un workspace mixte Notion+Sentry', () => {
      fs.writeFileSync(path.join(thoughtsDir, 'TK-1190.md'), notionMd('https://www.notion.so/abc'))
      fs.writeFileSync(path.join(thoughtsDir, 'SENTRY-ACME-3.md'), sentryMd('https://acme.sentry.io/issues/42'))
      const sources = getTicketSourcesHandler(worktreePath)
      expect(sources).toHaveLength(2)
      expect(sources.map((s) => s.type).sort()).toEqual(['notion', 'sentry'])
    })

    it('ignore les fichiers .md sans marqueur de source (notes log_thought)', () => {
      fs.writeFileSync(path.join(thoughtsDir, 'TK-1190.md'), notionMd('https://www.notion.so/abc'))
      fs.writeFileSync(path.join(thoughtsDir, '2026-05-19-a-decision.md'), '# A decision\n\nSome reasoning.\n')
      const sources = getTicketSourcesHandler(worktreePath)
      expect(sources).toHaveLength(1)
      expect(sources[0].type).toBe('notion')
    })

    it('ne descend pas dans le sous-dossier logs/ (lecture non récursive)', () => {
      const logsDir = path.join(thoughtsDir, 'logs')
      fs.mkdirSync(logsDir, { recursive: true })
      fs.writeFileSync(path.join(logsDir, 'SENTRY-NESTED.md'), sentryMd('https://acme.sentry.io/issues/99'))
      expect(getTicketSourcesHandler(worktreePath)).toEqual([])
    })
  })

  describe('listDocumentsHandler', () => {
    let worktreePath: string

    beforeEach(() => {
      worktreePath = path.join(tmpDir, 'doc-wt')
      fs.mkdirSync(worktreePath, { recursive: true })
    })

    it('retourne un array vide quand aucun dossier de docs existe', () => {
      expect(listDocumentsHandler(worktreePath)).toEqual([])
    })

    it('liste les .md de docs/plans, docs/superpowers et .ai/thoughts (récursif)', () => {
      const plansDir = path.join(worktreePath, 'docs', 'plans')
      const superNested = path.join(worktreePath, 'docs', 'superpowers', 'plans', '2026-04')
      const thoughtsDir = path.join(worktreePath, '.ai', 'thoughts')
      fs.mkdirSync(plansDir, { recursive: true })
      fs.mkdirSync(superNested, { recursive: true })
      fs.mkdirSync(thoughtsDir, { recursive: true })
      fs.writeFileSync(path.join(plansDir, 'a.md'), '# A')
      fs.writeFileSync(path.join(superNested, 'b.md'), '# B')
      fs.writeFileSync(path.join(thoughtsDir, 'SENTRY-1.md'), '# S')
      fs.writeFileSync(path.join(plansDir, 'notes.txt'), 'ignore') // non-md ignoré

      const docs = listDocumentsHandler(worktreePath)
      expect(docs.map((d) => d.path).sort()).toEqual([
        '.ai/thoughts/SENTRY-1.md',
        'docs/plans/a.md',
        'docs/superpowers/plans/2026-04/b.md',
      ])
    })

    it('ignore les fichiers hors DOCUMENT_DIRS', () => {
      fs.mkdirSync(path.join(worktreePath, 'src'), { recursive: true })
      fs.writeFileSync(path.join(worktreePath, 'src', 'README.md'), '# NO')
      expect(listDocumentsHandler(worktreePath)).toEqual([])
    })

    it('ignore les liens symboliques vers des documents hors du worktree', () => {
      const plansDir = path.join(worktreePath, 'docs', 'plans')
      const outside = path.join(tmpDir, 'outside.md')
      fs.mkdirSync(plansDir, { recursive: true })
      fs.writeFileSync(outside, '# Private')
      fs.symlinkSync(outside, path.join(plansDir, 'outside.md'))

      expect(listDocumentsHandler(worktreePath)).toEqual([])
    })
  })

  describe('readDocumentHandler', () => {
    let worktreePath: string

    beforeEach(() => {
      worktreePath = path.join(tmpDir, 'doc-wt-read')
      fs.mkdirSync(path.join(worktreePath, 'docs', 'plans'), { recursive: true })
      fs.writeFileSync(path.join(worktreePath, 'docs', 'plans', 'x.md'), '# X\n\nhello')
    })

    it('retourne le contenu pour un path valide', () => {
      const res = readDocumentHandler(worktreePath, 'docs/plans/x.md')
      expect(res.path).toBe('docs/plans/x.md')
      expect(res.content).toBe('# X\n\nhello')
    })

    it('rejette les path traversal', () => {
      expect(() => readDocumentHandler(worktreePath, 'docs/plans/../../etc/passwd')).toThrow(/Invalid path/)
    })

    it('rejette les path hors DOCUMENT_DIRS', () => {
      expect(() => readDocumentHandler(worktreePath, 'src/server/index.ts')).toThrow(/Invalid path/)
    })

    it('rejette les non-.md', () => {
      fs.writeFileSync(path.join(worktreePath, 'docs', 'plans', 'foo.txt'), 'nope')
      expect(() => readDocumentHandler(worktreePath, 'docs/plans/foo.txt')).toThrow(/Only \.md/)
    })

    it('throw si le fichier est absent', () => {
      expect(() => readDocumentHandler(worktreePath, 'docs/plans/ghost.md')).toThrow(/not found/)
    })

    it('rejette un lien symbolique vers un fichier hors du worktree', () => {
      const outside = path.join(tmpDir, 'outside.md')
      fs.writeFileSync(outside, '# Private')
      fs.symlinkSync(outside, path.join(worktreePath, 'docs', 'plans', 'outside.md'))

      expect(() => readDocumentHandler(worktreePath, 'docs/plans/outside.md')).toThrow(/Path escapes allowed root/)
    })

    it('rejette un document de plus de 1 Mo', () => {
      fs.writeFileSync(path.join(worktreePath, 'docs', 'plans', 'large.md'), 'x'.repeat(1024 * 1024 + 1))

      expect(() => readDocumentHandler(worktreePath, 'docs/plans/large.md')).toThrow(/too large/)
    })
  })

  describe('logThoughtHandler', () => {
    let worktreePath: string

    beforeEach(() => {
      worktreePath = path.join(tmpDir, 'log-wt')
      fs.mkdirSync(worktreePath, { recursive: true })
    })

    it('preserves repeated thoughts with the same title and tag', () => {
      const first = logThoughtHandler(worktreePath, { title: 'Note', content: 'first', tag: 'arch' })
      const second = logThoughtHandler(worktreePath, { title: 'Note', content: 'second', tag: 'arch' })
      expect(second.path).not.toBe(first.path)
      expect(fs.readFileSync(path.join(worktreePath, first.path), 'utf8')).toContain('first')
      expect(fs.readFileSync(path.join(worktreePath, second.path), 'utf8')).toContain('second')
    })

    it('crée un fichier dans .ai/thoughts/logs/ avec un slug depuis le titre', () => {
      const res = logThoughtHandler(worktreePath, { title: 'Decision: use pinia', content: 'Reason is X.' })
      expect(res.path).toMatch(/^\.ai\/thoughts\/logs\/\d{4}-\d{2}-\d{2}-decision-use-pinia-\d+-[\w-]+\.md$/)
      const absolutePath = path.join(worktreePath, res.path)
      expect(fs.existsSync(absolutePath)).toBe(true)
      const content = fs.readFileSync(absolutePath, 'utf-8')
      expect(content).toContain('# Decision: use pinia')
      expect(content).toContain('Reason is X.')
    })

    it('isole les notes de la source-of-truth (sous-dossier logs/)', () => {
      const res = logThoughtHandler(worktreePath, { title: 'Note', content: 'body' })
      // The ticket files live directly in .ai/thoughts/ — notes must not.
      expect(res.path.startsWith('.ai/thoughts/logs/')).toBe(true)
    })

    it('ajoute le tag en suffixe quand fourni', () => {
      const res = logThoughtHandler(worktreePath, { title: 'Note', content: 'body', tag: 'arch' })
      expect(res.path).toMatch(/-note-arch-\d+-[\w-]+\.md$/)
    })

    it('throw si title ou content manquent', () => {
      expect(() => logThoughtHandler(worktreePath, { title: '', content: 'x' })).toThrow(/title/)
      expect(() => logThoughtHandler(worktreePath, { title: 'y', content: '' })).toThrow(/content/)
    })
  })

  describe('getSessionUsageHandler', () => {
    it('retourne 0 quand il n’y a aucun event usage', () => {
      const res = getSessionUsageHandler(db, workspaceId)
      expect(res.workspaceTotals).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 })
      expect(res.currentSession.sessionId).toBeNull()
    })

    it('agrège les usage events et scope la session courante sur la session running', () => {
      const now = new Date().toISOString()
      db.prepare(
        "INSERT INTO agent_sessions (id, workspace_id, status, started_at) VALUES ('sess-running', ?, 'running', ?)",
      ).run(workspaceId, now)
      db.prepare(
        "INSERT INTO agent_sessions (id, workspace_id, status, started_at, ended_at) VALUES ('sess-old', ?, 'completed', ?, ?)",
      ).run(workspaceId, now, now)

      const insert = db.prepare(
        "INSERT INTO ws_events (id, workspace_id, type, payload, session_id, created_at) VALUES (?, ?, 'agent:event', ?, ?, ?)",
      )
      insert.run(
        'e1',
        workspaceId,
        JSON.stringify({ kind: 'usage', inputTokens: 100, outputTokens: 50, costUsd: 0.01 }),
        'sess-old',
        now,
      )
      insert.run(
        'e2',
        workspaceId,
        JSON.stringify({ kind: 'usage', inputTokens: 200, outputTokens: 75, costUsd: 0.02 }),
        'sess-running',
        now,
      )
      // Non-usage event — doit être ignoré
      insert.run(
        'e3',
        workspaceId,
        JSON.stringify({ kind: 'message:text', text: 'x', streaming: false, messageId: 'm' }),
        'sess-running',
        now,
      )

      // Invalid JSON and a usage-looking non-agent event must be skipped, not fail the query
      insert.run('e4', workspaceId, 'not json', 'sess-running', now)
      db.prepare(
        "INSERT INTO ws_events (id, workspace_id, type, payload, session_id, created_at) VALUES ('e5', ?, 'user:message', ?, 'sess-running', ?)",
      ).run(workspaceId, JSON.stringify({ kind: 'usage', inputTokens: 999 }), now)

      const res = getSessionUsageHandler(db, workspaceId)
      expect(res.workspaceTotals).toEqual({ inputTokens: 300, outputTokens: 125, costUsd: 0.03 })
      expect(res.currentSession).toEqual({
        sessionId: 'sess-running',
        inputTokens: 200,
        outputTokens: 75,
        costUsd: 0.02,
      })
    })
  })

  describe('setWorkspaceAgentDescriptionHandler', () => {
    it('updates the workspace agent_description in the DB', () => {
      const result = setWorkspaceAgentDescriptionHandler(db, workspaceId, { description: 'New summary' })
      expect(result).toEqual({ ok: true, description: 'New summary' })
      const row = db.prepare('SELECT agent_description FROM workspaces WHERE id = ?').get(workspaceId) as {
        agent_description: string | null
      }
      expect(row.agent_description).toBe('New summary')
    })

    it('does NOT touch the user description column', () => {
      db.prepare('UPDATE workspaces SET description = ? WHERE id = ?').run('user value', workspaceId)
      setWorkspaceAgentDescriptionHandler(db, workspaceId, { description: 'agent value' })
      const row = db.prepare('SELECT description, agent_description FROM workspaces WHERE id = ?').get(workspaceId) as {
        description: string | null
        agent_description: string | null
      }
      expect(row.description).toBe('user value')
      expect(row.agent_description).toBe('agent value')
    })

    it('clears the field when description is empty after trim', () => {
      setWorkspaceAgentDescriptionHandler(db, workspaceId, { description: 'Initial' })
      const result = setWorkspaceAgentDescriptionHandler(db, workspaceId, { description: '   ' })
      expect(result).toEqual({ ok: true, description: null })
      const row = db.prepare('SELECT agent_description FROM workspaces WHERE id = ?').get(workspaceId) as {
        agent_description: string | null
      }
      expect(row.agent_description).toBeNull()
    })

    it('returns ok=false with an error when description exceeds 200 chars', () => {
      const result = setWorkspaceAgentDescriptionHandler(db, workspaceId, { description: 'x'.repeat(201) })
      expect(result.ok).toBe(false)
      expect((result as { error: string }).error).toMatch(/200/)
    })

    it('returns ok=false when workspace is unknown', () => {
      const result = setWorkspaceAgentDescriptionHandler(db, 'does-not-exist', { description: 'hi' })
      expect(result.ok).toBe(false)
    })
  })

  describe('getWorkspaceInfoHandler — agent_description', () => {
    it('includes agentDescription as null when unset', () => {
      const info = getWorkspaceInfoHandler(db, workspaceId)
      expect(info.agentDescription).toBeNull()
    })

    it('includes agentDescription as a string when set', () => {
      setWorkspaceAgentDescriptionHandler(db, workspaceId, { description: 'Live status' })
      const info = getWorkspaceInfoHandler(db, workspaceId)
      expect(info.agentDescription).toBe('Live status')
    })
  })

  describe('listWorkspacesHandler', () => {
    it('returns all non-archived workspaces ordered by updated_at DESC', () => {
      const result = listWorkspacesHandler(db, {})
      expect(result.map((w) => w.id)).toEqual(['other-ws', workspaceId])
    })

    it('maps fields to id/title/status/createdAt', () => {
      db.prepare('UPDATE workspaces SET parent_workspace_id = ? WHERE id = ?').run('other-ws', workspaceId)
      const result = listWorkspacesHandler(db, {})
      const testWs = result.find((w) => w.id === workspaceId)
      expect(testWs).toBeDefined()
      expect(testWs?.title).toBe('Test WS')
      expect(testWs?.status).toBe('idle')
      expect(testWs?.parentWorkspaceId).toBe('other-ws')
      expect(typeof testWs?.createdAt).toBe('string')
    })

    it('excludes archived workspaces by default', () => {
      const now = new Date().toISOString()
      db.prepare(
        'INSERT INTO workspaces (id, name, project_path, source_branch, working_branch, status, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('archived-ws', 'Archived', '/tmp', 'main', 'feature/archived', 'idle', now, now, now)

      const result = listWorkspacesHandler(db, {})
      expect(result.map((w) => w.id)).not.toContain('archived-ws')
    })

    it('includes archived workspaces when includeArchived is true', () => {
      const now = new Date().toISOString()
      db.prepare(
        'INSERT INTO workspaces (id, name, project_path, source_branch, working_branch, status, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('archived-ws', 'Archived', '/tmp', 'main', 'feature/archived', 'idle', now, now, now)

      const result = listWorkspacesHandler(db, { includeArchived: true })
      expect(result.map((w) => w.id)).toContain('archived-ws')
    })

    it('filters workspaces by an exact tag and returns their tags', () => {
      db.prepare('UPDATE workspaces SET tags = ? WHERE id = ?').run(JSON.stringify(['API', 'notion']), workspaceId)
      db.prepare('UPDATE workspaces SET tags = ? WHERE id = ?').run(JSON.stringify(['web']), 'other-ws')

      expect(listWorkspacesHandler(db, { tag: 'API' })).toEqual([
        expect.objectContaining({ id: workspaceId, tags: ['API', 'notion'] }),
      ])
    })
  })
})

describe('MCP server tool registration — set_workspace_agent_description', () => {
  it('exposes the set_workspace_agent_description tool with the right schema', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')
    expect(serverSource).toMatch(/name:\s*['"]set_workspace_agent_description['"]/)
    expect(serverSource).not.toMatch(/['"]set_workspace_description['"]/)
    expect(serverSource).toMatch(/properties:\s*\{[\s\S]*?description:\s*\{\s*type:\s*['"]string['"]/)
    expect(serverSource).toMatch(/required:\s*\[['"]description['"]\]/)
  })

  it('dispatches set_workspace_agent_description to setWorkspaceAgentDescriptionHandler', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')
    expect(serverSource).toMatch(/setWorkspaceAgentDescriptionHandler/)
    expect(serverSource).toMatch(
      /name === 'set_workspace_agent_description'[\s\S]*?setWorkspaceAgentDescriptionHandler\s*\(/,
    )
  })
})

describe('MCP cron handlers', () => {
  let tmpDir: string
  let dbPath: string
  let db: Database.Database
  const workspaceId = 'ws-cron-test'

  beforeEach(() => {
    // Ensure no leftover singleton from a previous test owns the connection.
    closeDb()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-mcp-cron-test-'))
    dbPath = path.join(tmpDir, 'test.db')
    // Pre-init schema on the file so getDb() opens a fully-migrated DB.
    const seed = new Database(dbPath)
    seed.pragma('journal_mode = WAL')
    seed.pragma('foreign_keys = ON')
    initSchema(seed)
    runMigrations(seed)
    seed.close()

    db = getDb(dbPath)
    const now = new Date().toISOString()
    db.prepare(
      'INSERT INTO workspaces (id, name, project_path, source_branch, working_branch, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(workspaceId, 'Cron WS', '/tmp', 'main', 'feature/cron', 'idle', now, now)
    vi.clearAllMocks()
  })

  afterEach(() => {
    closeDb()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('cronListHandler', () => {
    it('returns the workspace crons', async () => {
      const cronService = await import('../server/services/cron-service.js')
      cronService.arm(workspaceId, { expression: '@hourly', prompt: 'a' })
      cronService.arm(workspaceId, { expression: '@daily', prompt: 'b' })
      const result = cronListHandler(db, workspaceId)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.crons).toHaveLength(2)
    })

    it('returns an empty list for a workspace without crons', () => {
      const result = cronListHandler(db, workspaceId)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.crons).toEqual([])
    })
  })
})

describe('MCP server tool registration — cron family', () => {
  it('exposes cron_create, cron_delete, cron_list with right schemas', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')
    expect(serverSource).toMatch(/name:\s*['"]cron_create['"]/)
    expect(serverSource).toMatch(/name:\s*['"]cron_delete['"]/)
    expect(serverSource).toMatch(/name:\s*['"]cron_list['"]/)
    expect(serverSource).toMatch(/required:\s*\[['"]expression['"]\s*,\s*['"]prompt['"]\]/)
    expect(serverSource).toMatch(/required:\s*\[['"]id['"]\]/)
  })

  it('routes cron_create / cron_delete through the backend HTTP and dispatches cron_list locally', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')
    // cron_create + cron_delete must NOT call cron-service.arm/cancel directly
    // — those would arm the in-memory setTimeout in the MCP sub-process, which
    // dies with the agent session. The backend owns the timer Map.
    expect(serverSource).toMatch(
      /name === 'cron_create'[\s\S]*?backendRequest\(\s*['"]POST['"]\s*,\s*`\/api\/workspaces\/\$\{workspaceId\}\/crons`/,
    )
    expect(serverSource).toMatch(
      /name === 'cron_delete'[\s\S]*?backendRequest\(\s*['"]DELETE['"]\s*,\s*`\/api\/workspaces\/\$\{workspaceId\}\/crons\/\$\{id\}`/,
    )
    // cron_list is read-only — no timer involvement, fine to dispatch locally.
    expect(serverSource).toMatch(/name === 'cron_list'[\s\S]*?cronListHandler\s*\(/)
  })
})

describe('MCP server tool registration — auto-loop control', () => {
  it('exposes set_auto_loop and delegates both transitions to the backend', () => {
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')

    expect(serverSource).toMatch(/name:\s*['"]set_auto_loop['"]/)
    expect(serverSource).toMatch(/required:\s*\[['"]enabled['"]\]/)
    expect(serverSource).toMatch(
      /name === 'set_auto_loop'[\s\S]*?a\.enabled \? 'POST' : 'DELETE'[\s\S]*?backendRequest\(method, `\/api\/workspaces\/\$\{workspaceId\}\/auto-loop`\)/,
    )
    expect(serverSource).not.toMatch(/name === 'set_auto_loop'[\s\S]*?UPDATE workspaces SET auto_loop/)
  })
})

describe('MCP server tool registration — global workspace tools', () => {
  const readServerSource = () =>
    fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')

  it('exposes list_workspaces, create_workspace, archive_workspace, stop_workspace with the right schemas', () => {
    const src = readServerSource()
    expect(src).toMatch(/name:\s*['"]list_workspaces['"]/)
    expect(WORKSPACE_CREATION_TOOLS.map((tool) => tool.name)).toEqual(['create_workspace', 'diagnose_workspace_pr'])
    expect(WORKSPACE_LIFECYCLE_TOOLS.map((tool) => tool.name)).toContain('archive_workspace')
    expect(src).toMatch(/name:\s*['"]stop_workspace['"]/)
    expect(WORKSPACE_CREATION_TOOLS[0]?.inputSchema.required).toEqual(['name', 'project_path'])
  })

  it('includes shared creation tools in GLOBAL_TOOLS, not WORKSPACE_SCOPED_TOOLS', () => {
    const src = readServerSource()
    const globalBlockMatch = src.match(/const GLOBAL_TOOLS[\s\S]*?\n\s*\]/)
    expect(globalBlockMatch).not.toBeNull()
    const globalBlock = globalBlockMatch?.[0] ?? ''
    expect(globalBlock).toContain('...WORKSPACE_CREATION_TOOLS')
    expect(globalBlock).toContain('...WORKSPACE_LIFECYCLE_TOOLS')
    for (const toolName of ['list_workspaces', 'stop_workspace']) {
      expect(globalBlock).toMatch(new RegExp(`name:\\s*['"]${toolName}['"]`))
    }
    const scopedBlockMatch = src.match(/const WORKSPACE_SCOPED_TOOLS[\s\S]*?\n\s*\]\n\n\s*const GLOBAL_TOOLS/)
    expect(scopedBlockMatch).not.toBeNull()
    const scopedBlock = scopedBlockMatch?.[0] ?? ''
    expect(scopedBlock).not.toContain('...WORKSPACE_CREATION_TOOLS')
    expect(scopedBlock).not.toContain('...WORKSPACE_LIFECYCLE_TOOLS')
    for (const toolName of ['list_workspaces', 'stop_workspace']) {
      expect(scopedBlock).not.toMatch(new RegExp(`name:\\s*['"]${toolName}['"]`))
    }
  })

  it('asks the backend to filter search_codebase by workspace unless scope is all', async () => {
    const db = new Database(':memory:')
    try {
      const backendRequest = vi.fn(async () => [{ workspaceId: 'own' }])
      const dispatcher = createManagedMcpDispatcher({
        db,
        backendUrl: 'http://localhost',
        env: {},
        backendRequest,
        workspaceId: 'own',
      })
      await dispatcher.callTool('search_codebase', { query: 'needle', limit: 5 })
      await dispatcher.callTool('search_codebase', { query: 'needle', scope: 'all' })
      const urls = backendRequest.mock.calls.map((call) => new URL(String((call as unknown[])[1]), 'http://localhost'))
      expect(urls[0].searchParams.get('workspaceId')).toBe('own')
      expect(urls[0].searchParams.get('limit')).toBe('5')
      expect(urls[1].searchParams.has('workspaceId')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('lists Slack tools only for workspace launches and drops posting from restricted report launches', async () => {
    const db = new Database(':memory:')
    try {
      const slackTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
      const context = { db, backendUrl: 'http://localhost', env: {}, backendRequest: vi.fn(), slackTool }
      const names = (env: Record<string, string>, workspaceId?: string) =>
        createManagedMcpDispatcher({ ...context, env, workspaceId })
          .availableTools()
          .map((tool) => tool.name)
      expect(names({})).not.toContain('slack_read_thread')
      expect(names({})).not.toContain('slack_read_card')
      expect(names({})).not.toContain('slack_post_message')
      expect(names({}, 'own')).toEqual(
        expect.arrayContaining(['slack_read_card', 'slack_read_thread', 'slack_post_message']),
      )
      const restrictedEnvs: Record<string, string>[] = [
        { KOBO_HANDOFF_ID: 'h', KOBO_HANDOFF_TOKEN: 't' },
        { KOBO_FINAL_REVIEW_TOKEN: 't', KOBO_FINAL_REVIEW_SESSION_ID: 's' },
      ]
      for (const env of restrictedEnvs) {
        expect(names(env, 'own')).toContain('slack_read_thread')
        expect(names(env, 'own')).toContain('slack_read_card')
        expect(names(env, 'own')).not.toContain('slack_post_message')
      }
      const dispatcher = createManagedMcpDispatcher({ ...context, workspaceId: 'own' })
      expect(await dispatcher.callTool('slack_post_message', { text: 'hi' })).toEqual({
        content: [{ type: 'text', text: 'ok' }],
      })
      expect(slackTool).toHaveBeenCalledWith('slack_post_message', { text: 'hi' })
      const unbound = (await createManagedMcpDispatcher(context).callTool('slack_read_thread', { thread_ts: '1' })) as {
        isError?: boolean
      }
      expect(unbound.isError).toBe(true)
      const finalReview = createManagedMcpDispatcher({
        ...context,
        workspaceId: 'own',
        env: { KOBO_FINAL_REVIEW_TOKEN: 't', KOBO_FINAL_REVIEW_SESSION_ID: 's' },
      })
      expect(
        ((await finalReview.callTool('slack_post_message', { text: 'hi' })) as { isError?: boolean }).isError,
      ).toBe(true)
      expect(slackTool).toHaveBeenCalledTimes(1)
    } finally {
      db.close()
    }
  })

  it('gates the exposed tool list on workspaceId being set', () => {
    const db = new Database(':memory:')
    try {
      const context = { db, backendUrl: 'http://localhost', env: {}, backendRequest: vi.fn() }
      const global = createManagedMcpDispatcher(context).availableTools()
      const bound = createManagedMcpDispatcher({ ...context, workspaceId: 'own' }).availableTools()
      expect(global.some((tool) => tool.name === 'list_tasks')).toBe(false)
      expect(bound.some((tool) => tool.name === 'list_tasks')).toBe(true)
      for (const tools of [global, bound]) {
        expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length)
        expect(tools.some((tool) => tool.name === 'create_workspace')).toBe(true)
      }
      expect(global.find((tool) => tool.name === 'start_code_review')?.inputSchema.required).toContain('workspace_id')
      expect(bound.find((tool) => tool.name === 'start_code_review')?.inputSchema.required).not.toContain(
        'workspace_id',
      )
    } finally {
      db.close()
    }
  })

  it('no longer exits the process when KOBO_WORKSPACE_ID is unset', () => {
    const src = readServerSource()
    expect(src).not.toMatch(/KOBO_WORKSPACE_ID env var is required/)
  })

  it('gates workspace-scoped tool calls behind a single early check, not per-branch', () => {
    const src = readServerSource()
    expect(src).toMatch(/if \(!workspaceId && !GLOBAL_TOOL_NAMES\.has\(name\)\) \{\s*return fail\(/)
  })

  it('dispatches list_workspaces to listWorkspacesHandler locally', () => {
    const src = readServerSource()
    expect(src).toMatch(/name === 'list_workspaces'[\s\S]*?listWorkspacesHandler\s*\(/)
  })

  it('routes create_workspace/archive_workspace/stop_workspace through the backend HTTP API', () => {
    const src = readServerSource()
    expect(src).toMatch(/isWorkspaceCreationTool\(name\)[\s\S]*?dialogueTool\(/)
    expect(src).toMatch(/isWorkspaceLifecycleTool\(name\)[\s\S]*?dialogueTool\(/)
    expect(src).toMatch(
      /name === 'stop_workspace'[\s\S]*?backendRequest\(\s*['"]POST['"]\s*,\s*`\/api\/workspaces\/\$\{[^}]+\}\/stop`/,
    )
  })

  it('legacy stop_workspace requires workspace_id', () => {
    const src = readServerSource()
    expect(src).toMatch(/name === 'stop_workspace'[\s\S]*?return fail\('workspace_id parameter is required'\)/)
  })

  it('surfaces a clear "backend unreachable" message on network failure for the legacy lifecycle tools', () => {
    const src = readServerSource()
    expect(src).toMatch(/function backendErrorMessage\(/)
    expect(src).toMatch(/Kōbō backend unreachable at \$\{backendUrl\}/)
  })
})

describe('MCP server tool registration — get_ticket', () => {
  const readServerSource = () =>
    fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'managed-mcp-dispatcher.ts'), 'utf-8')

  it('exposes the source-agnostic get_ticket tool', () => {
    expect(readServerSource()).toMatch(/name:\s*['"]get_ticket['"]/)
  })

  it('does not register get_notion_ticket as a separate tool entry', () => {
    expect(readServerSource()).not.toMatch(/name:\s*['"]get_notion_ticket['"]/)
  })

  it('keeps get_notion_ticket as a back-compat alias in the dispatch', () => {
    expect(readServerSource()).toMatch(/name === 'get_ticket' \|\| name === 'get_notion_ticket'/)
  })
})
