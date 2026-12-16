import type { AbuseGate } from "./abuse-gate.ts";
import {
  type AgentAdmission,
  type AgentAttachment,
  AgentBudgetExceededError,
  AgentCancelledError,
  type AgentCommand,
  type AgentRunObserver,
  type CancellableAgentBackend,
  type DirectMessage,
  type DirectMessageReceipt,
  type OutboundFileUpload,
  type OutboundFileUploadReceipt,
  type ThreadHistoryOptions,
  type ThreadHistoryPage,
  type VisualUpload,
  type VisualUploadReceipt,
} from "./agent.ts";
import type { AutomationService } from "./automations.ts";
import type { OperatorEscalationInput, OperatorEscalationReceipt } from "./escalation.ts";
import { EventDeduplicator } from "./event-deduplicator.ts";
import type { HealthState } from "./health.ts";
import { type LogWriter, type RequestLogWriter, writeStructuredLog } from "./log.ts";
import {
  awaitsThreadReply,
  CHANNEL_REPLY_GUIDANCE,
  CHANNEL_REPLY_LIMIT,
  channelSummaryPrompt,
  conversationId,
  DEDICATED_CHANNEL_REPLY_GUIDANCE,
  DEDICATED_CHANNEL_REPLY_LIMIT,
  DM_REPLY_GUIDANCE,
  HELP_MESSAGE,
  needsChannelSummary,
  parseSlackCommand,
  TRUNCATION_MARKER,
  threadReplyRecipient,
} from "./messages.ts";
import type { ScheduleService } from "./schedules.ts";
import { deliverSlackRequest, startWorkingReaction } from "./slack-delivery.ts";
import { ingestSlackFiles } from "./slack-files.ts";
import {
  buildSlackRequestContext,
  type DeliveryResult,
  type ExecutionResult,
  errorType,
  type InboundSlackMessage,
  isExpectedAgentError,
  REJECTION_MESSAGES,
  type RequestStatus,
  requestUserMentions,
  type SlackChannelAdminHandlers,
  type SlackClient,
  type SlackOperationRunner,
  userFacingAgentError,
} from "./slack-transport.ts";
import type { ThreadReplyStore } from "./thread-reply-store.ts";

const MAX_CONCURRENT_RESPONSES = 8;

export interface SlackRequestPipelineDeps {
  botToken: string;
  appClient: SlackClient;
  agent: CancellableAgentBackend;
  ops: SlackOperationRunner;
  isUserAllowed: (userId: string) => boolean | Promise<boolean>;
  operatorUserIds?: ReadonlySet<string>;
  dedicatedChannelIds?: ReadonlySet<string>;
  threadReplies: ThreadReplyStore;
  getWorkspaceEmojiNames: () => readonly string[];
  markProcessed: (message: Pick<InboundSlackMessage, "channel" | "messageTs">) => void;
  readThreadHistoryPage: (
    channel: string,
    threadTs: string | undefined,
    options: ThreadHistoryOptions,
    signal?: AbortSignal,
  ) => Promise<ThreadHistoryPage>;
  readThreadFile?: (
    channel: string,
    threadTs: string | undefined,
    fileId: string,
    signal?: AbortSignal,
  ) => Promise<AgentAttachment>;
  sendDirectMessage: (
    message: DirectMessage,
    requesterId?: string,
    signal?: AbortSignal,
  ) => Promise<DirectMessageReceipt>;
  sendVisual?: (
    channel: string,
    threadTs: string | undefined,
    visual: VisualUpload,
    allowedUserMentions: ReadonlySet<string>,
    signal?: AbortSignal,
  ) => Promise<VisualUploadReceipt>;
  uploadFile?: (
    channel: string,
    threadTs: string | undefined,
    file: OutboundFileUpload,
    allowedUserMentions: ReadonlySet<string>,
    signal?: AbortSignal,
  ) => Promise<OutboundFileUploadReceipt>;
  escalateToOperator?: (
    input: OperatorEscalationInput,
    requesterId: string,
    conversation: string,
    signal?: AbortSignal,
  ) => Promise<OperatorEscalationReceipt>;
  abuse?: AbuseGate;
  schedules?: ScheduleService;
  automations?: AutomationService;
  channelAdmin?: SlackChannelAdminHandlers;
  fetch?: typeof fetch;
  health?: HealthState;
  random?: () => number;
  log?: RequestLogWriter;
  operatorLog?: LogWriter;
}

