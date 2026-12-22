import { execFile as execFileCb } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { Hono } from 'hono'
import { getDb } from '../db/index.js'
import { SCHEMA_VERSION } from '../db/migrations.js'
import { resolveCodexBinary } from '../services/agent/engines/codex/spawn.js'
import { hasIntegrationMcpConfig } from '../services/agent/integration-mcp.js'
import { getGlobalSettings, getProjectSettings, SETTINGS_SCHEMA_VERSION } from '../services/settings-service.js'
import { type LogLevel, readRecentLogs } from '../utils/logger.js'
import { getDbPath, getKoboHome, getPackageVersion } from '../utils/paths.js'
import { slugifyProjectName } from '../utils/project-slug.js'
import { resolveWorkspaceWorktreePath } from '../utils/worktree-paths.js'

const app = new Hono()
const execFileAsync = promisify(execFileCb)

function integrationConfigured(integration: 'notion' | 'sentry', key: string): boolean {
  try {
    return hasIntegrationMcpConfig(integration, key)
  } catch {
    return false
  }
}

interface WorktreeCheck {
  workspaceId: string
  name: string
  path: string
  exists: boolean
}

interface QuotaBackoffRow {
  workspaceId: string
  name: string
  targetAt: string
  resetsAt: string | null
  source: string
  retryCount: number
}

interface PendingWakeupRow {
  workspaceId: string
  name: string
  targetAt: string
  reason: string | null
}

interface AutoLoopRow {
  workspaceId: string
  name: string
  ready: boolean
}

interface AgentSessionAliveRow {
  workspaceId: string
  workspaceName: string
  pid: number
  startedAt: string
}

interface DevServerRunningRow {
  workspaceId: string
  name: string
}

interface HealthReport {
  version: string
  koboHome: string
  db: {
    path: string
    sizeBytes: number | null
    schemaVersion: number
    currentSchemaVersion: number
  }
  settings: {
    schemaVersion: number
  }
  claudeCli: {
    available: boolean
    version: string | null
  }
  codexCli: {
    available: boolean
    version: string | null
  }
  mistralCli: {
    available: boolean
    version: string | null
  }
  /** Kōbō ships no forge credentials: `gh` / `glab` are the user's own. Toute
   *  la moitié « intégrer » du produit en dépend, et rien ne les sondait. */
  forgeCli: {
    gh: { available: boolean; version: string | null }
    glab: { available: boolean; version: string | null }
  }
  workspaces: {
    total: number
    archived: number
    worktreesMissing: WorktreeCheck[]
  }
  agentSessions: {
    orphaned: number
  }
  integrations: {
    notion: { configured: boolean; enabled: boolean }
    sentry: { configured: boolean; enabled: boolean }
    editor: { configured: boolean }
  }
  active: {
    quotaBackoffs: QuotaBackoffRow[]
    pendingWakeups: PendingWakeupRow[]
    autoLoopActive: AutoLoopRow[]
    agentSessionsAlive: AgentSessionAliveRow[]
    devServersRunning: DevServerRunningRow[]
  }
}

async function checkCli(binary: string): Promise<{ available: boolean; version: string | null }> {
  try {
    const { stdout } = await execFileAsync(binary, ['--version'], {
      encoding: 'utf-8',
      timeout: 2_000,
      maxBuffer: 64 * 1024,
    })
    return { available: true, version: stdout.trim() || null }
  } catch {
    return { available: false, version: null }
  }
}

function checkClaudeCli(): Promise<{ available: boolean; version: string | null }> {
  return checkCli('claude')
}

