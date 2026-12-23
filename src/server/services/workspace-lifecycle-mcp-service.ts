import { validateWorkspaceLifecycleArguments } from '../../shared/workspace-lifecycle-tools.js'

import { hasVisibleWorkspaceChildren } from './workspace-family-service.js'

type Dispatch = (path: string, init: RequestInit) => Promise<Response>

export class WorkspaceLifecycleMcpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly stage: string,
    readonly details: unknown = null,
  ) {
    super(message)
    this.name = 'WorkspaceLifecycleMcpError'
  }
}

async function request(
  dispatch: Dispatch,
  path: string,
  stage: string,
  method: string,
  body?: unknown,
): Promise<unknown> {
  const response = await dispatch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const payload = response.status === 204 ? null : await response.json().catch(() => null)
  if (!response.ok)
    throw new WorkspaceLifecycleMcpError(
      payload?.error ?? `Workspace lifecycle request failed (${response.status})`,
      response.status,
      payload?.code === 'confirm-family' ? 'confirm-family' : stage,
      payload,
    )
  return payload
}

/** The HTTP lifecycle remains the sole owner of stopping, locks and cleanup. */
export async function executeWorkspaceLifecycleTool(
  name: string,
  raw: unknown,
  dispatch: Dispatch,
  visibleWorkspaceIds?: string[],
): Promise<unknown> {
  let input: Record<string, unknown>
  try {
    input = validateWorkspaceLifecycleArguments(name, raw)
  } catch (error) {
    throw new WorkspaceLifecycleMcpError(error instanceof Error ? error.message : 'Invalid arguments', 400, 'validate')
  }
  const workspaceId = input.workspace_id as string
  if (
    (name === 'archive_workspace' || name === 'delete_workspace') &&
    input.confirm_parent_only !== true &&
    hasVisibleWorkspaceChildren(workspaceId, visibleWorkspaceIds)
  ) {
    throw new WorkspaceLifecycleMcpError(
      'Ask the user whether to include descendants before continuing. Use list_workspaces with parent_workspace_id and include_archived to identify them. Apply the tool once per chosen workspace, children first, with confirm_parent_only=true for a parent.',
      409,
      'confirm-family',
    )
  }
  const path = `/api/workspaces/${encodeURIComponent(workspaceId)}`
  if (name === 'add_workspace_tags' || name === 'remove_workspace_tags')
    return request(dispatch, `${path}/tags`, 'tags', 'PATCH', {
      operation: name === 'add_workspace_tags' ? 'add' : 'remove',
      tags: input.tags,
    })
  if (name === 'set_workspace_llm') {
    const updated = (await request(dispatch, path, 'set-llm', 'PATCH', {
      model: typeof input.model === 'string' ? input.model.trim() : undefined,
      reasoningEffort: typeof input.reasoning_effort === 'string' ? input.reasoning_effort.trim() : undefined,
    })) as { id: string; engine: string; model: string; reasoningEffort: string }
    return {
      workspaceId: updated.id,
      engine: updated.engine,
      model: updated.model,
      reasoningEffort: updated.reasoningEffort,
    }
  }
  if (name === 'run_setup_script') return request(dispatch, `${path}/run-setup-script`, 'setup', 'POST')
  if (name === 'set_workspace_status') return request(dispatch, path, 'set-status', 'PATCH', { status: input.status })
  if (name === 'switch_workspace_branch')
    return request(dispatch, `${path}/switch-branch`, 'switch-branch', 'POST', {
      branch: input.branch,
      create: input.create,
      sourceBranch: input.source_branch,
    })
  if (name === 'rename_workspace_branch')
    return request(dispatch, `${path}/rename-branch`, 'rename-branch', 'POST', {
      newName: input.new_name,
      renameRemote: input.rename_remote,
    })
  if (name === 'move_workspace_worktree')
    return request(dispatch, `${path}/move-worktree`, 'move-worktree', 'POST', { path: input.path })
  if (name === 'reconcile_workspace_checkout')
    return request(
      dispatch,
      `${path}/${input.mode === 'restore' ? 'restore-branch' : 'resync-branch'}`,
      'reconcile',
      'POST',
    )
  if (name === 'change_workspace_source_branch')
    return request(dispatch, `${path}/change-source-branch`, 'change-source-branch', 'POST', {
      newBase: (input.source_branch as string).trim(),
    })
  const confirmation = input.confirm_parent_only === true ? { confirmParentOnly: true } : undefined
  if (name === 'archive_workspace') return request(dispatch, `${path}/archive`, 'archive', 'POST', confirmation)
  if (name === 'purge_workspace_worktree') return request(dispatch, `${path}/purge-worktree`, 'purge', 'POST')
  if (name === 'unarchive_workspace') return request(dispatch, `${path}/unarchive`, 'unarchive', 'POST')

  if (name === 'restore_workspace') {
    type WorkspaceState = { archivedAt?: string | null; worktreePurgedAt?: string | null; worktreeOwned?: boolean }
    let workspace = (await request(dispatch, path, 'lookup', 'GET')) as WorkspaceState
    if (!workspace.archivedAt && !workspace.worktreePurgedAt) return { workspace, outcome: 'unchanged' }
    let restoration: { workspace: WorkspaceState; outcome: string; source?: string } = {
      workspace,
      outcome: 'unarchived',
    }
    if (workspace.worktreePurgedAt || workspace.worktreeOwned !== false) {
      // Even without a purge flag, check an owned archived checkout on disk.
      // The existing restore endpoint rejects missing manual deletions rather
      // than silently announcing successful restoration of an absent folder.
      restoration = (await request(dispatch, `${path}/restore-worktree`, 'restore', 'POST')) as typeof restoration
      workspace = restoration.workspace
    }
    if (workspace.archivedAt)
      workspace = (await request(dispatch, `${path}/unarchive`, 'unarchive', 'POST')) as WorkspaceState
    return { ...restoration, workspace }
  }

  const workspace = (await request(dispatch, path, 'lookup', 'GET')) as { workingBranch?: unknown } | null
  const confirmationBranch = (input.confirmation_branch as string).trim()
  if (workspace?.workingBranch !== confirmationBranch)
    throw new WorkspaceLifecycleMcpError(
      'confirmation_branch must match the current workspace working branch',
      409,
      'confirm-delete',
    )
  const result = await request(dispatch, path, 'delete', 'DELETE', {
    deleteLocalBranch: input.delete_local_branch ?? false,
    deleteRemoteBranch: input.delete_remote_branch ?? false,
    // Rechecked by the existing route under its lifecycle guard, so a changed
    // branch between GET and DELETE cannot authorize a different deletion.
    confirmationBranch,
    ...confirmation,
  })
  return result ?? { ok: true, workspaceId, warnings: [] }
}
