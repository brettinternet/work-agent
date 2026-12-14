import {
  type ChannelInviteReceipt,
  type ChannelKickReceipt,
  type ChannelMemberInfo,
  type ChannelMembersResult,
  type ChannelPurposeReceipt,
  type ChannelTopicReceipt,
  type CreateChannelInput,
  type CreateChannelResult,
  MAX_CHANNEL_METADATA_CHARACTERS,
} from "./channel-admin-tool.ts";
import { CHANNEL_ID_PATTERN, MEMBER_ID_PATTERN } from "./config.ts";
import { LOCAL_OPERATOR_ID } from "./local-protocol.ts";
import { type ChannelAdminLog, type LogWriter, writeStructuredLog } from "./log.ts";
import { participantFromUser } from "./slack-inspection.ts";
import { type SlackClient, type SlackOperationRunner, slackApiError } from "./slack-transport.ts";
import { isDirectoryUserAllowed, type SlackUserAccessPolicy } from "./slack-user-access.ts";
import {
  type SlackDirectoryUser,
  type SlackUserDirectory,
  slackDirectoryUserFromApi,
} from "./slack-user-directory.ts";

export const CHANNEL_NAME_PATTERN = /^[a-z0-9_-]{1,80}$/;
const MAX_MEMBER_PAGES = 10;

export interface SlackChannelAdminDeps {
  client: SlackClient;
  ops: SlackOperationRunner;
  userDirectory: SlackUserDirectory;
  botUserId: string;
  userAccess: SlackUserAccessPolicy;
  operatorUserIds: ReadonlySet<string>;
  dedicatedChannelIds: ReadonlySet<string>;
  operatorLog?: LogWriter;
}

function logChannelAdmin(deps: SlackChannelAdminDeps, entry: Omit<ChannelAdminLog, "event">): void {
  (deps.operatorLog ?? writeStructuredLog)({ event: "channel_admin", ...entry });
}

function normalizeUserId(raw: string): string {
  const userId = raw.trim().replace(/^<@([A-Z0-9]+)>$/, "$1");
  if (!MEMBER_ID_PATTERN.test(userId)) {
    throw new Error("User must be a Slack member ID such as U0123456789");
  }
  return userId;
}

function validateChannelId(channel: string): string {
  const trimmed = channel.trim();
  if (!CHANNEL_ID_PATTERN.test(trimmed)) {
    throw new Error("A public or private Slack channel ID (C/G) is required");
  }
  return trimmed;
}

function assertDedicatedChannel(
  deps: SlackChannelAdminDeps,
  channel: string,
  audit?: { action: ChannelAdminLog["action"]; actor: string; targetUser?: string },
): string {
  const validated = validateChannelId(channel);
  if (!deps.dedicatedChannelIds.has(validated)) {
    if (audit) {
      logChannelAdmin(deps, {
        action: audit.action,
        channel: validated,
        ...(audit.targetUser ? { target_user: audit.targetUser } : {}),
        actor: audit.actor,
        outcome: "denied",
        error_code: "not_dedicated_channel",
      });
    }
    throw new Error(
      `Channel ${validated} is not configured in SLACK_DEDICATED_CHANNEL_IDS; channel administration is restricted to dedicated channels`,
    );
  }
  return validated;
}

function validateChannelName(raw: string): string {
  const name = raw.trim();
  if (!CHANNEL_NAME_PATTERN.test(name)) {
    throw new Error("Channel name must be 1-80 lowercase letters, digits, hyphens, or underscores");
  }
  return name;
}

function validateMetadataText(raw: string, label: "Topic" | "Purpose"): string {
  const text = raw.trim();
  if (!text) throw new Error(`${label} text is required`);
  if (text.length > MAX_CHANNEL_METADATA_CHARACTERS) {
    throw new Error(`${label} text exceeds ${MAX_CHANNEL_METADATA_CHARACTERS} characters`);
  }
  return text;
}

