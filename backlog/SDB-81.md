---
id: SDB-81
title: Add lazy tool-group loading (enable_tools) on pi-durable
status: todo
priority: high
labels: [architecture, performance]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T18:41:16Z
---

As work-agent accumulates brokered workspace/Git/repo-fun tools, GitHub PR/issue tools, Slack thread/DM/schedule/automation tools, and upstream MCP servers (such as Linear), registering every tool schema upfront bloats system prompts, increases token spend, and degrades tool selection accuracy.

Adapt the lazy tool-group catalog pattern from ../agent (src/tool-groups.ts):

Recommended design:

- Define a declarative ToolCatalog grouping optional tools by capability domain:
    - Always-loaded core: workspace read/search/brokered basic Git, Slack thread history, and enable_tools.
    - On-demand static groups: git_insights (history/repo-fun/people lookup), github (PR/issue reader), schedules, automations, direct_message.
    - On-demand dynamic MCP groups: one group per configured upstream MCP server (e.g. mcp_linear) summarizing its allowlisted read-only tools.
- Expose an enable_tools(groups: string[]) tool that activates requested group IDs for the active conversation/turn and returns a concise summary of newly enabled tool names.
- Wire into src/pi-backend.ts first via active tool filtering, and mirror group metadata/activation in src/capability-bridge.ts for bridged Claude/Codex sessions where supported.
- Allow opting out via config (e.g. WORK_AGENT_LAZY_TOOLS=false) for debugging or tiny deployments.

Affected files: src/tool-groups.ts, src/pi-backend.ts, src/capability-bridge.ts, src/config.ts, src/doctor.ts, test/tool-groups.test.ts, README.md.

## Acceptance criteria

- [ ] Default Pi turns start with only the core toolset plus enable_tools, with optional domain groups and per-MCP-server groups summarized in system instructions.
- [ ] Calling enable_tools activates only valid, currently configured/permitted tool groups and never bypasses mode, repo allowlist, or requester-scoped capability checks.
- [ ] Unknown or disabled group IDs return an explicit structured error listing available group IDs.
- [ ] Unit and Pi integration tests verify prompt tool count reduction, activation lifecycle, and fail-closed enforcement under task ci.
