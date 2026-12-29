#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import type WebSocket from 'ws'
import { WebSocketServer } from 'ws'
import { closeDb, getDb } from './db/index.js'
import { getPendingMigrations, runMigrations } from './db/migrations.js'
import { hostCheckMiddleware } from './middleware/host-check-middleware.js'
import { networkAuthMiddleware, operatorDispatchAuthMiddleware } from './middleware/network-auth-middleware.js'
import { securityHeadersMiddleware } from './middleware/security-headers-middleware.js'
import { requestBodyLimitsMiddleware, trafficLimitsMiddleware } from './middleware/traffic-limits-middleware.js'
import activityRouter from './routes/activity.js'
import authRouter from './routes/auth.js'
import changelogRouter from './routes/changelog.js'
import devServerRouter from './routes/dev-server.js'
import documentsRouter from './routes/documents.js'
import { enginesRouter } from './routes/engines.js'
import environmentRouter from './routes/environment.js'
import exportRouter from './routes/export.js'
import fsRouter from './routes/fs.js'
import gitRouter from './routes/git.js'
import healthRouter from './routes/health.js'
import imagesRouter from './routes/images.js'
import integrationsRouter from './routes/integrations.js'
import internalMcpRouter from './routes/internal-mcp.js'
import maintenanceRouter from './routes/maintenance.js'
import mcpRouter from './routes/mcp.js'
import mcpCredentialsRouter from './routes/mcp-credentials.js'
import memoryRouter from './routes/memory.js'
import { migrationRouter } from './routes/migration.js'
import notionRouter from './routes/notion.js'
import pinnedMessagesRouter from './routes/pinned-messages.js'
import progressBarsRouter from './routes/progress-bars.js'
import pullRequestsRouter from './routes/pull-requests.js'
import scratchpadRouter, { shareRouter } from './routes/scratchpad.js'
import searchRouter from './routes/search.js'
import sentryRouter from './routes/sentry.js'
import settingsRouter from './routes/settings.js'
import slackRouter from './routes/slack.js'
import soundsRouter from './routes/sounds.js'
import sprintsRouter from './routes/sprints.js'
import templatesRouter from './routes/templates.js'
import usageRoutes from './routes/usage.js'
import userNotesRouter from './routes/user-notes.js'
import voiceRouter from './routes/voice.js'
import workspaceMessagesRouter from './routes/workspace-messages.js'
import workspaceTemplatesRouter from './routes/workspace-templates.js'
import workspacesRouter from './routes/workspaces.js'
import {
  getActiveSessionId,
  getAvailableSkills,
  isParallelReviewSession,
  reconcileOrphanSessions,
  restoreRetryCountsFromDb,
  resumePendingReviewReturns,
  setBackendPort,
  startAgent,
  startWatchdog,
  stopAgentAndWait,
  stopAllAgents,
  stopWatchdog,
} from './services/agent/orchestrator.js'
import * as autoLoopService from './services/auto-loop-service.js'
import { startAwaitingUserReminder, stopAwaitingUserReminder } from './services/awaiting-user-reminder-service.js'
import { runContentMigrationIfNeeded } from './services/content-migration-service.js'
import * as cronService from './services/cron-service.js'
import {
  createDailyDbBackupIfNeeded,
  createPreMigrationBackup,
  startDailyDbBackupScheduler,
} from './services/db-backup-service.js'
import {
  beginDevServerShutdown,
  startDevServer,
  stopAllDevServers,
  stopDevServer,
} from './services/dev-server-service.js'
import { onKoboShutdown } from './services/lifecycle-hook-service.js'
import { reconcileMessageRequests } from './services/mcp-message-request-service.js'
import { reconcileMemoryContextsOnStartup } from './services/memory-context-service.js'
import {
  generateToken,
  getLanHostnames,
  getLanUrls,
  isAllowedOrigin,
  isAllowedRequestHost,
  resolveBindHost,
  resolveDevClientOrigin,
  resolveNetworkAccessEnvOverrides,
  resolveProxyHostname,
  resolveProxyOrigin,
  setListeningHost,
} from './services/network-access-service.js'
import {
  consumeWebSocketTicket,
  initializeBrowserSessions,
  isNetworkTransportAllowed,
  registerNetworkSocket,
} from './services/network-session-service.js'
import { startPrWatcher, stopPrWatcher } from './services/pr-watcher-service.js'
import { startPreviewGateway, stopPreviewGateway } from './services/preview-service.js'
import { reconcileOrphanedProgressBars } from './services/progress-bar-service.js'
import * as quotaBackoffService from './services/quota-backoff-service.js'
import { reconcileReviewReturns } from './services/review-return-service.js'
import { startSearchIndex, stopSearchIndex } from './services/search-service.js'
import { reconcileSessionHandoffs } from './services/session-handoff-service.js'
import { getGlobalSettings, updateNetworkAccessSettings } from './services/settings-service.js'
import { startSlack, stopSlack } from './services/slack/slack-service.js'
import { reloadDefaultTemplates } from './services/templates-service.js'
import { destroyAllTerminals } from './services/terminal-service.js'
import { handleTerminalConnection } from './services/terminal-websocket-service.js'
import { startUpdateChecker, stopUpdateChecker } from './services/update-check-service.js'
import { startUsagePoller, stopUsagePoller } from './services/usage/index.js'
import * as wakeupService from './services/wakeup-service.js'
import { handleConnection, setMessageHandler } from './services/websocket-service.js'
import { reconcileWorkflowRuns } from './services/workflow-run-service.js'
import { reconcileGroupMessageBatches, stopGroupMessageBatches } from './services/workspace-group-message-service.js'
import { startMessageQueue, stopMessageQueue } from './services/workspace-message-queue-service.js'
import { reconcileQueuedMessages } from './services/workspace-message-queue-store.js'
import { deliverWorkspaceMessage } from './services/workspace-message-service.js'
import { getWorkspace } from './services/workspace-service.js'
import { resolveRetentionConfig } from './services/ws-events-retention-service.js'
import { runWsEventsRetention, stopWsEventsRetention } from './services/ws-events-retention-worker-service.js'
import {
  getChangelogPath,
  getClientSpaPath,
  getDbPath,
  getKoboHome,
  getPackageVersion,
  resolveSpaFile,
} from './utils/paths.js'
import { formatStartupBanner, readStartupNotes, startStartupSpinner, startupDebug } from './utils/startup-display.js'