export function mapSlackChannelAdminError(
  error: unknown,
  action: ChannelAdminLog["action"] | "members",
): Error {
  const code = slackApiError(error);
  if (code === "restricted_action") {
    if (action === "kick") {
      return new Error(
        "Slack workspace policy restricts removing channel members to Workspace Admins and Channel Managers (restricted_action). Bots cannot hold the Channel Manager role even in channels they created; remove the user manually in Slack or adjust workspace Channel Management settings.",
      );
    }
    return new Error(
      "Slack workspace policy restricts this channel action (restricted_action). Check workspace Channel Management settings.",
    );
  }
  if (code === "no_permission") {
    return new Error(
      "Slack denied permission for this channel action (no_permission). Verify the bot is in the channel and workspace settings allow this operation.",
    );
  }
  if (code === "not_in_channel") {
    return new Error(
      action === "kick"
        ? "The bot or target user is not a member of this channel (not_in_channel)."
        : "The bot is not a member of this channel (not_in_channel).",
    );
  }
  if (code === "already_in_channel") {
    return new Error("User is already a member of this channel (already_in_channel).");
  }
  if (code === "cant_kick_self") {
    return new Error(
      "The bot cannot remove itself from a channel; use `work-agent channel leave <channel-id>` instead.",
    );
  }
  if (code === "cant_kick_from_general") {
    return new Error("Slack does not allow removing members from the workspace general channel.");
  }
  if (code === "name_taken") {
    return new Error(
      "A Slack channel with that name already exists in this workspace, including archived channels (name_taken).",
    );
  }
  if (code === "channel_not_found") {
    return new Error("Slack channel not found or inaccessible to the bot (channel_not_found).");
  }
  if (code === "user_not_found") {
    return new Error("Slack user not found (user_not_found).");
  }
  if (
    code === "invalid_name" ||
    code === "invalid_name_specials" ||
    code === "invalid_name_maxlength"
  ) {
    return new Error(
      "Invalid Slack channel name; use 1-80 lowercase letters, digits, hyphens, or underscores.",
    );
  }
  return error instanceof Error ? error : new Error("Slack channel administration request failed");
}

function nonAllowedUserWarning(policy: SlackUserAccessPolicy, userId: string): string {
  if (policy.blockedUserIds.has(userId)) {
    return `User ${userId} is in SLACK_BLOCKED_USER_IDS; they can access the channel, but the bot will ignore their messages.`;
  }
  if (policy.mode === "workspace") {
    return `User ${userId} is not a full workspace member (guest or external user); they can access the channel, but the bot will ignore their messages unless added to SLACK_ALLOWED_USER_IDS.`;
  }
  return `User ${userId} is not in SLACK_ALLOWED_USER_IDS; they can access the channel, but the bot will ignore their messages until added to SLACK_ALLOWED_USER_IDS.`;
}

async function resolveInvitableUser(
  deps: SlackChannelAdminDeps,
  userId: string,
): Promise<SlackDirectoryUser> {
  if (userId === "USLACKBOT" || userId === deps.botUserId) {
    throw new Error("Only active human workspace users can be invited");
  }
  let directoryUser = deps.userDirectory.getCachedUser(userId);
  if (!directoryUser) {
    let user: Awaited<ReturnType<SlackClient["users"]["info"]>>["user"];
    try {
      user = (await deps.ops.slackOperation(deps.client.users.info({ user: userId }))).user;
    } catch (error) {
      if (slackApiError(error) === "user_not_found") throw new Error("Slack user not found");
      throw error;
    }
    if (!user || user.deleted) throw new Error("Cannot invite a deactivated or missing Slack user");
    if (user.is_bot || user.is_app_user) {
      throw new Error("Only active human workspace users can be invited");
    }
    directoryUser = slackDirectoryUserFromApi(user, userId);
    if (directoryUser) deps.userDirectory.cacheUser(directoryUser);
  } else {
    if (directoryUser.deleted) throw new Error("Cannot invite a deactivated or missing Slack user");
    if (directoryUser.isBot || directoryUser.isAppUser) {
      throw new Error("Only active human workspace users can be invited");
    }
  }
  return directoryUser ?? { id: userId };
}

