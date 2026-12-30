# AGENTS.md

Guidance for AI coding agents (Claude Code, Cursor, etc.) working on this repository.

## What this project is

**Kōbō** (工房, Japanese for "workshop") orchestrates Claude Code, OpenAI Codex and Mistral Vibe agents across isolated git worktrees. Each "workspace" is a self-contained mission with its own worktree, branch, agent sessions, optional dev server, optional Notion/Sentry context, and a dedicated MCP tools server. A Vue 3 UI lets the human track progress, read live agent output, review Git changes, and manage the lifecycle. A workspace can switch engines through a handoff to a fresh session while preserving its worktree and history.

Single-user dev tool, local by default. The server binds `127.0.0.1` unless the opt-in "network access" setting is enabled. Operator HTTP access uses the network token or a 12-hour HttpOnly browser session (30 days with explicit Remember-device opt-in); browsers use 60-second single-use path-bound tickets for WebSocket upgrades, never the operator token in the URL or localStorage. Behind-a-reverse-proxy mode also gates loopback operator requests. Rotation, network disable and proxy-mode changes revoke sessions, tickets and active WebSockets. `/api/health` stays exempt. Host/Origin checks apply separately; public proxy origin must be declared explicitly. Remembered sessions persist only token hashes, expiry and policy fingerprints in `browser_sessions` (migration v58); initialize the session cache after migrations. Ordinary sessions and upgrade tickets remain process-local. Socket connections remain capped at 12 hours and can reconnect using the remembered cookie. No multi-tenant concerns.

External `/api/mcp` and global stdio require dedicated hashed credentials with tool/workspace grants, expiry and revocation, even on loopback. Manage them through operator-only `/api/mcp-credentials`; global stdio uses `KOBO_MCP_TOKEN`. Managed workspace stdio uses per-launch `KOBO_MCP_SESSION_TOKEN` through OS-loopback-only `/api/internal-mcp`, never the operator token or direct SQLite writes. The backend enforces Plan/read-only permissions and revokes capabilities when stopping begins. Keep report/progress exceptions narrowly scoped. See [SECURITY.md](./SECURITY.md).

## Tech stack

**Backend**: Node.js ≥ 26.12.1, Hono (HTTP), `ws` (WebSocket), better-sqlite3 (WAL mode), nanoid, `@modelcontextprotocol/sdk`. TypeScript throughout, `tsx` for dev, `tsc` for production build.

**Frontend**: Vue 3, Quasar 2, Pinia, vue-router, marked + dompurify for markdown rendering. Vite via `@quasar/app-vite`, built and served as a Progressive Web App in production.

