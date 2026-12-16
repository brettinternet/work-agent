---
id: SDB-89
title: Add content-based secret redaction to workspace tool output
status: in-progress
priority: low
labels: [security]
related: [SDB-86]
created: 2026-12-14T16:54:06Z
updated: 2026-12-16T18:32:51Z
---

src/workspace-policy.ts currently blocks sensitive workspace files by path only (src/sensitive-paths.ts) and filters grep/find/ls output by path via filterSensitiveToolOutput. A secret pasted into an ordinary source file, fixture, or log inside the workspace can still flow through read, grep, or edit (unified diff) text output to the model and Slack.

Scope:

- Split src/secret-redaction.ts (shipped in SDB-86) into high-confidence structured secret patterns (PEM private-key blocks, Slack xox*/xapp-_, GitHub gh[pousr]*/github_pat*_, OpenAI/Anthropic sk-_/sk-ant-_, Linear lin_api__, AWS AKIA_, HTTP(S) URL userinfo credentials, and Bearer tokens) versus full log/payload redaction (redactSecrets, unchanged for src/agent-logs.ts and src/escalation.ts, which also redacts generic key=value / password / token assignments that would otherwise corrupt ordinary source code such as token: Type.String() or password: config.dbPassword).
- Apply structured secret redaction inside workspacePolicy afterTool in src/workspace-policy.ts to text output blocks from read, grep, and edit, while leaving image blocks, find/ls path filtering, and existing path-based sensitive-file blocking unchanged.
- Verify low false positives on ordinary TypeScript/JSON code, git SHAs/hashes, and test fixtures.

Affected files: src/secret-redaction.ts, src/workspace-policy.ts, test/workspace-policy.test.ts.

## Acceptance criteria

- [ ] workspacePolicy afterTool redacts high-confidence structured token patterns and private-key blocks from text output of read, grep, and edit before returning to the model, leaving image blocks untouched.
- [ ] Existing path-based sensitive-file blocking and full log/escalation redaction (agent_logs, escalation) remain unchanged, and ordinary source code (including token:/password: fields and git SHAs) is not corrupted.
- [ ] Unit and security tests pass under task ci.
