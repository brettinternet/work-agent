---
id: SDB-99
title: Allow uploading workspace images, diagrams, and generated text artifacts back to Slack
status: in-progress
priority: medium
labels: [multimedia, slack, security]
created: 2026-12-16T18:27:29Z
updated: 2026-12-16T18:42:55Z
---

Outbound Slack multimedia is currently limited to 4 fixed chart templates in slack_send_visual (bar, line, timeline, stats in src/visuals.ts). The agent cannot upload existing workspace images (e.g. screenshots or docs diagrams), rendered SVG/Mermaid diagrams, or generated text/CSV/Markdown reports back to the active Slack thread or DM.

Recommended design:

1. Outbound attachment contract (src/agent.ts, src/slack-transport.ts, src/slack-request.ts, src/slack.ts):
    - Add a conversation-scoped upload callback on AgentConversationContext (matching sendVisual) locked to the active channel/threadTs with a bounded per-request upload cap and sanitized filename/caption handling.
    - Keep AgentBackend decoupled from Slack upload APIs.

2. Outbound file & workspace image tools (src/visuals.ts or new src/slack-upload-tool.ts, src/durable-backend.ts, src/tool-groups.ts):
    - Allow uploading a workspace image by relative path only after enforcing workspace-policy.ts, sensitive-paths.ts, symlink/O_NOFOLLOW containment, file size cap, and validateImageSignature().
    - Allow uploading bounded generated text artifacts (Markdown, CSV, JSON, plain text) and/or rendered diagram PNGs (rendered via @resvg/resvg-js with external resource loading disabled).
    - Enforce secret redaction checks on generated text uploads and reject sensitive paths fail-closed.

Affected files: src/agent.ts, src/slack-transport.ts, src/slack-request.ts, src/slack.ts, src/visuals.ts, src/durable-backend.ts, src/tool-groups.ts, README.md, test/visuals.test.ts, test/slack.test.ts, test/durable-backend.test.ts.

## Acceptance criteria

- [x] AgentConversationContext exposes a conversation-scoped outbound file/image upload callback locked to the active Slack thread or DM with per-request upload and byte caps.
      Evidence: AgentConversationContext.uploadFile added in src/agent.ts; buildSlackRequestContext in src/slack-transport.ts locks routing to active (channel, threadTs) and enforces MAX_OUTBOUND_FILES_PER_REQUEST=3, MAX_OUTBOUND_FILE_BYTES=10MiB, and MAX_OUTBOUND_TOTAL_BYTES_PER_REQUEST=15MiB; uploadSlackFile wired in src/slack-delivery.ts, src/slack-request.ts, and src/slack.ts.
- [x] Workspace image uploads enforce workspace-policy.ts, sensitive-paths.ts, O_NOFOLLOW/symlink containment, and magic-byte validation fail-closed before uploading.
      Evidence: readWorkspaceImageForUpload in src/slack-upload-tool.ts rejects non-relative/traversal paths, enforces isPathInWorkspace, isSensitiveWorkspacePath, isSensitiveRelativePath, intermediate symlink lstat checks, O_NOFOLLOW open, canonical realpath re-validation, 10MiB cap, and validateImageSignature() fail-closed.
- [x] Generated text/CSV/Markdown uploads enforce size limits, filename sanitization, and secret redaction, and any diagram rendering disables external network/file fetches.
      Evidence: prepareGeneratedTextUpload enforces 512KiB cap, sanitizeOutboundFilename, and redactSecrets; renderDiagramSvgToPng rejects DOCTYPE/ENTITY, script/foreignObject/image, event handlers, @import, non-fragment href/url(), and non-empty Resvg.imagesToResolve() before rendering via @resvg/resvg-js.
- [x] Unit and integration tests cover routing lock, per-request limits, sensitive-path/symlink rejection, secret redaction, and upload failure fallback, and task ci passes.
      Evidence: Added unit and DurableAgentBackend integration tests in test/visuals.test.ts and updated test/slack.test.ts covering routing lock, per-request count/byte limits, sensitive-path/symlink rejection, secret redaction, SVG external fetch blocking, and upload failure fallback; task ci passed (578/578 tests).