**Database**: a single SQLite file under the **Kōbō home directory** (`~/.config/kobo/kobo.db` by default, overridable via `KOBO_HOME`). Fresh-install schema lives in `src/server/db/schema.ts` (`initSchema`); incremental migrations live in `src/server/db/migrations.ts`. **The project is in production**, so every schema change MUST ship as a migration that preserves data, never as a breaking change to `initSchema` alone. See [Database migrations](#database-migrations) below.

**Kōbō home directory**: `KOBO_HOME` env var overrides everything. Otherwise `$XDG_CONFIG_HOME/kobo/`, else `~/.config/kobo/`. Contains `kobo.db`, `settings.json`, `skills.json`, `templates.json`, and `workspace-templates.json`. **Development uses `./data/`** via the `KOBO_HOME=./data` prefix in the `dev` npm script, so local dev never touches your real `~/.config/kobo/` and can run in parallel with a production-installed Kōbō (`npx @loicngr/kobo`). See `src/server/utils/paths.ts`.

**Tests**: Vitest covers backend services/routes and frontend stores, utilities, composables, and selected Vue components. The client suite uses Vue Test Utils and `happy-dom`; type-checking and manual smoke tests complement it. `npm test` runs the backend suite only; `npm run test:all` runs both suites. The three dependency trees (root, client, PWA) have separate lockfiles.

## Commands

```bash
# Install
npm install                         # root
(cd src/client && npm install)      # client — separate tree
(cd src/client/src-pwa && npm install) # Quasar PWA build — separate tree

# Develop
npm run dev                         # backend only (tsx watch on src/server/index.ts)
npm run dev:client                  # frontend only (quasar dev)
npm run dev:all                     # both concurrently

# Check & test
npm run lint                        # biome check (linting + formatting)
npx tsc --noEmit                    # type check backend (the project's primary quality gate)
npm run typecheck:tests             # type check backend test fixtures and tests
(cd src/client && npm run type-check) # vue-tsc: client + Vue components
npm test                            # backend vitest suite
(cd src/client && npm test)         # client stores, utilities, composables and components
npm run test:all                    # backend + client suites
npm run test:deployment             # Python 3.10+ / OpenSSL tooling tests; no Docker/network/production data
make ci                            # install, audit, lint, type checks, build, both suites
npm run test:watch                  # vitest in watch mode

# Build & run
npm run build                       # builds client + server
npm start                           # production server (requires prior build)
```

**Run individual test files** with `npx vitest run src/__tests__/<file>.test.ts`. Filter by test name with `-t "<pattern>"`.

## Architecture

```
src/
├── server/
│   ├── index.ts                    # Hono app bootstrap + WS upgrade
│   ├── db/
│   │   ├── index.ts                # singleton getDb / closeDb
│   │   ├── schema.ts               # initSchema — CREATE TABLE IF NOT EXISTS …
│   │   └── migrations.ts           # append-only migration registry + transactional runner
│   ├── services/                   # business logic — pure functions over db + external processes
│   │   ├── workspace-service.ts    # workspaces + tasks + agent_sessions CRUD
│   │   ├── agent/                  # agent engine abstraction (replaces former agent-manager.ts)
│   │   │   ├── orchestrator.ts     # per-workspace engine map, retry/quota handling, watchdog, public API
│   │   │   ├── session-controller.ts # lifecycle wrapper around an AgentEngine instance
│   │   │   ├── event-router.ts     # persists/broadcasts normalized AgentEvent via WebSocket
│   │   │   └── engines/{claude-code,codex,mistral-vibe}/ # per-engine adapters implementing the AgentEngine contract
│   │   ├── slack/                  # Slack Socket Mode bridge: service (delivery queue), inbound filter, message store, API wrapper, credentials, MCP tools
│   │   ├── forge/                  # github / gitlab / bitbucket-community / none, registry + auto-resolve
│   │   ├── change-source-branch-service.ts # re-target a workspace onto a new source branch (built-in cherry-pick or custom bash)
│   │   ├── git-stats-service.ts    # pure compute of commit/ahead-behind/diff stats + forge availability for a workspace
│   │   ├── settings-defaults.ts    # DEFAULT_* constants for opt-in settings (e.g. change-source-branch script)
│   │   ├── lifecycle-hook-service.ts # user shell hooks on session-ended / pr-merged / autoloop-disabled
│   │   ├── awaiting-user-reminder-service.ts # reminds about workspaces stuck in `awaiting-user`
│   │   ├── update-trigger-service.ts # in-memory request/status for the interface update button (host timer polls it)
│   │   ├── workspace-template-service.ts # create-form presets (workspace-templates.json) + presetFromWorkspace
│   │   ├── content-migration-service.ts # runtime legacy ws_events → normalised AgentEvent migration
│   │   ├── templates-service.ts    # prompt templates CRUD (JSON file persistence, seeding)
│   │   ├── dev-server-service.ts   # per-workspace dev server lifecycle (docker or npm process)
│   │   ├── websocket-service.ts    # emit / emitEphemeral to subscribed clients
│   │   ├── worktree-service.ts     # git worktree create/remove, local git exclude helpers
│   │   ├── user-note-service.ts, scratchpad-service.ts # notes for the user, global scratchpad files and share links
│   │   ├── kept-ai-service.ts      # keep / put back / remove the `.ai` folder of purged worktrees
│   │   ├── notion-service.ts       # extract Notion page via @notionhq/notion-mcp-server (user-provided token)
│   │   ├── settings-service.ts     # global + per-project settings cascade
│   │   └── pr-template-service.ts  # pure template variable substitution
│   ├── routes/                     # Hono handlers, thin layer over services
│   │   ├── workspaces.ts           # /api/workspaces/* — the main surface
│   │   ├── templates.ts            # /api/templates — prompt templates CRUD
│   │   ├── workspace-templates.ts  # /api/workspace-templates - saved create-form presets
│   │   ├── user-notes.ts, scratchpad.ts # /api/notes, /api/scratchpad and the public /api/share/:token
│   │   ├── documents.ts            # workspace plans, specs and thoughts browser (read-only)
│   │   ├── mcp.ts                  # /api/mcp — external discovery and conversation tools
│   │   ├── slack.ts                # /api/slack - status, credentials, channel list, workspace channel link
│   │   ├── dev-server.ts, git.ts, notion.ts, settings.ts
│   ├── utils/
│   │   ├── git-ops.ts              # pushBranch, pullBranch, getCommitsBetween, delete{Local,Remote}Branch…
│   │   └── process-tracker.ts      # per-workspace spawned-process map
├── client/                         # Vue 3 + Quasar PWA
│   └── src/
│       ├── stores/                 # pinia: workspace, websocket, settings, dev-server, templates, update-trigger
│       ├── components/             # WorkspaceList, AcceptancePanel, ChatInput, GitPanel, DocumentsPanel, WorkspaceAttentionLabels, WorktreeKeptAiNotice, WorkspaceNotificationsDialog, HelpMenu, UpdateTriggerDialog/Progress…
│       ├── utils/                  # expand-template, formatters, workspace-attention (CI failure / changes-requested derivation)…
│       ├── tours/                  # declarative onboarding tours, one file per zone + registry
│       ├── pages/                  # WorkspacePage, CreatePage, SettingsPage
│       └── router/
├── mcp-server/                     # standalone MCP server spawned per workspace
│   ├── kobo-tasks-server.ts        # stdio bridge; forwards discovery/calls to authenticated backend
│   ├── managed-mcp-dispatcher.ts   # workspace tool definitions/dispatch, executed in backend
│   └── kobo-tasks-handlers.ts      # pure handlers (list_tasks, mark_task_done)
├── shared/                         # model catalogues, prompts, dialogue contracts, shared utilities
└── __tests__/                      # backend Vitest suites; client tests live under client/src/__tests__/
```

## Embedded dev-server previews

`WorkspacePreview.vue` owns the chat/preview layout and exposes its controls to
`WorkspacePage.vue`'s existing header. Keep the layout menu and Tools preview
button visible only for a running dev server. A running-to-stopped transition
closes the preview, invalidates in-flight loads and restores Chat; restarting does
not reopen it. Preserve the chat draft, independent drawers and saved split ratios.
Mobile/narrow workspaces show one panel at a time.

`preview-service.ts` resolves targets through the existing dev-server service.
Local browser URLs use `kobo-preview.localhost` to separate Kōbō's cookie host;
Docker still requires published host ports. The optional remote gateway has its
own listener, workspace HTTPS origins and one-use session-bound tickets. Keep
operator credentials out of upstream requests, validate targets and origins,
retain entry paths/query/fragment, and revoke access with the parent session.
No arbitrary browser-supplied proxy destinations. Cover lifecycle races and
proxy authorization in the preview component/service tests. See
[the preview guide](./docs/dev-server-preview.md) for deployment constraints.

## Data model (SQLite)

| Table | Purpose |
|---|---|
| `workspaces` | the unit of work: id, name, project_path, source_branch, working_branch, status, notion_url, model, `brainstorm_model`, dev_server_status, `archived_at`, `worktree_purged_at`, `worktree_purge_restore_data` (JSON), `auto_loop`, `auto_loop_ready`, `auto_loop_session_mode`, `no_progress_streak`, timestamps |
| `tasks` | workspace sub-items: title, status, `is_acceptance_criterion`, sort_order; CASCADE DELETE on workspace |
| `agent_sessions` | agent-engine sessions: pid where applicable, engine session id, status, timestamps, model, name and `role` (`primary` or `parallel-review`) |
| `ws_events` | persisted WebSocket events for replay on reconnect: type, payload, session_id, created_at |
| `pending_review_returns` | durable review-to-source return, original LLM configuration and dispatch phase (v44, extended v52) |
| `parallel_reviews` | concurrent manual reviewer, exact source session, optional report return and durable delivery phase |
| `auto_loop_final_reviews` | configured final reviewer, review/correction cycle, scoped verdict and progress tracking (v52) |
| `pending_wakeups` | one wakeup per workspace with target, prompt, optional session and retry time. A non-null `delivered_at` (v72) marks an accepted instruction awaiting cleanup. Never dispatch or list it as pending. |
| `pending_quota_backoffs` | persisted quota retries and their attempt counts |
| `pending_crons` | recurring workspace schedules and their next run |
| `session_event_metrics` / `usage_snapshots` | session event counters and provider usage snapshots |
| `workspace_activity` | significant lifecycle/PR events for the absence digest |
| `search_*` | derived logical-message search index and indexing progress; see `search-schema.ts` |
| `workspace_message_batches` | immutable recipient snapshots, request fingerprint and per-recipient delivery outcomes (v53); no stored message body |
| `session_progress_bars` | agent-reported session activities, producer ordering, terminal state and durable individual dismissal (v54); CASCADE DELETE on workspace/session |
| `mcp_message_requests` | durable external-message idempotency ledger; independent of event retention |
| `workspace_message_queue` | text messages waiting for a workspace whose user has a question to answer (v75): `queued`, `held` after a user stop, `dispatching`, with the count of refused `attempts`. Rows are deleted on delivery, refusal or uncertainty; CASCADE DELETE on workspace |
| `workflow_runs` | Claude `Workflow` runs (v71): session, tool call, task/run ids, status, merged phase/agent snapshot, totals and the engine-reported script/transcript paths; CASCADE DELETE on workspace/session |
| `schema_migrations` | applied migration versions, names and timestamps |
| `slack_messages` | stored Slack traffic per linked channel, keyed `(channel_id, ts)`: direction `in`/`out`, state `queued \| dispatching \| delivered \| rejected \| unknown \| context \| awaiting-files`, display name, text, `files` (file references including a Slack download URL, which must never leave the backend), outbound rows use state `sent` (v62); v63 adds `buttons` (stored labels), `buttons_multiple`, `answered_at` (single-answer compare-and-set) and `click_of` (a click row's bot message); CASCADE DELETE on workspace |
| `workspaces.slack_channel_id` | nullable Slack channel link, shared by workspaces since v70; `slack_trigger_text` is the optional workspace routing filter |
| `workspaces.slack_question_mirror` | `never` (default) \| `slack-conversation` \| `always`: when blocking questions are mirrored to the linked channel (v64) |
| `slack_delivery_receipts` | On unlink, v67 retains only the workspace, channel, message timestamp and delivered/uncertain state to prevent replay on relink. Workspace deletion cascades. |
| `slack_unlinked_threads` | Stores the workspace, channel and thread identifiers at unlink so replies cannot start another workspace sharing the channel (v70). Workspace deletion cascades. |
| `slack_ignored_receipts` | Last 30 ignored addressed messages per linked workspace, storing Slack identifiers, receipt time and reason only (v66). Delivery states come from `slack_messages`. Changing the channel clears both histories. |
| `slack_questions` | one row per mirrored pending input, keyed `(workspace_id, session_id, tool_call_id)`: `kind` `question \| permission \| secret`, channel/thread, the question message on screen (`message_ts`, `message_text`), `question_index` and collected `answers` (JSON), state `posting \| open \| submitting \| answered \| closed \| notified` (v64); CASCADE DELETE on workspace |
| `workspaces.ticket_block` | nullable JSON: tickets whose pull requests must be merged before the first launch, its effort and whether setup must run (v73 through `initTicketBlockSchema`); NULL = may start |
| `workspaces.notification_prefs` | nullable JSON of five booleans (`muteBrowser`, `muteSound`, `muteToast`, `muteDrawer`, `keepQuestions`); NULL = default (nothing muted), stored as NULL when equal to the default; v65 through `initWorkspaceNotificationPrefsSchema` |
| `user_notes` | notes agents leave for the user and the user's own notes (v74): author, title, Markdown body, importance, `read_at`. Workspace/session keys are `ON DELETE SET NULL`; the workspace name is a snapshot |
| `scratchpad_files` | metadata of the global scratchpad (v74): name, kind, size, sha256 of the active share token and its expiry. Contents live in `KOBO_HOME/scratchpad/`; `ON DELETE SET NULL` on the workspace |
| `workspace_chat_history` | chat-input history per workspace: message text + `created_at`, ordered by autoincrement id, capped at 200 entries by the service; CASCADE DELETE on workspace |
| `workspace_permission_rules` | remembered per-workspace tool approvals, scoped to an exact operation or every invocation of a tool; CASCADE DELETE on workspace |
| `memory_scopes` / `memory_entries` | global, normalized-project and workspace scopes; active explicit facts with revision and provenance |
| `memory_proposals` | pending Hybrid project/global writes; body retained only while pending and removed on approval/rejection/clear |
| `memory_operations` | paginated content-free mutation/read journal with actor, source and affected-count metadata |
| `memory_contexts` | per-launch receipts with dispatch state, revision refs, omissions and budget metadata; CASCADE DELETE on workspace/session |
| `memory_budget_contexts` | cumulative native conversation/epoch and external cooperative-context ledgers, including delivered refs and conservative charges |

`status` enum: `created | extracting | brainstorming | executing | compacting | awaiting-user | completed | idle | error | quota`. Transitions are validated in `updateWorkspaceStatus` against `VALID_TRANSITIONS`.

`compacting` is a server-owned busy state while the agent compacts context. The orchestrator associates the previous status with the current controller and restores it when compaction ends; stop, errors and startup reconciliation must not leave the workspace stuck in compaction. Normal workspace status updates make this state available after reload and across clients. Chat sends are refused during compaction before delivery or fallback starts, and the client keeps the user's draft while disabling send. The existing status column is unrestricted TEXT, so adding this state does not change the database schema.

`archived_at` is **orthogonal** to `status`. Archiving is a visibility flag, not a lifecycle state. Unarchive restores the exact pre-archive `status`.

`worktree_purged_at` + `worktree_purge_restore_data` drive the disk-space purge feature (see [Worktree purge](#worktree-purge) below): when set, the workspace's worktree folder has been removed from disk but the chat history is preserved. `worktree_purge_restore_data` is a JSON blob (`{ prNumber, prUrl, forge, mergeCommitSha, originalWorktreePath, originalSourceBranch, originalWorkingBranch }`, plus the optional `headCommitSha` and `keptAiPath`) captured at purge time for future "Restore" UX. Both fields are cleared automatically by the pr-watcher when the worktree folder reappears on disk.

`auto_loop` preserves the user's execution intent. `auto_loop_runs` (migration v45) stores phase (`grooming | execution | finalization`), operational state (`active | waiting | blocked | completed | stopped`), iteration count and diagnostic recovery. `auto_loop_progress` records monotone task milestones; metadata changes are not progress. After three stagnant iterations, run one diagnostic and two further attempts, then block explicitly without clearing intent. Quotas wait for their actual reset, including multi-day windows; only transient failures use the retry cap. Archived/deleted workspaces disable the loop.

Tasks have `role` (`work | finalization`) and structured `verification`. MCP and HTTP share transactional task mutations. An auto-loop task cannot become done without passing reported checks. Finalization runs after all other tasks/criteria, is invalidated by scope changes, and is mandatory before completion. The proof is agent-reported evidence, not server-side execution of arbitrary commands.

## Provider account switching

The usage popover integrates optional `ccswap` for Claude Code and Codex. Select
accounts for the viewed session's engine, falling back to the workspace engine.
Missing executable hides account controls; it must not hide existing Claude
usage. Codex account support is separate from quota snapshot support.

`provider-accounts-service.ts` owns subprocess invocation and sanitization. Use
provider allowlists, numeric slots and bounded `execFile`, never shell text. Keep
credential mutations serialized with their validation. Return only display
metadata; do not forward raw CLI JSON, stderr, tokens or credential paths. Inherit
the Kōbō process user, HOME, PATH and credential-directory environment: in Docker,
the CLI must run inside that container, not on the host. Do not install tools or
perform real switches in tests.

A switch changes the provider-wide credential store, not a workspace identity.
Do not automatically stop agents, migrate conversations, copy settings/skills or
promise that an existing process hot-reloads authentication. Invalidate Claude
quota data around switches and reject results from earlier in-flight polls.
Keep frontend requests scoped across provider/session changes and handle missing,
empty, disabled, unrecognized and failed account states without automatic retries.
See [configuration](./CONFIGURATION.md#switch-claude-code-and-codex-accounts-with-ccswap)
and [VPS setup](./docs/vps-projects-and-skills.md#switch-engine-accounts-inside-the-container).

## Persistent memory

Kōbō memory is independent of provider chat history/native memory and shared by Claude Code, Codex and Mistral Vibe. The workspace creation prompt requests reading current applicable memories in global → project → workspace order before analysis or planning, reusing delivered context and respecting retrieval budgets. `memoryMode` is a global setting defaulting to `hybrid`: Manual permits reads only; Hybrid applies workspace writes and proposes project/global writes; Automatic applies writes to the explicitly targeted scope. Mode is checked per operation, so a setting change affects existing agent sessions; pending/rejected proposals are never automatically approved or revived. Plan/review/report-only capabilities cannot write.

`memory_scopes` identify global, normalized configured project path, or durable workspace id. Project identity is not a display name, branch, or worktree path. Clear is transactional: it deletes entries and pending proposals only from the exact scope, increments generation, and writes content-free journal metadata. Every delayed writer supplies its expected generation. Workspace archive/purge preserves memory; workspace deletion cascades its own scope and launch records while leaving global/project scopes intact. Provenance FKs become null when the source session/workspace is deleted; saved memory remains in its scope until explicitly erased.

Agents deliberately save knowledge through shared internal MCP tools; there is no background transcript extraction or extra LLM turn. Workspace-bound tool calls derive actor, scope and write permission from a per-launch capability. It is revoked when stopping begins; bodies cannot forge human identity or widen workspace scope. External clients use the same service through `/api/mcp` HTTP or global stdio, explicitly select scopes, and receive `external-mcp` provenance (display name + transport). They need no native session. They cannot delete, approve, promote or bulk-clear memory.

Context injection and every memory-tool response are bounded independently of provider window telemetry. Global `memoryLimits` in Settings → Memory configures retrieval, bootstrap, fragment, note/title and page limits; `src/shared/memory-limits.ts` owns defaults, safety ranges and validation. Read current settings per operation, preserve cumulative charges and terminal denial state across changes, and never truncate stored notes. There is no read-count cap. The numbers below are defaults. Bootstrap targets 1,000 estimated tokens; normal responses target 1,000 with a hard 1,500-token cap; cumulative native conversation/context epoch retrieval output is capped at 8,000 estimated tokens. Retrieval output stops at 7,500 to preserve a single 500-token terminal denial reserve; later exhausted MCP reads return `isError: true` and empty `content`. Final serialized envelopes are guarded by a 12,000-byte ceiling and 96-byte framing headroom, including escaped and structured MCP duplication. These conservative estimates are not full conversation occupancy. Scope catalogues include generation/revision for CAS writes. Listing/search defaults to compact metadata and explicit body fragments are charged by range; repeated unchanged content is not blindly resent on resume. A confirmed current-controller compaction opens a new budget epoch. Failed/ambiguous delivery is charged conservatively and never replayed automatically. External stateless callers should reuse opaque external `memory_context_id`; it is not authentication and never addresses an internal ledger. See `src/shared/memory-tools.ts`, `services/memory-context-service.ts`, `services/memory-budget-service.ts`, and [CONFIGURATION.md](./CONFIGURATION.md#persistent-memory). Saving (`remember`) and scope discovery (`list_memory_scopes`) are independent of this retrieval budget, including in already-exhausted sessions. Their body-free control replies/errors stay capped at 1,000 estimated tokens per call, with `budget.chargedTokens: 0`; they neither charge nor reset the retrieval ledger. Repeated control replies still occupy model context and must not be polled. Existing permissions, mode and CAS checks remain mandatory.

`auto_loop_messages` durably queues next-iteration instructions, independently of engine session ids. A dispatch interrupted before confirmed completion becomes `unknown`, requiring explicit acknowledgement or retry. Unknown or in-flight instructions prevent completion. Actual engine closure (`EngineProcess.closed`), not a logical end event alone, releases controller ownership and permits the next writer.

`brainstorm_model` (nullable, set only at creation) lets a workspace created with `auto_loop=1` run its initial brainstorming session on a different model than the auto-loop iterations that follow, while staying on the same engine. `POST /api/workspaces` uses it for the very first `startAgent` call only; every subsequent auto-loop iteration (`auto-loop-service.ts`'s `spawnNextIteration`) always reads `model`, unchanged. Writable bootstrap prompts call `set_workspace_status({status: "executing"})` after planning (after successful `mark_auto_loop_ready` in auto-loop). Plan launches request no MCP mutation. The switch to `model` takes effect only when the first live session ends naturally, after its native process closes; changing status does not start implementation or replace that session. `[BRAINSTORM_COMPLETE]` remains supported for historical conversations, but new prompts do not request it. Exact shipped template hashes migrate to the MCP instruction; customized content and deletions are preserved.

## Database migrations

**The project is in production**. Every schema change MUST ship as an incremental migration that preserves existing data. Never drop-and-recreate, never rely on `initSchema` alone to patch running databases.

### The two files and their roles

- **`src/server/db/schema.ts`**: `initSchema(db)` creates the current application schema for **fresh installs only**, including the search and MCP-message schemas through their helpers.
- **`src/server/db/migrations.ts`**: the ordered `migrations` registry contains `{ version, name, migrate(db) }` entries. `SCHEMA_VERSION` is derived from its last entry. `runMigrations(db)` records applied entries in `schema_migrations(version, name, applied_at)` and applies each pending entry in its own transaction. A fresh installation runs `initSchema` and records all entries as applied in one transaction. Legacy `schema_version` databases are converted to the history table automatically.

Both files must be kept in sync: after adding a migration, update `initSchema` so fresh installs get the same final shape without replaying migrations.

### Adding a migration for a new feature

Every feature that touches the schema:

1. Append an entry to `migrations` with the next version and a descriptive name. `SCHEMA_VERSION` updates automatically; do not replace its derived expression with a literal.
2. Implement the entry's `migrate(db)` using raw SQL, such as `ALTER TABLE workspaces ADD COLUMN new_field TEXT`. The runner owns the transaction and skips versions already recorded.
3. Update `initSchema` in `schema.ts` so the fresh-install shape matches (e.g. add the new column to the `CREATE TABLE` statement)
4. Let the runner record the new entry in `schema_migrations`; do not manually update a legacy `schema_version` row.
5. Add a test in `src/__tests__/migrations.test.ts` that verifies:
   - A database at the previous version can be upgraded without data loss
   - The new version matches `SCHEMA_VERSION`
   - Fresh installs and upgraded installs converge to the same schema
6. Never edit or reorder migration blocks that have already shipped; they are historical. If you need to fix a mistake, add a new migration.

### Rules

- **Migrations are append-only.** Shipped migration blocks are frozen. Fixes go in new migrations.
- **Always idempotent where possible.** Use `IF NOT EXISTS`, check for column existence before altering, etc. Prefer migrations that can be safely re-run.
- **`ALTER TABLE ADD COLUMN` is safe in SQLite** (even on large tables). For more invasive changes (rename, drop, change type), use the [12-step SQLite pattern](https://sqlite.org/lang_altertable.html#otheralter) within a transaction.

- **Run migrations on every backend start.** `src/server/index.ts` opens the connection with `getDb()`, checks for pending migrations, attempts a pre-migration backup, then calls `runMigrations(db)`. `getDb()` only opens/configures SQLite; it does not initialize or migrate the schema. Tests creating their own database must initialize it explicitly.
- **Settings migrations are separate.** The JSON settings migration versions in `settings-service.ts` are independent of SQLite's `SCHEMA_VERSION`.
- **Index every foreign-key column that a cascade must search.** Migration v61 (`index-cascade-foreign-keys`) added the missing ones on `search_fragments`, `session_progress_bars` and the memory `source_*` columns; workspace/session deletion otherwise scans those tables. Keep the fresh-install helpers aligned.
- **Memory is migration v51** (`persistent-memory-schema`). Keep `initMemorySchema` in `src/server/db/memory-schema.ts` synchronized with fresh-install schema. `memoryMode` is a JSON setting and defaults to Hybrid for missing/invalid legacy values; it is not a SQLite column.
- **Test upgrades, not just fresh installs.** The `migrations.test.ts` suite must exercise "old DB → new DB" paths.

## WebSocket protocol

The client replaces its socket on foreground return, restored network and renewed
authentication. A 20-second connection deadline covers ticket acquisition and
handshake; generation checks discard stale tickets/events. Explicit disconnect
must prevent lifecycle events from reconnecting. Reconnect replays server events,
never user writes or uncertain deliveries.

Global `showProgressBars` defaults to true (settings migration v65). The panel
honors this preference without resetting its store or dismissing rows: MCP writes,
revisions and success expiry continue while hidden.

Session progress bars use the separate `progress:changed` ephemeral event with a
public record payload and workspace/session envelope. Persist the row before
broadcasting; never append numeric updates to chat history or overload native
`subagent:progress`. Clients hydrate on selected-session changes and reconnect,
merge server revisions, and preserve dismissal across races. Success visibility
expires at the stored completion time plus five seconds, not five seconds after
each fetch. Three rows are initially visible with bounded expandable overflow.

The four progress MCP tools share service validation across workspace stdio,
global stdio and HTTP. Internal ownership comes from the dedicated per-launch
`KOBO_PROGRESS_SESSION_TOKEN`, independent of memory modes/budgets; external
calls explicitly select an existing workspace/session. Revoke internal writers
when stopping starts, but interrupt their remaining bars only on confirmed
controller closure. Late callbacks must not affect a replacement launch or
reopen a closed database. Startup reconciles lost internal reporters while
preserving external ones. An interrupted reporter is not proof of cancelled
background work. Operational reporting never satisfies auto-loop verification.

Progress without measured counts is labelled explicitly, and the panel shows the
age of a report after two minutes without a newer one. This local clock must not
poll or mutate progress. Claude's per-launch PostToolUse advisory tracks only
observed managed progress responses, separates parent/subagent producers, and
limits reminders by action count and elapsed time. Do not infer percentages,
automatically complete bars, or block agent shutdown for missing reports.

Retain scoped activity-key fingerprints, producer sequences and dismissed rows
for retries; subsequent updates cannot resurrect a dismissed indicator or undo a
terminal state. Bound labels, steps, page size, active/retained records and update
frequency. Launch prompts instruct parent agents and their delegates to report
long-running work; restricted review/handoff launches receive only the explicit
operational-tool exception, never broader mutation permissions.

Claude streaming input is correlated by per-message UUIDs. A result can cover
several prompts through `user_message_uuids` (messages folded into one turn),
not one result per sent message. Retire only the matching yielded inputs;
locally queued or unacknowledged messages still block `turn:completed` and
input closure. UUID-less legacy results retain a conservative one-input
fallback for already yielded inputs only; a result never credits a future send.
Backpressure caps unacknowledged yielded inputs at 64, matching the SDK's result
UUID list bound. Keep the opt-in inactivity watchdog for genuinely unanswered work.

Claude SDK `task_*` messages cover agents **and** background jobs. Preserve `task_type` by task/tool identity across progress and terminal messages, which often omit it. The existing `subagent:progress` envelope also carries this lifecycle metadata for compatibility; `local_bash`, `local_workflow` and `mcp_task` must be excluded from agent cards, busy-agent counts, chat agent-name resolution and the selective stop-subagents action. Keep tracking these jobs for engine liveness and whole-session interruption. Legacy/unknown classifications and Codex agents remain supported; never classify from a description or from the agent's last tool (`Bash` can be a real agent's current action).

Parallel reviews persist `closing` after saving a successful report and before
native controller closure. Keep targeted stop available and chat disabled in this
phase; publish `ready` only after closure. Startup recovers saved closing reports
as ready/completed without restarting the reviewer. Live and GET parallel-review
status use the same compaction snapshot.

### External MCP dialogue and update checks

`start_code_review` is shared by managed workspace MCP and external HTTP/global
stdio. Its schema and snake_case-to-dialog mapping live in `shared/code-review-tools.ts`;
`code-review-mcp-service.ts` dispatches through the existing `/start-review` route,
preserving migration, lifecycle, model validation, parallel review and return guards.
Managed calls are bound to their launch workspace and denied in read-only launches;
external calls require explicit tool/workspace grants. Never retry uncertain launches
automatically. Unlike the dialog, omitted `new_session` defaults to true.

Workspace observation/review-control tools share `workspace-observation-tools.ts`
and `workspace-observation-mcp-service.ts` across managed stdio, global stdio and
HTTP. All are workspace-bound, including model/tag discovery. Inspection remains
available to read-only launches; review mutations require write capability and
explicit external grants. Review mutations target exact session IDs; preserve the
sequential route's final ID check and the parallel orchestrator's existing check.
Use engine capabilities and contextual native Vibe discovery, never duplicate model
catalogues or expose full settings. Setup start/finish receipts use `ws_events`,
with bounded run-scoped output pagination; missing completion is unknown, not success.
Record rerun attempts before agent shutdown, expose preparing, and persist
preparation failures with a null exit code. Route parallel review actions through
the workspace router so session-transfer guards apply. Native Vibe discovery uses
the UI-equivalent 90-second global stdio deadline.
Normal event retention applies; no schema change is needed.

`run_setup_script` uses the shared workspace lifecycle MCP contract and the UI's
`/run-setup-script` route. Managed calls bind to their own workspace; external keys
need explicit tool/workspace grants. Reject script/path/environment overrides and
read-only callers. The existing route stops the agent before running setup, so a
self-call can lose its response while backend execution continues after capability
revocation. Never automatically retry or restart the stopped agent.

`add_workspace_tags` / `remove_workspace_tags` apply atomic deltas through
`PATCH /api/workspaces/:id/tags`, sharing persistence and normalization with the
UI's replacement action. Keep existing tags on overflow; never implement MCP
deltas as a GET followed by PUT. Managed calls bind to their launch workspace,
external calls require tool/workspace grants, and read-only launches cannot write.
Broadcast `workspace:tags-updated` only after commit. Tag mutations do not edit
the global tag catalogue.

Workspace-bound stdio, global stdio and HTTP expose shared `create_workspace` / `diagnose_workspace_pr` definitions in `src/shared/workspace-creation-tools.ts`. Stdio forwards them to the backend. `workspace-creation-mcp-service.ts` validates inputs and dispatches through the existing workspace and PR routes in process; preserve UI validation, checkout fingerprints, lifecycle guards and rollback. Inputs use snake_case except the existing camelCase PR checkout decisions. Attachments are inline base64, bounded to the shared 10-file/50 MiB decoded limit before checkout mutations. Keep SDK HTTP/stdio limits aligned with the shared creation envelope budget. Creation and send_workspace_message envelopes with attachments get the larger base64 HTTP body budget; ordinary MCP requests remain 1 MiB. After a known PR creation failure, rollback only a checkout proven newly created, unchanged, clean (including ignored files) and unowned, under the Git repository lock; retain other checkouts and expose recovery details. Do not retry uncertain creation automatically or treat `creation_id` as an idempotency key. Restricted review/handoff launches cannot create workspaces or invoke lifecycle mutations. Shared lifecycle tools (`workspace-lifecycle-tools.ts` / `workspace-lifecycle-mcp-service.ts`) also expose archive, purge, delete, unarchive and restore through the same transports. Reject reserved/bulk/path-like IDs, require explicit purge/delete flags, and preserve warnings. Single-workspace DELETE accepts optional `confirmationBranch`, rechecked under its lifecycle guard before stopping processes; MCP always supplies it. Branch rename/resync share this guard so the confirmed branch and checkout path cannot change during teardown. Recovery uses `restore-worktree` before unarchive and never starts an agent.

`set_workspace_status` uses the shared lifecycle schema and the existing workspace
PATCH route across internal stdio, global stdio and external HTTP. Managed calls
remain bound to their launch workspace and may omit `workspace_id`; external
calls require it and the corresponding grants. Only business statuses are exposed
(`brainstorming`, `executing`, `awaiting-user`, `completed`, `idle`, `error`).
Preserve transition validation, compaction/lifecycle guards and refusal to mark
an agent-owned workspace idle. Broadcast successful changes immediately. This
tool never changes permissions, stops agents, completes tasks or enables a loop.

MCP creation and single-workspace messages share `shared/mcp-attachments.ts`
validation and inline `{name, mime_type, data_base64}` schemas. Validate before
writing, reserve keyed-message identity before uploading, and fingerprint the
original content/session plus attachment names, types and bytes (preserving old
text-only fingerprints). Delivery saves files under the target worktree using
the existing attachment service, then passes references to the engine and chat.
Clean up definitively rejected files; retain them if dispatch is uncertain.
Never expose raw server filesystem paths as attachment inputs. Group messages
remain text-only.

The global JSON setting `forceImmediateMessages` (v67, default false) bypasses
client chat queueing for new messages using confirmed immediate delivery. It
also bypasses the auto-loop next-iteration UI path; normal backend immediate
message delivery pauses a ready loop. Do not flush existing queues on toggle,
remove compaction/permission/handoff guards, or queue rejected forced sends.

`POST /api/mcp` exposes stateless Streamable HTTP discovery/dialogue tools, behind Host/Origin, network enablement and dedicated MCP credential gates. The global stdio server forwards dialogue calls through this backend so agent runtime ownership remains centralized. `workspace-message-service.ts` shares delivery with WebSocket chat.

Optional `send_workspace_message.idempotency_key` uses `mcp_message_requests` (migration v43). Reserve before dispatch, preserve fingerprints and terminal outcomes, and never automatically resend an unfinished request after restart. The user event and accepted receipt commit in one SQLite transaction; broadcast follows commit. Dispatch may precede persistence, so interrupted requests are explicitly `delivery_unknown`, not an exactly-once execution promise. The backend alone calls `reconcileMessageRequests` on startup. History retention does not delete the ledger; workspace deletion cascades it.

`workspace-message-queue-service.ts` keeps the MCP and group messages a workspace cannot receive while it is
`awaiting-user`: `queueWhileAwaitingUser` runs before `deliverWorkspaceMessage` in the three callers (keyed, unkeyed,
group) and answers `queued: true`. A group saves its waiting recipients, auto-loops included, in the receipt
transaction. Operator chat, Slack and workflow requests keep their own handling, and compaction still refuses.
Delivery is oldest first, one at a time per workspace and three workspaces per tick, on `onPendingInputsChanged` and
every 15 seconds, through the normal chat path, so every guard still applies. No expiry: the user may be away for
days, so the delivered text states when it was sent. At most 50 per workspace, text only.

- The status is not proof of an answer. Check `canReceiveQueuedMessage` (pending input, controller starting, stopping
  or closing) before and at dispatch, and wait during a quota delay, a review return or update maintenance.
- Claim with compare-and-set in `beforeDispatch`; delete the row in the transaction that persists the chat event. An
  interrupted or failed dispatch is `delivery_unknown` and is never sent again. A refusal before dispatch is retried
  four times (`attempts` survives restarts), then rejected, so one message cannot block the others.
- A keyed request stays `reserved` with a `queued` answer until its final outcome replaces it. Startup calls
  `reconcileMessageRequests` before `reconcileQueuedMessages`, and the first must skip messages still waiting.
- A message never restarts an agent in place of the user. A user or setup-script stop holds the queue
  (`holdQueuedMessages`), and so does any session that ends with an unanswered question (`clearPendingForSession`) or a
  restart of Kōbō. The confirmed start of a
  working agent releases it; reviewers and handoffs do not. Archiving rejects what waits in the same transaction.
- Every change of the queue goes through the store, which reports it after the transaction. The service broadcasts the
  global `workspace:waiting-messages` (`count`, `held`, never a text). `stores/waiting-messages.ts` counts per
  workspace and hydrates from `GET /api/workspace-messages/waiting` on reconnect; `WaitingMessagesPanel.vue` loads the
  texts from `/waiting/:workspaceId` only when opened. Operator routes only, no MCP tool.
- An auto-loop receives the message as a next-iteration instruction, unless it targets a session: it is then sent
  to that session, which pauses the loop like any direct message. A group message instead keeps the mode of its receipt
  and is rejected when the mode changed.
- `settleQueuedMessage` is the only way to give up a message: it updates the group receipt and writes the text and the
  reason in the conversation, because a sender without a key was told not to send it again.

MCP messages and question answers include optional `source: { kind: 'mcp', clientName, transport }`; keep it across live, sync, history and conversation grouping paths without changing legacy `sender` behavior. Client names are display labels, not authorization identities. Unicode HTTP labels use URI encoding with `X-Kobo-Client-Name-Encoding: uri`; stdio forwards the initialization name or `KOBO_MCP_CLIENT_NAME` override.

`update-check-service.ts` owns the single immediate/every-20-minute npm release check. It is explicitly started/stopped by the backend, coalesces route/poller calls, and broadcasts ephemeral global `kobo:update-checked` events. The client update store also refreshes at reconnect. Do not reintroduce a per-tab registry poll or automatically install updates.

The explicit `npm run test:mcp:live` / `make test-mcp-live` command requires `KOBO_LIVE_ENGINE` and `KOBO_LIVE_MODEL`, uses real credentials and disposable data, and must stay outside `make ci`. Normal CI uses deterministic transport/service tests.

Clients subscribe to individual workspace ids. The server sends `WsEvent` objects:

```ts
{ id, workspaceId, type, payload, sessionId?, createdAt }
```

Agent engines emit a normalized `AgentEvent` union, carried by `agent:event`. Common outer types include `user:message`, `task:updated`, `devserver:status`, `workspace:status`, `workspace:archived`, `workspace:unarchived`, and `sync:response`. Legacy `agent:output` rows remain supported through content migration. Keep the backend union in `services/agent/engines/types.ts` and its client mirror in `client/src/types/agent-event.ts` synchronized.

Error events may carry a stable `code`. Claude's post-result drain timeout uses
`result_drain_timeout` and its stream inactivity timeout uses `stream_idle_timeout`.
Background agents, background tools, and compaction use `subagent_stall_timeout`,
`background_task_stall_timeout`, and `compaction_stall_timeout`, respectively:
keep these notices in the chat but exclude them from `AgentErrorBanner`. The selector also
recognizes their exact legacy messages for persisted history. Other errors keep
their banners. A `session:ended` with reason `watchdog` leaves a manual workspace
`idle`, unless accompanied by a nonzero exit code. Preserve the watchdog end reason
and auto-loop's bounded recovery/backoff behavior; real engine failures remain errors.

Two emit flavors in `websocket-service.ts`:
- `emit(workspaceId, type, payload)` persists to `ws_events` for later replay via `sync:request` on reconnect
- `emitEphemeral(workspaceId, type, payload)` delivers once and never persists. Use it for lifecycle events (archive, status changes) that shouldn't replay.

## External integrations

### Graceful shutdown and development services

`serializeDevServerStarts` defaults to `true`; `maxRunningDevServers` defaults to
`0` (unlimited), added in JSON settings migration v69. The development-server
service owns FIFO admission for all UI/MCP callers. `queued` is a runtime/dev
status, not a workspace lifecycle status. Starting and running workspaces reserve
total capacity; only starting ones reserve startup capacity. Direct readiness or
completed Docker startup releases the startup slot. Confirmed stop/exit releases
total capacity; failed inspection or shutdown must not overbook it. Preserve
queue cancellation during teardown/shutdown, recovered Docker accounting and
generation checks on asynchronous callbacks. Settings changes reconsider the
queue without stopping existing servers.

Running dev-server status separates browser `url` from runtime `agentUrl`.
Docker stacks using the host socket use `KOBO_DEV_SERVER_DOCKER_HOST` for the
agent address; bundled Compose deployments map `host.docker.internal` to the
host gateway. Direct child processes keep their announced local address, even
when Kōbō itself is containerized. Never rewrite all loopback URLs or replace
the browser's SSH-tunnel link with an internal Docker hostname.

`stopDevServersOnShutdown` is a global boolean, default `true` (JSON settings
migration v66). Shutdown first rejects new dev-server starts and stops tracked
local processes/agents. Disabling the setting skips configured dev stop commands
and Compose teardown, preserving independent Docker services; manual Stop and
workspace deletion/purge remain unchanged. Status recovery uses the existing
instance-file and exact Compose-label inspection, never a duplicate startup.

`shutdownScript` follows the global/project script cascade: empty inherits,
whitespace disables. The `kobo-shutdown` lifecycle hook runs once per persisted
workspace with an existing, non-purged worktree (including archived workspaces),
after local writers stop and before optional Docker teardown. Skip unconfirmed
agent stops. Each hook has a 1-minute timeout, and the outer shutdown deadline
is 150 seconds (supervisors need at least 180 seconds). Inject `PROJECT_NAME` from
the workspace instance config, empty if unavailable, and `INSTANCE`; never guess
a Compose project. User hooks may explicitly remove Docker resources even when
automatic shutdown is disabled. Preserve hook outputs and keep SQLite open until
hooks settle. Do not run scripts on abrupt exits or claim they survive SIGKILL.

### VPS deployment tooling

`docker-compose.vps.yml` is the standalone fresh-instance example for an existing
Traefik network. It persists `/root`, mounts project paths identically on host and
container, and leaves the Docker socket opt-in. `docs/deployment-vps.md` owns the
operator walkthrough; `CONFIGURATION.md` compares all Compose topologies.

The VPS launcher `scripts/kobo-vps-entrypoint` bootstraps the dedicated home and
executes Kōbō as positive `KOBO_UID:KOBO_GID`, adding the socket's numeric group
when mounted. Keep `HOME=/root` and the existing volume for compatibility. Do not
chown existing project mounts, follow home symlinks, or resolve root bootstrap
commands through user-writable skill/tool paths. `--exec` runs operator commands
as the agent without rescanning ownership. Legacy root Compose entrypoints are
preserved by the updater and need the documented explicit migration. New installer
identity fields must not silently reconfigure old completed manifests.

The updater needs the launcher beside its script to build its compatibility layer
(including netcat/Buildx). `docs/vps-projects-and-skills.md` covers dependency/env
setup, private registry auth, SSH dev-server access, scoped cleanup, native
Claude/Codex skills and persistence. Project-specific OS packages and host inotify
changes are operator-managed; the updater does not preserve arbitrary image layers.

`scripts/kobo-install` guides a fresh installation; it does not adopt existing
unmanaged stacks. Preserve its read-only `--check`, explicit Docker-socket opt-in,
managed-file fingerprints, shared updater lock, and durable start phases. Completed
reruns must never restart containers or replace credentials. Only the updater's
image pin may differ from the managed Compose fingerprint. Interrupted starts
require diagnosis instead of automatic recreation. This tool reuses the updater's
release resolution/build helpers; no separate public image registry is assumed.

Optional GitHub App authentication uses `scripts/kobo-gh` and
`scripts/kobo-github-app-token`, mounted read-only with the user's RSA key. The
wrapper honors explicit `GH_TOKEN` / `GITHUB_TOKEN`, otherwise obtains a renewable
installation token from the private, locked cache. Keep JWTs, PEM contents and
tokens out of logs/errors. HTTPS Git uses the same wrapper via a github.com-scoped
credential helper; commit author identity is configured separately. Never bake
credentials into an image or add web settings for these host-managed secrets.

`scripts/kobo-update` is a Python 3.10+ operator tool for this layout, separate
from the backend's update notifications. Preserve explicit invocation, idle checks,
unique image tags, private backups of `/root/.config/kobo` while stopped, migration tests on a copy,
and durable failure records. The opt-in `--skip-backup` (real deployments only, refused
with `--check`/`--prepare`) creates no archive but keeps the migration test on a transient
SQLite-only copy; it records `backup_skipped=true`, leaves `backup_complete=false` and
writes recovery notes that never point to an archive. The authenticated `/api/maintenance/update` reservation
checks runtime ownership and closes agent admission synchronously before shutdown.
Track in-flight workspace creations and PR checkouts through all asynchronous
steps and rollback. Maintenance and creation admission must exclude each other
synchronously; rejecting only the final agent start is too late. Direct HTTP and
MCP creation paths share this guard.
The updater's `kobo.tar.gz` contains only Kōbō data, with paths relative to `/root`;
never archive engine homes, skills, caches or projects as part of routine updates.
Record the archive name/scope in update state. Migration checks extract regular
SQLite files and sidecars only. Recovery must preserve the original volume and
clone it before replacing only `.config/kobo` in the clone; a partial data archive
must not be described as a complete home snapshot. Old `home.tar.gz` jobs retain
their original recovery instructions.
Scheduled cron/wakeup/quota deliveries defer without consuming persisted intent;
valid pending wakeups get `retry_at=target_at` before successful reservation (only
when `retry_at` was null), so long maintenance does not expire them at boot. Keep
the requested deadline/prompt and existing retry metadata; do not revive already
stale, never-attempted wakeups. New wakeups scheduled during maintenance get the
same durable deferral marker.
Replaced timers must invalidate deferred callbacks. Legacy runtimes without this
protocol refuse automatic deployment while `--prepare` remains available. Failed
pre-stop requests release their reservation; uncertain stops must be confirmed
before restarting. A crashed updater may require the documented manual recovery. Never automatically run an old image against a
potentially migrated database or restore snapshots after new work may have run.
No deployment-specific hostname, App credentials or private source paths belong
in this script. Its deterministic tests run through `npm run test:deployment`,
`make ci` and the PR workflow; live deployment is not a CI test.
Installer/updater Compose commands explicitly select the stack's `.env` and strip
the template's Kobo/Traefik interpolation variables plus `COMPOSE_*` from a copy
of the child environment. Apply the same policy to captured and logged commands;
never mutate the parent environment or lose Docker/forge authentication settings.

**Update from the interface** (operator detail: `docs/deployment-vps.md#update-from-the-interface`; trust boundary: `SECURITY.md`):
- Three additive `scripts/kobo-update` modes (`--serve-ui-request`, `--install-ui-trigger`, `--uninstall-ui-trigger`), exclusive with `--check`/`--prepare`, taking no `--skip-backup` or version. A plain run behaves the same (messages, exit codes, files, subprocess arguments); UI behaviour hangs off `Updater.ui`, `None` on the command line. `--allow-skip-backup`/`--allow-stop-agents` (only with `--install-ui-trigger`/`--serve-ui-request`, written into `ExecStart`) are host-side opt-ins that an updater script of this version or later enforces whatever the backend answers (updates never replace the host's `bin/kobo-update`; the 2.1.46 script obeys what it is handed); the poll advertises them as `?skipBackup=0|1&stopAgents=0|1`, absent meaning not allowed (backend code `not-allowed`), and `pollUpdateTrigger` hands a request out with its options masked by the taking poll's (also the stored `stopAgents`), and a forced run re-checks `BUSY_JS` sessions (not workspaces) before stopping the container.
- Explicit invocation still holds: a timer poll never starts an update without an operator's click on the changelog page. Nothing installs updates automatically and `update-check-service` stays notification-only, with no per-tab registry poll.
- The updater polls through the existing `docker exec` + network-token channel (`/api/maintenance/update-trigger/*`), never the volume. Backend state is in memory only: poll heartbeat 180 s (`available` also while an update is in progress), pending request 180 s, unfinished status 90 min, and a poll forgets an unfinished status (the updater takes its lock before polling, so it polls only between updates). `busy` is `!isIdleForUpdate()`; `requestUpdate` checks `pending`, `in-progress`, `unavailable`, then `busy` without `stopAgents`. A terminal report with an unknown id is adopted after the restart; a late report never reopens a finished update. Phases/reasons are the fixed sets of `shared/update-trigger.ts` (no free text; unknown reasons become `unknown`); client maps use `satisfies` over those unions.
- Reports never change the outcome (a 409 or lost reply is ignored), except the accepted case in `record()`: a SIGTERM during a terminal report makes the phase `recovery-required`. Terminal reports re-`locate()` the container first (`up` recreates it). `--serve-ui-request` exits 1, before any poll, while any job's `state.json` is `recovery-required`, re-sending that report for jobs carrying `ui_request_id`; otherwise 0, silently without polling when the lock is held. `reserving` is not reported.
- `stop-agents` needs the handed-out, unfinished request id that asked for it, reserves maintenance BEFORE stopping, refuses with `conflict` if a reservation exists (it releases only one it created, unless every stop is confirmed and `isIdleForForcedUpdate` holds) and with `busy` while shutting down, creating, or with an active handoff (`hasActiveSessionHandoff`, never interrupted here). `stopAgentsForUpdate` uses the `shutdown` cause but never sets `shuttingDown` nor suspends schedulers; a parallel reviewer in `closing` with its report saved becomes `ready`/`completed`.
- The updater sets `maintenance_requested` before `stop-agents` and always sends `DELETE /update` after a refusal or lost reply; a `stop-agents` reply maps `busy` to `busy`, `conflict` to `already-running`, anything else to `unknown`. The forced run skips `idle()` only because `stop-agents` owns that check under a reservation, and stops agents only after the image is built.
- Client: one `sessionStorage` value `kobo:update-request` (`{id, version, seenAt, failingSince, clickedAt}`, missing `clickedAt` = long ago); polling only while the changelog page is mounted and visible, 5 s (30 s when unavailable and nothing tracked); an unknown request is `reconnecting` for 5 min after `seenAt` (reset when requests succeed again after failures), then `lost`, and 10 min of failing requests give `lost`; `not-started` only for a request never seen in progress with an unchanged version; a server `pending` counts as ours only within 190 s of `clickedAt`; success needs a final `complete` report or a changed version after the 5-min grace (from `seenAt`, else `clickedAt`), and a failed update whose final report reaches Kōbō is never shown as success; the version snapshot is fetched at the click and only when our status is terminal or unknown to the server, and `start()` discards status answers sent before it.
- Install is explicit, root-only and refuses unsafe scripts/directories (every ancestor up to `/` included), root-owned stacks and hosts without systemd (see the guide); it restores previous units on failure. No MCP tool, setting or schema change exists for this feature.

### Forge providers

`src/server/services/forge/` implements `ForgeProvider` for `github` (`gh`), `gitlab` (`glab`), `bitbucket-community` (`bkt`), and `none` (disables PR/MR features). `getForgeProvider(id)` resolves a provider; `resolveForge(projectPath)` first reads the explicit project setting, then classifies the `origin` URL by `github.com`, `gitlab`, or `bitbucket`, falling back to `none`. Successful remote reads are cached for five minutes. PR routes and the watcher use the resolved provider. **Kōbō ships no forge credentials**: users authenticate `gh`/`glab` themselves; Bitbucket uses the email and API token entered in Settings, passed to `bkt` and excluded from settings exports. Missing or unauthenticated CLIs disable PR/MR actions with an explanation.

### Notion (opt-in, user-provided credentials)

`notion-service.ts` spawns the official [`@notionhq/notion-mcp-server`](https://github.com/makenotion/notion-mcp-server) as a child process (`npx -y @notionhq/notion-mcp-server`) and talks to it over stdio using JSON-RPC / MCP. **Kōbō ships no Notion credentials**, so the feature only works if the user has configured their own integration token. The token is resolved in this order:

1. `NOTION_API_TOKEN` env var
2. `NOTION_TOKEN` env var
3. Direct Notion configuration in `KOBO_HOME/integrations.json`, when saved in Settings
4. Otherwise `~/.claude.json` → `mcpServers.notion.env.NOTION_TOKEN` / `NOTION_API_TOKEN` (legacy shared Claude MCP config)

The selected Claude config entry defaults to the enabled key named exactly `notion`; `global.notionMcpKey` selects another exact key. Its command/args are reused unless `NOTION_MCP_COMMAND` / `NOTION_MCP_ARGS` override them; otherwise the fallback is `npx -y @notionhq/notion-mcp-server`. Existing `OPENAPI_MCP_HEADERS` are preserved; when absent, the resolved token is used to construct them.

When adding features touching `notion-service.ts`, remember: **no token = no feature**. The rest of Kōbō must keep working if the Notion token is absent; only the explicit Notion import endpoints should fail with a clear error. Do not throw at server startup.

See the "Notion integration" section of the README for the end-user setup guide.

**Ticket groups** (operator guide: [CONFIGURATION.md](./CONFIGURATION.md#launch-a-ticket-group)). "Ticket group" is the neutral product term for an epic, project or any page linked to tickets; do not name code or UI after one team's vocabulary. `POST /api/notion/ticket-group` lists the relation properties of a page and the tickets of the selected ones (`notionGroupTicketProperties`, settings migration v81, when none are sent). `POST /api/workspaces` with `groupTickets` creates the master through the normal path, then `ticket-group-launch-service.ts` creates each sub-workspace sequentially by calling the same route in process, with `managedWorkspaceId` (parent) and `groupContext` (prompt section) passed as trusted bindings, never as body fields. It holds the update-maintenance admission for the whole batch, waits while the master's lifecycle is reserved, stops when Kōbō shuts down or the master is archived or deleted, and reports through persisted `setup:output` events. The queue is in memory only. Nothing is launched when the master's setup script fails. Auto-loop, final review and brainstorm model are validated up front, then apply to sub-workspaces, never to the master. A ticket Notion refuses to serve (rate limit, server error) fails the whole read; only missing or unshared pages count as `unreadable`. The master starts like a manual launch, exempt from `maxConcurrentAgents`; the first launch of a sub-workspace goes through `autoLoopService.queueInitialLaunch`, which waits for a slot ahead of parked loops. That queue is in memory: `initial_prompt` stays saved, a waiting workspace refuses chat messages (they would start it without its mission), and a loop whose workspace has no agent session yet starts from its saved prompt instead of resuming grooming. `startWorking: false` works for any creation: it appends `WAIT_BEFORE_WORK_PROMPT` last and is refused with `autoLoop`. It is an instruction to the agent, not an enforced permission. `groupInstructions` (only with `groupTickets`) ends the group context of every sub-workspace and of the master; the description stays shared by all. `groupFromParentBranch` (same condition, default false) gives the sub-workspaces the master's final working branch as `sourceBranch`; the trusted binding of the same name makes the route read the master's current branch under the repository lock (it can be renamed mid-launch) and start from the local ref without fetching, since origin rarely has it yet. A source branch that exists only locally is therefore normal: read it through `resolveBase`/`resolveBaseAsync`, never through a bare `origin/<source>`. Kōbō never pushes that branch: `open-pr` answers `base_not_pushed` when the forge refused and origin lacks the target, checked only after the failure because a fork's target may live upstream, and always with the forge's own error. The MCP `create_workspace` tool does not expose these fields.

**Order between tickets** (`ticket-blocker-service.ts`, migration v73 `workspaces.ticket_block`, settings migration v83 `notionBlockedByProperties`). The "blocked by" relation name differs between Notion databases: never guess it, the operator picks it among the relations pointing to the tickets' own data source. `groupTickets[].blockedBy` is validated for loops (`findTicketLoop`, shared with the form) and reaches the creation route as the trusted binding `groupBlockers`. A blocked sub-workspace is created without setup script or agent; `ticket_block` (JSON, NULL = may start) holds the tickets, the first session's effort and whether setup must run. `getAutomaticAdmissionStatus` (reason `ticket`), `launchAgent`, chat delivery and `/start` all refuse it; only `releaseWorkspace` starts it, from the watcher or from `POST /:id/start-blocked` (operator only, no MCP tool). The pr-watcher records merges from the PR *state*, not from the OPEN → MERGED transition, which is lost on restart, matches blockers by Notion page id within the project, and requires the PR base to be the waiting workspace's source branch. A release fast-forwards, or moves with `reset --keep` a branch whose reflog shows it never moved when its source was rewritten, runs setup on that code, and clears `ticket_block` at the very moment the agent starts, so a restart while preparing or queued prepares again instead of losing the launch. It holds the update-maintenance admission. `workspace:ticket-block` is a global broadcast.

### Slack integration

Operator guide: [CONFIGURATION.md → Slack integration](./CONFIGURATION.md#slack-integration). Contracts to preserve:

- Transport is Socket Mode through `@slack/socket-mode` and `@slack/web-api`; no public URL. Tokens live only under the `slack` key of `KOBO_HOME/integrations.json` (0600), never in settings or exports, and are never returned by routes. Settings hold `slackEnabled` and `slackAllowedUserIds` (settings migration v73); SQLite migration v62 owns `workspaces.slack_channel_id` and `slack_messages`, shared with `initSchema` through `initSlackSchema`. Slack must never block startup or shutdown; `stopSlack` bumps the generation and waits for in-flight start/stop work.
- Tokens, raw Slack errors and Slack file URLs never reach logs, HTTP responses, chat events or tool results. Surface fixed messages or the code-only `SlackApiError`. File downloads accept only HTTPS `*.slack.com` hosts and re-validate every redirect hop so the bearer token never leaves Slack.
- Human inbound filter: an empty member allow-list allows nobody, other users are ignored silently, and only plain messages, `file_share` and `thread_broadcast` are processed. A message is addressed by a bot mention or a reply in a tracked thread. Thread replies can arrive as `message` or `app_mention`. For an authorized thread mention lacking file details, look up the exact reply. If Slack history is unavailable, deliver the text and reserve an attachment-only follow-up for the full event. Top-level mentions use the channel message event. `(channel_id, ts)` is the single dedupe point between redeliveries. Nothing is stored for an unlinked channel.
- Explicitly authorized card bots (`slackCardBotIds`, empty by default) can deliver new top-level messages matching the workspace’s literal text filter in linked channels. An unfiltered workspace accepts decision cards. Ambiguous matches never dispatch. Route replies, questions, buttons and thread reads to the owner. Other apps’ replies in tracked threads are untrusted context, never approvals or new agent turns. Keep edits and self-events from triggering delivery. Live card reads and textual decisions use the linked channel only.
- Delivery reuses the normal chat path (`workspace-message-service`), so lifecycle, compaction and permission guards still apply. States are `queued`, `dispatching`, `delivered`, `rejected`, `unknown` and `context`. Claim a row with compare-and-set before dispatch so a message rejected meanwhile is never delivered; an interrupted dispatch becomes `unknown` and is never retried automatically. Keep the 15-second tick, 50 queued per workspace and 24-hour expiry.
- Attachments use the shared chat policy, filtered on metadata before download; a file failing three consecutive downloads is skipped and named to the agent and in one thread notice. Thread context is stored as `context`, never delivered as a message, and returned by `slack_read_thread` marked untrusted. That tool returns only `delivered`, `sent` and `context` rows, never queued, refused or uncertain inbound messages.
- Unlinking or re-linking deletes that channel's stored messages and rejects queued ones; archive keeps the link and rejects inbound messages; workspace deletion cascades. No catch-up for messages sent while Kōbō or Slack was down.
- `slack_post_message` / `slack_close_buttons` / `slack_read_thread` / `slack_read_card` (`shared/slack-tools.ts`, `slack-mcp-service.ts`) are managed, workspace-bound tools only, never in `EXTERNAL_TOOL_CATALOGUE` or global stdio, and reject `workspace_id`. Reading is open to every workspace-bound launch. Stored threads are available offline, while reading a live card requires a connection. Posting and closing buttons are allowed for writable and Plan launches and refused when the capability is `restricted` (parallel review, final review, handoff generation, review with return, any native Vibe review). A sequential Claude/Codex review without a return is not restricted; any Vibe review is (`KOBO_REVIEW_ONLY`). Agent posts neutralise `@channel`/`@here`/`@everyone` and are limited to 12000 characters. `slack_post_message` `files` (1-5 worktree-relative paths, 20 MiB each, 50 MiB total, never with buttons) are resolved with `resolvePathInside` (no `..` or symlink escape), read before the text is posted (empty files refused), then the link and thread are re-checked and the file is uploaded one by one into its thread through `SlackApi.uploadFile` (`filesUploadV2`, needs `files:write`, no retry, one 120-second deadline per file; a stop abandons the file in flight at once, so it never holds up `doStop`); files are read through one `O_NOFOLLOW` handle whose device and inode must match the path re-resolved inside the worktree after the open, at most limit + 1 bytes; a failed upload keeps the text, is never retried and returns a fixed count error carrying the posted `ts` and telling the agent not to post the text again. A close whose Slack update fails requeues exactly the clicks it rejected (still `rejected` only) in the reopen transaction. No row is stored for uploaded files. Plan posting per engine is expected, not verified live; Vibe has no Plan mode.
- Buttons (`slack_post_message` `buttons` 1-5 and `multiple`, migration v63 through `initSlackButtonsSchema`): a `block_actions` click is acked by the wrapper and handed to `handleSlackClick`, which applies the allow-list, linked-channel and stored-message checks, looks the label up by button position in the stored row (never from the payload), and stores a click row (`ts` = `<action_ts>-<user>`, `click_of` = bot message ts, text `Clicked: <label>`) that goes through the normal queue and `deliverRow`. A single-answer message is answered by compare-and-set in the same synchronous transaction as the row insert; a rejected click does not answer it. `answered_at` non-NULL means closed for both kinds: `slack_close_buttons` (`message_ts`, optional `note` of 1-150 characters after trimming and neutralisation) closes a stored button message of the calling workspace in its linked channel by one compare-and-set on `answered_at` (`Unknown Slack message` otherwise), replaces the buttons with `Answered in the thread.` or the note, awaiting Slack inside `track`: if the update fails the close is reverted by a compare-and-set that only undoes this call's own value and the call fails with `Slack request failed` so it can be retried (the click's own update stays best-effort); success returns `{ closed }`; losing to a click or an earlier close is `closed: false`, not an error. Clicks after a close are ignored silently, multiple-answer messages included; the close also rejects, in the same transaction as its compare-and-set, every `queued` click row of that message (`click_of`), so the drain can never deliver it, with no notice and no reaction; a `dispatching` or `delivered` click is left alone, and the rejected clicks stay rejected if the Slack update fails and the close is reverted. `processClick` resolves the clicker's display name (after the allow-list check, before the message look-up) so no `await` separates the open check from `recordSlackClick`. Kōbō never closes buttons on a text reply; the agent decides. The tool has the same permission rule as `slack_post_message` (writable and Plan, denied when restricted), is managed only and never in `EXTERNAL_TOOL_CATALOGUE`. Never react on a click row (hourglass, eyes, removal); multiple-answer deliveries add `eyes` to the bot message. The click header adds a `button` segment. The header count of earlier stored messages follows the `slack_read_thread` visibility rule (`delivered`, `sent`, `context`), and header values cannot contain `|` or `]`.
- Mirrored questions (migration v64 through `initSlackQuestionsSchema`, `slack-questions.ts`, `slack-question-store.ts`): the orchestrator's only hook is the `onPendingInputsChanged` listener registry, notified synchronously after every change of the primary queue or the parallel list, never awaited, listener errors swallowed. The Slack service re-evaluates on each notification and on the tick, looks only at the head of the primary session's queue, and never mirrors a tracked reviewer's item: a parallel review, the reviewer of a pending review return (`getReviewReturn`; every auto-loop final review has one), or a live launch carrying `KOBO_REVIEW_ONLY` (`hasReviewOnlyCapability`). A review without a return has no durable marker, becomes the ordinary conversation and stays mirrored. It mirrors the head per `workspaces.slack_question_mirror` (`slack-conversation`: only in the thread of the session's last Slack user message in the linked channel; `always`: that thread or a new top-level message). One row per tool call, reserved before posting, so a head is never posted twice. Question controls use `kobo_question_*` ids and never travel the chat queue (chat delivery is refused while `awaiting-user`): an allow-listed click, Submit or free-text thread reply wins a compare-and-set on `(state='open', question_index, message_ts)`; the text reply's message insert and that compare-and-set share one transaction so `(channel, ts)` stays the dedupe point. A non-last answer sets `message_ts` to NULL until `showNextSlackQuestion` stores the next message, so nothing is claimable while it is posted (a reply then takes the ordinary inbound path); the thread look-up takes the newest open row with a non-NULL `message_ts`, and a failed post of the next question closes the row. The display name is resolved before the head check, so no await separates it from the compare-and-set. The winner of the last answer alone calls `answerPendingQuestion` with `expectedToolCallId`, `sessionId`, `answers` and `selections` (selections only for multiple-choice questions, as the panel does) and a Slack source; it is never retried. Validation errors, `gone` errors and other failures close the row with their fixed notices; `gone` also replaces the controls with `No longer pending - handled in Kōbō.` after the earlier "Answered" update, and all three take back the `eyes` reaction of text answers (their deduplication rows retain the rejected or uncertain outcome). Permission requests get one notice naming the tool, never its input; secret questions get one notice; neither is answerable from Slack. Pending inputs are memory-only: at the first Slack start every unfinished row is closed and its message says Kōbō restarted; a row whose tool call is no longer the head (or whose workspace was unlinked, switched to `never`, archived or purged) is closed and its controls replaced.
- Delivered inbound messages start with `eyes`. The 15-second tick reflects workspace status on messages older than one tick, including brainstorming, compaction and waiting for input. Idle, completion, error and quota use terminal reactions. Track up to 200 rows per workspace in memory; unlink, stop and restart forget the list. Retry failed reaction changes on the next tick, starting at the first unconfirmed Slack operation. Click rows and mirrored-question answers keep their separate acknowledgement rules. See CONFIGURATION.md for the emoji mapping.
- `SlackStatus.allowListEmpty` and the in-memory `lastInbound` (time, outcome, ignore reason from `shared/slack-inbound-outcome.ts`; never an id, name, channel or text) feed the Settings diagnostic. Only events addressed to Kōbō record it: a message mentioning the bot or in a tracked thread (`classifyInbound` gives a reason only then), or a click on a Kōbō control; a stored row keeps updating its outcome through later transitions. Deciding this for a non-allowed author costs one local read, no API call and no write.
- The Socket Mode client runs with automatic reconnection off; the service reconnects immediately on a disconnect notification (at most once per `TICK_MS`) and otherwise from the tick.
- The `get_workspace` MCP tool returns the workspace's linked Slack channel id to internal and external MCP clients, like its sprint id; tokens, the allow-list and the link action are not exposed to any MCP client.
- The allow-list is an operator-level grant: a listed user drives the agent under the workspace permission mode, Bypass included. Do not add Slack-side permission escalation. One Kōbō instance per Slack app.

### Launch instructions

`src/shared/launch-instructions.ts` composes application-owned MCP discovery,
permissions, progress reporting and continuation rules for all three engines on every
fresh/resumed launch. Prefer discovering the available tool schemas to embedding
a duplicate catalogue. Keep Plan conversation-only, with three named exceptions: a
Plan launch may report progress, use the write tools of [Notes for the user and scratchpad](#notes-for-the-user-and-scratchpad),
and call `slack_post_message` and `slack_close_buttons` to answer in its linked Slack channel
(see [Slack integration](#slack-integration)); template approval cannot
expand tool permissions. Initial writable auto-loop launches seed tasks and end;
manual launches implement under the workflow policy. Preserve custom templates
and frozen migration text when changing generated guidance.

Prefer dedicated managed MCP operations and require checking their results.
Writable launches synchronize task progress and blockers during work using only
supported statuses; restricted launches must not receive task mutation guidance.
Delegation passes the objective, worktree path, constraints, permissions, test
runtime and applicable MCP/reporting rules explicitly. Keep final reporting
evidence-based and phase-aware: distinguish actual checks, delegated results,
blocked/unverified work and jobs still running. Reuse the shared progress lifecycle
instead of duplicating it or finishing ongoing work at the end of a turn.

Dev-server lifecycle guidance must cover backend/integration dependencies as well
as frontend/E2E checks. Agents and delegates inspect/reuse the managed instance,
start/stop only through its MCP tools under writable launch permissions, and
report unavailable tools/configuration or startup failures instead of bypassing
Kōbō with direct shell startup commands. Keep tool descriptions in sync.
Distinguish the agent runtime from project containers, running status from
application readiness, and interrupted reporting from terminated work. Keep
readiness probes bounded and do not suggest bypassing failed MCP authentication
or replaying an ambiguous mutation without checking its outcome.

Global `agentWorkspaceLifecycleEnabled` (settings migration v74, default false for fresh and existing installs) gates `create_workspace`, `delete_workspace`, `archive_workspace`, `unarchive_workspace`, `purge_workspace_worktree`, `restore_workspace`, `switch_workspace_branch`, `rename_workspace_branch`, `move_workspace_worktree` and `change_workspace_source_branch` for the managed (internal) MCP only. `authorizeInternalMcpTool` enforces it by tool name, after the unknown-tool and read-only/restricted checks and read per call, so the same check hides these tools from the managed listing. Turning it off takes effect at the agent's next call; turning it on takes effect at the agent's next launch or resume, because an agent reads its tool list once at session start. It never widens any other rule. External `/api/mcp` and global stdio credentials keep their own grants and are not affected, and so is any external Kōbō MCP server declared in the operator's own engine configuration: agents load it (Claude Code via `settingSources` user/project/local; Codex and Vibe are not isolated from their native configs, so assume the same), so a credential granting lifecycle tools declared there stays callable in any permission mode. Keep such credentials out of the agent OS account's configuration or restrict them to read-only tools. An agent able to run shell commands is not sandboxed from the local operator API.

Launch guidance explicitly directs agents to consult injected Kōbō
memory before targeted retrieval, and to save confirmed reusable facts through
`remember` only under the current mode/permissions. Preserve retrieval budgets,
scope selection and Hybrid proposal semantics; native provider memory is not a
replacement for this shared store.
Keep detailed workflow guidance in the application launch instructions: the
separate mode-specific memory bootstrap has a strict total retrieval budget.

The engine's `onPromptPrepared` callback supplies only its textual Kōbō prefix and
system append. Initial creation and pending initial retries opt into a single
session-scoped `user:message` with `sender: system-prompt`, displayed as Kōbō
instructions. Snapshot the orchestration context before memory is appended; never
serialize engine options, capability tokens or memory bodies into chat. This is
a prepared-launch record, not delivery confirmation. Snapshot failures must not
prevent launch. Require durable snapshot persistence before clearing the pending
initial prompt, using a compare-and-clear against the original mission. Async
preparation failures must leave that pending prompt available for retry. Historical rows remain unchanged. Handoff generation is enforced
read-only with only its managed capability-scoped report and operational progress
metadata exceptions. Claude `ExitPlanMode` is denied by default. Global `autoExitPlanMode` explicitly
permits ordinary live launches to switch to Interactive at the next exit request.
Synchronize workspace configuration, SDK mode and managed MCP/memory grants;
never revive revoked capabilities or promote restricted review/handoff sessions.
Disabling the setting does not revert an already completed permission transition.

### Agent engines

**Mistral Vibe** (`mistral-vibe/`, engine id `mistral-vibe`) uses ACP v1 through
SDK 2.16.1 and the server user's PATH-resolved `vibe-acp`. Native setup/authentication
belongs to that same user/environment, including Docker; Kōbō stores no Vibe key.
Model/thinking choices come from validated native ACP `configOptions`, including
model-specific thinking levels. `auto` omits setters; explicit launch selections
use public ACP setters and may persist native Vibe preferences. Discovery uses
child-only native environment overrides and session/new without prompts, setters,
provider requests or Kōbō MCP grants. Resolve workspace/project context server-side;
cache/coalesce only after confirmed native closure and retain failed shutdown slots.
Preflight explicit choices before mutations, then confirm mode → model → thinking
again on the actual new/load session before prompting. Static Auto catalogues are
fallbacks, never complete membership validators. Configured Auto must not acquire
an observed session-model override during resume or review return; explicit source
configuration may restore the observed source/brainstorm alias. Native review
return thinking comes from the pinned saved session, never the workspace iteration
effort. Auto-model resumes with explicit thinking defer catalogue membership to
the loaded native session because session/new defaults may use another model.
Fresh Vibe workspaces default to `interactive`;
`interactive`/`strict`/`bypass` select advertised native `ask`/`accept-edits`/
`auto-approve`. Native profiles/admin policy remain authoritative. Reject Plan,
readOnly and restricted handoff-summary launches before spawn or workspace mutations.
Manual Vibe reviews always use a fresh controlled launch, Interactive by default;
automatic final reviews are fixed Interactive. Native permissions do not enforce
filesystem read-only access: prompts forbid every modification and approvals may
pause the review. Kōbō MCP/memory grants and bootstrap remain read-only even in
Automatic memory mode. Returning/final reviewers derive this role from durable
state; no-return reviews use the private KOBO_REVIEW_ONLY launch marker.
Explicit native Plan requests still fail; only explicitly starting a native review
chooses its independent Interactive default. Ordinary saved Plan is never promoted.

No live steering, account/quota panel, managed skills or sub-agent cards/individual
stop. Queue messages until confirmed native closure, then resume; immediate sends
fail while busy. Normal task/memory/progress MCP and manual handoff destinations
remain supported. Shared memory migration v55 preserves existing facts and adds
Mistral provenance. Setup requests have 20-second initialize/30-second session
limits; prompts have no absolute deadline. Opt-in liveness uses 120 seconds
foreground silence or 30 minutes unresolved tools, paused for human input.

Native shutdown drains stdout, ends stdin and awaits actual exit and an empty
owned process group; a close ACK is insufficient. Allow 15 seconds for native EOF
cleanup before bounded signal fallback. Unconfirmed/abnormal exit retains ownership.
Do not claim arbitrary unmanaged descendant containment. Vibe 3.0.1 has passed the
real-adapter offline provider/MCP smoke on Linux; paid-provider compatibility is
still unverified. Health version detection proves executable availability only,
never authentication. See [setup](CONFIGURATION.md#mistral-vibe) and
[compatibility evidence](src/__tests__/fixtures/mistral-acp/README.md).

Three engines live under `src/server/services/agent/engines/`, implementing the `AgentEngine` contract in `types.ts`:

Global `agentWatchdogEnabled` is opt-in (false for fresh and existing installs;
settings migration v64). The orchestrator snapshots it into `StartOptions.watchdogEnabled`
on every launch/resume for all three engines. Gate stream/tool inactivity, background
stall, compaction and failed-result-drain watchdogs; retain normal completion,
manual stop, protocol/startup deadlines and confirmed-dead-process cleanup.
The toggle is first in Settings → Agents and does not reconfigure active launches.

Global `claudeAutoCompactWindow` (settings migration v82, `0` = Claude decides, else 100,000 to
1,000,000) is snapshotted into `StartOptions.autoCompactWindow` and sent as SDK inline `settings`, with
`autoCompactEnabled: true` so a user file cannot silently cancel it. Send nothing for `0`. Claude ignores
values below 100,000 without an error, so validation must refuse them.

**Claude Code** (`claude-code/`): consumes the `@anthropic-ai/claude-agent-sdk` async iterator. The SDK manages the Claude runtime; Kōbō does not launch a separate `claude` CLI command. Authentication reuses the user's Claude login or `ANTHROPIC_API_KEY`. A settled result gets a **3 s continuation grace**, then an opt-in **15 s result-drain watchdog**. Trailing metadata and child output must not cancel the parent's drain/grace. When watchdogs are enabled, silence is bounded at **2 minutes** without tools, **30 minutes** for foreground tools and background shell/workflow/MCP jobs, and **10 minutes** for agents. Compaction has an absolute **10-minute** ceiling; repeated status messages cannot extend it. Human questions/permissions pause inactivity; resolution AND SDK cancellation re-evaluate that pause. Watchdogs request abort plus SDK `query.close()`; neither is proof of closure: controller ownership is released only when `EngineProcess.closed` confirms it. Never fake closure or allow a second writer if the SDK ignores termination. End emission is idempotent and timers are cleared on termination and in `finally`.

After the continuation grace, Claude explicitly calls `query.close()`; closing
the input iterator alone can leave the SDK waiting for an idle notification after
a successful result. The opt-in 15-second drain watchdog is a failed-close backstop,
not normal cleanup. The SDK still constructs its runtime command; Kōbō's
`spawnClaudeCodeProcess` hook tracks actual child exit and forwards stderr.
`EngineProcess.closed` waits for both that exit and iterator completion because
the SDK's internal cleanup wait is bounded and can return before child exit.
Liveness must also inspect non-empty SDK content deltas (text, thinking,
input JSON, signature), not just mapped UI events: long reasoning/tool argument
generation can otherwise be killed as idle. Do not count empty deltas or neutral
metadata, or let child deltas cancel a settled parent's drain/grace.

Claude context summaries can report a smaller window than the model capacity.
Persist both in `agent_sessions.context_usage`. Reuse a confirmed capacity only
for the same workspace session, native conversation ID and effective model.
A fresh SDK reading takes precedence.

**OpenAI Codex** (`codex/`): uses the **`codex app-server` JSON-RPC protocol** (line-delimited JSON over stdio with a long-lived `codex` subprocess). The engine layers are:
- `jsonrpc/transport.ts` + `jsonrpc/peer.ts`: generic JSON-RPC 2.0 stdio peer (request correlation, notifications, server-initiated requests)
- `client.ts`: typed `AppServerClient` wrapping the peer (initialize / thread.start / thread.resume / turn.start / turn.interrupt)
- `protocol/types.ts`: hand-written subset of the Codex v2 protocol types (camelCase field names like `agentMessage`, `commandExecution`, etc.). The full canonical bindings are generated by `codex app-server generate-ts` if the protocol drifts.
- `event-mapper.ts`: translates app-server notifications (`item/started`, `item/completed`, `item/agentMessage/delta`, `turn/completed`, `thread/tokenUsage/updated`, `account/rateLimits/updated`, `error`) into Kōbō `AgentEvent` union
- `server-requests.ts`: handles server-initiated approval/elicitation requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput`, `item/permissions/requestApproval`, plus v1 legacy aliases `execCommandApproval` / `applyPatchApproval`)
- `engine.ts`: `createCodexEngine()` factory wiring everything into `AgentEngine`
- `spawn.ts`: locates the `codex` binary via `@openai/codex` dependency and spawns `codex app-server`

Auth: delegated to the `codex` CLI which reads `OPENAI_API_KEY` from env or `~/.codex/auth.json`. Kōbō ships no Codex credentials. The `@openai/codex` package (binary) is a direct dependency.

Background: the engine was migrated from `@openai/codex-sdk` (one-shot `codex exec`) to `codex app-server` in May 2026 to unlock features the SDK didn't surface (sub-agent visibility, interactive approvals, `request_user_input`, structured rate limits). The original migration plan and wire-capture notes live at `docs/superpowers/plans/2026-05-11-codex-app-server-migration.md` and `2026-05-11-codex-app-server-wire-capture.md`.

**Protocol gotchas worth remembering** (post-migration findings):

- **`experimentalApi: true` is mandatory in the `initialize` handshake.** Without it, any turn using experimental fields (most importantly `turn/start.collaborationMode`) is rejected with `-32600: requires experimentalApi capability`. See `client.ts:connect()`.
- **`collaborationMode` is sticky server-side.** Once a turn ran in `mode: 'plan'`, every subsequent turn on the same thread stays in plan until we explicitly send `mode: 'default'` again. The engine therefore always emits the field on `turn/start`, never omitting it, so a Plan → Bypass switch actually takes effect. Mapping: Kōbō `plan` → `plan`, every other Kōbō mode → `default`. Managed Codex sessions enable native foreground questions in default mode as well as Plan. Automatic-return reviews must finish without waiting for input.
- **Permission mode vs collaboration mode are independent.** Sandbox + approvalPolicy control *what the agent may do at OS level* (read-only / workspace-write, never / on-request / unless-trusted). `collaborationMode` is a separate session-level flag that gates internal Codex behaviour (notably interactive Q&A). Kōbō hides both behind a single "permission mode" selector and maps them together.
- **Sub-agents map to `collabAgentToolCall`.** Codex's analogue of Claude's Task tool is `collabAgentToolCall` (`spawnAgent` / `sendInput` / `resumeAgent` / `wait` / `closeAgent`). The mapper emits **both** a `tool:call` named `Task` (chat card) and a `subagent:progress` event (right-hand panel) per call, the same dual-emission Claude does. See `event-mapper.ts` `handleItemStarted` / `handleItemCompleted` for the `collabAgentToolCall` branch.
- **`fileChange` items carry a unified-diff blob.** The protocol shape is `{ path, kind: PatchChangeKind, diff: string }` per change; `kind` is a discriminated union, not a string. The mapper flattens the first change into a Claude-style Edit input (`{ file_path, diff, change_kind, move_path? }`) so the existing `ToolCallItem` renderer picks it up. The client parses the unified diff into `DiffLine[]` via `parseUnifiedDiff` in `inline-diff.ts`.
- **Streaming bursts trip auto-scroll.** All three engines can emit token deltas; Claude enables SDK partial messages as well. The naive `eventCount` watcher in `ActivityFeed.vue` triggered an animated `scrollToBottom(180)` per event, causing stacked animations and visible jank. Scroll requests are coalesced through `requestAnimationFrame`; preserve burst handling when changing the feed.
- **`MCP tools` need `default_tools_approval_mode: 'auto'` in `config.mcp_servers`.** Without it Codex flags every MCP tool call as needing user approval ("user cancelled MCP tool call"). Kōbō trusts every tool it spawns, so the options-builder pre-approves the namespace.

## Workspace operations

### Fresh sessions and LLM handoffs

`session-handoff-service.ts` owns manual transfers within a workspace, including
same-engine model changes. `session_handoffs` (migration v46) preserves the source,
target, request idempotency, report and operation state. Lifecycle reservations
permit only launches carrying their owner token; ordinary chat, reviews and
automatic writers remain excluded until completion or explicit cancellation.

Stop the source immediately and confirm closure before resuming its exact native
conversation for the optional report-only turn. The final destination always uses
a fresh conversation. Generation uses a scoped `submit_session_handoff` MCP tool;
the backend persists the report, publishes `.ai/handoffs/` documents and owns the
transition. Never treat this generation as auto-loop progress or settle uncertain
instructions through it. Pending instruction contents stay with the loop dispatcher.

`EngineProcess.ready`, when provided, confirms initial native session/turn
acceptance. A returned process handle alone is insufficient evidence that a
transfer started successfully. Startup reconciliation retains interrupted transfers
for an explicit retry/skip/cancel decision and never replays them automatically.
Stop cancels pending transfers, including while no engine is running. Preserve
source selection by last use after a review return; loading a historical completed
transfer must not change the user's currently selected conversation.
Failed, interrupted and cancelled transfers restore the source conversation as well
as its configuration once the engine is stopped. `agent_sessions.activation_order`
(migration v47) records starts, resumes and source restoration independently of real
start/end timestamps. Backend current-session and implicit-resume selection, and the
client's current-session helper, use this order with the legacy timestamp fallback.
Keep failed target sessions in history and do not force a historical handoff's
selection over a later conversation after reload.
Rolled-back targets have `activation_order = -1`: exclude them from default
selection and implicit resume, but retain their native id and execution history.
An explicit start/resume activates them again. Without a source conversation,
rollback clears the client selection, including stale persisted preferences,
so the next ordinary message starts a fresh conversation on the restored engine.
Pending wakeups pinned to the source move to the destination only after confirmed
startup, in the same transaction as handoff completion. Preserve their prompt and
deadline, and never rebind a wakeup belonging to another conversation.

### Review LLM and return to the original session

The current primary conversation is the running primary session, or the last activated primary session,
falling back to `max(startedAt, endedAt)` for legacy rows. Keep the session list in creation order,
and exclude `parallel-review` roles from implicit selection. Do not use the first entry to identify the current conversation: a temporary
review can return to an older session. The stale-session banner and the next
review's return target must recognize that original session, including on reload.

`StartReviewDialog.vue` uses the shared model/effort/permission catalogues. Changed
settings force a new session on both client and server. `review-service.ts`
validates before side effects. With no running primary, it waits for confirmed shutdown, then applies the
selected configuration and launches the review. Without a return request, these
settings remain the workspace defaults. Legacy requests retain their behavior.

With a running primary, manual review starts a separate `parallel-review` session
without stopping the primary or changing workspace defaults. Claude/Codex are
forced to Plan; Vibe uses native permissions with read-only Kōbō MCP grants, so
filesystem read-only access is not guaranteed. The reviewer reads the live worktree,
not a snapshot; the report must mention concurrent changes. Events, questions,
permissions, chat and subagents retain their session identity; primary selection,
auto-loop and workspace status exclude the reviewer. Parallel reviews return the report
to the captured primary by default across the UI, bulk actions and MCP. Honor an explicit
`returnToSession: false` (`return_to_session: false` over MCP). Sequential manual reviews
still require opt-in. Leave an untouched choice absent from the request. Capture the
source before model discovery and resolve the default after Git preparation.
The receiving agent waits for instructions before applying fixes.
`parallel_reviews` tracks `reviewing`, `ready`, `dispatching`, `unknown`, `blocked`,
`completed` and `interrupted`. Its GET status is under
`/api/workspaces/:id/parallel-review`; POST `stop`, `retry-return` and `cancel-return`
under that path require `{sessionId: reviewSessionId}`. Never retry an uncertain
return automatically. Restart interrupts a running reviewer and marks an in-flight
return unknown. The terminal banner's **Close** action persists locally per
workspace/review session without deleting the durable state or report. Selective
subagent stop remains primary-only and is hidden in the reviewer view; stopping
the complete reviewer is session-targeted.

For sequential reviews, the return behavior remains:

The optional `returnToSession` flag captures the exact resumable original session.
`pending_review_returns` persists its configuration and the review session id
before switching engines. The orchestrator intercepts a successful review end
(including watchdog closure without a nonzero exit), restores configuration and
resumes that exact native conversation with the reviewer's final text report.
Resume selection is scoped to the target engine; never pass a reviewer's native
conversation id to the original engine, even after cancellation or restart.
The report reassembles text deltas/final snapshots, is bounded to 24,000 characters,
and links back to the complete review session through the conversation tool.
For a manual review, the receiving agent summarizes and awaits instructions before fixes.
The durable phase tracks `reviewing`, `ready`, `dispatching`, `unknown` and `blocked`.
Client disconnect and server shutdown preserve the original session, configurations,
review prompt and completed return prompt. Startup resumes an interrupted reviewer
or a known-unsent return after admission and confirmed runtime closure. Claim the
return before dispatch; confirm it only once the engine accepts the initial input.
Claude's session initialization is insufficient: wait for a foreground acknowledgement
correlated with the initial message UUID (`EngineProcess.initialPromptAccepted`).
Codex's readiness follows the accepted `turn.start` response.
An interrupted dispatch becomes `unknown`, with explicit retry/cancel controls;
never automatically resend a possibly delivered summary. Explicit user stop cancels
the continuation. Errors retain recoverable intent and restore original settings.

`auto_loop_final_reviews` (migration v52) adds an optional final gate configured
before execution. Each pass starts a separate review session with its own
engine/model/effort/instructions: Plan for Claude Code/Codex, native Interactive
for Vibe. Kōbō grants allow only reads and scoped reports; native Vibe permissions
do not guarantee filesystem read-only access and may require human approval. Only the active reviewer capability may submit
the structured `kobo__submit_final_review` verdict. Findings become work tasks,
invalidate finalization, and return to the exact original working session for
automatic corrections under its original permissions. Repeat verification and a
fresh review until zero findings, then summarize in the source session before
completion. The source must come from the actual loop controller/ending writer, including
adoption of an already-running session; never infer it from UI selection. A
reviewer resume failure invalidates only its own native conversation, preserving
other source sessions. Confirmed capacity release wakes manual durable returns
as well as auto-loops. Preserve the loop's admission, quota, stop and stagnation safeguards;
prose alone cannot clear the gate. Persist this gate and manual review returns
across restart without allowing a second writer.
`workspace:configuration` is ephemeral and updates all four LLM settings across tabs.

### Delete confirmation

The workspace deletion dialog requires the exact `workingBranch`, not the editable
workspace title. Trim surrounding whitespace from the confirmation input, but
preserve case and the full branch name. Display the branch separately from the
input label so long values remain readable; retain the worktree/history warning.

### Attachments during creation

`CreationAttachments.vue` keeps `File[]` in the create form, with image-only
object-URL previews revoked on removal/unmount. The workspace store sends
existing JSON requests unchanged when there are no files; attachments use
multipart fields `workspace` (one JSON string) and repeated `attachments`.
The legacy `images` field is accepted too; both fields share validation limits.
`attachment-service.ts` validates before workspace/git side effects,
then saves after the worktree exists and before setup/agent launch. Images use
`image-service.ts`; documents use generated filenames in `.ai/attachments/`,
exclusive writes and the existing directory-containment helper. File ownership
is recorded immediately after exclusive open so partial writes are cleaned on
failure. Creation excludes `.ai/attachments/` from Git, and document uploads also
ensure that exclusion for existing workspaces, both through the repository's
local exclude file (see [Git exclusions](#git-exclusions)). Never use an
uploaded filename as a storage path. The initial prompt stores image references
and document names/paths for normal starts and setup retries. Documents are
copied byte-for-byte, with no PDF extraction or OCR.
Limits and supported formats live in `src/shared/attachments.ts`:
10 files, 50 MiB each, 50 MiB total; the creation route limits the body to 51 MiB.
Document validation uses supported filename extensions because browser MIME
labels can be empty or generic. A failed creation cleans its own uploaded files
from reused worktrees, preserving existing files; setup failures retain the
workspace, files and initial prompt. Attachments are not persisted in form presets.
See [creation attachments](CONFIGURATION.md#attachments-in-the-creation-description).

### Chat attachments

`POST /api/workspaces/:id/attachments` in `routes/images.ts` accepts one multipart
`attachment`, validates it with the shared `attachments.ts` policy and returns
`uid`, `kind`, `path`, `originalName`, and `reference`. It uses the same storage as
creation and a lifecycle guard against concurrent purge/delete. Document deletion
accepts only the generated filename at `DELETE /:id/attachments/:filename`; images
retain their existing retrieval/deletion endpoints. The legacy image upload also
uses the 50 MiB limit.

`use-chat-attachments.ts` owns pending upload state, draft-level limits and serial
uploads. `ChatInput.vue` transfers file ownership when sending/queuing, restores
badges on failed sends, and discards unsent files on workspace/session changes.
Late upload receipts are cleaned up using the captured original workspace id.
Never delete handed-off files when clearing a draft or changing conversations.
See [chat attachments](CONFIGURATION.md#attachments-in-workspace-chat).

### Creation request and lost connections

`POST /api/workspaces` stays open during the whole setup script, so proxies and mobile networks can cut it while the
server goes on. The route keeps each creation that sent a `creationId` in memory (`recentCreations`): progress while it
runs, then its exact response for ten minutes, served by `GET /api/workspaces/creations/:creationId` (202 while running,
404 when unknown). After a network failure, a client timeout or a 502/504, `awaitCreationOutcome` polls it and the store
handles the answer as if the first request had received it. Never send the creation again automatically: a restart of
Kōbō forgets it, and the page then asks the user to check the list (`CreationConnectionLostError`).

### Setup during PR import

Resolving a PR checkout enables `skipSetupScript` by default, but the create
form leaves this toggle editable for PR imports. `resolveCreateOverrides`
preserves that choice and the request explicitly sends false when setup is wanted.
After successful PR extraction, the server runs setup only for an explicit
`skipSetupScript: false`; an omitted field continues to skip it. Ordinary worktree
reuse outside PR import still forces setup off. Worktree ownership is unchanged.

### Change source branch

`change-source-branch-service.ts` re-targets a workspace onto a new source branch. The default path is a cherry-pick of the branch-proper commits (commits in the working branch but in **neither** the old nor the new base), inspired by the sekur `deploy-preprod-rebase.yml` workflow. The route is `POST /api/workspaces/:id/change-source-branch` and returns a discriminated status: `done | aligned | conflict | too-many | dirty`.

- **Built-in cherry-pick**: `fetchAllBranches` → `listProperCommits` → `stashPush` (if dirty + aligned) → backup branch (`kobo-backup/<branch>-<unix-ts>`) → `reset --hard origin/<new>` → cherry-pick replay → optional force-push prompt → forge PR-base update via `provider.changePrBase`. Conflicts leave the worktree in a cherry-pick state for the user/agent to resolve via `POST /:id/git/resolve-with-agent`. `GitConflictError` carries an `operation: 'rebase' | 'merge' | 'cherry-pick'` discriminator.
- **Custom bash override**: if `effective.changeSourceBranchScript` is non-empty (per-project override or global default), the script **replaces** the built-in flow. Spawned with `bash -c`, cwd = worktree, 5 min timeout, stderr captured (last 8 KB). A script reading `origin/$KOBO_OLD_BASE` is refused when origin lacks that branch: the default one would read the failed `git log` as "no commit to keep" and reset. Exit 0 → Kōbō updates the source-branch metadata; any non-zero exit → the stderr tail is propagated as a clean error. The user-facing menu item only shows when the resolved script is non-empty; clearing the effective script hides the action; the global default is the bundled Kōbō script.
- **Custom-script env vars**: `KOBO_NEW_BASE`, `KOBO_OLD_BASE`, `KOBO_WORKING_BRANCH`, `KOBO_WORKTREE_PATH`, `KOBO_PROJECT_PATH`, `KOBO_PROJECT_NAME`, `KOBO_WORKSPACE_ID`, `KOBO_WORKSPACE_NAME`, `KOBO_FORGE`, `KOBO_PR_NUMBER` (empty when no PR/MR is open). The default script lives in `settings-defaults.ts` and is seeded into `global.changeSourceBranchScript` by settings migration v33; the client reads it through `GET /api/settings/defaults` for the "Reset to Kōbō default" button. See [CONFIGURATION.md → Custom change-source-branch script](CONFIGURATION.md#custom-change-source-branch-script).

### Branch and worktree changes

`workspace-checkout-service.ts` owns switching the branch, moving the folder, renaming on origin and
putting the recorded branch back; `resync-branch` (adopt) and the local rename stay in the workspace
routes. Everything runs under `withWorkspaceLifecycleGuard`, then `withGitRepoLock`.

- Switch, restore and move refuse an attached external worktree, an archived workspace, a live agent or
  reviewer, and an active dev server (Docker instances are found by branch name). Switch and restore also
  refuse uncommitted changes, a paused Git operation, commits that belong to no branch, and a branch held
  by another worktree. Never stash, reset or force on the user's behalf.
- Switching never moves the folder, and `sourceBranch` only records the new source branch:
  `change-source-branch` is the only path that rewrites commits.
- Record every branch change through `recordWorkingBranch`: it detaches `pr_url` and invalidates the PR caches,
  otherwise the previous branch's pull request could archive the workspace when it merges. `publishCheckout`
  runs after the guard is released (the PR lookup is skipped while it is held): it attaches the OPEN pull
  request and broadcasts the global `workspace:checkout-updated`. A null lookup can be a failure, so it never
  detaches. The base of an attached PR wins as source branch.
- Renaming on origin is one atomic push with leases on both names, after the local rename, which is undone if
  the push fails. It is refused with an open PR into the branch, which the forge would close, when the
  forge CLI is unavailable, and when origin has commits missing locally. `followRenamedSource` updates the
  workspaces built on the branch once the old name is gone. Any rename, local included, is refused with an open PR from the
  branch, since it is found by branch name. Rename and adopt also refuse an active dev server.
- Adopt never records a detached `HEAD` as a branch. It finds a folder moved with `git worktree move`, never
  one recorded by another workspace, and
  renames the folder only for a real rename (old local branch gone) with no live agent.
  `resolveSiblingWorkspaceWorktreePath` keeps a folder that does not follow the branch name.
- `gitStats.currentBranch` is the branch really checked out; the Git panel shows the mismatch banner from it.
- MCP: `switch_workspace_branch`, `rename_workspace_branch`, `move_workspace_worktree`,
  `reconcile_workspace_checkout` and `change_workspace_source_branch` are lifecycle tools dispatched to these
  routes. `agentWorkspaceLifecycleEnabled` gates all but reconcile, which agents need after their own `git switch`.
- Every folder change goes through `moveConversations`: Vibe's ACP `session/load` ignores the new folder, so its
  saved conversations are moved with `session/relocate` of `vibe-app-server`. When that fails, the native id is
  cleared and `workspace:conversation-reset` warns that the next message starts a fresh conversation.

### Lifecycle hooks

`src/server/services/lifecycle-hook-service.ts` runs a user-provided bash script on three moments that previously had none: `session-ended` (from `orchestrator.onSessionEnded`, once a session is known not to be superseded), `pr-merged` (from the pr-watcher, at the `pr:merged` emit, before archive/purge) and `autoloop-disabled` (from `auto-loop-service.disable`, for **every** reason including `user-action`, unlike the cleanup script which only fires on `completed`). The session-ended hook goes through `fireSessionEndedHook`, which also covers the watchdog's dead-engine sweep (that path never reaches `onSessionEnded`), dedupes by session id so a late `session:ended` from the same engine does not fire it twice, and stands down when the stop cause is `delete` or `purge` (`stopAgentAndWait`'s third argument) because the worktree is being removed.

Each event maps to one effective-settings key (`sessionEndedScript` / `prMergedScript` / `autoLoopDisabledScript`, settings migration v55), cascading project-over-global with empty meaning inherit. Execution reuses `runScript` with `eventPrefix: 'hook:<event>'`; `runScript` gained an `extraEnv` option, merged **under** the identity variables so a hook payload can never claim a different `WORKSPACE_ID`. `runLifecycleHook` never rejects and returns `null` when there is nothing to run (no script, unknown workspace, worktree gone). The pr-watcher awaits the `pr-merged` hook before auto-purge so a deploy script does not lose its worktree mid-run. See [CONFIGURATION.md → Lifecycle hooks](CONFIGURATION.md#lifecycle-hooks).

The shared `utils/script-runner.ts` supplies `INSTANCE` and `PROJECT_NAME` to
setup, cleanup, archive and every lifecycle hook, including shutdown. Resolve
these at execution time through `utils/dev-server-instance.ts`, shared with the
dev-server service. Never inherit ambient Docker identity or invent a Compose
project name: `PROJECT_NAME` is empty when no matching instance metadata exists.
`ScriptVariablesHelp.vue` documents common and event-specific variables in both
global and project settings; keep this help and CONFIGURATION.md in sync.

### Unanswered question reminder

`src/server/services/awaiting-user-reminder-service.ts` polls every 60 s for non-archived workspaces in `awaiting-user` and, past `global.awaitingUserReminderMinutes` (settings migration v56, `0` = off, the default), broadcasts `workspace:awaiting-reminder` via `broadcastAll` — deliberately not `emitEphemeral`, since the user is by definition not watching that workspace. The client (`stores/websocket.ts`) turns it into the same browser notification + question sound pair used when the question is first asked.

`computeDueReminders` holds the interval arithmetic as a near-pure function over an injected `Map<id, {firstSeenAt, remindersSent}>`, so it is unit-tested without a timer or a DB. Two rules it encodes: a workspace that leaves `awaiting-user` is dropped from the map (answering resets the clock), and a tick that finds itself several intervals behind sends **one** reminder, not one per missed interval. State is in-memory only, like the pr-watcher's caches: a restart restarts the clock.

### Workspace templates and duplication

Workspace template presets include optional `tags`. New form captures always
store the selection (including `[]`); legacy omission preserves the current
form selection. Server reads/writes filter tags against the current global
catalogue. Catalogue updates and config imports prune saved template references
before saving settings, so removed tags cannot reappear when re-added later.
Only affected presets are rewritten; existing workspace tags are untouched.
A corrupt template file aborts catalogue cleanup without replacing that file.

`workspace-template-service.ts` persists named presets of the create form in `<KOBO_HOME>/workspace-templates.json` (same JSON pattern as `templates.json`, no SQLite migration). `sanitizePreset` keeps known keys with the right type and drops the rest, so a hand-edited file degrades to unset fields rather than errors. `presetFromWorkspace(id)` derives the same shape from an existing workspace (tasks as titles, statuses dropped); `GET /api/workspaces/:id/preset` exposes it read-only and "Duplicate" opens `/create?from=<id>` with it. On the client, `utils/workspace-preset.ts` (`capturePreset` / `applyPreset`, pure, round-trip tested) is the single bridge between the form and a preset; the create page applies the engine first and waits a tick so its engine watchers normalise model / effort / permission mode before the preset's values land. See [CONFIGURATION.md → Workspace templates and duplication](CONFIGURATION.md#workspace-templates-and-duplication).

### Onboarding tours

`src/client/src/tours/` declares one driver.js tour per zone (home, create, workspace, git-pr, settings, dashboard, notes, split, health, search, changelog) as data, one file per zone (`small.ts` groups notes, health, search and changelog) plus `registry.ts` whose order is the Help menu order: each step carries a stable id, a `data-tour` anchor, an i18n key prefix and optionally `when` (a run-time gate, `anchorPresent` from `dom.ts` for the steps whose anchor is rendered conditionally), `beforeShow` (open a tab, then the engine waits for the anchor to be visible) and `clickTarget` (the anchor `beforeShow` clicks). `composables/use-tours.ts` owns the single driver instance and the seen-state (`localStorage['kobo:tours']`, step ids per tour, marked as each step is shown so leaving mid-way only replays the rest); `migrateLegacyFlag` turns the pre-tours boolean flag into a fully seen home tour. `autoRun` shows unseen steps only, never stacks over a running tour and never navigates - it bails unless the current route is the tour's route - so the main layout and the pages arm it through `scheduleAutoRun`, which delays it past their first render and clears the timer on unmount; a run refused because another tour is running is queued and replayed in registry order, and a run refused because a dialog is open is retried once. `runTour`, used by the Help menu in the sidebar (which lists every tour with its status and can reset them all) and by the per-screen replay buttons, is the only path that navigates to the tour's route first. `waitForVisible` in `dom.ts` waits until the anchor intersects the viewport, not merely until it exists in the DOM; when an anchor never shows up the engine skips that step with a console warning and does not mark it seen, so it replays next time. `SETTINGS_GROUPS` in `tours/settings.ts` groups the Settings tabs into one step each. `tours-registry.test.ts` is a drift guard with a deliberately narrow scope: it fails when a step's anchor or `clickTarget` has no matching `data-tour` attribute in a Vue source, when an i18n key is missing in one of the five locales, when a Settings tab is not in exactly one group, or when a step id listed in its hand-maintained list of gated steps has lost its `when`. It does not detect a newly conditional anchor on its own - adding a `v-if` around an anchor means adding the step id to that list. A feature that adds a screen or a Settings tab adds its step or group; step ids are never renamed once shipped.

### Git exclusions

Kōbō never writes its own entries into a project's tracked `.gitignore`, and never removes lines from an existing one (lines added by older versions stay). `ensureKoboGitExcludes(cwd)` and `KOBO_GIT_EXCLUDE_PATTERNS` in `worktree-service.ts` are the single place: the helper appends the missing patterns to `<common git dir>/info/exclude` (shared by every worktree, never committed), is called at workspace creation (`write-conventions` step) and by `saveAttachments` once per batch, before writing, only when the batch holds a document; it never rejects (failures are logged and retried next call) and takes `withGitRepoLock` itself, so a caller must not already hold the repository lock. After its first success per repository it is memoized per process, but each later call re-reads the exclude file (no lock, no git process) and rewrites missing patterns, so hand-removed lines or a re-created repository are repaired on the next call. `excludeFromProjectGit(projectPath, absolutePath)` is the path-based variant (used for `.kobo-kept`; no-op outside the project); every writer of the exclude file takes `withGitRepoLock`. The `.gitignore` written inside `.ai/handoffs/` by `session-handoff-service.ts` is a separate local file and stays. See [CONFIGURATION.md → Files Kōbō hides from Git](CONFIGURATION.md#files-kōbō-hides-from-git).

### Worktree purge

`src/server/services/worktree-purge-service.ts` removes a workspace's worktree from disk while preserving the chat history and PR metadata. Triggered manually via `POST /api/workspaces/:id/purge-worktree` from the workspace context menu, or automatically by the pr-watcher when a PR transitions to MERGED **and** `global.autoPurgeOnPrMerged` is enabled (Settings → Worktrees toggle, settings migration v36).

Global `cascadeOnPrMerged` (settings migration v78, default true) applies a successful OPEN → MERGED automatic parent archive to its descendants. Stop active descendant agents before archiving. Run each descendant’s effective PR-merged hook in its worktree with the triggering PR’s number and URL. Wait for the hook before optional worktree purge. A busy parent or a PR closed without merging leaves descendants alone.

Sequence: stop agent + dev server + terminal → `captureRestoreData` (best-effort forge lookup for PR number / URL / merge SHA) → `archiveWorkspace` → keep step (`keepAiFolder`, below) → `removeWorktree` → `markWorktreePurged(restoreData)` → emit `workspace:worktree-purged`. Permission errors on removal (EACCES / EPERM, typically Docker-owned files in `node_modules` / `vendor`) trigger an attempt to reclaim ownership through a temporary Docker container and retry removal. If recovery fails, the UI offers manual cleanup guidance and prevention tips (Docker `USER`, default ACLs). Agent and dev-server shutdown must be confirmed before removal; shutdown failures leave the worktree in place. See [CONFIGURATION.md → Auto-purge worktree on PR merged](CONFIGURATION.md#auto-purge-worktree-on-pr-merged).

**Keeping `.ai`.** `kept-ai-service.ts` (with the pure `src/shared/kept-ai.ts`, imported by the client) moves the untracked `<worktree>/.ai` to `<worktrees folder>/.kobo-kept/<workspace id>/.ai` instead of deleting it. Global `keepAiFolderOnPurge` (default true, settings migration v75, read per purge) gates `keepAiFolder`, which runs only when the worktree folder exists. `computeKeptRoot` (via `resolveKeptAiBase` in `utils/worktree-paths.ts`) gives the location at purge time (to keep, and to find a leftover on a retry or with the setting off) and at the delete of a NON-purged workspace (to remove a leftover); the result is stored as the optional `keptAiPath` key of `worktree_purge_restore_data` (no SQL migration) whenever the kept root exists, a retry after a crash included. Reads, the restore and the delete of a PURGED workspace use that RECORDED path through `keptAiPathOf` (absolute, last segment the workspace id, parent `.kobo-kept`, no `.`/`..` segment) and `existingKeptRoot` (lstat, no link). A failed keep returns `keep-failed` with the reason in `warnings`, emits `workspace:worktree-purge-failed`, removes and marks nothing, and puts back what a partial merge moved: the workspace stays archived with its agent and dev server stopped, as for `removal-failed`. A `removal-failed` outcome (`putBackKeptRoot`, `computedKeptRootIfExists` in `kept-ai-service.ts`) puts `.ai` back only while `isMatchingWorkspaceWorktree` still holds (git usually de-registers the worktree even when deleting its folder fails): otherwise `.ai` stays in the kept root, the warning names it, and the next purge records it. When it was put back, the warning says so and tells the operator not to delete the folder by hand but to purge again. `.ai/.script-*` is not kept. The module is the only code allowed to move or delete under `.kobo-kept`, and it never follows symbolic links (`lstat`, `verbatimSymlinks`). `excludeFromProjectGit` adds `.kobo-kept` to `<common git dir>/info/exclude` when it is inside the project.

Reading: every reader of a workspace's `.ai` resolves its root through `workspaceFilesRoot` (kept root while purged with an existing copy, else `worktreePath`): `routes/documents.ts` and `GET /:id/images/file` today; use it for any new reader. `POST`/`DELETE /:id/attachments` and the legacy `POST /:id/images` / `DELETE /:id/images/:uid` answer 409 while purged, all four under `withWorkspaceLifecycleGuard` (`POST /:id/images` validates the upload first and takes it only around the write, re-checking purge inside). Non-image attachments are kept but no route serves them. Put-back: `putBackKeptAiFor` (never throws, returns warnings; same-content duplicates are dropped; on a clash the file git checked out stays and the kept one is reported as unplaced and left in the kept root, which is then not removed; at purge the live file wins and the older kept one is renamed `<name>.kept-<timestamp>`) runs just before `restoreWorktreeFromDisk` in its two callers, `worktree-restore-service.ts` (result gains `warnings`; used by the Restore route and MCP tool) and `autoRestoreManuallyRecreatedWorktrees`: both send warnings as ONE global `workspace:restore-warnings` event `{ workspaceId, workspaceName, warnings }` via `broadcastAll` (a tab subscribes only to non-archived workspaces and a purged one is archived, so a workspace-scoped event would not reach it); `workspace:worktree-restored` carries none. The client toasts it through `showRestoreWarnings` (name-prefixed, sticky, unmuted, host pane only, identical warning once per 10 s since the acting tab gets it twice); `restoreWorktreeFromDisk` stays a pure database call. A failed put-back never fails the restore and leaves the copy untracked. Delete: `deleteWorkspaceWithSideEffectsUnlocked` calls `removeKeptAiFor`: for a purged workspace (the recorded root), and for a non-purged one only AFTER its worktree removal succeeded (the computed one if it exists: a put-back leftover; when the worktree is kept, or its removal fails, nothing is removed and a warning names the leftover), usually still found after a `worktreesPath` change because the base is derived from the workspace's own worktree path, but missed when the new setting contains that path and so moves the base; a later purge merges it); failures are warnings. A `keep-failed` auto-purge is only logged by the pr-watcher (no UI), and the bulk purge action counts it as processed and lists its warning. `WorktreeKeptAiNotice.vue` shows the path in the purged banner.

**Auto-restore on manual recreation.** When the user manually recreates the worktree folder (`gh pr checkout <pr-number>` or `git worktree add <path> <branch>`), the pr-watcher detects the folder reappearing on its next 30 s tick via `autoRestoreManuallyRecreatedWorktrees()`: it iterates archived workspaces with `worktreePurgedAt`, validates the exact worktree root, repository and working branch via `isMatchingWorkspaceWorktree`, and on a match calls `restoreWorktreeFromDisk(id)` which clears `worktree_purged_at` + `worktree_purge_restore_data` + `archived_at` in one transaction, then emits `workspace:worktree-restored`. The client websocket store reuses the same handler as `workspace:archived`/`unarchived` to refresh both the active and archived workspace lists. No UI action needed.

**Restore**: `POST /api/workspaces/:id/restore-worktree` calls `worktree-restore-service.ts` to recreate the exact checkout and only then clear purge/archive metadata via `restoreWorktreeFromDisk`. Source order: surviving local branch → optional `headCommitSha` in the existing restore JSON → exact branch fetched from `origin`. No SQL migration is needed for the optional JSON key; older records remain supported. No reset, overwrite, agent/dev-server start or setup script. `workspace-lifecycle-guard.ts` excludes overlapping restore/purge/delete operations, while the existing common-Git-directory lock serializes Git mutations. The watcher shares `isMatchingWorkspaceWorktree` validation and invalidates in-flight PR checks on restoration; delayed auto-purges carry their expected archive timestamp to avoid purging a workspace restored in the meantime. The context menu and purged banner expose the action; HTTP and the existing `workspace:worktree-restored` event reconcile client lists. Discarded uncommitted/ignored files (other than a kept `.ai`) and dependencies are not recoverable.

### Workspace navigation and activity digest

On touch screens a long press on a drawer card starts the bulk selection and the card's "more" button (`WorkspaceCard.vue`, hidden in selection mode) opens the context menu; the native touch context menu stays suppressed.

`utils/workspace-sort.ts` applies the browser-persisted sort within each drawer group; fuzzy search relevance remains primary. `ActionAvailability.vue` pairs disabled controls with visible, focusable explanations derived from `utils/action-blocker.ts`.

`SplitWorkspacePage.vue` hosts two same-origin embedded clients (`?pane=1`), isolating routers, stores and terminal registries. `utils/split-workspace.ts` and the router bridge synchronize the host URL without treating that bookkeeping as a departure. Actual departures consult both panes for dirty edits, unsent drafts and all in-memory queued messages. Embedded clients suppress automatic tours and browser/audio notifications; the host owns these.

`activity-service.ts` records significant metadata from `emit` and `emitEphemeral` in `workspace_activity` (migration v41, 30-day retention). It excludes streaming data and superseded session endings. `/api/activity` exposes a paginated monotonic cursor; `stores/activity.ts` keeps browser-local visit checkpoints and protects against late responses after visibility changes. `ActivityDigest.vue` links events to workspace/session or Git context. Never advance an unread checkpoint to the head of unloaded pages.

`global.activityDigestEnabled` (settings migration v58, default true) controls the
feature from Settings → Notifications. When false, `recordActivity` skips new
journal entries; `ActivityDigest.vue` hides its entry/dialog and removes its timer
and visibility/network listeners. Wait for settings to load before starting the
tracker. Disabling invalidates in-flight activity responses without acknowledging
unread events or deleting history; re-enabling resumes from the saved checkpoint.

### Claude workflow runs

The Claude mapper emits `workflow:update` for `local_workflow` tasks in addition
to their `subagent:progress` (kept for engine liveness; workflows stay excluded
from agent cards). `workflow_progress` is untyped in the SDK: parse it tolerantly
(`shared/workflow-runs.ts`), degrade to name/status/totals, merge snapshots by
index. Paths come only from the engine's own `Workflow` tool result
(`tool_use_result`), never from a request. `event-router` hands the update to
`workflow-run-service.ts`, which upserts one row per `(session, tool call)` and
broadcasts the public run as the ephemeral `workflow:run`; nothing reaches
`ws_events`. A resumed run reuses the Claude run id with a new task id, so rows
link through `resumed_from_id`, and the run summary `<session>/workflows/<runId>.json`
is rewritten by each run: a result whose `taskId` differs is reported superseded.
Controller closure (same closed-database guard as progress bars) and startup turn
`running` rows into `interrupted`; a terminal row never goes back to running.

Operator routes live in `routes/workflow-runs.ts` under `/api/workspaces/:id/workflow-runs`.
Files (`workflow-run-files.ts`) must resolve inside `CLAUDE_CONFIG_DIR` (default
`~/.claude`) through `resolvePathInside`; agent ids must be in the stored snapshot;
scripts, summaries and transcript pages are size-bounded. Stop goes through
`Query.stopTask` of the live controller of the run's own session; without one the
run is marked interrupted. Resume and edited-script runs are chat requests to the
run's session through `deliverWorkspaceMessage` (all chat guards apply, a ready
auto-loop pauses); the edited script is written with `wx` next to the original,
after a sha256 check, and removed again when delivery is definitively refused
(kept when dispatch is uncertain, code `delivery_unknown`). Only one relaunch per
`(session, run id)`: `reserveWorkflowRelaunch` refuses with `run_already_active`
while a row with that run id runs or another request is pending (until the new run
reports its run id, the session closes, or three minutes pass). Launch results are
accepted only for tool ids of a `Workflow` call, since parallel results share one
`tool_use_result`. A symlinked `CLAUDE_CONFIG_DIR` accepts paths recorded through
the link or the real location. Resume after the engine process exited replays finished
agent calls from cache when the session has Read access to the script path.

Client: `stores/workflow-runs.ts` holds the selected workspace's runs (hydrated by
`MainLayout` on selection and by `refreshLiveState` on reconnect, merged from
`workflow:run`, stale responses dropped by generation; no polling).
`WorkflowRunsPanel.vue` sits in the sub-agents tab, which stays visible while the
workspace has runs. Resume and edited-script runs confirm first when the auto-loop
is ready (`use-workflow-request.ts`). The `Workflow` chat line shows the run name
(or `export const meta` name) and live status, never the script source.

### Pinned conversation blocks

Operator-only `/api/pinned-messages` stores immutable snapshots of displayed
user/agent blocks in SQLite (migration v57). Capture reads persisted events on
the backend, checks workspace/session ownership and bounds input and snapshot
size; never accept client-supplied conversation content as the source. List
responses contain lightweight metadata only; load snapshot content on demand.
Reuse the existing event folding, card rendering and session/history-focus
navigation. Pin identities must survive older-history prepends and remain scoped
to their workspace and session. History focus loads consecutive pages from recent
events through the target; merge them without discarding live output or creating
duplicates. Retain explicitly loaded history while reading and restore live
cache bounds on view changes. Keep loading/error and stale-request protection
in the shared client store, with global `pins:changed` invalidation (workspace ID
only, including archived/unsubscribed workspaces) and reconnect refresh. Saved
copies disable current-session diff/document/subagent navigation and name lookup;
keep inline expansion, ordinary links and image viewing available.

Archive/worktree purge preserves pins; explicit workspace/session deletion
cascades them. Retention deletes source events independently, leaving the saved
copy readable. Do not change retention rules or retain entire sessions for a pin.
Pins are bookmarks, not agent memory. The HTTP routes stay operator-only; agents pin
messages of their own conversation through the managed `pin_message` tool
(`pinned_messages.pinned_by = 'agent'`, at most 50 per workspace) and can only remove
pins made by agents.

### Notes for the user and scratchpad

Operator guide: [CONFIGURATION.md](./CONFIGURATION.md#notes-and-scratchpad). The twelve
tools of `shared/user-content-tools.ts` (notes, pins, scratchpad) are managed and
workspace-bound only, never in `EXTERNAL_TOOL_CATALOGUE` or global stdio: workspace and
session always come from the launch capability. `userFacingWriteTools` in
`internal-mcp-capability-service.ts` allows their writes in Plan, like the Slack ones, and
refuses them to restricted launches. `USER_CONTENT_PROMPT` and the read-only sentence of
`launch-instructions.ts` must both name this exception, otherwise Plan agents wait for an
approval that never comes. Claude's `canUseTool` lets them through in Interactive too, except
`create_share_link`: an approval would leave an absent user without the note.

- An agent changes or deletes only notes and files saved from its own workspace; every
  agent reads every scratchpad file, as untrusted data. The user cannot rewrite an agent's note.
- An updated note is unread again. `updated_at` always increases, so it also identifies a version: "Mark all as
  read" sends the latest one on screen, and marking one note sends the version shown (`seen`, 409 when it changed).
- A pin made by an agent covers one message. It never stands for the user's pin of a larger block.
- Scratchpad contents are stored one file per version (`<id>.<updated_at in ms>`): write the new version, commit the
  row, then remove the old one. Never overwrite a stored version. After reading a worktree file, check that the
  launch is still active before saving (`assertActive`), as `slack_post_message` does before posting.
- `notes:changed` carries `note` only when an agent leaves or changes one. The client
  notifies for `important` only, under the question settings and the workspace mute choices.
- Worktree files are read through `utils/worktree-file.ts`, shared with Slack uploads (no
  `..` or symlink escape). Keep the size and total limits of `shared/scratchpad.ts`.
- A share token is returned once and stored as a sha256. One link per file; replacing the
  file keeps the link. `/api/share/:token` is the only scratchpad route exempt from operator
  authentication (GET and HEAD only). Serve contents with the sandbox CSP and `nosniff`, HTML and SVG
  as plain text. Agents share through `create_share_link`: files and notes of their own workspace,
  1, 7 or 30 days, never without a limit; a note is copied to the scratchpad first. The PWA denylist must keep `/api/`, or the
  installed app would answer for a share link.

### Workspace attention indicators

`src/client/src/utils/workspace-attention.ts` derives a small set of badges (CI failure, changes-requested) from the PR snapshot + git stats stored on each workspace. `WorkspaceAttentionLabels.vue` renders them inline on the workspace cards in the left drawer. The derivation is a pure function, easy to unit-test and free of IO. Drawer cards therefore stay reactive to whatever the pr-watcher / bulk-info refresh writes back into the store.

### CI durations

`PrCiCheck` and the job-logs route carry optional `startedAt` / `completedAt` ISO strings (job and each step), read from data already fetched (`statusCheckRollup`, `glab ci get`, GitHub's job API); no extra forge request. `ciDate` (`shared/ci-job-logs.ts`) keeps a string only if it parses and is after 1999, so the CLI's `0001-01-01T00:00:00Z` "not set" becomes null; Bitbucket has no start/end data and leaves them unset. The pr-watcher compares only the rollup, so dates cause no event, notification or sound.

`client/src/utils/ci-duration.ts` computes durations in the browser: finished = both dates, running = start without end and a status that is not `completed` or waiting, anything else shows nothing; never negative. The PR total is wall-clock (`ciSpanMs`), not the sum of jobs. `useTickingNow` is a local one-second clock that exists only while something runs and the tab is visible, and makes no request; the dialog's own 10-second refresh brings the end dates.

### Per-workspace notification muting

`src/shared/workspace-notifications.ts` owns the type, default and normaliser (`normalizeWorkspaceNotificationPrefs` keeps known keys whose value is exactly `true`), plus the pure rules `allowsBrowser` / `allowsSound` / `allowsToast` / `showsDrawerSignals`; do not duplicate them. `PUT /api/workspaces/:id/notification-prefs` requires the five booleans (400 otherwise, unknown keys ignored), does not bump `updated_at`, works on archived workspaces, takes no lifecycle guard and is exempt from the session-transfer guard. After commit, and only when the stored value changed, it calls `broadcastAll('workspace:notification-prefs', { workspaceId, prefs })`, not `emitEphemeral`, which reaches only subscribed sockets: every tab and device, archived workspaces included, must update. A failed broadcast is logged and does not fail the save.

Operator routes only: no MCP tool changes it. Read-only exposure only: the results of `get_workspace`, `create_workspace` (when it creates), `archive_workspace`, `unarchive_workspace`, `restore_workspace`, `purge_workspace_worktree` and `set_workspace_status` carry the route's workspace JSON, so they include `notificationPrefs`, like `slackChannelId`. `list_workspaces`, the tag tools and the sprint tools do not.

Enforcement is client-side, after the global settings (a channel off globally stays off). `notify()` takes `{ question: true }` from question, permission, `workspace:awaiting-reminder` and `autoloop:disabled` with reason `awaiting-clarification` (so `keepQuestions` keeps the sound of all four, but only the reminder has a toast); every workspace toast of `stores/websocket.ts` goes through `toastAllowed()`; `chat:rejected` is never muted. `keepQuestions` restores sound (and the reminder toast) only, never the browser notification or drawer signals. Missing prefs mean not muted. `muteDrawer` changes `needsAttention`, `running` and `idle` together so every status lands in exactly one group; `getDrawerAttentionReasons` serves the drawer, while the Dashboard and `getAttentionReasons` keep the true state. Mute never touches `has_unread`, attention derivation, the activity digest or Slack, and `presetFromWorkspace` does not copy it.

`setNotificationPrefs` in `stores/workspace.ts` is optimistic and serialised per workspace with coalescing: never two PUTs in flight for one workspace, `workspace:notification-prefs` events only refresh the confirmed value while a save is pending, and refetches keep the local value. Bulk mute/restore is a client-side sequential loop in `WorkspaceBulkActions.vue`, keeping each `keepQuestions`.

`initWorkspaceNotificationPrefsSchema` stays the single helper, called by `initSchema` after the Slack helpers (column order) and by migration v65; never put the column in `CREATE TABLE workspaces`. The in-flight save record is module-level, one per workspace id; every save starts from the store's current value, never from a component's displayed copy, and no row-replacement site needs a wrapper: while at least one save is pending, the store keeps one synchronous subscription to its own state (per store instance, registered with the first pending record and stopped with the last) that re-applies the pending value to the rows of both lists after any mutation. The runner releases the record before its rollback or final write. `WorkspaceNotificationsDialog.vue` does not close blindly when its workspace leaves the active list: it checks the archived list first (`closeIfGone`), so an archive from another tab or an agent does not close it.

### Group workspace messages

`workspace-group-message-service.ts` owns durable group receipts and a server-wide queue capped at three simultaneous delivery attempts. `/api/workspace-messages` creates a batch (202); `/:id` reads its receipt. Requests contain explicit unique workspace IDs, one content body and a stable request ID. A repeated ID is observation only; different content/recipients/source conflicts. Tags/status filters are preview helpers (OR within each group, AND across groups); archived/purged workspaces cannot receive messages. The optional `devServerRunning` preview filter (`dev_server_running` in MCP) requires exact dev-server status `running` and intersects tags/statuses. The dialog prefers the live dev-server store status over the workspace snapshot. Both UI tag filters union the global settings catalogue with assigned tags via `collectTags`; unused catalogue tags have count zero. Wait for settings and archived workspaces to load before pruning a remembered sidebar selection.

Snapshot each target and its delivery mode before scheduling: auto-loop uses `next_iteration`, other workspaces normal chat. Preserve common lifecycle, human-input and compaction guards; a mode change rejects instead of silently changing behavior. For an existing controller, run `beforeDispatch` after its startup promise settles and immediately before engine delivery, so a mode change during startup is still rejected. Receipt completion means accepted/queued, not an agent reply. Persist chat event and accepted outcome transactionally; failed notification cannot undo acceptance. Startup marks pending targets `not_sent` and in-flight ones `unknown`, never replays them. Shutdown stops scheduling before draining active attempts and closing SQLite. Migration v53 and fresh schema share `initWorkspaceMessageBatchSchema`. The dialog stores its immutable request in per-tab sessionStorage for reload recovery and never POSTs automatically on reload. Keep all MCP transports on the same backend owner, launch read-only restrictions and own-workspace exclusion.

The drawer's bulk actions menu also opens the dialog from the multi-selection: `WorkspaceList.vue` passes the selected workspaces that `canReceiveGroupMessage` accepts (`utils/group-message-recipients.ts`: not archived, not purged) with a selection scope label and bumps `resetKey`, which clears the dialog's exclusions and filters so every recipient starts ticked. The entry is disabled with an explanation when none can receive. The megaphone path and reload recovery are unchanged. Documented differences from the megaphone path: the scope label is hidden while a receipt is shown (megaphone included); ticks and filters are reset when switching between a selection opening and a megaphone opening, the draft is kept; the selection is left as it is. Opened from a selection while an earlier message is displayed (finished receipt not dismissed, or unfinished send), the dialog shows that message with the `groupMessage.selectionPending` note and uses the selection once it is dismissed or finished; nothing is sent or replaced meanwhile.

### Bulk workspace info refresh

`GET /api/workspaces/info` returns `{ workspaces, prSnapshots, gitStats }` in one shot. The client polls this endpoint every 15 s so every non-archived workspace stays ≤ 15 s fresh without a per-card stats request. The poll is skipped while the browser tab is hidden and fires once immediately when the tab becomes visible again. The server-side pr-watcher feeds the same caches (`lastKnownGitStats` map, PR snapshots) so the work is shared between the polling client and the watchdog loop.

### File editing in the diff viewer

The Git panel opens the viewer through **Changes**. Below 1024px, full-width
panels share bottom navigation; keep Monaco mounted while a panel hides it so
unsaved edits and comment inputs survive. Desktop panel preferences must not be
rewritten by mobile navigation. Display settings cannot change the comparison
while edits are dirty. Review overlays follow the modified editor's geometry and
Monaco view-zone positions, including collapsed code and the last line; size
placeholders from the rendered comment content rather than fixed line counts.

The diff defaults to inline view. Busy workspace status or known live controller disables
Edit with an explanatory tooltip, and updates Monaco to read-only without discarding
the current buffer. Historical commit comparisons remain read-only. Unpushed mode
lists local commits plus working-tree changes (including non-ignored untracked files)
against the branch remote ref, falling back to the source branch before the first push.
The list and file-content routes must use the same baseline semantics; failed Git
reads must not be reported as an empty, clean diff.

The right panel of `DiffViewer.vue` is editable when the workspace agent is stopped and the file is not in `deleted` status. `Ctrl/Cmd+S` or the explicit Save button persists the file via `POST /api/workspaces/:id/save-file`, sending `{ path, content, baseSha }` where `baseSha` is the sha256 captured at `GET /diff-file` time. The route refuses with **412 Precondition Failed** + `{ currentSha }` if the on-disk content has changed; the client shows a Reload / Keep mine dialog. Worktree-traversal guards (including parent-symlink escapes) and a 1 MB size cap live in `file-editor-service.ts`. Changing files in the tree while dirty pops an "Unsaved changes" prompt.

## Code conventions

**Service layer** throws descriptive errors; the route layer catches and maps to HTTP status codes. Error messages follow the pattern `` `Workspace '${id}' not found` `` / `` `... is already archived` ``.

**Route layer** is thin: always wrap the handler body in `try / catch` and return `c.json({ error: message }, status)`. Match the existing shape in `src/server/routes/workspaces.ts`.

**Best-effort failures** may be logged and swallowed for non-critical side effects such as lifecycle-hook reporting. Process shutdown is a precondition for destructive operations: use `stopAgentAndWait` with `assertAgentStopped`, propagate dev-server shutdown failures, and retain the worktree when shutdown is unconfirmed. See [Audit remediation contracts](#audit-remediation-contracts-september-2026).

**Route ordering matters** in Hono. Static paths (`GET /archived`) MUST be declared **before** dynamic segments (`GET /:id`) or the dynamic segment captures them. There's a regression test locking this invariant in `src/__tests__/routes-workspaces.test.ts`.

**File size**: prefer focused files. `workspaces.ts` (routes), `SettingsPage.vue` and `orchestrator.ts` are the largest files; don't grow them further without a clear reason. If a file approaches unwieldy, surface it as a concern rather than silently splitting it.

**Dependencies**: root `package.json` covers backend + tests. `src/client/package.json` is a separate npm tree. Install both.

## Internationalization (i18n)

The frontend uses `vue-i18n` with 5 supported locales: English (`en`), French (`fr`), German (`de`), Spanish (`es`), Italian (`it`). Translation files live in `src/client/src/i18n/`; the dependency version is declared in `src/client/package.json`.

**Mandatory rules for all frontend code:**

- **NEVER hardcode user-visible text** in Vue templates or scripts. Always use `$t('key')` in templates and `t('key')` in `<script setup>` (via `const { t } = useI18n()`).
- When adding or modifying a text, **update ALL 5 locale files** (`en.ts`, `fr.ts`, `de.ts`, `es.ts`, `it.ts`) with the corresponding translation.
- Keys follow the pattern `'component.label'` (e.g. `'git.push'`, `'settings.title'`, `'common.save'`). Use the existing key structure as reference.
- Keep technical terms in English across all locales when that's the industry convention (Git, PR, Push, Diff, Commit, Branch, Tokens, etc.).
- Placeholders like `{count}`, `{n}`, `{query}` must remain intact in all translations.
- The language selector is in the Settings page (Global tab). The locale is auto-detected from the browser on first visit and persisted in `localStorage('kobo:locale')`.

## Testing discipline

- **TDD for backend**: write the failing test, confirm it fails for the right reason, implement minimally, confirm it passes, commit. One commit per logical unit. See `src/__tests__/workspace-service.test.ts` for the setup pattern: `resetDb()` creates a fresh database in a temporary directory, initializes its schema, and closes/removes it after each test.
- **Route tests** use `vi.mock()` on service modules before imports (see `src/__tests__/routes-workspaces.test.ts`). Keep mocks complete; missing exports cause obscure failures.
- **Frontend tests** cover Pinia stores, pure utilities, composables, and selected Vue components (for example `ActivityFeed`, `TurnCard`, and `WorkspaceCard`). Run with `cd src/client && npm test`; use Vue Test Utils and the existing `happy-dom` setup for component regressions. Run `cd src/client && npm run type-check` for Vue/TypeScript checking, and use manual smoke tests for browser behavior that the DOM test environment cannot exercise.
- **`beforeEach(() => vi.clearAllMocks())`** is the convention for all route test files.

## Git workflow

- Feature branches live under `.worktrees/<name>` (git worktrees, not checkout switching). The directory is gitignored.
- Branches named `feature/<slug>` target `develop`. `develop` merges to `main` for releases.
- This project uses the **superpowers** skills workflow: brainstorming → writing-plans → subagent-driven-development → finishing-a-development-branch. Specs land in `docs/superpowers/specs/`, plans in `docs/superpowers/plans/`. Both directories are gitignored for new files going forward.
- NEVER `git push --force` without explicit user consent. Always prefer `--force-with-lease` over `--force` when rewriting pushed branches.

### Commit rules (mirrors `DEFAULT_GIT_CONVENTIONS` in `src/server/services/settings-service.ts`)

These rules are the source of truth and are also written to `.ai/.git-conventions.md` inside every workspace that the agent creates. Follow them when committing on this repository too.

**Commits**
- Use Conventional Commits: `type(scope): subject`
- Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`
- Subject: imperative mood, lowercase, no trailing period, max 72 chars
- Body: wrap at 72 chars, explain *why* not *what*
- Reference issues with `Refs #123` or `Closes #123`
- Add a `Co-Authored-By:` trailer for an LLM only when it materially contributed to the code included in that commit. Do not add one automatically when the LLM did not contribute to the code.

**Branches**
- Feature: `feature/<short-kebab-case>`
- Fix: `fix/<short-kebab-case>`
- Never commit directly to `main`/`master`/`develop`

**Workflow**
- Rebase on the source branch before opening a PR; do not merge it in
- Keep commits atomic and self-contained (each compiles and passes tests)
- Squash fixup commits before pushing
- Never force-push to shared branches

**Safety**
- Never run destructive commands (`reset --hard`, `push --force`, `clean -fd`) without explicit user confirmation
- Never skip hooks (`--no-verify`) unless the user explicitly asks
- Always inspect `git status` and `git diff` before staging

## Human language

The human user of this repository prefers French for conversational exchanges. Code, tests, commit messages, and documentation (including this file) remain in English for toolchain compatibility, but chat responses should be in French unless the user switches.

## Design System

Always read `DESIGN.md` (repo root) before making any visual or UI decisions. Every
font choice, color, spacing value, and aesthetic decision is defined there. The CSS
variables in `src/client/src/css/design-tokens.scss` are the runtime source of truth
for the values documented in `DESIGN.md`; never hardcode hex colors or spacing
literals in components.

Aesthetic direction: **Brutally Minimal × Industrial** (Linear / Anthropic Console
reference). Dark-native, monochrome, single indigo accent (`--kobo-accent` /
`#6c63ff`) used sparingly. No purple gradients, no decorative illustrations, no
bubble-pill shapes, no spring physics. Geist + Geist Mono for technical values.

When reviewing or writing UI code, flag any deviation from `DESIGN.md`. Do not
deviate from the documented system without explicit user approval.

## What NOT to do

- Don't drop-and-recreate the database to apply schema changes. The project is in production, so every schema change ships as a migration that preserves data (see [Database migrations](#database-migrations)).
- Don't edit or reorder migration blocks that have already shipped. Migrations are append-only; fixes go in new migrations.
- Archive and unarchive use direct actions. When archiving or deleting a parent, let the operator choose whether to include its descendants. Deletion requires explicit confirmation.
- Don't introduce ORMs, query builders, or schema validation libraries; the project is small enough for raw prepared statements and hand-written mappers.
- Don't break the single-source-of-truth of `CLAUDE.md` → `AGENTS.md` symlink. Edit `AGENTS.md`; `CLAUDE.md` follows automatically.
- Don't swallow failed or timed-out shutdowns before deleting, purging, or replacing a worktree. Only non-critical best-effort side effects may fail without blocking the primary operation.
- Don't hardcode user-visible text in the frontend. Every string must go through `$t()` / `t()` with keys in all 5 locale files. See [Internationalization (i18n)](#internationalization-i18n).
- Don't hardcode hex colors, spacing literals, or font names in components. Use the CSS variables from `src/client/src/css/design-tokens.scss` and the patterns in `DESIGN.md`. See [Design System](#design-system).


## Audit remediation contracts (September 2026)

- `stopAgentAndWait` returns `stopped | not-running | timeout | failed`. Destructive callers must pass its result through `assertAgentStopped`. A timeout or failure retains the same controller in `stopping` until actual stop completion; it never authorizes a replacement or worktree removal. Pending replacements remain cancellable and are finalized as `killed` when stopped before starting. Dev-server shutdown retains ownership of the entire process group until no live member remains, including when the shell exits first; process inspection failures propagate to destructive callers. A successful custom stop can override a failed generic Docker shutdown only after an independent successful query confirms no running containers with the exact project label.
- Acquire `withWorkspaceLifecycleGuard` before `withGitRepoLock`. Agent/dev-server starts check lifecycle ownership centrally. Wakeups and cron defer while busy; auto-loop waiters are reconsidered on guard release and confirmed capacity release. A user stop persistently disables auto-loop, including while waiting for capacity without a controller. Internal stops explicitly pass `replacement`, `setup`, `archive` or `shutdown` to preserve that intent; delete and purge retain their dedicated causes.
- Quota-backoff `arm` receives the authoritative next `retryCount` from the orchestrator. Persist that value directly; consuming the preceding timer row must not reset the retry sequence.
- A quota retry with a residual controller awaits a confirmed technical stop before starting another iteration. Persist recovery before that await and retain its attempt count if the stop remains unconfirmed. Shutdown suspends quota, wakeup and cron timers without consuming their rows; late arms stay persisted but do not deliver until boot restores the schedulers. Automatic continuations also check shutdown when deferred lifecycle callbacks run, preserving auto-loop intent instead of treating a refused start as an error.
- Codex uses a 120-second stream-idle deadline and a bounded 30-minute deadline while normalized foreground tool calls remain unresolved. Synthetic `TodoWrite` calls emitted for completed plans must have matching results so they do not keep the tool deadline active. Human-input pauses remain independent of the tool timeout.
- Codex explicit stop confirms `exit` after each escalation, including `SIGKILL`; an unconfirmed exit rejects the stop instead of authorizing destructive follow-up. Exit listeners and deadlines are removed when that wait settles.
- Conversation loading indicators follow outstanding session/history/sync requests only while no content is available. Background refreshes must preserve the displayed conversation, component state and reading position, including feeds containing only user messages.
- PR diagnosis fingerprints are asynchronous and include binary staged/unstaged diffs and untracked file contents (symlink targets, not their destinations). Untracked nested Git repositories are fingerprinted recursively, including HEAD and index changes; ignored files and Git internals are excluded. Await them at every callsite. Workspace matching always includes normalized project identity.
- Daily DB backups are checked at startup and hourly, with the existing 24-hour minimum age and retention. Stop the scheduler and await its active backup before closing SQLite.

## Public-use defaults and release checks

Fresh installs use the `standard` skill suite, model `auto`, Plan permissions, manual commit/push/publish workflow preferences, two unattended slots, and disabled optional integrations/audio. Do not rewrite custom settings while updating shipped defaults. Historical migrations must keep their original semantic defaults; shipped prompt constants needed by old migrations are frozen in `legacy-public-prompts.ts`.

Settings migration v59 updates only exact known shipped prompts, v60 marks existing installs onboarded, v61 maps retired sounds to the original neutral asset, and v62 preserves the legacy workflow policy. SQLite v48 snapshots workspace policies; v49 separates wakeup `retry_at` from the original `target_at`. Never mutate a wakeup deadline just to wait for capacity. Admission status shares the existing gate; manual starts remain exempt while their controllers count against unattended capacity.

Workflow preferences do not replace engine permissions. Never promote Plan to Bypass because of grooming, auto-loop or an `ExitPlanMode` tool event. Global/project policy edits apply to future workspace snapshots. Explicit narrower user constraints always prevail.

Notion/Sentry direct configurations live in `KOBO_HOME/integrations.json`, atomically written with mode 0600, separate from settings exports. Legacy Claude configuration remains a fallback. Read APIs return configured status only; never include raw MCP errors, command arguments or stderr in public responses/logs. Do not execute provider connection checks at UI mount.

Users import their own notification sounds through `custom-sound-service.ts` into `<KOBO_HOME>/sounds/`, referenced in settings as `custom:<id>`. Identifiers are generated server-side; an uploaded filename is a display label and never a path. `normalizePublicNotificationSound` keeps a well-formed reference on its shape alone, because settings migrations run before the catalogue is readable. A reference whose file is gone must fall back to `neutral.wav` rather than fail, so deletion never needs to inspect the eleven sound settings.

`make audit`, CI and the release workflow run `scripts/audit-check.mjs` on the three trees: `npm audit`, failing on any high or critical advisory except those in its `ALLOWED` map. An entry needs the advisory id, the reason, and a check that the package is absent from the published server's runtime dependencies; remove it as soon as the script reports the advisory is no longer present.

`npm run test:package` after build installs the actual tarball in a disposable home and checks native dependencies, real PWA assets and HTTP/stdio MCP. `npm run security:scan` requires Gitleaks 8.30.1 and scans all local refs plus current nonignored source with redacted output. Public docs use a narrow `.gitignore` allowlist; internal plans and captures remain excluded. Read `docs/release/public-opening-checklist.md` before releasing; CI configuration alone is not platform validation evidence.


## Sprint catalogue and workspace assignment

Global `sprintsEnabled` defaults to true (settings v80). Disabling it hides sprint controls and suspends the HTTP and MCP operations. Preserve the catalogue, assignments and credential grants. The `settings:sprints` event updates active tabs and reconnect refreshes the setting.

Sprint membership is optional and exclusive (`workspaces.sprint_id`); archive and worktree purge preserve it. Migration v59 introduces the indexed foreign key with `ON DELETE SET NULL`. Sprint deletion and assignment use the workspace lifecycle guard and broadcast global ephemeral `sprint:changed` / `workspace:sprint-updated` notifications after the database change; reconnecting clients hydrate the catalogue and workspace list again.

Use `sprint-service.ts` for HTTP and MCP. Workspace-bound capabilities may read the minimal ID/name catalogue and their own assignment; only writable launches may reassign their bound workspace. Catalogue mutation is also available to writable managed launches; external callers still require an all-workspace credential with the specific tool grant. Sprint membership never expands credential workspace grants. Archived bulk deletion accepts explicit `{snapshots: [{id, archivedAt, sprintId}]}` and checks each snapshot under the lifecycle guard before teardown.

Shortcuts that open a workspace (notification, on-screen message button, activity digest, pinned message, search) go through `navigateToWorkspaceTarget`: it still validates the workspace and session, then pushes an internal navigation carrying the store's active sprint tab read at push time, so the operator stays on their tab. Only non-internal navigations (pasted URL, a page opened with no Kōbō window) resolve the workspace's own sprint. The drawer may therefore have a selected workspace that is absent from its list; nothing corrects this. `WorkspaceList.vue` follows a reassignment only when it concerns the same open workspace and its previous sprint was the active tab. The target replayed after authentication goes through `navigateToWorkspaceTarget` and therefore keeps the remembered active tab, including when the original navigation came from outside (the saved target records only the workspace and session, not its origin); only a navigation that reaches the router guard without the internal marker resolves the workspace's own sprint.
