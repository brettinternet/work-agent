---
id: SDB-84
title: Add host-enforced Tier-2 approval gate with SHA-256 binding and operator-only Slack actions
status: draft
priority: medium
labels: [security, architecture]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-14T16:54:58Z
---

work-agent currently stays safe by keeping most capabilities read-only or tightly bounded. However, `slack_send_direct_message` already relies on prompt instructions to guard against indirect prompt injection, and any future side-effecting write actions (posting GitHub PR review comments, creating/updating Linear issues, or `read-write` file edits) will need host-enforced protection against untrusted Slack threads, PR diffs, or Linear tickets.

Add a host-enforced PolicyGate on `pi-durable`'s `ToolTask` `beforeTool` hook (already used by `workspacePolicy` and `observerExtension` in `src/durable-backend.ts`):

Recommended design:

- Implement PolicyGate as a `pi-durable` `beforeTool` hook classifying every tool call into Tier 1 (allow), Tier 2 (operator approval required), or Tier 3 (deny) in host code before execution. Verify how `pi-durable` suspends/resumes an active tool call awaiting async approval before finalizing the hook contract.
- Persist Tier-2 approvals in `app.sqlite` (`approvals` table via `src/storage/app-db.ts`), bound to `SHA-256(toolName + NUL + canonicalJson(args))` with a 15-minute TTL and atomic single-use consumption on execution so neither the model nor an injected payload can alter arguments, recipients, or body after approval.
- Reuse the existing `SLACK_OPERATOR_USER_IDS` configuration (`config.operatorUserIds`, plus `LOCAL_OPERATOR_ID` for local CLI/MCP); verify fail-closed that ONLY a configured operator user ID can resolve an approval (a coworker requesting an action can never approve it).
- Decide the Slack confirmation UX before promoting: Block Kit `[Approve]` / `[Deny]` buttons require enabling `settings.interactivity.is_enabled: true` in `slack-app-manifest.yaml` and registering Bolt Socket Mode action handlers (alternatively, use operator DM confirmation commands).
- Optionally notify the operator via the escalation bridge (SDB-82, `src/escalation.ts`) when an approval is pending.
- Keep in `draft` until the initial Tier-2 tool set is decided (whether to gate existing tools like `slack_send_direct_message` / `read-write` `edit`+`write`, or wait for the first external write tool).

Affected files: `src/policy-gate.ts`, `src/slack-approvals.ts`, `src/storage/app-db.ts`, `src/durable-backend.ts`, `src/slack.ts`, `slack-app-manifest.yaml`, `test/policy-gate.test.ts`, `README.md`.

## Acceptance criteria

- [ ] PolicyGate enforces Tier 1/2/3 decisions in host code via pi-durable beforeTool hooks before any tool executes.
- [ ] Approvals bind atomically to SHA-256(toolName + canonicalJson(args)), reject argument tampering, expire after TTL, and cannot be replayed after consumption.
- [ ] Slack approval handlers (with slack-app-manifest.yaml interactivity enabled if using Block Kit buttons) reject any user ID not in SLACK_OPERATOR_USER_IDS fail-closed.
- [ ] Security tests cover tampering, replay, expiry, and unauthorized-user approval attempts under task ci.
