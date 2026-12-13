---
id: SDB-84
title: Add host-enforced Tier-2 approval gate with SHA-256 binding and operator-only Slack actions
status: draft
priority: medium
labels: [security, architecture]
blocked_by: [SDB-80]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T17:36:25Z
---

work-agent currently stays safe by keeping capabilities read-only or tightly bounded. If future features add side-effecting write actions (posting GitHub PR review comments, creating/updating Linear issues, sending coworker DMs on request, or launching Herdr coding agents), prompt instructions alone cannot protect against indirect prompt injection from Slack threads, PR diffs, or Linear tickets.

Adapt the host-enforced PolicyGate pattern from ../agent (src/policy/gate.ts) for multi-user Slack:

Recommended design:

- Implement PolicyGate classifying every tool call into Tier 1 (allow), Tier 2 (operator approval required), or Tier 3 (deny) in host code before execution (covering both Pi and capability-bridge invocations).
- Bind every Tier-2 approval row in SQLite (approvals table) to SHA-256(toolName + NUL + canonicalJson(args)) with a 15-minute TTL and atomic single-use consumption on execution. Neither the model nor an injected payload can alter arguments, recipients, or body after approval.
- Add explicit WORK_AGENT_OPERATOR_USER_IDS configuration; render interactive Slack Block Kit [Approve] [Deny] buttons (or operator DM confirmation) and verify fail-closed that ONLY a configured operator user ID can resolve an approval (a coworker requesting an action can never approve it).
- Optionally notify the operator via the escalation bridge (SDB-82) when an approval is pending.
- Keep in draft until at least one Tier-2 write tool is planned for implementation.

Affected files: src/policy-gate.ts, src/slack-approvals.ts, src/capability-bridge.ts, src/pi-backend.ts, src/config.ts, test/policy-gate.test.ts, README.md.

## Acceptance criteria

- [ ] PolicyGate enforces Tier 1/2/3 decisions in host code before tool execution across Pi and bridged backends.
- [ ] Approvals bind atomically to SHA-256(toolName + canonicalJson(args)), reject argument tampering, expire after TTL, and cannot be replayed after consumption.
- [ ] Slack Block Kit approval handlers reject any user ID not in WORK_AGENT_OPERATOR_USER_IDS fail-closed.
- [ ] Security tests cover tampering, replay, expiry, and unauthorized-user approval attempts under task ci.
