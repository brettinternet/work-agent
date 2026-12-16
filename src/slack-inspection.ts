import type {
  AgentAttachment,
  ConversationDetails,
  ConversationHistoryAttachment,
  ConversationHistoryEntry,
  ConversationParticipant,
  ThreadHistoryOptions,
  ThreadHistoryPage,
} from "./agent.ts";
import { ingestSlackFiles } from "./slack-files.ts";
import {
  boundedLocalText,
  eventAttachmentContext,
  eventFiles,
  type SlackClient,
  type SlackHistoryFileReference,
  type SlackHistoryMessage,
  type SlackOperationRunner,
  slackDestination,
} from "./slack-transport.ts";
import {
  type SlackDirectoryUser,
  type SlackUserDirectory,
  slackDirectoryUserFromApi,
} from "./slack-user-directory.ts";

export interface SlackInspectionDeps {
  client: SlackClient;
  ops: SlackOperationRunner;
  userDirectory: SlackUserDirectory;
  botUserId: string;
}

export function participantFromUser(
  id: string,
  user?: SlackDirectoryUser,
): ConversationParticipant {
  const handle = user?.handle || undefined;
  const name = boundedLocalText(
    user?.displayName || user?.realName || user?.name || handle || id,
    120,
  );
  return {
    id,
    name,
    ...(handle ? { handle: boundedLocalText(handle, 80) } : {}),
  };
}

async function resolveUser(
  deps: SlackInspectionDeps,
  id: string,
): Promise<ConversationParticipant> {
  const user = await deps.userDirectory.getUser(id, async (userId) => {
    const response = await deps.ops.bestEffortSlackOperation(
      deps.client.users.info({ user: userId }),
    );
    return response?.user ? slackDirectoryUserFromApi(response.user, userId) : undefined;
  });
  return participantFromUser(id, user);
}

function historyAttachments(message: SlackHistoryMessage): ConversationHistoryAttachment[] {
  const files = eventFiles(message) as SlackHistoryFileReference[];
  return files.map((file) => {
    const id = typeof file.id === "string" ? boundedLocalText(file.id, 120) : "";
    const mediaType = typeof file.mimetype === "string" ? boundedLocalText(file.mimetype, 120) : "";
    const size =
      typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 0
        ? file.size
        : undefined;
    return {
      ...(id ? { id } : {}),
      name: boundedLocalText(file.name || file.title || file.mimetype || "attachment", 200),
      ...(mediaType ? { mediaType } : {}),
      ...(size !== undefined ? { size } : {}),
    };
  });
}

function historyEntry(
  message: SlackHistoryMessage,
  participants: ReadonlyMap<string, ConversationParticipant>,
  botUserId: string,
): ConversationHistoryEntry {
  const text = boundedLocalText(message.text ?? "", 500);
  const operator = text.startsWith("*Local operator:*");
  const agent = Boolean(message.bot_id || message.user === botUserId) && !operator;
  const participant = message.user ? participants.get(message.user) : undefined;
  const attachments = historyAttachments(message);
  const attachmentContext = eventAttachmentContext(message, 1_000);
  return {
    timestamp: Math.round(Number(message.ts) * 1_000),
    ...(message.user ? { authorId: message.user } : {}),
    authorName: operator
      ? "Local operator"
      : agent
        ? "Agent"
        : (participant?.name ?? message.username ?? message.user ?? "User"),
    kind: operator ? "operator" : agent ? "agent" : "user",
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(attachmentContext ? { attachmentContext } : {}),
  };
}

async function conversationMessages(
  client: SlackClient,
  ops: SlackOperationRunner,
  destination: { channel: string; thread_ts?: string },
  fetchAllPages: boolean,
): Promise<SlackHistoryMessage[] | undefined> {
  if (!destination.thread_ts) {
    const response = await ops.bestEffortSlackOperation(
      client.conversations.history({ channel: destination.channel, limit: 100 }),
    );
    return Array.isArray(response?.messages)
      ? (response.messages as SlackHistoryMessage[])
      : undefined;
  }

  const messages: SlackHistoryMessage[] = [];
  let cursor: string | undefined;
  do {
    const response = await ops.bestEffortSlackOperation(
      client.conversations.replies({
        channel: destination.channel,
        ts: destination.thread_ts,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }),
    );
    if (!response || !Array.isArray(response.messages))
      return messages.length > 0 ? messages : undefined;
    messages.push(...(response.messages as SlackHistoryMessage[]));
    cursor = response.response_metadata?.next_cursor || undefined;
  } while (fetchAllPages && cursor);
  return messages;
}

