import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { MAX_TAG_LENGTH, MAX_WORKSPACE_TAGS, validateWorkspaceTagList } from './workspace-tags.js'

const workspaceId = {
  type: 'string',
  minLength: 1,
  maxLength: 200,
  pattern: '^[A-Za-z0-9_-]+$',
  description: 'Exact workspace ID from list_workspaces. The reserved bulk endpoint name archived is forbidden.',
}
const confirmParentOnly = {
  type: 'boolean',
  const: true,
  description:
    'For a parent, ask the user which descendants to include. Set true to act on this workspace alone. For a confirmed family, call this tool for each chosen workspace, children first, stopping before a parent if a child fails.',
}
const branch = {
  type: 'string',
  minLength: 1,
  maxLength: 1024,
  description:
    'Current exact working branch name, from get_workspace. Required for every deletion, like the UI confirmation.',
}
const gitBranch = { type: 'string', minLength: 1, maxLength: 1024 }

export const SET_WORKSPACE_LLM_TOOL: Tool = {
  name: 'set_workspace_llm',
  description:
    'Change the model and/or reasoning effort for future launches of the current workspace engine. Omitted fields keep their values. Use auto for the engine default. Read get_workspace to inspect configured values and runningLlms.',
  inputSchema: {
    type: 'object',
    properties: {
      workspace_id: workspaceId,
      model: { type: 'string', minLength: 1, maxLength: 200 },
      reasoning_effort: { type: 'string', minLength: 1, maxLength: 200 },
    },
    required: ['workspace_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}

export const SET_WORKSPACE_STATUS_TOOL: Tool = {
  name: 'set_workspace_status',
  description:
    'Update a workspace business status using the same transitions and lifecycle guards as the UI. Does not change agent permissions, start/stop an agent or enable auto-loop. Cannot clear ongoing compaction or mark a live agent idle.',
  inputSchema: {
    type: 'object',
    properties: {
      workspace_id: workspaceId,
      status: { type: 'string', enum: ['brainstorming', 'executing', 'awaiting-user', 'completed', 'idle', 'error'] },
    },
    required: ['workspace_id', 'status'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

export const RUN_SETUP_SCRIPT_TOOL: Tool = {
  name: 'run_setup_script',
  description:
    'Re-run the configured project setup script in a workspace worktree, exactly like the UI action. Stops the running agent first and does not restart it. Uses the saved project/global setup configuration and normal workspace environment; no caller-supplied command or path. Logs stream to the workspace, with a five-minute script timeout. Calling this from the target agent stops that caller too: setup continues in the backend but the tool response may be lost. Inspect setup logs before retrying an uncertain execution; never retry automatically.',
  inputSchema: {
    type: 'object',
    properties: { workspace_id: workspaceId },
    required: ['workspace_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}

export const INTERNAL_RUN_SETUP_SCRIPT_TOOL: Tool = {
  ...RUN_SETUP_SCRIPT_TOOL,
  description: `${RUN_SETUP_SCRIPT_TOOL.description} Bound to the calling agent's workspace; omit workspace_id.`,
  inputSchema: { ...RUN_SETUP_SCRIPT_TOOL.inputSchema, required: [] },
}

export const WORKSPACE_TAG_TOOLS: Tool[] = ['add_workspace_tags', 'remove_workspace_tags'].map((name) => ({
  name,
  description: `${name === 'add_workspace_tags' ? 'Add tags to' : 'Remove tags from'} a workspace without replacing unrelated tags. Trim surrounding whitespace, deduplicate and match case-sensitively. Adding existing tags or removing absent tags is harmless. At most 50 tags per workspace, each at most 50 characters. Exceeding the limit fails without changes. Updates the visible workspace immediately. Does not edit the global tag catalogue.`,
  inputSchema: {
    type: 'object',
    properties: {
      workspace_id: workspaceId,
      tags: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_WORKSPACE_TAGS,
        items: { type: 'string', minLength: 1, maxLength: MAX_TAG_LENGTH },
      },
    },
    required: ['workspace_id', 'tags'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}))
export const INTERNAL_WORKSPACE_TAG_TOOLS: Tool[] = WORKSPACE_TAG_TOOLS.map((tool) => ({
  ...tool,
  description: `${tool.description} Bound to the calling agent's workspace; omit workspace_id.`,
  inputSchema: { ...tool.inputSchema, required: ['tags'] },
}))
export function isWorkspaceTagTool(name: string): boolean {
  return WORKSPACE_TAG_TOOLS.some((tool) => tool.name === name)
}

export const WORKSPACE_LIFECYCLE_TOOLS: Tool[] = [
  ...WORKSPACE_TAG_TOOLS,
  RUN_SETUP_SCRIPT_TOOL,
  {
    name: 'archive_workspace',
    description:
      'Archive a Kōbō workspace using the same lifecycle as the UI. Stops its agent, development server and terminal, disables auto-loop, and hides the workspace while retaining its checkout and conversation history. May run the configured archive script. A parent requires confirm_parent_only.',
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId, confirm_parent_only: confirmParentOnly },
      required: ['workspace_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'purge_workspace_worktree',
    description:
      'Free disk space by removing a Kōbō-owned workspace checkout, stopping its processes and archiving it, while preserving conversation history and workspace metadata. Uncommitted files in the checkout can be lost. External attached worktrees are protected. Set confirm_purge=true to explicitly request removal. Inspect the returned outcome and warnings; removal-failed and keep-failed are not success. When the "keep the .ai folder" setting is on (default), the checkout\'s .ai folder is moved to a kept folder and comes back at restore; a failure to keep it stops the purge.',
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId, confirm_purge: { type: 'boolean', const: true } },
      required: ['workspace_id', 'confirm_purge'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'delete_workspace',
    description:
      'Permanently delete one Kōbō workspace, its tasks and conversation history and its owned checkout, using the UI lifecycle. Stops processes first; external attached worktrees are preserved. Requires confirm_delete=true and confirmation_branch matching the current working branch. Local and remote branch deletion default to false and require explicit flags; remote deletion also requires delete_local_branch=true. Cleanup warnings are returned and must not be treated as complete cleanup. Never deletes all archived workspaces. A parent requires confirm_parent_only.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: workspaceId,
        confirm_delete: { type: 'boolean', const: true },
        confirmation_branch: branch,
        confirm_parent_only: confirmParentOnly,
        delete_local_branch: { type: 'boolean', default: false },
        delete_remote_branch: { type: 'boolean', default: false },
      },
      required: ['workspace_id', 'confirm_delete', 'confirmation_branch'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'unarchive_workspace',
    description:
      'Unarchive a Kōbō workspace whose checkout is still available, preserving its prior status and conversation history. Does not start agents or setup scripts. A purged checkout is refused: use restore_workspace first.',
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId },
      required: ['workspace_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'restore_workspace',
    description:
      'Restore an archived workspace, recreating its Kōbō-owned checkout when marked purged, then unarchiving it. Uses saved Git recovery metadata, preserves history and never starts agents or setup scripts. An already active unpurged workspace is unchanged. Missing checkout without purge metadata is refused (not-purged); a workspace permanently deleted from the database cannot be restored. External worktrees are only unarchived, never recreated. Return includes workspace and outcome, plus checkout source when restoration was needed.',
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId },
      required: ['workspace_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  SET_WORKSPACE_STATUS_TOOL,
  SET_WORKSPACE_LLM_TOOL,
  {
    name: 'switch_workspace_branch',
    description:
      "Check out another branch in a workspace's worktree and make it the working branch. Omit create for a branch that exists locally or on origin; set create=true to start a new branch from the source branch. source_branch also changes the source branch of the workspace, for example after its work was merged into another workspace's branch; it does not rebase an existing branch (use change_workspace_source_branch for that). Kōbō then looks for the open pull request of the branch and attaches it: pullRequest is null when there is none, and an attached pull request imposes its own base as source branch. The folder does not move. Refused while the agent or development server runs, with uncommitted changes, during a rebase or merge, and when another worktree holds the branch. An agent cannot switch its own running workspace this way: use git switch, then reconcile_workspace_checkout.",
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: workspaceId,
        branch: { ...gitBranch, description: 'Branch to check out, without origin/.' },
        create: { type: 'boolean', default: false },
        source_branch: {
          ...gitBranch,
          description: 'New source branch, without origin/. Omit to keep the current one.',
        },
      },
      required: ['workspace_id', 'branch'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'rename_workspace_branch',
    description:
      'Rename the working branch of a workspace locally, and its folder when the folder follows the branch name. rename_remote=true also renames it on origin: the new name is pushed and the old one deleted in a single all-or-nothing push. Workspaces built on the branch follow its new name. Refused while a pull request is open from the branch, because it is found by branch name and would be closed or detached; a remote rename is also refused while one targets the branch, and when origin has commits missing locally. Refused while the development server runs.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: workspaceId,
        new_name: gitBranch,
        rename_remote: { type: 'boolean', default: false },
      },
      required: ['workspace_id', 'new_name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'move_workspace_worktree',
    description:
      "Move a workspace's worktree folder to another path on the Kōbō server. The branch, uncommitted files and conversations are kept. path is absolute, starts with ~, or is relative to the project, and must not exist yet. Closes the workspace terminal. Refused while the agent or development server runs. Tools that recorded absolute paths (virtual environments, containers) may need the setup script again.",
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId, path: { type: 'string', minLength: 1, maxLength: 4096 } },
      required: ['workspace_id', 'path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'reconcile_workspace_checkout',
    description:
      'Fix a workspace whose worktree is not on the branch Kōbō has recorded. Never rename a branch that has an open pull request. mode=adopt makes Kōbō follow the branch checked out in the worktree, and finds a folder moved with git worktree move; it is allowed while the agent runs, so call it after your own git switch or git branch -m; stop the development server first. mode=restore checks the recorded branch out again, under the same refusals as switch_workspace_branch.',
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId, mode: { type: 'string', enum: ['adopt', 'restore'] } },
      required: ['workspace_id', 'mode'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'change_workspace_source_branch',
    description:
      "Move a workspace's own commits onto another source branch, exactly like the UI action: runs the configured script or the built-in cherry-pick, then updates the base of the open pull request. Rewrites the working branch; a backup branch is kept by the built-in strategy. Inspect status: done, aligned (no own commits) or conflict (a cherry-pick is left in progress to resolve). forcePushNeeded=true means origin still has the previous history. Refused while the agent runs and with uncommitted changes.",
    inputSchema: {
      type: 'object',
      properties: { workspace_id: workspaceId, source_branch: gitBranch },
      required: ['workspace_id', 'source_branch'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
]

export function isWorkspaceLifecycleTool(name: string): boolean {
  return WORKSPACE_LIFECYCLE_TOOLS.some((tool) => tool.name === name)
}

/** Reject ambiguous or bulk targets before any dispatch, including a read. */
export function validateWorkspaceLifecycleArguments(name: string, raw: unknown): Record<string, unknown> {
  const tool = WORKSPACE_LIFECYCLE_TOOLS.find((definition) => definition.name === name)
  if (!tool) throw new Error(`Unknown workspace lifecycle tool: ${name}`)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Tool arguments must be an object')
  const input = raw as Record<string, unknown>
  const properties = tool.inputSchema.properties as Record<
    string,
    { type: string; const?: boolean; maxLength?: number; enum?: string[] }
  >
  for (const required of tool.inputSchema.required ?? [])
    if (!Object.hasOwn(input, required)) throw new Error(`${required} is required`)
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(properties, key)) throw new Error(`Unknown field: ${key}`)
    const definition = properties[key]!
    if (definition.type === 'array') {
      validateWorkspaceTagList(value)
    } else if (definition.type === 'boolean') {
      if (typeof value !== 'boolean' || (definition.const !== undefined && value !== definition.const))
        throw new Error(`${key} must be ${definition.const === true ? 'true' : 'a boolean'}`)
    } else if (
      typeof value !== 'string' ||
      !value.trim() ||
      (definition.maxLength !== undefined && value.length > definition.maxLength) ||
      (definition.enum !== undefined && !definition.enum.includes(value)) ||
      /[\0\r\n]/.test(value)
    )
      throw new Error(`Invalid ${key}`)
  }
  if (name === 'set_workspace_llm' && input.model === undefined && input.reasoning_effort === undefined)
    throw new Error('Provide model or reasoning_effort')
  const id = input.workspace_id as string
  if (!/^[A-Za-z0-9_-]+$/.test(id) || id === 'archived')
    throw new Error('Invalid workspace_id: use a single workspace ID, never a path or bulk endpoint')
  if (input.delete_remote_branch === true && input.delete_local_branch !== true)
    throw new Error('delete_remote_branch requires delete_local_branch=true')
  return input
}
