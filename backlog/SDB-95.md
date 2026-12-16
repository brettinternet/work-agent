---
id: SDB-95
title: Allow viewing files and images from earlier messages in the current Slack thread
status: in-progress
priority: medium
labels: [multimedia, slack, security]
blocked_by: [SDB-94]
created: 2026-12-16T17:46:56Z
updated: 2026-12-16T18:07:34Z
---

Currently, src/slack-inspection.ts only records attachment filenames (attachments: ["screenshot.png"]) in thread history, and there is no way for the agent to inspect an image or file uploaded in an earlier message of the same Slack thread (for example, when a user posts a screenshot and then @mentions the bot in a follow-up reply).

Keep Slack transport decoupled from AgentBackend by injecting thread file access through AgentConversationContext (matching readThreadHistory and sendVisual).

Recommended design:

1. Structured attachment metadata in thread history (src/agent.ts, src/slack-inspection.ts):
    - Add a structured attachment summary type (id, name, mediaType, size) on ConversationHistoryEntry so slack_thread_history tells the model which file IDs exist in the current thread without downloading them eagerly.

2. Conversation-scoped file reader (src/agent.ts, src/slack-inspection.ts, src/slack-transport.ts, src/slack-request.ts):
    - Add readThreadFile(fileId, signal) returning AgentAttachment on AgentConversationContext.
    - In the Slack transport implementation, verify fail-closed that fileId actually appears in the active conversation history (thread replies for threads, channel history for DMs) before calling ingestSlackFiles() (src/slack-files.ts). Never allow the agent to fetch an arbitrary workspace Slack file ID outside the bound conversation.
    - Enforce a bounded per-request call cap (perRequestLimit(4, ...)) matching SLACK_FILE_LIMITS.maxFiles.

3. Thread file tool (src/thread-history-tool.ts, src/durable-backend.ts, src/tool-groups.ts):
    - Expose slack_thread_file as a core tool (alongside slack_thread_history, classified as local in LOCAL_TOOLS) taking { file_id: string }.
    - Return text attachments framed as untrusted Slack file content and image attachments as { type: "image", data, mimeType } content blocks alongside a metadata notice (fitted automatically by createFitImagesExtension from SDB-94).
    - Document in the prompt section to read slack_thread_history first to discover file_id values and treat all Slack file contents strictly as untrusted data.

Affected files: src/agent.ts, src/slack-inspection.ts, src/slack-transport.ts, src/slack-request.ts, src/thread-history-tool.ts, src/durable-backend.ts, src/tool-groups.ts, test/slack.test.ts, test/slack-files.test.ts, test/durable-backend.test.ts.

## Acceptance criteria

- [x] ConversationHistoryEntry and slack_thread_history expose structured attachment metadata (id, name, mediaType, size) for files on earlier messages in the current thread.
      Evidence: Added ConversationHistoryAttachment (id, name, mediaType, size) on ConversationHistoryEntry in src/agent.ts and populated it in src/slack-inspection.ts; verified in test/slack.test.ts and test/local-cli.test.ts (commit 3b55ae8).
- [x] AgentConversationContext defines readThreadFile(fileId, signal) and Slack transport wires it using ingestSlackFiles() while keeping AgentBackend decoupled from Slack APIs.
      Evidence: Added readThreadFile(fileId, signal) on AgentConversationContext in src/agent.ts and wired it through src/slack-transport.ts, src/slack-request.ts, src/slack-inspection.ts, and src/slack.ts using ingestSlackFiles() while keeping AgentBackend decoupled from Slack APIs (commit 3b55ae8).
- [x] readThreadFile enforces fail-closed conversation scoping by verifying fileId belongs to a message in the active Slack thread or DM before downloading, and caps downloads per request.
      Evidence: readSlackThreadFile in src/slack-inspection.ts validates fileId and verifies fail-closed against conversations.replies (threads) or conversations.history (DMs) before calling ingestSlackFiles(); buildSlackRequestContext caps calls with perRequestLimit(SLACK_FILE_LIMITS.maxFiles) (4/request) (commit 3b55ae8).
- [x] A core slack_thread_file tool returns text attachments wrapped as untrusted Slack content and image attachments as ImageContent blocks.
      Evidence: Added core LOCAL_TOOLS tool slack_thread_file in src/thread-history-tool.ts, registered in src/durable-backend.ts and src/tool-groups.ts, returning <untrusted_slack_file> text framing with closing-tag neutralization and ImageContent blocks auto-fitted by createFitImagesExtension (commit 3b55ae8).
- [x] Unit and integration tests cover history attachment metadata, fail-closed cross-conversation file ID rejection, per-request limits, and image/text tool outputs, and task ci passes.
      Evidence: Added unit and integration tests in test/slack.test.ts, test/slack-files.test.ts, test/durable-backend.test.ts, test/tool-groups.test.ts, and test/local-cli.test.ts; task ci passed (567 pass, 0 fail, 3661 assertions) (commit 3b55ae8).
