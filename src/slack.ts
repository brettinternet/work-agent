import type { Database } from "bun:sqlite";
import { App, LogLevel, SocketModeReceiver } from "@slack/bolt";
import type { AbuseGate } from "./abuse-gate.ts";
import type {
  CancellableAgentBackend,
  ConversationDetails,
  DirectMessage,
  DirectMessageReceipt,
} from "./agent.ts";
import type { AutomationService } from "./automations.ts";
import type {
  ChannelInviteReceipt,
  ChannelKickReceipt,
  ChannelMembersResult,
  ChannelPurposeReceipt,
  ChannelTopicReceipt,
  CreateChannelInput,
  CreateChannelResult,
} from "./channel-admin-tool.ts";
import type { SlackUserAccessMode } from "./config.ts";
import type { DmAuditConversationsPage, DmAuditMessagesPage, DmAuditQuery } from "./dm-audit.ts";
import type { OperatorEscalationInput, OperatorEscalationReceipt } from "./escalation.ts";
import { EventDeduplicator } from "./event-deduplicator.ts";
import type { HealthState } from "./health.ts";
import { type LogWriter, type RequestLogWriter, writeStructuredLog } from "./log.ts";
import {
  channelThreadIntent,
  conversationId,
  dedicatedChannelIntent,
  isSupportedChannelMessage,
  isSupportedDirectMessage,
  stripBotMention,
} from "./messages.ts";
import type { ScheduleService } from "./schedules.ts";
import { SlackCatchUp, type SlackCatchUpConfig } from "./slack-catch-up.ts";
import {
  createSlackChannel,
  inviteSlackChannelMember,
  kickSlackChannelMember,
  listSlackChannelMembers,
  type SlackChannelAdminDeps,
  setSlackChannelPurpose,
  setSlackChannelTopic,
} from "./slack-channel-admin.ts";
import {
  loadWorkspaceEmoji,
  publishSlackOperatorExchange,
  uploadSlackFile,
  uploadSlackVisual,
} from "./slack-delivery.ts";
import {
  auditSlackDmMessages,
  listSlackDmAuditConversations,
  sendSlackDirectMessage,
} from "./slack-dm.ts";
import {
  inspectSlackConversation,
  readSlackThreadFile,
  readSlackThreadHistoryPage,
} from "./slack-inspection.ts";
import { SlackRequestPipeline } from "./slack-request.ts";
import {
  eventAttachmentContext,
  eventFiles,
  SlackAuthenticationError,
  type SlackClient,
  SlackOperationRunner,
  userFacingAgentError,
} from "./slack-transport.ts";
import { resolveUserAllowed, type SlackUserAccessPolicy } from "./slack-user-access.ts";
import { SlackUserDirectory, slackDirectoryUserFromApi } from "./slack-user-directory.ts";
import { ThreadReplyStore } from "./thread-reply-store.ts";

export { SlackAuthenticationError, userFacingAgentError };

interface SlackAgentOptions {
  botToken: string;
  appToken: string;
  userAccessMode?: SlackUserAccessMode;
  allowedUserIds: ReadonlySet<string>;
  blockedUserIds?: ReadonlySet<string>;
  operatorUserIds?: ReadonlySet<string>;
  dedicatedChannelIds?: ReadonlySet<string>;
  agent: CancellableAgentBackend;
  /** Rejects abusive or unauthorized high-budget requests before any work starts. */
  abuse?: AbuseGate;
  schedules?: ScheduleService;
  automations?: AutomationService;
  escalateToOperator?: (
    input: OperatorEscalationInput,
    requesterId: string,
    conversation: string,
    signal?: AbortSignal,
  ) => Promise<OperatorEscalationReceipt>;
  userDirectory?: SlackUserDirectory;
  maxOwnedChannelThreads?: number;
  fetch?: typeof fetch;
  log?: RequestLogWriter;
  operatorLog?: LogWriter;
  operatorError?: (message: string, context: { requestId: string; errorType: string }) => void;
  health?: HealthState;
  random?: () => number;
  appDb?: Database;
  catchUp?: SlackCatchUpConfig;
}

const MISSING_CONVERSATION_TTL_MS = 60_000;
const DEFAULT_MAX_OWNED_CHANNEL_THREADS = 1_000;

