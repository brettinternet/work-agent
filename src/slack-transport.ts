import type { App } from "@slack/bolt";
import type { RejectionReason } from "./abuse-gate.ts";
import {
  type AgentAttachment,
  AgentBudgetExceededError,
  AgentCancelledError,
  type AgentConversationContext,
  type AgentRunObserver,
  AgentTimeoutError,
  ConversationQueueFullError,
  type DirectMessage,
  type DirectMessageReceipt,
  GlobalQueueFullError,
  QueueWaitTimeoutError,
  RateLimitError,
  RequesterLimitError,
  type ThreadHistoryOptions,
  type ThreadHistoryPage,
  type TurnBudget,
  type VisualUpload,
  type VisualUploadReceipt,
} from "./agent.ts";
import type { AutomationService } from "./automations.ts";
import type {
  ChannelInviteReceipt,
  ChannelKickReceipt,
  ChannelMembersResult,
  ChannelPurposeReceipt,
  ChannelTopicReceipt,
} from "./channel-admin-tool.ts";
import type { OperatorEscalationInput, OperatorEscalationReceipt } from "./escalation.ts";
import type { HealthState } from "./health.ts";
import { LOCAL_OPERATOR_ID } from "./local-protocol.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";
import { slackUserMentions } from "./messages.ts";
import type { ScheduleService } from "./schedules.ts";
import { SLACK_FILE_LIMITS } from "./slack-files.ts";

export type SlackClient = App["client"];

export class SlackAuthenticationError extends Error {
  constructor() {
    super("Slack authentication failed; verify SLACK_BOT_TOKEN and reinstall the app if needed");
    this.name = "SlackAuthenticationError";
  }
}

const MAX_CHAT_RETRY_AFTER_SECONDS = 60;

export interface DeliveryResult {
  outcome: "success" | "partial" | "failure";
  publishedMessages: number;
  errorType?: string;
  postedText?: string;
}

export interface SlackFileReference {
  id?: string;
}

export interface SlackHistoryMessage {
  ts?: string;
  thread_ts?: string;
  subtype?: string;
  client_msg_id?: string;
  user?: string;
  bot_id?: string;
  username?: string;
  text?: string;
  reply_count?: number;
  reply_users?: string[];
  files?: Array<
    SlackFileReference & { name?: string; title?: string; mimetype?: string; size?: number }
  >;
}

export interface SlackConversation {
  id?: string;
  is_im?: boolean;
}

export interface InboundSlackMessage {
  requestId: string;
  channel: string;
  messageTs: string;
  threadTs: string | undefined;
  requesterId: string;
  prompt: string;
  files: readonly SlackFileReference[];
  /** From Slack's channel type; unknown conversations are treated as shared. */
  directMessage: boolean;
  /** True when the message arrived in a configured dedicated bot channel. */
  dedicatedChannel?: boolean;
  clientMessageId?: string;
  pendingAnswer?: boolean;
  /** Per-turn budget selected by the abuse gate. */
  budget?: TurnBudget;
  /** Lets a request that failed for operational reasons be retried without a duplicate rejection. */
  forgetDuplicate?: () => void;
}

export interface RequestStatus {
  observer: AgentRunObserver;
  toolCount(): number;
}

export interface ExecutionResult {
  outcome: "success" | "cancelled" | "error";
  finalOutput?: string;
  /** Complete response when `finalOutput` is a summary requested for a shared channel. */
  detail?: string;
  delivery?: DeliveryResult;
  cancelledBy?: string;
  budgetExceeded?: boolean;
}

export function eventFiles(event: object): SlackFileReference[] {
  if (!("files" in event) || !Array.isArray(event.files)) return [];
  return event.files.filter(
    (file): file is SlackFileReference => typeof file === "object" && file !== null,
  );
}

