---
id: SDB-92
title: Add dedicated Slack channel mode with generous thread routing and catch-up
status: in-progress
priority: medium
labels: [slack, product, ux]
created: 2026-12-14T17:34:07Z
updated: 2026-12-14T17:45:43Z
---

In a dedicated channel where the bot is the primary participant (for example #brett-work-agent), requiring @bot on every top-level prompt and applying the conservative shared-channel REQUEST allowlist adds unnecessary friction. slack-app-manifest.yaml already subscribes to message.channels and message.groups and grants the required history/write scopes, so no Slack app manifest change is needed.

Keep all channel-routing changes strictly inside configuration and the Slack transport layer (AgentBackend remains decoupled from Slack channel types).

Recommended design:

1. Configuration and doctor (src/config.ts, .env.example, src/application.ts, src/doctor.ts):
    - Add optional SLACK_DEDICATED_CHANNEL_IDS (comma-separated Slack channel IDs matching /^[CG][A-Z0-9]+$/, default empty set). Use immutable IDs rather than mutable channel names so renames cannot break routing.
    - Pass dedicatedChannelIds: ReadonlySet<string> into SlackAgent and SlackCatchUp.
    - In src/doctor.ts, when dedicatedChannelIds.size > 0, verify against users.conversations that the bot is a member of each configured channel and report missing channels clearly.

2. Generous opt-out intent filter (src/messages.ts):
    - Add dedicatedChannelIntent(text, botUserId, awaitingReply, isTopLevelOrOwner) (or dedicated mode on channelThreadIntent) flipping from opt-in allowlist to opt-out blocklist:
        - Always respond on explicit @bot mentions, laptop: prefix, Slack commands (!help, !status, !reset, !cancel, cancel), or pending answers to a bot question (awaitingReply).
        - Skip messages clearly not meant for the bot:
            - NO_REPLY (no reply needed, no need to reply, etc.)
            - Human sidebar opt-out prefixes: leading // or (fyi) / fyi: (case-insensitive)
            - ACKNOWLEDGEMENT (thanks, got it, ok, sounds good, etc.)
            - HUMAN_ADDRESSEE (starts with <@U...> without also mentioning <@botUserId>)
            - Emoji-only or trivial reaction chatter (only :emoji: shortcodes, +1, lol, nice, same, yep, yup, nope, punctuation/whitespace)
        - Hybrid non-owner thread guard: Top-level messages and replies from the thread owner (or threads with no recorded owner) respond by default to anything not skipped above (including file-only uploads with empty text). Replies in an existing thread from a different allowed user respond when the message contains ?, matches REQUEST, includes files, or is an explicit @bot / laptop: / command / awaitingReply — preventing the bot from interrupting coworker-to-coworker sidebars inside another user thread.

3. Ingress and threading (src/slack.ts, src/slack-transport.ts):
    - Add dedicatedChannel?: boolean on InboundSlackMessage.
    - In registerMessageHandler(), when dedicatedChannelIds.has(event.channel):
        - Allow top-level messages (!event.thread_ts) without @bot and set threadTs = event.thread_ts ?? event.ts so each top-level post starts its own isolated C123:ts thread and Pi session.
        - Allow thread replies in dedicated channels without requiring a prior ownsChannelThread() hit; call rememberOwnedChannelThread(id) and set the thread owner on top-level messages or explicit @bot/laptop: rejoins.
        - Route thread_broadcast replies to event.thread_ts without spawning a new thread.
        - Keep unauthorized users silent on non-mention messages in dedicated channels (still deny on explicit @bot via app_mention).
        - Rely on acceptEvent() (event:${eventId} + message:${channel}:${clientMessageId ?? messageTs}) to deduplicate when someone explicitly @bot-mentions in a dedicated channel (which emits both app_mention and message).
        - Mark dedicatedChannel: true on app_mention events inside dedicated channels as well.

4. Dedicated-channel prompt framing and reply budget (src/messages.ts, src/slack-request.ts, src/slack-delivery.ts):
    - Add DEDICATED_CHANNEL_REPLY_LIMIT = 2_500 and DEDICATED_CHANNEL_REPLY_GUIDANCE (<slack-delivery> framing telling the agent it is the primary host of this dedicated channel rather than a guest in a shared channel, while still summarizing out-of-band and attaching full-response.md via planChannelReply when output exceeds 2,500 chars).
    - Keep HELP_MESSAGE concise and mention dedicated-channel skip conventions (//, fyi:, @person, or no reply needed).

5. Catch-up parity and first-enable watermark (src/slack-catch-up.ts, src/slack-catch-up-store.ts, src/storage/app-db.ts):
    - Evaluate missed top-level and thread messages in dedicated channels using the dedicated-channel intent rule instead of requiring <@botUserId>.
    - Prioritize dedicated channels ahead of generic channels in uniqueTargets sorting (DM -> owned threads / dedicated channels -> other channels) so workspaces with >25 channels do not starve dedicated channels under maxHistoryRequests.
    - Persist a per-channel dedicated_since watermark in app.sqlite (via an APP_MIGRATIONS migration and SlackCatchUpStore) the first time a dedicated channel ID is observed, and clamp oldestAt for that channel to Math.max(oldestAt, dedicatedSince) so enabling SLACK_DEDICATED_CHANNEL_IDS on an already-active channel never backfills pre-enable messages.

Affected files: src/config.ts, src/application.ts, src/doctor.ts, src/messages.ts, src/slack.ts, src/slack-transport.ts, src/slack-request.ts, src/slack-delivery.ts, src/slack-catch-up.ts, src/slack-catch-up-store.ts, src/storage/app-db.ts, .env.example, README.md, test/config.test.ts, test/messages.test.ts, test/slack.test.ts, test/doctor.test.ts.

## Acceptance criteria

- [x] SLACK_DEDICATED_CHANNEL_IDS is parsed and validated as C/G channel IDs in src/config.ts, documented in .env.example and README.md, and verified for bot membership in src/doctor.ts.
      Evidence: Parsed and validated SLACK_DEDICATED_CHANNEL_IDS (/^[CG][A-Z0-9]+$/) in src/config.ts, documented in .env.example and README.md, and added users.conversations membership check in src/doctor.ts (verified by test/config.test.ts and test/doctor.test.ts).
- [x] Top-level messages in dedicated channels invoke the bot without @mention and start a thread (threadTs = event.ts), while explicit @bot mentions deduplicate cleanly and thread_broadcast stays on the existing thread.
      Evidence: Updated src/slack.ts and src/slack-transport.ts so top-level messages in dedicated channels invoke without @mention with threadTs=event.ts, explicit @bot mentions deduplicate via acceptEvent, and thread_broadcast stays on event.thread_ts (verified by test/slack.test.ts).
- [x] Dedicated channel intent uses an opt-out blocklist (skipping no-reply, // or fyi: prefixes, acknowledgements, emoji-only chatter, and @other-user messages) with hybrid non-owner thread gating, and keeps unauthorized non-mention messages silent.
      Evidence: Added dedicatedChannelIntent in src/messages.ts and hasOwner in src/thread-reply-store.ts with opt-out blocklist (NO_REPLY, //, fyi:/(fyi), ACKNOWLEDGEMENT, HUMAN_ADDRESSEE, TRIVIAL_CHATTER), hybrid non-owner thread guard, and silent unauthorized non-mention handling in src/slack.ts (verified by test/messages.test.ts and test/slack.test.ts).
- [x] Dedicated channel replies use dedicated host prompt framing and a 2,500-character inline cap with out-of-band summary + full-response.md overflow, without coupling AgentBackend to Slack channel concepts.
      Evidence: Added DEDICATED_CHANNEL_REPLY_LIMIT=2500 and DEDICATED_CHANNEL_REPLY_GUIDANCE in src/messages.ts and wired them in src/slack-request.ts and src/slack-delivery.ts with out-of-band summary + full-response.md overflow while keeping AgentBackend untouched (verified by test/messages.test.ts and test/slack.test.ts).
- [x] SlackCatchUp handles missed top-level and thread messages in dedicated channels, prioritizes dedicated channels over generic channels, and records a per-channel first-enable watermark in app.sqlite so enabling on an existing channel never backfills pre-enable messages.
      Evidence: Added app.sqlite v2 migration slack_dedicated_channels in src/storage/app-db.ts, ensureDedicatedSince in src/slack-catch-up-store.ts, and dedicated-channel intent/priority/watermark clamping in src/slack-catch-up.ts (verified by test/app-db.test.ts and test/slack.test.ts).
- [x] Unit and integration tests cover config validation, intent rules, threading/deduplication, delivery limits, and catch-up watermark/priority behavior, and task ci passes.
      Evidence: Added unit and integration tests in test/config.test.ts, test/doctor.test.ts, test/messages.test.ts, test/app-db.test.ts, and test/slack.test.ts; task ci passed (security, biome, shellcheck, prettier, tsc --noEmit, config-documents, 549/549 tests).
