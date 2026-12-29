import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type Database from 'better-sqlite3'
import { executeSprintTool, filterSprintTools } from '../server/services/sprint-mcp-service.js'
import { assertSprintsEnabled } from '../server/services/sprint-service.js'
import { assertWakeupPrompt, MAX_AUTO_LOOP_MESSAGE_LENGTH } from '../shared/auto-loop-types.js'
import { INTERNAL_START_CODE_REVIEW_TOOL, START_CODE_REVIEW_TOOL } from '../shared/code-review-tools.js'
import { EXTERNAL_MEMORY_TOOL_DEFINITIONS, isMemoryToolName, MEMORY_TOOL_DEFINITIONS } from '../shared/memory-tools.js'
import { INTERNAL_PROGRESS_BAR_TOOLS, isProgressBarTool, PROGRESS_BAR_TOOLS } from '../shared/progress-bar-tools.js'
import { isSlackTool, SLACK_TOOLS } from '../shared/slack-tools.js'
import { isSprintTool, MANAGED_SPRINT_TOOLS, SPRINT_TOOLS } from '../shared/sprint-tools.js'
import { isUserContentTool, USER_CONTENT_TOOLS } from '../shared/user-content-tools.js'
import { isWorkspaceCreationTool, WORKSPACE_CREATION_TOOLS } from '../shared/workspace-creation-tools.js'
import { PARENT_WORKSPACE_FILTER, WORKSPACE_DIALOGUE_TOOLS } from '../shared/workspace-dialogue-tools.js'
import { isWorkspaceGroupMessageTool, WORKSPACE_GROUP_MESSAGE_TOOLS } from '../shared/workspace-group-message-tools.js'
import {
  INTERNAL_RUN_SETUP_SCRIPT_TOOL,
  INTERNAL_WORKSPACE_TAG_TOOLS,
  isWorkspaceLifecycleTool,
  isWorkspaceTagTool,
  SET_WORKSPACE_LLM_TOOL,
  SET_WORKSPACE_STATUS_TOOL,
  validateWorkspaceLifecycleArguments,
  WORKSPACE_LIFECYCLE_TOOLS,
} from '../shared/workspace-lifecycle-tools.js'
import {
  INTERNAL_WORKSPACE_OBSERVATION_TOOLS,
  isWorkspaceObservationTool,
  WORKSPACE_OBSERVATION_TOOLS,
} from '../shared/workspace-observation-tools.js'
import {
  createTaskHandler,
  cronListHandler,
  deleteTaskHandler,
  getSessionUsageHandler,
  getSettingsHandler,
  getTicketSourcesHandler,
  getWorkspaceInfoHandler,
  listDocumentsHandler,
  listTasksHandler,
  listWorkspaceImagesHandler,
  listWorkspacesHandler,
  logThoughtHandler,
  markAutoLoopReadyHandler,
  markTaskDoneHandler,
  readDocumentHandler,
  readWorkspaceEventsCsvHandler,
  setWorkspaceAgentDescriptionHandler,
  updateTaskHandler,
} from './kobo-tasks-handlers.js'
import { callMemoryTool, isMemoryOutputSuppressed } from './memory-client.js'
import { callProgressBarTool } from './progress-bar-client.js'
import { callWorkspaceDialogueTool } from './workspace-dialogue-client.js'

