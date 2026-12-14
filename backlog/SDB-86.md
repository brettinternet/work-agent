---
id: SDB-86
title: Add operator-only redacted agent_logs tool and opt-in SSRF-safe web_fetch
status: done
priority: low
labels: [security, ops]
blocked_by: [SDB-88]
created: 2026-12-13T17:36:25Z
updated: 2026-12-14T17:08:19Z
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

- [x] agent_logs rejects symlinks and paths outside the configured log directory (default launchd log dir or WORK_AGENT_LOG_DIR), caps output at 32 KiB, redacts common token patterns via a shared helper, and refuses non-operator requesters (outside SLACK_OPERATOR_USER_IDS / LOCAL_OPERATOR_ID).
      Evidence: src/agent-logs.ts uses O_NOFOLLOW + canonical realpath checks in defaultLogDirectory()/WORK_AGENT_LOG_DIR, caps output at 32 KiB, redacts tokens via src/secret-redaction.ts, and refuses non-operators; verified by test/agent-logs.test.ts.
- [x] web_fetch stays disabled by default and blocks private, loopback, link-local, CGNAT/Tailscale, and IPv6-private targets across initial requests and redirect hops.
      Evidence: src/web-fetch.ts defaults WORK_AGENT_WEB_FETCH_ENABLED=false, resolves DNS with pinned socket lookup, and blocks loopback, RFC1918, link-local/metadata, CGNAT/Tailscale, multicast, and IPv6-private addresses on initial requests and redirect hops (max 3); verified by test/web-fetch.test.ts.
- [x] web_fetch enforces response size/timeout caps and wraps fetched text in untrusted-content demarcation tags.
      Evidence: src/web-fetch.ts enforces 256 KiB download cap (Content-Length + streaming abort) and 20s timeout, extracts readable HTML text, and wraps output in <untrusted_web_content> tags neutralizing closing tags; verified by test/web-fetch.test.ts.
- [x] Both tools integrate with lazy tool groups in src/tool-groups.ts (web_fetch registered only when enabled; agent_logs hidden from or rejected for non-operators).
      Evidence: src/tool-groups.ts adds lazy groups ops (operatorOnly: true, hidden/rejected for non-operators in enable_tools) and web (registered only when WORK_AGENT_WEB_FETCH_ENABLED=true); verified by test/agent-logs.test.ts, test/web-fetch.test.ts, and test/tool-groups.test.ts.
- [x] Security and unit tests pass under task ci.
      Evidence: task ci passed (betterleaks, biome, shellcheck, prettier, tsc --noEmit, 536 tests across 42 files, 0 failures) and merged to main at ffa1568.

## Summary

Implemented operator-only redacted agent_logs (ops lazy group), shared src/secret-redaction.ts helper, and opt-in SSRF-safe web_fetch (web lazy group) with config/doctor/README/.env.example updates and security/unit tests. Verified with task ci (536/536 passing) and merged to main (eff4cce, merge ffa1568).
