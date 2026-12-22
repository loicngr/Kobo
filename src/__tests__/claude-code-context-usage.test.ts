import { rmSync } from 'node:fs'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../server/db/index.js'
import { createClaudeCodeEngine } from '../server/services/agent/engines/claude-code/engine.js'
import { routeEvent } from '../server/services/agent/event-router.js'
import { emitEphemeral } from '../server/services/websocket-service.js'
import { createIdleSession, createWorkspace, listSessions } from '../server/services/workspace-service.js'
import { makeEffectiveSettings } from './helpers/fixtures.js'
import { resetDb } from './helpers/reset-db.js'

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
vi.mock('../server/services/websocket-service.js', () => ({ emit: vi.fn(), emitEphemeral: vi.fn() }))

it('keeps the verified Claude window on interrupted resumes of the same native conversation and model', async ({
  onTestFinished,
}) => {
  const { tmpDir, dbPath } = await resetDb()
  onTestFinished(() => {
    closeDb()
    rmSync(tmpDir, { recursive: true, force: true })
  })
  const { id } = createWorkspace({ name: 'W', projectPath: tmpDir, sourceBranch: 'main', workingBranch: 'context' })
  const session = createIdleSession(id)
  let resumeFromEngineSessionId: string | undefined
  async function run(nativeId: string, model: string, usedTokens: number, capacity?: number) {
    vi.mocked(query).mockImplementationOnce(
      () =>
        ({
          getContextUsage: async () => ({ model, totalTokens: usedTokens, maxTokens: 441840 }),
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: nativeId, model: 'auto' }
            if (!capacity) throw new DOMException('Interrupted', 'AbortError')
            yield {
              type: 'result',
              subtype: 'success',
              session_id: nativeId,
              modelUsage: { [model]: { contextWindow: capacity } },
            }
          },
        }) as unknown as ReturnType<typeof query>,
    )
    const proc = await createClaudeCodeEngine().start(
      {
        workspaceId: id,
        workingDir: tmpDir,
        koboHome: tmpDir,
        backendUrl: 'http://localhost:3000',
        settings: makeEffectiveSettings(),
        prompt: 'hello',
        resumeFromEngineSessionId,
      },
      (event) => routeEvent(id, session.id, event),
    )
    await proc.closed
    resumeFromEngineSessionId = proc.engineSessionId
    const latest = listSessions(id)[0].contextUsage
    expect(latest).toMatchObject({ usedTokens, maxTokens: 441840 })
    expect(emitEphemeral).toHaveBeenLastCalledWith(id, 'session:context-usage', latest, session.id)
    return latest
  }

  expect(await run('original', 'opus', 374704, 1000000)).toHaveProperty('modelContextWindow', 1000000)
  closeDb()
  getDb(dbPath)
  expect(await run('original', 'opus', 374705)).toHaveProperty('modelContextWindow', 1000000)
  expect(await run('original', 'opus', 374706, 441840)).not.toHaveProperty('modelContextWindow')
  expect(await run('original', 'opus', 374707)).not.toHaveProperty('modelContextWindow')
  expect(await run('original', 'opus', 374708, 900000)).toHaveProperty('modelContextWindow', 900000)
  expect(await run('original', 'sonnet', 374709)).not.toHaveProperty('modelContextWindow')
  expect(await run('original', 'sonnet', 374710, 800000)).toHaveProperty('modelContextWindow', 800000)
  expect(await run('original', 'sonnet', 374711)).toHaveProperty('modelContextWindow', 800000)
  expect(await run('replacement', 'sonnet', 374712)).not.toHaveProperty('modelContextWindow')
})
