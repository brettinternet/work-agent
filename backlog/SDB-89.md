---
id: SDB-89
title: Add content-based secret redaction to workspace tool output
status: draft
priority: low
labels: [security]
related: [SDB-86]
created: 2026-12-14T16:54:06Z
updated: 2026-12-14T16:54:33Z
---

`src/workspace-policy.ts` currently blocks sensitive workspace files by path only (`src/sensitive-paths.ts`). A secret pasted into a normal source file, fixture, or log inside the workspace can still flow through `read`/`grep` tool output to the model and Slack.

Scope:

- Reuse the shared token-redaction helper (`src/secret-redaction.ts`) introduced alongside SDB-86 (covering Slack `xox*`, `Bearer`, `sk-*`, `sk-ant-*`, GitHub `ghp_`/`gho_`/`github_pat_*`, and private-key headers).
- Apply content-based redaction inside `workspacePolicy`'s `afterTool` hook in `src/workspace-policy.ts` so matched secrets are replaced before tool output reaches the model.
- Keep false positives low on ordinary code, hashes, and test fixtures; preserve existing path-based blocking unchanged.

Affected files: `src/secret-redaction.ts`, `src/workspace-policy.ts`, `test/workspace-policy.test.ts`.

## Acceptance criteria

- [ ] workspacePolicy afterTool redacts common token patterns and private-key blocks from text tool output before returning to the model.
- [ ] Existing path-based sensitive-file blocking remains enforced and ordinary non-secret code/hashes are not corrupted.
- [ ] Unit and security tests pass under task ci.