export async function createSlackChannel(
  deps: SlackChannelAdminDeps,
  input: CreateChannelInput,
  actor = LOCAL_OPERATOR_ID,
  signal?: AbortSignal,
): Promise<CreateChannelResult> {
  const name = validateChannelName(input.name);
  const isPrivate = input.isPrivate ?? true;
  const topic = input.topic !== undefined ? validateMetadataText(input.topic, "Topic") : undefined;
  const purpose =
    input.purpose !== undefined ? validateMetadataText(input.purpose, "Purpose") : undefined;
  const inviteUserIds = input.inviteUserIds
    ? [...new Set(input.inviteUserIds.map((id) => normalizeUserId(id)))]
    : [];
  if (signal?.aborted) throw signal.reason;

  let response: Awaited<ReturnType<SlackClient["conversations"]["create"]>>;
  try {
    response = await deps.ops.slackOperation(
      deps.client.conversations.create({ name, is_private: isPrivate }),
    );
  } catch (error) {
    logChannelAdmin(deps, {
      action: "create",
      channel: name,
      actor,
      outcome: "error",
      ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
    });
    throw mapSlackChannelAdminError(error, "create");
  }

  const channelId = response.channel?.id;
  if (!channelId) {
    logChannelAdmin(deps, {
      action: "create",
      channel: name,
      actor,
      outcome: "error",
      error_code: "missing_channel_id",
    });
    throw new Error("Slack did not return a channel ID for the created channel");
  }
  const createdName = response.channel?.name ?? name;
  logChannelAdmin(deps, {
    action: "create",
    channel: channelId,
    actor,
    outcome: "success",
  });

  const warnings: string[] = [];
  if (topic) {
    try {
      await deps.ops.slackOperation(
        deps.client.conversations.setTopic({ channel: channelId, topic }),
      );
      logChannelAdmin(deps, {
        action: "set_topic",
        channel: channelId,
        actor,
        outcome: "success",
      });
    } catch (error) {
      logChannelAdmin(deps, {
        action: "set_topic",
        channel: channelId,
        actor,
        outcome: "error",
        ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
      });
      warnings.push(
        `Failed to set topic: ${mapSlackChannelAdminError(error, "set_topic").message}`,
      );
    }
  }
  if (purpose) {
    try {
      await deps.ops.slackOperation(
        deps.client.conversations.setPurpose({ channel: channelId, purpose }),
      );
      logChannelAdmin(deps, {
        action: "set_purpose",
        channel: channelId,
        actor,
        outcome: "success",
      });
    } catch (error) {
      logChannelAdmin(deps, {
        action: "set_purpose",
        channel: channelId,
        actor,
        outcome: "error",
        ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
      });
      warnings.push(
        `Failed to set purpose: ${mapSlackChannelAdminError(error, "set_purpose").message}`,
      );
    }
  }
  for (const userId of inviteUserIds) {
    try {
      const directoryUser = await resolveInvitableUser(deps, userId);
      await deps.ops.slackOperation(
        deps.client.conversations.invite({ channel: channelId, users: userId }),
      );
      logChannelAdmin(deps, {
        action: "invite",
        channel: channelId,
        target_user: userId,
        actor,
        outcome: "success",
      });
      if (!isDirectoryUserAllowed(deps.userAccess, userId, directoryUser)) {
        warnings.push(nonAllowedUserWarning(deps.userAccess, userId));
      }
    } catch (error) {
      logChannelAdmin(deps, {
        action: "invite",
        channel: channelId,
        target_user: userId,
        actor,
        outcome: "error",
        ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
      });
      warnings.push(
        `Failed to invite ${userId}: ${mapSlackChannelAdminError(error, "invite").message}`,
      );
    }
  }

  return { channelId, name: createdName, isPrivate, warnings };
}

