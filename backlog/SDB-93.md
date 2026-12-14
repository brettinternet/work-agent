---
id: SDB-93
title: Add operator-only channel management (create, invite, kick, members, topic) for dedicated Slack channels
status: in-progress
priority: medium
labels: [slack, security, cli]
blocked_by: [SDB-92]
created: 2026-12-14T17:34:32Z
updated: 2026-12-14T17:59:16Z
---

Operators need to provision a dedicated Slack channel created by the bot and manage its membership, topic, and purpose from both the local CLI and Slack without manually copying IDs or exposing channel administration to non-operator coworkers.

Platform constraints (verified against Slack Web API and slack-app-manifest.yaml):

- slack-app-manifest.yaml already grants channels:manage, groups:write, channels:read, and groups:read; no manifest change or reinstall is needed.
- Slack does not grant bot users (xoxb-) the Channel Manager role even when the bot creates the channel via conversations.create. conversations.invite succeeds whenever the bot is a member, while conversations.kick returns restricted_action if workspace Channel Management settings restrict member removal to Workspace Admins and Channel Managers. Do NOT introduce a human user token (xoxp-); instead surface restricted_action / no_permission cleanly as an actionable workspace-policy error.
- Default channel creation to private (is_private: true) because kicked users can immediately rejoin public channels.

Recommended design:

1. Slack channel-admin transport helpers (src/slack-channel-admin.ts, src/slack.ts):
    - Implement focused helpers using SlackOperationRunner and SlackUserDirectory:
        - createChannel({ name, isPrivate = true, topic?, purpose?, inviteUserIds? }): calls conversations.create, optionally sets topic/purpose and invites initial users, returns { channelId, name, isPrivate, warnings }. Validate Slack channel name rules (lowercase, digits, hyphens/underscores, max 80 chars).
        - listChannelMembers(channel): paginated conversations.members (bounded page cap, matching explicitThreadUserMentions) enriched with SlackUserDirectory display names/handles and flags indicating allowedUserIds and operatorUserIds membership.
        - inviteChannelMember(channel, userId): validates MEMBER_ID_PATTERN, rejects bot/deactivated accounts via SlackUserDirectory, calls conversations.invite, and includes a non-blocking warning in the receipt when userId is not in SLACK_ALLOWED_USER_IDS (channel membership must never bypass SLACK_ALLOWED_USER_IDS).
        - kickChannelMember(channel, userId): validates MEMBER_ID_PATTERN, refuses fail-closed to kick the bot itself (botUserId) or any user in SLACK_OPERATOR_USER_IDS, calls conversations.kick.
        - setChannelTopic(channel, topic) and setChannelPurpose(channel, purpose): bounded text length (250 chars per Slack limits), calls conversations.setTopic / conversations.setPurpose.
    - Hard scoping: members, invite, kick, setTopic, and setPurpose MUST verify dedicatedChannelIds.has(channel) in host/transport code and reject any non-dedicated channel fail-closed.
    - Map Slack API errors cleanly: restricted_action (explain workspace Channel Management restriction on bot kicks), no_permission, not_in_channel, already_in_channel, cant_kick_self, cant_kick_from_general, name_taken.
    - Audit-log every mutation via operatorLog ({ event: "channel_admin", action, channel, target_user?, actor, outcome, error_code? }).

2. Local CLI and control protocol (src/local-protocol.ts, src/local-control.ts, src/local-cli.ts, src/application.ts):
    - Add protocol requests and Zod payload schemas alongside channel-leave:
        - channel-create, channel-members, channel-invite, channel-kick, channel-topic, channel-purpose.
    - Extend work-agent channel CLI:
        - work-agent channel create <name> [--public] [--topic <text>] [--purpose <text>] [--invite <U...>] (prints the created channel ID and reminds the operator to add it to SLACK_DEDICATED_CHANNEL_IDS)
        - work-agent channel members <channel-id>
        - work-agent channel invite <channel-id> <user-id>
        - work-agent channel kick <channel-id> <user-id>
        - work-agent channel topic <channel-id> <text>
        - work-agent channel purpose <channel-id> <text>
    - Keep existing work-agent channel leave <channel-id> unrestricted to any channel.

