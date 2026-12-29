# Kōbō

**Run coding agents in parallel, review their changes and ship from one place.**

[![npm version](https://img.shields.io/npm/v/@loicngr/kobo.svg)](https://www.npmjs.com/package/@loicngr/kobo)
[![CI](https://github.com/loicngr/Kobo/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/loicngr/Kobo/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/node/v/@loicngr/kobo.svg)](https://nodejs.org/)
[![License](https://img.shields.io/npm/l/@loicngr/kobo.svg)](./LICENSE)

Kōbō (工房, "workshop") is a self-hosted web interface for **Claude Code**, **OpenAI Codex** and **Mistral Vibe**. Each mission gets its own Git worktree, branch, conversation and task list. You follow the agents live, answer their questions, review the diff, test the application and open the pull request without leaving the browser.

Kōbō runs on your computer or your own server, with your repositories and your provider accounts. One person operates it, by hand or with optional automation.

[Quick start](#quick-start) · [Features](#features) · [Agent engines](#agent-engines) · [Deployment](#deployment) · [Security](#security-and-data) · [Documentation](#documentation)

![A Kōbō workspace: missions on the left, the agent conversation next to the running application, the Git panel on the right](docs/assets/images/workspace-chat.png)

## Quick start

You need:

- **Node.js 26.12.1 or later**, **Git** and **Bash**, on Linux or macOS;
- a local Git repository with at least one commit;
- a login or API key for one [supported engine](#agent-engines).

```bash
npx @loicngr/kobo@latest
```

Open <http://localhost:3000>, then:

1. Choose an engine and a project folder, and check the environment.
2. Describe the mission and its acceptance criteria.
3. Review the plan, choose the execution permissions and ask the agent to implement it.
4. Review the changes, run the project and publish.

A first mission needs no Docker, plugin, forge CLI or ticket integration. By default, Claude Code and Codex start in Plan mode, Vibe asks before acting, and agents commit, push or open pull requests only when you ask.

[Read the first-mission guide →](./docs/getting-started.md)

> [!NOTE]
> This README follows the `develop` branch and can describe features that the latest npm release does not include yet. See the [changelog](./CHANGELOG.md) for released changes, or [run Kōbō from source](./CONTRIBUTING.md#setup).

## Features

### Run several missions at once

- **Isolated checkouts:** work on several branches without touching your main checkout.
- **Several starting points:** a prompt, a Notion page, a Sentry issue or an existing pull request, with images and documents attached.
- **Ticket groups:** launch a Notion epic as a parent workspace with one child per ticket. Kōbō can hold a ticket until the pull requests that block it are merged.
- **Overview:** the workspace list brings pending questions, CI failures and requested changes to the top. Sort it with sprints, tags and filters, or open two workspaces side by side.
- **Group actions:** message, review, update or archive [several workspaces](./CONFIGURATION.md#workspace-families-and-bulk-actions) together.

![The dashboard: status, pull request and changes of every mission](docs/assets/images/dashboard.png)

<details>
<summary><b>See how a Notion epic becomes a group of workspaces</b></summary>
<br>

![The creation form with four Notion tickets, two of them waiting for other tickets](docs/assets/images/ticket-group.png)

</details>

Worktrees separate files and branches. They do **not** separate processes, credentials, ports or databases: configure those for each project.

### Review and publish

- **Diff viewer:** comment on lines, edit files and resolve conflicts.
- **Independent review:** ask a second agent to inspect the work, with the engine and model you choose, and send its report back to the first one.
- **Git panel:** commit, synchronize, push and open pull requests on GitHub, GitLab or Bitbucket. A repository without a forge works too.
- **Live preview:** use the running application next to the chat, on your computer, with Docker or [through a secured VPS gateway](./docs/dev-server-preview.md).

![The diff viewer with a review comment on a line changed by the agent](docs/assets/images/diff-viewer.png)

### Answer when an agent needs you

An agent that needs a decision shows its question and the possible answers in the chat. The workspace moves to the top of the list, and Kōbō can notify you.

![An agent asking whether a promo code applies to a discounted trip, with the possible answers](docs/assets/images/agent-question.png)

### Come back to what matters

- **Notes:** agents leave you messages that stay unread until you mark them as read, even days later.
- **Scratchpad:** agents save documents, code and files that you can read, download or share with a link.
- **Pinned messages and search:** find an answer again in any conversation.
- **Waiting messages:** when an agent waits for your answer, Kōbō keeps the messages from other workspaces and delivers them after you reply.
- **Shared memory:** agents reuse the facts and decisions saved for a workspace, a project or your whole installation, whatever the engine.
- **Handoffs:** continue a mission in a fresh conversation, with another model or another engine.

| Notes | Scratchpad |
|---|---|
| ![Three unread notes left by agents](docs/assets/images/notes.png) | ![Files saved by agents, one of them shared with a link](docs/assets/images/scratchpad.png) |

[Notes and scratchpad](./CONFIGURATION.md#notes-and-scratchpad) · [Persistent memory](./CONFIGURATION.md#persistent-memory) · [Handoffs](./CONFIGURATION.md#fresh-sessions-and-llm-handoffs)

### Work from your phone

The interface adapts to small screens. To reach Kōbō from another device, turn on [network access](./CONFIGURATION.md#network-access) or use a [VPS](./docs/deployment-vps.md). Over HTTPS, you can also [install it as an app](./CONFIGURATION.md#progressive-web-app).

<table>
<tr>
<td width="20%"><a href="docs/assets/images/mobile-list.png"><img src="docs/assets/images/mobile-list.png" alt="Workspace list on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-chat.png"><img src="docs/assets/images/mobile-chat.png" alt="Agent conversation on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-question.png"><img src="docs/assets/images/mobile-question.png" alt="Agent question on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-diff.png"><img src="docs/assets/images/mobile-diff.png" alt="Commented diff on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-preview.png"><img src="docs/assets/images/mobile-preview.png" alt="Running application on a phone"></a></td>
</tr>
<tr>
<td align="center">Missions</td>
<td align="center">Chat</td>
<td align="center">Questions</td>
<td align="center">Review</td>
<td align="center">Live preview</td>
</tr>
<tr>
<td width="20%"><a href="docs/assets/images/mobile-git.png"><img src="docs/assets/images/mobile-git.png" alt="Git panel on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-tasks.png"><img src="docs/assets/images/mobile-tasks.png" alt="Task list on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-notes.png"><img src="docs/assets/images/mobile-notes.png" alt="Notes on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-scratchpad.png"><img src="docs/assets/images/mobile-scratchpad.png" alt="Scratchpad on a phone"></a></td>
<td width="20%"><a href="docs/assets/images/mobile-dashboard.png"><img src="docs/assets/images/mobile-dashboard.png" alt="Dashboard on a phone"></a></td>
</tr>
<tr>
<td align="center">Git and PR</td>
<td align="center">Tasks</td>
<td align="center">Notes</td>
<td align="center">Scratchpad</td>
<td align="center">Dashboard</td>
</tr>
</table>

### Automate, with limits you set

- **Auto-loop:** an agent works through the task list and acceptance criteria. It pauses when it needs you or stops making progress.
- **Final review:** a separate session checks the result and sends its findings back for correction.
- **Schedules and hooks:** plan recurring prompts, and run your own scripts when a session ends or a pull request is merged.
- **Concurrency and quotas:** limit unattended starts, and let the loop wait until the provider quota resets.

Turning on automation never raises an agent's permissions.

[Auto-loop](./CONFIGURATION.md#auto-loop-completion-and-recovery) · [Final review](./CONFIGURATION.md#final-review-for-auto-loop) · [Concurrent agents](./CONFIGURATION.md#concurrent-agents) · [Lifecycle hooks](./CONFIGURATION.md#lifecycle-hooks)

### Connect your tools

Every integration is optional.

| Integration | Use it to |
|---|---|
| [**Notion**](./CONFIGURATION.md#notion-integration) and [**Sentry**](./CONFIGURATION.md#sentry-integration) | Create workspaces from tickets, epics and issues. |
| [**Slack**](./CONFIGURATION.md#slack-integration) | Let people you authorize talk to an agent from a channel, without a public URL. |
| [**MCP**](./src/mcp-server/README.md) | Let external clients work with your workspaces, using credentials limited to the tools you choose. |
| [**Skill suites**](./CONFIGURATION.md#skill-suites) | Use Superpowers, gstack or your own instructions with the agents. |
| [**Voice**](./CONFIGURATION.md#voice-transcription) | Dictate messages with a local `whisper.cpp`. |

## Agent engines

| Engine | What you need | Good to know |
|---|---|---|
| **Claude Code** | `claude /login` or `ANTHROPIC_API_KEY` | Kōbō includes the runtime. |
| **OpenAI Codex** | `codex login` or `OPENAI_API_KEY` | Kōbō includes the runtime. |
| **Mistral Vibe** | Vibe installed and authenticated, with `vibe-acp` on the server's `PATH` | Experimental. It has no Plan mode, no messages during a turn and no sub-agent view. |

Kōbō includes no subscription or credits: your provider bills your usage. Sign in on the machine that runs the server, or inside the container with Docker.

[Engine setup](./CONFIGURATION.md#agent-runtimes) · [Permission modes](./CONFIGURATION.md#permission-modes)

## Deployment

| Where | Description | Guide |
|---|---|---|
| **Your computer** | Reachable from this machine only, by default. | [Quick start](#quick-start) |
| **Docker** | Runs in a container, with persistent data and mounted projects. | [Docker deployment](./CONFIGURATION.md#docker-deployment) |
| **Your VPS** | Runs behind Traefik over HTTPS, with guided installation and updates. | [VPS deployment](./docs/deployment-vps.md) |

Most options are in **Settings**, with global defaults and per-project overrides. These environment variables cover the basics:

| Variable | Default | Purpose |
|---|---|---|
| `SERVER_PORT` or `PORT` | `3000` | Server port. `SERVER_PORT` takes precedence. |
| `KOBO_HOME` | `$XDG_CONFIG_HOME/kobo` or `~/.config/kobo` | Folder of the database, settings and other data. |

```bash
SERVER_PORT=9997 npx @loicngr/kobo@latest
```

[Configuration reference →](./CONFIGURATION.md)

## Security and data

Kōbō is a **single-user tool**, not a multi-tenant service.

- **Network:** the server listens on `127.0.0.1` by default. Remote access is opt-in and requires a token. To expose Kōbō on the internet, use the documented [reverse-proxy setup](./docs/deployment-vps.md).
- **Privileges:** agents and project commands run with the rights of the account that runs the server, within the permission mode you choose.
- **Data:** conversations stay on your machine, but agents send the context they need to their provider.
- **Shared access:** anyone on the Slack allow-list can drive the linked agent, and anyone with a scratchpad link can read that file.
- **Backups:** back up `KOBO_HOME` and your repositories before an upgrade.

[Security model](./SECURITY.md) · [Report a vulnerability privately](./SECURITY.md#report-privately)

## Documentation

| Guide | Contents |
|---|---|
| [Getting started](./docs/getting-started.md) | Requirements, first launch and first mission |
| [Configuration](./CONFIGURATION.md) | Settings, engines, integrations and automation |
| [Dev-server previews](./docs/dev-server-preview.md) | Local, Docker and remote previews |
| [VPS deployment](./docs/deployment-vps.md) | Installation, HTTPS, backups and updates |
| [VPS projects and skills](./docs/vps-projects-and-skills.md) | Project environments and tools inside the container |
| [MCP](./src/mcp-server/README.md) | Agent tools, external clients and credentials |
| [Troubleshooting](./docs/troubleshooting.md) | Environment checks and common problems |
| [Changelog](./CHANGELOG.md) | Released versions |

## Contributing

The backend uses **Hono**, **SQLite** and **WebSockets**, and the interface uses **Vue 3** and **Quasar**, all in TypeScript.

```text
src/
├── server/       # API, database, agent engines and services
├── client/       # Vue and Quasar interface, with its tests
├── mcp-server/   # MCP tools for agents and external clients
├── shared/       # Types, models and code used on both sides
└── __tests__/    # Backend tests
```

Development happens on `develop`. Read the [contributing guide](./CONTRIBUTING.md), the [architecture guide](./AGENTS.md) and the [design system](./DESIGN.md), then run the full checks before you open a pull request:

```bash
make ci
```

CI runs on Linux and macOS. Native Windows and WSL are not tested.

Report bugs and suggest features in [GitHub Issues](https://github.com/loicngr/Kobo/issues). Support is best-effort, and the [code of conduct](./CODE_OF_CONDUCT.md) applies.

## License

[GPL-3.0-or-later](./LICENSE). Redistributed assets are listed in the [third-party notices](./THIRD_PARTY_NOTICES.md).
