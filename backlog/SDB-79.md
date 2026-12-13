---
id: SDB-79
title: Add Noon watchdog and Tell downtime alerting for the LaunchAgent
status: in-progress
priority: high
labels: [ops, reliability]
created: 2026-12-13T17:35:04Z
updated: 2026-12-13T18:47:50Z
---

work-agent already ships noon.yaml and a full-lifecycle macOS LaunchAgent (scripts/service.ts), but a wedged or stopped com.workagent.agent service fails silently until someone notices Slack is not answering.

Adapt the watchdog pattern from ../agent (scripts/watchdog.ts, scripts/healthcheck-ping.ts, and noon.yaml):

Recommended design:

- Add scripts/watchdog.ts: exit 78 (Noon noop) on non-macOS hosts or when ~/Library/LaunchAgents/com.workagent.agent.plist is not installed so dev clones never page; verify launchctl print gui/<uid>/com.workagent.agent reports state = running; optionally probe /readyz when WORK_AGENT_HEALTH_PORT is configured so a live-but-wedged process is also caught.
- When unhealthy, send a high-priority alert via tell notify --level high --title "Work Agent down" - (piped over stdin, argv-only, graceful stderr fallback if tell is absent) and exit 1.
- Add scripts/healthcheck-ping.ts (silent noop when no Healthchecks URL is configured) and wire on_success, on_noop, and on_failure hooks in noon.yaml.
- Keep existing Monday-Thursday hum up/down jobs intact; only run LaunchAgent alerting when the LaunchAgent plist is installed.

Affected files: scripts/watchdog.ts, scripts/healthcheck-ping.ts, scripts/service.ts, noon.yaml, Taskfile.dist.yaml, test/watchdog.test.ts, README.md.

## Acceptance criteria

- [ ] scripts/watchdog.ts checks launchctl state for com.workagent.agent (and optional /readyz probe), exits 78 when healthy or when the LaunchAgent plist is absent, and exits 1 after sending a high-priority Tell alert when down.
- [ ] noon.yaml includes a 5-minute watchdog job using noop_exit_code: 78 and optional scripts/healthcheck-ping.ts hooks (silent noop when unconfigured).
- [ ] Taskfile.dist.yaml exposes task healthcheck:ping and task watchdog:check, and unit tests cover healthy, uninstalled, down, and missing-tell cases.
- [ ] README.md documents watchdog and Healthchecks setup, and task ci passes.
