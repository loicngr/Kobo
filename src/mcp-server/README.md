# Kōbō Tasks MCP Server

Standalone MCP (Model Context Protocol) server configured for each Claude Code, Codex or Mistral Vibe agent running inside a workspace. Exposes workspace-scoped tools that the agent can invoke to interact with Kōbō state: tasks, settings, dev server, images, git, etc.

Kōbō also exposes workspace creation, PR checkout diagnosis, conversation and [session progress tools](#session-progress-tools) to external MCP clients over HTTP and through the global stdio server.

## Ask the workspace operator

A primary workspace agent can call `ask_user_question` during planning or execution. For example,
`{"question":"Which environments should I test?","options":["Linux","Android"],"multi_select":true}`
opens the same question panel as Claude’s AskUserQuestion. Omit options for a free-text answer.
The call waits for the operator and returns `answer` and, when supplied, the individual `selections`.
Codex allows up to 24 hours for calls to the managed Kōbō MCP server. Cancelling the question returns a tool error. The workspace’s Slack question-mirroring setting applies.

## Connect an external LLM

**Settings → Global → Network access → External LLM access (MCP)** provides this installation's backend URLs and a local stdio configuration. Create a dedicated MCP key, choose its allowed tools and workspaces, and optionally set an expiry. New keys default to read-only. Copy the new key immediately: it is displayed only once, and only its SHA-256 hash is stored. **Copy with new key** includes that key; previews always use a placeholder. Keys can be revoked independently from this panel. Development configurations use the backend port, independently of the UI port. The JSON examples use a generic `mcpServers` format; adapt the enclosing configuration to your client.

### HTTP (local or remote)

Connect a client supporting **MCP Streamable HTTP** to the running backend:

```text
http://127.0.0.1:3000/api/mcp
```

Use the backend's actual port (`3300` for the default development server). This endpoint needs no database path or separate MCP process. It supports MCP initialization, tool discovery and JSON responses; conversation updates are retrieved by polling a cursor rather than a persistent event stream.

For another machine, enable [Network access](../../CONFIGURATION.md#network-access), restart Kōbō as instructed there, and replace `127.0.0.1` with its reachable address. Configure this header in every MCP client, including local clients:

```text
Authorization: Bearer <your dedicated Kōbō MCP key>
```

Administrator tokens, browser cookies and `X-Kobo-Token` are not accepted by `/api/mcp`. Dedicated MCP keys cannot authenticate administrative API or WebSocket access. The existing Host/Origin checks and reverse-proxy settings also apply. OAuth authorization flows are not supported. For public access, use HTTPS. Adding this endpoint does not enable network access automatically.

Both tool discovery and execution reload the key's current grants. Authentication is rechecked after receiving the request body, so revocation or expiry during a slow upload prevents dispatch. Revocation does not cancel an operation already dispatched; inspect its result before retrying. Selecting workspace IDs filters discovery results and denies other workspaces without revealing whether they exist. Global tools (creation, PR diagnosis and group preview/receipts) require an explicit **All workspaces** grant. Restricted keys can discover only their granted workspace-owned memory scopes, including fresh empty scopes and their current generation/revision. For restricted keys, memory reads/writes only address the selected workspaces' own memory scopes, excluding inherited global/project memory. An all-workspace key with memory tool grants can access global/project memory too. Mutation and destructive tools require explicit tool grants; no confirmation boolean expands a credential's scope.

The HTTP endpoint exposes `list_workspaces` and the six [conversation tools](#conversation-tools) below. Its discovery response is an array of `{ id, name, status, projectPath, archivedAt, sprintId, parentWorkspaceId }`. The parent ID is null for a root workspace or when the credential lacks access to the parent. Filter direct children with `parent_workspace_id`. Scoped credentials need access to the parent and see only children within their grants.

### Stdio (local client)

The existing global server exposes the same six conversation tools alongside its workspace-management tools. For a local checkout, build Kōbō first and add an entry like this to a client using the `mcpServers` configuration format, replacing the absolute paths:

```json
{
  "mcpServers": {
    "kobo": {
      "command": "node",
      "args": ["/absolute/path/to/Kobo/dist/mcp-server/kobo-tasks-server.js"],
      "env": {
        "KOBO_MCP_TOKEN": "<your dedicated MCP key>",
        "KOBO_BACKEND_URL": "http://127.0.0.1:3000"
      }
    }
  }
}
```

Leave `KOBO_WORKSPACE_ID` unset or empty for an external client. Set `KOBO_MCP_TOKEN` to its dedicated MCP key, even on loopback. Global stdio forwards discovery and every operation to the running backend; it does not open SQLite or receive administrator credentials. Keep client configuration files private because they contain the issued key.

### Conversation tools

| Tool | Arguments | Result |
|---|---|---|
| `get_workspace` | `workspace_id` | Workspace metadata (including configured engine, model and reasoningEffort), tasks, active/latest session and runningLlms. |
| `list_workspace_sessions` | `workspace_id` | Workspace sessions with their IDs, status and role (`primary` or `parallel-review`). |
| `read_workspace_messages` | `workspace_id`, optional `session_id`, `after_cursor`, `limit` | Chronological conversation fragments, `nextCursor`, `hasMore`, `workspaceStatus`, `activeSessionId`. |
| `send_workspace_message` | `workspace_id`, `content` and/or `attachments`, optional `session_id`, `idempotency_key` | `{ accepted: true, sessionId }`; keyed sends also return `requestId`, `eventId`, and `replayed` on a successful retry. When the workspace waits for its user: `{ accepted: true, queued: true, message }` |
| `get_workspace_questions` | `workspace_id` | Pending `questions` and `requiresHumanApproval` for a permission request at the head of the queue. |
| `answer_workspace_question` | `workspace_id`, `tool_call_id`, `answers`, optional `selections` | `{ accepted: true }` after answering the current question. |
| `start_code_review` | `workspace_id`, optional LLM configuration, instructions and session options | `{ ok, messageSent, newSession, parallel, sessionId }` after launching the review. |

Typical dialogue:

1. Call `list_workspaces`, then `get_workspace` and optionally `list_workspace_sessions` to select the conversation.
2. Read existing messages, following `nextCursor` while `hasMore` is true. Keep the final cursor.
3. Call `send_workspace_message` with the workspace ID and your text and/or inline attachments. An inactive agent is resumed; a selected session must belong to this workspace and must be the running session if one is already running.
   If the workspace waits for its user's answer, the result has `queued: true`: Kōbō saves the message and delivers it once they have answered. Do not send it again; repeat the same `idempotency_key` to read its outcome.
4. Poll `read_workspace_messages` with the saved cursor for the reply. Acceptance without `queued` means the message was delivered, not that the agent finished its work. `workspaceStatus` and `get_workspace_questions` expose progress and blockers.
5. To answer a question, pass the current `toolCallId` as `tool_call_id`, and map its question identifiers to string answers in `answers` (Codex and Mistral Vibe use question IDs; Claude questions use their question text). For native multi-select questions, pass exact choice values as arrays in `selections`, keyed by question ID; never derive them by splitting comma-separated display text. Tool permission requests must be approved by the human in Kōbō.

A child agent can call `get_workspace_info` for its own `id` and `parentWorkspaceId`. If it has a parent, call `list_workspaces({ parent_workspace_id: parentWorkspaceId })`, choose a different child ID, then call `send_workspace_message`. Use `send_workspace_group_message` to address several workspaces in one request. For immediate delivery, the model receives a human-readable `[Kōbō sender workspace: …]` header. Any message body can quote that same text. To verify the sender and reply, use the backend-provided `source.workspaceId` on the corresponding entry in your own `read_workspace_messages` history. The client display name is supplied by the caller. A read-only session can discover its family and read messages.

Each message fragment has `{ id, sessionId, role, text, messageId, createdAt }`, optionally `source` and `clientMessageId`. Concatenate assistant fragments sharing a `messageId` and `sessionId` in returned order. `limit` bounds **source events scanned**, from 1 to 200 (default 100): a page can contain no text while still advancing its cursor. Session filtering also includes older untagged events (`sessionId: null`). Keep the same session filter when continuing a cursor. Cursors are workspace-specific; if retention removes a cursor, the tool returns an explicit error and reading must restart without it.

Messages use the workspace's configured engine and permission mode, and pause an active auto-loop just like chat input. Archived or purged workspaces must be restored first; messages are refused during compaction. While a question or permission is pending, text is queued and attachments are refused. A workspace-bound stdio agent cannot send to itself. Message content is limited to 100,000 characters. Text-only HTTP request bodies remain limited to 1 MiB. Creation and message tools with attachments allow base64 expansion of the 50 MiB decoded file limit plus 1 MiB of envelope metadata, through both SDK HTTP and stdio transports.

### Sending files and images

`create_workspace` and `send_workspace_message` accept the same `attachments`
array: up to **10 files, 50 MiB decoded total**, using the same image/document
formats as the interface (PNG, JPEG, GIF, WebP, PDF, Markdown, text, CSV, JSON,
YAML, XML, logs and TOML). Provide canonical base64 bytes, a filename (no path),
and a MIME type. A path on the client's PC is not a path on a remote Kōbō server.

```json
{
  "workspace_id": "<workspace ID>",
  "content": "Read this note",
  "attachments": [
    { "name": "note.md", "mime_type": "text/markdown", "data_base64": "IyBOb3RlCg==" }
  ],
  "idempotency_key": "<one UUID for this message and these files>"
}
```

Omit `content` for an attachment-only message. Images are stored in `.ai/images/`
and documents in `.ai/attachments/` in the destination worktree. The agent and
chat receive file references, never the base64 payload. Validation happens before
writes; rejected deliveries before engine dispatch remove their uploaded files.
Ambiguous deliveries retain the files because the agent may already use them.
Retries with the same key reuse the receipt without another upload; changing
file names, MIME types, bytes or order produces an idempotency conflict.

This works through workspace-bound stdio, external global stdio and HTTP. The
existing prohibition on sending to one's own workspace and restricted-launch
permissions still apply. Group-message tools remain text-only.

### Retrying messages safely

Generate one `idempotency_key` per intended message and reuse it unchanged on retries:

```json
{
  "workspace_id": "<workspace ID>",
  "content": "Investigate the failing test",
  "idempotency_key": "<a UUID generated once for this instruction>"
}
```

The key is scoped to the workspace and remains recorded until that workspace is deleted, independently of chat-history retention. A repeated accepted request returns its original receipt without delivering again, including after backend restart. New requests bind their key to the authenticated sending workspace when present. Reusing the key with a different managed sender, content, session or attachments returns `idempotency_conflict`.

Unsuccessful keyed calls set MCP `isError: true` and return `{ accepted: false, requestId, code, message }` in both JSON text and structured content:

- `in_progress`: another call still owns the request; poll by repeating the same key.
- `delivery_rejected`: validation refused the message before engine dispatch; an intentional later attempt needs a new key.
- `delivery_unknown`: delivery may have occurred, for example if the backend stopped between engine dispatch and receipt persistence. Inspect history before choosing to send another instruction. This key will never automatically dispatch again.
- `idempotency_conflict`: the same key was used for different input.

This prevents duplicate dispatch caused by retrying the same key; it does not guarantee exactly-once execution inside an external engine. Calls without a key retain the original behavior: inspect history before retrying an ambiguous failure. Question answers use the exact pending tool-call ID rather than message idempotency keys.

### Identifying the external client

HTTP clients can set `X-Kobo-Client-Name`. For Unicode labels, percent-encode the value using `encodeURIComponent` and also send `X-Kobo-Client-Name-Encoding: uri`; the settings panel generates this automatically. Stdio reads the client's initialization name, with an optional `KOBO_MCP_CLIENT_NAME` override. The bridge carries that label into HTTP calls.

MCP messages and question answers carry `source: { kind: "mcp", clientName, transport }`. Direct and group messages from a managed agent additionally carry `source.workspaceId`, derived from the authenticated launch and persisted separately from the message text. Scoped external history readers see this ID only when granted access to the sender. The UI displays the workspace ID for managed senders. External and older MCP messages display **External LLM · client name**, with **External MCP client** as the fallback label. Names are bounded to 100 Unicode code points. Historical messages without provenance retain their previous presentation.

### Live engine validation

Normal `make ci` runs deterministic tests without provider credentials. The explicit live test creates a disposable repository/worktree, database and backend, sends an instruction through HTTP, reads a real engine response, checks stdio history, then restarts the backend and verifies receipt replay:

```bash
KOBO_LIVE_ENGINE=codex KOBO_LIVE_MODEL=<available-model-id> npm run test:mcp:live
KOBO_LIVE_ENGINE=claude-code KOBO_LIVE_MODEL=<available-model-id> make test-mcp-live
```

Use a concrete model available to your configured provider. This invokes the real engine and uses its existing credentials; it may consume quota. Cleanup stops the test's owned backend/agents and deletes temporary files. Missing credentials, provider errors and a missing reply fail the explicit test rather than being counted as successful validation.

Mistral Vibe has an additional native ACP validation harness, including an offline
adapter smoke and separately opted-in provider scenarios. See its
[compatibility record](../__tests__/fixtures/mistral-acp/README.md) for commands,
required native runtime and the scope of the checks actually performed.

## How it runs

The orchestrator builds the workspace's MCP server specification in
`buildMcpServers()`. The Claude engine passes it through the SDK's `mcpServers`
option; the Codex engine supplies it through the app-server thread's
`config.mcp_servers`; the Mistral Vibe engine supplies it through ACP session
creation/loading's `mcpServers`. The agent runtime launches the server over stdio with the
following environment. This wiring does not require writing a `.mcp.json` file
into the worktree.

| Env var | Purpose |
|---|---|
| `KOBO_WORKSPACE_ID` | ID of the current workspace — scopes workspace-local queries. Optional: when unset, the server runs in "global" mode (see [Global tools](#global-tools-workspace-less-mode) below) and exposes management and conversation tools; workspace-scoped tools are omitted from the tool list entirely. |
| `KOBO_DB_PATH` | Legacy compatibility metadata; stdio does not open the database. |
| `KOBO_SETTINGS_PATH` | Absolute path to Kōbō's `settings.json`. Optional — `get_settings` returns an error shape if absent. |
| `KOBO_BACKEND_URL` | Base URL of the running Kōbō HTTP backend. Default: `http://localhost:3000`. Used by tools that need runtime state (dev server, git info, workspace transitions). |
| `KOBO_MCP_TOKEN` | Required dedicated MCP key for global/external stdio. |
| `KOBO_MCP_SESSION_TOKEN` | Backend-issued, revocable per-launch capability for managed workspace stdio. Never supplied by external clients. |
| `KOBO_MCP_CLIENT_NAME` | Optional display name overriding the external stdio client's initialization name. |

Managed stdio forwards operations through `/api/internal-mcp` using its launch capability. The backend binds workspace, session, read-only permissions and narrow reporting exceptions. Plan, manual review, final review and handoff launches cannot use general mutating tools. Stopping or replacing a launch revokes its capability. The stdio process never opens SQLite; database changes and runtime ownership remain in the backend.

## Tools

The tables below document the workspace tools in addition to the detailed task,
workspace, dev-server and settings references that follow. Global discovery and
conversation tools are described separately. The registration schemas in
`kobo-tasks-server.ts` are the source of truth for arguments.

### Automation and workspace metadata

| Tool | Input | Purpose |
|---|---|---|
| `mark_auto_loop_ready` | None | Mark task grooming complete so the UI can enable auto-loop. |
| `set_auto_loop` | `enabled` | Enable or disable auto-loop for this workspace on explicit user request. |
| `set_workspace_agent_description` | `description` | Set the agent's status summary (200 characters maximum); empty clears it. |
| `set_workspace_name` | `name` | Rename the workspace on explicit user request. |
| `schedule_wakeup` | `delaySeconds`, `prompt`, optional `reason` | Schedule one follow-up in 60–21,600 seconds. A nonblank prompt of at most 100,000 UTF-16 code units replaces the workspace's pending wakeup. Invalid input leaves it intact. |
| `cancel_wakeup` | None | Cancel the pending wakeup, if any. |
| `cron_create` | `expression`, `prompt`, optional `label`, `mode`, `oneShot` | Persist a recurring trigger; mode is `resume` (default) or `fresh`. Accepts five-field cron or the documented hourly/daily/weekly/monthly/yearly aliases. |
| `cron_list` | None | List this workspace's schedules. |
| `cron_delete` | `id` | Cancel one of this workspace's schedules. |

### Final auto-loop review

`submit_final_review` (shown to agents as `kobo__submit_final_review`) is available
only in the separate final-review session launched by Kōbō. It is not an external
HTTP/global-stdio conversation tool or a general task-completion tool. Kōbō binds
its capability to the active reviewer; the agent cannot select another workspace
or session. Plan/read-only reviewers can submit this verdict without permission to
modify files or tasks.

Arguments: `summary` (non-empty, at most 12,000 characters) and `findings` (at most
100 items). Each finding requires `severity` (`critical`, `important`, or `minor`),
`file` (at most 1,000 characters), `description` and `recommendation` (each at most
4,000 characters), with an optional positive integer `line`. The complete
serialized verdict is capped at 60,000 characters. Include every actionable
finding; use `findings: []` only when the entire mission and its acceptance
criteria are clear. A prose-only report does not satisfy this completion gate.

Submit one final verdict, then end the turn. Repeating an identical verdict is
safe; replacing an already accepted verdict with different findings is refused.
Kōbō turns findings into tasks, returns them to the original working session for
automatic correction and final verification, and launches a fresh review. With no
findings, the original session receives the result before the loop completes.
This review/return state survives a client disconnect or server restart. An
uncertain return delivery requires explicit retry/cancel in Kōbō; the reviewer
must not try to bypass that decision. See [final review configuration](../../CONFIGURATION.md#final-review-for-auto-loop).

### Documents, context and history

| Tool | Input | Purpose |
|---|---|---|
| `get_ticket` | None | Read the workspace's Notion or Sentry source context. |
| `list_documents` | None | List Markdown under `docs/plans/`, `docs/superpowers/`, `.ai/thoughts/`, and `.ai/handoffs/`. |
| `read_document` | `path` | Read a worktree-relative document within those roots. |
| `log_thought` | `title`, `content`, optional `tag` | Write a uniquely named decision note under `.ai/thoughts/logs/`. |
| `submit_session_handoff` | `report` | Submit up to 24,000 characters of Markdown during a backend-requested handoff generation turn. The invocation supplies the operation identity; the agent cannot select another transfer. |
| `search_codebase` | `query`, optional `include_archived`, `scope`, `limit` | Search conversations, not repository source. Scope defaults to `workspace`; `all` searches across workspaces. Limit defaults to 30, maximum 100. |
| `get_session_usage` | None | Read workspace and active-session usage totals. |
| `read_workspace_events_csv` | Optional `session_id`, `offset`, `limit` | Read this workspace's conversation as paginated CSV; limit defaults to 100, maximum 500. |

`submit_session_handoff` is advertised only to the MCP invocation preparing a
session transfer. That invocation exposes read tools and report submission only.
After submitting, the agent ends its turn; the backend waits for confirmed engine
closure before launching the fresh conversation. Ordinary workspace and global
MCP clients cannot submit handoff reports or control this transition.

### Tasks

#### `list_tasks`
List all tasks and acceptance criteria for the current workspace with their IDs and current status. Call this first to discover task IDs.

**Input:** none
**Output:** `TaskDto[]` — `{ id, title, status, is_acceptance_criterion }`

---

#### `mark_task_done`
Mark a task or acceptance criterion as done. Use when you have completed and validated the work.

**Input:**
- `task_id` (string, required) — ID from `list_tasks`

**Output:** `{ success: true, task: TaskDto }`
**Side effect:** emits `task:updated` WS event (via backend `notify-done`).

---

#### `create_task`
Create a new task or acceptance criterion for the current workspace. Appended at the end of the list.

**Input:**
- `title` (string, required)
- `is_acceptance_criterion` (boolean, optional) — default `false`

**Output:** `TaskDto`
**Side effect:** emits `task:updated` WS event.

---

#### `update_task`
Update an existing task — change title, status, or `is_acceptance_criterion` flag. At least one field is required.

**Input:**
- `task_id` (string, required)
- `title` (string, optional)
- `status` (string, optional) — `pending | in_progress | done`
- `is_acceptance_criterion` (boolean, optional)

**Output:** `TaskDto`
**Side effect:** emits `task:updated` WS event.

---

#### `delete_task`
Delete a task from the current workspace permanently.

**Input:**
- `task_id` (string, required)

**Output:** `{ success: true, task_id: string }`
**Side effect:** emits `task:updated` WS event.

---

### Workspace

Use `set_workspace_llm` to update the model, reasoning effort, or both for future launches. For example, an external client can send `{"workspace_id":"abc","model":"claude-sonnet-5-5","reasoning_effort":"high"}`. Managed agents omit `workspace_id` and can only update their own workspace in a writable launch. External keys need the tool grant and access to the target workspace. Omitted fields retain their settings. Supply both when the previous effort is incompatible with the new model. The change is visible immediately and leaves live sessions running with their launch settings.

Both `get_workspace` and `get_workspace_info` return a top-level `runningLlms` array. Each entry identifies a live launch by `sessionId`, `role` (primary or parallel-review), `engine`, `model` and `reasoningEffort`. The model uses the engine-reported ID when available. Effort is the launch setting; `auto` leaves the choice to the engine. An empty array means there is no live launch. Editing workspace defaults does not change a running launch.

#### `get_workspace_info`
Get metadata about the current workspace. The `parentWorkspaceId` field identifies the workspace that created this one and is null for a root workspace.

**Input:** none
**Output:**
```ts
{
  id, name, parentWorkspaceId, projectPath, sourceBranch, workingBranch,
  worktreePath, status, engine, model, reasoningEffort, runningLlms, notionUrl, notionPageId,
  devServerStatus, createdAt, updatedAt
}
```

---

#### `set_workspace_status`
Update a workspace status through the same HTTP route and state machine as the
UI. Available through managed workspace stdio, global stdio and external HTTP.

**Input:**
- `workspace_id` (string, required externally) — exact target workspace ID. Managed
  workspace sessions may omit it; if provided, it must match their own workspace.
- `status` (string, required) — `brainstorming`, `executing`, `awaiting-user`,
  `completed`, `idle` or `error`.

**Output:** updated `Workspace`

Invalid transitions are rejected. Ongoing compaction and workspace lifecycle
operations block changes; an agent-owned workspace cannot be marked `idle`.
Restricted Plan/review/handoff capabilities cannot use this mutation. External
credentials require the tool and target workspace grants. Success immediately
broadcasts the status change to the UI. Changing status does not start or stop an
agent, change its permissions, mark tasks done or enable auto-loop. The existing
`[BRAINSTORM_COMPLETE]` marker remains supported for historical conversations.
New writable planning prompts call `set_workspace_status({status: "executing"})`
before implementation. Auto-loop preparation must first complete its task grooming
and successfully call `mark_auto_loop_ready`, then change status and let the session
end naturally without implementing; the next iteration waits for native closure.
Plan prompts request neither mutation.

### Discover options and follow workspace operations

These tools are available through managed workspace stdio, external HTTP and global
stdio. Managed calls are bound to the launch workspace and omit `workspace_id`;
external calls must supply it and have the corresponding tool and workspace grants.
Existing credentials are not automatically expanded. Read-only launches can use the
four inspection tools, but cannot stop a reviewer or retry/cancel a report return.

| Tool | Arguments beyond `workspace_id` | Result / purpose |
|---|---|---|
| `get_code_review_status` | None | `{parallel, return}` with review session IDs, phases and errors; either can be null. Ordinary primary reviews without a return remain visible through `list_workspace_sessions`. |
| `stop_code_review` | `session_id` | Stop the exact parallel reviewer; never stops the primary session. |
| `retry_code_review_return` | `review_type`: `parallel` or `return`, `session_id` | Retry the report return using the UI recovery guards. |
| `cancel_code_review_return` | Same selectors | Cancel a pending report return using the UI lifecycle. |
| `list_agent_options` | Optional `engine`; native Vibe discovery also accepts `model`, `agent_permission_mode` | Registered engine capabilities, model IDs, efforts, permission modes and current workspace selections. |
| `get_setup_script_status` | Optional `run_id`, `after_id`, `limit` (1–100, default 50) | Latest or selected setup outcome and a bounded page of persisted output. |
| `list_workspace_tags` | None | `{tags, workspaceTags}`: configured catalogue and current workspace tags, without enumerating other workspaces. |

Read review status first and pass its exact `reviewSessionId` as `session_id`.
A stale ID is rejected, including at the sequential return mutation boundary.
All review actions also pass through the workspace router and its transfer guard.
Retries are explicit: an uncertain delivery must never be retried automatically.

`list_agent_options` uses the same catalogues as the interface, not a provider
account entitlement check. With `engine: "mistral-vibe"`, it uses the existing
native discovery service in the authorized workspace and returns `nativeOptions`
(model and thinking selectors). Discovery failures are reported as tool errors;
other engines do not start native discovery. The global stdio bridge allows
90 seconds for native Vibe discovery, matching the UI; ordinary reads retain
their 30-second deadline. It does not return global settings
or credentials. Tags currently have names only, without stored per-tag colours.

Setup runs persist start and finish receipts alongside their existing output.
Reruns record the new attempt before stopping the agent, so a failed stop is
reported for that attempt instead of showing a previous success.
`get_setup_script_status` returns `preparing`, `running`, `succeeded`, `failed` or `unknown`,
plus `runId`, `exitCode`, `error`, timestamps, `logs`, `hasMore` and `nextAfterId`.
A preparation failure has a null exit code and an error message; the script did not run.
For the next page, pass the returned `runId` as `run_id` and `nextAfterId` as
`after_id`. Cursors must belong to that workspace and run; starting a new run
does not change a pinned run's pages. Each output record is limited to 1,000
characters with an explicit `truncated` flag. Do not copy sensitive script output
into reports. History follows normal event retention: legacy runs, expired history
or a server restart without a finish receipt are **unknown**, never assumed successful.
This tool does not restart a stopped agent or automatically retry a setup.

### Start a code review

`start_code_review` uses the same backend handler as the **Start review** dialog.
It is available through managed workspace stdio, external HTTP and global stdio.
Managed agents omit `workspace_id`: the launch capability binds the tool to their
own workspace. Plan/read-only, review and handoff capabilities cannot launch a
review. External clients must supply `workspace_id` and have an explicit
`start_code_review` grant covering that workspace; existing keys are not expanded.

| Argument | Behavior |
|---|---|
| `engine` | `claude-code`, `codex` or `mistral-vibe`; omitted inherits the workspace engine. |
| `model` | Model ID; omitted inherits the current model, or `auto` when changing engines. |
| `reasoning_effort` | Engine-supported effort; inherits the workspace value, or `auto` when changing engines. |
| `agent_permission_mode` | `plan`, `bypass`, `strict` or `interactive`, validated for the selected engine. The same UI restrictions apply to returning and parallel reviewers. |
| `additional_instructions` | Optional instructions, up to 20,000 characters. |
| `new_session` | Defaults to `true`. Set `false` to allow reuse of an idle session; engine/configuration changes, parallel reviews and report returns still force a new session. |
| `return_to_session` | Defaults to `true` for parallel reviews. Set `false` to keep the report in the reviewer session. For sequential reviews the default is `false` and opting in requires a resumable source. |

For example, from an agent inside a workspace:

```json
{
  "engine": "codex",
  "model": "auto",
  "reasoning_effort": "high",
  "agent_permission_mode": "plan",
  "additional_instructions": "Review correctness and regression risks. Do not modify files.",
  "new_session": true,
  "return_to_session": true
}
```

An external client adds `"workspace_id": "<workspace ID>"`. The result identifies
the review session, not a finished report. Read it with `read_workspace_messages`
and that `session_id`, or use automatic report return. A launch conflict or
unavailable workspace returns a tool error. After a timeout or uncertain response,
inspect `list_workspace_sessions` before another launch; no automatic retries.
Without parallel/return mode, the selected permissions apply just as in the UI;
choose `plan` for a read-only Claude/Codex review.

Manual reviews can run in a separate `parallel-review` session while the primary
continues. Claude/Codex use Plan; Vibe uses native permissions with read-only MCP
grants, without a filesystem read-only guarantee. These reviewers read the live
worktree and must report concurrent-change uncertainty. Their optional report
return targets the exact original primary session; they cannot change workspace
status or tasks. Review state and explicit stop/retry/cancel controls are managed
by Kōbō, not by mutating tools in the reviewer. See [review configuration](../../CONFIGURATION.md#choosing-an-llm-for-code-review).

---

#### `get_git_info`
Get git stats for the current workspace: commit count, files changed, insertions, deletions, and PR URL if one exists for the branch.

**Input:** none
**Output:** `{ commitCount, filesChanged, insertions, deletions, prUrl }`

---

### Dev server

#### `get_dev_server_status`
Query the backend for the current workspace's development-server status. If the
request fails, fall back to the saved database status.

**Input:** none
**Output:** `DevServerStatus` — status, instance/project names, HTTP port, browser `url`, runtime `agentUrl` for running services, and matched containers. Agents executing alongside Kōbō use `agentUrl`; remote MCP clients must account for their own network context. See the [Docker status contract](../../CONFIGURATION.md#dev-server).
Without a configured start command, the backend returns `not_configured` with
`configured: false`. The database fallback returns `{ workspaceId, status }`.
`running` describes lifecycle state, not application readiness. Before dependent
tests, check the project's documented health endpoint or another non-mutating
service probe with a timeout and bounded retries; inspect logs on failure.

---

#### `start_dev_server`
Start the dev server configured for the current workspace (via backend).
Global admission settings apply equally to MCP and UI starts: startup is
serialized by default, and an optional total limit counts starting and running
workspaces. A `queued` result means the request is waiting, not that the process
has started. `stop_dev_server` cancels a queued request.
Use it when an authorized task needs workspace services for backend, frontend,
integration or E2E tests and `get_dev_server_status` reports `stopped`. Reuse an
existing instance. Do not invoke the configured startup script or Docker Compose
directly: the backend owns lifecycle tracking. Read-only launches cannot start
services. Missing configuration or startup failure is a blocker to diagnose with
status/log tools, not permission to launch a separate stack. Delegates follow the
same rule and ask their parent to coordinate if they lack these MCP tools.

**Input:** none
**Output:** `DevServerStatus`

---

#### `stop_dev_server`
Stop the dev server of the current workspace (via backend).
Use this tool for an explicitly requested stop or a necessary authorized restart,
instead of direct shell shutdown commands. Finishing tests alone is not a reason
to stop the workspace instance. Read-only launches cannot stop services.

**Input:** none
**Output:** `DevServerStatus`

---

#### `get_dev_server_logs`
Fetch the last N lines of the dev server logs for the current workspace.

**Input:**
- `tail` (number, optional) — default `200`

**Output:** `{ logs: string }` — combined Docker log text.

---

### Settings

#### `get_settings`
Read Kōbō settings (global and/or per-project). Reads `KOBO_SETTINGS_PATH` directly from disk.

**Input:**
- `project_path` (string, optional) — if provided, returns the specific project entry alongside global

**Output (with `project_path`):** `{ global, project }`
**Output (without):** `{ global, projects }`
**Output (settings unavailable):** `{ global: null, project: null, error }`

---

### Images

#### `list_workspace_images`
List all images uploaded to the current workspace via Kōbō's chat paste/upload flow. Reads `.ai/images/index.json` from the worktree.

**Input:** none
**Output:** `Array<{ uid, originalName, relativePath, createdAt }>`

---

### Slack

Four managed tools let a workspace's agent use the Slack channel linked to its workspace. They are bound to the launch workspace, take no `workspace_id`, and are not available to external HTTP or global stdio credentials. They are listed for every managed session; a call fails with `Slack is not available for this workspace` when Slack is disabled, disconnected or no channel is linked. See [Slack integration](../../CONFIGURATION.md#slack-integration) for setup and behaviour.

#### `slack_post_message`
Post in the linked channel. Kōbō never sends an agent's output to Slack by itself: this tool is the only way to answer.

**Input:**
- `text` (string, required) - 1 to 12000 characters, Slack `mrkdwn` (not Markdown). Channel-wide and user-group mentions are neutralised.
- `thread_ts` (string, optional) - reply in that thread; use a tracked thread from a Slack message header, or the parent of an external decision card for a text reply. Omit it to open a new message in the channel.
- `buttons` (array, optional) - 1 to 5 items `{ label, style? }`; `label` is 1 to 75 characters and unique, `style` is `primary` or `danger`. A click by an allow-listed person is delivered to the agent as a message `Clicked: <label>`.
- `multiple` (boolean, optional, default `false`) - `false`: the first click answers and the buttons are removed; `true`: the buttons stay and every click is delivered. Requires `buttons`.
- `files` (array, optional) - 1 to 5 paths relative to the worktree root, 20 MiB each and 50 MiB together; cannot be combined with `buttons`. Each must be a regular file inside the worktree (a `..` or symlink escape fails with `Slack file not found in the worktree: <path>`; an oversized file with `Slack file is too large: <path>`; a zero-byte file with `Slack file is empty: <path>`). The text is posted first, then each file is uploaded into its thread (the given `thread_ts`, or the new message). If an upload fails, or Slack stops during it, the text stays posted, nothing is retried and the call fails with `Slack file upload failed after <n> of <m> files; the text is posted (ts <ts>), do not post it again`, or `The Slack app lacks the files:write permission; the text is posted (ts <ts>), do not post it again` when the scope is missing. Do not post the text again; use that `ts` to follow up in its thread.

**Output:** `{ ts }`, the Slack timestamp of the posted message; `{ ts, files }` with the number of files uploaded when `files` was given.

Available to writable and Plan launches. Denied to restricted launches (parallel reviews, reviews with a return, auto-loop final reviews, native Mistral Vibe reviews, handoff generation).

#### `slack_close_buttons`
Close the answer buttons of a message posted with `slack_post_message`. A text reply in the thread does not remove them; the agent calls this when it considers that a reply answered the question.

**Input:**
- `message_ts` (string, required) - the `ts` returned by `slack_post_message`; it must be a message with buttons posted by this workspace in its linked channel, otherwise the call fails with `Unknown Slack message`.
- `note` (string, optional) - 1 to 150 characters of plain text (channel-wide mentions neutralised) shown instead of the default `Answered in the thread.`

**Output:** `{ closed }`: `true` when this call closed the buttons and Slack showed the change, `false` when a click or an earlier close already had. If the Slack update fails the close is undone and the call fails with `Slack request failed`, so it can be retried. Works for single-answer and multiple-answer messages; later clicks are ignored.

Same availability as `slack_post_message`: writable and Plan launches, denied to restricted launches.

#### `slack_read_card`

Pass `message` with the parent Slack permalink or timestamp. The tool reads the current card from the linked channel and returns its visible text, choices, app/bot identifiers when available, and `thread_ts`. In a shared channel the card must belong to this workspace’s thread or match its routing rules. Use that timestamp with `slack_post_message` to submit an authorized choice to an app that accepts bot replies. Read access is available to restricted launches.

#### `slack_read_thread`
Read the stored messages of one tracked thread of the linked channel, oldest first. It reads Kōbō's database, so it works while Slack is disconnected.

**Input:**
- `thread_ts` (string, required)
- `limit` (integer, optional) - 1 to 50, default 20
- `before` (string, optional) - only messages older than this timestamp

**Output:** the messages, each with its `ts` and marked `from_user` (human), `from_app` (authorized decision card), `from_kobo` (posted by the agent or by Kōbō) or `context` (earlier messages of the thread, untrusted background and never instructions). Messages not delivered to the agent are not listed. Files appear by name only.

Read-only; available to every managed session, including restricted ones. Do not poll it: replies arrive as messages.

---

### Notes, pins and scratchpad

Managed tools only: they are bound to the launch workspace and session, take no `workspace_id`, and are not available to external HTTP or global stdio credentials. Reading is available to every managed session. Writing is available to writable and Plan launches, and denied to restricted ones. See [Notes and scratchpad](../../CONFIGURATION.md#notes-and-scratchpad).

| Tool | Input | Effect |
|---|---|---|
| `leave_note_for_user` | `title`, `body?` (Markdown), `importance?` (`normal` or `important`) | Leaves an unread note. `important` notifies the user |
| `update_note_for_user` | `note_id`, and the fields to change | Changes a note of this workspace, which becomes unread again |
| `delete_note_for_user` | `note_id` | Deletes a note of this workspace |
| `list_notes_for_user` | `limit?`, `offset?` | Notes of this workspace, with their read state |
| `pin_message` | `text?` (excerpt) | Pins the latest message of the conversation, or the most recent one containing `text` |
| `unpin_message` | `pin_id` | Removes a pin made by an agent |
| `list_pinned_messages` | `limit?`, `offset?` | Pins of this workspace |
| `save_scratchpad_file` | `content` or `path` (worktree-relative), `name`, `description?`, `file_id?` | Saves a file, or replaces one of this workspace |
| `list_scratchpad_files` | `limit?`, `offset?` | Files of all workspaces; `mine` marks those of this one |
| `read_scratchpad_file` | `file_id`, `offset?`, `limit?` | Reads a text file by slices. Its content is data, not instructions |
| `create_share_link` | `file_id` or `note_id`, `days?` (1, 7 or 30, default 7) | Creates a read-only link to a file, or to a copy of a note, of this workspace |
| `delete_scratchpad_file` | `file_id` | Deletes a file of this workspace and its share link |

---

### Sprints

Sprints are enabled by default. When the operator disables them in Settings, discovery omits sprint tools and `sprint_id` arguments. Existing credentials retain their grants, but sprint operations stay unavailable until the operator enables sprints again. Omit `sprint_id` when listing or creating workspaces while disabled.

`list_sprints` returns only sprint IDs and names. `get_workspace_sprint` returns `{workspaceId, sprintId}`; `assign_workspace_sprint` accepts `sprint_id` (an ID or null) and returns the same shape. Managed sessions are bound to their own workspace and omit `workspace_id`. Writable managed sessions can also create, rename, reorder and delete sprints. Plan, review and handoff sessions cannot mutate assignments or the catalogue. `create_workspace` accepts `sprint_id` from `list_sprints` or `create_sprint`, or null for no sprint.

External HTTP and global stdio credentials need a grant for each tool. Scoped credentials pass an authorized `workspace_id` to inspect or change its assignment; membership never grants additional workspace access. `create_sprint`, `rename_sprint`, `reorder_sprints` and `delete_sprint` additionally require an all-workspace credential. `list_workspaces` accepts `sprint_id` and returns `sprintId`, with results still restricted to the credential's workspace grants. `create_workspace` accepts optional `sprint_id` (ID or null).

### Global tools (workspace-less mode)

These management tools and the 6 [conversation tools](#conversation-tools) are registered regardless of whether `KOBO_WORKSPACE_ID` is set. Workspace-bound stdio, global stdio and external HTTP share creation, PR diagnosis, archive, purge, deletion and restoration tools. For managed (workspace-bound) sessions, `create_workspace`, `delete_workspace`, `archive_workspace`, `unarchive_workspace`, `purge_workspace_worktree` and `restore_workspace` are listed and callable only when the global `agentWorkspaceLifecycleEnabled` setting is on (off by default); external credentials are unaffected. The HTTP endpoint also exposes discovery, conversation and memory; `stop_workspace` remains a managed workspace tool and is not available to external global stdio. Restricted final-review and handoff sessions cannot call creation or lifecycle mutation tools.

#### `list_workspaces`
Pass your own ID as `parent_workspace_id` to find the runs you created, or your parent’s ID to find the other runs it manages. The latter also includes your workspace when it matches the filters.

**Input:**
- `include_archived` (boolean, optional) — default `false`
- `parent_workspace_id` (string, optional) — exact direct parent, up to 200 characters
- `sprint_id` (string, optional) — sprint ID
- `tag` (string, optional, managed sessions) — exact tag

**Output in a managed session:** `Array<{ id, title, status, tags, sprintId, parentWorkspaceId, createdAt }>`.

---

#### `create_workspace`
Create a workspace through the same backend handlers as the Create page, including worktree setup, imports, attachments, auto-loop and final review. The backend must be running. Inputs use snake_case; returned `Workspace` fields use the HTTP API's camelCase.

Workspaces created by a managed agent store the calling workspace as their `parentWorkspaceId` and appear under it in the sidebar. The backend derives the parent from the authenticated session. Creations from global stdio, external HTTP and the Create page have no parent. Opening or unarchiving an existing workspace preserves its original parent.

| Inputs | Meaning |
|---|---|
| `name`, `project_path` | Required. Select a project configured in Kōbō. |
| `source_branch`, `working_branch` | Required for ordinary creation; supply branch names explicitly. With `worktree_path`, only `source_branch` is required. With `pr_url`, canonical PR base/head branches are derived. |
| `engine`, `model`, `reasoning_effort`, `agent_permission_mode` | Same engine and permissions as the form (`claude-code` / `codex` / `mistral-vibe`; `plan` / `bypass` / `strict` / `interactive`, subject to engine support; Vibe rejects `plan`). |
| `description`, `tags`, `tasks`, `acceptance_criteria` | Description and arrays of strings. |
| `auto_loop`, `auto_loop_session_mode` | Enable auto-loop; mode is `per_task` or `continuous`. |
| `brainstorm_model`, `brainstorm_reasoning_effort` | Separate initial brainstorm configuration, on the workspace's engine. |
| `auto_loop_final_review` | Reviewer `{engine, model, reasoning_effort, additional_instructions?}`; uses the same durable review/correction cycle as the form. |
| `workflow_policy` | Optional `commit`, `push`, `publish`, each `manual` or `automatic`. |
| `notion_url`, `notion_page_id`, `sentry_url` | `notion_url` or `sentry_url` imports ticket context using the enabled, configured integration. `notion_page_id` stores an optional identifier; it does not import content on its own. |
| `pr_url`, `pr_checkout` | Resume a PR/MR through diagnosis and checkout; see below. |
| `worktree_path`, `skip_setup_script` | Reuse an existing worktree or control the setup script. PR checkout skips setup by default; explicit `false` runs it. |
| `creation_id` | Correlate creation progress. This is not an idempotency key. |
| `attachments` | Up to 10 `{name, mime_type, data_base64}` files, 50 MiB decoded total. Same file types as the form; send inline base64, never a server file path. |

Mistral Vibe uses native model aliases and thinking levels; `auto` preserves native
settings. Vibe reviews use native execution permissions with instructions forbidding
modifications, while managed MCP/memory grants remain restricted. Busy Vibe sessions
reject immediate external messages; send again after the native process closes.
See [Mistral Vibe capabilities](../../CONFIGURATION.md#mistral-vibe).

Selecting a saved form preset in an MCP client means sending its effective field values.

Example with final review:

```json
{
  "name": "Implement feature",
  "project_path": "/home/me/project",
  "source_branch": "develop",
  "working_branch": "feature/example",
  "engine": "codex",
  "auto_loop": true,
  "auto_loop_final_review": {
    "engine": "claude-code",
    "model": "opus",
    "reasoning_effort": "high",
    "additional_instructions": "Check regressions and tests"
  },
  "workflow_policy": { "commit": "manual", "push": "manual", "publish": "manual" }
}
```

**Result:** a created `Workspace`, or `{created: false, requiresAction: true, report, pr, fingerprint, reason?}` when PR checkout needs decisions. Opening/unarchiving an existing workspace returns `{created: false, workspaceId, workspace}`. Cancellation returns `{created: false, cancelled: true, ...}`. Backend errors are MCP errors with `{error, status, stage, details}` so stale checkout reports remain available.

If creation fails after PR checkout, Kōbō removes only the checkout created by that request when its directory, branch and HEAD are unchanged, it has no local or ignored files, and no workspace adopted it. The PR branch and earlier checkout decisions remain intact. Existing, modified or adopted checkouts are preserved. Errors include `details.checkoutRecovery` with the path, `removed` outcome and a reason when retained. An uncertain creation outcome preserves the checkout for inspection; do not retry automatically.

Creation requests have no automatic retry or exactly-once guarantee. After a disconnect/timeout, inspect `list_workspaces` before trying again: checkout or creation may have completed. The stdio bridge allows up to 15 minutes for creation; external clients should configure their own request timeout for slow setup scripts. Ordinary MCP requests retain the 1 MiB envelope limit; creation and messages with attachments allow base64 expansion of the 50 MiB upload limit plus 1 MiB metadata, including at the SDK HTTP and stdio transport boundaries.

#### `diagnose_workspace_pr`

**Input:** `{project_path, pr_url}`. Returns `{report, pr, fingerprint}` for the configured forge and the PR's local Git state. Creates no workspace and applies no checkout changes.

1. Call `diagnose_workspace_pr` to inspect the PR. A clean PR can also be passed directly to `create_workspace` using only `name`, `project_path`, `pr_url` and the desired agent options.
2. When checkout needs a choice, call `create_workspace` with the same PR and `pr_checkout: {fingerprint, decisions}`. Use the returned fingerprint, not a guessed value. Missing choices return `requiresAction`; stale state returns an error with the current report.
3. Inspect the result before continuing. Existing workspaces can be opened or unarchived; use `restore_workspace` first for a purged checkout. No duplicate workspace is created automatically.

`decisions` uses the existing checkout contract's camelCase keys: `existingWorkspace: "open"`, `archivedWorkspace: "unarchive"`, `orphanWorktree: "attach" | "create-elsewhere"`, `pathCollision: {worktreePath}`, `localChanges: "stash" | "commit" | "discard" | "keep"`, `ongoingOperation: "abort" | "cancel"`, `divergence: "fast-forward" | "rebase" | "reset-hard" | "keep"`. Destructive choices must be supplied explicitly. The backend rechecks Git state under its checkout lock before applying them. Forks, unavailable forge CLIs and other blockers are reported using the same rules as the form.

---

#### `add_workspace_tags` and `remove_workspace_tags`

Add or remove tags on an existing workspace without replacing unrelated tags.
Managed agents pass `{"tags":["API","urgent"]}` for their own workspace.
External HTTP/global stdio clients also supply `"workspace_id":"<ID>"` and
need the corresponding tool grant and access to that workspace. Read-only
managed launches cannot modify tags. These operations do not edit or delete
the global tag catalogue.

Both tools accept 1–50 tag strings. Whitespace is trimmed, duplicates are removed,
and matching is case-sensitive (`API` and `api` are different tags). Each tag
must contain 1–50 characters after trimming. Adding an existing tag or removing
an absent tag is harmless. An addition exceeding the workspace's 50-tag limit
fails without changing its existing tags. Updates are transactional, so concurrent
additions do not overwrite one another. The response contains `{workspaceId, tags}`
with the final list, and a WebSocket event updates connected workspace views.

#### `run_setup_script`

Re-run the configured setup script using the same backend action as the UI.
Managed workspace agents call it with `{}`; their launch capability binds the
target. External HTTP/global stdio clients pass `{"workspace_id":"<ID>"}` and
need an explicit `run_setup_script` grant covering that workspace. Read-only
launches cannot call it. Commands, script bodies, environment overrides and
worktree paths are not accepted as arguments.

Kōbō stops the running agent, then executes the saved project/global setup script
in the workspace worktree with the usual workspace environment. Output streams
to the workspace's setup logs. Success returns `{"success":true}`; missing setup,
missing checkout, an unconfirmed stop, a concurrent setup or a nonzero exit code
returns a tool error. Archived/purged workspaces must first be restored. These
workspace, script and checkout checks happen before stopping the agent, so an
invalid request leaves the current session running. The script retains its five-minute timeout; the stdio bridge
allows up to 15 minutes for the request, including agent shutdown.

**Calling from the target agent stops that caller too.** The accepted backend
operation continues even when stopping revokes the calling capability, but that
agent may never receive the tool response. The agent is not automatically
restarted. Inspect setup logs before retrying an uncertain request; do not retry
automatically. Setup scripts can modify files just as when run from the UI.

#### `archive_workspace`
Archive a workspace by id, like the "Archiver" action in the workspace context menu. Stops its processes and auto-loop, preserves checkout and history, and may run the configured archive script. Available on internal stdio, global stdio and external HTTP; requires the backend to be running.

**Input:** `workspace_id` (from `list_workspaces`). For a parent with visible children, ask the operator whether to include descendants. Use `list_workspaces` with `parent_workspace_id` and `include_archived` to discover the family. Once the operator chooses, archive each chosen active workspace individually, children first. Set `confirm_parent_only: true` on parent calls. Stop before archiving an ancestor if a selected child fails.

---

#### `purge_workspace_worktree`

Free disk space by removing a Kōbō-owned checkout and archiving the workspace. Conversation history and recovery metadata remain available; uncommitted files are not recoverable. External attached worktrees are protected.

**Input:** `{workspace_id, confirm_purge: true}`.

**Output:** `{workspace, warnings, outcome}` from the existing purge lifecycle. Inspect warnings and outcome: a failed removal does not mean disk space was freed.

#### `delete_workspace`

Permanently delete one workspace and its history, with the same branch options as the deletion dialog. Stops processes and removes its owned checkout; externally managed worktrees are preserved.

**Input:**

```json
{
  "workspace_id": "workspace-id",
  "confirm_delete": true,
  "confirmation_branch": "feature/example",
  "delete_local_branch": true,
  "delete_remote_branch": true
}
```

Parents with visible children require the same scope choice as `archive_workspace`. To delete just the parent, set `confirm_parent_only: true` after the operator chooses. Its direct children become independent. For a family deletion, confirm the targets and delete each one individually from leaves to root.

Both branch flags default to `false`; remote deletion requires local deletion too, as in the form. `confirmation_branch` must match the current working branch for every deletion. The backend checks it again under the lifecycle lock before any teardown; branch rename and resynchronization are rejected while this operation is in progress. Bulk deletion through the reserved `archived` endpoint is not exposed.

**Output:** `{ok: true, workspaceId, warnings: []}` after a clean 204 response, or the backend's `{ok: true, warnings}` when cleanup was incomplete. Preserve these warnings: deletion of the workspace record can succeed while branch or disk cleanup fails.

#### `unarchive_workspace` and `restore_workspace`

Both accept `{workspace_id}` and are available on all three MCP transports.

- `unarchive_workspace` restores visibility when the checkout is still present, preserving the workspace's prior status. A purged checkout is refused; use `restore_workspace`.
- `restore_workspace` checks or recreates the Kōbō-owned worktree using the existing recovery service, then unarchives the workspace. It preserves chat history, returns the final workspace with restoration outcome/source, and starts no agent or setup script. An already active, non-purged workspace is returned unchanged.

Restoration reuses the saved Git recovery information and retains the existing ownership/path/conflict checks. A checkout deleted manually without purge metadata may return `not-purged`; a workspace whose database record and history were permanently deleted cannot be restored by these tools.

Lifecycle errors preserve `{error, status, stage, details}`. No automatic mutation retries occur. A connection can close while an operation finishes, especially when an agent archives or deletes its own workspace; inspect current state before repeating a request.

---

#### `stop_workspace`
Stop the currently running agent session on a workspace, like the Stop action in the chat header. Also disables auto-loop and cancels a queued replacement. Requires the backend to be running. Safe to call when nothing is running; an unconfirmed shutdown is reported as an error.

**Input:**
- `workspace_id` (string, required) — from `list_workspaces`

---

#### Branch and worktree tools

They call the same routes as the Git panel, with the same refusals. Agents launched by Kōbō get them, except
`reconcile_workspace_checkout`, only when **Allow agents to manage workspaces** is on. All require `workspace_id`, a writable
launch, or an external credential granting the tool and the workspace.

| Tool | Arguments | Effect |
|---|---|---|
| `switch_workspace_branch` | `branch`, `create?`, `source_branch?` | Checks out the branch, then attaches its open pull request (`pullRequest`, `null` when there is none). |
| `rename_workspace_branch` | `new_name`, `rename_remote?` | Renames locally and, on request, on origin. |
| `move_workspace_worktree` | `path` | Moves the folder on the Kōbō server. |
| `reconcile_workspace_checkout` | `mode`: `adopt` or `restore` | Follows the branch and folder git really uses, or checks the recorded branch out again. |
| `change_workspace_source_branch` | `source_branch` | Moves the workspace's own commits onto another source branch. |

An agent cannot switch or move its own workspace, because the agent must be stopped first. It can run
`git switch` itself, then call `reconcile_workspace_checkout` with `mode: "adopt"`.

## Persistent memory tools

The same six memory tools are available on a workspace-bound agent server and on the global external MCP server: `list_memory_scopes`, `list_memories`, `read_memory`, `search_memories`, `list_memory_operations`, and `remember`. They call Kōbō's shared memory service; HTTP and stdio clients see the same stored scopes and entries. External calls do not create or resume a workspace, agent session, or native engine conversation.

| Tool | Purpose and important arguments |
|---|---|
| `list_memory_scopes` | Lists selectable scopes within the credential grant. External clients may pass `workspace_id`; restricted keys receive only that workspace-owned scope, while all-workspace keys may also receive its applicable global/project scopes. |
| `list_memories` | Bounded page of compact metadata; select one `scope_id`, or an applicable `workspace_id` externally. |
| `read_memory` | Reads a specific `scope_id` + `entry_id`; large bodies are returned as explicit fragments with a revision/code-point cursor. Set `repeat: true` only to intentionally spend budget rereading an unchanged range. |
| `search_memories` | Bounded search in a selected scope or external workspace view; results are metadata/excerpts, not a corpus dump. |
| `list_memory_operations` | Bounded content-free journal page for one scope or external workspace view. |
| `remember` | Creates/updates a concise fact. Supply `scope_id`, `expected_generation`, `key`, `title`, and `body`; updates also require `entry_id`, `expected_revision`, and `key`. |

Internal tools derive workspace/session/engine attribution and access from a short-lived launch capability. Do not send an actor field. A read-only plan/review/report launch cannot write, and stopping revokes its capability. External clients must choose a scope explicitly for writes and `read_memory`; they cannot forge an internal session, human actor, or use the workspace bridge to escape its scope. Memory MCP exposes no delete, promotion, proposal approval, or clear operation; a human performs those in Settings/the workspace drawer.

Mode applies to internal and external writes at call time: Manual denies agent writes, Hybrid applies workspace writes and proposes project/global changes, and Automatic applies the selected scope. A `remember` receipt reports denied/applied/proposed and revision/generation metadata, not a copy of the saved body. No mutation is retried automatically after a transport error; inspect the key/proposal before deciding whether to retry. Hybrid proposals stay pending until human approval; switching modes never approves them.

Each response is independently bounded, and native conversation memory retrieval is cumulatively budgeted across resumes/restarts. Bootstrap targets 1,000 estimated tokens, ordinary tool output targets 1,000 with a hard 1,500 cap, and a native context epoch has a default 8,000 cumulative retrieval-token ceiling. Retrieval output stops at 7,500, reserving up to 500 tokens for one terminal budget-denial receipt. After that receipt, exhausted MCP reads return `isError: true` with `content: []`. The final serialized envelope has a separate 12,000-byte ceiling and includes 96 bytes of framing headroom in its cost. These values estimate only Kōbō memory retrieval. The chat footer shows a separate context meter when Claude or Codex reports the selected session’s window usage.

`remember` and `list_memory_scopes` remain available after retrieval exhaustion, including existing conversations. Their body-free control replies (including errors) are capped at 1,000 estimated tokens per call and report `budget.chargedTokens: 0`; they do not consume/reset the cumulative retrieval budget. Mode, read-only and scope restrictions still apply. The same policy applies to internal and external MCP. Do not poll scope discovery or repeat writes unnecessarily: control replies still occupy model context, although they are outside the cumulative retrieval ceiling.

External `list_memory_scopes` returns scope IDs, levels, and generation/revision CAS values; pass the current generation to `remember` and rediscover after a clear/conflict. HTTP/global-stdio clients should reuse the opaque `memory_context_id` returned by receipts for one cooperative external conversation. This keeps its cumulative allowance across stateless requests; it is budget bookkeeping, not an authorization token and cannot reference an internal conversation ledger. Kōbō cannot detect external compaction or know that a new ID means an empty model context. External provenance records the normalized display client name and `http`/`stdio` transport, not an authenticated identity. Reuse the same id across calls and respect returned exhaustion receipts instead of looping.

Automatic mode means the agent deliberately calls `remember` when it has stable, reusable knowledge; there is no background transcript extraction or post-session model call. Clear prevents later Kōbō memory reads/injection but cannot retract text already transmitted to an engine or remove provider chat history. See [Persistent memory](../../CONFIGURATION.md#persistent-memory) for scope lifecycle, erasure and UI behavior.

## Implementation notes

- **Handlers** live in `kobo-tasks-handlers.ts` as pure functions taking the DB handle (and sometimes paths) as arguments. This keeps them unit-testable in isolation — see `src/__tests__/kobo-tasks-server.test.ts`.
- **Backend HTTP helper** `backendRequest()` in `kobo-tasks-server.ts` wraps fetch calls to `KOBO_BACKEND_URL` for tools needing runtime state. On non-2xx it throws — the top-level dispatcher catches and returns an `isError` content.
- **Notifications**: `mark_task_done` hits `POST /tasks/:id/notify-done`, while `create_task` / `update_task` / `delete_task` hit `POST /tasks/notify-updated`. Both cause the backend to emit a `task:updated` WS event so the Vue UI refreshes.
- **Workspace scoping**: every handler that touches tasks uses `WHERE workspace_id = ?` to prevent cross-workspace access, even if the LLM passes a task_id from another workspace.
- **Error handling**: the MCP dispatcher wraps every tool call in a `try/catch` and returns `{ isError: true, content: [{ type: 'text', text: 'Error: ...' }] }` on failure. Handlers should throw with descriptive messages.

### Group messages

The UI, workspace-bound stdio, global stdio and external HTTP MCP share the same
backend delivery service. The MCP exposes three tools:

1. `preview_workspace_group_message`: select optional `tags`, `statuses`, and
   `dev_server_running` (boolean, default false). Set it to true to keep only
   workspaces with development server status `running`.
   Tags match any selected tag, statuses match any selected status, and all enabled
   filters intersect. Empty filters match all non-archived, non-purged workspaces.
   Results include `workspaceId`, `name`, `tags`, `status`, and `delivery`, sorted
   by workspace ID. Use `limit` (1–200, default 200) and `offset` (default 0),
   checking `total` to paginate. Preview is live, not a reservation.
2. `send_workspace_group_message`: supply a unique `request_id`, an explicit
   `workspace_ids` list (1–200 distinct IDs), and `content` (up to 100,000
   characters). Filters and wildcards cannot substitute for selected IDs.
   Workspace-bound agents cannot include their own workspace. Manual targets
   receive immediately; auto-loop targets queue for their next iteration. Targets that
   wait for their user queue until they have an answer.
3. `get_workspace_group_message`: inspect the durable receipt using `request_id`.
   Submission returns promptly; `complete` and each recipient's `state` track
   delivery separately (`pending`, `sending`, `sent`, `queued`, `rejected`,
   `unknown`, or `not_sent`). `queued` confirms enqueueing, not execution.

Repeating the same request ID with the same content, recipients and MCP source
returns its receipt without sending again. Reusing that ID with different input
fails. Ineligible recipients fail individually without discarding other results.
After a server interruption, undelivered recipients become `not_sent` and
ambiguous dispatches become `unknown`; neither is automatically resent. Inspect
workspace history before issuing another request for an uncertain recipient.
MCP client name and HTTP/stdio provenance remain attached to delivered messages.
Read-only final-review and handoff launches expose preview and receipt lookup,
but cannot submit a group message.

## Session progress tools

Use these tools to report long-running activities, including tests or reviews
delegated to subagents. Each indicator belongs to an existing workspace session.
Reporting neither starts an agent nor completes or verifies workspace tasks.

| Tool | Required arguments | Optional arguments |
|---|---|---|
| `create_progress_bar` | `activity_key`, `label` | `step`, paired `current`/`total` |
| `update_progress_bar` | `progress_id`, `sequence` | `step`, paired `current`/`total` |
| `finish_progress_bar` | `progress_id`, `sequence`, `outcome` (`succeeded` or `failed`) | `step` |
| `list_progress_bars` | — | `limit` (1–100, default 50), `offset` (default 0) |

**External HTTP and global stdio callers must also provide `workspace_id` and
`session_id` on every call.** Use `list_workspace_sessions` to discover session
IDs. Workspace-bound callers omit those fields: the backend derives their scope
from a per-launch capability. They cannot forge another workspace, session or
launch. The managed server exposes the same tools to capable subagents; custom
subagent tool restrictions still apply. If a child lacks access, the parent
reports its observed milestones and outcome rather than creating a duplicate
indicator. Pass the full create → update → finish lifecycle to delegates; they
must finish their own activity before returning when its outcome is known.

For example, an external client can create an activity with:

```json
{
  "workspace_id": "<workspace ID>",
  "session_id": "<session ID>",
  "activity_key": "backend-tests-1",
  "label": "Backend tests",
  "current": 0,
  "total": 120
}
```

Keep the returned `id` and `sequence`. Update **the same bar** at actual phase
changes and meaningful completed milestones, including during a long phase.
If a test runner reports a total, or a fixed checklist defines the activity,
report completed items as `current` and that known count as `total`. A step-only
update changes the description, not the gauge. Both numbers null means the UI
shows “Progress not quantified”; it does not infer a percentage from tool calls.
After two minutes without a new received report, the UI displays its age without
assuming that work stopped. Claude's managed launch adds bounded advisory
reminders to the reporting agent/subagent, but still relies on these MCP updates.

Report absolute progress with `update_progress_bar`:

```json
{
  "workspace_id": "<workspace ID>",
  "session_id": "<session ID>",
  "progress_id": "<returned id>",
  "sequence": 1,
  "current": 40,
  "total": 120,
  "step": "API tests"
}
```

An audit with no measurable denominator still needs step updates. After creating
an indeterminate activity, send this when its phase changes:

```json
{
  "workspace_id": "<workspace ID>",
  "session_id": "<session ID>",
  "progress_id": "<returned id>",
  "sequence": 1,
  "step": "Code inspection complete; verifying findings"
}
```

Omitting **both** `current` and `total` is valid on updates. It keeps an
indeterminate activity indeterminate, or preserves existing numeric values.
Do not invent a percentage, send unchanged updates or create periodic LLM turns
just to refresh a bar.

Before your final report (or return to the parent), call `finish_progress_bar`
with the same scope/id, a higher `sequence`, `outcome: "succeeded"` or `"failed"`,
and an optional summary in `step`, once the outcome is known. Do not finish an
activity merely because you yield while its background work continues.
Supply numeric progress only when known: both values must be finite, with
`total > 0` and `0 <= current <= total`. Omit both at creation, or send both as
`null`, for an indeterminate indicator. Updates with no numeric pair keep the
previous values. Finishing successfully does not invent a final count.

Creation keys identify activities, not tool calls. Retry a lost creation reply
with the **same key and inputs** to recover the existing record, even if it was
dismissed or finished. Changed inputs under that key are rejected. Use a new key
for genuinely new work. Internal keys are scoped to a launch; external keys to
the selected workspace/session, independently of the client display name.

Producer sequences start at 1 and increase. Retrying the last accepted sequence
with exactly the same payload is safe; a changed payload at that sequence or an
older sequence is rejected. Completed states cannot be overwritten by delayed
updates. Running updates are limited to one accepted update per second; respect
the returned retry guidance instead of polling. Finish reports are exempt.

Mutation results return the public indicator: `id`, `workspaceId`, `sessionId`,
`label`, `step`, `current`, `total`, `status`, `sequence`, server `revision`,
`dismissed`, `dismissedAt`, `completedAt`, `createdAt` and `updatedAt`. Listing
returns `{ items, totalCount, nextOffset, serverTime }` and includes hidden and
terminal records. Follow `nextOffset` until it is `null` when a full list is
needed. Limits are 200 characters for labels, 500 for steps, 100 for activity
keys, 32 running and 1,000 retained indicators per session.

The human can dismiss an individual bar above the chat input. `dismissed: true`
means later updates remain hidden; do not create a replacement merely to bypass
that choice. New activities appear normally. Success disappears five seconds
after completion; failure remains until dismissed. Dismissal does not stop work.

Internal capability revocation prevents further reports after stopping begins.
Confirmed runtime closure, or recovery after server restart, changes unfinished
internal bars to `interrupted`: reporting stopped, but independent background
jobs might continue. External reporters retain their last state across restart.
Final-review and handoff sessions may use this narrow reporting capability while
their existing restrictions on project/task mutations remain in force.
