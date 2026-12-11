import { WORKFLOW_ID_PATTERN, type WorkflowRun } from '../../shared/workflow-runs.js'
import { stopWorkflowTask } from './agent/orchestrator.js'
import { removeEditedWorkflowScript, writeEditedWorkflowScript } from './workflow-run-files.js'
import {
  getStoredWorkflowRun,
  getWorkflowRun,
  interruptWorkflowRun,
  reserveWorkflowRelaunch,
  type StoredWorkflowRun,
  WorkflowRunError,
} from './workflow-run-service.js'
import { deliverWorkspaceMessage } from './workspace-message-service.js'
import { getWorkspace } from './workspace-service.js'

export async function stopWorkflowRun(workspaceId: string, id: string): Promise<WorkflowRun> {
  const run = getStoredWorkflowRun(workspaceId, id)
  if (run.status !== 'running') throw new WorkflowRunError(409, 'not_running', 'This workflow run is not running')
  if (!run.taskId) throw new WorkflowRunError(409, 'not_stoppable', 'Claude has not reported this run task yet')
  // Without a live controller for its session, the run is already not running.
  if ((await stopWorkflowTask(workspaceId, run.sessionId, run.taskId)) === 'no-controller') interruptWorkflowRun(run.id)
  return getWorkflowRun(workspaceId, id)
}

function assertRelaunchable(run: StoredWorkflowRun): { runId: string; scriptPath: string } {
  if (run.status === 'running')
    throw new WorkflowRunError(409, 'running', 'Stop this workflow run before running it again')
  if (!run.runId || !WORKFLOW_ID_PATTERN.test(run.runId) || !run.scriptPath)
    throw new WorkflowRunError(409, 'not_resumable', 'Claude did not report the script of this run')
  if (getWorkspace(run.workspaceId)?.engine !== 'claude-code')
    throw new WorkflowRunError(409, 'engine_changed', 'This workspace no longer uses Claude Code')
  return { runId: run.runId, scriptPath: run.scriptPath }
}

/**
 * A request to the agent, through the normal chat path and its guards: not a command.
 * One relaunch per run id at a time; a definitively refused request releases its
 * reservation and undoes `prepare`, a possibly delivered one keeps both.
 */
async function relaunch(
  run: StoredWorkflowRun,
  runId: string,
  prepare: () => { content: string; undo?: () => void },
): Promise<{ sessionId?: string }> {
  const release = reserveWorkflowRelaunch(run.sessionId, runId)
  let prepared: ReturnType<typeof prepare>
  try {
    prepared = prepare()
  } catch (error) {
    release()
    throw error
  }
  let dispatched = false
  try {
    return await deliverWorkspaceMessage(
      run.workspaceId,
      { content: prepared.content, sessionId: run.sessionId },
      { beforeDispatch: () => (dispatched = true) },
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (dispatched) throw new WorkflowRunError(409, 'delivery_unknown', reason)
    release()
    prepared.undo?.()
    throw new WorkflowRunError(409, 'message_refused', reason)
  }
}

const instruction = (scriptPath: string, runId: string) =>
  `Call the Workflow tool once with scriptPath "${scriptPath}" and resumeFromRunId "${runId}". ` +
  'Do not pass `script` and do not modify the file: finished agent calls replay from cache up to the first ' +
  'changed or unfinished one. If the tool refuses, report its error instead of retrying.'

export async function resumeWorkflowRun(workspaceId: string, id: string): Promise<{ sessionId?: string }> {
  const run = getStoredWorkflowRun(workspaceId, id)
  const { runId, scriptPath } = assertRelaunchable(run)
  if (run.status === 'completed') throw new WorkflowRunError(409, 'completed', 'This workflow run already completed')
  return relaunch(run, runId, () => ({
    content: `Kōbō operator request: resume the workflow run "${run.name ?? runId}" (run ${runId}).\n\n${instruction(scriptPath, runId)}`,
  }))
}

export async function runEditedWorkflowScript(
  workspaceId: string,
  id: string,
  content: string,
  baseSha256: string,
): Promise<{ sessionId?: string }> {
  const run = getStoredWorkflowRun(workspaceId, id)
  const { runId } = assertRelaunchable(run)
  return relaunch(run, runId, () => {
    const scriptPath = writeEditedWorkflowScript(run, content, baseSha256)
    return {
      content:
        `Kōbō operator request: run the operator's edited script of the workflow "${run.name ?? runId}" (run ${runId}), ` +
        `saved next to the original.\n\n${instruction(scriptPath, runId)}`,
      undo: () => removeEditedWorkflowScript(scriptPath),
    }
  })
}
