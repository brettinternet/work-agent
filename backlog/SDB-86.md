---
id: SDB-86
title: Add operator-only redacted agent_logs tool and opt-in SSRF-safe web_fetch
status: draft
priority: low
labels: [security, ops]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-13T18:41:19Z
---

Two focused utility tools from ../agent (src/logs.ts and src/web/tools.ts) useful for self-diagnosis and reading pasted documentation links in Slack, registered via pi-durable defineTool (SDB-88) and kept strictly guarded:

1. Operator-only redacted agent_logs tool:

- Reads trailing bounded slices (max 32 KiB) of the service's launchd stdout/stderr log files using O_NOFOLLOW and canonical path checks inside the configured log directory.
- Redacts token patterns (Slack xox*, Bearer, sk-_, sk-ant-_, GitHub ghp_/gho_/github_pat_*) before returning output to the model.
- Restricted strictly to operator-authenticated requests (WORK_AGENT_OPERATOR_USER_IDS or local CLI/MCP); never exposed to coworkers.

2. Opt-in SSRF-safe web_fetch tool:

- Disabled by default (WORK_AGENT_WEB_FETCH_ENABLED=false) and optionally domain-allowlisted (WORK_AGENT_WEB_FETCH_ALLOWED_DOMAINS).
- Resolves DNS before connecting and blocks loopback, RFC1918, link-local/cloud-metadata (169.254.0.0/16), CGNAT/Tailscale (100.64.0.0/10), multicast, and IPv6 private/ULA addresses on both the initial request and every redirect hop (max 3 redirects, 256 KiB download cap, 20s timeout).
- Strips boilerplate/extracts readable text and wraps output inside untrusted external-content demarcation tags.

Affected files: src/agent-logs.ts, src/web-fetch.ts, src/config.ts, src/durable-backend.ts, src/doctor.ts, test/agent-logs.test.ts, test/web-fetch.test.ts, README.md.

## Acceptance criteria

- [ ] agent_logs rejects symlinks and paths outside the log directory, caps output at 32 KiB, redacts common token patterns, and refuses non-operator requesters.
- [ ] web_fetch stays disabled by default and blocks private, loopback, link-local, CGNAT/Tailscale, and IPv6-private targets across initial requests and redirect hops.
- [ ] web_fetch enforces response size/timeout caps and wraps fetched text in untrusted-content demarcation tags.
- [ ] Security and unit tests pass under task ci.
