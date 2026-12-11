import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('../server/services/websocket-service.js', () => ({ emit: vi.fn(), emitEphemeral: vi.fn() }))
vi.mock('../server/services/session-context-usage-service.js', () => ({ updateSessionContextUsage: vi.fn() }))
vi.mock('../server/services/workflow-run-service.js', () => ({ recordWorkflowUpdate: vi.fn() }))

import { routeEvent } from '../server/services/agent/event-router.js'
import { emit, emitEphemeral } from '../server/services/websocket-service.js'
import { recordWorkflowUpdate } from '../server/services/workflow-run-service.js'

beforeEach(() => vi.clearAllMocks())

it('hands workflow updates to the run service only, never to the persisted event history', () => {
  routeEvent('w1', 's1', {
    kind: 'workflow:update',
    toolCallId: 't1',
    status: 'running',
    sessionRole: 'parallel-review',
  })
  expect(recordWorkflowUpdate).toHaveBeenCalledWith('w1', 's1', { toolCallId: 't1', status: 'running' })
  expect(emit).not.toHaveBeenCalled()
  expect(emitEphemeral).not.toHaveBeenCalled()
  vi.mocked(recordWorkflowUpdate).mockImplementationOnce(() => {
    throw new Error('closed database')
  })
  vi.spyOn(console, 'error').mockImplementationOnce(() => {})
  expect(() => routeEvent('w1', 's1', { kind: 'workflow:update', toolCallId: 't1' })).not.toThrow()
})
