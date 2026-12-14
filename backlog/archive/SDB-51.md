---
id: SDB-51
title: Offer an explicitly enabled arbitrary shell in stronger isolation
status: draft
blocked_by: [SDB-50]
created: 2026-12-07T16:18:27Z
updated: 2026-12-07T16:18:42Z
---

Some diagnosis and maintenance cannot be anticipated as fixed operations or Task targets. Arbitrary shell access is useful, but Seatbelt around the long-lived backend process is insufficient because that process must read model credentials and currently has broad network, process, sysctl, and Mach permissions.

Depends on SDB-050, including its command runner, lifecycle limits, credential isolation, and macOS security tests.

Scope:

- Add a separate, opt-in command mode for arbitrary shell execution. Keep it off by default and distinct from `SLACK_AGENT_MODE`; enabling file edits must not implicitly enable a shell.
- Launch every shell request through a short-lived broker-owned sandbox that cannot read any Pi, Codex, Claude, SlackDeskBot, shell-profile, keychain, SSH, cloud, package-manager, or service-environment credentials.
- Use a fixed shell executable with a minimal environment and working directory. Deny network and host-control interfaces by default; enumerate only the Mach services, sysctls, devices, executable roots, and temporary paths proven necessary.
- Allow `.git` data reads needed for inspection but deny `.git` writes. Continue blocking sensitive workspace paths. Read-write mode may permit other workspace writes with the existing single-writer guarantee and an explicit warning that arbitrary commands can delete or corrupt workspace files.
- Bound wall time, captured output, subprocess count where enforceable, open files, CPU, memory, and temporary storage. Cancellation and service shutdown must kill the complete process tree.
- Determine whether operator-only authorization or per-request Slack approval is required before implementation. Do not rely on prompt instructions or a denylist of dangerous command text.
- Evaluate a disposable VM boundary using Apple's Virtualization framework or Lima. If Seatbelt cannot reliably constrain IPC, denial-of-service, and host side effects, ship the VM design instead of claiming host-shell safety.

## Acceptance criteria

- [ ] A written threat model identifies protected assets, allowed effects, residual host-kernel/availability risks, and the reason the selected isolation boundary is sufficient.
- [ ] Adversarial macOS tests cover credential reads, .git writes, out-of-workspace paths, symlinks, network access, process inspection/signaling, Mach/launchd/AppleScript host control, fork/output bombs, timeouts, and cancellation.
- [ ] The model can run normal pipelines and local developer commands within the documented boundary, while every tested escape and host-control attempt fails independently of backend-native policy.
- [ ] Doctor fails closed when the required sandbox is unavailable. README labels arbitrary shell as high trust and documents recovery expectations for workspace damage.
