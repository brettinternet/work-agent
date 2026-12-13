---
id: SDB-81
title: Add lazy tool-group loading (enable_tools) on pi-durable
status: in-progress
priority: high
labels: [architecture, performance]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T19:19:35Z
---

As work-agent accumulates brokered workspace/Git/repo-fun tools, GitHub PR/issue tools, Slack thread/DM/schedule/automation tools, and upstream MCP servers (such as Linear), exposing every tool schema upfront bloats system prompts, increases token spend, and degrades tool selection accuracy.

Port the lazy tool-group catalog pattern directly from ../agent/src/tool-groups.ts onto work-agent's pi-durable Harness (SDB-88):

Recommended design:

- Define a declarative ToolCatalog grouping optional tools by capability domain:
    - Always-loaded core: workspace read/search/basic git_inspect, Slack thread history, and enable_tools.
    - On-demand static groups: git_insights (history/repo-fun/people lookup), github (PR/issue reader), schedules, automations, direct_message.
    - On-demand dynamic MCP groups: one group per configured upstream MCP server (e.g. mcp_linear) summarizing its allowlisted read-only tools.
- Expose an enable_tools(groups: string[]) defineTool that activates requested group IDs via pi-durable's per-conversation tool activation state and returns a concise summary of newly enabled tool names.
- Inject available group summaries through a pi-durable prompt section and allow opting out via WORK_AGENT_LAZY_TOOLS=false.

Affected files: src/tool-groups.ts, src/durable-backend.ts, src/config.ts, src/doctor.ts, test/tool-groups.test.ts, README.md.

## Acceptance criteria

- [ ] Default Pi turns start with only the core toolset plus enable_tools, with optional domain groups and per-MCP-server groups summarized in system instructions.
- [ ] Calling enable_tools activates only valid, currently configured/permitted tool groups and never bypasses mode, repo allowlist, or requester-scoped capability checks.
- [ ] Unknown or disabled group IDs return an explicit structured error listing available group IDs.
- [ ] Unit and Pi integration tests verify prompt tool count reduction, activation lifecycle, and fail-closed enforcement under task ci.