3. Operator-only lazy Slack tool (src/channel-admin-tool.ts, src/tool-groups.ts, src/agent.ts, src/slack-transport.ts, src/durable-backend.ts):
    - Add a consolidated tool slack_channel_admin supporting actions members, invite, kick, set_topic, and set_purpose (intentionally omit create from the LLM tool so the model cannot create arbitrary workspace channels).
    - Register it in a new lazy tool group channel_admin with operatorOnly: true in src/tool-groups.ts (matching memory_write and ops) so non-operator Slack requesters never see it in <tool_groups> prompt rendering or enable_tools, and re-verify operator authorization on every call.
    - Wire through AgentConversationContext (buildSlackRequestContext in src/slack-transport.ts) only when dedicatedChannelIds.size > 0 and requester is an operator (operatorUserIds.has(requesterId) or LOCAL_OPERATOR_ID), with a perRequestLimit(5, ...) cap on mutating actions. Keep Slack transport decoupled from AgentBackend.

Affected files: src/slack-channel-admin.ts, src/slack.ts, src/slack-transport.ts, src/channel-admin-tool.ts, src/tool-groups.ts, src/agent.ts, src/durable-backend.ts, src/local-protocol.ts, src/local-control.ts, src/local-cli.ts, src/application.ts, README.md, test/slack.test.ts, test/tool-groups.test.ts, test/local-cli.test.ts, test/local-control.test.ts.

## Acceptance criteria

- [x] Slack transport provides validated channel-admin operations (create, members, invite, kick, setTopic, setPurpose) with hard dedicatedChannelIds scoping on mutations/reads, audit logging, refusal to kick operators or the bot itself, invite warnings when target users are outside SLACK_ALLOWED_USER_IDS, and actionable errors on Slack restricted_action or no_permission.
      Evidence: Implemented src/slack-channel-admin.ts and SlackAgent methods (createChannel, listChannelMembers, inviteChannelMember, kickChannelMember, setChannelTopic, setChannelPurpose) with hard SLACK_DEDICATED_CHANNEL_IDS scoping, channel_admin audit logging in src/log.ts, bot-self and operator kick refusal, allowlist warnings, and actionable Slack error mapping (restricted_action, no_permission, etc.). Verified by test/slack.test.ts.
- [x] Local CLI and control protocol expose work-agent channel create|members|invite|kick|topic|purpose (defaulting create to private channels) alongside existing channel leave, without requiring an LLM turn.
      Evidence: Added channel-create|members|invite|kick|topic|purpose protocol requests and Zod payload schemas in src/local-protocol.ts, LocalControlServer handlers in src/local-control.ts, application wiring in src/application.ts, and work-agent channel CLI subcommands (create defaulting to private) in src/local-cli.ts alongside unrestricted channel leave. Verified by test/local-control.test.ts and test/local-cli.test.ts.
- [x] A new operatorOnly: true lazy tool group (channel_admin) exposes slack_channel_admin (members, invite, kick, set_topic, set_purpose; never create) strictly to SLACK_OPERATOR_USER_IDS and local operators via AgentConversationContext with a per-request mutation cap (max 5), keeping AgentBackend decoupled from Slack.
      Evidence: Added operatorOnly: true lazy tool group channel_admin in src/tool-groups.ts and slack_channel_admin tool (members, invite, kick, set_topic, set_purpose; no create) in src/channel-admin-tool.ts, wired through AgentConversationContext (src/agent.ts, src/durable-backend.ts, src/slack-transport.ts) only for operators when dedicatedChannelIds is non-empty with a 5-mutation per-request cap and no Slack coupling in AgentBackend. Verified by test/tool-groups.test.ts and test/slack.test.ts.
- [x] README.md documents the channel CLI subcommands, operator-only tool group, private-channel recommendation, and Slack Channel Manager / restricted_action caveat.
      Evidence: Documented channel CLI subcommands, operator-only channel_admin lazy tool group, private-channel default recommendation, and Slack Channel Manager / restricted_action caveat in README.md.
- [x] Unit and integration tests cover operator-only tool visibility and fail-closed authorization, dedicated-channel scoping, operator/self kick guards, allowlist warnings, Slack error mapping, per-request limits, and CLI/control round-trips, and task ci passes.
      Evidence: Added unit and integration tests in test/slack.test.ts, test/tool-groups.test.ts, test/local-control.test.ts, and test/local-cli.test.ts; task ci passed (security, biome, shellcheck, prettier, tsc --noEmit, config checks, 556 pass / 0 fail across 42 test files).
