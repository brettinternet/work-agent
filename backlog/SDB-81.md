---
id: SDB-81
title: Add lazy tool-group loading (enable_tools) on pi-durable
status: done
priority: high
labels: [architecture, performance]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T19:31:31Z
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

- [x] Default Pi turns start with only the core toolset plus enable_tools, with optional domain groups and per-MCP-server groups summarized in system instructions.
      Evidence: src/tool-groups.ts and src/durable-backend.ts initialize conversations with coreTools + enable_tools and inject <tool_groups> prompt section summarizing static and per-MCP-server groups (WORK_AGENT_LAZY_TOOLS=false opts out); verified in test/tool-groups.test.ts
- [x] Calling enable_tools activates only valid, currently configured/permitted tool groups and never bypasses mode, repo allowlist, or requester-scoped capability checks.
      Evidence: buildToolCatalog builds groups strictly from permitted registered tools and enable_tools activates via pi-durable control.addTools without bypassing mode (read-only), GitHub repo allowlist, workspacePolicy beforeTool, or requester-scoped capability checks; verified in test/tool-groups.test.ts
- [x] Unknown or disabled group IDs return an explicit structured error listing available group IDs.
      Evidence: createEnableToolsTool fails closed (isError: true, no control.addTools) with structured JSON {error, message, unknown_groups, available_groups} when any requested group ID is unknown or disabled; verified in test/tool-groups.test.ts
- [x] Unit and Pi integration tests verify prompt tool count reduction, activation lifecycle, and fail-closed enforcement under task ci.
      Evidence: test/tool-groups.test.ts adds unit and pi-durable integration tests covering prompt tool count reduction, activation/reset lifecycle, structured errors, fail-closed mode/allowlist/requester checks, and WORK_AGENT_LAZY_TOOLS=false opt-out; full task ci passed (506 pass, 0 fail)