export function userFacingAgentError(error: unknown, requestId: string): string {
  if (error instanceof AgentCancelledError) return "Request cancelled.";
  if (error instanceof ConversationQueueFullError) {
    return "This conversation already has the maximum queued requests. Wait for one to finish, then try again.";
  }
  if (error instanceof GlobalQueueFullError) {
    return "The agent is at capacity. Try again after another request finishes.";
  }
  if (error instanceof RequesterLimitError) {
    return "You already have the maximum active or queued requests. Wait for one to finish, then try again.";
  }
  if (error instanceof RateLimitError) {
    return "You're sending requests too quickly. Wait a minute, then try again.";
  }
  if (error instanceof AgentBudgetExceededError) {
    if (error.reason === "token_budget" || error.reason === "cost_budget") {
      return "This request hit its per-turn usage budget and was stopped. Narrow it, or ask an operator to authorize a larger request.";
    }
    return "This request hit its per-turn tool, research, or output budget and was stopped. Narrow it, or ask an operator to authorize a larger request.";
  }
  if (error instanceof AgentTimeoutError) {
    return "The request timed out before completion. Try a smaller or more focused request.";
  }
  if (error instanceof QueueWaitTimeoutError) {
    return "The request expired while waiting in the queue. Try again when the agent is less busy.";
  }
  return `The request failed unexpectedly. Try again or contact the operator with request ID \`${requestId}\`.`;
}

export function isExpectedAgentError(error: unknown): boolean {
  return (
    error instanceof ConversationQueueFullError ||
    error instanceof GlobalQueueFullError ||
    error instanceof RequesterLimitError ||
    error instanceof RateLimitError ||
    error instanceof AgentBudgetExceededError ||
    error instanceof AgentTimeoutError ||
    error instanceof QueueWaitTimeoutError
  );
}

export const REJECTION_MESSAGES: Record<RejectionReason, string> = {
  duplicate:
    "You already sent this request here recently. Wait for the earlier answer, or rephrase what you need.",
  spam: "This message wasn't processed because it matches the agent's spam rules. Send one focused request instead.",
  high_budget:
    "This asks for high-budget work, such as open-ended research or large tool or source fan-out. Narrow the request, or ask an operator to authorize it.",
  usage_budget:
    "You've reached your recent usage budget. Try again later, or ask an operator to authorize higher limits.",
  cooldown:
    "You're temporarily paused after repeated rejected requests. Try again later; `!cancel` still works.",
  blocked: "You're blocked from using this agent. Contact the operator; `!cancel` still works.",
};

export function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function slackApiError(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("data" in error)) return undefined;
  const data = error.data;
  if (!data || typeof data !== "object" || !("error" in data)) return undefined;
  return typeof data.error === "string" ? data.error : undefined;
}

export function boundedLocalText(text: string, maxCharacters: number): string {
  const singleLine = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII/C1 control characters from local display text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return singleLine.length <= maxCharacters
    ? singleLine
    : `${singleLine.slice(0, maxCharacters - 1)}…`;
}

/** Mentions a reply may preserve before checking earlier thread messages. */
export function requestUserMentions(message: InboundSlackMessage): ReadonlySet<string> {
  return new Set([...slackUserMentions(message.prompt), `<@${message.requesterId}>`]);
}

/** Returns a counter that throws `message` once it is called more than `max` times. */
export function perRequestLimit(max: number, message: string): () => void {
  let count = 0;
  return () => {
    if (++count > max) throw new Error(message);
  };
}

const MAX_DIRECT_MESSAGES_PER_REQUEST = 5;
const MAX_OPERATOR_ESCALATIONS_PER_REQUEST = 1;
const MAX_CHANNEL_ADMIN_MUTATIONS_PER_REQUEST = 5;
export const MAX_VISUALS_PER_REQUEST = 3;

export interface SlackChannelAdminHandlers {
  members(channel: string, signal?: AbortSignal): Promise<ChannelMembersResult>;
  invite(
    channel: string,
    userId: string,
    actor: string,
    signal?: AbortSignal,
  ): Promise<ChannelInviteReceipt>;
  kick(
    channel: string,
    userId: string,
    actor: string,
    signal?: AbortSignal,
  ): Promise<ChannelKickReceipt>;
  setTopic(
    channel: string,
    topic: string,
    actor: string,
    signal?: AbortSignal,
  ): Promise<ChannelTopicReceipt>;
  setPurpose(
    channel: string,
    purpose: string,
    actor: string,
    signal?: AbortSignal,
  ): Promise<ChannelPurposeReceipt>;
}

