---
id: SDB-50
title: Run approved project tasks in a command sandbox
status: draft
priority: low
labels: [security, architecture]
created: 2026-12-07T16:18:17Z
updated: 2026-12-16T18:16:50Z
---

Fixed Git and host-inspection operations (src/brokered-commands.ts) answer questions but cannot run the repositorys own checks. The agent should be able to validate work through operator-approved project entrypoints without receiving a general shell, arbitrary executable selection, or access to service credentials.

Scope:

- Add an explicit configuration allowlist of project task names (e.g. WORK_AGENT_ALLOWED_TASKS alongside WORK_AGENT_COMMAND_MODE=brokered), initially supporting exact Task targets such as check, test, and lint; do not accept free-form arguments, environment assignments, shell operators, or executable paths.
- Extend src/brokered-runner.ts (process-group termination, bounded output capture, configurable task timeout separate from the 10s Git timeout, and per-run ephemeral HOME/TMPDIR/XDG_CACHE_HOME cleaned up on exit) and add a dedicated taskSeatbeltProfile in src/seatbelt.ts (separate from gitSeatbeltProfile).
- Allow read-only execution of resolved toolchain paths (such as task, mise tool installs, and Homebrew/system binaries) inside taskSeatbeltProfile while strictly denying network access, inherited service environment, service/backend state dirs, host $HOME credentials, and sensitive workspace paths (src/sensitive-paths.ts).
- In read-only mode (WORK_AGENT_MODE=read-only), deny workspace writes and document that tasks requiring build artifacts or caches inside the workspace may fail. In read-write mode, permit non-sensitive workspace writes while continuing to deny .git, credentials, keys, and out-of-workspace paths.
- Register the task-runner tool on pi-durable (src/durable-backend.ts) in a dedicated lazy tool group in src/tool-groups.ts only when at least one approved target is configured, and surface effective targets in src/doctor.ts.
- Treat project task definitions and everything they launch as untrusted code. The process sandbox, not command spelling or prompt instructions, is the security boundary; fail closed on non-macOS hosts or when /usr/bin/sandbox-exec is unavailable rather than silently running unsandboxed.

Keep in draft unless on-demand repo check/test execution from Slack is actively needed (especially while WORK_AGENT_MODE is read-only), as maintaining a macOS Seatbelt profile across mise/Homebrew toolchains carries ongoing maintenance cost.

Affected files: src/brokered-tasks.ts, src/brokered-runner.ts, src/seatbelt.ts, src/config.ts, src/durable-backend.ts, src/tool-groups.ts, src/doctor.ts, .env.example, test/brokered-tasks.test.ts, README.md.

## Acceptance criteria

- [ ] Configuration and doctor output show the effective approved targets, reject malformed/duplicate/unsupported entries, and fail closed when macOS sandbox-exec is unavailable.
- [ ] Integration tests demonstrate an approved target succeeding and an unapproved target being rejected before process creation.
- [ ] macOS security tests prove that task code cannot read service/backend credentials, sensitive workspace paths, or outside files; cannot use the network; and cannot write the workspace in read-only mode.
- [ ] Timeout, cancellation, output-flood, symlink, subprocess, and attempted environment-leak tests pass, and logs contain no command output or secrets.
- [ ] README explains the trust model, read-only limitations, and how to enable the smallest useful target set.
