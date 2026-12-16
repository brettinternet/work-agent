import type { Database } from "bun:sqlite";
import type { ConversationSummary } from "./agent.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";
import {
  channelThreadIntent,
  conversationId,
  dedicatedChannelIntent,
  isSupportedChannelMessage,
  isSupportedDirectMessage,
  stripBotMention,
} from "./messages.ts";
import { SlackCatchUpStore } from "./slack-catch-up-store.ts";
import {
  errorType,
  eventAttachmentContext,
  eventFiles,
  type InboundSlackMessage,
  type SlackClient,
  type SlackConversation,
  type SlackHistoryMessage,
  type SlackOperationRunner,
  slackApiError,
} from "./slack-transport.ts";
import type { ThreadReplyStore } from "./thread-reply-store.ts";

const DEFAULT_CATCH_UP_LOOKBACK_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_CATCH_UP_COOLDOWN_MS = 5 * 60 * 1_000;
const DEFAULT_CATCH_UP_MAX_MESSAGES = 10;
const DEFAULT_CATCH_UP_MAX_HISTORY_REQUESTS = 25;
const INACCESSIBLE_CATCH_UP_ERRORS = new Set([
  "channel_not_found",
  "not_in_channel",
  "thread_not_found",
]);

export interface SlackCatchUpConfig {
  db: Database;
  lookbackMs?: number;
  cooldownMs?: number;
  maxMessages?: number;
  maxHistoryRequests?: number;
  now?: () => number;
}

interface CatchUpTarget {
  channel: string;
  threadTs?: string;
  directMessage: boolean;
  handledThrough?: number;
}

interface CatchUpCandidate extends InboundSlackMessage {
  explicitRejoin?: boolean;
  timestamp: number;
  key: string;
}

export interface SlackCatchUpDeps {
  config?: SlackCatchUpConfig;
  client: SlackClient;
  ops: SlackOperationRunner;
  isUserAllowed: (userId: string) => boolean | Promise<boolean>;
  dedicatedChannelIds?: ReadonlySet<string>;
  threadReplies: ThreadReplyStore;
  listConversations?: () => Promise<ConversationSummary[]>;
  getBotIdentity: () => { botUserId: string; botId?: string };
  acceptEvent: (
    eventId: string,
    channel: string,
    messageTs: string,
    clientMessageId?: string,
  ) => boolean;
  rememberOwnedChannelThread: (id: string) => void;
  dispatch: (candidate: InboundSlackMessage) => Promise<void>;
  operatorLog?: LogWriter;
}