startupDebug(`[kobo] Kōbō home: ${getKoboHome()}`)

// Initialize DB + run migrations
const db = getDb()

// Pre-migration backup: snapshot the DB before applying any pending schema
// migration so a botched upgrade can be rolled back manually. Best-effort —
// a backup failure must not block boot (the daily backup is a second net).
try {
  const pending = getPendingMigrations(db)
  if (pending.length > 0) {
    const result = await createPreMigrationBackup(db, getDbPath(), `v${pending[pending.length - 1]}`)
    startupDebug(`[kobo] Pre-migration backup before applying ${pending.length} migration(s): ${result.created}`)
    if (result.deleted.length > 0) {
      startupDebug(`[kobo] Rotated ${result.deleted.length} old pre-migration backup(s)`)
    }
  }
} catch (err) {
  console.error('[kobo] Pre-migration backup failed (continuing — daily backup remains as fallback):', err)
}

runMigrations(db)
initializeBrowserSessions(db)
reconcileMessageRequests(db)
reconcileQueuedMessages(db)
reconcileGroupMessageBatches(db)
reconcileMemoryContextsOnStartup()
startSearchIndex()

// Event retention. OPT-IN: disabled by default, so this is a no-op until the
// user sets a window in Settings → Worktrees. Deliberately not enabled by
// default — turning it on for an existing install would delete months of
// conversation on the next upgrade, which is precisely why the UI shows a
// count and asks first.
// Best-effort — a failure must never block boot.
async function runRetentionPass(context: string): Promise<void> {
  try {
    const retentionConfig = resolveRetentionConfig(getGlobalSettings())
    if (retentionConfig.retentionDays <= 0) return
    const retentionStartedAt = Date.now()
    const retention = await runWsEventsRetention(retentionConfig)
    if (retention.deleted > 0 || retention.vacuumed) {
      console.log(
        `[kobo] Event retention ${context} (${retentionConfig.retentionDays} d, keeping ${retentionConfig.keepPerWorkspace}/workspace): ` +
          `${retention.deleted} agent event(s) permanently deleted, ` +
          `${retention.sessionsRecomputed} session metric(s) recomputed, ` +
          `${retention.vacuumed ? `VACUUM reclaimed ${retention.freePagesBefore - retention.freePagesAfter} page(s), ` : ''}` +
          `${Date.now() - retentionStartedAt} ms`,
      )
    }
  } catch (err) {
    console.error('[kobo] Event retention failed (continuing):', err)
  }
}

void runRetentionPass('at boot')