export interface SlackRequestContextDeps {
  operatorUserIds?: ReadonlySet<string>;
  dedicatedChannelIds?: ReadonlySet<string>;
  schedules?: ScheduleService;
  automations?: AutomationService;
  channelAdmin?: SlackChannelAdminHandlers;
  readThreadHistoryPage: (
    channel: string,
    threadTs: string,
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
  escalateToOperator?: (
    input: OperatorEscalationInput,
    requesterId: string,
    conversation: string,
    signal?: AbortSignal,
  ) => Promise<OperatorEscalationReceipt>;
}

/** Requester-scoped tool actions for one agent request, each capped per request. */
export function buildSlackRequestContext(
  deps: SlackRequestContextDeps,
  message: Pick<InboundSlackMessage, "channel" | "threadTs" | "requesterId"> &
    Partial<Pick<InboundSlackMessage, "prompt">>,
): AgentConversationContext {
  const { channel, threadTs, requesterId } = message;
  const { schedules, automations, channelAdmin } = deps;
  const operator = deps.operatorUserIds?.has(requesterId);
  const isOperator = requesterId === LOCAL_OPERATOR_ID || Boolean(operator);
  const hasDedicatedChannels = (deps.dedicatedChannelIds?.size ?? 0) > 0;
  const countScheduleChange = perRequestLimit(5, "At most 5 schedule changes per request");
  const countAutomationChange = perRequestLimit(5, "At most 5 automation changes per request");
  const countChannelAdminMutation = perRequestLimit(
    MAX_CHANNEL_ADMIN_MUTATIONS_PER_REQUEST,
    `At most ${MAX_CHANNEL_ADMIN_MUTATIONS_PER_REQUEST} channel admin changes per request`,
  );
  const countDirectMessage = perRequestLimit(
    MAX_DIRECT_MESSAGES_PER_REQUEST,
    `At most ${MAX_DIRECT_MESSAGES_PER_REQUEST} direct messages can be sent per request`,
  );
  const countEscalation = perRequestLimit(
    MAX_OPERATOR_ESCALATIONS_PER_REQUEST,
    `At most ${MAX_OPERATOR_ESCALATIONS_PER_REQUEST} operator escalation can be sent per request`,
  );
  const countVisual = perRequestLimit(
    MAX_VISUALS_PER_REQUEST,
    `At most ${MAX_VISUALS_PER_REQUEST} visuals can be sent per request`,
  );
  const countThreadFile = perRequestLimit(
    SLACK_FILE_LIMITS.maxFiles,
    `At most ${SLACK_FILE_LIMITS.maxFiles} thread files can be read per request`,
  );
  const allowedVisualMentions = new Set([
    ...(message.prompt ? slackUserMentions(message.prompt) : []),
    `<@${requesterId}>`,
  ]);
  const conversation = threadTs ? `${channel}:${threadTs}` : `dm:${channel}`;
  const escalate = deps.escalateToOperator;
  const sendVisual = deps.sendVisual;
  const readThreadFile = deps.readThreadFile;
  return {
    ...(threadTs
      ? {
          readThreadHistory: (options, signal) =>
            deps.readThreadHistoryPage(channel, threadTs, options, signal),
        }
      : {}),
    ...(readThreadFile
      ? {
          readThreadFile: async (fileId: string, signal?: AbortSignal) => {
            countThreadFile();
            return readThreadFile(channel, threadTs, fileId, signal);
          },
        }
      : {}),
    ...(schedules
      ? {
          schedules: {
            list: () => schedules.list(requesterId, operator),
            create: (input) => {
              countScheduleChange();
              return schedules.create(
                { ...input, userId: input.userId || requesterId },
                requesterId,
              );
            },
            update: (scheduleId, input) => {
              countScheduleChange();
              return schedules.update(scheduleId, input, requesterId, operator);
            },
            cancel: (scheduleId) => {
              countScheduleChange();
              return schedules.cancel(scheduleId, requesterId, operator);
            },
          },
        }
      : {}),
    ...(automations
      ? {
          automations: {
            list: () => automations.list(requesterId, operator),
            create: (input, signal) => {
              countAutomationChange();
              return automations.create(input, requesterId, signal);
            },
            pause: (automationId) => {
              countAutomationChange();
              return automations.pause(automationId, requesterId, operator);
            },
            resume: (automationId) => {
              countAutomationChange();
              return automations.resume(automationId, requesterId, operator);
            },
            cancel: (automationId) => {
              countAutomationChange();
              return automations.cancel(automationId, requesterId, operator);
            },
          },
        }
      : {}),
    ...(channelAdmin && hasDedicatedChannels && isOperator
      ? {
          channelAdmin: {
            members: (targetChannel, signal) => channelAdmin.members(targetChannel, signal),
            invite: (targetChannel, userId, signal) => {
              countChannelAdminMutation();
              return channelAdmin.invite(targetChannel, userId, requesterId, signal);
            },
            kick: (targetChannel, userId, signal) => {
              countChannelAdminMutation();
              return channelAdmin.kick(targetChannel, userId, requesterId, signal);
            },
            setTopic: (targetChannel, topic, signal) => {
              countChannelAdminMutation();
              return channelAdmin.setTopic(targetChannel, topic, requesterId, signal);
            },
            setPurpose: (targetChannel, purpose, signal) => {
              countChannelAdminMutation();
              return channelAdmin.setPurpose(targetChannel, purpose, requesterId, signal);
            },
          },
        }
      : {}),
    sendDirectMessage: async (directMessage, signal) => {
      countDirectMessage();
      return deps.sendDirectMessage(directMessage, requesterId, signal);
    },
    ...(sendVisual
      ? {
          sendVisual: async (visual: VisualUpload, signal?: AbortSignal) => {
            countVisual();
            return sendVisual(channel, threadTs, visual, allowedVisualMentions, signal);
          },
        }
      : {}),
    ...(escalate
      ? {
          escalateToOperator: async (input: OperatorEscalationInput, signal?: AbortSignal) => {
            countEscalation();
            return escalate(input, requesterId, conversation, signal);
          },
        }
      : {}),
  };
}

export function slackDestination(conversation: string): { channel: string; thread_ts?: string } {
  if (conversation.startsWith("dm:")) return { channel: conversation.slice(3) };
  const separator = conversation.indexOf(":");
  if (separator < 1 || separator === conversation.length - 1) {
    throw new Error("Invalid Slack conversation ID");
  }
  return {
    channel: conversation.slice(0, separator),
    thread_ts: conversation.slice(separator + 1),
  };
}

function retryAfterSeconds(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("retryAfter" in error) {
    const retryAfter = error.retryAfter;
    if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0) {
      return retryAfter;
    }
  }
  if (!("data" in error)) return undefined;
  const data = error.data;
  if (typeof data !== "object" || data === null || !("error" in data)) return undefined;
  if (data.error !== "ratelimited" || !("response_metadata" in data)) return undefined;
  const metadata = data.response_metadata;
  if (typeof metadata !== "object" || metadata === null || !("retryAfter" in metadata))
    return undefined;
  const retryAfter = metadata.retryAfter;
  return typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
    ? retryAfter
    : undefined;
}

