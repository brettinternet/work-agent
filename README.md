# Work Agent

Your local coding agent, answering in Slack with context from your codebase. It uses your existing agent config and credentials and exposes only the tools you enable.

<p align="center">
    <img width="496" src="./docs/profile.png" alt="slack profile of agent" style="padding:0.25rem" />
</p>

| Deployment                | Backend |
| ------------------------- | ------- |
| macOS (LaunchAgent + Hum) | Pi      |
| Linux container (GHCR)    | Pi      |

## Quick start

```sh
git clone https://github.com/brettinternet/work-agent.git
cd work-agent
mise install
mise exec task -- task init
```

Create the Slack app:

1. Create an app from [`slack-app-manifest.yaml`](slack-app-manifest.yaml) (rename it first if you like).
2. **Basic Information → App-Level Tokens**: create a token with `connections:write`.
3. Install the app. Reinstall after any manifest change.
4. Copy the bot token (`xoxb-…`) and app token (`xapp-…`).

Socket Mode means no public endpoint. Configure a model provider (`WORK_AGENT_PROVIDER` + API key, or `WORK_AGENT_PROVIDER=openai-codex` with `task login`), then:

```sh
cp .env.example .env   # tokens, absolute WORK_AGENT_CWD, SLACK_ALLOWED_USER_IDS
task doctor            # checks settings, tokens, paths, ports, Slack, backend
hum up                 # hum status | hum logs agent | hum down
```

All settings are in [`.env.example`](.env.example). Run `task doctor` after any change.

## Backend

Work Agent runs the durable Pi harness (`@earendil-works/pi-durable`) in-process (`WORK_AGENT_BACKEND=pi`, the default and only supported backend) with SQLite persistence (`owner.sqlite`, `session.sqlite`, `app.sqlite`) inside the private state directory shown by `task doctor`.

Select the provider, model, and thinking level with `WORK_AGENT_PROVIDER` (`anthropic`, `openai`, `openai-codex`, `openrouter`, `google`, or `faux`), `WORK_AGENT_MODEL`, and `WORK_AGENT_THINKING`. For `openai-codex`, run `task login` in an interactive terminal to save OAuth credentials privately in the state directory. Only explicitly registered mode-approved tools are loaded; tools are limited by `WORK_AGENT_MODE` and `WORK_AGENT_COMMAND_MODE`, checked again on every call.

| Mode       | Tools                                                    |
| ---------- | -------------------------------------------------------- |
| read-only  | `read`, `grep`, `find`, `ls`                             |
| read-write | adds `edit`, `write` (one active conversation at a time) |

Pi supports text and image attachments, runs on macOS and Linux containers, and exposes request-scoped bot tools (thread history, DMs, chart visuals, outbound workspace image/diagram/text uploads, schedules, watches, GitHub PRs, brokered commands, and MCP context) directly in-process. By default (`WORK_AGENT_LAZY_TOOLS=true`), conversations start with only the core workspace/Git/thread-history toolset plus `enable_tools`, lazy-loading optional domain groups (`git_insights`, `system`, `github`, `schedules`, `automations`, `direct_message`, `visuals`, `escalation`) and per-server MCP groups (`mcp_<server>`) on demand. Set `WORK_AGENT_LAZY_TOOLS=false` to expose all configured tools upfront.

## Using it in Slack

```text
@bot summarize this thread
laptop: check the failing test
!status
```

| Situation                             | Needs a mention?          |
| ------------------------------------- | ------------------------- |
| Shared channel, new conversation      | Yes (`@bot`)              |
| Dedicated channel, top-level prompt   | No (starts a new thread)  |
| DM                                    | No                        |
| Bot thread, last inviter, within 24h  | No, for clear requests    |
| Answering the bot's question          | No, for the person asked  |
| Anyone else, or thread older than 24h | Yes (`@bot` or `laptop:`) |

Acknowledgements, side chatter, and messages addressed to others are ignored. Set `SLACK_DEDICATED_CHANNEL_IDS` to a comma-separated list of immutable Slack channel IDs (`C…` or `G…`) for dedicated bot channels; top-level posts start isolated threads without `@bot`, replies from another allowed user in someone else's thread require a question, clear request, file, or explicit address, and sidebars starting with `//`, `fyi:`, `(fyi)`, `@person`, or `no reply needed` are skipped. `task doctor` verifies bot membership for each configured dedicated channel.

