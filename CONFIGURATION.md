# Configuration

Reference for Kōbō configuration and external integrations. The tables cover the main settings; feature sections document additional keys and behavior. For a quick start see the [README](./README.md); for architecture, conventions, and contribution rules see [`AGENTS.md`](./AGENTS.md).

## Contents

- [Storage layout](#storage-layout)
- [Environment variables](#environment-variables)
- [Settings UI](#settings-ui)
  - [Settings navigation](#settings-navigation)
  - [Fresh defaults and Git preferences](#first-run-defaults-and-git-workflow-preferences)
  - [Managed MCPs in agent sessions](#managed-integration-mcps-in-agent-sessions)
- [Progressive Web App](#progressive-web-app)
- [Custom change-source-branch script](#custom-change-source-branch-script)
- [Lifecycle hooks](#lifecycle-hooks)
- [Unanswered question reminder](#unanswered-question-reminder)
- [Mute notifications for a workspace](#mute-notifications-for-a-workspace)
- [Imported notification sounds](#imported-notification-sounds)
- [Workspace families and bulk actions](#workspace-families-and-bulk-actions)
- [Files Kōbō hides from Git](#files-kōbō-hides-from-git)
- [Workspace templates and duplication](#workspace-templates-and-duplication)
- [Auto-purge worktree on PR merged](#auto-purge-worktree-on-pr-merged)
  - [Keeping the `.ai` folder of a purged worktree](#keeping-the-ai-folder-of-a-purged-worktree)
  - [Restoring a purged workspace](#restoring-a-purged-workspace)
- [Conversation history retention](#conversation-history-retention-opt-in)
- [Concurrent agents](#concurrent-agents)
- [Network access](#network-access)
  - [Reachable addresses](#reachable-addresses)
- [External LLM access through MCP](#external-llm-access-through-mcp)
- [Persistent memory](#persistent-memory)
- [Kōbō update checks](#kōbō-update-checks)
- [Docker deployment](#docker-deployment)
  - [Choosing a compose file](#choosing-a-compose-file)
  - [The image](#the-image)
  - [Environment variables (Docker)](#environment-variables-docker)
  - [Volumes](#volumes)
  - [Ports](#ports)
  - [Token / login flow](#token--login-flow)
  - [Quick local test — docker-compose.local.yml](#quick-local-test--docker-composelocalyml)
  - [Rehearsing the reverse-proxy stack — docker-compose.local-traefikyml](#rehearsing-the-reverse-proxy-stack--docker-composelocal-traefikyml)
  - [Real deployment — docker-compose.exampleyml](#real-deployment--docker-composeexampleyml)
  - [VPS with existing Traefik](#vps-with-existing-traefik)
  - [Docker updates and backups](#docker-updates-and-backups)
  - [Troubleshooting](#troubleshooting)
- [Fresh sessions and LLM handoffs](#fresh-sessions-and-llm-handoffs)
- [Agent runtimes](#agent-runtimes)
  - [Claude Code](#claude-code)
  - [OpenAI Codex](#openai-codex)
  - [Mistral Vibe](#mistral-vibe)
  - [Permission modes](#permission-modes)
- [Dev server](#dev-server)
  - [Embedded previews](#embedded-dev-server-previews)
- [Forge integration](#forge-integration)
- [Notion integration](#notion-integration)
- [Sentry integration](#sentry-integration)
- [Slack integration](#slack-integration)
- [Voice transcription](#voice-transcription)
- [Skill suites](#skill-suites)
  - [superpowers](#superpowers)
  - [gstack](#gstack)
  - [superpowers + gstack](#superpowers--gstack)
  - [custom](#custom)
- [gbrain (companion MCP)](#gbrain-companion-mcp)
- [Workspace sorting, split view and absence digest](#workspace-sorting-split-view-and-absence-digest)
- [Notes and scratchpad](#notes-and-scratchpad)
- [Conversation search index](#conversation-search-index)
- [Audit compatibility notes](#audit-compatibility-notes)

## Storage layout

Kōbō persists all state under a single home directory, resolved in this order:

1. `KOBO_HOME` env var (relative paths resolve against the working directory)
2. `$XDG_CONFIG_HOME/kobo/`
3. `~/.config/kobo/`

Contents:

```
$KOBO_HOME/
├── kobo.db                  # SQLite (WAL mode). Forward-only migrations.
├── kobo.db.backup-<ISO>-<seq>  # Daily WAL-safe backup (seven most recent kept).
├── kobo.db.premigration-*    # Separate snapshot before schema changes (five kept).
├── settings.json            # Global and per-project settings.
├── integrations.json        # Private MCP configuration (0600); excluded from settings exports.
├── sounds/                  # Imported notification sounds plus their sounds.json manifest.
├── templates.json           # Prompt templates.
├── workspace-templates.json # Saved presets for the create form.
├── skills.json              # Cached Claude slash-command catalogue; suite settings live in settings.json.
└── voice/
    └── models/whisper/      # Downloaded ggml-*.bin models.
```

A production-installed Kōbō (`npx @loicngr/kobo`) and a dev server can run side by side: `npm run dev` forces `KOBO_HOME=./data` so dev never touches your real config.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP / WebSocket server port. Overridden by `SERVER_PORT` when both are set. |
| `SERVER_PORT` | — | Takes precedence over `PORT`. Useful for stacking Kōbō next to other tools that also honour `PORT`. |
| `KOBO_VERBOSE` | — | Set to `1` to show the data directory and successful database backup/rotation details in the terminal. Errors always remain visible. |
| `NO_COLOR` | — | When present, disables startup banner colors. Redirected output is always plain text. |
| `KOBO_HOME` | `~/.config/kobo` | Override the storage directory. |
| `KOBO_ENFORCE_LOCAL_HOME` | — | When set, refuses any `KOBO_HOME` that resolves outside the current directory. Used by `npm run dev` to guarantee dev data lives in `./data`. |
| `KOBO_MCP_INIT_TIMEOUT_MS` | `30000` | Handshake timeout for the Notion and Sentry MCP servers. Bump it if cold `npx` fetches are slow on your network. |
| `XDG_CONFIG_HOME` | — | Standard XDG override consulted before `~/.config`. |
| `NOTION_API_TOKEN` | — | Notion integration token (preferred over `NOTION_TOKEN`). |
| `NOTION_TOKEN` | — | Fallback Notion token. |
| `NOTION_MCP_COMMAND` | `npx` | Binary used to launch the Notion MCP server. |
| `NOTION_MCP_ARGS` | `-y @notionhq/notion-mcp-server` | Space-separated arguments passed to `NOTION_MCP_COMMAND`. |
| `OPENAI_API_KEY` | — | Codex engine credential. Alternative to `codex login`. |
| `ANTHROPIC_API_KEY` | — | Claude credential. Alternative to `claude /login`. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where the Claude SDK reads its auth and MCP config. |
| `WHISPER_CPP_COMMAND` | `whisper-cli` | Override the whisper.cpp binary if it's not in `PATH` and you don't want to set it via Settings. |
| `DEBUG_MCP_STDERR` | — | When set, pipe spawned MCP servers' stderr to the Kōbō log. Useful for debugging Notion/Sentry MCP issues. |
| `KOBO_NETWORK_ACCESS_ENABLED` | — | Set `true` to enable [network access](#network-access) at boot, without going through Settings. Mainly useful for headless/Docker deployments. |
| `KOBO_NETWORK_ACCESS_BEHIND_PROXY` | — | Set `true` to enable [behind a reverse proxy](#behind-a-reverse-proxy) mode at boot (disables the loopback bypass entirely). Requires `KOBO_NETWORK_ACCESS_ENABLED=true`. |
| `KOBO_NETWORK_ACCESS_PROXY_HOST` | — | Domain your proxy serves Kōbō under (`kobo.example.com`). Makes the [host check](#reachable-addresses) enforce that name in behind-a-reverse-proxy mode instead of accepting any. A scheme and port are ignored. |
| `KOBO_DEV_CLIENT_ORIGIN` | — | Origin the Quasar dev server is served from (`http://localhost:8080`), so its page counts as Kōbō's own UI despite the proxy rewriting the `Host`. Set by the `dev` npm script; never set in a published build. |
| `KOBO_DEV_SERVER_DOCKER_HOST` | `localhost` | Hostname/IP agents use to reach ports published by workspace Docker stacks. The bundled Compose files set `host.docker.internal` and map it to `host-gateway`. Direct child-process URLs and browser links are unchanged. |
| `KOBO_PREVIEW_DOMAIN` | Unset | Enable the remote preview gateway with this DNS suffix. Requires HTTPS, operator sessions and proxy configuration; see [embedded previews](#embedded-dev-server-previews). |
| `KOBO_PREVIEW_PORT` | `3001` | Remote preview listener port, separate from the Kōbō API/UI port. |
| `KOBO_PREVIEW_BIND_HOST` | `127.0.0.1` | Remote preview bind address. The Docker overlay uses `0.0.0.0` inside the container, without publishing a host port. |
| `GH_TOKEN` | — | Non-interactive auth for the `gh` CLI (used by the [forge integration](#forge-integration)). Needed in headless containers where `gh auth login`'s browser flow isn't practical. |
| `GITLAB_TOKEN` | — | Non-interactive auth for the `glab` CLI, same rationale as `GH_TOKEN`. |
| `KOBO_WORKTREE_CLEANUP_IMAGE` | `alpine` | Docker image used to reclaim ownership of root-owned files when removing a worktree fails on a permission error. Override with a locally cached image to avoid a pull. |

## Settings UI

Settings are managed live from the **Settings** page in the UI and persisted to `$KOBO_HOME/settings.json`. The file is structured as:

```jsonc
{
  "global": { /* defaults applied to every project */ },
  "projects": [
    { "path": "/abs/path/to/repo", /* per-project overrides */ }
  ]
}
```

The current [navigation map](#settings-navigation) explains where each group lives.
Workflow and integration drafts survive tab changes; leaving with unsaved changes
asks for confirmation. Ordinary settings use the main Save action. Direct connection
credentials use their separate **Replace connection** action and are excluded from
settings exports.

### Global settings

| Key | Type | Purpose |
|---|---|---|
| `defaultModel` | `string` | Fallback model when no engine-specific default is set. |
| `defaultModelByEngine` | `Record<engine, string>` | Per-engine default model (`claude-code` / `codex` / `mistral-vibe`). Fresh installs use Opus 5.6 (`claude-opus-5-6`) for Claude Code, GPT-6.2 Sol (`gpt-6.2-sol`) for Codex and native `auto` for Mistral Vibe. Settings migration v77 fills missing per-engine defaults and retains all saved choices, including Auto. Existing workspace models and project overrides are preserved. The actual model is reported by the engine when the session starts; an Auto configuration label is not a model name. |
| `workflowPolicy` | `{ commit, push, publish }` | Independent `manual` / `automatic` preferences, snapshotted at workspace creation. Fresh defaults are manual. See [Git preferences](#first-run-defaults-and-git-workflow-preferences). |
| `skillSuite` | `string` | Standard, an external suite/combination, or custom instructions. Fresh default `standard`; see [Skill suites](#skill-suites). |
| `defaultPermissionModeByEngine` | `Record<engine, mode>` | Default permission mode per engine. See [Permission modes](#permission-modes). |
| `dangerouslySkipPermissions` | `boolean` | Disable all approval prompts. **Use with care.** |
| `prPromptTemplate` | `string` | Template rendered by the `/open-pr` endpoint. Supports `{{pr_number}}`, `{{pr_url}}`, `{{branch_name}}`, `{{diff_stats}}`, `{{commits}}`, etc. |
| `reviewPromptTemplate` | `string` | Template for the review prompt action. |
| `reviewDefaultInstructions` | `string` | Prefills "Additional instructions" each time the manual review dialog opens (empty by default; scheduled auto-loop final reviews keep their own text). |
| `notionInitialPromptTemplate` | `string` | Template injected as the first user message when a workspace is created from a Notion page. |
| `sentryInitialPromptTemplate` | `string` | Template injected as the first user message when a workspace is created from a Sentry issue. |
| `gitConventions` | `string` | Markdown block written to `.ai/.git-conventions.md` inside every workspace. |
| `setupScript` | `string` | Shell script run in a worktree after it is created, before the agent starts. Empty disables the setup script. Can be rerun from the UI or MCP [`run_setup_script`](src/mcp-server/README.md#run_setup_script), which stops the workspace agent first without restarting it. |
| `cleanupScript` | `string` | Shell script run after a session ends. Empty disables. See `cleanupScriptMode`. |
| `cleanupScriptMode` | `'idle' \| 'no-tasks'` | When the cleanup script fires: after every session (`idle`) or only when no Kōbō task remains (`no-tasks`). In auto-loop it runs only once every task is done. |
| `cleanupScriptOnlyOnChanges` | `boolean` | Run the cleanup script only when the worktree has uncommitted changes (modified / added / deleted / untracked files). |
| `archiveScript` | `string` | Shell script run server-side when a workspace is archived. Empty disables the archive script. |
| `changeSourceBranchScript` | `string` | Shell script that **replaces** the built-in change-source-branch logic. The global default is Kōbō's bundled script; clearing the effective script hides the UI action. The backend retains a built-in fallback. See [Custom change-source-branch script](#custom-change-source-branch-script). |
| `editorCommand` | `string` | Command used by the "Open in editor" action (e.g. `code`, `phpstorm`, `cursor`). The worktree path is appended as the last argument. |
| `browserNotifications` | `boolean` | Trigger Web Notifications when an agent finishes a turn. |
| `audioNotifications` | `boolean` | Play a sound when an agent finishes a turn. |
| `whipEnabled` | `boolean` | Enable the interactive whip. Default `false`. |
| `whipShortcut` | `string` | Portable whip shortcut. Default `mod+shift+x`. |
| `whipVolume` | `number` | Independent whip volume from `0` to `1`. Default `1`; master `audioNotifications` still mutes playback. |
| `audioNotificationSound` | `string` | Identifier of the chosen sound. |
| `audioQuestionSound` | `string` | Sound used when an agent asks a question. |
| `audioPrCiFailedSound` | `string` | Sound used when CI enters `FAILURE`. |
| `audioPrCiFailedEnabled` | `boolean` | Enable audio when CI enters `FAILURE`. |
| `audioPrCiFailedVolume` | `number` | CI-failure sound volume from `0` to `1`. |
| `audioPrCiRecoveredSound` | `string` | Sound used when CI moves from `FAILURE` to `SUCCESS`. |
| `audioPrCiRecoveredEnabled` | `boolean` | Enable audio when CI recovers. |
| `audioPrCiRecoveredVolume` | `number` | CI-recovery sound volume from `0` to `1`. |
| `audioPrChangesRequestedSound` | `string` | Sound used when a review requests changes. |
| `audioPrChangesRequestedEnabled` | `boolean` | Enable audio when changes are requested. |
| `audioPrChangesRequestedVolume` | `number` | Changes-requested sound volume from `0` to `1`. |
| `audioPrApprovedSound` | `string` | Sound used when a PR becomes approved. |
| `audioPrApprovedEnabled` | `boolean` | Enable audio when a PR becomes approved. |
| `audioPrApprovedVolume` | `number` | PR-approved sound volume from `0` to `1`. |
| `audioPrMergeConflictSound` | `string` | Sound used when a merge conflict appears. |
| `audioPrMergeConflictEnabled` | `boolean` | Enable audio when a merge conflict appears. |
| `audioPrMergeConflictVolume` | `number` | Merge-conflict sound volume from `0` to `1`. |
| `audioPrReadyToMergeSound` | `string` | Sound used when an idle workspace's PR becomes ready to merge. |
| `audioPrReadyToMergeEnabled` | `boolean` | Enable audio when a PR becomes ready to merge. |
| `audioPrReadyToMergeVolume` | `number` | Ready-to-merge sound volume from `0` to `1`. |
| `audioPrMergedSound` | `string` | Sound used when an open PR becomes merged. |
| `audioPrMergedEnabled` | `boolean` | Enable audio when a PR becomes merged. |
| `audioPrMergedVolume` | `number` | PR-merged sound volume from `0` to `1`. |
| `audioNotificationVolume` | `number` | General notification sound volume from `0` to `1`. |
| `notionMcpKey` | `string` | Override the `~/.claude.json` MCP key used for Notion (defaults to the enabled entry named exactly `notion`). |
| `sentryMcpKey` | `string` | Override the Sentry MCP key (defaults to the first enabled entry whose key contains `sentry`, case-insensitive). |
| `notionEnabled` | `boolean` | Enable Notion imports and automations. Defaults to `true`; disabling preserves its configuration and existing workspace links. |
| `sentryEnabled` | `boolean` | Enable Sentry imports and automations. Defaults to `true`; disabling preserves its configuration and existing workspace links. |
| `showThinkingBlocks` | `boolean` | Display the latest agent reasoning panel immediately above the chat input. Defaults to `true`. |
| `notionStatusProperty` | `string` | Notion DB property updated to `notionInProgressStatus` when a workspace starts work on a Notion-backed mission. Empty disables the feature. |
| `notionInProgressStatus` | `string` | Value written to `notionStatusProperty`. |
| `notionAssigneeProperty` | `string` | Notion People property to auto-assign to the authenticated user. |
| `notionUserId` | `string` | Notion user UUID assigned via `notionAssigneeProperty`. |
| `notionGroupTicketProperties` | `string[]` | Relation properties that hold the tickets of a Notion group page. Defaults to `[]`. See [Launch a ticket group](#launch-a-ticket-group). |
| `tags` | `string[]` | Global tag catalogue exposed in the sidebar filters and the workspace-tag picker. |
| `branchPrefixes` | `string[]` | Git branch prefixes offered on the workspace creation page (stored without the trailing `/`). The first entry is the default selection. |
| `worktreesPath` | `string` | Root directory where new worktrees are created. Defaults to `.worktrees` (resolved relative to the project). Absolute, `$HOME`, `~`, and `%USERPROFILE%` are accepted; `..` and drive-relative Windows paths (`C:foo`) are rejected. |
| `worktreesPrefixByProject` | `boolean` | Nest each worktree under a project-named subfolder, preventing collisions when multiple projects share the same `worktreesPath`. |
| `cascadeOnPrMerged` | `boolean` | Apply an automatically archived parent’s PR merge to its descendants. Each runs its configured merge hook and is archived. Worktree removal follows `autoPurgeOnPrMerged`. Default `true`. |
| `autoPurgeOnPrMerged` | `boolean` | When a PR transitions to MERGED, also remove the worktree from disk (in addition to archiving). Chat history and PR metadata are preserved. Default `false`. See [Auto-purge worktree on PR merged](#auto-purge-worktree-on-pr-merged). |
| `keepAiFolderOnPurge` | `boolean` | Global, default `true`. When a worktree is purged, keep its `.ai` folder next to the worktrees instead of deleting it. See [Keeping the `.ai` folder of a purged worktree](#keeping-the-ai-folder-of-a-purged-worktree). |
| `voiceEnabled` | `boolean` | Enable local push-to-talk transcription. |
| `voicePttKey` | `'alt' \| 'ctrl+space'` | Hotkey held to record. |
| `voiceLanguage` | `string` | `auto` or a 2-letter language code. |
| `voiceModel` | `string \| null` | Active model name (e.g. `base`). |
| `voiceCommandPath` | `string` | Override `whisper-cli` path. Empty falls back to `WHISPER_CPP_COMMAND` then `PATH`. |
| `voiceFfmpegPath` | `string` | Override `ffmpeg` path. Empty falls back to `PATH`. |
| `voiceTemperature` | `number` | Decoding temperature, `0`–`1`. |
| `voicePrompt` | `string` | Initial prompt to bias transcription (custom vocabulary, names). |

PR/MR event sound settings accept `inherit` (the default, uses
`audioNotificationSound`) or a bundled sound filename from **Settings →
Notifications**. Each event has an independent `Enabled` toggle and `Volume`.
Migration v45 converts a previous `none` selection into a disabled card and
preserves the effective general volume. Review-decision sounds currently
require GitHub because the GitLab provider does not expose approval decisions.
When multiple states change in one poll, every enabled sound is queued and
played in order.

### Per-project settings

Projects override a subset of global settings. Anything you set here takes precedence for workspaces created under that project path.

| Key | Type | Purpose |
|---|---|---|
| `path` | `string` | Absolute project path (primary key). |
| `displayName` | `string` | Override the auto-derived name. |
| `color` | `ProjectColor \| null` | Sidebar accent. |
| `defaultSourceBranch` | `string` | Source branch new workspaces branch from (e.g. `develop`). |
| `defaultModel` | `string` | Project-scoped model default. |
| `dangerouslySkipPermissions` | `boolean` | Project-scoped override. |
| `prPromptTemplate`, `reviewPromptTemplate`, `notionInitialPromptTemplate`, `sentryInitialPromptTemplate`, `gitConventions` | `string` | Per-project versions of the global templates. Empty inherits the global value. |
| `setupScript`, `cleanupScript`, `archiveScript` | `string` | Per-project versions of the global lifecycle scripts. Empty inherits the global value. |
| `changeSourceBranchScript` | `string` | Per-project version of the custom change-source-branch script. Empty inherits the global value. See [Custom change-source-branch script](#custom-change-source-branch-script). |
| `cleanupScriptMode` | `'' \| 'idle' \| 'no-tasks'` | Per-project override of the cleanup trigger mode. Empty inherits the global mode. |
| `taskPromptTemplate` | `string` | Prompt used to prefill the mission description when this project is selected. Empty leaves the description without a project-provided prompt. |
| `forge` | `'auto' \| 'github' \| 'gitlab' \| 'bitbucket-community' \| 'none'` | Which forge provides PR/MR features. `auto` detects from the git remote URL. See [Forge integration](#forge-integration). |
| `devServer.startCommand` / `stopCommand` | `string` | Per-workspace dev server commands. Docker, npm, or any shell-startable process. See [Dev server](#dev-server) for the status/URL contract. |
| `stopDevServersOnShutdown` | `boolean` | Global, default `true`. Disable to leave Docker services running when Kōbō exits or updates. Tracked local processes always stop. Explicit Stop and workspace teardown still stop services. |
| `serializeDevServerStarts` | `boolean` | Global, default `true`. Only one workspace starts its development server at a time; already running servers can coexist. |
| `maxRunningDevServers` | `number` | Global, default `0` (unlimited). Caps the number of workspaces with running or starting development servers. Additional starts wait in the queue. |
| `shutdownScript` | `string` | Optional global/per-project shutdown hook, run in each existing workspace worktree before automatic Docker teardown. Empty project value inherits; whitespace disables. See [Kōbō shutdown](#kōbō-shutdown). |
| `e2e.framework` | `'cypress' \| 'playwright' \| 'jest' \| 'vitest' \| 'other' \| ''` | E2E framework auto-loop grooming should target. |
| `e2e.skill` | `string` | Optional skill name injected into the E2E grooming prompt. |
| `e2e.prompt` | `string` | Free-form prompt appended to every `[E2E] ` sub-task. |
| `finalization.prompt` | `string` | Runs as the very last auto-loop iteration (`[FINAL]`-prefixed task). Empty uses the built-in mandatory final verification. |

## Progressive Web App

Production builds (`npm run build`, `npm start`, or `npx @loicngr/kobo`) serve
the Quasar PWA build. Open Kōbō in a browser and use **Install app** or **Add
to Home Screen** to install it as a desktop or mobile application.
Browsers offer this only on `localhost` or over HTTPS, so a phone needs an HTTPS address.

The PWA caches the application shell for fast reopening, but agent sessions,
chat history, HTTP requests, and WebSocket updates still require a reachable
Kōbō server. Kōbō shows an offline notice and offers an explicit reload when a
new service worker is ready; it never reloads an active page automatically.
The development client (`npm run dev:client`) intentionally uses Quasar's
normal dev server and is not installable.

When working from source, `npm run install-all` installs the root, client, and
`src/client/src-pwa` dependency trees. The third tree contains Quasar's
build-only Workbox dependencies and is required by `npm run build`, but not by
the normal development client.

On touch screens, drag the inner edge of either side panel to resize it. The
horizontal divider inside the right panel can also be dragged. Widths and the
split position are remembered in this browser; on small screens, a strip of the
chat remains visible so you can tap outside a panel to close it. Sidebar actions
wrap onto additional lines when needed, keeping Settings and Create accessible.

## Change the branch or the folder of a workspace

Open the menu of the Git panel. Stop the agent and the development server first.

- **Switch branch** checks out another branch, local or on origin, or creates one from the source branch you
  choose. Kōbō then looks for the open pull request of that branch and attaches it to the workspace; its base
  becomes the source branch. Without an open pull request, the previous one is detached. Commit or stash your
  changes first. The folder does not move. Choosing another source branch here only records it; use
  **Change source branch** to move existing commits onto it.
- **Rename branch** renames the local branch, and its folder when the folder follows the branch name.
  **Also rename it on origin** pushes the new name and deletes the old one in a single operation. Any rename
  is refused while a pull request is open from the branch, because it is found by branch name and would be closed
  or detached. A rename on origin is also refused while one targets the branch, and when origin has commits you do
  not have locally. Workspaces that use the branch as their source follow the new name.
- **Move worktree** moves the folder to a path that does not exist yet: absolute, starting with `~`, or relative
  to the project. Uncommitted files and conversations are kept, and the workspace terminal is closed. Mistral Vibe needs a version
  that ships `vibe-app-server` with session relocation (checked with 3.1.5); otherwise Kōbō warns you and the next
  message starts a fresh conversation. Tools that
  recorded absolute paths, such as Python virtual environments, may need the setup script again.

When the worktree is on another branch than the one Kōbō recorded, for example after a manual `git switch`,
the Git panel says so and offers both directions: use the branch of the worktree, or go back to the recorded
one. If you moved the folder yourself with `git worktree move`, **Find the moved folder** appears in the error
message of the panel.

Worktrees attached from outside Kōbō must be managed with git directly. The same actions are available
[over MCP](./src/mcp-server/README.md#branch-and-worktree-tools).

## Custom change-source-branch script

The **Change source branch** action uses the effective `changeSourceBranchScript`:
a non-empty project value overrides the global script. New installations and the
settings migration seed Kōbō's bundled script as the global default; **Reset to Kōbō
default** restores it. Clearing the effective script hides the UI action. The
backend still has a built-in cherry-pick fallback for requests made without a
custom script. A configured script **replaces** that built-in flow.

### Contract

When the script is set, Kōbō:

- still refuses if the agent is running (corruption risk, non-negotiable);
- refuses a script that reads `origin/$KOBO_OLD_BASE` when origin does not have the
  current source branch: push that branch first;
- spawns `bash -c "<your script>"` from the worktree as cwd;
- waits up to 5 minutes;
- on exit `0` → updates the workspace's `source_branch` metadata to the new
  base the user typed, and refreshes the UI;
- on non-zero exit (or timeout) → surfaces the script's stderr as the toast.

The script owns everything else: the git reconstruction (cherry-pick, rebase,
or reset, your choice), the conflict resolution, the PR base change (`gh pr edit`
/ `glab mr update`), and the force-push (`git push --force-with-lease`). The
built-in features that only apply to the cherry-pick path stay **inactive** on
the custom path: the backup branch, the `cancel-source-change` recovery, the
force-push confirmation prompt, and the agent-driven conflict resolution.

### Environment variables

| Variable | Value |
|---|---|
| `KOBO_NEW_BASE` | the new source branch the user typed in the dialog |
| `KOBO_OLD_BASE` | the workspace's previous `sourceBranch` |
| `KOBO_WORKING_BRANCH` | the workspace's working branch |
| `KOBO_WORKTREE_PATH` | absolute path of the worktree (also the script's cwd) |
| `KOBO_PROJECT_PATH` | absolute path of the main project repo |
| `KOBO_PROJECT_NAME` | project directory name (basename of `KOBO_PROJECT_PATH`); handy for log lines or notifications |
| `KOBO_WORKSPACE_ID` | Kōbō workspace id (stable across renames); useful for backup branch naming, idempotency keys, etc. |
| `KOBO_WORKSPACE_NAME` | workspace display name as shown in the Kōbō UI |
| `KOBO_FORGE` | resolved forge id for this project (`github`, `gitlab`, `bitbucket-community` or `none`); use it to pick the appropriate CLI cleanly instead of probing them all |
| `KOBO_PR_NUMBER` | number of the PR / MR open on the resolved forge for the working branch. Empty when none is open, when the forge is `none`, or when its CLI cannot resolve it. |

The standard process env (`PATH`, `HOME`, etc.) is forwarded unchanged.

### Example — sekur-style cherry-pick + PR re-target + force-push

```bash
#!/usr/bin/env bash
set -euo pipefail

git fetch origin
COMMITS=$(git log --reverse --format=%H "$KOBO_WORKING_BRANCH" \
  --not "origin/$KOBO_NEW_BASE" "origin/$KOBO_OLD_BASE")
COUNT=$(printf '%s\n' "$COMMITS" | grep -c '^[0-9a-f]' || true)

if [ "$COUNT" -eq 0 ]; then
  git reset --hard "origin/$KOBO_NEW_BASE"
elif [ "$COUNT" -gt 50 ]; then
  echo "Too many proper commits ($COUNT) — rebase manually" >&2
  exit 1
else
  git branch "kobo-backup/${KOBO_WORKING_BRANCH}-$(date +%s)" "$KOBO_WORKING_BRANCH"
  git reset --hard "origin/$KOBO_NEW_BASE"
  printf '%s\n' "$COMMITS" | xargs git cherry-pick
fi

# Re-target the PR / MR — use the forge Kōbō resolved for this project.
# `command -v` makes the script degrade gracefully if `gh` / `glab` is missing.
case "${KOBO_FORGE:-none}" in
  github)
    if command -v gh >/dev/null 2>&1; then
      gh pr edit --base "$KOBO_NEW_BASE" 2>/dev/null || true
    else
      echo "warn: 'gh' CLI not installed — skipping PR base update" >&2
    fi
    ;;
  gitlab)
    if command -v glab >/dev/null 2>&1; then
      glab mr update --target-branch "$KOBO_NEW_BASE" 2>/dev/null || true
    else
      echo "warn: 'glab' CLI not installed — skipping MR base update" >&2
    fi
    ;;
  *) : ;; # no forge configured — skip
esac

# Force-push if the branch is tracked upstream.
if git rev-parse --abbrev-ref "@{upstream}" >/dev/null 2>&1; then
  git push --force-with-lease origin "$KOBO_WORKING_BRANCH"
fi
```

### Trust model

The script can do anything: `git reset --hard`, force-push, delete files. The
trust model is identical to `setupScript` / `cleanupScript` / `archiveScript`.
Kōbō is a local single-user dev tool and the script is your own code.

## Lifecycle hooks

Three moments in a workspace's life can trigger a shell script of your own:
a session ending, a PR being merged, auto-loop turning itself off. They join
the scripts Kōbō already ran on setup, cleanup, archive and
change-source-branch, and work exactly the same way.

Each hook is **empty by default, which means disabled** — a hook runs arbitrary
shell on your machine, so it only ever exists because you wrote it. Configure
them in **Settings → Scripts**, globally or per project; an empty per-project
value inherits the global one, like every other script.

| Hook | Fires when | Settings key |
|---|---|---|
| Session ended | An agent session ends, for any reason: clean finish, error, a session that failed to start, the watchdog finding the engine dead, or you stopping it | `sessionEndedScript` |
| PR merged | The PR watcher sees a PR go to MERGED | `prMergedScript` |
| Auto-loop stopped | Auto-loop is disabled, by Kōbō **or by you** | `autoLoopDisabledScript` |

Two ends never run the `Session ended` hook: a session replaced by a newer one
on the same workspace (it did not end, it was superseded), and a session
stopped by a **delete** or a **purge**, since the worktree the script would run
in is being removed at that very moment.

### Hook contract

Each hook is spawned with `bash`, cwd = the workspace worktree, a **5 minute**
timeout, and its output streamed live into the workspace feed under
`hook:<event>:*`. The exit code is recorded but **never blocks the lifecycle
transition** that triggered it: a failing hook is reported, not fatal. If the
worktree is no longer on disk (purged, deleted by hand), the hook is skipped
silently.

### Hook environment variables

Settings → Scripts and each project's script fields include expandable
**Available variables** help. Setup, cleanup, archive and lifecycle scripts all
run in the workspace worktree (`PWD`) and receive:

| Variable | Value |
|---|---|
| `WORKSPACE_ID`, `WORKSPACE_NAME` | Workspace identifier and display name |
| `BRANCH_NAME`, `SOURCE_BRANCH` | Working branch and source branch |
| `PROJECT_PATH` | Main repository path, not the worktree |
| `INSTANCE` | Matching Docker instance name, or the lowercased branch with `/` and `_` replaced by `-` |
| `PROJECT_NAME` | Exact Compose project name from the matching `PROJECT_PATH/.container/instances/*.env` file; empty without a known matching instance |

Docker identity is resolved at each script execution using the same instance
metadata as the dev-server panel. It never inherits a Docker project from the
server's environment or guesses one from a folder name. In particular, setup
before the first dev-server launch usually has an empty `PROJECT_NAME`.
Keep the metadata file if later archive/PR hooks need that identity. These
variables are specific to the shared workspace script runner; dev start/stop
and change-source-branch commands have their own contracts documented below.

Quote variables and guard destructive Docker commands against a missing project:

```bash
# Archive or PR merged — stop this stack, preserving volumes and images.
docker compose -p "${PROJECT_NAME:?Missing Docker project}" down --remove-orphans
```

Add `--volumes --rmi local` only to also remove its Compose-managed volumes and
images without custom tags. This does not remove every image on the Docker host.

Lifecycle hooks also receive `KOBO_HOOK_EVENT` naming the event. On top of that:

| Hook | Extra variables |
|---|---|
| Session ended | `KOBO_SESSION_ID`, `KOBO_SESSION_END_REASON` (`completed` / `error` / `killed` / `watchdog`), `KOBO_SESSION_EXIT_CODE` (empty when the engine reports none), `KOBO_SESSION_STOP_CAUSE` (`user`, `replacement`, `setup`, `archive`, or `shutdown`; empty for a natural end; superseded sessions and delete/purge stops skip the hook), `KOBO_AUTOLOOP_ACTIVE` (`1` when auto-loop is enabled, so a test run may overlap with the next agent's edits) |
| PR merged | `KOBO_PR_NUMBER`, `KOBO_PR_URL` |
| Kōbō shutdown | `KOBO_SHUTDOWN_SIGNAL` |
| Auto-loop stopped | `KOBO_AUTOLOOP_REASON` (`completed` / `user-action`; blocked missions retain their intent and do not fire this hook), `KOBO_TASKS_PENDING` |

Only `KOBO_`-prefixed variables are passed through from the event; a hook
payload can never replace `PATH`, `HOME` or the identity variables above.

### Hook examples

```bash
# Session ended — run the suite, but only after a clean finish, and not
# while auto-loop is already starting the next iteration in this worktree.
[ "$KOBO_SESSION_END_REASON" = "completed" ] || exit 0
[ "$KOBO_AUTOLOOP_ACTIVE" = "1" ] && exit 0
npm test
```

```bash
# PR merged — notify a chat channel.
curl -fsS -X POST "$MY_WEBHOOK" \
  -d "text=PR #${KOBO_PR_NUMBER} merged on ${WORKSPACE_NAME}: ${KOBO_PR_URL}"
```

```bash
# Auto-loop stopped — notify when all work has been verified.
[ "$KOBO_AUTOLOOP_REASON" = "completed" ] || exit 0
notify-send "Kobo" "$WORKSPACE_NAME completed"
```

### Ordering with archive and auto-purge

The `PR merged` hook **starts while the worktree is still on disk**, before the
workspace is archived. Archiving does not wait for it (archiving keeps the
worktree, so there is nothing to protect); [auto-purge](#auto-purge-worktree-on-pr-merged)
does wait, so a hook that deploys or tags from the worktree will not have the
ground removed under it — at the cost of delaying the purge by however long the
hook takes (capped by the 5 minute timeout), and of holding one of the PR
watcher's four concurrent slots for that long.

The hook also runs when an agent is still active in that workspace (the PR
merged while it was working). A hook that deploys from the worktree may then
pick up the agent's uncommitted changes; check `git status` first if that
matters to you.

### Hook trust model

Identical to the other scripts: the hook can do anything your user can. Kōbō is
a local single-user dev tool and the script is your own code.

## Imported notification sounds

Kōbō ships two original tones, `neutral.wav` and `ready.wav`. **Settings →
Notifications → Imported sounds** adds your own: pick a file, and it becomes
selectable in every sound selector on that page, including the seven PR events.

- Formats: `.wav`, `.mp3`, `.ogg`, `.webm` — what every targeted browser decodes.
  The extension decides, because browsers label audio MIME types inconsistently.
- Limits: 2 MiB per file, 20 files. A notification is short; the bundled sounds
  removed in the public-readiness pass ranged from 1.7 KB to 207 KB.
- Storage: `<KOBO_HOME>/sounds/`. Each file is saved as `<id><extension>` with a
  server-generated id; the uploaded filename is kept only as a display label and
  never becomes a path. The `sounds.json` manifest holds
  `{ id, name, extension, size, createdAt }` per entry.
- Settings store the reference `custom:<id>`. Deleting a sound that a setting
  still points at never fails: playback falls back to `neutral.wav`, exactly as
  it does for any unknown identifier.
- The catalogue is loaded when the app starts, so a sound plays for a notification
  that arrives before you ever open Settings. Playback goes through a local blob
  URL, which is what makes an imported sound audible over network access and
  behind a reverse proxy.
- The files live in the Kōbō home, not in the published package, so they survive
  an upgrade and are reachable from a phone over network access. They are not
  part of a settings export — back up `<KOBO_HOME>/sounds/` with the rest of the
  data directory.

HTTP: `GET /api/sounds` lists the catalogue, `POST /api/sounds` takes one
multipart `sound` field, `DELETE /api/sounds/:id` removes one, and
`GET /api/sounds/:id/file` serves the audio. All four sit behind the same
Host/Origin and network-token gates as the rest of the API.

## Unanswered question reminder

A workspace that asks you something sits in `awaiting-user` until you answer.
The badge in the drawer says so, but only if you are looking at Kōbō. This
reminds you.

**Settings → Notifications → Unanswered question reminder**, in minutes.
**`0` is the default and means off** — it is your attention being spent.

With a value of `10`, a workspace that has been waiting ten minutes triggers a
reminder, then another ten minutes after each reminder until you answer.
Changing the value applies from the next reminder. Answering (or the workspace
leaving `awaiting-user` for any other reason) resets the clock. The loop looks
once a minute, so a reminder lands within a minute of being due.

The reminder is a browser notification plus the question sound, the same pair
used when the question is first asked, and it is **broadcast to every open
Kōbō client** rather than only the tab showing that workspace — the point is to
reach you while you are looking at something else. As with any browser
notification, it needs the tab to be open (though not focused) and the
permission granted.

Two consequences worth knowing:

- The waiting clock lives in server memory, so restarting the server restarts
  it. You get a later reminder, never a lost one.
- However far behind the loop falls (a laptop waking from sleep, say), it sends
  **one** reminder per pass, not one per missed interval.

### Messages while a question waits

While a workspace waits for your answer, other workspaces can still write to it. Kōbō saves
their messages, group messages included, and delivers them in order once you have answered. They are
kept for as long as needed, and the agent sees when each one was sent.

The workspace card shows how many messages wait. Above the chat, a line says when they will be
delivered: click it to read them and see who sent them.

- A workspace can hold 50 waiting messages. Further ones are refused.
- Only text can wait. A message with attachments is refused until you have answered.
- If you stop the agent instead of answering, or if the question is lost because the agent or Kōbō
  stops, the messages do not start the agent again. They are delivered the next time it runs.
- During a quota delay or a review that returns to its conversation, they wait for its end.
- Archiving the workspace discards them.
- A message that cannot be delivered in the end appears in the workspace's conversation, with the
  reason. The receipt of a group message shows it too.

## Mute notifications for a workspace

Some workspaces run in the background (a Slack-linked workspace, a watcher) and should not interrupt you. Each workspace can have its own notification settings, without touching **Settings → Notifications**.

Open the workspace's context menu in the left drawer and choose **Notifications...** (archived workspaces have it too). The dialog is titled "Notifications: <workspace name>". Each change is saved at once, there is no Save button.

| Setting | What it mutes |
|---|---|
| **Browser notifications** | The system notification for this workspace. |
| **Sounds** | The sound for this workspace. |
| **Toasts** (on-screen messages) | The messages that pop up on screen for this workspace: the unanswered-question reminder, a changed PR base branch, the PR events (CI failed or recovered, merge conflict, merged, changes requested, approved, ready to merge) and "waiting for a free slot". The message that answers your own rejected chat send is never muted. |
| **Drawer signals** | The attention signals of the workspace card, described below. |
| **Keep questions audible and visible** | An exception: question alerts keep their sound even when **Sounds** is muted, and the one question alert that has an on-screen message keeps it even when **Toasts** is muted. See below. |

**Mute all** ticks the four mute boxes and **Restore all** clears them. Neither changes the "keep questions" box.

**Keep questions audible and visible.** A question alert is a question from the agent, a permission request, the unanswered-question reminder, or an auto-loop stopped because it needs a clarification. This setting restores the sound of these four alerts, and the on-screen message of the unanswered-question reminder, which is the only one of them that has one. It only applies to those alerts. It never restores the browser notification and never restores the drawer signals. It is greyed out while neither **Sounds** nor **Toasts** is muted.

**Drawer signals.** When muted, the workspace:

- no longer appears under the "Needs Attention" group. It is listed under "Running" while it is busy, and under "Idle" otherwise;
- has no bold text for unread, no attention colour, no attention labels, no unread notes badge and no CI recap on its card;
- is not counted in the sprint tab counters, and, when sorting by "Attention priority", is sorted as having no attention.

Its card still shows its status as plain text (for example an error or a pending question) and its auto-loop chip. The Dashboard page ignores this setting and keeps showing the real state.

Things to know:

- Global settings come first. A channel turned off in **Settings → Notifications** stays off whatever the workspace says.
- Muting never discards information. Unread and attention states keep being recorded, so restoring shows the real state at once.
- Settings are stored on the server: they apply on every device and tab. They are kept through archive and worktree purge, removed with the workspace, and not copied by duplication or workspace templates.
- A small bell-off icon on the workspace card shows that something is muted. Its tooltip lists what. "Keep questions" alone shows no icon.

**Several workspaces at once.** Select workspaces in the drawer and open **Bulk actions**. **Mute notifications** turns the four mute boxes on for each of them, **Restore notifications** turns them off. Each workspace keeps its own "keep questions" choice. There is no confirmation, because the action is reversible.

Not covered: Slack question mirroring, lifecycle hooks and the activity digest are not affected. There is no temporary muting or schedule, and no per-device setting. Agents cannot change these settings: no MCP tool exists for it.

Known limit: if you change the same workspace's settings from two tabs at the same instant, one tab can briefly show the other tab's value. It corrects itself at the next refresh: the workspace list is refreshed every 15 seconds while the tab is visible. An archived workspace is corrected at the next page reload.

## Sprints

Sprints are enabled by default. Turn off **Settings → General → Workspace list → Enable sprints** to hide sprint tabs and controls for all clients. The workspace list then includes all sprints. Kōbō keeps the catalogue and existing assignments, disables sprint operations over HTTP and MCP, and creates new workspaces without a sprint. Turn the setting back on to use the saved assignments again.

Browser notifications remain independent of the selected sprint. Clicking a notification opens its workspace and, when known, the exact session. Existing application windows use the normal navigation confirmation for unsaved edits; cancelling stays in place. On supported PWA installations notifications use the service worker. They still require an open Kōbō application to receive events; this does not enable Web Push delivery while the application is closed.

A workspace belongs to at most one sprint, or to no sprint. Sprint assignment survives archive and worktree purge. Deleting a sprint clears its assignments without deleting workspaces. Sprint names and ordering are shared across clients; changes are broadcast live and reloaded on reconnect.

Managed agent sessions can list sprint IDs and names and inspect their own assignment. A writable session can change only its own assignment; plan and review sessions cannot. Writable managed sessions can also create, rename, reorder and delete sprints. External credentials require the corresponding tool grants and access to all workspaces. `create_workspace` accepts `sprint_id` (or null for no sprint). The creation form also offers a + button to create and immediately select a sprint. External scoped credentials cannot gain workspace access through sprint membership. See the [MCP guide](./src/mcp-server/README.md#sprints).

## Workspace families and bulk actions

**Families.** When an agent creates a workspace with its Kōbō tool, or when you launch a
ticket group, the drawer shows the new workspace under its parent. Expand or collapse the
children below the parent's card. Each child keeps its own conversation, worktree and
status. A child that needs attention brings the family into **Needs attention** in the
parent's project. A child working in another project shows its own project badge.

When you archive or delete a parent, choose whether to include its descendants, even those
hidden by the current filter. By default, only the selection is affected. Archiving only the
parent keeps the family together. Deleting only the parent detaches its direct children, which
keep their own descendants.

Agents of a family can find each other: `get_workspace_info` gives the parent,
`list_workspaces` with the parent's ID gives the siblings, and `send_workspace_message` or
`send_workspace_group_message` contacts them.

**Selecting several workspaces.** Ctrl+click a card (Cmd+click on macOS), or hold it for one
second with the mouse or a finger. While a selection is active, a click or tap adds or removes
a card; the clear button returns to navigation. Moving or scrolling cancels the hold, and
changing the sprint or filters clears the selection.

**Bulk actions** can archive, free disk space, delete, export events as one CSV per workspace,
run setup, launch reviews with shared settings, message the group, mute notifications, or
fetch, pull, merge and rebase. Merge and rebase use the source branch of each workspace, not
its pull request. Actions run one after the other: workspaces that fail stay selected and are
named in the report. Deletion asks you to type the branch names and keeps the Git branches.
Your browser may ask for permission to download several CSV files.

## Group workspace messages

Use **Group message** in the workspace drawer to send the same instruction to several workspaces. Combine tags and workspace statuses, review the named recipient list, and deselect individual workspaces before sending. Selected tags match any tag; selected statuses match any status; both filter groups must match. Enable **Only workspaces with a running development server** to further restrict the list to server status `running`; starting, stopping, stopped, unknown and failed servers are excluded. This filter updates with received server status changes. Empty filters include all non-archived, non-purged workspaces. Both the group-message tag selector and the sidebar tag filter include the saved global tag catalogue plus tags already assigned to workspaces. Unused catalogue tags remain visible (with a zero count in the sidebar); assign a tag through a workspace menu before using it to target that workspace.

You can also start from a selection: select several workspaces in the drawer, open **Bulk actions** and choose **Group message**. The same dialog opens with the selected workspaces as recipients, all ticked. Archived workspaces and purged worktrees are left out, and the entry is disabled with an explanation when none of the selected workspaces can receive a message. The selection is kept. If an earlier group message is still displayed (a finished receipt you have not dismissed, or a send in progress), the dialog shows that message with the note "An earlier group message is still displayed. Your selection will be used once it is finished or dismissed." Nothing is sent or replaced meanwhile.

Auto-loop recipients receive a durable instruction for their next iteration, without stopping the loop. Other recipients use normal chat delivery, which can resume an inactive agent. A recipient that waits for your answer gets the message [once you have answered](#messages-while-a-question-waits). Other chat restrictions still apply: compaction and lifecycle operations are not bypassed. The delivery mode is fixed when submitted; a subsequent auto-loop mode change rejects that recipient rather than silently switching modes.

Each batch accepts up to 200 recipients and 100,000 characters of plain text. Delivery runs on the server with at most three attempts in flight. Results distinguish sent, queued, rejected, not sent and uncertain delivery. **Queued** means saved for the next auto-loop iteration or until the workspace can receive it, not already processed by the agent. Failures do not stop delivery to the other recipients.

Closing the dialog or disconnecting the browser does not cancel an accepted batch. The browser tab retains the request ID and original payload across reloads to recover its receipt, independently of other tabs. **Check this delivery** reuses that request and cannot duplicate accepted deliveries. After a server restart, unstarted recipients become **Not sent**, and interrupted attempts become **Delivery uncertain**; they are never resent automatically. Inspect the affected workspace's chat before creating a new message for an uncertain result.

The same feature is available through internal/global stdio and external HTTP MCP; see the [MCP guide](src/mcp-server/README.md). Batch receipts retain recipient names, IDs, modes and outcomes independently of workspace deletion. The batch table stores a content fingerprint, not the message body; accepted messages retain normal workspace chat history.

## Attachments in the creation description

On the create page, paste or drop files into the mission description, or use
**Attach files** to choose them. Images show a preview; documents show their
filename and an icon. Remove any attachment before creating the workspace.

Supported formats:

- Images: PNG, JPEG, GIF and WebP.
- Documents: PDF, Markdown (`.md`, `.markdown`), plain text (`.txt`, `.text`),
  CSV, TSV, JSON, JSONL, YAML, YML, XML, LOG, RST and TOML.

The shared limit is 10 files, 50 MiB per file and 50 MiB total, counting images
and documents together. An attachment can provide the mission context without
description text; the workspace still needs a name.

Files stay in the browser until you press **Create**. Kōbō then copies images
into `.ai/images/` and documents into `.ai/attachments/` in the new or reused
worktree before starting the agent. The initial prompt includes the paths and
document names so the agent can read them. PDFs are copied as supplied; reading
or extracting their content uses the selected agent's available tools. Kōbō does
not perform PDF extraction or OCR during creation.

If creation fails without creating a workspace, the form keeps
the attachments for retry. If only the setup script fails, the workspace keeps
the files and initial prompt for resuming later.

Selected files are not saved in workspace templates or copied by **Duplicate**.
Reloading the create page discards files that have not been submitted.

## Attachments in workspace chat

Existing workspaces accept the same images and documents as the creation form,
with the same limits: 50 MiB per file, 50 MiB of newly uploaded files per draft,
and 10 files maximum. Use **Attach files**, drag files into the chat input, or
paste files from the clipboard. Ordinary pasted text keeps its usual behavior.

Uploads show a pending badge and then the original filename. Sending is blocked
until every upload succeeds; remove a failed attachment and select it again to
retry. Removing a draft attachment also removes its uploaded file. Images keep
their inline conversation previews; document references include their original
name and worktree path for the agent to read. PDF extraction/OCR is delegated to
the agent's available tools.

Each workspace keeps its unsent text and successfully uploaded attachments while
you navigate within the same browser tab, including when the composer is recreated.
Switching sessions within that workspace preserves the same draft. Drafts are
client-side only: they are not sent to the agent or synchronized across browser
tabs, and do not survive a reload. Closing or reloading the tab still warns about
unsent drafts, including drafts in workspaces you are not currently viewing.

Files are kept once the message is sent or queued. A failed send restores the
draft and its attachment badges in the original workspace without replacing
another workspace's draft. Navigation during an unfinished upload requires
confirmation; leaving cancels that draft attachment and cleans up any late upload
receipt in its original workspace. Ready, queued and sent attachments are preserved.
Git ignores documents stored in `.ai/attachments/` through the repository's local
exclude file, including in workspaces created before this feature (see
[Files Kōbō hides from Git](#files-kōbō-hides-from-git)).

## Files Kōbō hides from Git

Kōbō does not add lines to a project's `.gitignore`. The files it creates in a
checkout are hidden through the repository's local exclude file instead:
`.git/info/exclude` of the main repository (the common Git directory), which every
worktree of that repository shares and which is never committed. These patterns
are written there, each only if it is not already present:

```text
.ai/.git-conventions.md
.ai/thoughts/
.ai/images/
.ai/attachments/
.ai/.setup-script.tmp
.ai/.cleanup-script.tmp
.ai/.archive-script.tmp
.ai/.hook-*.tmp
.ai/.script-*/
.mcp.json
```

They are written when a workspace is created, and when a document is uploaded to
a workspace (once per upload batch, before the files are written, and only when
the batch contains a document). After the first success for a repository, Kōbō
remembers it until the process stops. On each later call for that repository it
only reads the exclude file (no lock, no Git process) and rewrites any missing
pattern, so lines you removed by hand, or a repository re-created at the same
path, are repaired on the next workspace creation or document upload. If the
exclude file cannot be written (the folder is not a Git repository, or the file
is read-only), Kōbō logs a warning and carries on.

Lines that Kōbō added to a project's `.gitignore` in earlier versions are left
where they are, in every branch and worktree. Remove them by hand if you want.

One consequence: Git ignores these files as before, but tools that only read
`.gitignore` (formatters and linters configured that way) no longer skip them in
new workspaces. Add the folder to that tool's own ignore file if needed. The
patterns apply to the whole repository, the main checkout included. Files that are
already tracked are not affected, but a new file matching a pattern (a new
`.mcp.json` or `.ai/...` file, for example) needs `git add -f` to be committed. A clone
made elsewhere does not get the exclusion either, which only matters for files
Kōbō creates locally. The `.gitignore` that Kōbō writes inside `.ai/handoffs/` is
not part of the project's file and still exists.

## Choosing an LLM for code review

The workspace's **Start review** dialog offers engine (Claude Code, Codex or Mistral Vibe),
model, reasoning effort and permission mode using the same catalogues as workspace
creation. The current workspace settings are selected initially.

MCP clients can discover the same engine/model/effort catalogue with
`list_agent_options` and follow reviews with `get_code_review_status`.
`stop_code_review` targets only the exact parallel reviewer; report-return recovery
uses `retry_code_review_return` / `cancel_code_review_return` with an explicit
review type and session ID. See the [MCP operation tools](src/mcp-server/README.md#discover-options-and-follow-workspace-operations)
for grants, setup status/log pagination and tag discovery.

Agents and external MCP clients can launch the same review with `start_code_review`,
including the LLM, permission mode, additional instructions and report return.
Managed calls target their own workspace; external keys need an explicit tool
and workspace grant. MCP defaults to a new session; `new_session: false` allows
the dialog's reuse behavior. See the [MCP arguments and example](src/mcp-server/README.md#start-a-code-review).

When the main agent is running, the review starts alongside it in a separate
session. **New session** is forced, and Claude Code/Codex use locked **Plan**
permissions. Vibe keeps native permissions (Interactive by default), with
read-only Kōbō tools; this does not guarantee filesystem read-only access.
The main agent keeps running with its existing settings. The reviewer reads the
live worktree: files can change during the review, so its report describes that
uncertainty. The session picker distinguishes the reviewer from the main agent;
its chat, questions, permissions and subagents stay in that conversation.

Parallel reviews return the final report to the exact main session by default.
The receiving agent summarizes it and waits for instructions before applying fixes.
To keep the report in the review conversation, turn off **Return to the current
session after the review** or pass `return_to_session: false` to MCP. In a group
review, the default applies separately to each workspace with a running agent.
Kōbō checks whether the main agent is running when the review launches. If it
finishes during preparation, the review runs sequentially and only an explicit
request returns the report. If another session replaces the recipient, reopen
the review dialog to confirm the new destination.

The report is saved before native shutdown. During `closing`, targeted **Stop**
remains available, chat is disabled and no return is dispatched. Once the native
reviewer closes, the report becomes ready for delivery (or completed without return).
After a restart, an already saved closing report remains eligible for that return.
Explicitly resuming the captured source preserves its saved engine configuration
when the workspace default engine has changed; new sessions keep the workspace defaults.
The review panel shows progress and any return error. A ready, blocked or uncertain
return offers explicit retry/cancel controls; inspect the source conversation
before retrying an uncertain delivery. Restarting Kōbō interrupts a running
parallel review and preserves its history; a return in flight becomes uncertain.
**Close** on a completed/interrupted banner remembers that choice locally across
reloads for that review, without deleting its report. The reviewer view hides
selective subagent stop; **Stop** still stops the whole reviewer without stopping
the main agent.

When the main agent is idle, reviews use the sequential behavior below. Changing any of
these settings automatically enables and locks **New session**; with unchanged
settings Claude Code/Codex can continue the current session or start a fresh one explicitly.
Mistral Vibe reviews always use a fresh session and default to native **Interactive**
permissions. Their prompts forbid modifications, but they cannot guarantee filesystem
read-only access; Kōbō-managed tools remain restricted. See [Mistral Vibe](#mistral-vibe).

Enable **Return to the current session after the review** to resume the original
conversation with its original LLM settings and the reviewer's final summary.
This option requires an existing resumable session and is off by default. The
receiving agent summarizes the findings and waits for your instructions before
applying fixes. The complete review remains in its own session history.

With the option off, subsequent conversation continues with the review LLM.
Closing the browser or shutting down Kōbō preserves the automatic return. After a
server restart, Kōbō resumes the interrupted review and returns its summary to the
original conversation when capacity and quotas permit. A completed review waiting
to return keeps its summary. Explicitly stopping the agent cancels the return.

If the server stops during summary delivery and cannot confirm whether it arrived,
the chat displays a pending return with **Retry** and **Cancel**. Inspect the original
conversation before retrying: it may already contain that summary. A failed review
also keeps a recoverable return instead of silently losing it.

### Final review for auto-loop

Enable **Final review** in the creation form or the workspace's Auto-loop panel.
Configure the reviewer engine, model, reasoning effort and additional instructions
in advance. Workspace templates and remembered creation preferences retain these
settings. Each review uses a separate session: Plan for Claude Code/Codex, native
Interactive for Vibe. Kōbō grants allow only reads and scoped reports; Vibe does not
guarantee filesystem read-only access and may pause for human approval. The review
returns to the exact working session with its original LLM settings and permissions.

After all work and final checks pass, Kōbō launches the reviewer. Its structured
findings become tasks for the original agent to correct automatically. The agent
verifies the corrections and completes final checks, then Kōbō launches a fresh
review. This cycle continues until a review reports zero findings; the original
session receives the result before auto-loop completes. Repeated unchanged findings
trigger a diagnostic and bounded further attempts, then block for attention.
Closing the client or restarting the server preserves this cycle as well as the
return. A manual review outside auto-loop still summarizes and waits for your
instructions before applying fixes.

## Workspace templates and duplication

After creating a workspace, you stay on the creation form. Use **Open** in the
confirmation or select the workspace in the drawer to switch to it. Kōbō clears
the submitted mission details unless you edited the form while creation was in progress.
The next mission uses the project's permission and Git workflow defaults. Choices
you make while creation is in progress stay with the next mission. When entering
an unlisted repository, the field keeps the full path even if a saved project
has the same folder name.

A template is a named preset of the create-workspace form: project (optional),
source branch, branch type, engine, model, reasoning effort, permission mode,
auto-loop settings, description, tasks, acceptance criteria and tags. The workspace
name and working branch are never part of it - they are derived at each
creation - and neither are Notion / Sentry / PR URLs, which are one-off
context.

On the create page, **From a template** prefills the form with a saved preset:
only the fields the template carries change, the rest keeps its value. Once
applied, the select returns to **None**, so picking the same template again
re-applies it. A template that pins a project is listed only when that project
is selected.
**Save as template** captures the current form under a name; saving under an
existing name asks before overwriting. Templates are managed (rename, delete,
inspect) in **Settings → Workspace templates**; to edit one, load it on the
create page, adjust, and save it again under the same name.

Templates save the selected tags, including an explicit empty selection. Older
templates without a tags field leave the current selection unchanged. Removing
a tag from the global catalogue also removes it from every saved workspace
template (including catalogue changes through configuration import). Other
template fields and tags on existing workspaces are preserved. Stale clients
cannot save removed tags back into templates. If the template file is corrupt,
the catalogue change is refused and the file is preserved for recovery.

**Duplicate**, in a workspace's context menu, opens the create page prefilled
from that workspace - its settings, description, tasks and criteria (all reset
to "to do") - with the name suffixed "(copy)". Nothing is created until you
press Create, so the branch and name can still be adjusted. Duplication carries
the workspace's settings, description, tasks and criteria, but not the
brainstorm effort nor "skip setup script", which are creation-time choices.
Archived workspaces can be duplicated too.

Templates live in `<KOBO_HOME>/workspace-templates.json` (100 at most). A
corrupt file produces an error and is preserved; restore a valid file before
saving templates or changing the tag catalogue.

## Auto-purge worktree on PR merged

Purging a worktree frees its disk space (often hundreds of MB or GB worth of
`node_modules`, `vendor`, build artefacts, etc.) while keeping the workspace
discoverable: chat history and PR metadata are retained in the database, the
workspace is archived, and the worktree folder is removed from disk. By default
the worktree's `.ai` folder (notes, handoffs, images, attachments) is moved aside
first and kept; see
[Keeping the `.ai` folder of a purged worktree](#keeping-the-ai-folder-of-a-purged-worktree).

**Manual trigger**: workspace context menu → **Free disk space (delete worktree)**.
A confirmation dialog warns you before any destructive action.

**Automatic trigger**: Settings → Worktrees → **Auto-purge worktree on PR
merged**. When enabled, the pr-watcher fires `purgeWorktree(id)` on the
OPEN → MERGED transition, in addition to the existing auto-archive. Disabled by
default; opt in once you trust the restore flow on your machine.

**Child workspaces.** Settings → Worktrees → **Archive child workspaces when the parent PR merges** is enabled by default. Propagation starts only after the watcher automatically archives the parent on an open-to-merged transition. If the parent's agent is working, its own merge hook still runs and the descendants continue working. Closing a PR without merging it does not trigger propagation.

For each descendant, Kōbō waits for its agents, dev server and terminal to stop before archiving an active workspace. It runs the descendant's effective `prMergedScript` in that workspace's checkout. The script receives the descendant's workspace and branch variables and the **triggering parent's** `KOBO_PR_NUMBER` and `KOBO_PR_URL`, even when the descendant has no PR. Already archived descendants with an intact checkout can also run their hook. A previously purged checkout is skipped. When auto-purge is enabled, Kōbō waits for the hook before removing an owned worktree. Workspace history and parent links are retained. The watcher continues checking other projects while hooks run. If it cannot stop a descendant, Kōbō shows a warning and retries on a later check while the server is running. When the child’s own PR also merges in the same check, both distinct merge hooks finish before its worktree is purged.

### Keeping the `.ai` folder of a purged worktree

The `.ai` folder of a worktree holds files that Git does not track: the agent's
notes (`.ai/thoughts/`), handoff reports, the images and attachments of the chat,
and the Git conventions file. Removing the worktree used to delete them. By
default, a purge now moves the whole `.ai` folder aside before it removes the
worktree. Kōbō's temporary script folders (`.ai/.script-*`) are not kept, and
neither are untracked plans and specs under `docs/`.

**Where.** `<worktrees folder>/.kobo-kept/<workspace id>/.ai`. The worktrees folder
is the one set in Settings → Worktrees when the worktree is inside it. Otherwise
(the setting changed since the workspace was created) it is the worktree's
recorded path with its branch folders removed, which can leave a per-project
folder in the path, or the worktree's parent folder as a last resort. The purged banner of the workspace page
shows the exact path, with a copy button.

**Setting.** Settings → Worktrees → **Keep the .ai folder when purging a
worktree**, on by default (`keepAiFolderOnPurge`). It is read at each purge.
Turning it off does not remove copies that were already kept; they stay until the
workspace is restored or deleted.

**While the workspace is purged.** The kept files stay readable: the Documents tab
lists the notes and handoffs, document links in the chat open, and chat images
load. Plans and specs under `docs/` are not kept, so they are not listed.
Non-image attachments are kept on disk and come back at restore, but Kōbō does not
display them, purged or not. Uploading or deleting images and attachments is
refused until the worktree is restored.

**Restore.** The **Restore worktree** action, and the automatic detection of a
worktree you recreated by hand, both put `.ai` back into the worktree first. When
a file exists both in the kept copy and in the worktree, identical content drops
the duplicate. With different content, the file that Git checked out stays, the
kept file is left in the kept folder and a warning names it. The kept folder is
removed once everything is back; if something stays, it is not removed. If putting
the files back fails, the restore still completes and a warning gives the path of
the kept folder. An entry that cannot be placed (a file where the kept copy has a
folder, or the reverse) stays in the kept folder too, named in the warning. Each
warning is one toast, prefixed with the workspace name, that stays until closed
and has a copy button. It is sent to every open tab, whether or not that
workspace is open there, for the Restore action (and the MCP tool) and for the
automatic detection alike. An identical warning is shown only once within 10
seconds (the tab that clicked Restore receives it twice). It is shown even for a
workspace whose on-screen messages are muted: it says where the notes are and is
not an activity notification.

**If keeping fails.** When `.ai` cannot be moved (for example because some files
belong to another user), the purge stops with a message. The worktree stays on
disk, and anything already moved is put back. As when the folder removal fails,
the workspace is already archived and its agent and dev server are already
stopped. Fix the ownership, or turn the setting off, then purge again. An
automatic purge after a merged PR behaves the same, but shows nothing in the
interface: the reason is in the server log, and the workspace stays archived
with its worktree on disk. In the bulk purge action, such a workspace is counted
as processed and its warning appears in the warnings list.

**If the worktree folder cannot be removed.** The `.ai` folder was already moved
to the kept folder. Two cases, told apart by the warning you see:

- (a) The folder is no longer a registered checkout of the workspace. This is the
  usual case: Git de-registers the worktree even when deleting its files fails.
  `.ai` stays in the kept folder and the warning says `The .ai folder was kept in
  '<kept folder>'. It will be recorded when you purge again after cleaning the
  folder up.` Deleting the leftover worktree folder is safe here, as the failure
  message suggests: the notes are in the kept folder. Once it is cleaned up, purge
  again and Kōbō records the kept copy.
- (b) The folder is still a valid, registered checkout. `.ai` was put back into it
  and the warning says `The .ai folder was put back into '<worktree>'. Do not
  delete that folder by hand: purge again instead, so the notes are kept.` Do NOT
  delete it by hand in this case: purge again.

The "safe to delete" advice applies to case (a) only. (When the move itself fails, see "If keeping
fails" above: the worktree is intact and what was moved is put back.)

**If a purge meets an older kept copy.** When a regular file exists both in the
live `.ai` and in an existing kept copy (a leftover), identical content drops the
duplicate. With different content the live file keeps the name and the older kept
file is renamed beside it as `<name>.kept-<timestamp>`. Nothing is deleted.

**Delete.** For a purged workspace, the recorded kept folder is removed. For a
workspace that is not purged and whose worktree the delete removes, a leftover
kept folder at the computed location (for example from a failed put-back,
including entries that could not be placed) is removed after the worktree removal
succeeded, not when it failed. When the worktree is kept (an external or reused
worktree, or a delete that keeps it), nothing is removed, and if a leftover exists
the answer carries a warning naming it. When the worktree removal fails, nothing is
removed either, and a leftover gets a second warning ("left in place because the
worktree could not be removed"): remove it by hand once the worktree is cleaned
up. A folder that cannot be removed produces a
warning and does not block the deletion.

**Git.** When the `.kobo-kept` folder is inside the project, Kōbō adds it to the
repository's local exclude file, so it does not show up in `git status`.

Limits:

- `git clean -fdx`, or any manual clean-up of the worktrees folder, deletes the
  kept copies. The exclusion hides the folder from `git status`; it does not
  protect it.
- A `.ai` folder that Kōbō cannot move stops the purge (see above).
- A kept copy with files owned by another user may fail to be removed when the
  workspace is deleted. Kōbō reports a warning; remove the folder by hand.
- After a failed put-back (entries that could not be placed included), the copy
  stays on disk, and the restored workspace no longer records it. Deleting the
  workspace removes it, and a later purge merges it with the new content (see
  above). Kōbō looks for it at a location derived from the workspace's own worktree
  path when the setting no longer contains it, so it is usually still found after
  the setting changes; it can be missed when the new worktrees folder contains that
  path and so moves the location.
- Worktrees purged before this version have no kept copy.
- Kept copies live outside Kōbō's data folder, so they are not part of the data
  folder or of the VPS updater's backups.

### Restoring a purged workspace

Click **Restore worktree** in the workspace context menu or in the purged-worktree
banner. Kōbō recreates the checkout at its recorded path, then unarchives the same
workspace. Its conversation, tasks, sessions and lifecycle status are retained.
Restoration does not start an agent or dev server, run setup scripts, reinstall
dependencies, or re-enable auto-loop or cancelled schedules. If the `.ai` folder
was kept at purge time, it is put back into the recreated checkout (see
[Keeping the `.ai` folder of a purged worktree](#keeping-the-ai-folder-of-a-purged-worktree)).

Recovery uses the first available source:

1. The existing local working branch (including commits made since purge).
2. The `headCommitSha` captured at purge time, if the branch was deleted and the
   commit object is still available locally.
3. The exact working branch fetched from `origin`.

The local path works offline. Older purge records without a saved SHA remain
supported. Kōbō never substitutes the latest source branch or a merge commit for
missing work, resets an existing branch, or overwrites an occupied directory.
If no recovery source remains, the workspace stays purged and the UI explains
how to proceed. If Git still registers the missing worktree, repair that stale
registration manually before retrying.

**This is not a filesystem backup:** discarded uncommitted changes, ignored files
other than a kept `.ai` folder, local secrets and installed dependencies are not
recovered. Git objects are not
pinned against garbage collection; restoration cannot recover deleted history
that no longer exists locally or remotely. `mergeCommitSha` is historical metadata
and is not currently populated; `headCommitSha` is optional and best-effort.

Manual recovery remains available when the working branch was deleted remotely.
For example, GitHub retains PR head refs:

```bash
# Run from the project's repository, substituting the saved values.
git fetch origin "pull/<pr-number>/head:<branch-name>"
git worktree add "<original-worktree-path>" "<branch-name>"
```

Use the appropriate provider's recovery flow for a GitLab MR. Once the expected
worktree is recreated, the PR watcher detects it on its next 30 s tick. It verifies
the exact root, repository and working branch, puts a kept `.ai` folder back
(warnings are logged and shown as toasts, see above), then clears both purge fields
and `archived_at`, and emits `workspace:worktree-restored` to refresh the client.
Unrelated directories and checkouts are never automatically adopted.

### Permission errors during purge

Docker often leaves root-owned files in `node_modules` / `vendor` inside the
worktree (containers run as `root` by default). When Kōbō tries to remove them
it hits `EACCES` / `EPERM`. Kōbō now auto-recovers by spawning a throwaway
Docker container that runs `chown` to reclaim ownership of the worktree, then
retries the removal; the manual `sudo rm -rf` fallback is only shown when
Docker is unavailable or the retry still fails. See Settings → Worktrees →
**How purge works** expansion in the UI for the full guide (manual recovery
commands for already-broken worktrees, including `setfacl` and `chown -R`
alternatives).

**Prevention summary**:

- **Best**: configure your container to run as the host user (`USER`
  directive in `Dockerfile`, or `user: "${UID}:${GID}"` in `docker-compose.yml`
  with `UID`/`GID` exported).
- **Fallback**: pose a default ACL on the worktrees root so future files
  inherit access for your user: `setfacl -d -m u:$(whoami):rwX <worktrees-root>`.
  Works on ext4 / btrfs / xfs with standard Docker bind mounts; does NOT work
  on named Docker volumes, NTFS / exFAT / tmpfs, strict SELinux with `:Z`, or
  `userns-remap`.

## Conversation history retention (opt-in)

Every agent message, tool call and diff Kōbō displays is persisted in the
`ws_events` table so the activity feed survives a reload. At roughly 25 rows per
second per running session, that table is the one that grows without bound —
and SQLite never gives the space back on its own.

Kōbō can prune it, but **the feature is off by default and always has to be
turned on deliberately**: it permanently deletes conversation history, and a
silent loss of history is worse than a large file. Leave it off and nothing is
ever deleted, exactly as before.

**Settings → Worktrees → Conversation history retention** exposes two values,
both global (the database is single):

| Setting | Default | Meaning |
|---|---|---|
| Delete events older than (days) | `0` | Age above which an agent event is deleted. **`0` means retention is disabled — nothing is ever deleted.** |
| Events always kept per workspace | `0` | The most recent events of each workspace survive whatever their age. Set it (5000 is a good starting point) at the same time you enable retention, so an old but still-open workspace keeps a readable history. |

The prune runs **at server startup and every 24 hours** while the backend stays
running. Each pass reads the current settings, calculates the protected workspace
tails once, and deletes in batches of 500 rows on a dedicated worker. Preview
counts also run on that worker, so maintenance does not block HTTP or agent
event handling. Shutdown waits for the worker to finish its current batch and
reconcile affected metrics before closing the database.

Freed database pages are reused for new events. Live maintenance performs a
non-blocking WAL checkpoint and deliberately does not run a full `VACUUM`, which
would hold SQLite's writer lock and interrupt live agents. To return database
file space to the filesystem immediately, stop Kōbō and perform an explicit
offline SQLite `VACUUM` after making a backup.

**What it deletes:** eligible rows of `ws_events` — the recorded agent output.
Affected session metrics and the derived search index are reconciled with the
retained history. External MCP message receipts are kept independently.
**What it never touches:** workspaces, tasks, sessions, branches, worktrees, or
any file in your repositories.

Enabling retention — or shortening an existing window — asks for confirmation
first, and the dialog states how many of your recorded events the new window
would delete. Note that the first run is the largest one: switching a year-old
database to a 30-day window deletes eleven months in one go. Deleted events
cannot be recovered, and the server logs how many each prune removed.

## Concurrent agents

`maxConcurrentAgents` (global, fresh-install default `2`; `0` = no limit) controls admission of unattended agent sessions. Existing installations retain their configured value.

The limit applies to auto-loop iterations, cron, one-shot wakeups and quota retries. Every owned agent controller counts, including starting, manual and closing sessions. Manual starts and chat resumes are exempt from admission; this is not a hard global process limit.

An auto-loop workspace that finds no free slot stays enabled and waits. Confirmed
capacity release and lifecycle-guard release reconsider waiting workspaces.
It emits `autoloop:waiting-for-slot` so the
interface can say so rather than looking stalled.

Change the limit in **Settings → Agents**. Saving applies immediately: increasing
it, or changing a finite limit to `0`, immediately reconsiders waiting auto-loop
iterations and review returns through the normal admission checks. Cron, wakeup
and quota retries retain their existing timers and deadlines; their next admission
check reads the new limit. Reducing it never interrupts active sessions; new
automatic sessions wait until capacity becomes available. Progress and retry state
are preserved.

The setting also lives in `settings.json` under `global`:

```json
{ "global": { "maxConcurrentAgents": 3 } }
```

## External LLM access through MCP

An external MCP client can connect to `http://127.0.0.1:3000/api/mcp` using Streamable HTTP (use your backend's configured port). It can create workspaces with the same options as the form, diagnose and check out existing PRs, discover workspaces, read their conversations, send messages and answer pending questions. Workspace-bound stdio, global stdio and HTTP share the creation contract, including brainstorm settings, final auto-loop review, workflow policy, imports, existing worktrees and inline attachments. All three transports also expose archive, disk-space purge, permanent deletion with explicit branch confirmation, unarchive and recovery of purged worktrees. For managed (workspace-bound) sessions, create, delete, archive, unarchive, purge and restore are available only when `agentWorkspaceLifecycleEnabled` is on (see [Agent access to workspace lifecycle tools](#agent-access-to-workspace-lifecycle-tools)); external credentials are unaffected. See the [creation and PR guide](src/mcp-server/README.md#create_workspace) for fields, explicit checkout decisions and timeout/retry behavior.

Both `create_workspace` and `send_workspace_message` accept inline `attachments`
with `{name, mime_type, data_base64}`: 10 files, 50 MiB decoded total, same formats
as the interface. Messages may contain only attachments. Kōbō saves them in the
destination worktree and sends file/image references to the agent and chat.
Keyed retries include attachment identity and never upload or send twice. See
[Sending files and images](src/mcp-server/README.md#sending-files-and-images).

Every external MCP client, including loopback and global stdio clients, must use
a dedicated MCP key. The operator token and browser session cookie are not accepted
by `/api/mcp`. Send the MCP key as `Authorization: Bearer <key>`. The endpoint retains the same Host/Origin, network-access and
reverse-proxy policy. No network setting changes automatically.

Keys are independent, stored only as hashes and have explicit tool and workspace
grants, optional expiration and individual revocation. The default tool grant is
read-only; writes and destructive tools require an explicit grant. Each key must
select workspace IDs or deliberately grant all workspaces. An MCP key cannot
authenticate to operator REST, terminal or credential-management endpoints.

An authenticated operator manages credentials through `/api/mcp-credentials`:
GET lists metadata and available tools; POST accepts `name`, optional `tools`,
`workspaceIds` or `allWorkspaces: true`, and optional ISO `expiresAt`; DELETE
`/api/mcp-credentials/<id>` revokes one key. Creation returns the raw `token` once.
Do not send that token to logs, commit it, or reuse it as the operator credential.

See [Connect an external LLM](src/mcp-server/README.md#connect-an-external-llm) for connection examples, tool arguments, cursor polling and authentication details.

The **External LLM access (MCP)** panel within global Network access settings
provides HTTP/stdio configuration templates. Supply the dedicated MCP key for the
intended client. Client names are display labels, not permission identities.

External senders can supply `idempotency_key` once per intended message and reuse it on retries. The durable receipt survives backend restarts and event retention. An uncertain delivery is explicitly reported and never automatically sent again; see the MCP guide for response codes and limitations.

## Session progress bars

**Settings → Agents → Show progress bars** (`showProgressBars`) is enabled by
default. Saving this global preference hides or restores the panel immediately in
the current client; other clients receive it on their next settings refresh.
Hiding the panel does not stop reporting, dismiss activities or reset their
success expiry timer. Individually dismissed bars stay dismissed when re-enabled.

Agents can report long-running tests, builds or reviews through the
`create_progress_bar`, `update_progress_bar`, `finish_progress_bar` and
`list_progress_bars` MCP tools. These tools are available through the workspace
MCP server, global stdio and the external HTTP endpoint. External clients select
an existing workspace and session; reporting progress never launches an agent.

Bars appear above the message input for the **selected session**, even while you
scroll its conversation. Each has an activity label, an optional current step,
and either measured progress or an indeterminate indicator. Three bars are shown
initially; **See others** expands a bounded list. Progress is reported by the
agent, not measured automatically by Kōbō, and does not validate workspace tasks
or acceptance criteria.

A successful bar disappears five seconds after its recorded completion. Failed
activities stay visible until you dismiss them. Closing a bar only hides that
indicator: work continues, later updates cannot bring it back, and new activities
still appear. Dismissal is saved on the server and shared across browser tabs
and reloads. Reconnecting does not restart the success display timer.

If an internal reporter's agent runtime closes before completion, its bar shows
that **reporting was interrupted**. This does not prove that an independently
running shell command was cancelled. On server restart, internal reporters from
the previous process are interrupted; external reporters may still be running
elsewhere, so their last state is preserved. A new internal launch uses a new
reporting identity.

Workspace launch instructions require the full reporting lifecycle: create a
bar, keep its returned ID and sequence, update that same bar at actual phase
changes and meaningful completed milestones, and finish it before the final
report once the outcome is known. Even without a measurable percentage, agents
must update the current step; omitting both numeric values preserves
indeterminate progress. No percentage is inferred from tool calls, elapsed time
or model activity. Unchanged updates, polling and timer-driven reporting loops
are not requested.

Parents pass this lifecycle to subagents, which report and finish their own
activities before returning. When a restricted subagent cannot access the tools,
its parent reports observed milestones and the outcome on its behalf, without
duplicate bars. Yielding while background work continues does not mean success.
Reporting permissions do not grant permission to edit project files or complete
tasks during a review. These instructions guide the model; they cannot guarantee
that it reports every milestone. Updated guidance applies on the next launch or
resume, not retroactively to an already running agent.

The service retains at most 1,000 indicators per session, with at most 32 running
at once. Hidden records are retained so retries cannot recreate dismissed bars.
When a bar has no numeric total, the UI explicitly says **Progress not quantified**.
After two minutes without a newer report it shows **No update for N min**. This
is the age of the last received report, not proof that work stopped. The display
clock does not poll the server or manufacture progress.

Claude launches with progress tools also receive a bounded `PostToolUse` reminder:
once on creation, then after at least eight subsequent tool completions and one
minute without a report. Reminders are scoped to the producing agent/subagent,
use the last observed sequence, and follow an explicit reporting handoff. They
are advisory: no extra tool calls, automatic percentages or blocking stop hooks.
Codex and external clients retain the shared MCP reporting guidance. Agents must
supply measured counts when a real test total or fixed checklist is available;
step-only updates correctly change the description without filling the gauge.

The [MCP progress guide](src/mcp-server/README.md#session-progress-tools) documents
arguments, ordering, retry behavior and update limits.

## Persistent memory

Kōbō stores deliberate, concise facts in SQLite, independently of Claude Code's native memory and provider chat history. Claude Code, Codex and Mistral Vibe read the same Kōbō scopes, so facts can follow a mission across engines. The incremental v55 migration preserves existing entries/proposals while extending engine provenance. There is no background transcript extractor or extra LLM call: agents must deliberately use the memory tools to save useful knowledge.

Choose the global behavior in **Settings → Memory**. New and upgraded installations default to **Hybrid**:

| Mode | Agent reads | Agent writes |
|---|---|---|
| Manual | Reads applicable notes | No writes or proposals |
| Hybrid | Reads applicable notes | Applies workspace notes; proposes project/global changes for human review |
| Automatic | Reads applicable notes | Applies changes to the explicitly selected scope |

The setting is global, and is checked on every operation; changing it does not delete data, approve pending proposals, or revive rejected proposals. Read-only review and handoff-report launches cannot write even in Automatic mode. Human CRUD, proposal decisions, promotion and clear remain explicit actions.

Memory is isolated at three levels:

- **Global**: available to all workspaces.
- **Project**: shared by workspaces using the same normalized configured repository path (not branch, display name or worktree path).
- **Workspace**: available across that workspace's sessions and retained through archive/worktree purge.

Settings can browse and clear each stored scope independently. The workspace drawer shows applicable entries, current-session delivery records, pending proposals and the operation journal; its clear action only clears that workspace scope. Clear removes active entries and proposals in that exact scope, increments its generation, and prevents delayed writes carrying the previous generation. Deleting a workspace deletes its workspace scope and launch records but retains global/project memory; project scopes remain selectable even if no workspace currently uses that path. The journal keeps bounded action/provenance metadata, not deleted note bodies. Clearing memory cannot retract text already sent to an agent or erase provider conversation history.

Hybrid changes to project/global memory are proposals until a human approves them. Approval uses revision/generation checks; stale proposals remain reviewable and cannot silently overwrite concurrent edits. Promotion copies a note to a wider scope and preserves the source; conflicts are surfaced rather than overwritten. Changing modes never auto-approves pending proposals.

### Bounded context and retrieval

The workspace creation prompt explicitly introduces the memory tools and their scope/mode restrictions. Unchanged resumes send neither repeated guidance nor an empty memory section and consume no bootstrap budget. Content-free fingerprints track guidance and scope/revision changes; a mode/permission change refreshes guidance, and confirmed compaction opens a new epoch. A new user message alone does **not** reset the budget. Previously consumed budget is not refunded. Empty tool errors receive a UI-only explanation without adding repeated text to the model's context.

**Settings → Memory → Memory limits** controls the global retrieval budgets, startup injection, fragment size, note/title size and pagination. Save with the settings page's existing Save action; Restore defaults only updates the draft until saved. Existing installations retain the defaults below.

| Setting | Default |
|---|---:|
| Startup injection target / byte ceiling | 1,000 estimated units / 6,000 bytes |
| MCP response target / hard ceiling | 1,000 / 1,500 estimated units |
| Conversation retrieval budget / denial reserve | 8,000 / 500 estimated units |
| Read fragment | 60 Unicode code points |
| Note body / title maximum | 3,000 / 160 characters |
| Default / maximum page size | 50 / 100 results |
| Serialized MCP response ceiling | 12,000 bytes |

These are volume limits: **there is no separate maximum number of reads**. Limits apply to subsequent operations in both native sessions and external MCP, without restarting Kōbō or resetting consumed volume. Lowering a budget can immediately prevent further reads. Once a terminal denial has been issued, raising the budget does not reopen that exhausted ledger: use **Reset all reading budgets** in Settings → Memory, start a new conversation, or compact the native conversation. The button immediately resets consumption for all current native conversation budgets and external MCP handles while preserving saved limits, notes and delivery history. If a startup limit cannot fit the minimal memory guidance, that launch omits the injection and leaves memories available through MCP instead of preventing the agent from starting. Existing notes are never truncated or deleted when size limits shrink; subsequent writes must satisfy the new limits. Byte and estimated-unit ceilings both apply, so increasing one alone may not increase output.

Settings reject fractional, out-of-range or inconsistent limits (response target above its ceiling, default page above its maximum, or a startup/response target exceeding the conversation budget minus the denial reserve). Protocol framing headroom and the 1,000-unit body-free control reply cap remain safety constants. Larger budgets consume more model context; the estimates are conservative UTF-8 accounting, not actual provider tokens.

By default, at launch, Kōbō adds a compact ranked index/excerpt within a **1,000 estimated-token** bootstrap target. Individual memory tool responses target **1,000 estimated tokens**, hard-cap at **1,500**, and a native conversation/context epoch has a **8,000 estimated-token** cumulative retrieval-output ceiling. These are conservative memory budgets, not provider context-window sizes or a measurement of total conversation occupancy. Serialized output—including JSON escaping, structured MCP content and framing—is also guarded by byte limits.

Saving is independent of retrieval: `remember` and `list_memory_scopes` remain available even in an existing conversation whose retrieval budget is exhausted. Their responses contain only compact receipts/scope metadata, never saved bodies, are capped at 1,000 estimated tokens per call, and report `budget.chargedTokens: 0`. They do not spend or reset the retrieval ledger. This also applies to their validation errors and to external MCP. Manual/read-only restrictions, Hybrid proposals, scope permissions, revocation and revision/generation checks still apply. These control replies are **not** covered by the cumulative retrieval ceiling; repeated calls still add small messages to the model context, so agents should not poll or repeat unchanged writes.

The index may omit entries; it reports omission counts and agents can retrieve relevant notes with bounded search/read tools. Large note bodies use explicit character-range fragments and stable cursors. Listing/search returns compact metadata for unchanged entries; explicit full reads/fragments consume budget. Resume does not blindly resend unchanged notes: only new/changed material and a compact reminder may be added within the remaining allowance. A confirmed compaction starts a new memory epoch. Unknown or failed dispatches are charged conservatively; Kōbō does not automatically replay them.

With the default settings, the native conversation ledger allows up to **7,500 tokens of regular retrieval output** and retains a **500-token terminal-receipt reserve**, for a hard **8,000-token cumulative retrieval** ceiling. One bounded exhaustion/denial response may use that reserve; later exhausted MCP reads return `isError: true` with an empty `content` array instead of repeating a free error indefinitely. Internal `/api/memory/agent` callers receive a small suppression marker so the workspace bridge can emit the same empty MCP error response. Each final serialized envelope also has a separate **12,000-byte hard ceiling** and includes **96 bytes of framing headroom** in its charge.

An external MCP client uses the same memory tools and current database via `/api/mcp` HTTP or the global stdio server. `list_memory_scopes` returns each selectable scope's ID, level, generation and revision; use the current generation in `remember` and rediscover after a clear/conflict. External clients choose their target explicitly and do not need a bound workspace or native engine session. In Manual mode external writes are denied; Hybrid applies workspace writes and proposes broader changes; Automatic applies the requested scope. External provenance records a display client name and HTTP/stdio transport, not an authenticated identity. No delete, approve or clear tool is exposed to MCP clients.

Because `/api/mcp` is stateless, an external client should reuse the opaque `memory_context_id` returned by memory calls to carry its cumulative retrieval allowance across tool calls. By default, external retrieval responses share the 7,500-token allowance and a single bounded 500-token denial reserve; after the one terminal denial, later reads return `isError: true` and empty `content`. Scope discovery and saving remain available with bounded control replies. The handle is budget bookkeeping, not authentication; it cannot reference an internal native-conversation ledger. Kōbō cannot observe an external model's full context or compaction, so it cannot infer that a new ID means an empty LLM context. Keep the same ID for one external conversation and start a new one only when appropriate. Mutation calls are not retried automatically; after an uncertain result, inspect the receipt/state before deciding whether to retry.

The workspace-scoped MCP capability is read-only for plan/review/report launches and is revoked as soon as stopping begins. Its token limits attribution and scope within Kōbō; it is not an operating-system sandbox for an agent with broader tools. See the [MCP memory tool guide](./src/mcp-server/README.md#persistent-memory-tools) for arguments and result details.

## Kōbō update checks

The backend checks the package's npm `latest` release at startup and then every **20 minutes**, even with no browser open. All connected interfaces receive the result through the existing update banner, without reloading the page. Reconnecting clients retrieve the current snapshot.

Checks share one request across browser tabs, have a five-second deadline, and do not interrupt running agents when the registry is unreachable. A transient error preserves the last known valid version until the next check. Dismissing the banner hides that version; a newer release appears again. The post-install What's New dialog remains separate.

These checks report availability only: they do not install packages or restart Kōbō automatically.

On a VPS Docker deployment, an operator can opt in to updating from the changelog page (**Update Kōbō** button). It needs a one-time `sudo <stack>/bin/kobo-update --install-ui-trigger --directory <stack>` on the host, always installs the latest stable release, and offers no recovery from the interface. Skipping the backup and stopping running agents are each off unless the host allows them with `--allow-skip-backup` and `--allow-stop-agents` on that install command. There is no Kōbō setting for it: see [Update from the interface](./docs/deployment-vps.md#update-from-the-interface) and its [trust boundary](./SECURITY.md#update-from-the-interface).

## Network access

By default, Kōbō binds its HTTP and WebSocket server to `127.0.0.1` (localhost
only). Network access is an **opt-in** feature that re-binds to all interfaces
(`0.0.0.0`) so you can control Kōbō from another device on the same LAN: a
phone, a tablet, a second computer.

**Default posture: disabled.** Localhost API/WS connections bypass the token gate
unless **Behind a reverse proxy** is enabled. `/api/health` remains exempt in
either mode; Host/Origin checks apply separately.

### Production vs. development mode (important)

The setting controls the backend, not the separate development server:

- **Production** (`npm start`, or `npx @loicngr/kobo`): a single Kōbō process
  serves both the UI and the API on one port, so the bind address follows this
  setting directly: disabled → `127.0.0.1` (invisible on the LAN, connections
  refused), enabled → all interfaces + token gate. Behind-a-reverse-proxy mode
  also removes the loopback exemption.
- **Development** (`npm run dev:all`): the Quasar/Vite dev server runs as a
  **separate process** (port 8080) and proxies `/api` + `/ws` to the backend over
  `localhost`. The backend toggle does not set Vite's listening address.
  Proxied requests use the loopback token exemption unless proxy mode is enabled;
  Host/Origin checks still apply. To keep development local, explicitly set
  `devServer: { host: '127.0.0.1' }` in `src/client/quasar.config.ts`. Use a
  production build for remote access through Kōbō's normal network settings.

### Enabling network access

1. Open **Settings → General → Network access**.
2. Toggle **Enable network access** on.
3. A banner appears: **"Kōbō must be restarted to apply this change."** Restart
   Kōbō; the server cannot re-bind a live port without restarting. The banner
   stays visible until the restart happens so you don't miss it.
4. After restart, Kōbō listens on all interfaces. Your LAN IP addresses (one
   per network interface) are listed in the same Settings panel.

To disable network access, toggle it off and restart again.

### The network access token

When network access is enabled, remote API and WebSocket access requires
operator authentication. The shared operator token opens a browser session;
external MCP clients use separate scoped credentials.

- **Auto-generated**: Kōbō generates a random token the first time you enable
  the feature. You never have to type one in.
- **Where to find it**: Settings → General → Network access → **Token** field
  (always masked; use the copy button).
- **Regenerate**: the **Regenerate** button creates a new random token and
  invalidates any device already using the old one. Useful when a device is
  lost or you rotate credentials.
- **Not exported**: the token is excluded from any config export / backup
  bundle, because it is a per-machine secret tied to this installation.

### Connecting a remote device

**Option A: QR code (recommended for phones)**

The Settings panel shows a QR code using a URL fragment (`#token=<token>`),
which browsers do not send in HTTP requests. The client immediately removes the
fragment and exchanges the token for a 12-hour HttpOnly, SameSite=Strict session
cookie (Secure for a configured HTTPS proxy). The operator token is not retained in localStorage.
Previously stored tokens are removed during migration. Use QR links only on
trusted devices; do not publish or bookmark a credential-bearing link.

**Option B: manual URL**

1. Copy one of the LAN URLs shown in the Settings panel (format
   `http://<lan-ip>:<port>/`).
2. Open it on the remote device.
3. A login dialog appears: paste the token from the Settings panel. On a trusted
   device, optionally select **Remember this device for 30 days**, then confirm.
4. The HttpOnly session cookie authenticates subsequent visits until expiry or revocation.

Without the checkbox, sessions last 12 hours and end when Kōbō restarts. With it,
the session lasts 30 days from login and survives browser and Kōbō restarts,
including updates, provided the same Kōbō home/database and authentication policy
are retained. Clearing site cookies or using private browsing can remove it.
The operator token is never saved in localStorage or sessionStorage: the browser
holds only a host-only HttpOnly session cookie. Kōbō stores its hash, expiry and
policy fingerprint in SQLite, not the session secret. Logging out revokes that
session; rotating the operator token, disabling network access or changing proxy
mode revokes all sessions. WebSocket connections renew at least every 12 hours
without asking for the token while the remembered cookie remains valid.

On mobile/PWA foreground return, network recovery or authentication renewal,
Kōbō replaces stale connections, obtains a fresh one-use WebSocket ticket and
resynchronizes the conversation. Ticket acquisition plus the socket handshake
has a 20-second deadline; failures retry with bounded backoff. Late events from
an older connection are ignored. User messages are never resent automatically;
uncertain deliveries retain the existing error/reconciliation behavior.

QR/bootstrap logins keep the default 12-hour duration; remembering a device
requires the explicit checkbox in the login dialog.

**Host machine (localhost)**: connect to `http://localhost:<port>` as usual.
No token is needed unless **Behind a reverse proxy** is enabled.

### Token transport

| Connection type | Authentication |
|---|---|
| Browser API requests | HttpOnly session cookie after login |
| Operator scripts / REST | `X-Kobo-Token: <operator-token>` header |
| External MCP HTTP (`/api/mcp`) | Dedicated MCP key as `Authorization: Bearer <key>` |
| Browser WebSocket connections | Short-lived, single-use ticket in the upgrade URL, bound to its WS path |

The browser handles session and ticket exchanges automatically. Tickets expire
after 60 seconds and cannot be replayed, reused for a different terminal, or used
after their session expires. The permanent operator token is no longer accepted
in a WebSocket query string. Rotation, disabling network access or changing proxy
mode invalidates browser sessions, pending tickets and existing main/terminal
WebSocket connections. Agent processes are not stopped by credential revocation.
Server restart also expires browser sessions.

The IP address used for the loopback exemption is taken **from the OS socket**,
never from forwarded headers (`X-Forwarded-For` etc.), so a remote client cannot
spoof a loopback address to bypass authentication.

### Reachable addresses

Kōbō only answers to the names it is legitimately reachable at: `localhost`,
`127.0.0.1`, `::1`, `0.0.0.0` and — once network access is enabled — its own
non-internal addresses, IPv4 and IPv6 alike. A request carrying any other
`Host` gets a **403 `forbidden host`**. Note that Settings lists only the IPv4
URLs, since those are the ones meant to be read off a screen or scanned; the
IPv6 addresses of the same machine are accepted too.

This is what stops DNS rebinding: a page you visit can make its own domain
re-resolve to `127.0.0.1`, after which the browser treats Kōbō's responses as
same-origin and can read them — your settings, your workspaces — and can open
`/ws/terminal/<id>`, which is a real shell on your machine. The connection
genuinely comes from loopback, so the token gate lets it through; only the
`Host` and `Origin` headers tell it apart from your own tab.

The `Origin` check closes cross-site writes and the WebSocket terminal. A page
on another site can reach `http://localhost:3000` with a legitimate `Host`, and
while it cannot read the reply, the write would otherwise land. The rule is that
the page must have been served by us: its origin has to match the `Host` of the
same request, otherwise it gets **403 `forbidden origin`**. That holds however
you reach Kōbō, including through a remapped port such as `docker -p 3001:3000`
or an `ssh -L` tunnel. A request carrying no `Origin` at all is allowed:
browsers always send one on a write or a WebSocket handshake, so its absence
means a command-line caller.

Practical consequences:

- **Reaching Kōbō by a custom hostname does not work** (`http://my-nas.local:3000`,
  a `/etc/hosts` alias, a container name). Use the LAN IP shown in Settings, or
  turn on [behind a reverse proxy](#behind-a-reverse-proxy) mode.
- **In Docker, the LAN IP shown in Settings is the container's**, not the host's,
  because Kōbō reads its own interfaces. Reaching a containerised Kōbō from
  another device on the LAN therefore requires behind-a-reverse-proxy mode,
  which `docker-compose.example.yml` and `docker-compose.local-traefik.yml`
  already set. `docker-compose.local.yml` does not need it: it is opened at
  `http://localhost:3000` from the host, which is allowed as-is.
- **`/api/health` is exempt**, so a Docker or Compose healthcheck reaching it
  through the service name keeps working. `/api/health/logs` and
  `/api/health/report` are not exempt.
- **A page served from another loopback port is not trusted.** Being on
  loopback is not enough: Kōbō starts a dev server per workspace, on a loopback
  port, serving whatever code an agent just wrote, and such a page must not
  count as the real interface. In development the Quasar dev server is the one
  exception, since it proxies to the backend and so never matches the `Host`;
  the `dev` npm script declares it through `KOBO_DEV_CLIENT_ORIGIN`.
- **Behind-a-reverse-proxy mode requires a declared public hostname.** Set
  `KOBO_NETWORK_ACCESS_PROXY_HOST`; missing or invalid configuration rejects
  public requests. Internal loopback clients remain reachable but still require
  authentication. The bundled proxy Compose files configure this explicitly.

#### `KOBO_NETWORK_ACCESS_PROXY_HOST`

Set it to the public origin your proxy serves Kōbō under. This is required in
behind-a-reverse-proxy mode:

```yaml
environment:
  - KOBO_NETWORK_ACCESS_ENABLED=true
  - KOBO_NETWORK_ACCESS_BEHIND_PROXY=true
  - KOBO_NETWORK_ACCESS_PROXY_HOST=kobo.example.com
```

A bare hostname means HTTPS. For a nonstandard port, set the complete origin,
e.g. `https://kobo.example.com:8443`. Browser Origin checks compare the scheme,
hostname and port exactly. Local HTTP proxy staging must explicitly declare
`http://kobo.localhost`. Paths, credentials, query strings and fragments are
invalid. Loopback healthchecks and authenticated internal calls remain reachable.
Leaving this variable unset rejects public proxy traffic.

### Browser response protections

The server sends `Content-Security-Policy: frame-ancestors 'self'` and
`X-Frame-Options: SAMEORIGIN`, preserving Kōbō's split panes while blocking
embedding by another site. It also sends `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer` and `Cache-Control: no-store` for API responses.
The public HTTPS Compose examples add one-year HSTS at Traefik, without applying
it to subdomains or HTTP-only local staging. Kōbō does not trust forwarded headers
to decide whether a connection is HTTPS. A broader script/style CSP is not enabled;
it needs separate compatibility testing with Quasar and Monaco.

Application limits apply per OS peer address (forwarded addresses are not trusted):
3,000 API requests per minute and 20 login attempts per minute. Requests exceeding
these limits receive HTTP 429. MCP permits 32 concurrent requests, with at most
four bodies larger than 1 MiB or of unknown/chunked length; ordinary attachment
uploads also have four slots. Authentication runs before body buffering. Main
WebSocket messages are capped at 1 MiB, terminal messages at 128 KiB; sockets
have per-peer and global caps and inbound message-rate limits. Behind a proxy,
clients share the proxy peer's bucket, so configure client-IP limits at the proxy
for deployments with many simultaneous clients.

### Security caveats

> **Network access is designed for trusted local networks only.**

- **No HTTPS / no TLS.** Kōbō's built-in server serves plain HTTP. The token
  travels in cleartext on the network. Anyone who can observe your LAN traffic
  (e.g. another device on an open Wi-Fi network) can capture it.
- **Not suitable for internet exposure.** Do not open the Kōbō port on your
  router or firewall. If you need access over the internet, place a terminating
  HTTPS reverse proxy (nginx, Caddy…) or a zero-config VPN (Tailscale, WireGuard)
  in front of Kōbō yourself. Kōbō is not responsible for that layer.
- **A loopback reverse proxy requires the proxy setting.** Enable
  [Behind a reverse proxy](#behind-a-reverse-proxy) to disable the loopback
  exemption, configure the expected proxy hostname, and terminate TLS at the
  proxy. Without that setting, requests forwarded from loopback bypass the token.
- **The Vite development server has its own network exposure.** The backend
  toggle does not control its listener or secure its development assets. See
  [Production vs. development mode](#production-vs-development-mode-important)
  above; use production (`npm start`) for the normal remote-access setup.
- **Single shared token.** All remote devices share the same token. Regenerating
  it disconnects every device at once; there is no per-device revocation.

### Behind a reverse proxy

The loopback bypass described above — any request from `127.0.0.1`/`::1` is always allowed,
token or not — becomes unsafe the moment a reverse proxy (Traefik, nginx, Caddy…) sits in front
of Kōbō. In a typical Docker Compose deployment, Traefik and Kōbō run as separate containers on a
shared network; every request Kōbō sees originates from the proxy, and depending on the network
path it can be indistinguishable from a genuine loopback request. Without this setting, anyone who
can reach the proxy publicly gets unauthenticated access to Kōbō, silently.

**Enable it**: Settings → General → Network access → **Behind a reverse proxy** (only visible once
Network access itself is enabled). No restart needed — unlike the main Network access toggle, this
one only changes the per-request auth decision, not the listening address.

**What changes**: the loopback bypass is disabled for API requests and WebSocket
upgrades, including those from the host itself. For example, requests to
`http://localhost:3000/api/workspaces` now need `X-Kobo-Token: <token>`.
The application shell remains public so it can display the login dialog, and
`/api/health` remains exempt for healthchecks.

For the concrete Docker setup (which compose file, which env vars, which volumes), see
[Docker deployment](#docker-deployment) below.

## Docker deployment

Kōbō ships an official `Dockerfile` and four Compose examples. Choose whether you
want to reuse host credentials or start an independent instance, and whether
Traefik already exists. Build the image from a source checkout before starting.

### Choosing a compose file

| File | Topology | Use it for |
|---|---|---|
| [`docker-compose.local.yml`](./docker-compose.local.yml) | Kōbō only, port `3000` published directly. No Traefik, TLS, published SSH port or Docker socket. | Trying Kōbō out or poking at a change locally — the fastest path to a running instance. |
| [`docker-compose.local-traefik.yml`](./docker-compose.local-traefik.yml) | Traefik in front, Kōbō never on a published port, `kobo.localhost` (auto-resolves to `127.0.0.1`, no `/etc/hosts` editing). | Rehearsing the exact reverse-proxy topology/auth/mount setup locally, before touching a real VPS. |
| [`docker-compose.vps.yml`](./docker-compose.vps.yml) | Kōbō only, existing external Traefik network, persistent `/root`, no published ports or host credential mounts. | A fresh, independent remote instance; follow the [VPS guide](./docs/deployment-vps.md). |
| [`docker-compose.example.yml`](./docker-compose.example.yml) | Traefik + Let's Encrypt (real domain, real TLS), SSH access, optional Docker-socket passthrough. | The reference for an actual production deployment (VPS behind a reverse proxy). |

The optional [`docker-compose.preview.yml`](./docker-compose.preview.yml) overlays
the VPS setup with an authenticated HTTPS application preview service. It is not
a standalone stack. See [preview deployment](./docs/dev-server-preview.md#vps-through-traefik),
including the single-file configuration required by `kobo-update`.

All four use the same underlying image (`docker build -t kobo:local .` from the
repo root). The original three mount provider/Git configuration from the host;
the VPS example keeps independent credentials in a persistent container home.
The VPS example uses `kobo-vps-entrypoint`: it prepares the dedicated home volume
then drops to `KOBO_UID:KOBO_GID` before starting Node, without `sshd`. The original
files use the image entrypoint, which starts `sshd` even when port 22 is not published.
See the [VPS runtime user and migration procedure](./docs/deployment-vps.md#runtime-user-and-existing-installations)
and [project/skills operations guide](./docs/vps-projects-and-skills.md).

### The image

Multi-stage `Dockerfile`, `node:26.12.1-slim` base:

- **Build stage**: installs root, client, and PWA deps, then runs `npm run build` (client via Quasar, server via `tsc`).
- **Runtime stage**: production deps only, plus OS tooling the agents and forge CLIs need — `git`, `openssh-client` + `openssh-server`, `ripgrep`, `fd-find`, `jq`, `curl`, Python + build tools, the Docker CLI, Compose and Buildx plugins (talk to a mounted host socket, see [Volumes](#volumes)), netcat (`nc`), `gh`, `glab`, `tmux`, `vim`/`nano`, and more for interactive shell use.
- **Global CLIs**: `@anthropic-ai/claude-code` and `@openai/codex` are installed globally for interactive login (`claude /login`, `codex login` over SSH) — separate from Kōbō's own bundled SDK/subprocess usage, which needs no global install.
- **`git config --system --add safe.directory '*'`**: legacy Compose examples run as root while mounted repos retain the host UID; the VPS example instead uses a matching non-root UID. The image still pre-trusts mounted Git repositories. This broad trust is for a single-user environment, not a multi-tenant host.
- **`HEALTHCHECK`**: `curl -f http://localhost:$SERVER_PORT/api/health` every 30s. `/api/health` is exempt from the network-access token gate unconditionally (even with `networkAccessBehindProxy` on) — Docker's `HEALTHCHECK` process has no way to supply the runtime-generated token, and without the exemption a "behind a reverse proxy" container never reports healthy, which makes Traefik's Docker provider filter it out of its router table entirely (Traefik drops unhealthy/starting containers from routing).
- **`EXPOSE 3000`**, `ENV SERVER_PORT=3000`, entrypoint `docker-entrypoint.sh` → `npm start`.

Build once: `docker build -t kobo:local .`

### Environment variables (Docker)

The VPS template accepts `KOBO_UID` and `KOBO_GID` (positive numeric IDs, default
1000); the installer defaults to the invoking host user's IDs. It retains
`HOME=/root` for volume compatibility and adds the mounted Docker socket's group
when applicable. Use `docker compose exec kobo kobo-vps-entrypoint --exec <command>`
for logins, skills and project tooling as that user. It also sets
`NODE_ENV=development` and `NPM_CONFIG_INCLUDE=dev` for project subprocesses;
Kōbō continues serving its prebuilt UI/server. The base image retains its
production default for other deployment layouts.

Beyond the [general environment variables](#environment-variables), these matter specifically for a container deployment:

| Variable | Where it's set | Purpose |
|---|---|---|
| `KOBO_HOME` | all four Compose files | Kōbō state at `/root/.config/kobo`, inside a named volume; survives `docker compose down` without `-v`. The VPS example persists all of `/root`. |
| `KOBO_NETWORK_ACCESS_ENABLED` | all four | Binds Kōbō to `0.0.0.0` inside the container at boot — required, since a Docker-forwarded or Traefik-proxied connection never looks like true loopback from Kōbō's point of view, even locally. Without it the container's `127.0.0.1`-only default blocks every external route. |
| `KOBO_NETWORK_ACCESS_BEHIND_PROXY` | `local-traefik.yml`, `example.yml`, `vps.yml` | Disables the loopback-trust bypass entirely — needed whenever a reverse proxy sits in front, since every request now looks like it comes from the proxy. Not set in `local.yml`, which publishes Kōbō's port directly with no proxy in between. |
| `GH_TOKEN` / `GITLAB_TOKEN` | `example.yml` (bring your own via `.env`) | Optional non-interactive auth for `gh`/`glab` inside the container. A CLI browser/device flow can also be completed from your PC. Expiring GitHub App tokens need a [renewable helper](./docs/deployment-vps.md#github-app-bot-authentication), not a static token in `.env`. |
| `KOBO_PROJECTS_DIR` | Compose interpolation on the host | Original three: source for `/projects`, default `./kobo-projects`. VPS: required existing absolute directory, mounted at the **same path** in the container for host-Docker bind mounts. |
| `KOBO_DOMAIN` | `vps.yml`, Compose interpolation | Public hostname used in the Traefik rule and `KOBO_NETWORK_ACCESS_PROXY_HOST`; required, without `https://`. |
| `TRAEFIK_NETWORK` / `TRAEFIK_ENTRYPOINT` / `TRAEFIK_CERTRESOLVER` | `vps.yml`, Compose interpolation | Existing Traefik names; defaults `web` / `websecure` / `letsencrypt`. Adapt to your proxy. |

Both `KOBO_NETWORK_ACCESS_ENABLED` and `KOBO_NETWORK_ACCESS_BEHIND_PROXY` are read once at boot —
this is what lets the container come up fully configured with no manual Settings-UI step (there's
no browser to click through on a fresh headless deploy). The auto-generated token still needs to be
retrieved once — see [Token / login flow](#token--login-flow).

### Volumes

| Mount | RO/RW | Purpose |
|---|---|---|
| `kobo-home:/root` (`vps.yml`, named volume) | RW | Independent Kōbō, Claude/Codex, optional Vibe native state, Git and forge state. Authenticate inside the container; no PC credential files are required. |
| `<name>-data:/root/.config/kobo` (named volume) | RW | Kōbō's own state — SQLite DB, `settings.json`, etc. Named (not bind-mounted) so it survives `docker compose down` without `-v`, and so it can be deliberately **shared** across compose files by reusing the same volume name (see the two local files, both `kobo-test-data`). |
| `${KOBO_PROJECTS_DIR:-./kobo-projects}:/projects` | RW | Your project repositories. Ensure the configured worktree directory is also persistent. For project Docker bind mounts, use the VPS example’s identical host/container paths; see the [path setup](./docs/deployment-vps.md#optional-project-docker-environments). |
| `${HOME}/.ssh:/root/.ssh` | RO | Git SSH auth — needed to push/pull over SSH remotes. |
| `${HOME}/.gitconfig:/root/.gitconfig` | RO | Commit author identity. Without it, agent-authored commits fail with "please tell me who you are". |
| `${HOME}/.claude.json:/root/.claude.json` | RW | Claude Code auth + MCP server registrations. **Must already exist as a file on the host** (run `claude /login` locally first if it doesn't) — Docker silently creates an empty *directory* instead of erroring on a missing bind-mount source, which breaks auth in a confusing way. |
| `${HOME}/.claude:/root/.claude` | RW | Claude Code's full state directory (skills/plugins cache, session transcripts, memory) — Claude Code writes into this tree during normal operation. |
| `${HOME}/.codex:/root/.codex` | RW | Codex's full state directory (`auth.json`, `config.toml`). Harmless to mount even if you only use Claude Code. |
| `/var/run/docker.sock:/var/run/docker.sock` | RW, opt-in in both `example.yml` and `vps.yml` | Lets the dev-server panel start/stop/tail logs for your projects' own `docker compose` stacks. **DANGER**: grants the container root-equivalent control over the host — anyone who can run a command inside `kobo` can spawn a privileged container that mounts the host filesystem. Leave this mount commented out unless required. |

### Ports

| Port | File(s) | Notes |
|---|---|---|
| `3000` (published) | `local.yml` only | Kōbō's HTTP/WS port, published directly — no proxy in front. |
| `80` | `local-traefik.yml` | Traefik's plain-HTTP entrypoint, routes `kobo.localhost` / `traefik.localhost`. |
| `443` | `example.yml` | Traefik's TLS entrypoint (Let's Encrypt via the `le` cert resolver), routes your real domain. |
| `2222 → 22` (published) | `example.yml` only | SSH into the container (`ssh -p 2222 root@<host>`), key-based auth only via the same mounted `~/.ssh`, no password login. The one exception to "no published ports" — Traefik proxies HTTP/WS, not raw TCP, so SSH needs its own path. Rebuilding the image regenerates the SSH host keys, so expect a one-time "host key changed" warning from your SSH client after a rebuild. |

Kōbō itself is **never** published directly in the three Traefik-fronted files — only Traefik is
reachable, matching the real production posture.

### Token / login flow

All four files pre-enable network access via environment variables. Startup logs
never contain the token. Retrieve it deliberately from a trusted local terminal:

```bash
docker compose -f <compose-file> exec kobo node -e 'const fs = require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.env.KOBO_HOME + "/settings.json", "utf8")).global.networkAccessToken)'
```

Open the plain application URL and paste the token into its login dialog. Do not
put the token in a URL, command argument, log collector or shared transcript.
For an npm installation, read `networkAccessToken` from your private
`$KOBO_HOME/settings.json` (default `~/.config/kobo/settings.json`).
Kōbō restricts its home to mode `0700` and settings, temporary settings and
settings backups to `0600`, including existing files on startup or the next disk read.

Existing logs from older releases may still contain a valid token. After upgrading,
rotate it from Settings and apply your log-retention policy to retained copies.
Kōbō does not delete historical logs automatically.

### Quick local test — `docker-compose.local.yml`

```bash
docker build -t kobo:local .                          # once
docker compose -f docker-compose.local.yml up -d
```

Open `http://localhost:3000/`; retrieve the token using [Token / login flow](#token--login-flow) if prompted.

By default the file bind-mounts `./kobo-projects` (next to it) at `/projects` — put a real git repo
in there (or set `KOBO_PROJECTS_DIR` to point elsewhere) before creating a workspace. When you get
to the project-path picker in the Create-workspace UI, remember it's browsing the **container's**
filesystem, not your host's — your repo shows up under `/projects/<name>`, not wherever it lives on
your machine. Kōbō attempts to fetch the source branch from `origin`, then falls
back to an existing local source branch if fetch fails. A local-only repository
therefore works once it has a commit and the selected source branch; remote
push and PR actions still require a configured remote.

Stop with `docker compose -f docker-compose.local.yml down` (add `-v` to also drop the named volume
and lose all Kōbō state).

### Rehearsing the reverse-proxy stack — `docker-compose.local-traefik.yml`

```bash
docker build -t kobo:local .                          # once, if not already built
docker compose -f docker-compose.local-traefik.yml up -d
```

Open `http://kobo.localhost/` and sign in using [Token / login flow](#token--login-flow) — `.localhost` resolves to `127.0.0.1` on
most OSes without touching `/etc/hosts`. This exercises the exact routing/auth/mount setup used by
`docker-compose.example.yml`, minus a real domain and TLS certificate.

**Traefik dashboard**: `http://traefik.localhost`, protected by HTTP basic auth (`admin` /
`kobo-local` — a local-only throwaway credential). Useful for debugging router/service discovery
(`/api/http/routers` shows exactly what Traefik sees). To change the password, generate a new hash
and swap it into the `dashboard-auth` middleware label:

```bash
openssl passwd -apr1 '<new-password>'
```

The hash contains literal `$` characters, which Compose's own variable interpolation would try to
expand — every `$` in the label value must be doubled to `$$` (already done in the shipped file).

This file intentionally shares its named volume (`kobo-test-data`) with `docker-compose.local.yml`,
so a workspace created under one is visible under the other. If you want isolated state instead,
rename the volume in one of the two files.

Stop with `docker compose -f docker-compose.local-traefik.yml down`.

### Real deployment — `docker-compose.example.yml`

Before using it:

1. Replace `image: kobo:local` with a real registry tag once one is published, or `docker build -t kobo:local .` from this repo on the target machine.
2. Replace `kobo.example.com` with your real domain, and `you@example.com` with a real email (Let's Encrypt account).
3. Populate a `.env` file next to the compose file with `GH_TOKEN` / `GITLAB_TOKEN` if you use the forge integration.
4. Point every bind mount (`~/.ssh`, `~/.gitconfig`, `~/.claude.json`, `~/.claude`, `~/.codex`) at real paths on the host — see [Volumes](#volumes) for what each one is for, in particular the "`~/.claude.json` must already exist as a file" gotcha.
5. Leave the Docker socket unmounted unless your project workflows require it; opting in grants host-level control. See [Volumes](#volumes).
6. Network access + behind-a-reverse-proxy are already pre-enabled via the `KOBO_NETWORK_ACCESS_*` env vars in the file — no manual bootstrap step.

Start it, then retrieve the token using the login flow above:

```bash
docker compose -f docker-compose.example.yml up -d
```

Open `https://kobo.example.com/` and sign in using [Token / login flow](#token--login-flow). SSH access: `ssh -p 2222 root@<host>` (key-based
only). See [Ports](#ports) and [Volumes](#volumes) above for the full rationale on the Docker socket
and SSH tradeoffs before deploying this to a real machine.

### VPS with existing Traefik

Use [`docker-compose.vps.yml`](./docker-compose.vps.yml) and the
[step-by-step VPS guide](./docs/deployment-vps.md). This variant runs only Kōbō,
keeps agent credentials in its own persistent home and joins an existing proxy
network. Your browser's project picker refers to paths on the VPS/container,
not your PC. The guide covers provider login, GitHub App bots, Git HTTPS helpers
and the host/container path requirements for project Docker environments.

For a fresh stack, [`scripts/kobo-install`](./scripts/kobo-install) guides domain,
project path, existing Traefik settings and optional GitHub App credentials.
`--check` performs read-only checks; `--prepare` builds without starting. Its
private manifest protects managed files from accidental replacement. GitHub App
configuration stays in private host files with read-only container mounts, outside
web settings. See the [guided installation](./docs/deployment-vps.md#guided-installation)
and [manual bot configuration](./docs/deployment-vps.md#github-app-bot-authentication).

### Docker updates and backups

For the independent VPS layout, [`scripts/kobo-update`](./scripts/kobo-update)
accepts a stable version or defaults to npm `latest`. It has `--check`, `--prepare`,
`--directory` and `--skip-backup` options; the last one deploys without creating
the archive and leaves that update without a data recovery point. See [updater usage and recovery](./docs/deployment-vps.md#update-with-kobo-update).
This is an operator-invoked script; the in-app update banner does not install releases.
Its `kobo.tar.gz` backup contains only `/root/.config/kobo` (database, settings and
other Kōbō data). The rest of the persistent home, including engine credentials,
skills and caches, is preserved in place but is not included in this backup.

A source-built image needs rebuilding for a new release; `docker compose pull`
alone cannot update an image that only exists locally. Recreate the service
with the same persistent volumes and credential mounts after backing up its
state. Preserve repository/worktree data and project databases separately.
An old image alone is not a complete rollback after database migrations.

### Troubleshooting

- **`fatal: detected dubious ownership in repository at '/projects/<name>'`** — only happens if you
  build your own image without the `git config --system --add safe.directory '*'` line described in
  [The image](#the-image) above; the shipped image already has it.
- **A workspace's `git fetch origin` fails with "'origin' does not appear to be a git repository"**
  — the project under `/projects/<name>` has no `origin` remote (e.g. a plain `git init` test repo).
  Kōbō falls back to the selected local source branch when it exists. If neither
  source is available, choose an existing branch or configure a reachable remote.
  For throwaway testing, a local bare repo works fine:
  ```bash
  git init -q --bare /projects/my-repo-remote.git
  git -C /projects/my-repo push /projects/my-repo-remote.git HEAD
  git -C /projects/my-repo remote add origin /projects/my-repo-remote.git
  ```
- **The project-path picker in the Create-workspace UI shows unfamiliar folders** — it browses the
  **container's** filesystem, not your host's. Your repos show up under `/projects/<name>`, not
  wherever they live on your machine.
- **Container stays `unhealthy` / Traefik never routes to it with `KOBO_NETWORK_ACCESS_BEHIND_PROXY=true`**
  — check `docker inspect <container> --format '{{json .State.Health}}'`. This should not happen on
  a current image (`/api/health` is exempt from the token gate, see [The image](#the-image)); if you
  see a 401 in the health log on a custom-built image, you're missing that exemption.
- **The token is absent from startup logs** — this is intentional. Use the local
  [token retrieval command](#token--login-flow), then the browser login dialog.

## Fresh sessions and LLM handoffs

Long conversation getting crowded? Use **Continue in a fresh session** at the bottom of the right-hand Tools panel. **Change LLM** uses the same transfer flow and also lets you select another model within the current engine.

1. Choose the destination model, reasoning effort and permission mode. A fresh session starts with the workspace's current configuration selected.
2. Leave **Generate a handoff with the current agent** enabled to have the current conversation summarize the objective, constraints, decisions, verified progress, failed approaches and next action. Disable it when the old provider has no quota left: Kōbō builds context from the mission, tasks, Git state and source history without calling that LLM.
3. Start the transfer. Kōbō interrupts the current work immediately, waits for confirmed shutdown, prepares the handoff and opens a fresh native conversation that continues the mission automatically.

Mistral Vibe can be a destination with a supported execution mode. When Vibe is the source, disable **Generate a handoff with the current agent**: its restricted summary launch is unsupported. Existing Plan selections are never silently promoted.

The workspace, worktree, task list and conversation history remain available. The transfer links to its source session and a Markdown report in **Documents** (`.ai/handoffs/`, ignored by Git). Auto-loop keeps its intent and diagnostic budget; queued instructions retain their delivery state. Pending wakeups from the source conversation follow the fresh session once its startup is confirmed.

If generation fails, choose **Retry**, **Continue without an LLM summary**, or **Cancel transfer**. Cancel and Stop leave the work stopped and restore the source conversation and LLM configuration, including when the destination failed to start. Failed attempts remain in history without being resumed automatically. If there was no source conversation, the next message starts a fresh one. A server restart preserves the transfer and report for an explicit recovery decision; it never automatically replays a potentially delivered prompt. Transfers are manual—conversation size does not trigger them automatically.


## Agent runtimes

Engines are selected per workspace at creation time. All three share chat, task tracking, memory and auto-loop; available permissions and optional controls depend on each engine's capabilities.

### Claude Code

Authenticate once:

```bash
claude /login
```

Kōbō talks to the embedded [`@anthropic-ai/claude-agent-sdk`](https://github.com/anthropics/claude-agent-sdk-typescript), which reuses the same login. The `claude` CLI is **not** required at runtime; you only need it for `/login`, `mcp add`, and other one-off setup commands. As a fallback you can export `ANTHROPIC_API_KEY` instead.

The model selector is populated from [`src/shared/models.ts`](./src/shared/models.ts), also used by backend validation. This checkout includes Fable 5.2/5.1, Mythos 5.2/5.1/5, Opus 5.6/5.5, Sonnet 5.6/5.5, Haiku 5.5 (`claude-haiku-5-5`) and older variants. Pick the default in **Settings → Agents**. Catalogue entries describe what Kōbō offers; provider access still depends on your account. `auto` leaves model selection to the runtime.

#### Immediate chat messages

**Settings → Agents → Force immediate message delivery** controls
`forceImmediateMessages`, **false by default**, including existing installations.
When enabled, new chat messages reach a busy Claude/Codex agent directly, like
**Ctrl+Enter**, instead of waiting in Kōbō's message queue. Messages sent during
an auto-loop go through immediate delivery and pause the active, ready loop.
Previously queued instructions stay queued; changing the setting never sends
old drafts automatically. The setting affects subsequent sends without restarting
the server or agent.

Compaction, pending questions/permissions, archive and session handoff guards
still apply. Failed or rejected sends restore the draft; they do not silently
queue it. MCP messages already use direct delivery and do not depend on this
interface setting. Explicit next-iteration scheduling remains available through
its dedicated auto-loop API.

#### Automatic Plan exit (Claude Code)

**Settings → Agents → Allow automatic Plan mode exit** controls `autoExitPlanMode`,
which defaults to **false**. When enabled, a normal Claude session calling
`ExitPlanMode` switches to **Interactive** permissions without a separate plan
approval. Other tool permission requests still apply; this is not bypass mode.
Kōbō updates the workspace configuration and its managed MCP/memory capabilities
for that same launch. Memory mode and budgets remain unchanged.

The setting is checked at each exit request, including existing sessions, without
restarting MCP. When disabled, `ExitPlanMode` is denied; select permissions in
Kōbō and relaunch manually instead. Disabling it does not put an already writable
session back into Plan. Read-only reviews, handoff reports and stopped/replaced
launches cannot use this setting to gain write access. Codex and Vibe are unaffected.

#### Agent access to workspace lifecycle tools

**Settings → Agents → Allow agents to manage workspaces** controls
`agentWorkspaceLifecycleEnabled`, which defaults to **false**, including on
existing installations (settings migration v74). While it is off, an agent launched
by Kōbō cannot create, delete, archive, unarchive, purge or restore workspaces, nor
change their branch or folder, through the managed MCP, in any permission mode
including Bypass: the ten tools
(`create_workspace`, `delete_workspace`, `archive_workspace`, `unarchive_workspace`,
`purge_workspace_worktree`, `restore_workspace`, `switch_workspace_branch`,
`rename_workspace_branch`, `move_workspace_worktree`, `change_workspace_source_branch`)
are hidden from the tool list and
refused with `Workspace lifecycle tools are disabled for agents. An operator can
enable them in Settings.` The setting is read at each tool call, but an agent reads
its tool list once when its session starts. Turning the switch **off** therefore
takes effect at the agent's next call (the call is refused); turning it **on**
takes effect at the agent's next launch or resume. Enabling it never grants a tool
that the launch would otherwise be denied (Plan, read-only and review launches stay
refused). External MCP clients using a dedicated credential are not affected and
keep their per-credential tool and workspace grants.

**Limits of this switch.** It covers only the managed MCP that Kōbō gives to the
agents it launches. It does not cover external MCP credentials. An agent launched
by Kōbō also loads the MCP servers declared in the operator's own engine
configuration (for Claude Code: user, project and local settings; Codex and Mistral
Vibe run under the same OS account, environment and home directory, and Kōbō does
not isolate them from their native configuration, so MCP servers declared there may
also be loaded: treat them the same way), so an external Kōbō MCP server
declared there with a credential that grants workspace lifecycle tools remains
callable by that agent, in any permission mode. To keep the guarantee, do not
declare such a credential in the configuration of the OS account that runs Kōbō's
agents, or restrict it to read-only tools. An agent able to run shell commands is
also not sandboxed from the local operator API (see [SECURITY.md](SECURITY.md)).

#### Claude automatic compaction

**Settings → Agents → Claude Code → Automatic compaction** sets the global
`claudeAutoCompactWindow` (settings migration v82): the context size, in tokens, at which Claude Code
considers its context full and summarises the conversation. The summary starts about 33,000 tokens
earlier (at 167,000 for 200,000, measured with the bundled SDK). `0`, the default, sends nothing: Claude
and your own `~/.claude/settings.json` decide. Any other value must be between 100,000 and 1,000,000,
replaces `autoCompactWindow` from your Claude settings files, including the per-model one, and turns
automatic compaction on even if they turn it off. A value above the model's own window has no effect.
It is read at each launch or resume, for every workspace; Codex and Mistral Vibe are not affected.

#### Session watchdogs

**Settings → Agents → Enable agent inactivity watchdogs**, at the top of the tab,
controls the global `agentWatchdogEnabled` boolean. It is **off by default**, for
both new and existing installations. Each engine launch or resume captures
the current value; saving the toggle does not interrupt or reconfigure an already
running agent. Stop and resume that agent to apply the new value.

When off, Kōbō does not force-close a session because of stream/tool silence,
background agents/jobs, stalled compaction, or a stalled result drain. Long silent
CI monitoring can continue. Normal completion, manual Stop, provider failures,
protocol request/startup deadlines and cleanup of confirmed dead processes still
work; this switch only controls the engine watchdog deadlines described below.

Kōbō distinguishes a finished response from a fully closed SDK session. Once a
response is settled, it allows 3 seconds for continuation, then explicitly closes
the SDK query. Normal cleanup is reported as completion, not a watchdog failure.
When watchdogs are enabled, a 15-second drain watchdog remains if that close fails to end the iterator.
Metadata alone cannot extend this cleanup deadline. Writer ownership waits for
both iterator completion and confirmed runtime exit, even if the SDK's own
bounded cleanup returns earlier.

With watchdogs enabled, silence limits are 2 minutes without a pending tool, 10 minutes for background
agents, and 30 minutes for tools (including background Bash, workflow and MCP
jobs). A compaction has a separate absolute 10-minute limit. Waiting for your
answer or permission pauses the inactivity watchdog.

Non-empty streaming text, reasoning, tool-argument JSON and signature fragments
count as activity even when they are not displayed in chat. Empty deltas and
neutral metadata do not reset inactivity, and child output cannot postpone a
settled parent's closure. The inactivity limit measures silence, not total time
spent generating a large plan or file.

Watchdog notices remain in conversation history, but do not display a red error
banner. Other failures retain their banners. Watchdog shutdown requests both
cancellation and closure of the SDK transport. Kōbō still requires confirmed
closure before another agent can write in the same workspace; a runtime that
refuses to stop is not treated as safely terminated.

### OpenAI Codex

> Experimental. The Claude Code engine remains the primary, battle-tested path.

Authenticate either way:

```bash
codex login                                # writes ~/.codex/auth.json
# OR
OPENAI_API_KEY=sk-… npx @loicngr/kobo
```

Kōbō spawns a long-lived `codex app-server` subprocess per workspace and bridges its JSON-RPC stream to the same UI. The binary is supplied by the direct `@openai/codex` dependency, so no separate runtime install is required.

When a Codex session is already working, **Send now** sends a queued chat message through the app-server's `turn/steer` endpoint. The message stays queued until Codex acknowledges the steer request; a failed request is restored to the queue instead of being lost.

The selector reads [`src/shared/codex-models.ts`](./src/shared/codex-models.ts). This checkout lists GPT-6 Astra, GPT-5.6 Sol/Terra/Luna, GPT-5.5 and older variants; availability depends on your account and authentication. Kōbō exposes effort values `auto`, `none`, `low`, `medium`, `high`, `xhigh`, and `max`, as declared in the engine's capabilities. The runtime must support the selected model/effort combination. Both selectors switch when you change the engine.

### Mistral Vibe

> Experimental. Target version: **Vibe 3.1.5**, ACP v1 with SDK 2.16.1.

Follow the official [native Vibe setup](https://docs.mistral.ai/vibe/code/cli/install-setup)
and [Vibe 3.1.5 ACP instructions](https://github.com/mistralai/mistral-vibe/blob/v3.1.5/docs/acp-setup.md).
Install Vibe separately; run `vibe` for its native authentication wizard (`vibe --setup`
to repeat it). Run these as the **same OS user and in the same environment as the
Kōbō server**. `vibe-acp` must be on that user's PATH. Kōbō inherits native provider
configuration/authentication and does not store a Mistral key. Explicit native
model/thinking selections can persist Vibe preferences as described below. In Docker, host installation/login is insufficient: install and
configure Vibe inside the container and persist its native state; see
[VPS setup](./docs/vps-projects-and-skills.md#use-mistral-vibe-inside-the-container).

The health diagnostic checks `vibe-acp --version` without contacting a provider.
A detected executable/version is **not an authentication check**. If a launch
reports authentication required, complete native setup in the server environment;
check PATH/permissions for executable errors. Kōbō does not launch browser login,
install or update Vibe for you.

Model and thinking **Auto** retain native selection and send no override. Native
model aliases, display names and model-specific thinking levels are discovered
from Vibe for the selected project/workspace and permission mode. Settings without
a project use the server user's home. Discovery creates and closes a native session
without sending a prompt, contacting a provider or changing configuration. It uses
short-lived child environment overrides, never model/thinking setters. Discovery
results are cached for 30 seconds; failed discovery leaves Auto available and keeps
explicit saved choices visible. Use Retry to request the options again.

**Explicit model or thinking selections may persist in native Vibe preferences**
through Vibe's public ACP setters, including preferences used outside Kōbō. At each
actual launch, Kōbō confirms native mode, model and thinking in that order before
sending the prompt. Native profiles/admin policy remain authoritative; unavailable
or overridden selections fail explicitly instead of falling back to Auto. Project
preflight cannot guarantee a future worktree or resumed session has identical
options, so launch validation remains mandatory. Thinking values are native values
(e.g. `off`, `low`, `medium`, `high`, `max` when advertised); `none` and `xhigh` are
not translated. Brainstorming has independent model/thinking choices. On return
from a review, native saved-session thinking is retained separately from the
workspace iteration settings. An Auto-model resume validates explicit thinking
against the loaded session, not a new session using potentially different defaults.

New Vibe workspaces visibly default to **Interactive**. Only these native execution
modes are offered:

| Kōbō mode | Native Vibe mode |
|---|---|
| `interactive` | `ask` |
| `strict` | `accept-edits` |
| `bypass` | `auto-approve` |

These are native approval modes, not a Kōbō sandbox. Native profiles and admin
policy may change effective permissions. Plan/read-only launches are rejected before spawning or changing the workspace. Existing Plan
choices require an explicit supported mode; they are never promoted automatically.

Native tools, approval/question panels, managed tasks/memory/progress MCP, resume
and whole-session Stop are supported. Messages wait in the normal queue until
the native process closes, then resume the conversation. Live steering and
**Send now** are unavailable while Vibe is busy, including forced immediate
messages and external MCP sends; rejected sends are not silently queued.
Account/quota controls, managed skills and sub-agent cards/individual stop are
excluded. Native tools/skills remain Vibe's own configuration.

A manual handoff can target Vibe with a supported execution mode. For a Vibe
source, disable **Generate a handoff with the current agent** and use the existing
mission/history handoff: Vibe cannot run the restricted read-only summary launch.
Vibe is available for manual and automatic final reviews. Manual reviews always
start a fresh session, defaulting to Interactive independently of source permissions;
Accept edits and Bypass remain explicit manual choices. Automatic final reviews
always use Interactive and may pause for human approval. Review instructions forbid
all modifications, but native permissions provide no guaranteed filesystem read-only
enforcement. Kōbō memory and managed MCP remain read/report-only, including under
Automatic memory mode; final-verdict and progress grants stay scoped. Explicit
review model/thinking choices use the same native catalogue and persistence rules.
Other supported engines can also review Vibe's work. Stop/transfer waits for actual
native exit; an ACP close acknowledgement alone does not release the worktree.

On 2026-11-25, Kōbō successfully discovered model and thinking options and closed the native session with Vibe 3.1.5 and ACP SDK 2.12.0, without sending a provider prompt.

On **2026-10-23, Linux x64, Node 26.12.1**, the installed 3.0.1 passed the real
Kōbō adapter smoke using an isolated loopback provider and synthetic stdio MCP:
permissions, question, all three modes with MCP, native resume without duplicated
history, renewed MCP environment and managed-job cleanup after confirmed exit.
This made no paid call. **Real-provider end-to-end compatibility remains unverified**;
its separately opt-in scenario has not been run. Commands and exact limits are in
[the compatibility record](./src/__tests__/fixtures/mistral-acp/README.md).

### View and compact a session’s context

The **Context** meter to the left of the quota bars shows the last measured token usage and window size for the selected session. Codex uses the main thread’s latest token usage and reported model window. Switching sessions displays that session’s own reading. Older sessions without a measurement have no meter.

Claude Code may compact a conversation before the model’s full context window is used. When the SDK reports both sizes for the active model, the meter uses the model capacity. Click **Context** to see the smaller compaction window and its own usage percentage. Until the SDK reports the model capacity, Kōbō uses the window from the context summary. This display does not change Claude Code’s compaction policy.

When resuming the same Claude conversation with the same model, Kōbō keeps the last confirmed capacity until the SDK updates it. For example, 374,704 tokens use 37% of a 1,000,000-token window and 85% of a 441,840-token compaction window.

Click **Context** and choose **Compact context** to ask the engine to summarize that conversation. Your chat draft stays in place. A finished primary session can be compacted once the workspace’s agents have stopped, provided its native conversation can still be resumed. For Codex, wait for the current turn to finish.

### Switch Claude Code and Codex accounts with ccswap

The usage popover in the chat footer can show the current **managed account**
and switch to another account registered in [ccswap](https://github.com/errhythm/ccswap).
It follows the selected session's engine, falling back to the workspace engine.
Choose an account and explicitly click **Switch account**. Claude Code and Codex
have separate account lists; switching one does not switch the other.

ccswap is optional and is not bundled with Kōbō. Without its executable, Kōbō
shows no account selector or installation notice; existing Claude usage indicators
continue to work. Codex account controls do not imply that Claude-style quota
buckets are available for Codex.

Install and register accounts **as the same operating-system user and in the
same environment as the Kōbō server**. The integration uses ccswap's JSON CLI
(tested with 0.37.0). With `uv` already installed:

```bash
uv tool install ccswap
# After logging into Claude Code with each account:
ccswap add
# After `codex login` with each Codex account:
ccswap codex add
ccswap list --provider claude
ccswap codex list
```

Register the current login before switching so ccswap can preserve it. Account
registration, login renewal, aliases and removal remain CLI operations. A disabled
account cannot be selected in Kōbō. If no managed account matches the current
login, the panel reports an unknown account rather than guessing from a slot.

**Scope:** switching changes that provider's active credentials for the server
user, shared by all Kōbō workspaces and other tools using that same login store.
It is not a per-workspace account assignment. Kōbō keeps its worktrees, conversation
history, settings and skills; it does not copy profiles or automatically restart
agents. The displayed account identifies the active credential store, not proof
that an already-running process has adopted it. Stop and resume the affected
sessions if they still use the previous account, especially with Codex. Existing
API-key or custom-provider authentication can take precedence over a saved login.

The adapter inherits absolute `CLAUDE_CONFIG_DIR` on Linux and `CODEX_HOME`.
Empty or relative authentication-directory overrides are refused: server and workspace
processes can have different working directories. Claude switching is also refused
with `CLAUDE_SECURESTORAGE_CONFIG_DIR` set, or with any nonempty `CLAUDE_CONFIG_DIR`
on macOS (even the explicit default path), because the corresponding Keychain
write is not verified by this integration. Use the native login workflow for
those configurations.

Claude usage is invalidated and refreshed after a switch. A failed refresh is
not shown as the new account's old quota. Switching failures do not trigger an
automatic retry: refresh the account list to check the actual state before trying
again. The server exposes display metadata only, never ccswap's credential files
or raw command output.

For Docker/VPS, installing ccswap on your PC or on the VPS host is insufficient:
it must be reachable on **Kōbō's container PATH**, with the same runtime home and
credential-directory environment. See [VPS account setup](./docs/vps-projects-and-skills.md#switch-engine-accounts-inside-the-container).

### Permission modes

Claude Code uses SDK permission modes; Codex uses sandbox and approval flags; [Mistral Vibe](#mistral-vibe) uses native execution modes and excludes Plan. These controls differ by engine. A Git worktree itself is not a security boundary.

**Claude Code** (controlled via SDK options):

| Kōbō mode | Effect |
|---|---|
| `plan` | SDK `plan` permission mode for planning without edits; not an OS sandbox. |
| `bypass` | SDK `bypassPermissions`: approvals bypassed, without an OS boundary at the worktree. |
| `strict` | SDK `acceptEdits`: file edits accepted; other tools follow approval rules. |
| `interactive` | SDK `default`: unapproved operations can request user permission. |

**OpenAI Codex** (controlled via `sandbox` + `approvalPolicy` + `collaborationMode`):

| Kōbō mode | Codex sandbox | Codex approval | `collaborationMode` |
|---|---|---|---|
| `plan` | `read-only` | `never` | `plan` (enables `request_user_input`) |
| `bypass` | `danger-full-access` | `never` | `default` |
| `strict` | `workspace-write` | `on-request` | `default` |
| `interactive` | `workspace-write` | `unless-trusted` | `default` |

Managed Codex sessions enable native foreground questions in default mode as well as Plan. Automatic-return reviews must finish without waiting for input.
Linked-worktree Git operations may need access to the repository's shared `.git` directory outside the worktree. Depending on the engine and sandbox, this can require approval or a permission change explicitly chosen by the user. Kōbō does not automatically promote Plan to Bypass.

When an approval panel appears, **Allow this turn** permits the same tool for
the rest of the current session. **Allow this operation** stores a rule for the
same workspace, engine, tool, and exact operation payload; **Allow this tool**
stores a rule for every invocation of that tool in the workspace. Persistent
rules survive restarts and can be removed from the workspace's permission UI.

## Dev server

Each workspace can run its own dev server. The **Tools** panel shows its status, a clickable URL, the live container count, and a logs button. That works only when your project follows a small contract. This section documents the contract so the panel lights up for *your* project, not just Docker-instance projects.

The **Dev server** card stays visible even while the agent is running or a review
session is selected. Start/stop and logs belong to the workspace, independently
of the conversation being viewed. Stop cancels a queued start; starting, queued
and stopping states are shown explicitly. Archived or purged workspaces disable
start/stop, and a missing start command links to Settings.

The logs button also shows stdout and stderr from the configured start command,
including Docker image builds before any container exists and native-server
output. The open viewer refreshes every five seconds. Failed-start output stays
available until the next start. This is a bounded in-memory tail (64 Ki characters
per workspace, up to 100 recent launches), not a persistent log archive; restarting
Kōbō clears it. Once containers run, their logs appear alongside the retained output.

For remote installations, `localhost` in that link is the browser's computer.
See [VPS dev-server access](./docs/vps-projects-and-skills.md#reach-a-development-server-from-your-pc)
for SSH forwarding, separate proxy routes and scoped stop/cleanup commands.

### Embedded dev-server previews

When the workspace dev server is **Running**, use **Preview** in its Tools card,
or the layout button beside **Configure** in the workspace header. Choose
**Chat**, **Chat + preview**, or **Preview**. The layout selector is hidden when
the server is not running; stopping a running server returns the workspace to
Chat and does not automatically reopen the preview on restart.

Chat + preview has a draggable, keyboard-accessible divider. Widths are saved
in the browser, separately with and without the right drawer. Both drawers remain
independent. On mobile, or when the available space is too narrow, switch between
Chat and Preview instead of displaying two columns. Closing the preview restores
the previous drawer layout and preserves the chat draft without stopping the server.

Local previews use `kobo-preview.localhost` and the project's published port to
keep Kōbō's host-only cookies off the initial project request. Native processes
and Docker containers are supported; Docker ports must be published to the host.
Remote previews use a separate authenticated HTTPS origin through the optional
Traefik overlay. Neither mode rewrites application JavaScript or isolates databases.

See [the preview guide](./docs/dev-server-preview.md) for setup, environment
variables, authentication, application requirements and troubleshooting.

### What the panel actually does

Kōbō uses the following sources:

| Layer | Driven by | Works for any project? |
|---|---|---|
| **Start / Stop** | The shell commands you configure | ✅ Yes, any shell-startable process |
| **Status badge, URL** | A tracked process's local readiness announcement, or the Docker convention below | Quasar (`App URL...`) and Vite/Next (`Local:`), or matching Docker containers |
| **Start-command logs** | stdout/stderr of the managed process | ✅ Yes, including Docker builds and native servers |
| **Container count and container logs** | The `.container/instances/*.env` convention + Docker | ❌ No, requires the convention below |

Configured processes can be started and stopped. A tracked direct process reports
`starting` until it announces a local HTTP(S) URL in a recognized readiness line
on stdout or stderr, then reports `running` with that URL and port. Colored output
and lines split across chunks are supported. This observes the CLI announcement;
it does not probe application health. Docker container status and logs require a
matching instance file and running containers. Without a tracked process or an
instance, runtime detection returns `unknown`; the HTTP route may show the saved
status instead. Without a start command, the route returns `not_configured`.

### 1. Configure start / stop commands

In **Settings → Scripts**, development-server admission has two independent
settings. **Start development servers one at a time** is enabled by default.
**Maximum running development servers** defaults to **0 (unlimited)** and counts
both running and starting workspaces, not individual Docker containers.

Waiting starts appear as **Queued** in the Tools panel and start in request order
when capacity becomes available. The Stop button cancels a queued start. Stopping
a server releases its capacity after shutdown is confirmed. Lowering the limit
does not stop existing servers; raising it or disabling sequential startup
reconsiders the queue immediately. Pending starts are cancelled when Kōbō exits.

For direct processes, the existing recognized readiness announcement releases
the startup slot. For Docker scripts, the start process and its process group
must finish before matching running containers release that slot. A script that
keeps following logs can therefore keep subsequent starts waiting; use
`DEV_DOCKER_NO_FOLLOW` as described below. This scheduling state does not replace
application health checks.

In **Settings → (project) → Dev server**, set:

| Field | Purpose |
|---|---|
| `devServer.startCommand` | Shell command (or multi-line script) run to start the server. **Required.** |
| `devServer.stopCommand` | Shell command run to stop it. Optional. |

How Kōbō runs them:

- `startCommand` runs as `bash -c "<command>"`, detached, with the working directory set to the workspace **worktree** (falling back to the project root).
- It runs with two extra environment variables injected:
  - `INSTANCE`: the workspace branch name, sanitized: lowercased, with `/` and `_` replaced by `-`. Example: branch `feature/My_Thing` → `INSTANCE=feature-my-thing`.
  - `DEV_DOCKER_NO_FOLLOW=1`: a hint that a Docker setup script should exit after starting its containers instead of following logs. While startup is tracked, the workspace remains `starting` even if some containers are already visible. After startup finishes, matching containers report `running`.
- `stopCommand` runs with `INSTANCE` and `PROJECT_NAME` in the environment. After it, Kōbō also unconditionally runs `docker compose -p <PROJECT_NAME> down` if a `PROJECT_NAME` was resolved, so a Docker project does not strictly need a `stopCommand` at all.

### 2. Docker status — the `.container/instances` contract

For Docker detection, the URL, the container count, and the logs button to appear, your **start command must create an instance file**:

```
<project-root>/.container/instances/<any-name>.env
```

Notes:

- The path is relative to the **project root** Kōbō knows (the main repo path), not the per-workspace worktree.
- The file name is free; Kōbō scans *every* `*.env` file in that directory.
- The file must contain these keys (`KEY=value`, `#` comments and surrounding quotes are tolerated):

| Key | Used for |
|---|---|
| `INSTANCE_NAME` | **Matching.** Must equal the sanitized branch name, i.e. the value of the `INSTANCE` env var Kōbō passed you. This is how Kōbō finds *this workspace's* instance among all the `.env` files. |
| `HTTP_PORT` | The URL. Kōbō shows `http://localhost:<HTTP_PORT>`. |
| `PROJECT_NAME` | **Running detection.** Must equal the Docker Compose project label `com.docker.compose.project`. One or more running containers with that exact label → `running`; custom container names are supported. |

The simplest correct start script therefore: read `$INSTANCE`, start your containers, then write the `.env` file with `INSTANCE_NAME=$INSTANCE`.

### 3. Running detection and logs

- **Status**: a tracked process with a recognized local readiness URL reports `running`. Otherwise, `running` if at least one container has the exact Compose project label; `starting` while the start process remains tracked; `stopped` when an instance exists but no container or process remains; `unknown` if neither a tracked process nor an instance matched.
- **Logs**: the logs button runs `docker logs` on those same matched containers.

The logs viewer and container count remain **Docker-only**. Writing an instance
file alone is not enough to expose a URL: matching containers must be running,
or a tracked direct process must have announced its local URL.

### Minimal setups

**Docker project**: full panel support. Follow the contract: the start command writes the `.env` under the main project root and starts Compose with `-p "$PROJECT_NAME"` so its containers carry the matching label.

**Non-Docker project (e.g. Vite/Node)**: configure a foreground command such as
`npm run dev`. Kōbō tracks its process group for shutdown, including children that
outlive the shell. Quasar's `App URL... http://localhost:9000/` and Vite/Next's
`Local: http://localhost:5173/` announcements populate the status and URL without
an instance file. Other output formats remain `starting`; there is no general
process health monitoring or direct-process log viewer. Readiness URLs are kept
only for the current launch and cleared when it stops.

**No instance file at all**: Start/Stop run your commands; a tracked process uses
the direct-process detection above. Otherwise the panel uses the saved status
when available, or `unknown`, with no URL or Docker logs.

### Kōbō shutdown

In **Settings → Scripts**, **Stop development servers when Kōbō exits** defaults
to enabled. Disable it to preserve independently running Docker containers during
an update/restart. Kōbō still terminates its tracked local processes, including
startup commands. Use detached Docker services (`docker compose up -d`); a
foreground Compose process or a custom signal trap can itself stop containers.
After restart, the existing instance-file/Compose-label contract lets the panel
inspect those containers and recover their URL and logs without starting them.
The setting does not change manual Stop, workspace deletion/purge, or user hooks.

The optional **Hook: Kōbō shutdown** uses the global script by default. A project
script replaces it; an empty project field inherits and whitespace disables it.
It runs **once per workspace, in that workspace's worktree**, including archived
workspaces with an existing checkout. Purged/missing worktrees and workspaces
whose agent stop is unconfirmed are skipped. Scripts run after tracked agent/local
process shutdown and before automatic Docker teardown, even when automatic Docker
shutdown is disabled. Each script has a **1-minute timeout**; failures are logged
and do not cancel shutdown. Output is recorded under `hook:kobo-shutdown`.

Available variables include `WORKSPACE_ID`, `WORKSPACE_NAME`, `BRANCH_NAME`,
`SOURCE_BRANCH`, `PROJECT_PATH`, `KOBO_HOOK_EVENT=kobo-shutdown`, and
`KOBO_SHUTDOWN_SIGNAL` (`SIGTERM`, `SIGINT`, etc.). `INSTANCE` and `PROJECT_NAME`
come from that workspace's dev-server instance configuration. `PROJECT_NAME` is
empty when no matching Docker instance is known; never guess a shared stack name.

For explicit destructive cleanup of the workspace's Compose resources:

```bash
docker compose -p "${PROJECT_NAME:?Missing Docker project}" down --remove-orphans --volumes --rmi local
```

This removes Compose-managed volumes and images without custom tags; external
volumes and tagged images remain. It can stop containers **even with automatic
Docker shutdown disabled**, because the hook is an explicit user command. Supply
any `-f` or `--env-file` arguments your project's Compose setup requires.

These hooks require a graceful Kōbō shutdown; they cannot run after `SIGKILL`,
a host power loss or a crash that bypasses teardown. Kōbō's total shutdown deadline
is 150 seconds. Allow at least 180 seconds in a container/process supervisor
(`stop_grace_period: 180s` in the Compose examples).

### Example: the full convention end-to-end

The reference implementation is the `sekur` project. Its Kōbō `startCommand` is effectively `make dev-docker`, where the `Makefile` calls `./sh/dev-docker.sh $(INSTANCE)` and `$(INSTANCE)` reads the `INSTANCE` env var Kōbō injects. The script:

1. Picks free ports starting at `8700`.
2. Names the Docker Compose project `sekur-<instance>` and runs `docker compose -p sekur-<instance> up -d`.
3. Writes `<project-root>/.container/instances/sekur-<instance>.env`:

```env
# Instance: feature-my-thing
PROJECT_NAME=sekur-feature-my-thing
INSTANCE_NAME=feature-my-thing
HTTP_PORT=8700
HTTPS_PORT=8701
DB_PORT=8702
```

4. Honors `DEV_DOCKER_NO_FOLLOW=1` by exiting instead of tailing logs.

Kōbō then resolves the workspace (branch `feature/my-thing` → sanitized `feature-my-thing` → matches `INSTANCE_NAME`), shows `http://localhost:8700`, and detects the `sekur-feature-my-thing-*` containers as `running`.

Status responses also include `agentUrl` for running services. Agents running
alongside Kōbō use this address for checks and tests; `url` remains the browser
link (including SSH-tunnel usage). For Docker stacks started through the host's
Docker socket, configure `KOBO_DEV_SERVER_DOCKER_HOST=host.docker.internal` and
the Compose `extra_hosts` entry `host.docker.internal:host-gateway`. Published
ports must be reachable from that host interface; a host port bound only to
`127.0.0.1` is not reachable through the gateway. Override the hostname for a
remote Docker daemon or use `localhost` with host networking.

Direct processes launched inside Kōbō keep their announced local URL as
`agentUrl`. Explicit `Local:` or `App URL` announcements may also use the
configured Docker hostname; unrelated log links remain ignored.
For such announcements, `agentUrl` retains that hostname while the browser link
uses `localhost` with the same protocol, port and path for SSH-tunnel access.

### A minimal, copy-pasteable start script

Drop this in your project as `sh/dev-docker.sh`, make it executable (`chmod +x`), and set the Kōbō `startCommand` to `bash sh/dev-docker.sh`. It is a trimmed-down version of the `sekur` script, keeping only what the convention requires.

```bash
#!/usr/bin/env bash
# Starts an isolated Docker instance for the current Kōbō workspace and
# writes the .container/instances/<project>.env file Kōbō reads for status.
set -e

# Kōbō injects INSTANCE (sanitized branch name). Fall back to the git branch
# so the script also works when run by hand.
INSTANCE_NAME="${INSTANCE:-$(git branch --show-current | tr '/_' '-' | tr '[:upper:]' '[:lower:]')}"

# Docker Compose project name — Compose writes it to each container's
# com.docker.compose.project label, which Kōbō matches exactly.
APP_NAME="${APP_NAME:-myapp}"
PROJECT_NAME="${APP_NAME}-${INSTANCE_NAME}"

# Pick the first free HTTP port starting at 8700 (10-port stride per instance).
HTTP_PORT=8700
while nc -zw1 localhost "$HTTP_PORT" 2>/dev/null; do
  HTTP_PORT=$((HTTP_PORT + 10))
done

# Resolve the main project root even when this script runs in a linked worktree.
COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
PROJECT_ROOT="$(dirname "$COMMON_GIT_DIR")"
INSTANCE_DIR="${PROJECT_ROOT}/.container/instances"
mkdir -p "$INSTANCE_DIR"
cat > "${INSTANCE_DIR}/${PROJECT_NAME}.env" <<EOF
# Instance: ${INSTANCE_NAME}
PROJECT_NAME=${PROJECT_NAME}
INSTANCE_NAME=${INSTANCE_NAME}
HTTP_PORT=${HTTP_PORT}
EOF

# Start the containers. `-p "$PROJECT_NAME"` sets the matching Compose label;
# export HTTP_PORT so compose.yaml can bind it.
HTTP_PORT="$HTTP_PORT" docker compose -p "$PROJECT_NAME" up -d

echo "Started ${PROJECT_NAME} on http://localhost:${HTTP_PORT}"

# Kōbō runs this detached and sets DEV_DOCKER_NO_FOLLOW=1 — exit instead of
# leaving an unnecessary log-following process running.
if [ "${DEV_DOCKER_NO_FOLLOW:-0}" = "1" ]; then
  exit 0
fi
docker compose -p "$PROJECT_NAME" logs -f
```

Matching `stopCommand` (optional; Kōbō also runs `docker compose -p <PROJECT_NAME> down` itself):

```bash
docker compose -p "${APP_NAME:-myapp}-${INSTANCE}" down
```

Adapt the port stride, the `APP_NAME`, and any extra `*_PORT` keys to your stack. The three keys Kōbō reads stay fixed: `INSTANCE_NAME`, `PROJECT_NAME`, `HTTP_PORT`.

### Troubleshooting

| Symptom | Likely cause |
|---|---|
| Status stuck on `starting` | The start process is still tracked but no matching Docker container is running. Check build/start errors and the Compose project label. |
| Status `unknown`, no URL | No `.env` in `.container/instances/`, or its `INSTANCE_NAME` doesn't match the sanitized branch. Check `INSTANCE_NAME` equals `$INSTANCE`. |
| Badge says `stopped`, no URL | No running Docker container with the exact Compose project label (normal for non-Docker projects). |
| Logs button empty | Same cause: `docker logs` has no matching container. |
| Wrong port in URL | `HTTP_PORT` in the `.env` doesn't match the port the server actually bound. |

## Forge integration

Kōbō can open pull requests (GitHub or Bitbucket) or merge requests (GitLab) directly from the Git panel. The **forge** setting controls which service is used for a given project.

When switching workspaces, the Git panel immediately displays that workspace's
last known statistics from the browser's in-memory cache. The panel remains
read-only until its refresh succeeds. If refreshing fails, cached values remain
visible with a retry action; without cached data, the panel shows a loader.
Reloading the browser clears this cache.

### Review and edit a diff

Open **Changes** in the Git panel to review or edit files. The viewer defaults to
**Inline** view with wrapped lines. **Display** groups the comparison scope,
side-by-side layout, line wrapping and visibility options. Use the arrows to
move between files or jump to the next change; folder names also expand/collapse
the file tree.

The review draft and checklist are collapsible panels. Select a code line and
use **Add comment**, or click its line number. Open **Comments** to review the
collected notes, add a global message and send them to the agent. In Edit mode,
unsaved changes expose a persistent **Save** bar; save before switching modes or
comparison scope.

Below 1024px, **Files**, **Code**, **Review** and **Checklist** share the full width
through bottom navigation. The code stays in inline layout, and switching panels
preserves unsaved edits. Desktop panel preferences remain independent.
While an agent is working, **Edit** is disabled and its tooltip explains why;
the diff remains readable and review comments remain available. The editor also
becomes read-only if an agent starts while the diff is open. Stop the agent to
resume editing. Server-side save checks remain in force.

**Unpushed** compares the current working tree with `origin/<workingBranch>`:
it includes local commits, staged and unstaged changes, deletions, and non-ignored
untracked files. Before the first push, it uses the source branch instead. The
header shows the comparison base. **Branch** retains its separate opt-in for
untracked files. Comparing historical commits remains read-only.

### Merge a pull request

In the Git panel, **Merge PR** opens a confirmation. For GitHub, choose:

- **Merge commit** (default): preserve the commits and create a merge commit.
- **Squash and merge**: combine the changes into one commit on the target branch.
- **Rebase and merge**: replay the commits on the target branch without a merge commit.

The selection applies to this operation only. Kōbō rechecks PR readiness before
calling the forge. Repository policies still apply: a disallowed method is
reported as an error, with no automatic fallback or protection bypass. The
source branch is kept; after a confirmed merge, remote deletion remains a
separate confirmation. GitLab and Bitbucket retain their existing merge behavior.

`POST /api/workspaces/:id/merge-pr` accepts optional JSON
`{ "method": "merge" | "squash" | "rebase" }` for integrations advertising the
corresponding `forge.capabilities.mergeMethods`. An omitted body keeps the
existing provider default. Invalid values return 400; unsupported methods return
409 before any merge command runs.

### Modes

| Value | Behaviour |
|---|---|
| `auto` (default) | Kōbō reads the `origin` remote URL: host contains `github.com` → GitHub; host contains `gitlab` → GitLab; host contains `bitbucket` → Bitbucket Community; anything else → `none`. |
| `github` | Always use GitHub, regardless of the remote URL. |
| `gitlab` | Always use GitLab, regardless of the remote URL. |
| `bitbucket-community` | Always use Bitbucket Community (`bkt`), regardless of the remote URL. |
| `none` | PR/MR features are disabled. The PR block is hidden in the Git panel. |

Set the per-project value in **Settings → (project) → Forge**.

### Auto-detection

`auto` is designed to work without any configuration for the common cases:

- GitHub.com repositories: the remote URL contains `github.com` → GitHub detected automatically.
- GitLab.com repositories: the remote URL contains `gitlab` → GitLab detected automatically.
- Bitbucket Cloud repositories: the remote URL contains `bitbucket.org` → Bitbucket Community detected automatically.
- Self-hosted GitLab on a custom hostname (e.g. `git.mycompany.com`): the hostname does not contain `gitlab`, so `auto` falls back to `none`. Set `forge: gitlab` explicitly for these projects.

### CLI prerequisites

Kōbō delegates PR/MR operations to the forge CLI and ships no credentials of its own. You must install and authenticate the relevant CLI before the PR actions become available:

**GitHub:**

```bash
# Install: https://cli.github.com
gh auth login
```

**GitLab (GitLab.com):**

```bash
# Install: https://gitlab.com/gitlab-org/cli
glab auth login
```

**GitLab (self-hosted):**

```bash
glab auth login --hostname git.mycompany.com
```

**Bitbucket Cloud:**

Install [`bkt`](https://github.com/avivsinai/bitbucket-cli), then open **Settings → Forge** and enter your Atlassian email and a Bitbucket-scoped API token. Kōbō keeps this token locally, excludes it from settings exports, and passes it to `bkt` for Bitbucket workspaces and their agents. No `bkt auth login` context or interactive keyring prompt is required.

Kōbō only invokes the CLI binary. If the CLI is missing from `PATH` or not authenticated, PR/MR actions are disabled with an explanatory tooltip in the Git panel. Kōbō keeps working; only the PR/MR features are affected.

### UI behaviour

- The Git panel label adapts per forge: **Create PR** on GitHub and Bitbucket, **Create MR** on GitLab.
- When `forge` is `none` (or auto-resolves to `none`), the PR/MR block is hidden entirely: no errors, no placeholders.
- When the CLI is absent or unauthenticated, the button is disabled with a tooltip explaining the issue instead of surfacing a raw error.

### Creating a workspace from a PR/MR

The **Create workspace** page's **Import from a PR** button (Project Git section) opens a picker listing open pull/merge requests on the resolved forge, with pagination and quick filters (all / mine / review-requested) plus a text search.

- Requires a forge that supports listing PRs/MRs (GitHub, GitLab, or Bitbucket Community — see [CLI prerequisites](#cli-prerequisites) above); the button is disabled with a tooltip when the project's resolved forge is `none` or the CLI is unauthenticated. Forks are listed but not selectable.
- Selecting a PR/MR opens a guided stepper that diagnoses the local state (fetches the branch first) and walks through every conflict it finds one step at a time: an existing Kōbō workspace already tracking the branch (open it, or continue past an archived one), a worktree that already exists at the target path (attach to it or pick another path), local branch divergence from the remote (fast-forward, rebase your local commits on top, discard them, or keep as-is), uncommitted changes, and an in-progress rebase/merge/cherry-pick to resolve or cancel first. A rebase conflict leaves the worktree in that state for you (or the agent, via **Resolve with agent** in the Git panel) to finish.
- Once resolved, the worktree-mode toggle, project, and branch fields lock to the imported PR/MR (an **Unlock** control reverts to the normal "new worktree" flow). The PR/MR URL is stored on the workspace and its title/description can seed the mission context. Your own **Description** text, if you've written one, is never overwritten.
- **Advanced options → Skip setup script** is enabled by default for a PR/MR import. Turn it off to run the configured setup script before starting the agent. Ordinary attachment of an existing worktree outside PR/MR import still skips setup automatically.

## Notion integration

Pulls the body, title, and checklists of a Notion page to seed a workspace's tasks and acceptance criteria.

Enable the integration in **Settings → Notion**. Disabling it preserves its
credentials and existing workspace links but hides Notion import and automation
actions until it is enabled again.

Use **Test connection** in the same Settings tab to start the configured MCP
server, initialise it, and make a lightweight authenticated API request. The
result shows the elapsed time or an actionable configuration error.

### Setup

1. Visit <https://www.notion.so/profile/integrations> and create an internal integration.
2. Grant it at least *Read content*.
3. Copy the token (format `ntn_…` or `secret_…`).
4. Open the target Notion page → **…** → **Connections** → **Add connection** → select the integration. Kōbō can only read pages explicitly shared with the integration.

### Token sources

Resolved in this order:

1. `NOTION_API_TOKEN` env var
2. `NOTION_TOKEN` env var
3. The direct Notion connection saved in Settings (`NOTION_TOKEN` or `NOTION_API_TOKEN`)
4. If no direct connection exists, `~/.claude.json` → `mcpServers.notion.env.NOTION_TOKEN` (or `NOTION_API_TOKEN`)

The default config entry is named exactly `notion` and must be enabled.
`notionMcpKey` selects another exact key. An existing `OPENAPI_MCP_HEADERS` value
from the environment or selected entry is preserved; otherwise Kōbō constructs
the authorization headers from the resolved token.

For a direct connection, enter command `npx`, arguments `["-y", "@notionhq/notion-mcp-server"]` and an environment object containing your `NOTION_TOKEN`. No Claude installation is required.

The legacy shared-Claude configuration remains supported:

```bash
claude mcp add notion -s user -e NOTION_TOKEN=ntn_your_token -- npx -y @notionhq/notion-mcp-server
```

### Overriding the MCP command

The command and arguments come from `NOTION_MCP_COMMAND` / `NOTION_MCP_ARGS`,
then the direct saved connection or selected Claude MCP entry, then the bundled `npx -y
@notionhq/notion-mcp-server` defaults. Pin a version or use a fork:

```bash
NOTION_MCP_COMMAND=node \
NOTION_MCP_ARGS="./my-fork/dist/server.js" \
npx @loicngr/kobo
```

### Auto-assign on workspace creation

When `notionAssigneeProperty` is set, Kōbō updates the named People property on the imported page to `notionUserId`, but only if the property has no assignee yet. Both fields are global settings; leave blank to disable.

### Status field updates

When `notionStatusProperty` is set, Kōbō flips it to `notionInProgressStatus` as soon as the workspace starts work. Useful for keeping a Notion kanban in sync.

### Launch a ticket group

A ticket group is a Notion page linked to several tickets, such as an epic or a
project. On the create page, import the page, then enable **Launch as a ticket
group**. Kōbō creates a master workspace for the page and one sub-workspace per
selected ticket.

1. Choose the page properties that hold the tickets. They are Notion relation
   properties, which Notion can show as tabs under another label. Save them as
   the default from the form, or edit them in **Settings → Notion**.
2. Select the tickets. Those whose status belongs to Notion's *Complete* group
   start unselected. A launch accepts at most 100 tickets, and a page can link up
   to 300. Reading is paced for Notion's rate limit: about 100 seconds for 300.
3. Optionally choose the ticket property that lists the tickets to wait for, such
   as *Blocked by*. Kōbō cannot guess its name, so it offers every relation
   between tickets of the same database. The opposite property (*Blocks*) would
   reverse the order: check the **Waits for** lines before launching. Without a
   choice, tickets do not wait for each other. See [Order between tickets](#order-between-tickets).
4. Optionally write **Instructions for the sub-workspaces**. Each of them receives
   this text on top of its ticket and of the mission description. The master sees it
   too, as the instructions given to the sub-workspaces.
5. Choose the branch the sub-workspaces start from: the source branch of the form,
   like the master (default), or the branch of the master workspace. See
   [Start from the master's branch](#start-from-the-masters-branch).
6. Choose whether agents start working right after creation. When this is off,
   every agent is told to read its initial prompt, confirm, and wait for a
   message. Auto-loop is unavailable in that mode. The master
   starts at once, like any manual start. In both modes, the agent of a
   sub-workspace starts when `maxConcurrentAgents` leaves a slot free, in ticket
   order. **Start** launches it earlier. Until then the sub-workspace refuses
   messages.

Every workspace receives the usual initial prompt, the top-level text of the
group page (with a link to the full page) and its ticket list. The master is told to coordinate the sub-workspaces without
implementing their tickets; it needs a permission mode other than Plan to send
them messages. Sub-workspaces inherit the project, source branch (unless they start from the
master's branch), agent settings, tags, sprint and description. Auto-loop applies to them only, and attached files
go to the master only.

Sub-workspaces are created one after another in the background, and the result of
each one appears in the master's conversation. A failed ticket does not stop the
others. The launch waits while another operation holds the master. Restarting
Kōbō, or archiving or deleting the master, drops the tickets not created yet;
after a normal shutdown or an archive, the conversation names them. A
sub-workspace still waiting for a slot keeps its initial prompt: after a restart,
auto-loop resumes it, otherwise click **Start** in its banner. If the setup
script fails for the master, no sub-workspace is created. The status and assignee automations above
apply to the group page and to each launched ticket.

#### Start from the master's branch

With **Sub-workspaces start from the master workspace's branch**, the group is
collected on one branch: the source branch of every sub-workspace is the branch of
the master, so their pull requests target it, and the pull request of the master
then brings the whole group into the project's source branch.

- The sub-workspaces start from the branch as it is in the local repository, even
  when it is not on origin.
- Push the master's branch before the first pull request: a forge refuses a target
  branch it does not have, and Kōbō then says which branch to push. Kōbō does not
  push it by itself; the agents are told to follow the project's Git instructions.
- Until then, **Rebase**, **Merge** and reviews of a sub-workspace use the local
  branch of the master. Changing its source branch with the default script is
  refused, because the script could not tell which commits to keep.
- Renaming the master's branch during the launch is safe: the sub-workspaces still
  to come start from the new name.
- Tickets that wait for others are released by pull requests merged into the
  master's branch.
- The choice applies to the whole launch and is not saved in presets.

#### Order between tickets

The sub-workspace of a ticket that waits for others is created at once, but its
agent does not start. Its card and its page name the tickets it waits for, and it
refuses messages meanwhile. Its Notion status changes when its agent starts.

- When the pull requests of all these tickets are merged into its source branch,
  Kōbō updates its branch from origin, runs the setup script, then starts the agent
  as soon as a slot is free. The check runs every 30 seconds, and a merge made while
  Kōbō was stopped is noticed at the next start.
- **Start anyway** starts it immediately, without waiting for the merges.
- A pull request closed without being merged leaves the ticket waiting and shows
  a warning.
- If the source branch was rewritten meanwhile, a waiting branch without commits of
  its own starts again from it.
- If the branch cannot be updated, the conversation says why once and Kōbō keeps
  trying. If the setup script fails, fix it and click **Start**.
- Blocking tickets already in Notion's *Complete* group are ignored. The order is
  read once, at launch: later changes in Notion have no effect.
- A blocking ticket that is not part of the launch is pointed out in the form. It
  only unblocks others through its own workspace in the same project; otherwise
  use **Start anyway**. The same applies to work merged without a pull request, into
  another branch, after its workspace was archived, or with PR watching disabled.
- Tickets that block each other are refused.

## Sentry integration

Turns a Sentry issue URL into a "fix workspace": Kōbō extracts the stacktrace, tags, and offending spans, writes them to `.ai/thoughts/SENTRY-<id>.md`, and primes the agent with a TDD fix workflow plus live access to the Sentry MCP tools.

Enable the integration in **Settings → Sentry**. Disabling it preserves its
configuration and existing workspace links but hides Sentry import and
automation actions until it is enabled again.

Use **Test connection** in the same Settings tab to initialise the configured
MCP server and run its identity check. The result shows the elapsed time or an
actionable configuration error.

### Setup

1. Generate a Sentry auth token with at least `project:read`, `event:read`, `org:read`. User tokens (format `sntryu_…`) are simplest for personal use.
2. Register the Sentry MCP in Claude Code:

   ```bash
   claude mcp add sentry -s user \
     -e SENTRY_ACCESS_TOKEN=sntryu_your_token \
     -e SENTRY_HOST=your-org.sentry.io \
     -- npx -y @sentry/mcp-server@latest
   ```

   For self-hosted Sentry, set `SENTRY_HOST` to your hostname (e.g. `sentry.mycompany.com`).

Alternatively, save command `npx`, arguments `["-y", "@sentry/mcp-server"]` and the appropriate environment variables in **Settings → Sentry → Direct connection**. This works without a Claude installation. Direct credentials live in the private `KOBO_HOME/integrations.json` file (mode `0600`) and are excluded from settings exports. Saving replaces the complete connection; only configured/unconfigured status is returned to the browser. Clearing the direct connection restores legacy lookup.

### How Kōbō picks the entry

Uses the direct saved connection when present. Otherwise reads `~/.claude.json` and uses the first entry under `mcpServers` whose key contains `sentry` (case-insensitive) **and is not disabled**. To force a specific entry, set the global `sentryMcpKey` setting to its exact key.

### Usage

1. Paste a Sentry issue URL in the workspace creation form (**Import Sentry**).
2. Submit. Kōbō extracts the issue, writes `.ai/thoughts/SENTRY-<shortId>.md`, creates a `Fix: <title>` task, and boots the agent with the fix workflow.
3. The Sentry Short-ID (e.g. `ACME-API-3`) becomes the branch prefix (`fix/ACME-API-3--slug`), which means commit messages like `Fixes ACME-API-3` will auto-close the issue on merge.

When Sentry is active, the workspace description field becomes optional; the extracted context is enough to start work.

## Slack integration

Links a Slack channel to a workspace so a person can drive its agent from Slack. A mention of the bot, or a reply inside a thread the bot already tracks, becomes a normal chat message in the workspace; the agent can answer in the thread through its managed Slack tools. It uses Slack Socket Mode (an outbound WebSocket opened by Kōbō), so no public URL, tunnel or inbound firewall rule is needed.

Enable it in **Settings → Slack**. The same tab holds a setup guide that follows the steps below. Disabling the integration keeps the stored tokens, the allow-list and existing channel links, but disconnects from Slack and ignores inbound messages. Kōbō uses the official `@slack/socket-mode` and `@slack/web-api` packages.

In **Settings → Integrations → Slack**, enable compaction notices to post one message in the linked channel when its workspace starts compacting context. A separate toggle posts a notice when a workspace enters the error or quota state. Both global preferences default to off. Notices are sent only while Slack is connected.

### Setup

1. **Create the app.** Open <https://api.slack.com/apps>, click **Create new app**, choose **From scratch**, then **Paste a manifest**, pick your Slack workspace, select the JSON tab and paste the manifest below:

   ```json
   {
     "display_information": {
       "name": "Kobo",
       "description": "Relie des canaux Slack aux agents d'un workspace Kobo",
       "background_color": "#1a1a1f"
     },
     "features": {
       "bot_user": {
         "display_name": "Kobo",
         "always_online": true
       }
     },
     "oauth_config": {
       "scopes": {
         "bot": [
           "app_mentions:read",
           "channels:history",
           "groups:history",
           "channels:read",
           "groups:read",
           "chat:write",
           "reactions:write",
           "files:read",
           "files:write",
           "users:read"
         ]
       }
     },
     "settings": {
       "event_subscriptions": {
         "bot_events": [
           "app_mention",
           "message.channels",
           "message.groups"
         ]
       },
       "interactivity": {
         "is_enabled": true
       },
       "org_deploy_enabled": false,
       "socket_mode_enabled": true,
       "is_hosted": false,
       "token_rotation_enabled": false
     }
   }
   ```

2. **Generate the app token.** In **Basic Information**, under **App-Level Tokens**, generate a token with the scope `connections:write`. It starts with `xapp-`.
   Interactivity is what lets the bot post answer buttons; Socket Mode needs no request URL for it. For an app created before buttons were added, open **Interactivity & Shortcuts** in the Slack app settings and turn **Interactivity** on, or paste the updated manifest under **App Manifest**.
   For an app created before agents could send files, add the bot scope `files:write` under **OAuth & Permissions** and reinstall the app (the reinstall may need an admin's approval).
3. **Install the app.** In **Install App**, install it to the workspace. If installs need approval, wait for an admin. Copy the **Bot User OAuth Token** (`xoxb-…`). Leave token rotation and PKCE off.
4. **Paste both tokens** in **Settings → Slack**, save them and enable the integration. The status line shows the bot and team names once connected.
5. **Allow yourself.** Select your name under **Allowed Slack members** and save. You can also enter your Slack member ID if the directory is unavailable.
6. **Invite the bot and link a channel.** Run `/invite @Kobo` in each channel to listen to, then pick that channel in the workspace configuration menu. Several workspaces can select the same channel. Each workspace has its own optional bot-message text filter.

### Tokens and settings

The two tokens are stored under the `slack` key of `KOBO_HOME/integrations.json` (atomic write, mode `0600`), never in `settings.json`, and are excluded from settings exports. The API only returns configured/connected status, never a token. The `slackEnabled` flag and the `slackAllowedUserIds` list are ordinary global settings (settings migration v73). SQLite migration v62 adds the `workspaces.slack_channel_id` column and the `slack_messages` table.

### Who can drive an agent

The allow-list holds Slack member IDs. An **empty list allows nobody**. Messages from anyone else are ignored silently: no reaction, no reply, nothing stored. Only plain messages, file shares and thread broadcasts are processed; edits, deletions, joins and other subtypes are ignored.

A message is addressed to the agent when it mentions the bot, or when it is a reply inside a thread Kōbō tracks (one that already holds an accepted message from an allowed user, or a post by the bot). Other channel messages are not delivered.

### What happens to a message

Delivery goes through the same path as a message typed in the Kōbō chat, so lifecycle, compaction and permission guards still apply, and the chat shows the message labelled with the Slack display name. Each message has a state in the local `slack_messages` table:

| State | Meaning |
|---|---|
| `queued` | Accepted but not yet deliverable (agent busy, compacting, starting...). |
| `dispatching` | Claimed for delivery. |
| `delivered` | Accepted by the agent; the bot adds an `eyes` reaction. |
| `rejected` | Refused: workspace archived or purged, queue full, expired after 24 hours, channel unlinked before delivery, or attachments sent to an auto-loop workspace. Kōbō posts a notice with the reason in the thread. A queued message whose sender was removed from the allow-list is also rejected, silently. |
| `unknown` | Dispatch was interrupted before confirmation. It is **never retried automatically**. |
| `context` | Earlier thread message stored for reading only (see below). |

Messages the bot posts are stored with direction `out` and state `sent`.

- Every queued message gets an `hourglass_flowing_sand` reaction so the sender knows it was received.
- A 15-second tick retries queued messages. At most 50 messages are queued per workspace, and a queued message expires after 24 hours.
- Before dispatching, Kōbō claims the row with a compare-and-set, so a message rejected meanwhile (unlinked channel, archive) is never delivered afterwards.
- Reading the reactions: `eyes` means delivered; `hourglass_flowing_sand` means queued and still pending; no reaction at all means Kōbō did not receive the message or did not accept it (not connected, sender not on the allow-list, channel not linked). Check the status in Settings and send it again.
- Delivered messages reflect workspace status on the 15-second tick: 👀 received or executing, 🤔 brainstorming, 📦 compacting context, ❓ waiting for your answer, ✅ idle or completed, ⚠️ error, and 🚫 quota reached. A state change replaces the bot’s previous reaction. Tracking starts after the first tick of age and ends on idle, completion, error or quota. It covers the latest 200 delivered messages per workspace in memory; stopping the integration leaves their last reactions in place. Button clicks and answers to mirrored questions keep their own acknowledgement rules. For auto-loop, status describes the workspace; an instruction may still be waiting for its iteration.
- The Slack status card in Settings shows a warning when the integration is enabled with an empty allow-list, and a line describing the last message or click addressed to Kōbō since it started: an authorized app’s new decision card, a message that mentions the bot or is posted in a thread Kōbō tracks, or a click on a Kōbō button or question control. Other channel traffic (chatter without a mention, joins and the bot's own posts) does not change it. The line says delivered, queued, refused, delivery uncertain (could not be confirmed and was not retried), or ignored with the reason (author not on the allow-list, channel not linked, a mention with no text or file, or a click on an unknown or closed message). A queued message updates the line when it is later delivered, refused or expires, keeping its time. Only the time, the outcome and the reason are exposed, in memory; no user, channel or text. Refresh it with the button next to the status.

### Attachments

Files shared with the message follow the same policy as chat attachments (supported formats, 10 files, 50 MiB each and in total; see [Attachments in workspace chat](#attachments-in-workspace-chat)). Files are filtered on their Slack metadata before any download. A file whose download fails three times in a row is skipped. Skipped files are named to the agent and in one notice in the thread, so nothing disappears silently.

### Decision cards from another Slack app

Link the channel to a workspace. In **Settings → Slack**, add the originating bot's Slack bot ID (`B…`) to the authorized card bots. To find the ID, give the agent the permalink of an existing decision card in the linked channel and ask it to read the card with `slack_read_card` and report its `bot_id`. The list starts empty and applies to all linked channels.

In each linked workspace’s Slack configuration, enter a literal text filter if it should receive only matching messages. Choose a distinct phrase for each workspace sharing the channel. A new top-level message from an authorized bot containing the filter text (case-insensitive) enters the matching workspace’s agent queue, even without buttons or an @mention. Replies stay with the workspace that owns the thread.

If several filters match, no workspace starts. If no filter matches, a decision card goes to the only workspace with an empty filter, if one exists. A plain bot message requires a matching filter. Existing links start with an empty filter. Changing channels clears the filter for that workspace. Configure the workspace instructions with the decisions the agent may make. For example, a workspace can compare the service and ticket described by OpenClawDev and reply **Rattacher à TICKET-307** in the card's thread. The receiving app must accept text replies from Kōbō's bot and apply the decision. A successful post confirms submission. A reply from the originating app can confirm the outcome.

Thread replies from other apps are available as context in tracked threads. They do not start an agent turn or answer a pending human approval. For a card posted before linking the channel, give the agent its Slack permalink and ask it to handle that specific card.

### Thread context

When a message mentions the bot from inside an existing thread that Kōbō is not yet tracking, Kōbō stores the earlier messages of that thread (up to 100) as `context` rows. They are **not** delivered as messages. The agent reads them on demand with `slack_read_thread`, whose output marks them as untrusted background, not instructions.

### Agent tools

Four MCP tools, `slack_post_message`, `slack_close_buttons`, `slack_read_card` and `slack_read_thread`, are listed for every workspace-bound managed launch. When no channel is linked, or the thread is unknown, the call is refused (`Slack is not available for this workspace` for posting without a link, `Unknown Slack thread` for an unknown thread) rather than the tool being hidden:

- `slack_post_message` posts `text` (up to 12000 characters) to the linked channel, optionally in a thread (`thread_ts`). `@channel`, `@here` and `@everyone` are neutralised, so an agent cannot mass-ping. Optional `buttons` (1 to 5, each a unique plain-text `label` of 1 to 75 characters and an optional `style` `primary` or `danger`) and `multiple` (default false, only with `buttons`) turn the post into a question with fixed answers (see [Buttons](#buttons)). Optional `files` (1 to 5 paths relative to the worktree root, 20 MiB each and 50 MiB together, not combined with `buttons`) are uploaded into the thread of the posted message once the text is posted, and the result gives the number uploaded. A path that leaves the worktree, including through a symlink, is refused as not found. An empty file is refused before anything is posted. When an upload fails, or Slack stops during an upload (the file in flight is abandoned at once), the text stays posted, nothing is retried, and the error says how many files were sent and gives the `ts` of the posted text so the agent does not post it again; a missing `files:write` scope gets its own error, with the same `ts`. If the workspace channel is unlinked or changed while the files are read, nothing is posted. An upload abandoned after its 120-second limit cannot be cancelled and may still appear in the thread afterwards, so check the thread before sending the same file again. Uploading needs the bot scope `files:write`.
- `slack_close_buttons` closes the buttons of a message the agent posted with buttons (`message_ts`, optional `note`); see Buttons below.
- `slack_read_card` reads the current visible text, choices and bot ID of a decision card from its parent permalink or timestamp.
- `slack_read_thread` reads stored messages of a thread (`thread_ts`, `limit` 1-50, optional `before`; each message shows its `ts`, and a bot message posted with buttons shows `buttons: "open"` or `"closed"`, so an agent that lost a `ts` can find it): delivered messages, the bot's posts and context rows. Messages still queued, refused or with an uncertain delivery are left out. It reads Kōbō's local store, so it works while Slack is disconnected.

The `get_workspace` MCP tool returns the workspace's linked Slack channel id to internal and external MCP clients, like its sprint id. Tokens, the allow-list and the link action are not exposed to any MCP client.

They are managed, workspace-bound tools only: they are **not** exposed through the external `/api/mcp` endpoint or the global stdio server, and a call can only target the launch's own workspace.

Reading is available to every workspace-bound launch. Posting and closing buttons are available to writable and Plan launches, and denied to restricted launches: parallel review, automatic final review, handoff generation, review with return to the original session, and native Mistral Vibe review. A sequential review on Claude Code or Codex started **without** a return is not restricted and may post. Any Mistral Vibe review is restricted, with or without a return, because Kōbō marks every native Vibe review read-only.

### Buttons

With `buttons`, the post shows the text, one row of buttons and the hint "You can also reply in this thread." The text still serves as the notification fallback, and the mass-ping neutralisation applies to the labels too.

A click is handled like a message from the clicker: only allow-listed users count (anyone else is ignored silently, nothing stored), the click is stored in the message thread and goes through the same queue, states, notices and at-most-once delivery as a typed message. The agent receives `Clicked: <label>` under the usual header with an extra `button` segment; `slack_read_thread` lists the delivered click as a message from the user. Kōbō takes the label from what it stored when posting, never from the click payload.

- **Single answer** (`multiple` false, the default): the first click wins atomically; later or repeated clicks are ignored. As soon as the click is accepted, the buttons and the hint are replaced by `Answered: <label> - <name>`.
- **Multiple answers** (`multiple: true`): the buttons stay and every click is delivered; the bot adds `eyes` to its own message when a click reaches the agent.

A single-answer message keeps its "Answered" line even when the click is later refused at delivery (the clicker was removed from the allow-list, the click waited more than 24 hours, or the workspace was archived), and the agent then receives nothing. People can still answer in plain text in the thread.

A text reply in the thread keeps working as before and does not remove the buttons: Kōbō never closes them on its own. When the agent considers that a text reply answered its question, it calls `slack_close_buttons` with the `ts` that `slack_post_message` returned. The buttons and the hint are then replaced by `Answered in the thread.`, or by the optional `note` (1 to 150 characters, plain text, channel-wide mentions neutralised), and later clicks on that message are ignored silently; clicks of that message still waiting in the queue are discarded with the close, silently (the message itself now says it was answered), while a click already being delivered is not recalled. If the close is undone because the Slack update failed, those discarded clicks go back to the queue and are delivered as usual. Newlines and control characters in the note are collapsed into single spaces. This works for single-answer and multiple-answer messages alike. Closing is atomic and reflects Slack: if the Slack update fails, the close is undone and the call fails with `Slack request failed`, so the agent can retry. It returns `closed: false` and changes nothing when a click or an earlier close already won, and the call fails with `Unknown Slack message` for a message that is not one of this workspace's button messages in its linked channel. The permission rule is the same as for posting (writable and Plan launches, not restricted ones). A click is not a Slack message, so no reaction is ever put on it: a queued click shows no hourglass. A click on an archived workspace, or with a full queue, is refused with the usual notice in the thread and does not answer a single-answer message. SQLite migration v63 adds the button columns to `slack_messages`. Buttons need **Interactivity** enabled in the Slack app (setup step 1 above).

#### Posting from Plan, per engine

Plan stays conversation-only for files and commands. The Slack post, and closing the buttons of a post, are explicit exceptions, because they answer the person who wrote; so are progress reports and [notes, pins and scratchpad files](#notes-and-scratchpad). What follows is what the code is expected to do. It has **not been verified against a live run**.

- **Claude Code:** the Plan launch is not read-only for Kōbō's tool gate, so the call is allowed without a prompt (covered by a test). Not verified: that the Claude runtime in plan mode reaches that gate for this tool, and that the model chooses to call it.
- **OpenAI Codex:** Kōbō's MCP tools are pre-approved and the post is made by the backend, the same path as other Plan-mode Kōbō MCP calls. Not verified: whether Codex's plan collaboration mode discourages the call.
- **Mistral Vibe:** has no Plan mode. Ordinary Interactive/Strict/Bypass launches can post; every Vibe review cannot.

### Mirrored blocking questions

When the agent asks a blocking question (the question that puts the workspace in `awaiting-user`, such as Claude's AskUserQuestion), Kōbō can post it in the linked channel itself, and an allow-listed person can answer it there. The answer unblocks the agent exactly as if it had been given in the Kōbō question panel. Choose the mode per workspace with **Mirror blocking questions**, under the channel selector in the workspace configuration menu (shown once a channel is linked):

- **Never** (default): nothing is posted.
- **Only for conversations from Slack** (`slack-conversation`): posted only when the last message of the asking conversation came from Slack in the linked channel, in that message's thread.
- **Always** (`always`): posted in that thread when there is one, otherwise as a new message in the channel, which becomes the thread.

Only the current question of the main conversation is mirrored, one question per Slack message: when a tool call asks several questions, the next one is posted once the previous one is answered, and they are submitted together after the last answer. Questions asked by review sessions that Kōbō tracks are not mirrored: parallel reviews, the reviewer of a review that returns its report to the original conversation (auto-loop final reviews always do), and a running review launched with the review-only marker (any Mistral Vibe review). A review started without a return to the original conversation becomes the workspace's ordinary conversation, so its questions are mirrored.

- **Single choice** (1 to 10 options): one button per option. Labels longer than 75 characters are shortened on the button; the full label is what the agent receives.
- **Multiple choice** (1 to 10 options): checkboxes and a **Submit** button. Submit with nothing checked does nothing.
- **More than 10 options, or none:** no controls; answer by replying in the thread.
- **Free text:** a reply in the question's thread is taken as the answer when the engine accepts free text (Claude Code: always, as "Other"; OpenAI Codex: when the question allows "Other" or has no options; Mistral Vibe: free-text fields only). The hint under the question says whether a reply is accepted. A reply taken as an answer gets the `eyes` reaction and is not delivered as a chat message; otherwise a reply is an ordinary Slack message.

Only allow-listed people can answer; anyone else is ignored. The first accepted answer wins; its controls are replaced by `Answered: <labels> - <name>` (or `Answered in the thread - <name>`). The answer is submitted once and never retried. If the engine refuses it, Kōbō replies `This answer was not accepted. Answer in Kōbō.`; if the question was answered in Kōbō first, its message shows `No longer pending - handled in Kōbō.`; on any other failure, `Kōbō could not submit this answer. Answer in Kōbō.`. In these three cases a reply taken as an answer loses its `eyes` reaction. While the next question of the same tool call is being posted, nothing can be answered: a reply sent in that moment is an ordinary Slack message. If that next question cannot be posted, Kōbō replies `Kōbō could not submit this answer. Answer in Kōbō.` and the question must be answered in Kōbō. A question answered elsewhere, cancelled, or whose agent stopped shows `No longer pending - handled in Kōbō.`, and later clicks are ignored. Unlinking the channel, switching to **Never**, archiving or purging closes the shown questions the same way. Pending questions do not survive a Kōbō restart: their messages show `No longer pending - Kōbō restarted.` and the question must be answered in Kōbō.

Permission requests are only signalled: one notice in the thread names the tool (never its input) and says an approval is expected in Kōbō. A question asking for a secret value is never mirrored; one notice asks to enter it in Kōbō. SQLite migration v64 adds the `slack_question_mirror` column and the `slack_questions` table. Answering requires **Interactivity** in the Slack app, like buttons.

What cannot be verified without a real Slack workspace: the rendering of checkboxes and the state carried by a real Submit click, and each engine's acceptance of answers given from Slack (covered only by tests with the documented question shapes).

### Unlinking, archiving and deletion

Unlinking or re-linking a channel deletes only that workspace’s stored Slack messages and rejects its queued ones. Kōbō retains the workspace, channel and thread identifiers so replies to its existing threads cannot start another linked workspace. Archiving a workspace keeps the link but rejects inbound messages. Deleting a workspace cascades its stored messages.

### Limits

- Messages sent while Kōbō is stopped or Slack is disconnected are **lost**: there is no catch-up. Resend them.
- Run **one Kōbō instance per Slack app**. Two instances on the same app tokens split the events between them.
- Slack rate limits apply; Kōbō does not retry beyond a small bounded number of attempts.

### Security note

An allow-listed Slack user drives the agent with the **workspace's permission mode, including Bypass**. The allow-list is an operator-level grant: add only people you would trust with a terminal on this machine, and prefer a restrictive permission mode for linked workspaces. File downloads are restricted to HTTPS Slack hosts. See [SECURITY.md](./SECURITY.md#slack-integration).

## Voice transcription

Local push-to-talk transcription using [`whisper.cpp`](https://github.com/ggml-org/whisper.cpp). Available in the workspace chat input and the workspace creation form.

### Requirements

- `whisper-cli` from whisper.cpp
- `ffmpeg`
- `cmake` (only to build whisper.cpp from source)
- At least one Whisper model downloaded via **Settings → Voice**

### Install whisper.cpp (Linux / macOS)

```bash
git clone https://github.com/ggml-org/whisper.cpp.git
cd whisper.cpp
cmake -B build
cmake --build build -j
# Binary lands at build/bin/whisper-cli
```

Alternatively, grab a prebuilt archive from the [whisper.cpp releases](https://github.com/ggml-org/whisper.cpp/releases) and point Kōbō at the extracted binary.

### Install whisper.cpp (Windows)

1. Install CMake and Visual Studio Build Tools (C/C++).
2. Build whisper.cpp as above, or use a prebuilt archive.
3. Verify in PowerShell:

   ```powershell
   where whisper-cli
   whisper-cli -h
   ```

### Install ffmpeg

**Ubuntu / Debian:**

```bash
sudo apt update
sudo apt install -y ffmpeg
```

**macOS:**

```bash
brew install ffmpeg
```

**Windows:**

```powershell
choco install ffmpeg     # or: scoop install ffmpeg
where ffmpeg
```

### Configure in Kōbō

**Settings → Voice**:

- Enable voice transcription.
- Optionally set the binary paths. Empty falls back to `WHISPER_CPP_COMMAND` env var, then `PATH`, for whisper-cli; `ffmpeg` is looked up in `PATH`.
- Download a model from the **Whisper models** section (sizes range from ~75 MB for `tiny` to ~3 GB for `large-v3`). The storage directory is displayed at the top of the section. Downloads are chunked and stream to disk with a live progress bar, and can be cancelled mid-flight.
- Pick the active model.

The Voice panel shows the runtime status for whisper-cli and ffmpeg so misconfigurations are visible immediately.

### Model sizes (approximate)

| Model | Disk | Recommended temperature |
|---|---|---|
| `tiny` | ~75 MB | `0.1` |
| `base` | ~142 MB | `0.1` |
| `small` | ~466 MB | `0.2` |
| `medium` | ~1.5 GB | `0.2` |
| `large-v3` | ~3.1 GB | `0.2` |

### Advanced parameters

- **Temperature** (`0`–`1`): decoding stability vs flexibility.
- **Initial prompt**: biases recognition for custom vocabulary, names, or jargon.
- **Translate to English**: translate non-English speech rather than transcribing it.
- **Suppress non-speech tokens**: reduce non-speech artefacts in the output.

## Skill suites

Kōbō's generated instructions cover reviews, auto-loop grooming, QA and brainstorming. Standard uses neutral instructions; external suites reference their skills by name. The **Settings → Skills → Skill suite** selector picks which ecosystem those prompts target. Seven options are supported:

| Suite | Auto-prompts cite | Best for |
|---|---|---|
| `standard` (fresh-install default) | Neutral, engine-independent instructions without named external skills | First use and repositories with their own conventions |
| `superpowers` | `superpowers:*` skills (brainstorming, writing-plans, executing-plans, TDD, debugging, requesting-code-review, …) | Plugin-driven workflow inside Claude Code |
| `gstack` | gstack slash commands (`/review`, `/ship`, `/qa`, `/browse`, `/design-review`, `/investigate`, `/codex`, …) | Concrete CLI-driven workflows, browser-based QA, opinionated ship/deploy loop |
| `superpowers+gstack` | Both, specialised by intent (e.g. `/review` for tactical bug-hunting, `superpowers:requesting-code-review` for principles-level critique) | Users who install both suites and want each used for what it does best |
| `ecc` | ECC review, testing, debugging and verification skills referenced by the bundled prompts | Users with ECC skills available to their engine |
| `superpowers+gstack+ecc` | Combined instructions for the three installed suites | Users who already maintain all three ecosystems |
| `custom` | Whatever you write in the `custom*` fields (Settings → Skills → Custom prompts) | Air-gapped, suite-agnostic, or non-standard setups |

Switching the selector only changes the prompt text Kōbō emits; it does **not** install or remove anything. Pick whichever matches the skills you have available in your Claude Code / Codex environment.

### standard

The fresh-install default. No external skill package is required. Agents receive
neutral instructions and can still follow repository conventions and explicit user
requests. Standard does not remove skills already available in the agent runtime.
Use the dedicated Skills step in the Settings guided tour for an in-app explanation.

### superpowers

An optional open-source Claude Code plugin covering brainstorming, writing-plans, executing-plans, TDD, systematic-debugging, requesting / receiving-code-review, dispatching-parallel-agents, etc. Kōbō also surfaces specs from `docs/superpowers/specs/` and plans from `docs/superpowers/plans/` in the right-drawer Documents browser.

Install inside Claude Code:

```bash
/plugin marketplace add obra/superpowers-marketplace
/plugin install superpowers@superpowers-marketplace
```

Repo: <https://github.com/obra/superpowers>.

### gstack

CLI-driven skill suite with a different philosophy: concrete slash commands for navigation (`/browse`), QA (`/qa`, `/qa-only`), design (`/design-review`, `/plan-design-review`, `/design-shotgun`, `/design-html`), strategy (`/office-hours`, `/plan-ceo-review`, `/plan-eng-review`), debugging (`/investigate`, `/codex`), and the full ship loop (`/ship`, `/land-and-deploy`, `/canary`, `/document-release`). Voice triggers exist for many of the commands.

When this suite is active, Kōbō's review template tells the agent to invoke `/review`, the auto-loop review gate uses gstack's reviewer, and the QA prompt routes to `/browse` for real-browser smoke tests.

Install by following the instructions in the [gstack repo](https://github.com/garrytan/gstack), then switch the suite to `gstack` in **Settings → Skills**.

### superpowers + gstack

When both suites are installed, set the selector to `superpowers+gstack`. Kōbō's prompts then cite each suite for what it does best: superpowers for the discipline (TDD loop, plan execution, parallel subagents), gstack for the tactical surface (real-browser QA, design audits, ship pipeline, codex second-opinion).

### ECC and combined suites

Choose `ecc` when the ECC skills referenced by Kōbō are already available to the
selected engine. Choose `superpowers+gstack+ecc` only when all three suites are
available. Kōbō adapts its instructions but does not install, update or verify the
availability of external suites. Suite selection never overrides workflow
preferences, engine permissions or narrower instructions from the user.

### custom

Lets you bypass the bundled prompts entirely and write your own. The five `custom*` fields under **Settings → Skills → Custom prompts** are seeded with neutral, suite-free defaults (the *AGNOSTIC* prompt strings in `src/shared/skill-suite-prompts.ts`) so you have a starting point. Useful for air-gapped setups, internal forks, or compliance environments where a third-party plugin is off-limits.

## gbrain (companion MCP)

[`gbrain`](https://github.com/garrytan/gbrain) is a separate companion tool: a per-project knowledge graph and semantic search index, with an MCP server interface. It's **not** a Kōbō skill suite (it doesn't change the auto-generated prompts) but it plugs into Kōbō workspaces transparently via the standard Claude Code MCP config: Claude Code sessions can inherit MCP servers registered in `~/.claude.json`. Codex uses its own native MCP configuration; Kōbō does not copy arbitrary Claude MCP entries into Codex. The managed Notion/Sentry connections described above are supplied explicitly to all three engines.

When gbrain is configured, the agent gets access to tools like:

- `search`, `query`, `resolve_slugs`: semantic + graph search over the project's indexed content
- `get_page`, `put_page`, `delete_page`, `get_chunks`, `get_versions`, `revert_version`: page-level knowledge-graph CRUD
- `add_link`, `remove_link`, `get_links`, `get_backlinks`, `traverse_graph`, `find_orphans`: link operations
- `add_tag`, `remove_tag`, `get_tags`: tagging
- `submit_job`, `list_jobs`, `get_job`, `get_job_progress`, `pause_job`, `resume_job`, `retry_job`, `replay_job`, `cancel_job`: async ingestion jobs
- `add_timeline_entry`, `get_timeline`, `log_ingest`, `get_ingest_log`: per-project activity log
- `file_list`, `file_upload`, `file_url`: file attachments
- `sync_brain`, `get_health`, `get_stats`: administration

Install the CLI by following the instructions in the [gbrain repo](https://github.com/garrytan/gbrain), then initialise and register it with Claude Code:

```bash
# 1. Initialise a brain for this project (or use a shared remote brain)
cd /path/to/your/project
gbrain init

# 2. Register the MCP server in Claude Code (Kōbō reads the same ~/.claude.json)
claude mcp add gbrain -s user -- gbrain mcp
```

Once registered for the chosen engine, Kōbō workspaces opened on this project can see the `gbrain__*` tools automatically. The `/sync-gbrain` gstack skill keeps the index fresh after large refactors. Repo: <https://github.com/garrytan/gbrain>.

Pairing notes:

- gbrain pairs especially well with the `gstack` skill suite (which calls `gbrain search` in several of its skills) and with auto-loop mode (the agent can query past work without re-reading the diff every iteration).
- If you don't use gbrain, the agent falls back to `grep` / `Read` for code exploration; no setup is required.

## Workspace sorting, split view and absence digest

The workspace drawer's sort menu offers last activity, creation date, name and
attention priority, in either direction. The preference is saved in the browser.
Sorting applies within the existing status/project groups, including archives;
search relevance remains primary while searching. Last activity uses workspace
updates and agent liveness events, never the read marker from opening a workspace.

**Split view:** choose “Open side by side” in the workspace header’s overflow menu, or “Open beside”
in a workspace context menu. Each pane has its own workspace/session selection,
conversation, Git/documents panels and terminal. Select workspaces with the two
selectors and drag the divider (stacked vertically on small screens). The active
pane is marked at the top and the recipient is named explicitly. The URL preserves
both workspace choices on reload; the divider position is browser-local. Closing
or navigating away checks unsaved files and unsent pane messages. Each pane runs
an isolated same-origin client, so split mode uses two additional client instances
and WebSocket connections. Browser/audio notifications stay with the host client.

**Since your last visit:** the entry at the bottom of the workspace drawer lists questions, approval requests,
session endings, agent errors and PR changes since the browser's previous visit.
The global **Settings → Notifications → Since your last visit** toggle
(`activityDigestEnabled`, enabled by default) hides this entry and stops browser
visit tracking and new server-side journal entries when switched off and saved.
Existing history and browser checkpoints are preserved. Re-enabling resumes
tracking; events occurring while disabled are not collected retroactively.
Click an entry to open its workspace and, where available, its session or Git panel.
“Mark displayed events as read” acknowledges only the loaded entries; older pages
can be loaded before acknowledging. No automatic agent or workspace action runs.

Significant event metadata is retained server-side for 30 days, starting when this
version is installed; conversation contents are not copied into the journal.
Tracking the last visit is browser-local and only advances while the application
is visible and no digest entries remain unread. A first visit establishes a
checkpoint rather than presenting historical events. Deleted workspaces and
expired activity do not appear. SQLite migration v41 creates the journal without
changing existing workspace or conversation records.

**Unavailable actions:** Tools, Git and development-server controls explain common
blocking conditions (archived/purged workspace, running agent or operation, missing
configuration). Explanations remain visible and keyboard-accessible even when the
button is disabled; setup configuration links directly to the Scripts settings.

The compact workspace header opens sessions from its title. **Configure** groups
model, effort, permissions and auto-loop; the overflow menu holds split view,
command palette, panel visibility and the guided tour. Stop remains visible while
an agent runs. The active model badge describes a running session only.

Dismissed agent error banners stay dismissed after a reload in the same browser;
the conversation history is preserved and new errors still appear. The Help menu
can mark all current tour steps as seen at once, without hiding future additions.
Queued messages are shared with split panes through the host client, so they
remain visible and cancellable across view changes. Unsent drafts are retained per
workspace within the tab; closing or reloading the tab still warns before losing them.

While the agent compacts its context, the workspace shows **Compacting** in its
status indicators. Sending a chat message is temporarily disabled, including
keyboard shortcuts; the draft remains editable and is preserved. Sending becomes
available again when compaction finishes. This status survives page reloads, and
**Stop** remains available if you need to stop the agent.


### Checkout and process recovery

PR checkout matches an existing workspace by project and branch. A branch already checked out in a worktree can be attached; creating another worktree on that same branch is disabled. Keeping uncommitted changes cannot be combined with a hard reset: choose stash or commit first, or keep the branch. Checkout diagnosis includes staged, unstaged and untracked contents, including nested Git repositories; changing them invalidates the pending decision. Ignored files are excluded. This check detects changes between diagnosis and resolution; it cannot lock out edits from an unrelated terminal at the instant Git mutates a file.

Source-branch changes and their rollback require the worktree to be on the workspace's expected branch. If an agent or development server cannot confirm its shutdown, destructive workspace operations stop with an error and leave the worktree in place. Retry after shutdown completes. Starts are refused while an incompatible workspace operation is in progress.

Stopping an agent also cancels a queued replacement and disables auto-loop for that workspace, including while waiting for a free agent slot. Enable auto-loop again to resume automatic iterations. Internal restarts and application shutdown preserve the auto-loop setting.

Development-server shutdown waits for the entire process group, including children that outlive their shell. Process-group verification requires the standard POSIX `ps` command. When a custom stop script succeeds but the generic Docker shutdown fails, Kōbō confirms shutdown only if an independent Docker query reports no running containers for the project.

Docker status and logs identify containers by their exact `com.docker.compose.project` label. Custom container names work; unlabeled containers are not attributed by a name prefix.

### Automatic database backups

Kōbō checks for a daily backup at startup and every hour while running. A new WAL-safe snapshot is created when the latest backup is at least 24 hours old, keeping the seven most recent daily snapshots. Slow backups never overlap. Failures are logged and retried at the next check; graceful shutdown waits for the active backup before closing SQLite. Pre-migration snapshots have their own independent retention.

## Pinned messages

Use the **⋮** menu at the top right of a user or agent conversation block and
choose **Pin**. The pin saves the displayed block, including its texts and tool
calls/results, as it exists at that moment. Later agent output does not update
the saved copy. Choose **Unpin** to remove it without deleting the conversation.

The workspace toolbar's **Pinned messages** button lists pins from all its
sessions. The same button on the **Dashboard** lists pins across all workspaces,
including archived ones. Each entry identifies its workspace, session, author
and date, with a short preview. Open an entry to return to the original session
and message. Intermediate history is loaded too, so you can scroll back toward
recent messages without gaps. Its saved copy is also available when history retention has removed
the original events. Saved copies retain expandable tool results and inline diffs;
return to the original conversation to open workspace documents, the Git diff
viewer or live sub-agent activity.

Pins live in the Kōbō SQLite database and are shared across browsers and included
in database backups. Archiving a workspace or purging its worktree preserves
pins. Deleting the workspace or its source session deletes the corresponding
pins. Automatic conversation-history retention leaves saved copies intact;
unpinning removes that extra stored copy. Existing history-retention settings
remain unchanged.

Only persisted blocks can be captured. Missing events or a block exceeding the
capture limits produce an error instead of silently saving incomplete content.

Agents can pin messages of their own conversation too. Those pins are marked
**Pinned by the agent**; you can remove them, while agents cannot remove yours. An
agent can keep up to 50 pins per workspace.

## Notes and scratchpad

The **Notes and scratchpad** button at the top of the workspace list opens a page with two tabs.

### Notes

Agents leave notes here when you must not miss something while you are away: a
decision to take, a risk, a blocker or an important result. The badge counts unread
notes, and a note stays unread until you mark it as read, here or with the envelope icon
on its line in the chat. The card of each workspace shows how many unread notes it left:
click that number to open this page. **Open the conversation**
goes to the session that wrote it. Agents can update or delete their workspace's
notes; an updated note becomes unread again. In Interactive mode, Claude Code leaves notes,
pins and scratchpad files without asking you, and asks before it creates a share link.

An agent can mark a note as important. Kōbō then sends a notification with the
settings used for agent questions, and respects the workspace's mute choices.
Other notes only change the badge.

**New note** adds a note of your own, in Markdown. Agents cannot read it.

### Scratchpad

Agents save documents, code or any other file here, outside the Git repository. All
agents can read the text files and list the others; only the agents of the workspace that saved
a file can replace it, and you can delete any file. For each file you can view it, copy its text, download it or share it.
Images and text are displayed; other formats can be downloaded.

Limits: 50 MB per file and 1 GB in total. Files live in `KOBO_HOME/scratchpad/`. They
are not part of the daily database backups: back up that folder yourself if you need to.

**Share** creates a link valid for 1, 7 or 30 days, or without a time limit. Anyone who
has it can read that file without signing in, and nothing else. The link is displayed
once. A new link replaces the previous one, and **Stop sharing** disables it. If the
agent updates the file, the link gives the new version. Other devices can open the link
only when network access is enabled; the dialog tells you when it works on this
device only.

You can also ask an agent for a link to a file or note of its workspace. It gives you the
link in the chat, valid for 7 days unless you ask for 1 or 30. A shared note is copied to
the scratchpad: later changes to the note do not change the copy. As with any link, a new
one replaces the previous one of the same file, and you can disable it from this page.

Notes and files remain when their workspace is archived, purged or deleted. Delete them
from this page when you no longer need them.

## Conversation search index

Global search and workspace history search use the same index of complete messages.
Streamed fragments are assembled before indexing, so a word can match across token
boundaries. Queries are literal substrings, with Unicode normalization and
case-insensitive matching; quotes and wildcard characters are treated literally.

On the first upgrade to database migration 42, Kōbō builds the index in the
background. Search remains available with partial results and an indexing progress
indicator. The original conversation events are preserved, and indexing resumes
from its saved progress after a restart. Existing workspaces and agents remain
usable during this operation. Indexing and search run in a dedicated worker;
no additional credentials or configuration are required.

An unavailable index affects search only and is reported explicitly. Restarting
Kōbō restarts the worker and resumes pending indexing. The derived index lives in
the existing SQLite database and is covered by its normal backups.
Temporary SQLite writer contention is retried automatically. Search results link
to the fragment containing the match, including within long streamed responses
and across Unicode normalization boundaries.

## Audit compatibility notes

- Previously remembered Codex **exact-operation** file-edit approvals are inactive
  when their old fingerprints did not identify the actual changes. Approve the
  operation again to create a precise rule. Deliberately remembered whole-tool
  approvals and Claude approvals retain their existing scope.
- Cron schedules accept five fields or `@hourly`, `@daily`, `@weekly`, `@monthly`,
  and `@yearly`. Older invalid expressions, including six-field schedules with
  seconds, remain visible as inactive entries; replace them with a valid schedule.
- Submitting a review keeps its draft until the server confirms delivery and
  persistence. Rejections, disconnects, and a 30-second confirmation timeout
  preserve the draft. If confirmation is missing, inspect the conversation before
  manually retrying: the agent may already have received the message.
- A slow WebSocket connection is disconnected and replays missed events on
  reconnection. Current questions, agent state, and previously viewed development
  servers are refreshed after replay.
- MCP thought logs use unique filenames. Repeated notes with the same title and
  tag no longer replace earlier files.

## Auto-loop completion and recovery

Auto-loop remains enabled while work is unfinished. Its panel distinguishes grooming, execution and final verification from waiting, blocked, completed and stopped states. All todos and acceptance criteria must be complete, followed by a successful final verification. The final check runs again after task changes or new instructions. Empty custom finalization settings use the built-in final check. With [Final review](#final-review-for-auto-loop) configured, completion also requires an independent review with zero findings and the summary returned to the original session. Review findings reopen work and final verification before another review.

Completing an auto-loop task through MCP or HTTP requires structured verification: a non-empty `method`, `summary`, and `checks` array with named checks whose `status` is `passed`. A required test that could not run stays open (`not_run`); writing test source alone is insufficient. These are results reported by the agent, not independently executed by Kōbō.

After three iterations without a new task milestone, Kōbō runs one diagnostic session and allows two further attempts. Turns dedicated to integrating new instructions preserve these counters, including in continuous-session mode. Persistent failure pauses the mission with its reason and a **Resume** action. The loop's intent is retained. Explicitly stopping, archiving or deleting a workspace disables it. Independently configured cron schedules retain their existing behavior; cancel them separately when no scheduled session should run.

Quota waits survive restarts and respect known reset dates, even several days away. Unknown resets use the fallback schedule, capped at five hours between attempts. `autoLoopMaxRetries` limits temporary engine/transport failures, not genuine quota waits. Outside auto-loop, an explicitly scheduled wakeup or cron can resume after the quota wait expires; expiry alone never launches a manual workspace. No automatic start may overlap an engine whose shutdown remains unconfirmed.

After cancelling a quota retry, wait for the previous agent to stop before resuming auto-loop. An early attempt returns an error so you can retry after shutdown.

One-time wakeups accept up to 100,000 UTF-16 code units. A wakeup requesting a fresh session during auto-loop joins the next iteration's queue, even in continuous mode. After Kōbō records delivery, it retries only the cleanup if the database cannot remove the wakeup. A sudden shutdown between engine acceptance and the first successful database write can still cause a duplicate delivery.

Messages sent while auto-loop is enabled are stored for the next iteration, including during grooming. That iteration integrates the instructions into the task list before implementation continues. The panel lists pending messages and lets you cancel them before dispatch. If a crash or interrupted session makes delivery uncertain, the mission pauses: inspect its history, then explicitly acknowledge the instruction as handled or request a retry. A retry can repeat work; it never happens automatically for an uncertain delivery.

HTTP clients can use `POST /api/workspaces/:id/auto-loop/messages` with `{content, clientMessageId}`, `GET` on the same path to inspect the queue, and `PATCH .../messages/:messageId` with `{action: "cancel" | "acknowledge" | "retry"}`. Keep the same `clientMessageId` when retrying an uncertain HTTP request. Existing immediate message delivery retains its explicit manual semantics.

## First-run defaults and Git workflow preferences

New installations select Standard, Plan, automatic provider model selection, two unattended slots, silent audio and disabled Notion/Sentry. Existing installations skip first-run setup and preserve their own choices. Known shipped prompt text is updated only on exact match; customized text and deleted templates remain unchanged. Retired sound identifiers map to the original neutral tone while preserving volume and enablement.

`workflowPolicy` contains independent `commit`, `push` and `publish` values (`manual` or `automatic`). Global settings provide defaults; project settings may override individual values; workspace creation snapshots the resolved result into the workspace. Later global/project changes affect future workspaces, not existing snapshots. A workspace policy can be updated through its validated PATCH API. The workspace toolbar's **Configure** menu exposes the three preferences beside the
model, effort and permission selectors; they are disabled while an agent is running,
for the same reason the API refuses the change. A change returns HTTP 409 while an agent controller is still present (including shutdown) or a workspace lifecycle operation is in progress: stop the agent, wait for the operation to finish, then update the policy. The next session start or resume receives the updated preferences. A PATCH that leaves the effective policy unchanged remains accepted, subject to the existing lifecycle restrictions.

Fresh defaults are manual. Existing settings/workspaces migrate to the previous automatic behavior for compatibility. Manual requires an explicit user request for that action; automatic supplies the workflow preference for the mission. Narrower user instructions always win. Publish means PR/MR creation, description updates and comments; merging needs separate authorization. Explicit Git-panel actions remain available. These preferences are agent instructions, not a shell-command filter or an OS sandbox.

Plan is never promoted to Bypass by auto-loop preparation, an agent tool event, or loop enablement. The initial Plan session provides its plan in the conversation without saving files or seeding tasks. Autonomous task preparation, execution and finalization block with an actionable message until an execution mode is explicitly selected.

Notion token environment overrides are applied consistently to both token variables passed to the child process. Explicit `OPENAPI_MCP_HEADERS` remain authoritative for compatibility and are not replaced by the resolved token. Direct integration configuration and legacy fallback are only read when an integration is used; opening Settings does not start a Notion users lookup. Connection tests and users refresh are explicit actions.


### Initial Kōbō instructions

New workspaces receive the mission, repository context, current permissions, current phase and expected result. Agents first consult the available managed MCP tool descriptions and schemas, then prefer relevant Kōbō tools for workspace operations. This is not a request to call every tool or poll. Long tasks and delegated work use labeled progress bars; dismissing a bar hides only that activity and does not cancel its work.

For tasks, development services, shared memory, workspace messages and state,
agents prefer the dedicated managed MCP tool and check its result. Writable
launches keep existing tasks current during work: `in_progress` when starting,
blockers promptly reported in the conversation with the affected task, and done
only after required checks pass. Task requirements and evidence are preserved.
Blocked tasks stay unfinished; no unsupported field or status is invented.
Delegates receive the objective, exact worktree path, user constraints, launch
permissions, test runtime and applicable MCP/reporting rules. When a delegate
lacks the tools, its parent coordinates the operation under the same permissions.
The final report identifies changes/findings, checks actually executed and their
results, and remaining blockers or ongoing work. Delegated results are attributed;
progress bars finish only for activities with a known outcome, and completing a
phase or review does not imply the whole mission is done.

Agents explicitly use Kōbō internal memory for shared knowledge across sessions,
workspaces and engines. At task start/resume, they consult injected facts before
targeted retrieval of missing decisions, conventions and known pitfalls. When
permitted, they save confirmed reusable facts through `remember` in the narrowest
scope, updating existing entries rather than duplicating them. Native provider
memory does not replace this shared store. Retrieval budgets, Manual/read-only
restrictions and Hybrid approval requirements still apply; secrets, raw logs and
routine progress are not memory entries.

Development services have an explicit managed lifecycle rule: before backend,
frontend, integration or E2E checks that need workspace services, inspect
`get_dev_server_status` and reuse the existing instance. Authorized writable
launches start/stop it through the Kōbō MCP tools, never by invoking the startup
script, `make dev-docker` or Docker Compose directly. Diagnose failures with
`get_dev_server_logs`; unavailable tools or configuration are reported as blockers.
Delegates follow the same rule. Read-only launches cannot start/stop services;
test execution inside an existing container still follows current permissions.

Agents choose test commands and runtimes from the project Makefile, scripts and
documentation. Missing dependencies in the agent environment do not establish a
project configuration defect when tests belong in a service container. A running
dev server is not proof of application readiness: dependent checks require a
documented health check or non-mutating URL probe with a timeout and bounded
retries. Independent unit tests need not wait for application readiness.

After interruption/resume, agents verify relevant task/Git state and ongoing
jobs, tests and containers before repeating work. MCP failures must be reported
as failures, with safe diagnostics; authentication/permission errors never justify
modifying credentials or Kōbō storage to bypass the tools. Ambiguous mutation
outcomes require checking available status/receipts before retrying.

Plan launches remain conversation-only and request no status/task mutation. Writable manual launches call `set_workspace_status({status: "executing"})` after planning and before implementation, under the configured Git policy. Writable auto-loop launches prepare the plan and task list, successfully call `mark_auto_loop_ready`, then request the same status transition and end naturally without implementation. The loop starts its next iteration only after the native session closes; the status change itself does not switch models. The old `[BRAINSTORM_COMPLETE]` marker remains supported for historical conversations. Custom brainstorming, Notion and Sentry templates are preserved; they cannot expand launch permissions or authorize commits automatically. Returning and parallel Claude Code/Codex reviewers and handoff reports remain in read-only Plan mode. Vibe reviewers use native permissions (Interactive by default, fixed Interactive for automatic final reviews), which may require human approval and do not guarantee filesystem read-only access. These restricted review/report launches restrict Kōbō grants to reads, scoped reports and operational progress; review instructions forbid modifications. By default, plan approval does not change permissions; select an execution mode in Kōbō and start a new launch to implement. The opt-in Claude automatic Plan exit setting above permits an in-session transition to Interactive for ordinary launches only.

The expandable **Kōbō instructions** chat entry records the application-owned text prepared by the engine builder for the initial launch or a pending initial-prompt retry, including progress guidance, continuation rules, workflow policy and managed integration notices. The pending initial mission is retained until this entry is durably recorded, so a failure during asynchronous launch preparation remains retryable. A later replacement mission is never cleared by an earlier launch. Preparation is not proof of provider delivery. The provider's own system preset is not included. Retrieved memory bodies and capability tokens are not copied to chat; memory usage remains visible separately in the Memory panel. Existing historical prompt entries retain their original content. Ordinary resumes receive current instructions without creating another initial-prompt entry.

### Managed integration MCPs in agent sessions

**Test connection** uses the saved direct configuration when present, otherwise the
selected Claude entry, with the documented provider environment overrides. It does
not test unsaved form values. Notion checks authentication with a users lookup;
it does not write a page. A successful connection test is separate from an agent
actually calling a tool.

Enabled, configured Notion and Sentry connections are supplied to both Claude Code
and Codex at every agent launch or resume. Resolution is shared with connection
tests and imports: direct configuration takes priority over selected Claude MCP
entries; the documented Notion environment overrides still apply. Optional,
unconfigured integrations are omitted and do not prevent ordinary sessions.

Managed server names begin with `kobo-notion-` or `kobo-sentry-` and carry a fresh
launch suffix. The session prompt identifies the current namespaces and asks the
agent to use them for the corresponding integration. This prevents Codex's native
configuration merge from retaining stale credentials or transport fields under a
reused server name. Only connection-specific environment overrides are supplied;
the complete backend environment is not serialized into the agent configuration.

Saving settings does not replace connections in an already-running engine. Stop
that engine and resume, or start a fresh session, to apply changes. Disabling an
integration removes its Kōbō-managed connection from subsequent launches; it does
not remove independent MCP servers configured in Claude Code, Codex or Mistral Vibe. Integration
credentials do not authorize the agent to modify remote data.


### Settings navigation

**Git** contains commit/push/publication preferences, Git conventions, branch
prefixes. **Prompts** contains instructions sent after opening a PR/MR, as well
as review, CI-fix and finalization instructions. **Prompt templates** contains reusable chat text;
it is distinct from model selection under **Agents** and workspace presets under
**Workspace templates**. Per-project Git overrides remain under **Projects → Git**.

Automatic retry limits are under **Agents**; awaiting-user reminders are under
**Notifications**. **Worktrees** contains paths, purge and retention. **Forge**
contains Bitbucket credentials; GitHub/GitLab reuse authenticated local CLIs and
the provider is selected per project. These moves do not change stored settings
or inheritance. The main save action and unsaved-edit protection still apply.

### Sprints de workspaces

Les sprints sont activés par défaut. Décochez **Paramètres → Général → Liste des workspaces → Activer les sprints** pour masquer les onglets et les commandes de sprint sur tous les clients. Les nouveaux workspaces sont alors créés sans sprint. Kōbō conserve le catalogue et les affectations existantes, qui redeviennent disponibles à la réactivation.

Le tiroir permet de regrouper les workspaces par sprint, ou d’afficher tous les workspaces et ceux sans sprint. Le choix d’onglet est propre à l’onglet du navigateur. Un changement d’onglet revient à l’accueil ; les brouillons de chat sont conservés. Les sprints se créent, se renomment, se réordonnent et se suppriment depuis leur menu. Supprimer un sprint désaffecte ses workspaces sans les supprimer. L’affectation est disponible à la création et dans le menu contextuel d’un workspace. Les messages groupés et suppressions d’archives utilisent le périmètre affiché et présentent leur sélection avant confirmation.