export class SlackRequestPipeline {
  private readonly capacityReplies = new EventDeduplicator();
  private activeResponses = 0;
  private responseCapacityWarningLogged = false;

  constructor(private readonly deps: SlackRequestPipelineDeps) {}

  async respondWithinLimit(client: SlackClient, inbound: InboundSlackMessage): Promise<void> {
    const message = await this.screen(client, inbound);
    if (!message) {
      this.deps.markProcessed(inbound);
      return;
    }
    if (this.activeResponses >= MAX_CONCURRENT_RESPONSES) {
      if (!this.responseCapacityWarningLogged) {
        (this.deps.operatorLog ?? writeStructuredLog)({
          event: "capacity_drop",
          active_responses: this.activeResponses,
          limit: MAX_CONCURRENT_RESPONSES,
        });
        this.responseCapacityWarningLogged = true;
      }
      this.restorePendingAnswer(message);
      message.forgetDuplicate?.();
      await this.reportCapacityDrop(client, message);
      return;
    }

    this.activeResponses++;
    try {
      await this.respond(client, message);
    } finally {
      this.deps.markProcessed(message);
      this.activeResponses--;
      if (this.activeResponses < MAX_CONCURRENT_RESPONSES) {
        this.responseCapacityWarningLogged = false;
      }
    }
  }

  /**
   * Applies the abuse gate before capacity, file, queue, or session work. Each rejected message
   * costs at most one Slack call: one reply per dedupe window, then an `x` reaction, and nothing
   * at all for blocked or cooling-down users.
   */
  private async screen(
    client: SlackClient,
    message: InboundSlackMessage,
  ): Promise<InboundSlackMessage | undefined> {
    const gate = this.deps.abuse;
    if (!gate) return message;
    const command =
      message.files.length === 0 && !message.attachmentContext
        ? parseSlackCommand(message.prompt)
        : undefined;
    const decision = gate.check({
      requesterId: message.requesterId,
      conversationId: conversationId(message.channel, message.threadTs),
      prompt: message.prompt,
      fileIds: message.files.map((file, index) => file.id ?? `unknown-${index}`),
      ...(command ? { command: command.kind === "agent" ? command.command : command.kind } : {}),
    });
    if (decision.allowed) {
      return {
        ...message,
        forgetDuplicate: decision.forget,
        ...(decision.budget ? { budget: decision.budget } : {}),
      };
    }
    this.restorePendingAnswer(message);
    if (decision.notify) {
      await this.deps.ops.bestEffortChatOperation(() =>
        client.chat.postMessage({
          channel: message.channel,
          thread_ts: message.threadTs,
          text: REJECTION_MESSAGES[decision.reason],
        }),
      );
    } else if (decision.reason !== "blocked" && decision.reason !== "cooldown") {
      await this.deps.ops.bestEffortSlackOperation(
        client.reactions.add({ channel: message.channel, timestamp: message.messageTs, name: "x" }),
      );
    }
    return undefined;
  }

  private async reportCapacityDrop(
    client: SlackClient,
    message: InboundSlackMessage,
  ): Promise<void> {
    await this.deps.ops.bestEffortSlackOperation(
      client.reactions.add({ channel: message.channel, timestamp: message.messageTs, name: "x" }),
    );
    const id = conversationId(message.channel, message.threadTs);
    if (!this.capacityReplies.accept([`capacity:${id}`])) return;
    await this.deps.ops.bestEffortChatOperation(() =>
      client.chat.postMessage({
        channel: message.channel,
        thread_ts: message.threadTs,
        text: "The agent is at capacity. Try again after another request finishes.",
      }),
    );
  }

  private async respond(client: SlackClient, message: InboundSlackMessage): Promise<void> {
    const command =
      message.files.length === 0 && !message.attachmentContext
        ? parseSlackCommand(message.prompt)
        : undefined;
    if (command?.kind === "help" || command?.kind === "unknown") {
      await this.deps.ops.chatOperation(() =>
        client.chat.postMessage({
          channel: message.channel,
          thread_ts: message.threadTs,
          text:
            command.kind === "help"
              ? HELP_MESSAGE
              : "Unknown command. Send `!help` to see supported commands.",
        }),
      );
      return;
    }

    let admission: AgentAdmission | undefined;
    const agentCommand = command?.kind === "agent" ? command.command : undefined;
    if (agentCommand !== "status" && agentCommand !== "cancel") {
      try {
        admission = this.deps.agent.admit?.(message.requesterId);
      } catch (error) {
        this.restorePendingAnswer(message);
        message.forgetDuplicate?.();
        await this.deps.ops.bestEffortChatOperation(() =>
          client.chat.postMessage({
            channel: message.channel,
            thread_ts: message.threadTs,
            text: userFacingAgentError(error, message.requestId),
          }),
        );
        return;
      }
    }

    try {
      await this.respondAdmitted(client, message, command, admission);
    } finally {
      admission?.release();
    }
  }