| Command              | Effect                                 |
| -------------------- | -------------------------------------- |
| `!help`              | Usage and commands                     |
| `!status`            | Model, context, cost, messages         |
| `!reset`             | New session (old transcript kept)      |
| `!cancel` / `cancel` | Cancel your request (any, if operator) |

**Access.** By default (`SLACK_USER_ACCESS=allowlist`), only `SLACK_ALLOWED_USER_IDS` can invoke the bot. Set `SLACK_USER_ACCESS=workspace` to admit any active, full, non-bot member of your Slack workspace while rejecting guests (`is_restricted` / `is_ultra_restricted`) and external Slack Connect users fail-closed (explicit `SLACK_ALLOWED_USER_IDS` still allow listed guests). Block specific users permanently with `SLACK_BLOCKED_USER_IDS` or at runtime with `work-agent abuse block <U...>`. A denied user gets one explanation, then a `:no_entry:` reaction for ten minutes.

**Abuse protection.** Before any file download, queue slot, or session is used, the bot rejects repeated near-identical requests, obvious spam (noise, link or mention floods, repeated text, mass messaging), and unauthorized high-budget work. A rejection is explained once per conversation for ten minutes, then gets an `:x:` reaction. Repeated rejections start a temporary cooldown; cooled-down and blocked users get one notice, then silence. `!cancel` always works. See [Abuse controls and budgets](#abuse-controls-and-budgets).

**Replies.** Admitted requests get a temporary `:eyes:` reaction while in progress, removed when the turn finishes. In shared channels, one message of up to 1,000 characters, aiming for 50–100 words; dedicated channels allow up to 2,500 characters inline with host framing. Longer answers become a summary plus `full-response.md` attached (needs `files:write`; `task doctor` warns if it is missing). Long local operator replies posted to a channel are attached the same way. DMs split into up to three messages. Turns automatically receive a compact local-time header on the first message, local date rollover, or idle gaps of 15 minutes or more, and the agent can upload structured PNG charts (`bar`, `line`, `timeline`, `stats`) directly to the active thread when `files:write` is granted.

**Catch-up.** After downtime the bot answers missed DMs, mentions, dedicated-channel prompts, and thread requests from the last 24 hours (up to 10 messages from 25 conversations, prioritizing DMs and dedicated channels ahead of generic channels), skipping anything already answered. The first launch answers nothing old, and enabling `SLACK_DEDICATED_CHANNEL_IDS` on an existing channel records a per-channel watermark in `app.sqlite` so pre-enable history is never backfilled.

**Extras.** Asks like these work in Slack:

```text
@bot catch me up on this thread
@bot tell @alice the deploy is done           # DM starts "Message from @you:"
@bot remind me every weekday at 9am ET to check CI
@bot watch ENG-123 and DM me when it's done
@bot DM me when work-org/repo#42 is merged
@bot adversarially review work-org/repo#42
```

Requester DMs may mention only the recipient and requester, max five per request. About 20% of successful replies get a random custom emoji reaction.

## Schedules and watches

Schedules send DMs as the bot. Only the creator (or a `SLACK_OPERATOR_USER_IDS` member) manages one from Slack; the CLI manages all. Recurring schedules need an explicit time zone.

```sh
work-agent schedule add U0123 --at 2026-12-01T09:00:00-05:00 Deploy finished
work-agent schedule add U0123 --daily 09:00 --tz America/New_York Morning update
work-agent schedule add U0123 --weekly 1,3,5 --time 09:00 --tz America/New_York Standup  # 0=Sun
work-agent schedule list
work-agent schedule update <id> U0123 --at 2026-12-02T09:00:00-05:00 Revised text
work-agent schedule cancel <id>
```

| Missed while down   | Result                               |
| ------------------- | ------------------------------------ |
| One-off             | Sent on restart                      |
| Recurring           | One current delivery, then next slot |
| Failed mid-delivery | **Not retried**; see `schedule list` |

Watches poll every 15 minutes and DM the creator once on a match. They expire after 30 days and report after three failed checks. Existing matches are reported up front instead of creating a watch.

```sh
work-agent automation list
work-agent automation pause <id>
work-agent automation resume <id>
work-agent automation cancel <id>
```

| Source | Matches                                                 | Requires                        |
| ------ | ------------------------------------------------------- | ------------------------------- |
| Linear | `completed` status type, or a named status              | MCP `get_issue`                 |
| GitHub | PR merged (closed-unmerged doesn't count), issue closed | `WORK_AGENT_GITHUB_REPOS`, `gh` |

Schedules and watches are stored in owner-only `app.sqlite` inside the durable state directory (`WORK_AGENT_SESSION_DIR`, or `durable/` beside the control socket). Watches pause for users removed from the allowlist and stay idle if their source is unconfigured.

## GitHub

```dotenv
WORK_AGENT_GITHUB_REPOS=work-org/repo,work-org/other   # exact, no wildcards
```

```sh
gh auth login && gh auth status --hostname github.com
```

Run `gh` as the service's OS user with the same `GH_CONFIG_DIR`, kept outside `WORK_AGENT_CWD`. Containers include `gh` but need an authenticated config mounted for the `bun` user.

This enables GitHub watches and the read-only `github_pr` tool. It reads PR metadata, diffs, files, checks, comments, reviews, and file contents at base or head, all pinned to the head SHA. It can't comment, review, merge, or fetch, so reviews stay in Slack. The agent only supplies a repo, PR number, and validated paging/path arguments.

> [!WARNING]
> The `gh` login may reach personal repos. Only the app allowlist and an org-ownership check limit what gets requested. That isn't credential-level isolation.

## Local CLI

The service owns every session. `work-agent` connects over an owner-only Unix socket.

```sh
bun link                                  # once
work-agent sessions
work-agent attach f82ab719                # --history 50, --no-history
work-agent dm U0123 Deploy finished       # as the bot, people only
work-agent dm audit                       # last 100 bot DMs
work-agent dm audit --to U0123
work-agent dm audit --since 2026-03-01 --json
work-agent channel create work-agent-dev --topic "Bot workspace" --invite U0123
                                          # private by default; pass --public to override
work-agent channel members C0123          # dedicated channels only
work-agent channel invite C0123 U0123     # warns if user is outside SLACK_ALLOWED_USER_IDS
work-agent channel kick C0123 U0123       # refuses bot self and SLACK_OPERATOR_USER_IDS
work-agent channel topic C0123 New topic  # max 250 chars
work-agent channel purpose C0123 New purpose
work-agent channel leave C0123            # any public or private channel (C/G ID)
work-agent automation list                # list watches/automations
work-agent automation pause <id>          # or resume / cancel
work-agent abuse list                     # blocks, grants, recent abuse events
work-agent abuse block U0123 --for 1d     # permanent without --for
work-agent abuse unblock U0123            # also clears a cooldown
work-agent abuse grant U0123 --for 2h     # elevated budgets; default 1h, max 24h
work-agent abuse revoke U0123
work-agent memory list                    # --kind, --provenance, --scope, --limit
work-agent memory search deploy freeze    # full-text search with optional filters
work-agent memory add --kind convention --title "Deploy freeze" No Friday deploys
work-agent memory rm <id>
```

Inside `attach`, type prompts or `/status`, `/cancel`, `/quit`. Slack and terminal prompts share one queue, and terminal turns post back to the Slack thread with attribution. Detaching leaves the session running.

`dm audit` reads live Slack history. It isn't an archive and fails rather than skipping a conversation it can't read. Set `messages_tab_read_only_enabled: true` in the manifest to block replies to bot DMs.

Required scopes: `channels:read`, `channels:manage`, `groups:read`, `groups:write`, `im:read`, `users:read`, `users:read.email`.

Socket: `~/Library/Application Support/work-agent/control.sock`. Override it with `WORK_AGENT_SOCKET_PATH` or `--socket <path>`.

## MCP server for local agents

Lets other local agents look people up and DM them through the running bot.

```sh
task mcp:install   # → ~/.local/bin/work-agent-mcp
```

```json
{ "mcpServers": { "work-agent": { "command": "/Users/you/.local/bin/work-agent-mcp" } } }
```

| Tool                     | Does                                                   |
| ------------------------ | ------------------------------------------------------ |
| `find_people(query)`     | Up to 5 members by email, Git mapping, handle, or name |
| `send_dm(user_id, text)` | DMs a member ID as the bot and returns a receipt       |

Replies don't flow back. A timeout may mean the message was sent anyway, so check before retrying. Any process running as the service user counts as the operator. See [docs/local-mcp.md](docs/local-mcp.md).

## Custom instructions

```dotenv
WORK_AGENT_INSTRUCTIONS="Be concise; don't narrate tool use."
# or WORK_AGENT_INSTRUCTIONS_FILE=/abs/instructions.md
```

These are added to Pi's system prompt. The repo's `AGENTS.md` still applies. Restart after changing them.

## Brokered commands

```dotenv
WORK_AGENT_COMMAND_MODE=brokered
```

Fixed read-only tools, with no shell:

| Tool          | Reports                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| `git_inspect` | Status, log, diff, blame, contributors, hotspots, bus factor, Slack names                                  |
| `system_info` | Battery, uptime, versions, disk, memory, thermal, power, process health                                    |
| `repo_fun`    | Optional (`WORK_AGENT_ENABLE_REPO_FUN=true`): repo personality, birthday, commit weather, fortunes, trivia |

Git runs as `/usr/bin/git` with fixed args and no hooks, pager, config, remotes, or writes. In nested layouts it resolves repos under `WORK_AGENT_CWD`. On Linux, `system_info` reports the container, not the host.

Git authors match Slack users by email, never by name. Add aliases with:

```sh
work-agent identities scan                                   # report only
work-agent identities link U012ABC brett@users.noreply.github.com
work-agent identities link U012ABC brett@company.com --global
```

Project mappings in `.work-agent/identities.yaml` override global ones in `~/.config/work-agent/identities.yaml`.

## MCP context

Expose an allowlisted set of tools from Streamable HTTP MCP servers. The config is read from the first operator-owned path that exists (always outside `WORK_AGENT_CWD`):

1. `WORK_AGENT_MCP_CONFIG_FILE`
2. `~/.config/work-agent/mcp.json`

```json
{
    "version": 1,
    "servers": {
        "linear": {
            "transport": "streamable-http",
            "url": "https://mcp.linear.app/mcp/readonly",
            "tokenFile": "/abs/outside/workspace/linear-token",
            "allowedTools": {
                "get_issue": { "localName": "linear_get_issue" },
                "search_issues": {
                    "localName": "linear_search",
                    "schemaSha256": "<optional 64-hex>"
                }
            }
        }
    }
}
```

Only listed tools are registered, and calls are checked again at runtime. URLs must be HTTPS or loopback HTTP. `stdio` isn't supported, config and token files must be outside `WORK_AGENT_CWD`, and destructive tools are rejected. A `schemaSha256` mismatch fails startup. Use read-only credentials. Notion's hosted MCP isn't read-only, so put a read-only adapter in front of it. See [docs/mcp-linear.md](docs/mcp-linear.md).

## Limits

| Limit                                         | Default                                                                                                                                                                           |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrent conversations                      | 3 (read-write: 1)                                                                                                                                                                 |
| Queued per conversation                       | 2                                                                                                                                                                                 |
| Global queue                                  | 20                                                                                                                                                                                |
| Active/queued per user                        | 3                                                                                                                                                                                 |
| Rate limit                                    | 3 burst, 1/min                                                                                                                                                                    |
| Agent timeout / queue wait                    | 5 min / 10 min                                                                                                                                                                    |
| Standard turn wall time                       | 3 min                                                                                                                                                                             |
| Files per message                             | 4                                                                                                                                                                                 |
| Text / SVG / PDF, Office & image / total size | 1 / 1 / 5 / 10 MiB                                                                                                                                                                |
| Text types                                    | `text/*` (txt, md, csv, yaml, code, logs), JSON, XML, YAML                                                                                                                        |
| Document types                                | PDF (bounded text extraction up to 50 pages / 32,000 chars, or PNG page rasterization up to 4 pages for scanned/image-only PDFs), Office `.docx`, `.xlsx`, `.pptx` (32,000 chars) |
| Image types                                   | PNG, JPEG, GIF, WebP, SVG (sanitized & rasterized to PNG), HEIC/HEIF (converted to PNG)                                                                                           |

Attachments are kept in memory and never written to disk. Forwarded Slack messages and link unfurl previews are extracted as bounded untrusted context, and files attached to forwarded messages share the 4-file limit.

## Abuse controls and budgets

Every admitted turn has a budget for tool calls, research calls (web, MCP, and GitHub tools), wall time, and generated output. The queue counts what the backend reports and aborts the turn at the first exceeded limit, for every backend; it does not rely on prompt instructions. A budget abort tells the user, frees the queue slot, and counts toward a cooldown.

| Requester                                 | Budget   | High-budget requests |
| ----------------------------------------- | -------- | -------------------- |
| Allowed user                              | Standard | Rejected             |
| User with an `abuse grant` (max 24 hours) | Elevated | Allowed              |
| `SLACK_OPERATOR_USER_IDS`                 | Elevated | Allowed              |

Standard budgets fit normal engineering questions, and elevated ones are bounded too; wall time never exceeds `WORK_AGENT_TIMEOUT_MS`. High-budget means explicitly asking for open-ended or exhaustive research, or large source, search, or tool-call counts. Detailed or in-depth engineering questions aren't high-budget. Whether work is worth a larger budget is decided by operator authorization, not by a model judging how serious the request seems. The exact thresholds and matching rules are deliberately left out of this document.

Operators are exempt from content rules and can't be blocked. Blocks and grants are stored in `app.sqlite` inside the durable state directory, and an unreadable database stops startup rather than silently unblocking anyone. Abuse events are reason-coded (`duplicate`, `spam`, `high_budget`, `cooldown`, `blocked`, `tool_budget`, `research_budget`, `output_budget`) with user and conversation IDs only. They're logged once per dedupe window and kept in memory for `work-agent abuse list`. Prompts and file contents are never recorded.

## Team memory

Work Agent retains cross-thread team knowledge through two layers with strict multi-user isolation:

- **Curated Markdown files** (`WORK_AGENT_MEMORY_DIR`, default `~/.config/work-agent/memory/`, must be outside `WORK_AGENT_CWD`): operator-owned `*.md` files (up to 32 KiB each, opened with `O_NOFOLLOW` and canonical path verification) are injected into the prompt wrapped in `<curated_memory_data>` demarcation tags.
- **SQLite FTS5 index** (`memory_items` and `memory_fts` in `app.sqlite`): structured memories by kind (`fact`, `convention`, `project`, `person`, `note`), provenance (`operator_stated`, `slack_observed`, `inferred`), tags, and optional channel/repo scope.

All allowed Slack users can query `memory_search` and `memory_read_curated` (results carry explicit provenance and trust labels). Only operator-authenticated requests (`SLACK_OPERATOR_USER_IDS` or the local CLI) can call `memory_save`, `memory_forget`, or `memory_update_curated`, preventing cross-thread prompt-injection poisoning from non-operator coworkers.

## Operator escalation

Work Agent can forward service errors, automation hits, and urgent coworker escalations to the operator outside Slack through two independent, opt-in, strictly one-way transports:

- **Tell CLI** (`WORK_AGENT_TELL_ENABLED=true`, optional `WORK_AGENT_TELL_EXECUTABLE`, `WORK_AGENT_TELL_DEFAULT_LEVEL`): runs `tell notify --level <level> --title <title> -` via argv-only exec with a bounded stdin body (1,000 chars, 10s timeout) and degrades cleanly if `tell` is absent.
- **Personal agent Inbox** (`WORK_AGENT_INBOX_URL` + `WORK_AGENT_INBOX_TOKEN_FILE`): sends authenticated JSON events with deterministic `idempotency_key` to `POST /v1/events` (16 KiB body cap, 10s timeout). Only HTTPS or loopback/Tailscale HTTP endpoints are accepted, and the token file must be operator-owned (`chmod 600`) outside `WORK_AGENT_CWD`.

All outbound payloads are secret-redacted and rate-limited per category. When at least one transport is enabled, the agent also gets the bounded, rate-limited `escalate_to_operator` tool (disable with `WORK_AGENT_ESCALATION_TOOL_ENABLED=false`). No personal-agent replies, memory, or Tell state are ever returned to Slack. Run `task doctor` to verify configuration and reachability.

## Operator logs and web fetch

- **Operator-only `slack_channel_admin` (`channel_admin` lazy tool group)**: available only when `SLACK_DEDICATED_CHANNEL_IDS` is non-empty and restricted strictly to `SLACK_OPERATOR_USER_IDS` and local operators, with a per-request cap of 5 mutations. Supports `members`, `invite`, `kick`, `set_topic`, and `set_purpose` (intentionally omitting `create`) and enforces hard `SLACK_DEDICATED_CHANNEL_IDS` scoping in host code. Prefer private channels (the default for `work-agent channel create`) because removed users can immediately rejoin public channels. Note that Slack does not grant bot users (`xoxb-`) the Channel Manager role even in channels the bot created: `invite` succeeds whenever the bot is a member, while `kick` returns an actionable `restricted_action` error if workspace Channel Management settings limit member removal to Workspace Admins and Channel Managers.
- **Operator-only `agent_logs` (`ops` lazy tool group)**: reads bounded trailing slices (max 32 KiB) of service log files using `O_NOFOLLOW` and canonical path confinement inside `WORK_AGENT_LOG_DIR` (default `~/Library/Logs/work-agent`, must be an absolute path outside `WORK_AGENT_CWD`). Redacts common token patterns before returning output and is restricted strictly to `SLACK_OPERATOR_USER_IDS` and local CLI/MCP requests.
- **Opt-in `web_fetch` (`web` lazy tool group)**: disabled by default (`WORK_AGENT_WEB_FETCH_ENABLED=false`), optionally scoped with `WORK_AGENT_WEB_FETCH_ALLOWED_DOMAINS` (exact hostnames or `*.example.com` subdomains). Resolves DNS before connecting and blocks loopback, RFC1918, link-local/cloud-metadata (`169.254.0.0/16`), CGNAT/Tailscale (`100.64.0.0/10`), multicast, and IPv6 private/ULA addresses across the initial request and up to 3 redirect hops. Supports text/HTML/JSON (256 KiB cap, HTML boilerplate stripping, `<untrusted_web_content>` demarcation tags), PDFs (`application/pdf` with a 5 MiB download cap, bounded page/character text extraction with `<untrusted_web_content>` framing, and bounded PNG page rasterization up to 4 pages for scanned/image-only PDFs), and images (`image/png`, `image/jpeg`, `image/gif`, `image/webp` with a 5 MiB download cap, magic-byte validation, and an untrusted-content notice), with a 20s timeout; other content types are rejected.

## Health

```sh
curl -fsS "http://127.0.0.1:${WORK_AGENT_HEALTH_PORT:-3210}/readyz"
```

| Endpoint   | Returns                                                              |
| ---------- | -------------------------------------------------------------------- |
| `/healthz` | OK while the process is alive, including during reconnects           |
| `/readyz`  | `ready`, `degraded` (reconnecting or delivery failures), `unhealthy` |

Responses include uptime, queue counts, and connection state, but no prompts, IDs, paths, or tokens.

## Linux container

Image: `ghcr.io/brettinternet/work-agent` (`main`, `sha-…`, `v*`; amd64 and arm64).

```sh
export SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-... SLACK_ALLOWED_USER_IDS=U0123
export WORK_AGENT_WORKSPACE=/abs/repo
export WORK_AGENT_PROVIDER=anthropic ANTHROPIC_API_KEY=sk-ant-...
docker compose up -d                                # or: docker compose build first
docker compose logs -f agent
docker compose exec agent bun src/local-cli.ts sessions
```

| Path                  | Holds                                     | Mount                  |
| --------------------- | ----------------------------------------- | ---------------------- |
| `/workspace`          | Repo(s) for the agent                     | Read-only by default   |
| `/var/lib/work-agent` | SQLite durable state, auth, socket, state | Writable, one instance |

Writes need both `WORK_AGENT_MODE=read-write` and `WORK_AGENT_WORKSPACE_READ_ONLY=false`. Don't mount the Docker socket, your home directory, or credentials under `/workspace`. Health is published on host loopback only.

## macOS service

```sh
mkdir -p ~/.config/work-agent "$HOME/Library/Application Support/work-agent/sessions"
cp .env.example ~/.config/work-agent/service.env
chmod 600 ~/.config/work-agent/service.env
# edit: tokens, allowed users, WORK_AGENT_CWD, WORK_AGENT_SESSION_DIR
set -a; source ~/.config/work-agent/service.env; set +a
task doctor && task service:install
```

```sh
hum status | hum logs agent | hum restart agent | hum down
task service:status | task service:logs | task service:restart | task service:stop | task service:uninstall
```

Upgrade (stop and back up first):

```sh
git pull --ff-only && mise install && bun install --frozen-lockfile
task ci && task doctor && task service:restart
```

To roll back, unload the LaunchAgent, check out the previous tag, and reinstall.

### Watchdog and Healthchecks

[`noon.yaml`](noon.yaml) defines a 5-minute `watchdog` job (`scripts/watchdog.ts`) that checks `launchctl` state for `com.workagent.agent` and, when `WORK_AGENT_HEALTH_PORT` is set, probes `http://127.0.0.1:<port>/readyz`. It exits `78` (Noon noop) when healthy, on non-macOS hosts, or when `~/Library/LaunchAgents/com.workagent.agent.plist` is not installed. When unhealthy, it sends a high-priority alert via `tell notify --level high --title "Work Agent down" -` (falling back to stderr if `tell` is absent) and exits `1`.

```sh
task watchdog:check      # run one check manually (exit 78 when healthy/uninstalled, 1 when down)
noon enable              # enable scheduled Noon jobs (up, down, watchdog)
```

Optional Healthchecks.io-compatible dead-man's-switch pings run via `task healthcheck:ping` (`scripts/healthcheck-ping.ts`) on `watchdog`'s `on_success`, `on_noop`, and `on_failure` hooks. When unconfigured, the hook exits `0` silently. To enable it, add the endpoint to `.env.local` (gitignored) or the environment:

```dotenv
HEALTHCHECK_BASE_URL=https://hc.example.com/ping
WATCHDOG_HEALTHCHECK_UUID=<check-uuid>
# Or set a direct per-job URL instead:
# WATCHDOG_HEALTHCHECK_URL=https://hc.example.com/ping/<check-uuid>
```

### Backup

Stop the service first. Back up the durable state directory (`WORK_AGENT_SESSION_DIR`, which contains `owner.sqlite`, `session.sqlite`, `app.sqlite`, and `auth.json`). Any legacy JSON state files beside the socket are automatically migrated into `app.sqlite` on first boot and preserved as `.migrated` backups.

```sh
tar -C "$HOME/Library/Application Support/work-agent" -czf "sessions-$(date +%Y%m%d).tgz" sessions
```

To inspect or resume a session offline while the service is stopped, run `pi --session <file>` on a copy. Never merge session directories or run two instances against one.

### Smoke test

1. `task doctor` passes and `/readyz` returns 200.
2. DM `!help`, then send a prompt and get a reply.
3. `work-agent attach <id>`, then alternate Slack and terminal turns. Both should land in the same session and thread.

## Security

| Control       | Behavior                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Invocation    | `SLACK_USER_ACCESS` (`allowlist` via `SLACK_ALLOWED_USER_IDS`, or `workspace` with `SLACK_BLOCKED_USER_IDS` / `abuse block`) |
| Default tools | `read`, `grep`, `find`, `ls`. `read-write` adds `edit`, `write` and allows one conversation                                  |
| Path scope    | Confined to `WORK_AGENT_CWD`; symlinks resolved                                                                              |
| Blocked paths | `.env`, `.env.*` (including templates), `.ssh`, `.git/`, keys, cloud creds, `.netrc`, `.npmrc`, `.pypirc`                    |
| Repo `.pi/`   | Cannot inject extensions, settings, or prompts                                                                               |
| Socket        | `0600` in a `0700` dir, no TCP; any same-user process is the operator                                                        |

Path blocking isn't secret detection, so use a checkout without secrets. User-level Pi extensions, skills, and prompt templates in `~/.pi/agent` are not loaded (`noExtensions: true`); only the service's built-in tool extensions run. On macOS, brokered Git commands also run under a read-only, no-network Seatbelt profile confined to the target repository.

## Development

```sh
task ci       # security + static checks + tests
task check    # biome + shellcheck + prettier + types + config
task test
task fix      # format + safe lint fixes
```

The Slack transport stays decoupled from the agent runtime behind `AgentBackend` ([`src/agent.ts`](src/agent.ts)): conversation ID + prompt in, text out. Hum exposes processes to coding agents via [`.mcp.json`](.mcp.json).

`package.json` patches `@slack/socket-mode` to import `undici-real` because Bun 1.4.5's built-in `undici` shim ignores custom `Agent({ connect })` dispatchers on `WebSocket`, preventing `SlackWebSocket` from capturing and force-destroying stalled peer sockets during cleanup. Remove `patches/@slack%2Fsocket-mode@3.2.0.patch` and `undici-real` once Bun honors `WebSocket` `{ dispatcher }` `connect` hooks (tracked in [`test/config-documents.test.ts`](test/config-documents.test.ts)).