async function checkCodexCli(): Promise<{ available: boolean; version: string | null }> {
  try {
    return await checkCli(resolveCodexBinary())
  } catch {
    return { available: false, version: null }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function safeFileSize(p: string): number | null {
  try {
    return fs.statSync(p).size
  } catch {
    return null
  }
}

const VALID_LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error']

// GET /api/health/logs?limit=200&level=error — most recent entries, newest first.
// Declared BEFORE any dynamic segment, per the route-ordering invariant.
app.get('/logs', (c) => {
  try {
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '', 10)
    const limit = Number.isFinite(rawLimit) ? rawLimit : 200
    const rawLevel = c.req.query('level')
    const level = VALID_LOG_LEVELS.includes(rawLevel as LogLevel) ? (rawLevel as LogLevel) : undefined
    return c.json({ entries: readRecentLogs(level ? { limit, level } : { limit }) })
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to read logs' }, 500)
  }
})

// GET /api/health/report — detailed health diagnostics for the Health panel.
app.get('/report', async (c) => {
  const db = getDb()
  const dbPath = getDbPath()
  const home = getKoboHome()
  const cliChecks = Promise.all([
    checkClaudeCli(),
    checkCodexCli(),
    checkCli('vibe-acp'),
    checkCli('gh'),
    checkCli('glab'),
  ])

  // DB schema version
  const row = db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number | null }
  const dbSchemaVersion = row?.v ?? 0

  // Workspaces + worktrees on-disk check
  const workspaces = db
    .prepare('SELECT id, name, project_path, working_branch, worktree_path, archived_at FROM workspaces')
    .all() as Array<{
    id: string
    name: string
    project_path: string
    working_branch: string
    worktree_path: string | null
    archived_at: string | null
  }>

  const healthGlobalSettings = getGlobalSettings()
  const worktreesMissing: WorktreeCheck[] = []
  for (const ws of workspaces) {
    if (ws.archived_at) continue
    const wsProjectSettings = getProjectSettings(ws.project_path)
    const wsProjectSlug = healthGlobalSettings.worktreesPrefixByProject
      ? slugifyProjectName(wsProjectSettings?.displayName ?? '', ws.project_path)
      : undefined
    const wtPath =
      ws.worktree_path ??
      resolveWorkspaceWorktreePath(
        ws.project_path,
        ws.working_branch,
        healthGlobalSettings.worktreesPath,
        wsProjectSlug,
      )
    if (!fs.existsSync(wtPath)) {
      worktreesMissing.push({ workspaceId: ws.id, name: ws.name, path: wtPath, exists: false })
    }
  }

  // Orphan agent sessions — marked running but PID no longer alive.
  // Also collect the alive ones for the active-state panel.
  const runningSessions = db
    .prepare(`
      SELECT s.pid AS pid, s.workspace_id AS workspaceId, s.started_at AS startedAt, w.name AS workspaceName
      FROM agent_sessions s
      JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.status = 'running' AND s.pid IS NOT NULL
    `)
    .all() as Array<{ pid: number | null; workspaceId: string; startedAt: string; workspaceName: string }>
  let orphaned = 0
  const agentSessionsAlive: AgentSessionAliveRow[] = []
  for (const s of runningSessions) {
    if (!s.pid) continue
    if (isProcessAlive(s.pid)) {
      agentSessionsAlive.push({
        workspaceId: s.workspaceId,
        workspaceName: s.workspaceName,
        pid: s.pid,
        startedAt: s.startedAt,
      })
    } else {
      orphaned++
    }
  }

  // Active state — features the user wants to see at a glance:
  // pending quota backoffs, scheduled wakeups, armed auto-loops, running dev servers.
  const quotaBackoffs = db
    .prepare(`
      SELECT q.workspace_id AS workspaceId, w.name AS name, q.target_at AS targetAt,
             q.resets_at AS resetsAt, q.source AS source, q.retry_count AS retryCount
      FROM pending_quota_backoffs q
      JOIN workspaces w ON w.id = q.workspace_id
      ORDER BY q.target_at ASC
    `)
    .all() as QuotaBackoffRow[]

  const pendingWakeups = db
    .prepare(`
      SELECT p.workspace_id AS workspaceId, w.name AS name, p.target_at AS targetAt, p.reason AS reason
      FROM pending_wakeups p
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE p.delivered_at IS NULL
      ORDER BY p.target_at ASC
    `)
    .all() as PendingWakeupRow[]

  const autoLoopActiveRaw = db
    .prepare(`
      SELECT id AS workspaceId, name, auto_loop_ready AS ready
      FROM workspaces
      WHERE auto_loop = 1 AND archived_at IS NULL
      ORDER BY name ASC
    `)
    .all() as Array<{ workspaceId: string; name: string; ready: number }>
  const autoLoopActive: AutoLoopRow[] = autoLoopActiveRaw.map((r) => ({
    workspaceId: r.workspaceId,
    name: r.name,
    ready: r.ready === 1,
  }))

  const devServersRunning = db
    .prepare(`
      SELECT id AS workspaceId, name
      FROM workspaces
      WHERE dev_server_status = 'running' AND archived_at IS NULL
      ORDER BY name ASC
    `)
    .all() as DevServerRunningRow[]

  const settingsRow = db.prepare('SELECT COUNT(*) as n FROM workspaces').get() as { n: number }
  const archivedRow = db.prepare('SELECT COUNT(*) as n FROM workspaces WHERE archived_at IS NOT NULL').get() as {
    n: number
  }

  const [claudeCli, codexCli, mistralCli, ghCli, glabCli] = await cliChecks
  const report: HealthReport = {
    version: getPackageVersion(),
    koboHome: home,
    db: {
      path: dbPath,
      sizeBytes: safeFileSize(dbPath),
      schemaVersion: dbSchemaVersion,
      currentSchemaVersion: SCHEMA_VERSION,
    },
    settings: { schemaVersion: SETTINGS_SCHEMA_VERSION },
    claudeCli,
    codexCli,
    mistralCli,
    forgeCli: { gh: ghCli, glab: glabCli },
    workspaces: {
      total: settingsRow.n,
      archived: archivedRow.n,
      worktreesMissing,
    },
    agentSessions: { orphaned },
    integrations: {
      notion: {
        configured: integrationConfigured('notion', healthGlobalSettings.notionMcpKey),
        enabled: healthGlobalSettings.notionEnabled,
      },
      sentry: {
        configured: integrationConfigured('sentry', healthGlobalSettings.sentryMcpKey),
        enabled: healthGlobalSettings.sentryEnabled,
      },
      editor: { configured: Boolean(healthGlobalSettings.editorCommand) },
    },
    active: {
      quotaBackoffs,
      pendingWakeups,
      autoLoopActive,
      agentSessionsAlive,
      devServersRunning,
    },
  }

  return c.json(report)
})

export default app