export class SlackAgent {
  private readonly app: App;
  private readonly ops: SlackOperationRunner;
  private readonly events = new EventDeduplicator();
  private readonly denials: EventDeduplicator;
  private readonly missingConversations = new Map<string, number>();
  private readonly ownedChannelThreads = new Set<string>();
  private readonly maxOwnedChannelThreads: number;
  private readonly threadReplies: ThreadReplyStore;
  private readonly receiver: SocketModeReceiver;
  private readonly userDirectory: SlackUserDirectory;
  private readonly dedicatedChannelIds: ReadonlySet<string>;
  private readonly catchUp: SlackCatchUp;
  private readonly requests: SlackRequestPipeline;
  private workspaceEmojiNames: string[] = [];
  private botUserId = "";
  private botId?: string;
  private workspaceTeamId?: string;

  constructor(private readonly options: SlackAgentOptions) {
    this.maxOwnedChannelThreads = Math.max(
      1,
      Math.floor(options.maxOwnedChannelThreads ?? DEFAULT_MAX_OWNED_CHANNEL_THREADS),
    );
    this.dedicatedChannelIds = options.dedicatedChannelIds ?? new Set();
    this.userDirectory =
      options.userDirectory ?? new SlackUserDirectory({ botToken: options.botToken });
    this.ops = new SlackOperationRunner({
      health: options.health,
      operatorLog: options.operatorLog,
      operatorError: options.operatorError,
    });
    this.denials = new EventDeduplicator({
      db: options.appDb,
      scope: "slack-denials",
      log: options.operatorLog,
    });
    this.threadReplies = new ThreadReplyStore(options.appDb, undefined, options.operatorLog);
    this.receiver = new SocketModeReceiver({ appToken: options.appToken });
    this.receiver.client.on("connecting", () => options.health?.setSlackConnection("connecting"));
    this.receiver.client.on("connected", () => options.health?.setSlackConnection("connected"));
    this.receiver.client.on("reconnecting", () =>
      options.health?.setSlackConnection("reconnecting"),
    );
    this.receiver.client.on("disconnecting", () =>
      options.health?.setSlackConnection("disconnecting"),
    );
    this.receiver.client.on("disconnected", () =>
      options.health?.setSlackConnection("disconnected"),
    );
    this.app = new App({
      token: options.botToken,
      receiver: this.receiver,
      logLevel: LogLevel.INFO,
    });
    this.requests = new SlackRequestPipeline({
      botToken: options.botToken,
      appClient: this.app.client,
      agent: options.agent,
      ops: this.ops,
      isUserAllowed: (userId) => this.isUserAllowed(userId),
      operatorUserIds: options.operatorUserIds,
      dedicatedChannelIds: this.dedicatedChannelIds,
      threadReplies: this.threadReplies,
      getWorkspaceEmojiNames: () => this.workspaceEmojiNames,
      markProcessed: (message) => this.catchUp.markProcessed(message),
      readThreadHistoryPage: (channel, threadTs, opts, signal) =>
        readSlackThreadHistoryPage(this.inspectionDeps(), channel, threadTs, opts, signal),
      readThreadFile: (channel, threadTs, fileId, signal) =>
        readSlackThreadFile(
          {
            client: this.app.client,
            ops: this.ops,
            botToken: options.botToken,
            fetch: options.fetch,
          },
          channel,
          threadTs,
          fileId,
          signal,
        ),
      sendDirectMessage: (directMessage, requesterId, signal) =>
        this.sendDirectMessage(directMessage, requesterId, signal),
      sendVisual: (channel, threadTs, visual, allowedUserMentions, signal) =>
        uploadSlackVisual(
          this.app.client,
          this.ops,
          channel,
          threadTs,
          visual,
          allowedUserMentions,
          options.operatorLog,
          signal,
        ),
      uploadFile: (channel, threadTs, file, allowedUserMentions, signal) =>
        uploadSlackFile(
          this.app.client,
          this.ops,
          channel,
          threadTs,
          file,
          allowedUserMentions,
          options.operatorLog,
          signal,
        ),
      escalateToOperator: options.escalateToOperator,
      abuse: options.abuse,
      schedules: options.schedules,
      automations: options.automations,
      channelAdmin: {
        members: (channel, signal) => this.listChannelMembers(channel, signal),
        invite: (channel, userId, actor, signal) =>
          this.inviteChannelMember(channel, userId, actor, signal),
        kick: (channel, userId, actor, signal) =>
          this.kickChannelMember(channel, userId, actor, signal),
        setTopic: (channel, topic, actor, signal) =>
          this.setChannelTopic(channel, topic, actor, signal),
        setPurpose: (channel, purpose, actor, signal) =>
          this.setChannelPurpose(channel, purpose, actor, signal),
      },
      fetch: options.fetch,
      health: options.health,
      random: options.random,
      log: options.log,
      operatorLog: options.operatorLog,
    });
    this.catchUp = new SlackCatchUp({
      config: options.catchUp,
      client: this.app.client,
      ops: this.ops,
      isUserAllowed: (userId) => this.isUserAllowed(userId),
      dedicatedChannelIds: this.dedicatedChannelIds,
      threadReplies: this.threadReplies,
      listConversations: options.agent.listConversations
        ? () => options.agent.listConversations!()
        : undefined,
      getBotIdentity: () => ({ botUserId: this.botUserId, botId: this.botId }),
      acceptEvent: (eventId, channel, messageTs, clientMessageId) =>
        this.acceptEvent(eventId, channel, messageTs, clientMessageId),
      rememberOwnedChannelThread: (id) => this.rememberOwnedChannelThread(id),
      dispatch: (candidate) => this.requests.respondWithinLimit(this.app.client, candidate),
      operatorLog: options.operatorLog,
    });

    this.registerAppMentionHandler();
    this.registerMessageHandler();
  }

