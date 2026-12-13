---
id: SDB-87
title: Retire Claude Code and Codex CLI backends and internal MCP capability bridge
status: done
priority: high
labels: [architecture, cleanup]
created: 2026-12-13T18:40:28Z
updated: 2026-12-13T18:54:59Z
---

Supporting Claude Code CLI and Codex CLI alongside Pi requires ~2,000+ lines of process supervision, JSONL streaming, CLI Seatbelt profiles, and an ephemeral per-turn internal MCP capability bridge (src/capability-bridge.ts) just to tunnel requester-scoped tools into external CLI processes.

Because the planned @earendil-works/pi-durable migration (see next item) natively supports Anthropic, OpenAI, OpenAI-Codex OAuth (ChatGPT subscription device flow), OpenRouter, and Google models in-process via @earendil-works/pi-ai, keeping separate CLI subprocess backends adds heavy maintenance cost without meaningful model flexibility.

Recommended design (pure deletion/simplification pass before pi-durable migration):

- Remove src/claude-backend.ts, src/codex-backend.ts, src/cli-backend.ts, src/capability-bridge.ts, src/backend-table.ts, and CLI-only helpers in src/cli-process.ts (retaining process-tree termination helper in src/brokered-runner.ts or a tiny shared helper).
- Trim src/seatbelt.ts down to only gitSeatbeltProfile used by src/brokered-runner.ts for sandboxed read-only Git execution; remove Claude/Codex Seatbelt profile builders and CLI sandbox tests.
- Simplify src/config.ts, src/application.ts, src/doctor.ts, .env.example, compose.yaml, and README.md: remove WORK_AGENT_BACKEND=claude|codex, WORK_AGENT_CLAUDE__, WORK_AGENT_CODEX__ settings, and CLI readiness checks (fail clearly if a legacy WORK_AGENT_BACKEND=claude|codex env var is still set).
- Delete obsolete CLI backend tests (test/claude-backend.test.ts, test/codex-backend.test.ts, test/capability-bridge.test.ts, test/cli-process.test.ts) and update remaining config/doctor/seatbelt tests.
- Keep the AgentBackend / QueuedAgentBackend boundary (src/agent.ts) intact so Slack transport, AbuseGate, per-turn budgets, and LocalControlServer remain decoupled for the subsequent pi-durable migration.

Affected files: src/claude-backend.ts, src/codex-backend.ts, src/cli-backend.ts, src/cli-process.ts, src/capability-bridge.ts, src/backend-table.ts, src/seatbelt.ts, src/config.ts, src/application.ts, src/doctor.ts, src/pi-backend.ts, .env.example, compose.yaml, README.md, test/.

## Acceptance criteria

- [x] Claude Code and Codex CLI backends, src/cli-backend.ts, src/capability-bridge.ts, src/backend-table.ts, and CLI Seatbelt profiles are removed while gitSeatbeltProfile for brokered Git commands remains intact and tested.
      Evidence: Removed src/claude-backend.ts, src/codex-backend.ts, src/cli-backend.ts, src/capability-bridge.ts, src/backend-table.ts, src/cli-process.ts, obsolete CLI tests, and CLI Seatbelt profiles; retained gitSeatbeltProfile in src/seatbelt.ts and verified with test/seatbelt.test.ts and test/brokered-commands.test.ts (commit 2a92375).
- [x] Config loading and doctor checks reject legacy WORK_AGENT_BACKEND=claude|codex with a clear migration error and remove WORK_AGENT_CLAUDE_* and WORK_AGENT_CODEX_* from config and .env.example.
      Evidence: Updated src/config.ts, src/doctor.ts, and .env.example to remove WORK_AGENT_CLAUDE_* and WORK_AGENT_CODEX_* and reject legacy WORK_AGENT_BACKEND=claude|codex with a clear Pi migration error; verified in test/config.test.ts, test/doctor.test.ts, and test/config-documents.test.ts (commit 2a92375).
- [x] Pi backend retains full Slack, GitHub, MCP context, schedule, automation, DM, and brokered command functionality behind AgentBackend/QueuedAgentBackend.
      Evidence: PiBackend stays wired directly behind AgentBackend/QueuedAgentBackend in src/application.ts with full Slack, GitHub, MCP context, schedule, automation, DM, and brokered command tools; verified by task test (473/473 passing) (commit 2a92375).
- [x] README.md and configuration documents are updated and task ci passes cleanly.
      Evidence: Updated README.md, .env.example, and .github/workflows/ci.yaml; task ci passed cleanly (security, biome, shellcheck, prettier, typecheck, config-documents, and 473 tests across 32 files) plus macOS Seatbelt suite (135/135 passing) (commit 2a92375).