// Kōbō is a daemon people leave running for weeks, and `emit` writes a row per
// agent event. Running the pass only at boot meant a window the user enabled
// was not applied again until the next restart.
const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000
const retentionTimer = setInterval(() => void runRetentionPass('daily'), RETENTION_INTERVAL_MS)
retentionTimer.unref?.()

// Check on boot and hourly so servers running longer than a day keep backing up.
const dailyBackupScheduler = startDailyDbBackupScheduler(async () => {
  const result = await createDailyDbBackupIfNeeded(db, getDbPath())
  if (result.created) startupDebug(`[kobo] Daily DB backup: ${result.created}`)
})

// Initialize process cleanup, agent watchdog, PR watcher, and wakeup rehydration
reconcileOrphanSessions()
reconcileOrphanedProgressBars()
reconcileWorkflowRuns()
reconcileReviewReturns()
reconcileSessionHandoffs()
// Deliver any new default prompt templates to existing installs (seed-once via the
// seededDefaultSlugs watermark; never overwrites or re-adds deleted defaults).
try {
  const { added } = reloadDefaultTemplates()
  if (added.length > 0) {
    console.log(`[templates] Added ${added.length} new default template(s): ${added.join(', ')}`)
  }
} catch (err) {
  console.error('[templates] reloadDefaultTemplates on boot failed:', err)
}
startPrWatcher()
startUsagePoller()
startAwaitingUserReminder()

// Create Hono app
const app = new Hono()

// Refuse requests addressed to a hostname we are not reachable at, so a page
// that re-resolves its own domain to 127.0.0.1 cannot read our responses as
// same-origin. Mounted on every path, ahead of the token gate: the SPA shell
// is served outside /api/*, and rebinding targets the browser, not the socket.
app.use('*', securityHeadersMiddleware())
app.use('*', hostCheckMiddleware)

// Gate non-loopback requests behind the network-access token (loopback exempt).
app.use('/api/*', trafficLimitsMiddleware())
app.use('/api/*', networkAuthMiddleware)
app.use('/api/*', requestBodyLimitsMiddleware())
app.use('/api/*', operatorDispatchAuthMiddleware)

// Health check (root / is handled by the SPA catch-all below)
app.get('/api/health', (c) => c.json({ status: 'ok', version: getPackageVersion() }))

// Mount route sub-routers
app.route('/api/sprints', sprintsRouter)
app.route('/api/workspaces', workspacesRouter)
app.route('/api/workspace-messages', workspaceMessagesRouter)
app.route('/api/auth', authRouter)
app.route('/api/internal-mcp', internalMcpRouter)
app.route('/api/mcp-credentials', mcpCredentialsRouter)
app.route('/api/mcp', mcpRouter)
app.route('/api/memory', memoryRouter)
app.route('/api/progress-bars', progressBarsRouter)
app.route('/api/pinned-messages', pinnedMessagesRouter)
app.route('/api/notes', userNotesRouter)
app.route('/api/scratchpad', scratchpadRouter)
app.route('/api/share', shareRouter)
app.route('/api/pull-requests', pullRequestsRouter)
app.route('/api/workspaces', imagesRouter)
app.route('/api/notion', notionRouter)
app.route('/api/sentry', sentryRouter)
app.route('/api/git', gitRouter)
app.route('/api/fs', fsRouter)
app.route('/api/changelog', changelogRouter)
app.route('/api/activity', activityRouter)
app.route('/api/settings', settingsRouter)
app.route('/api/dev-server', devServerRouter)
app.route('/api/templates', templatesRouter)
app.route('/api/workspace-templates', workspaceTemplatesRouter)
app.route('/api/usage', usageRoutes)
app.route('/api/workspaces', documentsRouter)
app.route('/api/workspaces', exportRouter)
app.route('/api/search', searchRouter)
app.route('/api/health', healthRouter)
app.route('/api/maintenance', maintenanceRouter)
app.route('/api/engines', enginesRouter)
app.route('/api/environment', environmentRouter)
app.route('/api/integrations', integrationsRouter)
app.route('/api/slack', slackRouter)
app.route('/api/sounds', soundsRouter)
app.route('/api/migration', migrationRouter)
app.route('/api/voice', voiceRouter)

// Skills endpoint
app.get('/api/skills', (c) => c.json(getAvailableSkills()))

const PORT = parseInt(process.env.SERVER_PORT || process.env.PORT || '3000', 10)

// Serve static files from the built SPA if present (production mode).
// The path is resolved relative to the package install directory, so this
// works both in dev (tsx running from src/) and when installed via npm / npx
// (node running from dist/).
const clientDistPath = getClientSpaPath()