  async start(): Promise<void> {
    let authentication: Awaited<ReturnType<typeof this.app.client.auth.test>>;
    try {
      authentication = await this.ops.slackOperation(
        this.app.client.auth.test({ token: this.options.botToken }),
      );
    } catch {
      throw new SlackAuthenticationError();
    }
    if (!authentication.user_id) throw new SlackAuthenticationError();
    this.botUserId = authentication.user_id;
    this.botId = authentication.bot_id;
    this.workspaceTeamId = authentication.team_id || undefined;
    this.workspaceEmojiNames = await loadWorkspaceEmoji(
      this.app.client,
      this.ops,
      this.options.operatorLog,
    );
    await this.app.start();
    this.catchUp.schedule();
    (this.options.operatorLog ?? writeStructuredLog)({
      event: "startup",
      component: "slack",
      outcome: "connected",
    });
  }

  async leaveChannel(channel: string): Promise<void> {
    await this.ops.slackOperation(this.app.client.conversations.leave({ channel }));
  }

  async createChannel(
    input: CreateChannelInput,
    actor?: string,
    signal?: AbortSignal,
  ): Promise<CreateChannelResult> {
    return createSlackChannel(this.channelAdminDeps(), input, actor, signal);
  }

  async listChannelMembers(channel: string, signal?: AbortSignal): Promise<ChannelMembersResult> {
    return listSlackChannelMembers(this.channelAdminDeps(), channel, signal);
  }

  async inviteChannelMember(
    channel: string,
    userId: string,
    actor?: string,
    signal?: AbortSignal,
  ): Promise<ChannelInviteReceipt> {
    return inviteSlackChannelMember(this.channelAdminDeps(), channel, userId, actor, signal);
  }

  async kickChannelMember(
    channel: string,
    userId: string,
    actor?: string,
    signal?: AbortSignal,
  ): Promise<ChannelKickReceipt> {
    return kickSlackChannelMember(this.channelAdminDeps(), channel, userId, actor, signal);
  }

  async setChannelTopic(
    channel: string,
    topic: string,
    actor?: string,
    signal?: AbortSignal,
  ): Promise<ChannelTopicReceipt> {
    return setSlackChannelTopic(this.channelAdminDeps(), channel, topic, actor, signal);
  }

  async setChannelPurpose(
    channel: string,
    purpose: string,
    actor?: string,
    signal?: AbortSignal,
  ): Promise<ChannelPurposeReceipt> {
    return setSlackChannelPurpose(this.channelAdminDeps(), channel, purpose, actor, signal);
  }

  private userAccessPolicy(): SlackUserAccessPolicy {
    return {
      mode: this.options.userAccessMode ?? "allowlist",
      allowedUserIds: this.options.allowedUserIds,
      blockedUserIds: this.options.blockedUserIds ?? new Set(),
      operatorUserIds: this.options.operatorUserIds ?? new Set(),
      workspaceTeamId: this.workspaceTeamId,
    };
  }

  async isUserAllowed(userId: string, client: SlackClient = this.app.client): Promise<boolean> {
    return resolveUserAllowed(this.userAccessPolicy(), userId, (id) =>
      this.userDirectory.getUser(id, async (lookupId) => {
        const response = await this.ops.bestEffortSlackOperation(
          client.users.info({ user: lookupId }),
        );
        return response?.user ? slackDirectoryUserFromApi(response.user, lookupId) : undefined;
      }),
    );
  }

