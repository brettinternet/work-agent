import type { DirectMessage, DirectMessageReceipt } from "./agent.ts";
import { MAX_DIRECT_MESSAGE_CHARACTERS } from "./direct-message-tool.ts";
import type { DmAuditConversationsPage, DmAuditMessagesPage, DmAuditQuery } from "./dm-audit.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";
import { formatSlackText, slackUserMentions, splitSlackMessage } from "./messages.ts";
import { participantFromUser } from "./slack-inspection.ts";
import {
  type SlackClient,
  type SlackConversation,
  type SlackHistoryMessage,
  type SlackOperationRunner,
  slackApiError,
} from "./slack-transport.ts";
import { type SlackUserDirectory, slackDirectoryUserFromApi } from "./slack-user-directory.ts";

export interface SlackDirectMessageDeps {
  client: SlackClient;
  ops: SlackOperationRunner;
  userDirectory: SlackUserDirectory;
  botUserId: string;
  botId?: string;
  operatorLog?: LogWriter;
}

/**
 * Sends a DM from the bot. Agent-initiated messages name the requesting user so
 * recipients can tell who asked; local operator messages speak as the bot.
 */
export async function sendSlackDirectMessage(
  deps: SlackDirectMessageDeps,
  message: DirectMessage,
  requesterId?: string,
  signal?: AbortSignal,
): Promise<DirectMessageReceipt> {
  const recipientId = message.userId.trim().replace(/^<@([A-Z0-9]+)>$/, "$1");
  if (!/^[UW][A-Z0-9]{2,}$/.test(recipientId)) {
    throw new Error("Recipient must be a Slack member ID such as U0123456789");
  }
  const text = message.text.trim();
  if (!text) throw new Error("Direct message text is required");
  if (text.length > MAX_DIRECT_MESSAGE_CHARACTERS) {
    throw new Error(`Direct message text exceeds ${MAX_DIRECT_MESSAGE_CHARACTERS} characters`);
  }
  if (signal?.aborted) throw signal.reason;

  if (recipientId === "USLACKBOT" || recipientId === deps.botUserId) {
    throw new Error("Direct messages can only be sent to people");
  }
  let directoryUser = deps.userDirectory.getCachedUser(recipientId);
  if (!directoryUser) {
    let user: Awaited<ReturnType<SlackClient["users"]["info"]>>["user"];
    try {
      user = (await deps.ops.slackOperation(deps.client.users.info({ user: recipientId }))).user;
    } catch (error) {
      if (slackApiError(error) === "user_not_found") throw new Error("Slack user not found");
      throw error;
    }
    if (!user || user.deleted) throw new Error("Slack user not found");
    if (user.is_bot || user.is_app_user) {
      throw new Error("Direct messages can only be sent to people");
    }
    directoryUser = slackDirectoryUserFromApi(user, recipientId);
    if (directoryUser) deps.userDirectory.cacheUser(directoryUser);
  } else {
    if (directoryUser.deleted) throw new Error("Slack user not found");
    if (directoryUser.isBot || directoryUser.isAppUser) {
      throw new Error("Direct messages can only be sent to people");
    }
  }
  const recipient = participantFromUser(recipientId, directoryUser);

  // Operator text is trusted to mention anyone; agent text may mention only
  // the recipient and requester, so injected content cannot ping others.
  const allowedMentions = requesterId
    ? new Set([`<@${recipientId}>`, `<@${requesterId}>`])
    : slackUserMentions(text);
  const label = requesterId ? `*Message from <@${requesterId}>:*\n` : "";
  const chunks = splitSlackMessage(formatSlackText(text, allowedMentions));
  let receipt: DirectMessageReceipt | undefined;
  for (const [index, chunk] of chunks.entries()) {
    if (signal?.aborted) throw signal.reason;
    const response = await deps.ops.chatOperation(() =>
      deps.client.chat.postMessage({
        channel: recipientId,
        text: index === 0 ? `${label}${chunk}` : chunk,
        unfurl_links: false,
        unfurl_media: false,
      }),
    );
    receipt ??= {
      recipientId,
      recipientName: recipient.name,
      channel: response.channel ?? recipientId,
      ts: response.ts ?? "",
    };
  }
  (deps.operatorLog ?? writeStructuredLog)({
    event: "direct_message_sent",
    recipient: recipientId,
    requester: requesterId ?? "local-operator",
    messages: chunks.length,
  });
  return receipt!;
}