  private async respondAdmitted(
    client: SlackClient,
    message: InboundSlackMessage,
    command: ReturnType<typeof parseSlackCommand>,
    admission: AgentAdmission | undefined,
  ): Promise<void> {
    const startedAt = performance.now();
    const status = this.createRequestStatus(message.requesterId);
    const agentCommand = command?.kind === "agent" ? command.command : undefined;
    const finishWorkingReaction =
      agentCommand === "status" || agentCommand === "cancel"
        ? undefined
        : startWorkingReaction(client, this.deps.ops, message);
    let execution: ExecutionResult;
    let delivery: DeliveryResult;
    try {
      execution = await this.executeRequest(client, message, command, admission, status);
      if (execution.outcome !== "success" && !execution.budgetExceeded) message.forgetDuplicate?.();
      delivery = await deliverSlackRequest(
        {
          appClient: this.deps.appClient,
          ops: this.deps.ops,
          isUserAllowed: this.deps.isUserAllowed,
          workspaceEmojiNames: this.deps.getWorkspaceEmojiNames(),
          health: this.deps.health,
          random: this.deps.random,
        },
        client,
        message,
        execution,
      );
    } finally {
      finishWorkingReaction?.();
    }
    await this.updateThreadAttention(message, execution, delivery);
    this.recordRequest(message, status, execution, delivery, startedAt);
  }

  private async executeRequest(
    client: SlackClient,
    message: InboundSlackMessage,
    command: ReturnType<typeof parseSlackCommand>,
    admission: AgentAdmission | undefined,
    status: RequestStatus,
  ): Promise<ExecutionResult> {
    try {
      return await this.performRequest(client, message, command, admission, status);
    } catch (error) {
      const cancelled = error instanceof AgentCancelledError;
      const budgetExceeded = error instanceof AgentBudgetExceededError;
      if (budgetExceeded) {
        this.deps.abuse?.recordBudgetExceeded(
          message.requesterId,
          conversationId(message.channel, message.threadTs),
          error.reason,
        );
      }
      if (!cancelled && !isExpectedAgentError(error)) {
        this.deps.ops.reportOperatorError(
          "Unexpected agent request failure",
          message.requestId,
          errorType(error),
        );
      }
      return {
        outcome: cancelled ? "cancelled" : "error",
        finalOutput: userFacingAgentError(error, message.requestId),
        ...(budgetExceeded ? { budgetExceeded } : {}),
      };
    }
  }

  private async performRequest(
    client: SlackClient,
    message: InboundSlackMessage,
    command: ReturnType<typeof parseSlackCommand>,
    admission: AgentAdmission | undefined,
    status: RequestStatus,
  ): Promise<ExecutionResult> {
    const { attachments, warnings } = await ingestSlackFiles(
      client,
      this.deps.botToken,
      message.files,
      this.deps.fetch,
    );
    for (const warning of warnings) {
      await this.deps.ops.chatOperation(() =>
        client.chat.postMessage({
          channel: message.channel,
          thread_ts: message.threadTs,
          text: warning,
        }),
      );
    }
    if (!message.prompt && !message.attachmentContext && attachments.length === 0) {
      return { outcome: "success", delivery: { outcome: "success", publishedMessages: 0 } };
    }
    const agentCommand =
      attachments.length === 0 && !message.attachmentContext && command?.kind === "agent"
        ? command.command
        : undefined;
    return this.invokeAgent(message, attachments, agentCommand, admission, status.observer);
  }

