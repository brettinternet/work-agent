---
id: SDB-86
title: Add operator-only redacted agent_logs tool and opt-in SSRF-safe web_fetch
status: in-progress
priority: low
labels: [security, ops]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-14T16:58:20Z
---

Two focused utility tools for operator self-diagnosis and reading pasted documentation links in Slack, registered via `pi-durable` `defineTool` and exposed through `src/tool-groups.ts`:

1. Operator-only redacted `agent_logs` tool:

- Reads trailing bounded slices (max 32 KiB) of service log files using `O_NOFOLLOW` and canonical path checks inside the configured log directory.
- Defaults to `defaultLogDirectory()` (`~/Library/Logs/work-agent`, reading `launchd.out.log`/`launchd.err.log` from `scripts/service.ts`), with an optional `WORK_AGENT_LOG_DIR` override (absolute path outside `WORK_AGENT_CWD`) for non-launchd supervisors such as `hum`; fails gracefully if the log directory or files are absent.
- Extracts a reusable token-redaction helper (`src/secret-redaction.ts`) that redacts common token patterns (Slack `xox*`, `Bearer`, `sk-*`, `sk-ant-*`, GitHub `ghp_`/`gho_`/`github_pat_*`) before returning output to the model.
- Restricted strictly to operator-authenticated requests (`SLACK_OPERATOR_USER_IDS` via `config.operatorUserIds`, or `LOCAL_OPERATOR_ID` from local CLI/MCP, matching `createMemoryExtension` in `src/durable-backend.ts`); never callable by or exposed to non-operator coworkers.

2. Opt-in SSRF-safe `web_fetch` tool:

- Disabled by default (`WORK_AGENT_WEB_FETCH_ENABLED=false`) and optionally domain-allowlisted (`WORK_AGENT_WEB_FETCH_ALLOWED_DOMAINS`).
- Registered only when enabled, placed in a lazy tool group in `src/tool-groups.ts`.
- Resolves DNS before connecting and blocks loopback, RFC1918, link-local/cloud-metadata (`169.254.0.0/16`), CGNAT/Tailscale (`100.64.0.0/10`), multicast, and IPv6 private/ULA addresses on both the initial request and every redirect hop (max 3 redirects, 256 KiB download cap, 20s timeout).
- Strips boilerplate/extracts readable text and wraps output inside untrusted external-content demarcation tags.

Affected files: `src/secret-redaction.ts`, `src/agent-logs.ts`, `src/web-fetch.ts`, `src/config.ts`, `src/durable-backend.ts`, `src/tool-groups.ts`, `src/doctor.ts`, `.env.example`, `test/agent-logs.test.ts`, `test/web-fetch.test.ts`, `README.md`.

## Acceptance criteria

- [ ] agent_logs rejects symlinks and paths outside the configured log directory (default launchd log dir or WORK_AGENT_LOG_DIR), caps output at 32 KiB, redacts common token patterns via a shared helper, and refuses non-operator requesters (outside SLACK_OPERATOR_USER_IDS / LOCAL_OPERATOR_ID).
- [ ] web_fetch stays disabled by default and blocks private, loopback, link-local, CGNAT/Tailscale, and IPv6-private targets across initial requests and redirect hops.
- [ ] web_fetch enforces response size/timeout caps and wraps fetched text in untrusted-content demarcation tags.
- [ ] Both tools integrate with lazy tool groups in src/tool-groups.ts (web_fetch registered only when enabled; agent_logs hidden from or rejected for non-operators).
- [ ] Security and unit tests pass under task ci.
