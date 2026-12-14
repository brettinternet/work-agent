---
id: SDB-91
title: Split memory read/write tool groups and add memory recall prompt guidance
status: in-progress
priority: medium
labels: [memory, security]
created: 2026-12-14T17:11:20Z
updated: 2026-12-14T17:13:00Z
---

All five MEMORY_TOOL_NAMES currently live in a single lazy "memory" tool group in src/tool-groups.ts. That forces an extra enable_tools(["memory"]) round-trip before the agent can search team memory, exposes operator-only write tools (memory_save, memory_forget, memory_update_curated) to non-operators once enabled, and provides no prompt guidance to consult memory_search when curated Markdown files do not yet exist.

Recommended design:

- Separate read-only memory recall (memory_search, memory_read_curated, and history_recall/history_read when present) from operator-only memory mutation (memory_save, memory_forget, memory_update_curated).
- Expose memory_search without requiring an extra enable_tools round-trip (core tool or always-loaded read group) and place write tools in an operatorOnly: true group (matching ops) so non-operator Slack requesters never see or load mutating memory tools.
- Add concise standing prompt guidance in createMemoryExtension reminding the agent to check memory_search for recurring team conventions, projects, and people even when no curated Markdown files are loaded.

Affected files: src/tool-groups.ts, src/memory-tools.ts, src/durable-backend.ts, test/tool-groups.test.ts, test/memory-store.test.ts.

## Acceptance criteria

- [ ] Read-only memory tools are separated from operator-only mutation tools (memory_save, memory_forget, memory_update_curated), and mutation tools live in an operatorOnly: true group hidden from non-operators.
- [ ] memory_search is usable without an extra enable_tools round-trip while mutation tools remain lazy-loaded.
- [ ] createMemoryExtension includes concise prompt guidance to consult memory_search for recurring team conventions, projects, and people even when no curated Markdown files exist.
- [ ] Tool-group and authorization tests verify operator vs. non-operator visibility and task ci passes.