export async function listSlackChannelMembers(
  deps: SlackChannelAdminDeps,
  channel: string,
  signal?: AbortSignal,
): Promise<ChannelMembersResult> {
  const channelId = assertDedicatedChannel(deps, channel);
  const memberIds: string[] = [];
  let cursor: string | undefined;
  let pages = 0;

  try {
    do {
      if (signal?.aborted) throw signal.reason;
      pages++;
      const response = await deps.ops.slackOperation(
        deps.client.conversations.members({
          channel: channelId,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        }),
      );
      for (const id of response.members ?? []) {
        if (typeof id === "string" && id) memberIds.push(id);
      }
      cursor = response.response_metadata?.next_cursor?.trim() || undefined;
    } while (cursor && pages < MAX_MEMBER_PAGES);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw mapSlackChannelAdminError(error, "members");
  }

  const members: ChannelMemberInfo[] = [];
  for (const id of memberIds) {
    if (signal?.aborted) throw signal.reason;
    const user = await deps.userDirectory.getUser(id, async (userId) => {
      const response = await deps.ops.bestEffortSlackOperation(
        deps.client.users.info({ user: userId }),
      );
      return response?.user ? slackDirectoryUserFromApi(response.user, userId) : undefined;
    });
    const participant = participantFromUser(id, user);
    const isBot = id === deps.botUserId || Boolean(user?.isBot || user?.isAppUser);
    members.push({
      id: participant.id,
      name: participant.name,
      ...(participant.handle ? { handle: participant.handle } : {}),
      allowed: isDirectoryUserAllowed(deps.userAccess, id, user),
      operator: deps.operatorUserIds.has(id),
      ...(isBot ? { isBot: true } : {}),
    });
  }

  return { channel: channelId, members, truncated: Boolean(cursor) };
}

export async function inviteSlackChannelMember(
  deps: SlackChannelAdminDeps,
  channel: string,
  rawUserId: string,
  actor = LOCAL_OPERATOR_ID,
  signal?: AbortSignal,
): Promise<ChannelInviteReceipt> {
  const userId = normalizeUserId(rawUserId);
  const channelId = assertDedicatedChannel(deps, channel, {
    action: "invite",
    actor,
    targetUser: userId,
  });
  if (signal?.aborted) throw signal.reason;

  let directoryUser: SlackDirectoryUser;
  try {
    directoryUser = await resolveInvitableUser(deps, userId);
  } catch (error) {
    logChannelAdmin(deps, {
      action: "invite",
      channel: channelId,
      target_user: userId,
      actor,
      outcome: "denied",
      error_code: slackApiError(error) ?? "invalid_target_user",
    });
    throw error;
  }

  try {
    await deps.ops.slackOperation(
      deps.client.conversations.invite({ channel: channelId, users: userId }),
    );
  } catch (error) {
    logChannelAdmin(deps, {
      action: "invite",
      channel: channelId,
      target_user: userId,
      actor,
      outcome: "error",
      ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
    });
    throw mapSlackChannelAdminError(error, "invite");
  }

  logChannelAdmin(deps, {
    action: "invite",
    channel: channelId,
    target_user: userId,
    actor,
    outcome: "success",
  });

  const participant = participantFromUser(userId, directoryUser);
  return {
    channel: channelId,
    userId,
    userName: participant.name,
    ...(!isDirectoryUserAllowed(deps.userAccess, userId, directoryUser)
      ? { warning: nonAllowedUserWarning(deps.userAccess, userId) }
      : {}),
  };
}

