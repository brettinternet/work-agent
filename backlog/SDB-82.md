---
id: SDB-82
title: Add one-way operator escalation bridge to Tell and personal agent Inbox
status: in-progress
priority: high
labels: [integration, ops]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T18:47:51Z
---

work-agent runs on the work host for coworkers in Slack while personal notifications and triage happen through Tell and the personal agent (../agent). Bridging important work-agent events (service errors, automation hits, urgent coworker requests, future Tier-2 approval prompts) directly to the operator without polluting Slack channels closes the loop cleanly.

Adapt the TellNotifier (../agent/src/channels/tell.ts) and Agent Inbox client contract (../agent/src/inbox/server.ts POST /v1/events) with a strict one-way security boundary:

Recommended design:

- Add src/escalation.ts providing an OperatorNotifier abstraction with two independent, opt-in transports:
    1. Tell CLI transport: invokes tell notify --level <level> --title <title> - via argv-only spawn with stdin body (1000-char cap, 10s timeout), respecting Tell's desktop/Pushover cascade.
    2. Personal agent Inbox transport: sends signed/authenticated JSON events to POST /v1/events (WORK_AGENT_INBOX_URL + WORK_AGENT_INBOX_TOKEN_FILE outside WORK_AGENT_CWD) with kind, summary, details, urgency, and deterministic idempotencyKey.
- Security boundary: strictly one-way outbound. Never pull personal-agent responses, personal memory, or private Tell state back into Slack threads or coworker-visible tool outputs. Redact secrets before emission and apply per-category rate limits so a noisy coworker cannot alert-flood the operator.
- Expose an optional escalate_to_operator tool (rate-limited, bounded summary) and hook service-level failure/automation notifications into the same notifier.
- Validate config in src/config.ts and surface reachability/misconfiguration checks in src/doctor.ts.

Affected files: src/escalation.ts, src/config.ts, src/application.ts, src/doctor.ts, .env.example, test/escalation.test.ts, README.md.

## Acceptance criteria

- [ ] Tell transport sends bounded notifications via argv-only exec with stdin payload and degrades cleanly when tell is absent or disabled.
- [ ] Inbox transport loads bearer token from an operator-owned file outside WORK_AGENT_CWD, enforces HTTPS or loopback/Tailscale endpoints, sends idempotencyKey, and enforces timeout and body size caps.
- [ ] Per-category rate limiting and secret redaction prevent coworker-triggered alert floods or token leakage, and no inbound personal data is returned to Slack.
- [ ] Config validation, doctor checks, and unit tests pass under task ci.
