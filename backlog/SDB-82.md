---
id: SDB-82
title: Add one-way operator escalation bridge to Tell and personal agent Inbox
status: done
priority: high
labels: [integration, ops]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T19:01:29Z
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

- [x] Tell transport sends bounded notifications via argv-only exec with stdin payload and degrades cleanly when tell is absent or disabled.
      Evidence: TellTransport in src/escalation.ts invokes tell notify --level <level> --title <title> - via argv-only spawn (shell: false) with 1000-char stdin cap, 100-char title cap, 10s timeout, sanitized env, and degrades cleanly when disabled/absent/non-zero; verified by test/escalation.test.ts.
- [x] Inbox transport loads bearer token from an operator-owned file outside WORK_AGENT_CWD, enforces HTTPS or loopback/Tailscale endpoints, sends idempotencyKey, and enforces timeout and body size caps.
      Evidence: InboxTransport and validateInboxUrl/validateInboxTokenFile in src/escalation.ts load bearer token from an operator-owned 0600 file outside WORK_AGENT_CWD, enforce HTTPS or loopback/Tailscale HTTP endpoints (127.0.0.0/8, localhost, ::1, 100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net) with redirect:error, send deterministic idempotency_key to POST /v1/events, and enforce 10s timeout and 16 KiB UTF-8 body + 4 KiB response caps; verified by test/escalation.test.ts.
- [x] Per-category rate limiting and secret redaction prevent coworker-triggered alert floods or token leakage, and no inbound personal data is returned to Slack.
      Evidence: CategoryRateLimiter and redactSecrets in src/escalation.ts enforce per-category sliding-window rate limits and redact Slack/GitHub/API/AWS/Bearer/PEM/URL-auth/generic secrets plus the Inbox bearer token before emission; escalate_to_operator tool and Slack context cap at 1/request and return strictly {notified:true}|{notified:false,reason} with zero inbound personal data; verified by test/escalation.test.ts.
- [x] Config validation, doctor checks, and unit tests pass under task ci.
      Evidence: Config validation in src/config.ts, doctor readiness/reachability checks in src/doctor.ts, .env.example/README.md docs, and 538 tests across 37 files (including 12 new tests in test/escalation.test.ts) all pass under task ci and task check:staged (commit 67e138d).