export async function kickSlackChannelMember(
  deps: SlackChannelAdminDeps,
  channel: string,
  rawUserId: string,
  actor = LOCAL_OPERATOR_ID,
  signal?: AbortSignal,
): Promise<ChannelKickReceipt> {
  const userId = normalizeUserId(rawUserId);
  const channelId = assertDedicatedChannel(deps, channel, {
    action: "kick",
    actor,
    targetUser: userId,
  });
  if (signal?.aborted) throw signal.reason;

  if (deps.botUserId && userId === deps.botUserId) {
    logChannelAdmin(deps, {
      action: "kick",
      channel: channelId,
      target_user: userId,
      actor,
      outcome: "denied",
      error_code: "cant_kick_self",
    });
    throw new Error(
      "Refusing to remove the bot itself from a channel; use `work-agent channel leave <channel-id>` instead.",
    );
  }
  if (deps.operatorUserIds.has(userId)) {
    logChannelAdmin(deps, {
      action: "kick",
      channel: channelId,
      target_user: userId,
      actor,
      outcome: "denied",
      error_code: "protected_operator",
    });
    throw new Error(
      `Refusing to remove configured operator ${userId} from dedicated channel ${channelId}`,
    );
  }

  try {
    await deps.ops.slackOperation(
      deps.client.conversations.kick({ channel: channelId, user: userId }),
    );
  } catch (error) {
    logChannelAdmin(deps, {
      action: "kick",
      channel: channelId,
      target_user: userId,
      actor,
      outcome: "error",
      ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
    });
    throw mapSlackChannelAdminError(error, "kick");
  }

  logChannelAdmin(deps, {
    action: "kick",
    channel: channelId,
    target_user: userId,
    actor,
    outcome: "success",
  });

  const cached = deps.userDirectory.getCachedUser(userId);
  return {
    channel: channelId,
    userId,
    ...(cached ? { userName: participantFromUser(userId, cached).name } : {}),
  };
}

export async function setSlackChannelTopic(
  deps: SlackChannelAdminDeps,
  channel: string,
  rawTopic: string,
  actor = LOCAL_OPERATOR_ID,
  signal?: AbortSignal,
): Promise<ChannelTopicReceipt> {
  const channelId = assertDedicatedChannel(deps, channel, { action: "set_topic", actor });
  const topic = validateMetadataText(rawTopic, "Topic");
  if (signal?.aborted) throw signal.reason;

  try {
    await deps.ops.slackOperation(
      deps.client.conversations.setTopic({ channel: channelId, topic }),
    );
  } catch (error) {
    logChannelAdmin(deps, {
      action: "set_topic",
      channel: channelId,
      actor,
      outcome: "error",
      ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
    });
    throw mapSlackChannelAdminError(error, "set_topic");
  }

  logChannelAdmin(deps, {
    action: "set_topic",
    channel: channelId,
    actor,
    outcome: "success",
  });

  return { channel: channelId, topic };
}

export async function setSlackChannelPurpose(
  deps: SlackChannelAdminDeps,
  channel: string,
  rawPurpose: string,
  actor = LOCAL_OPERATOR_ID,
  signal?: AbortSignal,
): Promise<ChannelPurposeReceipt> {
  const channelId = assertDedicatedChannel(deps, channel, { action: "set_purpose", actor });
  const purpose = validateMetadataText(rawPurpose, "Purpose");
  if (signal?.aborted) throw signal.reason;

  try {
    await deps.ops.slackOperation(
      deps.client.conversations.setPurpose({ channel: channelId, purpose }),
    );
  } catch (error) {
    logChannelAdmin(deps, {
      action: "set_purpose",
      channel: channelId,
      actor,
      outcome: "error",
      ...(slackApiError(error) ? { error_code: slackApiError(error) } : {}),
    });
    throw mapSlackChannelAdminError(error, "set_purpose");
  }

  logChannelAdmin(deps, {
    action: "set_purpose",
    channel: channelId,
    actor,
    outcome: "success",
  });

  return { channel: channelId, purpose };
}