if (clientDistPath) {
  app.get('*', async (c) => {
    const url = new URL(c.req.url)
    // Traversal guard + SPA fallback live in one tested function: the inline
    // version once rejected `/` itself and shipped a 404 on the home page.
    const filePath = resolveSpaFile(clientDistPath, url.pathname)
    if (!filePath) {
      return c.notFound()
    }

    const content = fs.readFileSync(filePath)
    const ext = path.extname(filePath)
    const mimeTypes: Record<string, string> = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
    }
    const contentType = mimeTypes[ext] ?? 'application/octet-stream'

    return new Response(content, {
      headers: { 'Content-Type': contentType },
    })
  })
}

// Create HTTP server via @hono/node-server
const networkAccessEnvOverrides = resolveNetworkAccessEnvOverrides(process.env)
if (Object.keys(networkAccessEnvOverrides).length > 0) {
  const patch: typeof networkAccessEnvOverrides & { networkAccessToken?: string } = {
    ...networkAccessEnvOverrides,
  }
  if (networkAccessEnvOverrides.networkAccessEnabled && !getGlobalSettings().networkAccessToken) {
    patch.networkAccessToken = generateToken()
  }
  updateNetworkAccessSettings(patch)
}
startPreviewGateway()
const bindHost = resolveBindHost(getGlobalSettings().networkAccessEnabled)
const stopStartupSpinner = startStartupSpinner()
const server = serve(
  {
    fetch: app.fetch,
    port: PORT,
    hostname: bindHost,
  },
  (info) => {
    setBackendPort(info.port)
    setListeningHost(bindHost)
    // Restored agents receive the actual listening endpoint, including an
    // ephemeral or SERVER_PORT-selected port. Quota ownership comes first.
    restoreRetryCountsFromDb()
    quotaBackoffService.restoreOnBoot((workspaceId, pending) =>
      autoLoopService.onQuotaBackoffExpired(workspaceId, pending),
    )
    resumePendingReviewReturns()
    autoLoopService.rehydrate()
    wakeupService.rehydrate()
    cronService.restoreOnBoot()
    startWatchdog()
    startUpdateChecker()
    void startSlack()
    startMessageQueue()
    stopStartupSpinner()
    const settings = getGlobalSettings()
    console.log(
      formatStartupBanner({
        version: getPackageVersion(),
        port: info.port,
        devClientOrigin: resolveDevClientOrigin(),
        networkEnabled: settings.networkAccessEnabled,
        lanUrls: settings.networkAccessEnabled ? getLanUrls(info.port) : [],
        changelog: readStartupNotes(getChangelogPath()),
        color: Boolean(process.stdout.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env)),
      }),
    )
    // Content migration runs AFTER the HTTP listener is up so the frontend
    // can observe progress via WS broadcasts + GET /api/migration/status.
    // Not awaited — the callback returns quickly, the migration runs in the
    // background.
    void runContentMigrationIfNeeded(getDb(), getDbPath()).catch((err) => {
      console.error('[boot] content migration failed:', err)
    })
  },
)

server.on('error', (err: NodeJS.ErrnoException) => {
  stopStartupSpinner()
  if (err.code === 'EADDRINUSE') {
    console.error(`[kobo] Port ${PORT} is already in use. Stop the other server or choose another SERVER_PORT.`)
  } else {
    console.error('[kobo] Unable to start the server:', err)
  }
  void gracefulShutdown('server error', 1)
})

// Create WebSocketServer attached to the HTTP server
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false })
const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false })

// Wire WebSocket connections to websocket-service.handleConnection()
wss.on('connection', (ws) => {
  handleConnection(ws)
})

// Wire terminal WebSocket connections
terminalWss.on('connection', (ws: WebSocket, workspaceId: string) => {
  handleTerminalConnection(ws, workspaceId, () => isShuttingDown)
})

