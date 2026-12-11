import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../server/services/agent/orchestrator.js', () => ({ stopWorkflowTask: vi.fn() }))
vi.mock('../server/services/workspace-message-service.js', () => ({ deliverWorkspaceMessage: vi.fn() }))
vi.mock('../server/services/workspace-service.js', () => ({ getWorkspace: vi.fn() }))
vi.mock('../server/services/workflow-run-files.js', () => ({
  writeEditedWorkflowScript: vi.fn(),
  removeEditedWorkflowScript: vi.fn(),
}))
vi.mock('../server/services/workflow-run-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/services/workflow-run-service.js')>()),
  getStoredWorkflowRun: vi.fn(),
  getWorkflowRun: vi.fn(),
  interruptWorkflowRun: vi.fn(),
  reserveWorkflowRelaunch: vi.fn(),
}))

import { stopWorkflowTask } from '../server/services/agent/orchestrator.js'
import { resumeWorkflowRun, runEditedWorkflowScript, stopWorkflowRun } from '../server/services/workflow-run-actions.js'
import { removeEditedWorkflowScript, writeEditedWorkflowScript } from '../server/services/workflow-run-files.js'
import {
  getStoredWorkflowRun,
  interruptWorkflowRun,
  reserveWorkflowRelaunch,
  type StoredWorkflowRun,
  WorkflowRunError,
} from '../server/services/workflow-run-service.js'
import { deliverWorkspaceMessage } from '../server/services/workspace-message-service.js'
import { getWorkspace } from '../server/services/workspace-service.js'

const release = vi.fn()
const stored = (overrides: Partial<StoredWorkflowRun> = {}): StoredWorkflowRun => ({
  id: 'r1',
  workspaceId: 'w1',
  sessionId: 's1',
  toolCallId: 't1',
  taskId: 'k1',
  runId: 'wf_1',
  resumedFromId: null,
  name: 'review',
  status: 'running',
  phases: [],
  agents: [],
  totalTokens: null,
  toolCalls: null,
  durationMs: null,
  hasScript: true,
  startedAt: 'now',
  updatedAt: 'now',
  endedAt: null,
  scriptPath: '/home/u/.claude/projects/p/s/workflows/scripts/review-wf_1.js',
  transcriptDir: '/home/u/.claude/projects/p/s/subagents/workflows/wf_1',
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getWorkspace).mockReturnValue({ engine: 'claude-code' } as never)
  vi.mocked(deliverWorkspaceMessage).mockResolvedValue({ sessionId: 's1' })
  vi.mocked(reserveWorkflowRelaunch).mockReturnValue(release)
})

describe('stopping a workflow run', () => {
  it('asks the live controller of the run session to stop the task', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored())
    vi.mocked(stopWorkflowTask).mockResolvedValue('requested')
    await stopWorkflowRun('w1', 'r1')
    expect(stopWorkflowTask).toHaveBeenCalledWith('w1', 's1', 'k1')
    expect(interruptWorkflowRun).not.toHaveBeenCalled()
  })

  it('marks the run interrupted when its session has no live controller', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored())
    vi.mocked(stopWorkflowTask).mockResolvedValue('no-controller')
    await stopWorkflowRun('w1', 'r1')
    expect(interruptWorkflowRun).toHaveBeenCalledWith('r1')
  })

  it('refuses a run that is not running', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'completed' }))
    await expect(stopWorkflowRun('w1', 'r1')).rejects.toMatchObject({ status: 409, code: 'not_running' })
    expect(stopWorkflowTask).not.toHaveBeenCalled()
  })
})

describe('resuming a workflow run', () => {
  it('asks the run session, through normal chat delivery, to call Workflow with the recorded script and run id', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'stopped' }))
    expect(await resumeWorkflowRun('w1', 'r1')).toEqual({ sessionId: 's1' })
    const [workspaceId, message] = vi.mocked(deliverWorkspaceMessage).mock.calls[0]
    expect(workspaceId).toBe('w1')
    expect(message.sessionId).toBe('s1')
    expect(message.content).toContain('scriptPath "/home/u/.claude/projects/p/s/workflows/scripts/review-wf_1.js"')
    expect(message.content).toContain('resumeFromRunId "wf_1"')
  })

  it('reports why the message was refused', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'interrupted' }))
    vi.mocked(deliverWorkspaceMessage).mockRejectedValue(new Error('Workspace is compacting its context'))
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({
      status: 409,
      code: 'message_refused',
      message: 'Workspace is compacting its context',
    })
  })

  it('refuses a running, completed or non-resumable run and another engine', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValueOnce(stored())
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({ status: 409 })
    vi.mocked(getStoredWorkflowRun).mockReturnValueOnce(stored({ status: 'completed' }))
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({ status: 409 })
    vi.mocked(getStoredWorkflowRun).mockReturnValueOnce(stored({ status: 'failed', runId: null }))
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({ status: 409 })
    vi.mocked(getStoredWorkflowRun).mockReturnValueOnce(stored({ status: 'failed' }))
    vi.mocked(getWorkspace).mockReturnValueOnce({ engine: 'codex' } as never)
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({ status: 409 })
    expect(deliverWorkspaceMessage).not.toHaveBeenCalled()
  })
})

