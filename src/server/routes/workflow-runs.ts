import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { WORKFLOW_LIMITS } from '../../shared/workflow-runs.js'
import { migrationGuard } from '../middleware/migration-guard.js'
import { resumeWorkflowRun, runEditedWorkflowScript, stopWorkflowRun } from '../services/workflow-run-actions.js'
import { readWorkflowResult, readWorkflowScript, readWorkflowTranscript } from '../services/workflow-run-files.js'
import {
  getStoredWorkflowRun,
  getWorkflowRun,
  listWorkflowRuns,
  WorkflowRunError,
} from '../services/workflow-run-service.js'
import { getWorkspace } from '../services/workspace-service.js'

/** Operator-only routes; file paths come only from the stored run, never from the request. */
const app = new Hono()

async function handle(c: Context, work: (workspaceId: string) => unknown): Promise<Response> {
  try {
    const workspaceId = c.req.param('id') as string
    if (!getWorkspace(workspaceId)) return c.json({ error: 'Workspace not found' }, 404)
    return c.json((await work(workspaceId)) as object)
  } catch (error) {
    if (error instanceof WorkflowRunError)
      return c.json({ error: error.message, code: error.code, ...error.details }, error.status)
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 500)
  }
}

const intParam = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

app.get('/:id/workflow-runs', (c) =>
  handle(c, (id) => ({ runs: listWorkflowRuns(id, intParam(c.req.query('limit'), 50)) })),
)
app.get('/:id/workflow-runs/:runId', (c) => handle(c, (id) => ({ run: getWorkflowRun(id, c.req.param('runId')) })))
app.get('/:id/workflow-runs/:runId/script', (c) =>
  handle(c, (id) => readWorkflowScript(getStoredWorkflowRun(id, c.req.param('runId')))),
)
app.post(
  '/:id/workflow-runs/:runId/script',
  migrationGuard,
  bodyLimit({ maxSize: WORKFLOW_LIMITS.scriptBytes * 2 }),
  (c) =>
    handle(c, async (id) => {
      const body = (await c.req.json().catch(() => null)) as { content?: unknown; baseSha256?: unknown } | null
      if (typeof body?.content !== 'string' || typeof body.baseSha256 !== 'string')
        throw new WorkflowRunError(400, 'invalid_body', 'content and baseSha256 are required strings')
      return runEditedWorkflowScript(id, c.req.param('runId'), body.content, body.baseSha256)
    }),
)
app.get('/:id/workflow-runs/:runId/agents/:agentId/transcript', (c) =>
  handle(c, (id) =>
    readWorkflowTranscript(
      getStoredWorkflowRun(id, c.req.param('runId')),
      c.req.param('agentId'),
      intParam(c.req.query('offset'), 0),
      intParam(c.req.query('limit'), 100),
    ),
  ),
)
app.get('/:id/workflow-runs/:runId/result', (c) =>
  handle(c, (id) => readWorkflowResult(getStoredWorkflowRun(id, c.req.param('runId')))),
)
app.post('/:id/workflow-runs/:runId/stop', migrationGuard, (c) =>
  handle(c, async (id) => ({ run: await stopWorkflowRun(id, c.req.param('runId')) })),
)
app.post('/:id/workflow-runs/:runId/resume', migrationGuard, (c) =>
  handle(c, (id) => resumeWorkflowRun(id, c.req.param('runId'))),
)

export default app