  private channelAdminDeps(): SlackChannelAdminDeps {
    return {
      client: this.app.client,
      ops: this.ops,
      userDirectory: this.userDirectory,
      botUserId: this.botUserId,
      userAccess: this.userAccessPolicy(),
      operatorUserIds: this.options.operatorUserIds ?? new Set(),
      dedicatedChannelIds: this.dedicatedChannelIds,
      operatorLog: this.options.operatorLog,
    };
  }

  async stop(): Promise<void> {
    this.ops.stop();
    this.catchUp.stop();
    await this.app.stop();
  }

  async publishOperatorExchange(
    conversation: string,
    prompt: string,
    response: string,
  ): Promise<void> {
    await publishSlackOperatorExchange(
      this.app.client,
      this.ops,
      this.options.operatorLog,
      conversation,
      prompt,
      response,
    );
  }

  async sendDirectMessage(
    message: DirectMessage,
    requesterId?: string,
    signal?: AbortSignal,
  ): Promise<DirectMessageReceipt> {
    return sendSlackDirectMessage(
      {
        client: this.app.client,
        ops: this.ops,
        userDirectory: this.userDirectory,
        botUserId: this.botUserId,
        botId: this.botId,
        operatorLog: this.options.operatorLog,
      },
      message,
      requesterId,
      signal,
    );
  }

  async listDmAuditConversations(cursor?: string): Promise<DmAuditConversationsPage> {
    return listSlackDmAuditConversations(this.app.client, this.ops, cursor);
  }

  async auditDmMessages(query: DmAuditQuery): Promise<DmAuditMessagesPage> {
    return auditSlackDmMessages(
      {
        client: this.app.client,
        ops: this.ops,
        botUserId: this.botUserId,
        botId: this.botId,
      },
      query,
    );
  }

  async inspectConversation(
    conversation: string,
    historyLimit: number,
  ): Promise<ConversationDetails> {
    return inspectSlackConversation(this.inspectionDeps(), conversation, historyLimit);
  }

  private inspectionDeps() {
    return {
      client: this.app.client,
      ops: this.ops,
      userDirectory: this.userDirectory,
      botUserId: this.botUserId,
    };
  }

  private registerAppMentionHandler(): void {
    this.app.event("app_mention", async ({ body, event, client }) => {
      if (!event.user || event.bot_id) return;
      const threadTs = event.thread_ts ?? event.ts;
      if (!(await this.isUserAllowed(event.user, client))) {
        if (this.acceptEvent(body.event_id, event.channel, event.ts, event.client_msg_id)) {
          await this.deny(client, event.channel, threadTs, event.user, event.ts);
        }
        return;
      }
      const prompt = stripBotMention(event.text, this.botUserId);
      const files = eventFiles(event);
      const attachmentContext = eventAttachmentContext(event);
      if (
        (!prompt && files.length === 0 && !attachmentContext) ||
        !this.acceptEvent(body.event_id, event.channel, event.ts, event.client_msg_id)
      )
        return;
      const id = conversationId(event.channel, threadTs);
      const dedicatedChannel = this.dedicatedChannelIds.has(event.channel);
      this.rememberOwnedChannelThread(id);
      this.threadReplies.setOwner(id, event.user);
      this.threadReplies.clear(id);
      await this.requests.respondWithinLimit(client, {
        requestId: body.event_id,
        channel: event.channel,
        messageTs: event.ts,
        threadTs,
        requesterId: event.user,
        prompt,
        files,
        ...(attachmentContext ? { attachmentContext } : {}),
        directMessage: false,
        ...(dedicatedChannel ? { dedicatedChannel } : {}),
        ...(event.client_msg_id ? { clientMessageId: event.client_msg_id } : {}),
      });
    });
  }

