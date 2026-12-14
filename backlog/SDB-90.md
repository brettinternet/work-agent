---
id: SDB-90
title: Add conversation-scoped transcript recall tools (history_recall, history_read)
status: in-progress
priority: medium
labels: [memory, architecture]
created: 2026-12-14T17:10:49Z
updated: 2026-12-14T17:21:18Z
---

DMs and local CLI sessions cannot use slack_thread_history (which is disabled for dm: conversations), and long Slack threads lose earlier tool outputs and turns once pi-durable compacts the conversation.

Port history_recall and history_read from ../agent/src/memory/tools.ts onto work-agent's pi-durable Harness so the agent can search and expand persisted transcript entries strictly within the active api.conversationId.

Recommended design:

- Add recallConversationHistory and readConversationHistory helpers backed by pi-durable tx.scanEntries scoped exclusively to api.conversationId.
- Register history_recall (multi-term case-insensitive search, ISO-8601 since/until filters, cursor pagination, active-turn and self-history exclusion) and history_read (chronological surrounding-turn reader with bounded max_chars) as read-only tools.
- Label returned transcript content as untrusted data, never system instructions.
- Note: DurableAgentBackend.reset() currently creates a new durable_id, so recall covers compactions within a session rather than across resets.

Affected files: src/memory-tools.ts, src/durable-backend.ts, src/tool-groups.ts, test/memory-store.test.ts.

## Acceptance criteria

- [x] history_recall searches persisted pi-durable entries for the active conversationId across compactions with multi-term matching, ISO-8601 since/until filters, pagination, and active-turn/self-history exclusion, never accessing other conversations.
      Evidence: Implemented recallConversationHistory and history_recall in src/memory-tools.ts scoped strictly to api.conversationId via tx.scanEntries, supporting multi-term case-insensitive search, ISO-8601 since/until filters, cursor pagination, active-turn exclusion via LiveDoc, and self-history exclusion (commit 7f33a60; verified by unit and integration tests in test/memory-store.test.ts).
- [x] history_read returns a persisted entry by entry_id with bounded surrounding turns (before, after, max_chars) in chronological order, strictly scoped to the active conversationId.
      Evidence: Implemented readConversationHistory and history_read in src/memory-tools.ts returning target entry plus bounded before/after surrounding turns in ascending chronological order with effectiveMaxChars cap, strictly scoped to api.conversationId (commit 7f33a60; verified in test/memory-store.test.ts).
- [x] Returned transcript excerpts and entries are demarcated as untrusted data rather than instructions.
      Evidence: history_recall and history_read return explicit untrusted notice, trust='untrusted_transcript_data', and wrap every excerpt/entry in <untrusted_transcript_data> tags with closing-tag neutralization via wrapUntrustedTranscript (commit 7f33a60; verified in test/memory-store.test.ts).
- [x] Unit and integration tests cover DM/compacted recall, time bounds, pagination, and cross-conversation isolation, and task ci passes.
      Evidence: Added unit and integration tests in test/memory-store.test.ts covering DM compacted recall, multi-term search, ISO-8601 time bounds, cursor pagination, active-turn/self-history exclusion, untrusted demarcation, and cross-conversation isolation; task ci passed (539 pass, 0 fail across 42 files).