export class SlackOperationRunner {
  private readonly stopController = new AbortController();
  private stopping = false;

  constructor(
    private readonly options: {
      health?: HealthState;
      operatorLog?: LogWriter;
      operatorError?: (message: string, context: { requestId: string; errorType: string }) => void;
    },
  ) {}

  get isStopping(): boolean {
    return this.stopping;
  }

  stop(): void {
    this.stopping = true;
    this.stopController.abort();
  }

  async slackOperation<T>(operation: Promise<T>): Promise<T> {
    const value = await operation;
    this.options.health?.recordSuccessfulSlackOperation();
    return value;
  }

  async bestEffortSlackOperation<T>(
    operation: Promise<T> | (() => Promise<T>),
  ): Promise<T | undefined> {
    try {
      return await this.slackOperation(typeof operation === "function" ? operation() : operation);
    } catch {
      return undefined;
    }
  }

  async chatOperation<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await this.slackOperation(operation());
    } catch (error) {
      const retryAfter = retryAfterSeconds(error);
      if (retryAfter === undefined || this.stopping) throw error;
      const delayMs = Math.min(retryAfter, MAX_CHAT_RETRY_AFTER_SECONDS) * 1_000;
      const completed = await this.waitForRetry(delayMs);
      if (!completed || this.stopping) throw error;
      return this.slackOperation(operation());
    }
  }

  async bestEffortChatOperation<T>(operation: () => Promise<T>): Promise<T | undefined> {
    try {
      return await this.chatOperation(operation);
    } catch {
      return undefined;
    }
  }

  reportOperatorError(message: string, requestId: string, type: string): void {
    if (this.options.operatorError) {
      this.options.operatorError(message, { requestId, errorType: type });
      return;
    }
    (this.options.operatorLog ?? writeStructuredLog)({
      event: "operator_error",
      component: "slack",
      message,
      request_id: requestId,
      error_type: type,
    });
  }

  private waitForRetry(delayMs: number): Promise<boolean> {
    if (this.stopping || this.stopController.signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        this.stopController.signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, delayMs);
      this.stopController.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