describe('running an edited script', () => {
  it('saves the script next to the original, then resumes from it', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'completed' }))
    vi.mocked(writeEditedWorkflowScript).mockReturnValue('/home/u/.claude/x/review-wf_1.kobo-1.js')
    await runEditedWorkflowScript('w1', 'r1', 'new script', 'abc')
    expect(writeEditedWorkflowScript).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), 'new script', 'abc')
    const [, message] = vi.mocked(deliverWorkspaceMessage).mock.calls[0]
    expect(message.content).toContain('scriptPath "/home/u/.claude/x/review-wf_1.kobo-1.js"')
    expect(message.content).toContain('resumeFromRunId "wf_1"')
  })

  it('refuses while the run is running', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored())
    await expect(runEditedWorkflowScript('w1', 'r1', 'x', 'abc')).rejects.toMatchObject({ status: 409 })
    expect(writeEditedWorkflowScript).not.toHaveBeenCalled()
  })

  it('removes the edited file when delivery is refused, and keeps it when delivery is uncertain', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'failed' }))
    vi.mocked(writeEditedWorkflowScript).mockReturnValue('/c/review-wf_1.kobo-1.js')
    vi.mocked(deliverWorkspaceMessage).mockRejectedValueOnce(new Error('Workspace is compacting'))
    await expect(runEditedWorkflowScript('w1', 'r1', 'x', 'abc')).rejects.toMatchObject({ code: 'message_refused' })
    expect(removeEditedWorkflowScript).toHaveBeenCalledWith('/c/review-wf_1.kobo-1.js')
    expect(release).toHaveBeenCalledTimes(1)
    vi.clearAllMocks()
    vi.mocked(reserveWorkflowRelaunch).mockReturnValue(release)
    vi.mocked(deliverWorkspaceMessage).mockImplementationOnce(async (_workspace, _message, hooks) => {
      hooks?.beforeDispatch?.()
      throw new Error('connection lost')
    })
    await expect(runEditedWorkflowScript('w1', 'r1', 'x', 'abc')).rejects.toMatchObject({ code: 'delivery_unknown' })
    expect(removeEditedWorkflowScript).not.toHaveBeenCalled()
    // A possibly delivered request keeps its reservation against a second relaunch.
    expect(release).not.toHaveBeenCalled()
  })
})

describe('double relaunch', () => {
  it('refuses resume and edited-script runs while the run id is active, before writing anything', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'stopped' }))
    vi.mocked(reserveWorkflowRelaunch).mockImplementation(() => {
      throw new WorkflowRunError(409, 'run_already_active', 'busy')
    })
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({ code: 'run_already_active' })
    await expect(runEditedWorkflowScript('w1', 'r1', 'x', 'abc')).rejects.toMatchObject({ code: 'run_already_active' })
    expect(reserveWorkflowRelaunch).toHaveBeenCalledWith('s1', 'wf_1')
    expect(writeEditedWorkflowScript).not.toHaveBeenCalled()
    expect(deliverWorkspaceMessage).not.toHaveBeenCalled()
  })

  it('releases the reservation when a resume is refused, and keeps it once delivered', async () => {
    vi.mocked(getStoredWorkflowRun).mockReturnValue(stored({ status: 'stopped' }))
    await resumeWorkflowRun('w1', 'r1')
    expect(release).not.toHaveBeenCalled()
    vi.mocked(deliverWorkspaceMessage).mockRejectedValueOnce(new Error('refused'))
    await expect(resumeWorkflowRun('w1', 'r1')).rejects.toMatchObject({ code: 'message_refused' })
    expect(release).toHaveBeenCalledTimes(1)
  })
})