export class SlackCatchUp {
  private store: SlackCatchUpStore | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: SlackCatchUpDeps) {}

  schedule(): void {
    const config = this.deps.config;
    if (!config) return;
    const now = config.now ?? Date.now;
    try {
      const startupNow = now();
      this.store = new SlackCatchUpStore(config.db, startupNow, this.deps.operatorLog);
      for (const channelId of this.deps.dedicatedChannelIds ?? []) {
        this.store.ensureDedicatedSince(channelId, startupNow);
      }
    } catch (error) {
      this.reportError("Unable to initialize Slack catch-up state", error);
      return;
    }
    const cooldownMs = config.cooldownMs ?? DEFAULT_CATCH_UP_COOLDOWN_MS;
    const delayMs = Math.max(0, this.store.lastReconciledAt + cooldownMs - now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.reconcileMissedMessages();
    }, delayMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  markProcessed(message: Pick<InboundSlackMessage, "channel" | "messageTs">): void {
    try {
      this.store?.markProcessed(
        `${message.channel}:${message.messageTs}`,
        (this.deps.config?.now ?? Date.now)(),
      );
    } catch (error) {
      this.reportError("Unable to save processed Slack message state", error);
    }
  }

  private async reconcileMissedMessages(): Promise<void> {
    const config = this.deps.config;
    const store = this.store;
    if (!config || !store || this.deps.ops.isStopping) return;
    const now = config.now ?? Date.now;
    const reconciliationAt = now();
    const lookbackMs = config.lookbackMs ?? DEFAULT_CATCH_UP_LOOKBACK_MS;
    const oldestAt = Math.max(store.lastReconciledAt, reconciliationAt - lookbackMs);
    const targets: CatchUpTarget[] = [];
    let complete = true;

    try {
      const conversations = await this.deps.listConversations?.();
      for (const conversation of conversations ?? []) {
        if (conversation.conversationId.startsWith("dm:")) {
          targets.push({
            channel: conversation.conversationId.slice(3),
            directMessage: true,
            handledThrough: conversation.lastActiveAt,
          });
          continue;
        }
        const separator = conversation.conversationId.indexOf(":");
        if (separator > 0) {
          targets.push({
            channel: conversation.conversationId.slice(0, separator),
            threadTs: conversation.conversationId.slice(separator + 1),
            directMessage: false,
            handledThrough: conversation.lastActiveAt,
          });
        }
      }
    } catch (error) {
      complete = false;
      this.reportError("Unable to list existing conversations for Slack catch-up", error);
    }

    try {
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const response = await this.deps.ops.slackOperation(
          this.deps.client.users.conversations({
            types: "public_channel,private_channel,im",
            exclude_archived: true,
            limit: 200,
            ...(cursor ? { cursor } : {}),
          }),
        );
        const conversations = (response.channels ?? []) as SlackConversation[];
        for (const conversation of conversations.filter((item) => item.is_im)) {
          if (conversation.id) targets.push({ channel: conversation.id, directMessage: true });
        }
        for (const conversation of conversations.filter((item) => !item.is_im)) {
          if (conversation.id) targets.push({ channel: conversation.id, directMessage: false });
        }
        cursor = response.response_metadata?.next_cursor || undefined;
        if (!cursor) break;
      }
    } catch (error) {
      complete = false;
      this.reportError("Unable to list Slack conversations for catch-up", error);
    }

    for (const channelId of this.deps.dedicatedChannelIds ?? []) {
      targets.push({ channel: channelId, directMessage: false });
    }

    const uniqueTargets = targets
      .filter(
        (target, index) =>
          targets.findIndex(
            (candidate) =>
              candidate.channel === target.channel && candidate.threadTs === target.threadTs,
          ) === index,
      )
      .sort((left, right) => {
        const priority = (target: CatchUpTarget): number =>
          target.directMessage
            ? 0
            : this.isDedicatedChannel(target.channel)
              ? 1
              : target.threadTs
                ? 2
                : 3;
        return priority(left) - priority(right);
      });
    const historyRequestLimit = config.maxHistoryRequests ?? DEFAULT_CATCH_UP_MAX_HISTORY_REQUESTS;
    const candidates: CatchUpCandidate[] = [];
    let historyRequests = 0;
    const { botUserId } = this.deps.getBotIdentity();
    for (const target of uniqueTargets) {
      if (this.deps.ops.isStopping) return;
      const targetOldestAt = this.isDedicatedChannel(target.channel)
        ? Math.max(oldestAt, store.ensureDedicatedSince(target.channel, reconciliationAt))
        : oldestAt;
      if (targetOldestAt >= reconciliationAt) continue;
      if (historyRequests >= historyRequestLimit) {
        complete = false;
        break;
      }
      historyRequests++;
      try {
        const messages = target.threadTs
          ? (
              await this.deps.ops.slackOperation(
                this.deps.client.conversations.replies({
                  channel: target.channel,
                  ts: target.threadTs,
                  oldest: String(targetOldestAt / 1_000),
                  latest: String(reconciliationAt / 1_000),
                  inclusive: false,
                  limit: 100,
                }),
              )
            ).messages
          : (
              await this.deps.ops.slackOperation(
                this.deps.client.conversations.history({
                  channel: target.channel,
                  oldest: String(targetOldestAt / 1_000),
                  latest: String(reconciliationAt / 1_000),
                  inclusive: false,
                  limit: 100,
                }),
              )
            ).messages;
        const boundedMessages = ((messages ?? []) as SlackHistoryMessage[]).filter((message) => {
          const timestamp = Number(message.ts) * 1_000;
          return (
            Number.isFinite(timestamp) &&
            timestamp > targetOldestAt &&
            timestamp < reconciliationAt &&
            timestamp > (target.handledThrough ?? 0)
          );
        });
        if (target.directMessage || target.threadTs) {
          const newestFirst = [...boundedMessages].sort(
            (left, right) => Number(right.ts) - Number(left.ts),
          );
          for (const message of newestFirst) {
            if (this.isOwnBotMessage(message)) break;
            const candidate = await this.catchUpCandidate(target, message);
            if (!candidate) continue;
            if (!store.hasProcessed(candidate.key)) candidates.push(candidate);
            break;
          }
        } else {
          for (const message of boundedMessages) {
            if (this.deps.ops.isStopping) return;
            const candidate = await this.catchUpCandidate(target, message);
            if (!candidate || store.hasProcessed(candidate.key)) continue;
            if ((message.reply_count ?? 0) > 0) {
              if (message.reply_users?.includes(botUserId)) continue;
              if (historyRequests >= historyRequestLimit) {
                complete = false;
                break;
              }
              historyRequests++;
              const threadTs = candidate.threadTs ?? message.ts!;
              try {
                const replies = (
                  await this.deps.ops.slackOperation(
                    this.deps.client.conversations.replies({
                      channel: target.channel,
                      ts: threadTs,
                      limit: 100,
                    }),
                  )
                ).messages as SlackHistoryMessage[] | undefined;
                if ((replies ?? []).some((reply) => this.isOwnBotMessage(reply))) continue;
              } catch (error) {
                const apiError = slackApiError(error);
                if (apiError && INACCESSIBLE_CATCH_UP_ERRORS.has(apiError)) continue;
                complete = false;
                this.reportError("Unable to read a Slack thread during catch-up", error);
                continue;
              }
            }
            candidates.push(candidate);
          }
        }
      } catch (error) {
        const apiError = slackApiError(error);
        if (apiError && INACCESSIBLE_CATCH_UP_ERRORS.has(apiError)) continue;
        complete = false;
        this.reportError("Unable to read a Slack conversation during catch-up", error);
      }
    }

    const maxMessages = config.maxMessages ?? DEFAULT_CATCH_UP_MAX_MESSAGES;
    const selected = candidates
      .filter(
        (candidate, index) =>
          candidates.findIndex((message) => message.key === candidate.key) === index,
      )
      .sort((left, right) => left.timestamp - right.timestamp)
      .slice(-maxMessages);
    const dispatched: CatchUpCandidate[] = [];
    for (const candidate of selected) {
      if (this.deps.ops.isStopping) return;
      if (
        !this.deps.acceptEvent(
          `catch-up:${candidate.key}`,
          candidate.channel,
          candidate.messageTs,
          candidate.clientMessageId,
        )
      ) {
        continue;
      }
      if (candidate.threadTs && !candidate.directMessage) {
        this.deps.rememberOwnedChannelThread(conversationId(candidate.channel, candidate.threadTs));
      }
      if (candidate.threadTs && candidate.explicitRejoin) {
        this.deps.threadReplies.setOwner(
          conversationId(candidate.channel, candidate.threadTs),
          candidate.requesterId,
        );
      }
      if (candidate.pendingAnswer && candidate.threadTs) {
        this.deps.threadReplies.clear(conversationId(candidate.channel, candidate.threadTs));
      }
      dispatched.push(candidate);
    }
    if (complete && !this.deps.ops.isStopping) {
      store.markReconciled(reconciliationAt, reconciliationAt - lookbackMs);
    }
    for (const candidate of dispatched) {
      void this.deps
        .dispatch(candidate)
        .catch((error) => this.reportError("Unable to handle caught-up Slack message", error));
    }
  }

  private isDedicatedChannel(channel: string): boolean {
    return this.deps.dedicatedChannelIds?.has(channel) ?? false;
  }

  private isOwnBotMessage(message: SlackHistoryMessage): boolean {
    const { botUserId, botId } = this.deps.getBotIdentity();
    return (
      (Boolean(botUserId) && message.user === botUserId) ||
      (Boolean(botId) && message.bot_id === botId)
    );
  }

  private async catchUpCandidate(
    target: CatchUpTarget,
    message: SlackHistoryMessage,
  ): Promise<CatchUpCandidate | undefined> {
    if (
      !message.ts ||
      !Number.isFinite(Number(message.ts)) ||
      !message.user ||
      message.bot_id ||
      !(await this.deps.isUserAllowed(message.user))
    ) {
      return undefined;
    }
    const supported = target.directMessage
      ? isSupportedDirectMessage(message.subtype)
      : isSupportedChannelMessage(message.subtype);
    if (!supported) return undefined;
    const { botUserId } = this.deps.getBotIdentity();
    const dedicatedChannel = !target.directMessage && this.isDedicatedChannel(target.channel);
    const rawText = message.text ?? "";
    const files = eventFiles(message);
    const attachmentContext = eventAttachmentContext(message);
    let prompt = rawText;
    let threadTs = target.threadTs;
    let pendingAnswer = false;
    let isDedicatedTopLevel = false;
    if (!target.directMessage && target.threadTs) {
      const id = conversationId(target.channel, target.threadTs);
      pendingAnswer = this.deps.threadReplies.expects(id, message.user);
      const intent = dedicatedChannel
        ? dedicatedChannelIntent(
            rawText,
            botUserId,
            pendingAnswer,
            !this.deps.threadReplies.hasOwner(id) ||
              this.deps.threadReplies.isOwner(id, message.user),
            files.length > 0 || Boolean(attachmentContext),
          )
        : channelThreadIntent(
            rawText,
            botUserId,
            pendingAnswer,
            this.deps.threadReplies.isOwner(id, message.user),
          );
      if (!intent.respond) return undefined;
      prompt = intent.prompt;
    } else if (!target.directMessage && dedicatedChannel) {
      const existingThreadTs =
        message.thread_ts && message.thread_ts !== message.ts ? message.thread_ts : undefined;
      isDedicatedTopLevel = !existingThreadTs;
      threadTs = existingThreadTs ?? message.ts;
      const id = conversationId(target.channel, threadTs);
      pendingAnswer = existingThreadTs ? this.deps.threadReplies.expects(id, message.user) : false;
      const intent = dedicatedChannelIntent(
        rawText,
        botUserId,
        pendingAnswer,
        !existingThreadTs ||
          !this.deps.threadReplies.hasOwner(id) ||
          this.deps.threadReplies.isOwner(id, message.user),
        files.length > 0 || Boolean(attachmentContext),
      );
      if (!intent.respond) return undefined;
      prompt = intent.prompt;
    } else if (!target.directMessage) {
      const mention = `<@${botUserId}>`;
      if (!rawText.includes(mention)) return undefined;
      prompt = stripBotMention(rawText, botUserId);
      threadTs = message.thread_ts ?? message.ts;
    }
    if (!prompt && !attachmentContext && files.length === 0) return undefined;
    return {
      requestId: `catch-up:${target.channel}:${message.ts}`,
      channel: target.channel,
      messageTs: message.ts,
      threadTs,
      requesterId: message.user,
      prompt,
      files,
      ...(attachmentContext ? { attachmentContext } : {}),
      directMessage: target.directMessage,
      ...(dedicatedChannel ? { dedicatedChannel } : {}),
      ...(pendingAnswer ? { pendingAnswer } : {}),
      ...(!target.directMessage &&
      (isDedicatedTopLevel ||
        rawText.includes(`<@${botUserId}>`) ||
        /^\s*laptop\s*[:,]/i.test(rawText))
        ? { explicitRejoin: true }
        : {}),
      timestamp: Number(message.ts) * 1_000,
      key: `${target.channel}:${message.ts}`,
      ...(message.client_msg_id ? { clientMessageId: message.client_msg_id } : {}),
    };
  }

  private reportError(message: string, error: unknown): void {
    const apiError = slackApiError(error);
    (this.deps.operatorLog ?? writeStructuredLog)({
      event: "operator_error",
      component: "slack",
      message,
      error_type: errorType(error),
      ...(apiError ? { error_code: apiError } : {}),
    });
  }
}
