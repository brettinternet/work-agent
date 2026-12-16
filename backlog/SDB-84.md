---
id: SDB-84
title: Add host-enforced Tier-2 approval gate with SHA-256 binding and operator-only Slack actions
status: draft
priority: medium
labels: [security, architecture]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-16T18:16:33Z
---

work-agent currently stays safe by keeping most capabilities read-only or operator-only (memory_write, slack_channel_admin, ops). Today, slack_send_direct_message is the only coworker-accessible side-effecting tool (guarded by recipient/mention validation in src/slack-dm.ts and prompt instructions), and any future external write actions (posting GitHub PR review comments, creating/updating Linear issues, or read-write file edits) will need host-enforced protection against indirect prompt injection from Slack threads, PR diffs, or tickets.

Both prerequisites are now done: SDB-88 (pi-durable + app.sqlite) and SDB-82 (src/escalation.ts). Verified in @earendil-works/pi-durable ToolHooks.beforeTool: the hook natively supports sleep: GateSleep ({ until?: number; signals?: readonly SignalKey<unknown>[] }) and re-runs beforeTool on wake so the gate can read api.readSignal() / app.sqlite and pass, block, or re-sleep.

Recommended design:

- Implement PolicyGate as a pi-durable ToolTask beforeTool hook classifying every tool call into Tier 1 (allow), Tier 2 (operator approval required), or Tier 3 (deny) in host code before execution, parking Tier-2 calls via beforeTool sleep + signal wake.
- Handle turn-timeout and queue interaction cleanly: a parked Tier-2 approval (up to 15-minute TTL) must not be killed by the normal per-turn execution timeout or block unrelated Slack conversations in QueuedAgentBackend (src/agent.ts).
- Persist Tier-2 approvals in app.sqlite (approvals table via src/storage/app-db.ts), bound to SHA-256(toolName + NUL + canonicalJson(args)) with a 15-minute TTL and atomic single-use consumption on execution so neither the model nor an injected payload can alter arguments, recipients, or body after approval.
- Reuse SLACK_OPERATOR_USER_IDS (config.operatorUserIds, plus LOCAL_OPERATOR_ID for local CLI/MCP); verify fail-closed that ONLY a configured operator user ID can resolve an approval (a coworker requesting an action can never approve it).
- Keep Slack transport (src/slack-transport.ts) independent from agent backend implementations; wire approval resolution through an explicit application callback/port.
- Optionally notify the operator via the escalation bridge (src/escalation.ts) when an approval is pending.

Decisions required before promoting from draft to todo:

1. Initial Tier-2 tool set: gate existing tools (slack_send_direct_message, or edit/write in read-write mode) now, or keep in draft until the first external write tool (GitHub PR comments, Linear mutations) is added.
2. Approval UX: Block Kit Approve/Deny buttons (requires enabling settings.interactivity.is_enabled: true in slack-app-manifest.yaml and updating the installed Slack app) vs. operator DM/CLI confirmation commands.

Affected files: src/policy-gate.ts, src/slack-approvals.ts, src/storage/app-db.ts, src/durable-backend.ts, src/agent.ts, src/slack.ts, slack-app-manifest.yaml, test/policy-gate.test.ts, README.md.

## Acceptance criteria

- [ ] PolicyGate enforces Tier 1/2/3 decisions in host code via pi-durable ToolTask beforeTool hooks (using GateSleep + signal wake for Tier-2 calls) before any tool executes, without prematurely tripping normal turn timeouts or blocking unrelated conversations.
- [ ] Approvals bind atomically to SHA-256(toolName + canonicalJson(args)), reject argument tampering, expire after TTL, and cannot be replayed after consumption.
- [ ] Slack approval handlers (with slack-app-manifest.yaml interactivity enabled if using Block Kit buttons) reject any user ID not in SLACK_OPERATOR_USER_IDS fail-closed.
- [ ] Security tests cover tampering, replay, expiry, and unauthorized-user approval attempts under task ci.
