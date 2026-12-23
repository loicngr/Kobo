import { WorkspaceActionError } from 'src/stores/workspace'

const CODES = new Set([
  'agent_running',
  'dev_server_running',
  'dirty_worktree',
  'operation_in_progress',
  'detached_commits',
  'detached_head',
  'branch_exists',
  'branch_not_found',
  'open_pull_request',
  'pull_request_unknown',
  'folder_not_found',
  'remote_ahead',
  'path_exists',
  'same_as_source',
])

/** Translate a refusal to change the branch or the folder. Others keep the server message, which names the path. */
export function checkoutErrorMessage(error: unknown, t: (key: string) => string): string {
  if (error instanceof WorkspaceActionError && error.code && CODES.has(error.code))
    return t(`checkout.error.${error.code}`)
  return error instanceof Error ? error.message : t('git.operationFailed')
}