export interface ManagedMcpContext {
  workspaceId?: string
  db: Database.Database
  settingsPath?: string
  backendUrl: string
  env: Record<string, string | undefined>
  backendRequest: (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', pathname: string, body?: unknown) => Promise<unknown>
  fetcher?: typeof fetch
  dialogueTool?: (...args: Parameters<typeof callWorkspaceDialogueTool>) => Promise<unknown>
  askUserQuestion?: (input: Record<string, unknown>) => Promise<unknown>
  /** Backend-owned Slack dispatch bound to the launch capability's workspace. */
  slackTool?: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>
  /** Notes for the user, agent pins and scratchpad, bound to the launch capability. */
  userContentTool?: (name: string, args: Record<string, unknown>) => Promise<CallToolResult>
}

/** Runs only in the owning backend for workspace launches. */
export function createManagedMcpDispatcher(context: ManagedMcpContext) {
  const { workspaceId, db, settingsPath, backendUrl, env, backendRequest } = context
  const finalReviewToken = env.KOBO_FINAL_REVIEW_TOKEN
  const finalReviewSessionId = env.KOBO_FINAL_REVIEW_SESSION_ID
  const handoffId = env.KOBO_HANDOFF_ID
  const handoffToken = env.KOBO_HANDOFF_TOKEN
  const dialogueTool = context.dialogueTool ?? callWorkspaceDialogueTool
  /** Fire-and-forget POST to the backend so the UI reflects a task marked as done. */
  async function notifyBackend(taskId: string): Promise<void> {
    try {
      const url = `${backendUrl}/api/workspaces/${workspaceId}/tasks/${taskId}/notify-done`
      await backendRequest('POST', new URL(url).pathname)
    } catch (err) {
      console.error('[kobo-tasks-server] notify-done failed:', err)
    }
  }

  /** Fire-and-forget POST to the backend so the UI refreshes the task list after a mutation. */
  async function notifyTasksUpdated(): Promise<void> {
    try {
      const url = `${backendUrl}/api/workspaces/${workspaceId}/tasks/notify-updated`
      await backendRequest('POST', new URL(url).pathname)
    } catch (err) {
      console.error('[kobo-tasks-server] notify-updated failed:', err)
    }
  }

  /**
   * Fire-and-forget POST that lands on `/auto-loop-ready`, which itself emits
   * the `autoloop:ready-flipped` WS event so the frontend's toggle unlocks
   * immediately after the grooming session completes. The handler already
   * flipped the DB flag; this call is ONLY for the event emission + the
   * (harmless) idempotent second write.
   */
  async function notifyAutoLoopReady(): Promise<void> {
    try {
      const url = `${backendUrl}/api/workspaces/${workspaceId}/auto-loop-ready`
      await backendRequest('POST', new URL(url).pathname)
    } catch (err) {
      console.error('[kobo-tasks-server] notify-autoloop-ready failed:', err)
    }
  }

  /**
   * Fire-and-forget POST that lands on `/agent-description/notify-updated`,
   * which emits the `workspace:agent-description-updated` WS event so the
   * sidebar fallback display + the workspace header italic line refresh live
   * across every connected client. The handler already wrote the column to DB;
   * this call is ONLY for the event emission.
   */
  async function notifyAgentDescriptionUpdated(): Promise<void> {
    try {
      const url = `${backendUrl}/api/workspaces/${workspaceId}/agent-description/notify-updated`
      await backendRequest('POST', new URL(url).pathname)
    } catch (err) {
      console.error('[kobo-tasks-server] notify-agent-description-updated failed:', err)
    }
  }

  const TASK_VERIFICATION_SCHEMA = {
    type: 'object',
    description:
      'Required to complete an auto-loop task. Describe checks actually performed; every check must be passed for done. Record failed/not_run checks only on an unfinished task.',
    properties: {
      method: { type: 'string', minLength: 1 },
      summary: { type: 'string', minLength: 1 },
      checks: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1 },
            status: { type: 'string', enum: ['passed', 'failed', 'not_run'] },
          },
          required: ['name', 'status'],
        },
      },
    },
    required: ['method', 'summary', 'checks'],
  }

  const TASK_ORDER_PROPERTIES = {
    sort_order: {
      type: 'integer',
      minimum: 0,
      description:
        'Insert/move at this order, shifting siblings. Omit to append on creation. Mutually exclusive with after_task_id.',
    },
    after_task_id: {
      type: 'string',
      description: 'Insert/move immediately after this task in the same workspace, preserving the remaining order.',
    },
  }

  const WORKSPACE_SCOPED_TOOLS: Tool[] = [
    {
      name: 'ask_user_question',
      description:
        'Ask the operator a question in this workspace and wait for their answer. Omit options for a text response. Do not request passwords or secrets.',
      inputSchema: {
        type: 'object',
        required: ['question'],
        additionalProperties: false,
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 2000 },
          options: {
            type: 'array',
            maxItems: 10,
            uniqueItems: true,
            items: { type: 'string', minLength: 1, maxLength: 120 },
          },
          multi_select: { type: 'boolean', description: 'Allow several options to be selected.' },
        },
      },
    },
    ...MANAGED_SPRINT_TOOLS,
    {
      name: 'submit_final_review',
      description:
        'Submit the final structured verdict for this backend-owned auto-loop review, then end your turn. Include all actionable findings; use an empty findings array only when the entire mission is clear.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', minLength: 1, maxLength: 12000 },
          findings: {
            type: 'array',
            maxItems: 100,
            items: {
              type: 'object',
              properties: {
                severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
                file: { type: 'string', minLength: 1, maxLength: 1000 },
                line: { type: 'integer', minimum: 1 },
                description: { type: 'string', minLength: 1, maxLength: 4000 },
                recommendation: { type: 'string', minLength: 1, maxLength: 4000 },
              },
              required: ['severity', 'file', 'description', 'recommendation'],
            },
          },
        },
        required: ['summary', 'findings'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'submit_session_handoff',
      description:
        'Submit the final Markdown handoff requested by Kōbō for this generation turn, then end your turn. Only available during a backend-owned session transfer; does not launch or stop sessions.',
      inputSchema: {
        type: 'object',
        properties: { report: { type: 'string', minLength: 1, maxLength: 24000 } },
        required: ['report'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'list_tasks',
      description:
        'CALL FIRST on any non-trivial turn to know what the user wants done and what is already completed. Returns every task and acceptance criterion for the current workspace with its id, status, sort_order, role, and verification evidence. Re-call periodically (before marking something done, or after the user asks for a status) to stay in sync with user-added or external updates.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'mark_task_done',
      description:
        'CALL AS SOON AS a task or acceptance criterion is finished AND verified by checks actually performed. Auto-loop requires structured verification evidence with all checks passed. Never mark done if required checks failed or were not run. Finalization also requires all work tasks and criteria done. Do not wait for the end of the turn — the user watches progress live and marking each item as it completes is the primary signal Kōbō uses to track you.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task id from list_tasks.' },
          verification: TASK_VERIFICATION_SCHEMA,
        },
        required: ['task_id'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'mark_auto_loop_ready',
      description:
        'CALL at the end of authorized auto-loop preparation, either during initial workspace creation with auto-loop or a later `/kobo-prep-autoloop` grooming session. First ensure tasks are atomic, implementable, and include the required verification/finalization work. Marks preparation ready; this is a mutation and cannot be called from a read-only launch. Do NOT call during unrelated normal sessions.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'create_task',
      description:
        'CALL WHEN you discover follow-up work that was not in the original list and needs to stick around (e.g. "refactor this helper later", "add a test for edge case"). Appends by default; use after_task_id for a dependent check immediately after its parent. Use role finalization for the final verification gate. Do not use it for ephemeral internal notes — prefer log_thought for those.',
      inputSchema: {
        type: 'object',
        properties: {
          ...TASK_ORDER_PROPERTIES,
          role: {
            type: 'string',
            enum: ['work', 'finalization'],
            description:
              'Default work. Finalization is the final verification gate and cannot finish while work/criteria remain open.',
          },
          title: { type: 'string', description: 'Short, imperative title (e.g. "Add retry to fetchUser").' },
          is_acceptance_criterion: {
            type: 'boolean',
            description: 'Mark as acceptance criterion rather than a task (default: false).',
          },
        },
        required: ['title'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'update_task',
      description:
        'CALL WHEN you need to refine a task — rewording for clarity, flipping status to `in_progress` as you start it, or promoting a task to acceptance criterion. At least one mutable field is required.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task id from list_tasks.' },
          ...TASK_ORDER_PROPERTIES,
          verification: TASK_VERIFICATION_SCHEMA,
          title: { type: 'string', description: 'New title (optional).' },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done'],
            description: 'New status (optional).',
          },
          is_acceptance_criterion: {
            type: 'boolean',
            description: 'Toggle acceptance criterion flag (optional).',
          },
        },
        required: ['task_id'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'delete_task',
      description:
        'CALL ONLY when a task was created in error or became truly irrelevant (scope change validated by user). Prefer marking done or in_progress over deleting.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task id from list_tasks.' },
        },
        required: ['task_id'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'get_workspace_info',
      description:
        'CALL EARLY in a session to confirm parentWorkspaceId, project path, working/source branch, worktree path, configured engine/model/reasoningEffort, runningLlms for live sessions, and notion link. Cheap read — useful when the user refers to "this workspace" or when you need the worktree path to locate files.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'set_auto_loop',
      description:
        'Enable or disable auto-loop for THIS workspace. Read get_workspace_info first. Enable it only when the user explicitly asks for autonomous continuation and pending tasks remain; disable it only when the user explicitly asks. Kōbō resumes the next iteration automatically after a session ends while it is enabled.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: {
            type: 'boolean',
            description: 'True to enable auto-loop; false to disable it.',
          },
        },
        required: ['enabled'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'set_workspace_agent_description',
      description:
        "Set or clear the workspace's agent-side description (≤ 200 chars). Pass an empty string to clear. The user sees this string under the workspace title in the sidebar (it takes precedence over the user-controlled `description` field). Plain text only. The current value is available via get_workspace_info as agentDescription. NOTE: there is a separate user-controlled `description` field — do NOT try to write it; it has no MCP tool.",
      inputSchema: {
        type: 'object',
        properties: {
          description: {
            type: 'string',
            description: 'Plain text, max 200 characters. Empty string clears the description.',
          },
        },
        required: ['description'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'set_workspace_name',
      description:
        'Rename THIS workspace — sets the `name` shown in the sidebar and window title. Call this ONLY when the user explicitly asks you to rename the workspace — never rename it on your own initiative. Whitespace is collapsed and trimmed; the name cannot be empty and is capped at the configured max length. Distinct from `agent_description` (the one-line status summary) and from the user-controlled `description`. The current value is in get_workspace_info as `name`.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'New workspace name. Non-empty after trimming; control characters are stripped.',
          },
        },
        required: ['name'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'cron_create',
      description:
        'Schedule a recurring trigger on THIS workspace. At each fire, Kōbō checks that the workspace is idle (no active session), then injects `prompt` into the conversation pinned when scheduled (`mode=resume`) or starts a new session (`mode=fresh`). Skip-if-active: if a session is already running when the timer fires, that occurrence is skipped, the next occurrence is computed, and the cron continues. The cron persists across server restarts (skip-missed semantics on boot — no catchup spam). Delete with `cron_delete(id)`. Multiple crons per workspace are allowed.',
      inputSchema: {
        type: 'object',
        properties: {
          expression: {
            type: 'string',
            description:
              'Standard 5-field cron expression (`min hour dom month dow`) or one of the helpers `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`. Example: `*/30 * * * *` = every 30 minutes; `0 9 * * 1` = every Monday at 9am. Validated at create time.',
          },
          prompt: {
            type: 'string',
            description: 'The prompt to inject as the next user message at each fire.',
          },
          label: {
            type: 'string',
            description: 'Optional human-readable label for the cron (shown in the UI).',
          },
          mode: {
            type: 'string',
            enum: ['resume', 'fresh'],
            description:
              "How each fire is handled. 'resume' (default) pins the cron to the session you're calling from, so every fire continues THAT conversation by injecting `prompt` as the next user message — use this when the cron should follow up on ongoing work. 'fresh' starts a brand-new session at every fire with a clean context — use this for periodic checks (e.g. CI watch, daily standup) that don't need conversation continuity.",
          },
          oneShot: {
            type: 'boolean',
            description:
              "When true, the cron cancels itself after the first real fire (default false = recurring). Use this to schedule a single trigger at a specific cron-expressible time (e.g. `0 14 7 6 *` = next 7 June at 14:00) without it repeating yearly. Skip-active fires don't consume the one-shot — the cron retries at the next occurrence until it actually runs once.",
          },
        },
        required: ['expression', 'prompt'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'cron_delete',
      description:
        "Cancel a previously-armed cron by id. Idempotent — returns ok=true even if the id is unknown. Only the workspace's own crons can be cancelled (cron_list to see them).",
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The cron id returned by cron_create.' },
        },
        required: ['id'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'cron_list',
      description: 'List all crons currently armed on THIS workspace, including their next and last fire times.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'get_git_info',
      description:
        'CALL BEFORE creating a PR, committing in batches, or reporting progress to the user. Returns commit count ahead of source, files changed, insertions/deletions, and existing PR URL if any.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      ...SET_WORKSPACE_STATUS_TOOL,
      inputSchema: { ...SET_WORKSPACE_STATUS_TOOL.inputSchema, required: ['status'] },
    },
    {
      name: 'get_ticket',
      description:
        'CALL when the user references "the ticket", "the issue", "the Notion page", or when you need the source-of-truth text for the mission. Works for any source — a Notion ticket or a Sentry issue. Returns `{ sources: [{ type, url, content }] }`, one entry per imported ticket (type is "notion" or "sentry"). Usually one source; empty when none was imported.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'get_dev_server_status',
      description:
        'CALL BEFORE backend, frontend, integration or E2E tests that need workspace services, or before asking the user whether the app is running. Reuse the existing instance and returned container names. For native processes and Docker services, a running status includes agentUrl for requests from the Kōbō agent environment; url is the browser/SSH-tunnel address. Inside a project container use its documented service-local address instead. Returns `not_configured` when this project has no dev server: report the blocker, do not launch one manually. Otherwise returns running/stopped/starting/error + URLs, port, container names. Running is lifecycle status, not application readiness: use the documented health check with bounded retries before dependent tests.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'start_dev_server',
      description:
        'CALL WHEN an authorized task needs workspace services for app checks or backend/frontend/integration/E2E tests and get_dev_server_status reports stopped. Kōbō runs the configured startup command and tracks the instance. Use this tool instead of shell lifecycle commands such as make dev-docker, sh/dev-docker.sh, docker compose up or npm run dev. Respect launch permissions; read-only sessions cannot start services. On failure, inspect get_dev_server_logs and report the blocker, without a manual shell fallback.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'stop_dev_server',
      description:
        'CALL WHEN the user explicitly asks to stop the dev server, or when an authorized operation requires a restart. Use this tool instead of shell shutdown commands such as docker compose down or killing the server process directly. Respect launch permissions; read-only sessions cannot stop services. Do not stop a shared workspace instance merely because your tests finished.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'get_dev_server_logs',
      description:
        'CALL WHEN diagnosing a dev-server startup failure or a runtime issue during app checks or tests. Returns the last N lines of logs (default 200). Use these logs with get_dev_server_status before reporting a blocker; do not bypass a failed managed startup with a shell launch.',
      inputSchema: {
        type: 'object',
        properties: {
          tail: { type: 'number', description: 'Number of lines from the end (default: 200).' },
        },
        required: [],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'list_workspace_images',
      description:
        'CALL WHEN the user mentions "the screenshot", "the attached image", or when you need to reference a previously-uploaded image. Returns uid, originalName, relativePath, createdAt for every image in .ai/images/.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'get_settings',
      description:
        'CALL WHEN you need to confirm configured models, PR prompt templates, git conventions, or dev-server commands before acting on them. Pass project_path to merge global + project-specific entries.',
      inputSchema: {
        type: 'object',
        properties: {
          project_path: {
            type: 'string',
            description: 'Project path to resolve a specific project entry (optional).',
          },
        },
        required: [],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // ── Knowledge / context tools ─────────────────────────────────────────────
    {
      name: 'list_documents',
      description:
        'CALL EARLY on a new session to discover plans, specs, and thoughts previously written for this workspace. Recursively lists every .md under docs/plans/, docs/superpowers/, .ai/thoughts/, and .ai/handoffs/. Before writing a new plan, check if one already exists.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'read_document',
      description:
        'CALL AFTER list_documents when a file title looks relevant to the current task. Returns the full markdown content. Scoped to docs/plans/, docs/superpowers/, .ai/thoughts/, .ai/handoffs/ — reject anything else.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'Worktree-relative path from list_documents (e.g. "docs/superpowers/plans/2026-04-17-foo.md").',
          },
        },
        required: ['path'],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'log_thought',
      description:
        'CALL WHEN you make a decision worth remembering — architecture choice, trade-off taken, dead-end avoided, pattern discovered. Appends a dated markdown file to .ai/thoughts/logs/. Keep entries short and focused; one decision per call. Use create_task for actionable follow-ups instead.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short, descriptive title (becomes the filename slug and the # H1).' },
          content: { type: 'string', description: 'Markdown body explaining the decision and its reasoning.' },
          tag: {
            type: 'string',
            description: 'Optional short tag appended to filename (e.g. "arch", "bug", "perf").',
          },
        },
        required: ['title', 'content'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'search_codebase',
      description:
        'CALL WHEN you need to recall prior chat history across workspaces — past decisions, prior user requests, an agent message you remember but can’t locate. Full-text search over user messages + agent outputs persisted in Kōbō. Use the local Grep tool for searching source code; this tool searches CONVERSATIONS.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search phrase. Plain text; no regex.' },
          include_archived: {
            type: 'boolean',
            description: 'Include archived workspaces in the search (default: false).',
          },
          scope: {
            type: 'string',
            enum: ['workspace', 'all'],
            description: 'Restrict to this workspace only (default) or search across every workspace.',
          },
          limit: { type: 'number', description: 'Max results to return (default 30, max 100).' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'get_session_usage',
      description:
        'CALL when you need to self-regulate on long missions — returns token/cost totals for the workspace lifetime and for the currently running agent_session. Useful before spawning heavy subagents or deep reasoning on already-expensive sessions.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'read_workspace_events_csv',
      description:
        'Read the user/agent conversation history for THIS workspace as paginated CSV. Use it to recover context from prior sessions without loading the whole history at once. Optionally filter to one session_id. Read-only; cannot access another workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Optional Kōbō session id to restrict the history.' },
          offset: { type: 'number', description: 'Zero-based offset for pagination, default 0.' },
          limit: { type: 'number', description: 'Messages to return, default 100, max 500.' },
        },
        required: [],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'schedule_wakeup',
      description:
        'WHEN: the parent agent needs a durable later check for detached work or external state without a tracked completion notification. Do not duplicate SDK tracked-job continuation or schedule merely to advance auto-loop; subagents must leave the one workspace wakeup to their parent. Delay is measured from this call and clamped to [60, 21600] seconds. The wakeup targets this workspace and the session selected at scheduling time, not whichever session is newest later. It is deferred while busy when it cannot be delivered to the waiting controller; active auto-loop receives it as a queued instruction. Replaces the existing pending wakeup on this workspace, so preserve unrelated scheduled intent. Supply a concrete follow-up prompt and optional reason. End the current turn normally; delivery timing also depends on workspace availability. Prefer this durable Kōbō tool over native ScheduleWakeup',
      inputSchema: {
        type: 'object',
        properties: {
          delaySeconds: {
            type: 'number',
            description: 'Seconds from now until the wakeup fires. Clamped to [60, 21600] (1min to 6h).',
          },
          prompt: {
            type: 'string',
            maxLength: MAX_AUTO_LOOP_MESSAGE_LENGTH,
            description: 'Prompt sent to the agent when the wakeup fires.',
          },
          reason: {
            type: 'string',
            description: 'Short label shown to the user explaining the wakeup (optional).',
          },
        },
        required: ['delaySeconds', 'prompt'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'cancel_wakeup',
      description:
        'CALL to cancel any pending wakeup on this workspace (e.g. the condition you were waiting on resolved early, or you decided not to continue). Idempotent — safe to call when nothing is pending.',
      inputSchema: { type: 'object', properties: {}, required: [] },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ...MEMORY_TOOL_DEFINITIONS,
    ...INTERNAL_PROGRESS_BAR_TOOLS,
    INTERNAL_START_CODE_REVIEW_TOOL,
    ...INTERNAL_WORKSPACE_OBSERVATION_TOOLS,
    INTERNAL_RUN_SETUP_SCRIPT_TOOL,
    {
      ...SET_WORKSPACE_LLM_TOOL,
      description: `${SET_WORKSPACE_LLM_TOOL.description} Bound to this workspace; omit workspace_id.`,
      inputSchema: { ...SET_WORKSPACE_LLM_TOOL.inputSchema, required: [] },
    },
    ...INTERNAL_WORKSPACE_TAG_TOOLS,
    ...SLACK_TOOLS,
    ...USER_CONTENT_TOOLS,
  ]

  const GLOBAL_TOOLS: typeof WORKSPACE_SCOPED_TOOLS = [
    ...SPRINT_TOOLS,
    START_CODE_REVIEW_TOOL,
    ...WORKSPACE_OBSERVATION_TOOLS,
    ...WORKSPACE_DIALOGUE_TOOLS,
    ...WORKSPACE_CREATION_TOOLS,
    ...WORKSPACE_LIFECYCLE_TOOLS,
    ...WORKSPACE_GROUP_MESSAGE_TOOLS,
    ...EXTERNAL_MEMORY_TOOL_DEFINITIONS,
    ...PROGRESS_BAR_TOOLS,
    {
      name: 'list_workspaces',
      description:
        'List Kōbō workspaces with their id, title, parentWorkspaceId, status, tags, and creation date. Filter by parent_workspace_id to find direct children. Pass your own parentWorkspaceId from get_workspace_info to find siblings, excluding your own ID when selecting a recipient. Set tag to return only workspaces carrying that exact tag. Use this to discover existing workspaces before targeting one with stop_workspace or send_workspace_message.',
      inputSchema: {
        type: 'object',
        properties: {
          parent_workspace_id: PARENT_WORKSPACE_FILTER,
          include_archived: {
            type: 'boolean',
            description: 'Include archived workspaces (default false).',
          },
          sprint_id: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            description: 'Return workspaces assigned to this sprint.',
          },
          tag: {
            type: 'string',
            minLength: 1,
            description: 'Return only workspaces with this exact tag, for example "API".',
          },
        },
        required: [],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'stop_workspace',
      description:
        'Force-stop the currently running agent session on a workspace, like the red "Arrêter" button in the chat header. Requires the Kōbō backend server to be running. Safe to call when nothing is running.',
      inputSchema: {
        type: 'object',
        properties: {
          workspace_id: { type: 'string', description: 'Workspace id, from list_workspaces.' },
        },
        required: ['workspace_id'],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
  ]

  /**
   * Tool names callable without KOBO_WORKSPACE_ID set. Everything else requires
   * a workspace-bound session — enforced once, up front, in the
   * CallToolRequestSchema handler below rather than repeating a guard in every
   * one of the ~35 workspace-scoped branches.
   */
  const GLOBAL_TOOL_NAMES = new Set(GLOBAL_TOOLS.map((t) => t.name))

  function availableTools(): Tool[] {
    // A workspace process exposes the capability-bound memory tools exactly once.
    // Unbound/global stdio exposes the external bridge variant instead.
    const tools = workspaceId
      ? [
          ...WORKSPACE_SCOPED_TOOLS,
          ...GLOBAL_TOOLS.filter(
            (tool) =>
              !isSprintTool(tool.name) &&
              !isMemoryToolName(tool.name) &&
              !isProgressBarTool(tool.name) &&
              tool.name !== 'set_workspace_status' &&
              tool.name !== 'start_code_review' &&
              !isWorkspaceObservationTool(tool.name) &&
              tool.name !== 'set_workspace_llm' &&
              tool.name !== 'run_setup_script' &&
              !isWorkspaceTagTool(tool.name),
          ),
        ]
      : GLOBAL_TOOLS
    return filterSprintTools(tools).filter((tool) =>
      handoffId && handoffToken
        ? tool.name === 'submit_session_handoff' ||
          tool.annotations?.readOnlyHint === true ||
          (isProgressBarTool(tool.name) && !!env.KOBO_PROGRESS_SESSION_TOKEN)
        : finalReviewToken && finalReviewSessionId
          ? tool.name === 'submit_final_review' ||
            tool.annotations?.readOnlyHint === true ||
            (isProgressBarTool(tool.name) && !!env.KOBO_PROGRESS_SESSION_TOKEN)
          : tool.name !== 'submit_session_handoff' && tool.name !== 'submit_final_review',
    )
  }

  /** Wrap a successful result as an MCP tool response with JSON text content. */
  function ok(data: unknown) {
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
  }

  /** Wrap an error message as an MCP tool error response. */
  function fail(message: string) {
    return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
  }

  /**
   * Turn a backendRequest() rejection into a user-facing message. backendRequest
   * always throws `Backend ${method} ${pathname} returned ${status}: ...` for a
   * non-2xx HTTP response (already a clear message — pass it through). Any
   * other error (fetch itself throwing, e.g. ECONNREFUSED) means the backend
   * process isn't reachable at all, which gets a friendlier, actionable message.
   */
  function backendErrorMessage(err: unknown): string {
    if (err instanceof Error && err.message.startsWith('Backend ')) {
      return err.message
    }
    const detail = err instanceof Error ? err.message : String(err)
    return `Kōbō backend unreachable at ${backendUrl} — is the app running? (${detail})`
  }

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const a = (args ?? {}) as Record<string, unknown>

    if (!workspaceId && !GLOBAL_TOOL_NAMES.has(name)) {
      return fail(`Tool '${name}' requires a workspace-bound MCP session (KOBO_WORKSPACE_ID not set).`)
    }

    try {
      if (finalReviewToken && finalReviewSessionId && !availableTools().some((tool) => tool.name === name))
        return fail('This is a read-only final review. Only read tools and submit_final_review are available.')
      if (name === 'submit_final_review') {
        if (!workspaceId || !finalReviewToken || !finalReviewSessionId)
          return fail('No final review is active for this MCP invocation.')
        return ok(
          await backendRequest('POST', `/api/workspaces/${workspaceId}/auto-loop/final-review/report`, {
            token: finalReviewToken,
            sessionId: finalReviewSessionId,
            report: a,
          }),
        )
      }
      if (handoffId && handoffToken && !availableTools().some((tool) => tool.name === name))
        return fail(
          'This turn is reserved for a handoff report. Only read tools and submit_session_handoff are available.',
        )
      if (name === 'submit_session_handoff') {
        if (!workspaceId || !handoffId || !handoffToken)
          return fail('No handoff generation is active for this MCP invocation.')
        return ok(
          await backendRequest('POST', `/api/workspaces/${workspaceId}/session-handoffs/${handoffId}/report`, {
            token: handoffToken,
            report: a.report,
          }),
        )
      }
      if (isSprintTool(name)) {
        if (!workspaceId)
          return await dialogueTool(backendUrl, name, a, undefined, env.KOBO_MCP_CLIENT_NAME ?? undefined)
        if (!MANAGED_SPRINT_TOOLS.some((tool) => tool.name === name))
          return fail('Sprint catalogue mutation is unavailable')
        if (a.workspace_id !== undefined && a.workspace_id !== workspaceId)
          return fail('Tool is bound to its launch workspace')
        return ok(
          await executeSprintTool(name, {
            ...a,
            ...(['get_workspace_sprint', 'assign_workspace_sprint'].includes(name)
              ? { workspace_id: workspaceId }
              : {}),
          }),
        )
      }
      if (name === 'ask_user_question') {
        if (!context.askUserQuestion) return fail('A managed workspace session is required')
        return ok(await context.askUserQuestion(a))
      }
      if (isUserContentTool(name)) {
        if (!context.userContentTool) return fail('This tool requires the current workspace launch capability.')
        return await context.userContentTool(name, a)
      }
      if (isSlackTool(name)) {
        if (!context.slackTool) return fail('Slack tools require the current workspace launch capability.')
        return await context.slackTool(name, a)
      }
      if (isProgressBarTool(name)) {
        if (!workspaceId)
          return await dialogueTool(backendUrl, name, a, undefined, env.KOBO_MCP_CLIENT_NAME ?? undefined)
        return await callProgressBarTool({
          backendUrl,
          name,
          args: a,
          capability: env.KOBO_PROGRESS_SESSION_TOKEN,
          fetcher: context.fetcher,
        })
      }
      if (isMemoryToolName(name)) {
        if (!workspaceId) {
          return await dialogueTool(backendUrl, name, a, undefined, env.KOBO_MCP_CLIENT_NAME ?? undefined)
        }
        // Workspace-bound memory is always dispatched to its launch-scoped capability.
        // It must never fall through to the unrestricted external/global bridge.
        if (!env.KOBO_MEMORY_SESSION_TOKEN) return fail('Memory tools require the current workspace launch capability.')
        const memoryResult = await callMemoryTool({
          backendUrl,
          name,
          args: a,
          capability: env.KOBO_MEMORY_SESSION_TOKEN,
          fetcher: context.fetcher,
        })
        if (isMemoryOutputSuppressed(memoryResult)) return { content: [], isError: true }
        return {
          ...ok(memoryResult),
          ...(memoryResult && typeof memoryResult === 'object' && 'budgetExhausted' in memoryResult
            ? { isError: true }
            : {}),
        }
      }
      if (
        isWorkspaceObservationTool(name) ||
        name === 'start_code_review' ||
        name === 'set_workspace_llm' ||
        name === 'run_setup_script' ||
        isWorkspaceTagTool(name)
      ) {
        if (workspaceId && a.workspace_id !== undefined && a.workspace_id !== workspaceId)
          return fail('Tool is bound to its launch workspace')
        return await dialogueTool(
          backendUrl,
          name,
          { ...a, ...(workspaceId ? { workspace_id: workspaceId } : {}) },
          undefined,
          env.KOBO_MCP_CLIENT_NAME ?? undefined,
        )
      }
      if (
        isWorkspaceCreationTool(name) ||
        (isWorkspaceLifecycleTool(name) && !(workspaceId && name === 'set_workspace_status')) ||
        isWorkspaceGroupMessageTool(name) ||
        WORKSPACE_DIALOGUE_TOOLS.some((tool) => tool.name === name)
      ) {
        if (
          workspaceId &&
          ((a.workspace_id === workspaceId && name === 'send_workspace_message') ||
            (name === 'send_workspace_group_message' &&
              Array.isArray(a.workspace_ids) &&
              a.workspace_ids.includes(workspaceId)))
        )
          return fail('Use the normal conversation to communicate in your own workspace.')
        return await dialogueTool(backendUrl, name, a, undefined, env.KOBO_MCP_CLIENT_NAME ?? undefined)
      }
      if (name === 'list_tasks') {
        return ok(listTasksHandler(db, workspaceId!))
      }

      if (name === 'mark_task_done') {
        const taskId = a.task_id as string | undefined
        if (!taskId) return fail('task_id parameter is required')
        const result = markTaskDoneHandler(db, workspaceId!, taskId, a.verification)
        void notifyBackend(taskId)
        return ok(result)
      }

      if (name === 'mark_auto_loop_ready') {
        const result = markAutoLoopReadyHandler(db, workspaceId!)
        void notifyAutoLoopReady()
        return ok(result)
      }

      if (name === 'create_task') {
        const title = a.title as string | undefined
        if (!title) return fail('title parameter is required')
        const task = createTaskHandler(db, workspaceId!, {
          title,
          role: a.role as 'work' | 'finalization' | undefined,
          is_acceptance_criterion: a.is_acceptance_criterion as boolean | undefined,
          sort_order: a.sort_order as number | undefined,
          after_task_id: a.after_task_id as string | undefined,
        })
        void notifyTasksUpdated()
        return ok(task)
      }

      if (name === 'update_task') {
        const taskId = a.task_id as string | undefined
        if (!taskId) return fail('task_id parameter is required')
        const task = updateTaskHandler(db, workspaceId!, taskId, {
          title: a.title as string | undefined,
          status: a.status as string | undefined,
          verification: a.verification,
          is_acceptance_criterion: a.is_acceptance_criterion as boolean | undefined,
          sort_order: a.sort_order as number | undefined,
          after_task_id: a.after_task_id as string | undefined,
        })
        void notifyTasksUpdated()
        return ok(task)
      }

      if (name === 'delete_task') {
        const taskId = a.task_id as string | undefined
        if (!taskId) return fail('task_id parameter is required')
        const result = deleteTaskHandler(db, workspaceId!, taskId)
        void notifyTasksUpdated()
        return ok(result)
      }

      if (name === 'get_settings') {
        return ok(getSettingsHandler(settingsPath, a.project_path as string | undefined))
      }

      if (name === 'get_dev_server_status') {
        return ok(await backendRequest('GET', `/api/dev-server/${workspaceId}/status`))
      }

      if (name === 'get_workspace_info') {
        const { getRunningLlms } = await import('../server/services/agent/orchestrator.js')
        return ok({ ...getWorkspaceInfoHandler(db, workspaceId!), runningLlms: getRunningLlms(workspaceId!) })
      }

      if (name === 'set_auto_loop') {
        if (typeof a.enabled !== 'boolean') return fail('enabled parameter is required and must be boolean')
        try {
          const method = a.enabled ? 'POST' : 'DELETE'
          const result = await backendRequest(method, `/api/workspaces/${workspaceId}/auto-loop`)
          return ok(result)
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }

      if (name === 'set_workspace_agent_description') {
        const description = a.description as string | undefined
        if (typeof description !== 'string') return fail('description parameter is required')
        const result = setWorkspaceAgentDescriptionHandler(db, workspaceId!, { description })
        if ('ok' in result && result.ok) {
          void notifyAgentDescriptionUpdated()
        }
        return ok(result)
      }

      if (name === 'set_workspace_name') {
        const newName = a.name as string | undefined
        if (typeof newName !== 'string' || !newName.trim()) return fail('name parameter is required (non-empty)')
        try {
          const updated = (await backendRequest('PATCH', `/api/workspaces/${workspaceId}`, { name: newName })) as {
            name?: string
          }
          return ok({ ok: true, name: updated.name ?? newName.trim() })
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err))
        }
      }

      if (name === 'cron_create') {
        const expression = a.expression as string | undefined
        const prompt = a.prompt as string | undefined
        const label = typeof a.label === 'string' ? (a.label as string) : undefined
        const mode = typeof a.mode === 'string' ? (a.mode as string) : undefined
        const oneShot = typeof a.oneShot === 'boolean' ? (a.oneShot as boolean) : undefined
        if (typeof expression !== 'string' || typeof prompt !== 'string') {
          return fail('expression and prompt parameters are required')
        }
        if (mode !== undefined && mode !== 'resume' && mode !== 'fresh') {
          return fail("mode must be 'resume' or 'fresh'")
        }
        // Route through the backend so the in-memory `setTimeout` lives in the
        // backend process (which owns orchestrator + WS broadcast). Calling
        // cron-service.arm() directly here would persist the row but arm the
        // timer in the MCP server sub-process, which dies with the agent
        // session — fires would never trigger a real session resume.
        try {
          const created = (await backendRequest('POST', `/api/workspaces/${workspaceId}/crons`, {
            expression,
            prompt,
            label,
            mode,
            oneShot,
          })) as { cron: unknown }
          return ok({ ok: true, cron: created.cron })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return ok({ ok: false, error: message })
        }
      }

      if (name === 'cron_delete') {
        const id = a.id as string | undefined
        if (typeof id !== 'string') return fail('id parameter is required')
        // Same reason as cron_create — the backend owns the timer Map.
        try {
          await backendRequest('DELETE', `/api/workspaces/${workspaceId}/crons/${id}`)
          return ok({ ok: true })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return ok({ ok: false, error: message })
        }
      }

      if (name === 'cron_list') {
        const result = cronListHandler(db, workspaceId!)
        return ok(result)
      }

      if (name === 'start_dev_server') {
        const result = await backendRequest('POST', `/api/dev-server/${workspaceId}/start`)
        return ok(result)
      }

      if (name === 'stop_dev_server') {
        const result = await backendRequest('POST', `/api/dev-server/${workspaceId}/stop`)
        return ok(result)
      }

      if (name === 'get_dev_server_logs') {
        const tail = (a.tail as number | undefined) ?? 200
        const result = await backendRequest('GET', `/api/dev-server/${workspaceId}/logs?tail=${tail}`)
        return ok(result)
      }

      if (name === 'list_workspace_images') {
        const info = getWorkspaceInfoHandler(db, workspaceId!)
        return ok(listWorkspaceImagesHandler(info.worktreePath))
      }

      // `get_notion_ticket` is the pre-1.7 name, kept as a back-compat alias so
      // sessions resumed against an older tool list still resolve.
      if (name === 'get_ticket' || name === 'get_notion_ticket') {
        const info = getWorkspaceInfoHandler(db, workspaceId!)
        return ok({ sources: getTicketSourcesHandler(info.worktreePath) })
      }

      if (name === 'get_git_info') {
        const result = await backendRequest('GET', `/api/workspaces/${workspaceId}/git-stats`)
        return ok(result)
      }

      if (name === 'set_workspace_status') {
        if (a.workspace_id !== undefined && a.workspace_id !== workspaceId)
          return fail('Tool is bound to its launch workspace')
        const input = validateWorkspaceLifecycleArguments(name, { ...a, workspace_id: workspaceId })
        const result = await backendRequest('PATCH', `/api/workspaces/${workspaceId}`, { status: input.status })
        return ok(result)
      }

      if (name === 'list_documents') {
        const info = getWorkspaceInfoHandler(db, workspaceId!)
        return ok(listDocumentsHandler(info.worktreePath))
      }

      if (name === 'read_document') {
        const docPath = a.path as string | undefined
        if (!docPath) return fail('path parameter is required')
        const info = getWorkspaceInfoHandler(db, workspaceId!)
        return ok(readDocumentHandler(info.worktreePath, docPath))
      }

      if (name === 'log_thought') {
        const title = a.title as string | undefined
        const content = a.content as string | undefined
        if (!title) return fail('title parameter is required')
        if (!content) return fail('content parameter is required')
        const info = getWorkspaceInfoHandler(db, workspaceId!)
        return ok(
          logThoughtHandler(info.worktreePath, {
            title,
            content,
            tag: a.tag as string | undefined,
          }),
        )
      }

      if (name === 'get_session_usage') {
        return ok(getSessionUsageHandler(db, workspaceId!))
      }

      if (name === 'read_workspace_events_csv') {
        return ok(
          readWorkspaceEventsCsvHandler(db, workspaceId!, {
            sessionId: typeof a.session_id === 'string' ? a.session_id : undefined,
            offset: typeof a.offset === 'number' ? a.offset : undefined,
            limit: typeof a.limit === 'number' ? a.limit : undefined,
          }),
        )
      }

      if (name === 'schedule_wakeup') {
        const delaySeconds = a.delaySeconds
        const prompt = a.prompt
        if (typeof delaySeconds !== 'number' || !Number.isFinite(delaySeconds) || delaySeconds <= 0) {
          return fail('delaySeconds must be a positive number')
        }
        assertWakeupPrompt(prompt)
        const reason = a.reason
        if (reason !== undefined && typeof reason !== 'string') {
          return fail('reason must be a string when provided')
        }
        const result = await backendRequest('POST', `/api/workspaces/${workspaceId}/pending-wakeup`, {
          delaySeconds,
          prompt,
          reason,
          // Pin the calling session so the wakeup resumes THIS conversation (keeps
          // context). The route now defaults to 'fresh' for manual UI scheduling;
          // the agent must opt into 'resume' explicitly.
          mode: 'resume',
        })
        return ok(result)
      }

      if (name === 'cancel_wakeup') {
        const result = await backendRequest('DELETE', `/api/workspaces/${workspaceId}/pending-wakeup`)
        return ok(result)
      }

      if (name === 'search_codebase') {
        const query = a.query as string | undefined
        if (!query) return fail('query parameter is required')
        const scope = (a.scope as string | undefined) ?? 'workspace'
        const includeArchived = a.include_archived === true
        const limit = Math.min(Math.max(1, (a.limit as number | undefined) ?? 30), 100)
        const qs = new URLSearchParams({ q: query, limit: String(limit) })
        if (includeArchived) qs.set('includeArchived', 'true')
        // Filter server-side: a limit applied to the global ranking would drop this workspace's hits.
        if (scope !== 'all' && workspaceId) qs.set('workspaceId', workspaceId)
        const raw = (await backendRequest('GET', `/api/search?${qs.toString()}`)) as Array<Record<string, unknown>>
        const results = scope === 'all' ? raw : raw.filter((r) => r.workspaceId === workspaceId)
        return ok({ query, scope, total: results.length, results })
      }

      if (name === 'list_workspaces') {
        if (a.sprint_id !== undefined) assertSprintsEnabled()
        const parentWorkspaceId = a.parent_workspace_id
        if (
          parentWorkspaceId !== undefined &&
          (typeof parentWorkspaceId !== 'string' ||
            parentWorkspaceId.length < 1 ||
            parentWorkspaceId.length > PARENT_WORKSPACE_FILTER.maxLength)
        )
          return fail('parent_workspace_id must be a non-empty workspace ID of at most 200 characters')
        const includeArchived = a.include_archived === true
        const tag = typeof a.tag === 'string' ? a.tag : undefined
        return ok(
          listWorkspacesHandler(db, {
            includeArchived,
            parentWorkspaceId,
            tag,
            sprintId: typeof a.sprint_id === 'string' ? a.sprint_id : undefined,
          }),
        )
      }

      if (name === 'stop_workspace') {
        const targetId = a.workspace_id as string | undefined
        if (!targetId) return fail('workspace_id parameter is required')
        try {
          const result = await backendRequest('POST', `/api/workspaces/${targetId}/stop`)
          return ok(result)
        } catch (err) {
          return fail(backendErrorMessage(err))
        }
      }

      return fail(`Unknown tool: ${name}`)
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  }
  return { availableTools, callTool }
}
