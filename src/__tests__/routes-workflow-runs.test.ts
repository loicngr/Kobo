import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: undefined as unknown as Database.Database }))
vi.mock('../server/db/index.js', () => ({ getDb: () => state.db }))
vi.mock('../server/services/websocket-service.js', () => ({ emitEphemeral: vi.fn() }))
vi.mock('../server/middleware/migration-guard.js', () => ({
  migrationGuard: async (_c: unknown, next: () => Promise<void>) => next(),
}))
vi.mock('../server/services/workflow-run-actions.js', () => ({
  stopWorkflowRun: vi.fn(),
  resumeWorkflowRun: vi.fn(),
  runEditedWorkflowScript: vi.fn(),
}))
vi.mock('../server/services/workflow-run-files.js', () => ({
  readWorkflowScript: vi.fn(),
  readWorkflowTranscript: vi.fn(),
  readWorkflowResult: vi.fn(),
}))

import { initSchema } from '../server/db/schema.js'
import router from '../server/routes/workflow-runs.js'
import { resumeWorkflowRun, runEditedWorkflowScript, stopWorkflowRun } from '../server/services/workflow-run-actions.js'
import { readWorkflowScript, readWorkflowTranscript } from '../server/services/workflow-run-files.js'
import { recordWorkflowUpdate, WorkflowRunError } from '../server/services/workflow-run-service.js'

const app = new Hono().route('/api/workspaces', router)
let runId: string

beforeEach(() => {
  state.db = new Database(':memory:')
  state.db.pragma('foreign_keys=ON')
  initSchema(state.db)
  state.db.exec(`INSERT INTO workspaces(id,name,project_path,source_branch,working_branch,created_at,updated_at)
    VALUES ('w1','W','/tmp','main','f','now','now'), ('w2','W2','/tmp','main','g','now','now');
    INSERT INTO agent_sessions(id,workspace_id,started_at) VALUES ('s1','w1','now')`)
  recordWorkflowUpdate('w1', 's1', {
    toolCallId: 't1',
    status: 'running',
    scriptPath: '/home/u/.claude/s.js',
    transcriptDir: '/home/u/.claude/t',
  })
  runId = (state.db.prepare('SELECT id FROM workflow_runs').get() as { id: string }).id
  vi.clearAllMocks()
})
afterEach(() => state.db.close())

const post = (path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('workflow run routes', () => {
  it('lists the runs of a workspace without engine file paths', async () => {
    const response = await app.request('/api/workspaces/w1/workflow-runs')
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]).toMatchObject({ id: runId, toolCallId: 't1', status: 'running', hasScript: true })
    expect(JSON.stringify(body)).not.toContain('.claude')
    expect((await app.request('/api/workspaces/nope/workflow-runs')).status).toBe(404)
  })

  it('scopes the detail to its workspace', async () => {
    expect((await (await app.request(`/api/workspaces/w1/workflow-runs/${runId}`)).json()).run.id).toBe(runId)
    expect((await app.request(`/api/workspaces/w2/workflow-runs/${runId}`)).status).toBe(404)
  })

  it('maps service errors with their code and details', async () => {
    vi.mocked(runEditedWorkflowScript).mockRejectedValue(
      new WorkflowRunError(412, 'script_changed', 'changed', { currentSha256: 'abc' }),
    )
    const response = await post(`/api/workspaces/w1/workflow-runs/${runId}/script`, {
      content: 'x',
      baseSha256: 'old',
    })
    expect(response.status).toBe(412)
    expect(await response.json()).toEqual({ error: 'changed', code: 'script_changed', currentSha256: 'abc' })
    expect((await post(`/api/workspaces/w1/workflow-runs/${runId}/script`, { content: 1 })).status).toBe(400)
  })

  it('reads the script, pages a transcript and runs the actions', async () => {
    vi.mocked(readWorkflowScript).mockReturnValue({ content: 'c', sha256: 'h' })
    expect(await (await app.request(`/api/workspaces/w1/workflow-runs/${runId}/script`)).json()).toEqual({
      content: 'c',
      sha256: 'h',
    })
    vi.mocked(readWorkflowTranscript).mockResolvedValue({ entries: [], nextOffset: null })
    await app.request(`/api/workspaces/w1/workflow-runs/${runId}/agents/a1/transcript?offset=20&limit=5`)
    expect(readWorkflowTranscript).toHaveBeenCalledWith(expect.objectContaining({ id: runId }), 'a1', 20, 5)
    vi.mocked(stopWorkflowRun).mockResolvedValue({ id: runId } as never)
    expect(await (await post(`/api/workspaces/w1/workflow-runs/${runId}/stop`, {})).json()).toEqual({
      run: { id: runId },
    })
    vi.mocked(resumeWorkflowRun).mockResolvedValue({ sessionId: 's1' })
    expect(await (await post(`/api/workspaces/w1/workflow-runs/${runId}/resume`, {})).json()).toEqual({
      sessionId: 's1',
    })
  })
})
