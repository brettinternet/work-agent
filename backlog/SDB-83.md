---
id: SDB-83
title: Add provenance-tagged team memory and SQLite FTS5 recall with multi-user isolation
status: in-progress
priority: medium
labels: [architecture, memory, security]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T19:19:40Z
---

work-agent answers recurring team questions about architecture, ownership, conventions, and repo quirks across separate Slack threads, but currently retains context only per conversation thread.

Port ../agent's hybrid memory architecture (src/memory/store.ts + tools.ts: curated Markdown + SQLite FTS5) onto pi-durable (SDB-88) with strict multi-user prompt-injection defenses suited to a coworker-facing Slack bot:

Recommended design:

- Curated operator-owned memory: load bounded Markdown files (<= 32 KiB each, O_NOFOLLOW, canonical path check) from an operator-owned directory outside WORK_AGENT_CWD (e.g. ~/.config/work-agent/memory/) and inject via a pi-durable prompt section wrapped in <curated_memory_data> demarcation tags.
- Structured searchable memory in app.sqlite (memory_items + memory_fts FTS5 virtual table) supporting kinds (fact, convention, project, person, note) and explicit provenance tags (operator_stated, slack_observed, inferred) plus optional channel/repo scope.
- Multi-user trust boundary (critical difference from ../agent):
    - Non-operator Slack coworkers can NEVER write to curated Markdown or create operator_stated / global-instruction memories, preventing persistent cross-thread prompt-injection poisoning.
    - Register memory_search via defineTool as a read-only tool that clearly labels provenance on returned records.
    - Restrict memory_save and memory_forget to operator-authenticated requests (local CLI / MCP / explicit WORK_AGENT_OPERATOR_USER_IDS), or optionally allow channel-scoped slack_observed notes strictly tagged as untrusted data.
- Add local CLI subcommands (work-agent memory list|search|add|rm) for quick operator curation.

Affected files: src/memory-store.ts, src/memory-tools.ts, src/durable-backend.ts, src/local-cli.ts, src/local-control.ts, src/config.ts, src/application.ts, test/memory-store.test.ts, README.md.

## Acceptance criteria

- [ ] Curated Markdown memory files outside WORK_AGENT_CWD load with O_NOFOLLOW and size caps and are demarcated in prompt context as <curated_memory_data>.
- [ ] SQLite FTS5 memory_items/memory_fts supports sanitized full-text search filtered by kind and provenance.
- [ ] Non-operator Slack requesters are blocked from mutating curated files or writing operator_stated memories, verified by authorization tests.
- [ ] Local CLI memory management and full unit/integration tests pass under task ci.