export async function inspectSlackConversation(
  deps: SlackInspectionDeps,
  conversation: string,
  historyLimit: number,
): Promise<ConversationDetails> {
  const destination = slackDestination(conversation);
  const channelResponse = await deps.ops.bestEffortSlackOperation(
    deps.client.conversations.info({ channel: destination.channel }),
  );
  const channel = channelResponse?.channel;
  const channelName =
    channel && "name" in channel && typeof channel.name === "string" ? channel.name : undefined;

  const inspectedMessages = await conversationMessages(
    deps.client,
    deps.ops,
    destination,
    historyLimit > 0,
  );
  const messages = (inspectedMessages ?? [])
    .filter((message) => Number.isFinite(Number(message.ts)))
    .sort((left, right) => Number(left.ts) - Number(right.ts));
  const participantIds = [
    ...new Set(
      messages.flatMap((message) => (message.user && !message.bot_id ? [message.user] : [])),
    ),
  ].filter((id) => id !== deps.botUserId);
  const participants: ConversationParticipant[] = [];
  for (let index = 0; index < participantIds.length; index += 4) {
    participants.push(
      ...(await Promise.all(
        participantIds.slice(index, index + 4).map((id) => resolveUser(deps, id)),
      )),
    );
  }
  const participantById = new Map(participants.map((participant) => [participant.id, participant]));
  const history =
    historyLimit > 0
      ? messages
          .slice(-historyLimit)
          .map((message) => historyEntry(message, participantById, deps.botUserId))
      : [];
  const threadStarter = destination.thread_ts
    ? boundedLocalText(messages[0]?.text ?? "", 120)
    : undefined;
  const directUserId =
    channel && "user" in channel && typeof channel.user === "string"
      ? channel.user
      : participantIds[0];
  const directParticipant = directUserId
    ? (participantById.get(directUserId) ?? (await resolveUser(deps, directUserId)))
    : undefined;
  const permalinkResponse =
    destination.thread_ts && historyLimit > 0
      ? await deps.ops.bestEffortSlackOperation(
          deps.client.chat.getPermalink({
            channel: destination.channel,
            message_ts: destination.thread_ts,
          }),
        )
      : undefined;
  const permalink = permalinkResponse?.permalink;
  const label = conversation.startsWith("dm:")
    ? `DM with ${directParticipant?.name ?? directUserId ?? destination.channel}`
    : `#${channelName ?? destination.channel}${threadStarter ? ` / ${threadStarter}` : ""}`;

  return {
    label,
    ...(channelName ? { channelName } : {}),
    ...(threadStarter ? { threadStarter } : {}),
    ...(typeof permalink === "string" ? { permalink } : {}),
    participants,
    history,
    ...(!inspectedMessages ? { historyUnavailable: "Slack history is unavailable" } : {}),
  };
}

export async function readSlackThreadHistoryPage(
  deps: SlackInspectionDeps,
  channel: string,
  threadTs: string | undefined,
  options: ThreadHistoryOptions,
  signal?: AbortSignal,
): Promise<ThreadHistoryPage> {
  if (signal?.aborted) throw signal.reason;
  const limit = Math.max(1, Math.min(50, options.limit ?? 50));
  const response = threadTs
    ? await deps.ops.slackOperation(
        deps.client.conversations.replies({
          channel,
          ts: threadTs,
          limit,
          ...(options.cursor ? { cursor: options.cursor } : {}),
        }),
      )
    : await deps.ops.slackOperation(
        deps.client.conversations.history({
          channel,
          limit,
          ...(options.cursor ? { cursor: options.cursor } : {}),
        }),
      );
  if (signal?.aborted) throw signal.reason;
  const messages = Array.isArray(response.messages)
    ? (response.messages as SlackHistoryMessage[])
    : [];
  const participantIds = [
    ...new Set(
      messages.flatMap((message) => (message.user && !message.bot_id ? [message.user] : [])),
    ),
  ].filter((id) => id !== deps.botUserId);
  const participants: ConversationParticipant[] = [];
  for (let index = 0; index < participantIds.length; index += 4) {
    participants.push(
      ...(await Promise.all(
        participantIds.slice(index, index + 4).map((id) => resolveUser(deps, id)),
      )),
    );
  }
  const participantById = new Map(participants.map((participant) => [participant.id, participant]));
  const nextCursor = response.response_metadata?.next_cursor || undefined;
  return {
    messages: messages
      .filter((message) => Number.isFinite(Number(message.ts)))
      .sort((left, right) => Number(left.ts) - Number(right.ts))
      .map((message) => historyEntry(message, participantById, deps.botUserId)),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

const MAX_CONVERSATION_FILE_SCAN_PAGES = 10;
const SLACK_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface SlackThreadFileDeps {
  client: SlackClient;
  ops: SlackOperationRunner;
  botToken: string;
  fetch?: typeof fetch;
}

async function conversationContainsFile(
  client: SlackClient,
  ops: SlackOperationRunner,
  channel: string,
  threadTs: string | undefined,
  fileId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_CONVERSATION_FILE_SCAN_PAGES; page++) {
    if (signal?.aborted) throw signal.reason;
    const response = threadTs
      ? await ops.slackOperation(
          client.conversations.replies({
            channel,
            ts: threadTs,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }),
        )
      : await ops.slackOperation(
          client.conversations.history({
            channel,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }),
        );
    if (signal?.aborted) throw signal.reason;
    const messages = Array.isArray(response.messages)
      ? (response.messages as SlackHistoryMessage[])
      : [];
    for (const message of messages) {
      if (eventFiles(message).some((file) => file.id === fileId)) {
        return true;
      }
    }
    cursor = response.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  return false;
}

export async function readSlackThreadFile(
  deps: SlackThreadFileDeps,
  channel: string,
  threadTs: string | undefined,
  fileId: string,
  signal?: AbortSignal,
): Promise<AgentAttachment> {
  if (signal?.aborted) throw signal.reason;
  const normalized = fileId.trim();
  if (!SLACK_FILE_ID_PATTERN.test(normalized)) {
    throw new Error("Invalid Slack file ID");
  }
  const found = await conversationContainsFile(
    deps.client,
    deps.ops,
    channel,
    threadTs,
    normalized,
    signal,
  );
  if (!found) {
    throw new Error(`Slack file ${normalized} was not found in this conversation`);
  }
  const result = await ingestSlackFiles(
    deps.client,
    deps.botToken,
    [{ id: normalized }],
    deps.fetch,
    signal,
  );
  const attachment = result.attachments[0];
  if (!attachment) {
    throw new Error(result.warnings[0] ?? `Failed to read Slack file ${normalized}`);
  }
  return attachment;
}
