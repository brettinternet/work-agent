---
id: SDB-88
title: Migrate runtime from pi-coding-agent to with SQLite durability
status: todo
priority: high
assignees: ["@earendil-works/pi-durable"]
labels: [architecture, storage]
blocked_by: [SDB-87]
created: 2026-12-13T18:41:15Z
updated: 2026-12-13T18:41:15Z
---

Today work-agent embeds @earendil-works/pi-coding-agent (src/pi-backend.ts, 752 lines), which requires defensive resource-loader overrides to block ambient user extensions/skills and .pi/ workspace files, stores conversation IDs in a flat conversations.json, and lacks transactional crash recovery or native hooks.

Migrate to @earendil-works/pi-durable@1.10.0 + @earendil-works/chord@1.10.0 (matching the already-installed @earendil-works/pi-ai@1.10.0) using the proven architecture from ../agent/ (src/storage/, src/models.ts, src/login.ts, src/service.ts), adapted for multi-user concurrent Slack conversations:

Recommended design:

- Storage & single-owner process lock (ported from ../agent/src/storage/):
    - Add src/storage/bun-sqlite.ts (BunSqliteDatabase verified against @earendil-works/pi-durable/testing conformance suite) and src/storage/store.ts enforcing 0700 state dir / 0600 files / no symlinks.
    - Hold owner.sqlite in an active BEGIN EXCLUSIVE transaction for process lifetime (SIGKILL-safe, no stale lock files).
    - Open session.sqlite for pi-durable Harness transcripts/checkpoints/compaction/usage and app.sqlite as the shared structured database for follow-up items (SDB-80, SDB-83, SDB-84).
- Multi-provider pi-ai models & OAuth login (ported from ../agent/src/models.ts and src/login.ts):
    - Support anthropic, openai, openai-codex (ChatGPT/Codex OAuth device flow via task login saved privately in state storage), openrouter, google, and faux (deterministic test provider).
    - Configure provider, model ID, and thinking level via WORK_AGENT_PROVIDER, WORK_AGENT_MODEL, WORK_AGENT_THINKING.
- Multi-conversation Slack harness behind AgentBackend:
    - Implement DurableAgentBackend wrapping pi-durable Harness behind the existing AgentBackend interface so src/agent.ts (QueuedAgentBackend), Slack transport, AbuseGate, per-user rate limits, per-turn budgets, and LocalControlServer stay unchanged.
    - Map each Slack thread/DM conversation key 1:1 to a durable pi-durable ConversationId; use CompactionTask / UsageDoc / LiveDoc / watchEvents to feed AgentRunObserver (onToolUse, onOutput, onUsage) and abort via conversation.abort(...) on timeout, cancel, or budget trips.
    - Isolate concurrent multi-user turns: store per-turn requester context (requesterId, readThreadHistory, sendDirectMessage, schedules, automations) in a per-conversation active-turn map cleared in finally, never shared singleton closures.
- Native defineTool workspace & capability tools:
    - Keep src/workspace-policy.ts and src/sensitive-paths.ts as the confinement engine and register read, grep, find, ls (plus edit/write in read-write mode) directly via defineTool, removing the @earendil-works/pi-coding-agent dependency and src/conversation-store.ts completely.
    - Port existing Slack/GitHub/brokered/MCP tools (thread-history, direct-message, schedules, automations, github-pr, brokered-commands, mcp-context) from InlineExtension to pi-durable defineTool / defineExtension.
- Remove PI_CODING_AGENT_DIR and resource-loader overlap scaffolding from src/config.ts and src/doctor.ts.

Affected files: package.json, bun.lock, src/storage/bun-sqlite.ts, src/storage/store.ts, src/models.ts, src/login.ts, src/durable-backend.ts (replacing src/pi-backend.ts and src/conversation-store.ts), src/workspace-policy.ts, src/*-tool.ts, src/brokered-commands.ts, src/mcp-context.ts, src/application.ts, src/config.ts, src/doctor.ts, Taskfile.dist.yaml, .env.example, compose.yaml, README.md, test/.

## Acceptance criteria

- [ ] BunSqliteDatabase passes @earendil-works/pi-durable/testing storage conformance tests, owner.sqlite prevents duplicate instances and recovers cleanly after SIGKILL, and state directories enforce 0700/0600 non-symlink permissions.
- [ ] DurableAgentBackend implements AgentBackend over pi-durable Harness with 1:1 Slack thread/DM conversation persistence, streaming budget/usage observation, cancellation/reset, and per-conversation active-turn requester isolation verified under concurrent turns.
- [ ] Confined workspace tools (read, grep, find, ls, plus edit/write in read-write mode) and existing Slack/GitHub/brokered/MCP tools run via pi-durable defineTool with sensitive-path confinement preserved and @earendil-works/pi-coding-agent removed from package.json.
- [ ] Multi-provider pi-ai selection (anthropic, openai, openai-codex with task login OAuth device flow, openrouter, google, faux) works end-to-end, subprocess SIGKILL recovery tests pass, and task ci is green.