// Wire websocket-service message handler to the agent orchestrator
setMessageHandler(async (type, payload) => {
  const p = payload as {
    workspaceId?: string
    content?: string
    prompt?: string
    sessionId?: string
    agentPermissionModeOverride?: 'plan' | 'bypass' | 'strict' | 'interactive'
    force?: boolean
    clientMessageId?: string
  } | null

  if (type === 'chat:message' && p?.workspaceId && p?.content) {
    try {
      await deliverWorkspaceMessage(p.workspaceId, { ...p, content: p.content })
    } catch (error) {
      console.error(`[ws] chat:message failed for workspace ${p.workspaceId}:`, error)
    }
  }

  if (type === 'workspace:start' && p?.workspaceId) {
    try {
      if (p.sessionId && isParallelReviewSession(p.workspaceId, p.sessionId))
        throw new Error('Parallel review sessions cannot be resumed as the primary agent')
      const workspace = getWorkspace(p.workspaceId)
      if (!workspace) {
        console.error(`[ws] workspace:start — workspace '${p.workspaceId}' not found`)
        return
      }
      const worktreePath = workspace.worktreePath
      const prompt = p.prompt ?? 'Continue the previous task where you left off.'
      startAgent(
        p.workspaceId,
        worktreePath,
        prompt,
        workspace.model,
        false,
        workspace.agentPermissionMode,
        undefined,
        workspace.reasoningEffort,
      )
    } catch (err) {
      console.error('[ws] Failed to start agent:', err)
    }
  }

  if (type === 'workspace:stop' && p?.workspaceId) {
    try {
      // Share the HTTP stop contract, including loops waiting without an agent.
      await stopAgentAndWait(p.workspaceId)
    } catch (err) {
      console.error('[ws] Failed to stop agent:', err)
    }
  }

  if (type === 'devserver:start' && p?.workspaceId) {
    try {
      startDevServer(p.workspaceId)
    } catch (err) {
      console.error('[ws] Failed to start dev-server:', err)
    }
  }

  if (type === 'devserver:stop' && p?.workspaceId) {
    void stopDevServer(p.workspaceId).catch((err) => {
      console.error('[ws] Failed to stop dev-server:', err)
    })
  }
})

// Handle WebSocket upgrade requests on /ws path
server.on('upgrade', (request, socket, head) => {
  if (isShuttingDown) {
    socket.destroy()
    return
  }
  let upgradeUrl: URL
  try {
    const raw = request.url ?? '/'
    if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) throw new Error('Invalid upgrade path')
    upgradeUrl = new URL(raw, `http://localhost:${PORT}`)
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
    socket.destroy()
    return
  }
  const { pathname } = upgradeUrl
  let wsGlobal: ReturnType<typeof getGlobalSettings>
  try {
    wsGlobal = getGlobalSettings()
  } catch {
    socket.destroy()
    return
  }
  if (!isNetworkTransportAllowed(request.socket.remoteAddress, wsGlobal)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }

  // WebSockets are exempt from the same-origin policy and send no preflight,
  // so without these two any page the user visits could open /ws/terminal/<id>
  // and drive a real shell here. Checked before the token gate: on loopback the
  // token gate lets everything through, which is exactly the case a malicious
  // page exploits. The HTTP side gets the same pair from hostCheckMiddleware,
  // which does not see upgrade requests.
  const wsHost = request.headers.host
  if (
    !isAllowedRequestHost({
      host: wsHost,
      enabled: wsGlobal.networkAccessEnabled,
      lanHostnames: getLanHostnames(),
      behindProxy: wsGlobal.networkAccessBehindProxy,
      proxyHostname: resolveProxyHostname(),
    })
  ) {
    console.warn('[host-check] WS 403 (forbidden host)')
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }

  if (
    !isAllowedOrigin({
      origin: request.headers.origin,
      requestHost: wsHost,
      behindProxy: wsGlobal.networkAccessBehindProxy,
      proxyHostname: resolveProxyHostname(),
      devOrigin: resolveDevClientOrigin(),
      proxyOrigin: resolveProxyOrigin(),
    })
  ) {
    console.warn('[origin-check] WS 403 (forbidden origin)')
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
    return
  }

  const ticket = consumeWebSocketTicket(upgradeUrl.searchParams.get('ticket'), pathname, wsGlobal)
  if (!ticket) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }

  if (pathname === '/ws') {
    wss.handleUpgrade(request, socket, head, (ws) => {
      if (
        registerNetworkSocket(
          ws,
          request.socket.remoteAddress ?? 'unknown',
          wsGlobal,
          getGlobalSettings,
          ticket.session,
        )
      )
        wss.emit('connection', ws, request)
    })
  } else if (pathname.startsWith('/ws/terminal/')) {
    const workspaceId = pathname.slice('/ws/terminal/'.length)
    if (!workspaceId) {
      socket.destroy()
      return
    }
    terminalWss.handleUpgrade(request, socket, head, (ws) => {
      if (
        registerNetworkSocket(
          ws,
          request.socket.remoteAddress ?? 'unknown',
          wsGlobal,
          getGlobalSettings,
          ticket.session,
        )
      )
        terminalWss.emit('connection', ws, workspaceId)
    })
  } else {
    socket.destroy()
  }
})