  private registerMessageHandler(): void {
    this.app.event("message", async ({ body, event, client }) => {
      if (!("user" in event) || !event.user || ("bot_id" in event && event.bot_id)) return;
      const directMessage = event.channel_type === "im";
      if (
        !(directMessage
          ? isSupportedDirectMessage(event.subtype)
          : isSupportedChannelMessage(event.subtype))
      )
        return;
      const dedicatedChannel = !directMessage && this.dedicatedChannelIds.has(event.channel);
      const existingThreadTs = "thread_ts" in event ? event.thread_ts : undefined;
      if (!directMessage && !dedicatedChannel) {
        if (
          !existingThreadTs ||
          !(await this.ownsChannelThread(conversationId(event.channel, existingThreadTs)))
        )
          return;
      }
      const threadTs = directMessage
        ? existingThreadTs
        : dedicatedChannel
          ? (existingThreadTs ?? event.ts)
          : existingThreadTs;
      const clientMessageId = "client_msg_id" in event ? event.client_msg_id : undefined;
      if (!(await this.isUserAllowed(event.user, client))) {
        if (
          directMessage &&
          this.acceptEvent(body.event_id, event.channel, event.ts, clientMessageId)
        ) {
          await this.deny(client, event.channel, threadTs, event.user, event.ts);
        }
        return;
      }
      const rawText = "text" in event ? (event.text ?? "") : "";
      const files = eventFiles(event);
      const attachmentContext = eventAttachmentContext(event);
      const id = conversationId(event.channel, threadTs);
      const pendingAnswer = !directMessage && this.threadReplies.expects(id, event.user);
      const intent = directMessage
        ? { prompt: rawText, respond: true }
        : dedicatedChannel
          ? dedicatedChannelIntent(
              rawText,
              this.botUserId,
              pendingAnswer,
              !existingThreadTs ||
                !this.threadReplies.hasOwner(id) ||
                this.threadReplies.isOwner(id, event.user),
              files.length > 0 || Boolean(attachmentContext),
            )
          : channelThreadIntent(
              rawText,
              this.botUserId,
              pendingAnswer,
              this.threadReplies.isOwner(id, event.user),
            );
      if (
        (!intent.prompt && files.length === 0 && !attachmentContext) ||
        !intent.respond ||
        !this.acceptEvent(body.event_id, event.channel, event.ts, clientMessageId)
      )
        return;
      if (dedicatedChannel) {
        this.rememberOwnedChannelThread(id);
      }
      if (
        !directMessage &&
        ((dedicatedChannel && !existingThreadTs) ||
          rawText.includes(`<@${this.botUserId}>`) ||
          /^\s*laptop\s*[:,]/i.test(rawText))
      ) {
        this.threadReplies.setOwner(id, event.user);
      }
      this.threadReplies.clear(id);
      await this.requests.respondWithinLimit(client, {
        requestId: body.event_id,
        channel: event.channel,
        messageTs: event.ts,
        threadTs,
        requesterId: event.user,
        prompt: intent.prompt,
        files,
        ...(attachmentContext ? { attachmentContext } : {}),
        directMessage,
        ...(dedicatedChannel ? { dedicatedChannel } : {}),
        ...(pendingAnswer ? { pendingAnswer } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
      });
    });
  }

  private rememberOwnedChannelThread(id: string): void {
    this.ownedChannelThreads.delete(id);
    this.ownedChannelThreads.add(id);
    while (this.ownedChannelThreads.size > this.maxOwnedChannelThreads) {
      const oldest = this.ownedChannelThreads.values().next().value;
      if (oldest === undefined) break;
      this.ownedChannelThreads.delete(oldest);
    }
  }

  private async ownsChannelThread(id: string): Promise<boolean> {
    if (this.ownedChannelThreads.has(id)) {
      this.rememberOwnedChannelThread(id);
      return true;
    }

    const now = Date.now();
    for (const [conversationId, expiresAt] of this.missingConversations) {
      if (expiresAt <= now) this.missingConversations.delete(conversationId);
    }
    if (this.missingConversations.has(id)) return false;

    if (!(await this.options.agent.hasConversation?.(id))) {
      this.missingConversations.set(id, now + MISSING_CONVERSATION_TTL_MS);
      return false;
    }

    this.rememberOwnedChannelThread(id);
    return true;
  }

  private acceptEvent(
    eventId: string,
    channel: string,
    messageTs: string,
    clientMessageId?: string,
  ): boolean {
    return this.events.accept([
      `event:${eventId}`,
      `message:${channel}:${clientMessageId ?? messageTs}`,
    ]);
  }

  /** Explains the denial once, then uses a quiet reaction for later messages in the dedupe window. */
  private async deny(
    client: SlackClient,
    channel: string,
    threadTs: string | undefined,
    userId: string,
    messageTs: string,
  ): Promise<void> {
    (this.options.operatorLog ?? writeStructuredLog)({ event: "unauthorized", channel });
    if (this.denials.accept([`deny:${conversationId(channel, threadTs)}:${userId}`])) {
      await this.ops.bestEffortChatOperation(() =>
        client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text: "You are not authorized to use this agent.",
        }),
      );
      return;
    }
    await this.ops.bestEffortSlackOperation(
      client.reactions.add({ channel, timestamp: messageTs, name: "no_entry" }),
    );
  }
}