  private async invokeAgent(
    message: InboundSlackMessage,
    attachments: readonly AgentAttachment[],
    command: AgentCommand | undefined,
    admission: AgentAdmission | undefined,
    observer: AgentRunObserver,
  ): Promise<ExecutionResult> {
    const id = conversationId(message.channel, message.threadTs);
    if (command === "cancel") {
      observer.onStarted?.();
      const cancelled = this.deps.agent.cancelActive(
        id,
        message.requesterId,
        this.deps.operatorUserIds?.has(message.requesterId),
      );
      return {
        outcome: "success",
        finalOutput: cancelled
          ? `<@${message.requesterId}> cancelled the active request.`
          : "There is no active request to cancel.",
        ...(cancelled ? { cancelledBy: message.requesterId } : {}),
      };
    }
    if (command) {
      const output = admission
        ? await this.deps.agent.handleCommand(id, message.requesterId, command, observer, admission)
        : await this.deps.agent.handleCommand(id, message.requesterId, command, observer);
      return { outcome: "success", finalOutput: output };
    }
    const channelReply = !message.directMessage;
    const dedicatedChannel = Boolean(message.dedicatedChannel);
    const replyLimit = dedicatedChannel ? DEDICATED_CHANNEL_REPLY_LIMIT : CHANNEL_REPLY_LIMIT;
    const replyGuidance = !channelReply
      ? DM_REPLY_GUIDANCE
      : dedicatedChannel
        ? DEDICATED_CHANNEL_REPLY_GUIDANCE
        : CHANNEL_REPLY_GUIDANCE;
    const request = {
      conversationId: id,
      requesterId: message.requesterId,
      prompt: [message.prompt.trim(), message.attachmentContext, replyGuidance]
        .filter(Boolean)
        .join("\n\n"),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(message.budget ? { budget: message.budget } : {}),
      context: buildSlackRequestContext(this.deps, message),
    };
    const output = admission
      ? await this.deps.agent.run(request, observer, admission)
      : await this.deps.agent.run(request, observer);
    if (channelReply && needsChannelSummary(output, requestUserMentions(message), replyLimit)) {
      const summary = await this.summarizeChannelReply(output, message.requestId, dedicatedChannel);
      return { outcome: "success", finalOutput: summary ?? "", detail: output };
    }
    return { outcome: "success", finalOutput: output };
  }

  private async summarizeChannelReply(
    response: string,
    requestId: string,
    dedicated = false,
  ): Promise<string | undefined> {
    if (!this.deps.agent.summarize) return undefined;
    try {
      return await this.deps.agent.summarize(channelSummaryPrompt(response, dedicated));
    } catch (error) {
      this.deps.ops.reportOperatorError(
        "Channel reply summary failed; attaching the full response",
        requestId,
        errorType(error),
      );
      return undefined;
    }
  }

  private async updateThreadAttention(
    message: InboundSlackMessage,
    execution: ExecutionResult,
    delivery: DeliveryResult,
  ): Promise<void> {
    if (!message.threadTs) return;
    const id = conversationId(message.channel, message.threadTs);
    if (
      execution.outcome === "success" &&
      delivery.outcome === "success" &&
      delivery.postedText &&
      !delivery.postedText.endsWith(TRUNCATION_MARKER) &&
      awaitsThreadReply(delivery.postedText)
    ) {
      const recipient = threadReplyRecipient(delivery.postedText, message.requesterId);
      const allowed = await this.deps.isUserAllowed(recipient);
      this.deps.threadReplies.set(id, allowed ? recipient : message.requesterId);
    } else if (message.pendingAnswer && execution.outcome !== "success") {
      this.restorePendingAnswer(message);
    } else {
      this.deps.threadReplies.clear(id);
    }
  }

  private restorePendingAnswer(message: InboundSlackMessage): void {
    if (message.pendingAnswer && message.threadTs) {
      this.deps.threadReplies.set(
        conversationId(message.channel, message.threadTs),
        message.requesterId,
      );
    }
  }

  private createRequestStatus(requesterId: string): RequestStatus {
    let toolCount = 0;
    const abuse = this.deps.abuse;
    return {
      observer: {
        onQueued: () => {},
        onStarted: () => {},
        onToolUse: () => toolCount++,
        ...(abuse ? { onUsage: (usage) => abuse.recordUsage(requesterId, usage) } : {}),
      },
      toolCount: () => toolCount,
    };
  }

  private recordRequest(
    message: InboundSlackMessage,
    status: RequestStatus,
    execution: ExecutionResult,
    delivery: DeliveryResult,
    startedAt: number,
  ): void {
    (this.deps.log ?? writeStructuredLog)({
      event: "agent_request_completed",
      request_id: message.requestId,
      user: message.requesterId,
      conversation: conversationId(message.channel, message.threadTs),
      duration_ms: Math.round(performance.now() - startedAt),
      tool_count: status.toolCount(),
      execution_outcome: execution.outcome,
      delivery_outcome: delivery.outcome,
      published_messages: delivery.publishedMessages,
      ...(execution.cancelledBy ? { cancelled_by: execution.cancelledBy } : {}),
    });
  }
}