// Graceful shutdown handler
let isShuttingDown = false

async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) return
  isShuttingDown = true
  beginDevServerShutdown()
  const stopDevServersOnShutdown = getGlobalSettings().stopDevServersOnShutdown !== false
  stopUpdateChecker()
  const groupMessagesStopped = stopGroupMessageBatches()
  const slackStopped = stopSlack()
  const messageQueueStopped = stopMessageQueue()

  console.log(`\n[kobo] Received ${signal}, shutting down gracefully…`)

  stopPreviewGateway()
  const forceExitTimer = setTimeout(() => {
    console.error('[kobo] Graceful shutdown timed out; forcing exit')
    process.exit(1)
  }, 150_000)
  forceExitTimer.unref()

  // Ask WebSocket clients to leave so their upgraded HTTP connections do not
  // keep server.close() waiting indefinitely.
  for (const client of wss.clients) client.close(1001, 'Server shutting down')
  for (const client of terminalWss.clients) client.close(1001, 'Server shutting down')

  try {
    await destroyAllTerminals()
    console.log('[kobo] Terminals killed')
  } catch {
    // Best-effort
  }

  // Stop background services
  try {
    stopWatchdog()
  } catch {
    // Best-effort
  }

  try {
    stopPrWatcher()
  } catch {
    // Best-effort
  }

  try {
    stopUsagePoller()
  } catch {
    // Best-effort
  }

  try {
    stopAwaitingUserReminder()
  } catch {
    // Best-effort
  }

  clearInterval(retentionTimer)

  // Stop local writers before user hooks, leaving Docker available to those hooks.
  try {
    await Promise.all([stopAllAgents(), stopAllDevServers({ preserveDocker: true })])
    await onKoboShutdown(signal, (workspaceId) => getActiveSessionId(workspaceId) !== undefined)
  } catch {
    // Best-effort
  }
  try {
    if (stopDevServersOnShutdown) {
      await stopAllDevServers()
      console.log('[kobo] Dev servers stopped')
    } else {
      console.log('[kobo] Local dev processes stopped; Docker services left to the configured shutdown hooks')
    }
  } catch (err) {
    console.error('[kobo] Dev-server shutdown failed:', err)
  }

  // Stop accepting new HTTP/WS work, then let in-flight handlers finish before
  // closing SQLite. Closing the DB earlier makes those handlers fail midway.
  try {
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => terminalWss.close(() => resolve())),
    ])
    console.log('[kobo] HTTP and WebSocket servers closed')
  } finally {
    try {
      const stopped = await Promise.allSettled([
        groupMessagesStopped,
        slackStopped,
        messageQueueStopped,
        stopWsEventsRetention(),
        stopSearchIndex(),
        dailyBackupScheduler.stop(),
      ])
      for (const result of stopped) {
        if (result.status === 'rejected') console.error('[kobo] Background service shutdown failed:', result.reason)
      }
      closeDb()
      console.log('[kobo] Database closed')
    } catch {
      // Best-effort
    }
  }

  clearTimeout(forceExitTimer)
  console.log('[kobo] Shutdown complete')
  process.exit(exitCode)
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => void gracefulShutdown('SIGINT'))
// Fermeture du terminal parent : sans ce gestionnaire, Node termine le
// process sans passer par l'arrêt propre, donc sans fermer la base.
process.on('SIGHUP', () => void gracefulShutdown('SIGHUP'))

// Un `EPIPE` sur stdout/stderr — typiquement quand la sortie est redirigée
// vers un lecteur qui s'est fermé — est émis de façon asynchrone et tue le
// process. On l'ignore : perdre une ligne de journal ne doit jamais arrêter
// le serveur.
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

// Filets de dernier recours. On ne poursuit PAS l'exécution après une
// exception non capturée : l'état du process est indéterminé. On garantit
// seulement une trace exploitable et une fermeture propre de la base et des
// WebSockets — ce que la terminaison implicite de Node ne fait pas.
process.on('uncaughtException', (err) => {
  console.error('[kobo] Uncaught exception — shutting down:', err)
  void gracefulShutdown('uncaughtException', 1)
})

process.on('unhandledRejection', (reason) => {
  console.error('[kobo] Unhandled promise rejection — shutting down:', reason)
  void gracefulShutdown('unhandledRejection', 1)
})
