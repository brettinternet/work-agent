---
id: SDB-50
title: Run approved project tasks in a command sandbox
status: draft
priority: low
labels: [security, architecture]
created: 2026-12-07T16:18:17Z
updated: 2026-12-14T16:54:58Z
---

Fixed Git and host-inspection operations (`src/brokered-commands.ts`) answer questions but cannot run the repository's own checks. The agent should be able to validate work through operator-approved project entrypoints without receiving a general shell, arbitrary executable selection, or access to service credentials.

Scope:

- Add an explicit configuration allowlist of project task names (e.g. `WORK_AGENT_ALLOWED_TASKS` alongside `WORK_AGENT_COMMAND_MODE=brokered`), initially supporting exact Task targets such as `check`, `test`, and `lint`; do not accept free-form arguments, environment assignments, shell operators, or executable paths.
- Reuse `src/brokered-runner.ts` (process-group termination, bounded output capture, deadline handling) and `src/seatbelt.ts` to execute each target in a separate macOS Seatbelt child process with no inherited service environment, no backend/session home access, no network by default, and a dedicated temporary `HOME`/`TMPDIR`.
- In `read-only` mode (`WORK_AGENT_MODE=read-only`), deny workspace writes and document that tasks requiring build artifacts or caches may fail. In `read-write` mode, permit non-sensitive workspace writes while continuing to deny `.git`, credentials, keys, and out-of-workspace paths (`src/sensitive-paths.ts`).
- Register the task-runner tool on `pi-durable` (`src/durable-backend.ts`) in a dedicated lazy tool group in `src/tool-groups.ts` only when at least one approved target is configured, and surface effective targets in `src/doctor.ts`.
- Treat project task definitions and everything they launch as untrusted code. The process sandbox, not command spelling or prompt instructions, is the security boundary; fail readiness when the required macOS sandbox is unavailable rather than silently broadening access.

Affected files: `src/brokered-tasks.ts`, `src/brokered-runner.ts`, `src/seatbelt.ts`, `src/config.ts`, `src/durable-backend.ts`, `src/tool-groups.ts`, `src/doctor.ts`, `.env.example`, `test/brokered-tasks.test.ts`, `README.md`.

## Acceptance criteria

- [ ] Configuration and doctor output show the effective approved targets and reject malformed, duplicate, or unsupported entries.
- [ ] Integration tests demonstrate an approved target succeeding and an unapproved target being rejected before process creation.
- [ ] macOS security tests prove that task code cannot read service/backend credentials, sensitive workspace paths, or outside files; cannot use the network; and cannot write the workspace in read-only mode.
- [ ] Timeout, cancellation, output-flood, symlink, subprocess, and attempted environment-leak tests pass, and logs contain no command output or secrets.
- [ ] README explains the trust model, read-only limitations, and how to enable the smallest useful target set.