export async function listSlackDmAuditConversations(
  client: SlackClient,
  ops: SlackOperationRunner,
  cursor?: string,
): Promise<DmAuditConversationsPage> {
  const response = await ops.slackOperation(
    client.users.conversations({
      types: "im",
      exclude_archived: false,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    }),
  );
  const conversations = (response.channels ?? []) as Array<SlackConversation & { user?: string }>;
  const nextCursor = response.response_metadata?.next_cursor || undefined;
  return {
    conversations: conversations.flatMap((item) =>
      item.is_im && item.id?.startsWith("D") && item.user
        ? [{ channel: item.id, recipientId: item.user }]
        : [],
    ),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export async function auditSlackDmMessages(
  deps: Pick<SlackDirectMessageDeps, "client" | "ops" | "botUserId" | "botId">,
  query: DmAuditQuery,
): Promise<DmAuditMessagesPage> {
  if (!deps.botId) throw new Error("Slack did not identify the bot; DM audit cannot be complete");
  const response = query.threadTs
    ? await deps.ops.slackOperation(
        deps.client.conversations.replies({
          channel: query.channel,
          ts: query.threadTs,
          oldest: query.oldest,
          ...(query.latest ? { latest: query.latest } : {}),
          ...(query.cursor ? { cursor: query.cursor } : {}),
          inclusive: false,
          limit: 100,
        }),
      )
    : await deps.ops.slackOperation(
        deps.client.conversations.history({
          channel: query.channel,
          // Scan older parents too: a thread started before --since can have new replies.
          oldest: "0",
          ...(query.latest ? { latest: query.latest } : {}),
          inclusive: false,
          limit: 100,
        }),
      );
  const raw = (response.messages ?? []) as SlackHistoryMessage[];
  const messages: DmAuditMessagesPage["messages"] = [];
  const threads: string[] = [];
  let lastTs: string | undefined;
  let cutShort = false;
  // The client caps responses at 256 KiB; leave room for the response envelope.
  let bytes = 0;
  for (const message of raw) {
    if (
      message.ts &&
      message.ts !== query.threadTs &&
      Number(message.ts) > Number(query.oldest) &&
      (message.user === deps.botUserId || message.bot_id === deps.botId)
    ) {
      const entry = {
        channel: query.channel,
        recipientId: query.recipientId,
        ts: message.ts,
        text: message.text ?? "",
        permalink: `https://app.slack.com/archives/${query.channel}/p${message.ts.replace(".", "")}`,
      };
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (bytes + size > 250_000) {
        if (!lastTs) throw new Error("Slack message exceeds the audit response size limit");
        cutShort = true;
        break;
      }
      bytes += size;
      messages.push(entry);
    }
    if (!query.threadTs && message.reply_count && message.reply_count > 0 && message.ts) {
      threads.push(message.ts);
    }
    if (message.ts) lastTs = message.ts;
  }
  if (cutShort || response.has_more || response.response_metadata?.next_cursor) {
    if (!lastTs) throw new Error("Slack history cannot be paginated for DM audit");
    if (!query.threadTs) return { messages, threads, nextLatest: lastTs };
    if (!cutShort && response.response_metadata?.next_cursor)
      return { messages, threads, nextCursor: response.response_metadata.next_cursor };
    return { messages, threads, nextOldest: lastTs };
  }
  return { messages, threads };
}
