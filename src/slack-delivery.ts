import type {
  OutboundFileMediaType,
  OutboundFileUpload,
  OutboundFileUploadReceipt,
  VisualUpload,
  VisualUploadReceipt,
} from "./agent.ts";
import type { HealthState } from "./health.ts";
import { isImageMediaType } from "./image-signature.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";
import {
  CHANNEL_REPLY_LIMIT,
  type ChannelReply,
  DEDICATED_CHANNEL_REPLY_LIMIT,
  formatSlackText,
  planChannelReply,
  slackUserMentions,
  splitSlackMessage,
} from "./messages.ts";
import {
  type DeliveryResult,
  type ExecutionResult,
  errorType,
  type InboundSlackMessage,
  requestUserMentions,
  type SlackClient,
  type SlackHistoryMessage,
  type SlackOperationRunner,
  slackDestination,
} from "./slack-transport.ts";

const MAX_EXPLICIT_MENTION_PAGES = 10;
const WORKING_REACTION = "eyes";
const WORKSPACE_REACTION_PROBABILITY = 0.2;

export async function loadWorkspaceEmoji(
  client: SlackClient,
  ops: SlackOperationRunner,
  operatorLog?: LogWriter,
): Promise<string[]> {
  try {
    const response = await ops.slackOperation(client.emoji.list());
    return Object.entries(response.emoji ?? {})
      .filter(([, value]) => !value.startsWith("alias:"))
      .map(([name]) => name);
  } catch (error) {
    (operatorLog ?? writeStructuredLog)({
      event: "operator_error",
      component: "slack",
      message: "Unable to load workspace emoji; playful reactions are disabled",
      error_type: errorType(error),
    });
    return [];
  }
}

export function startWorkingReaction(
  client: SlackClient,
  ops: SlackOperationRunner,
  message: InboundSlackMessage,
): () => void {
  let finished = false;
  let added = false;
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    void ops.bestEffortSlackOperation(() =>
      client.reactions.remove({
        channel: message.channel,
        timestamp: message.messageTs,
        name: WORKING_REACTION,
      }),
    );
  };
  void ops
    .bestEffortSlackOperation(() =>
      client.reactions.add({
        channel: message.channel,
        timestamp: message.messageTs,
        name: WORKING_REACTION,
      }),
    )
    .then((result) => {
      if (result === undefined) return;
      added = true;
      if (finished) remove();
    });
  return () => {
    finished = true;
    if (added) remove();
  };
}

/**
 * Publishes exactly one shared-channel reply. Overflow is shared only to the request's channel
 * and thread. Uploads are not retried, so an uncertain upload cannot duplicate the file.
 */
export async function publishChannelResult(
  client: SlackClient,
  ops: SlackOperationRunner,
  channel: string,
  threadTs: string | undefined,
  reply: ChannelReply,
  postOptions: { unfurl_links?: boolean; unfurl_media?: boolean } = {},
): Promise<DeliveryResult> {
  let text = reply.text;
  let uploadError: string | undefined;
  if (reply.kind === "detail") {
    try {
      await ops.slackOperation(
        client.files.uploadV2({
          ...(threadTs ? { channel_id: channel, thread_ts: threadTs } : { channel_id: channel }),
          initial_comment: text,
          content: reply.detail,
          filename: "full-response.md",
          title: "Full response",
        }),
      );
      return { outcome: "success", publishedMessages: 1, postedText: text };
    } catch (error) {
      uploadError = errorType(error);
      text = reply.fallback;
    }
  }
  try {
    await ops.chatOperation(() =>
      client.chat.postMessage({ channel, thread_ts: threadTs, text, ...postOptions }),
    );
  } catch (error) {
    return { outcome: "failure", publishedMessages: 0, errorType: errorType(error) };
  }
  return uploadError
    ? { outcome: "partial", publishedMessages: 1, errorType: uploadError, postedText: text }
    : { outcome: "success", publishedMessages: 1, postedText: text };
}

/**
 * Uploads a rendered PNG visual directly to the active Slack channel/thread or DM.
 * Uploads are not retried to avoid duplicate files, and failures return a fallback receipt
 * so the agent can complete its text reply without crashing the turn.
 */
export async function uploadSlackVisual(
  client: SlackClient,
  ops: SlackOperationRunner,
  channel: string,
  threadTs: string | undefined,
  visual: VisualUpload,
  allowedUserMentions: ReadonlySet<string> = new Set(),
  operatorLog?: LogWriter,
  signal?: AbortSignal,
): Promise<VisualUploadReceipt> {
  if (signal?.aborted) throw signal.reason;
  const filename = visual.filename.endsWith(".png") ? visual.filename : `${visual.filename}.png`;
  const title = visual.title.trim() || "Visual";
  const initialComment = visual.caption?.trim()
    ? formatSlackText(visual.caption.trim(), allowedUserMentions)
    : undefined;
  try {
    await ops.slackOperation(
      client.files.uploadV2({
        ...(threadTs ? { channel_id: channel, thread_ts: threadTs } : { channel_id: channel }),
        file: Buffer.from(visual.png),
        filename,
        title,
        alt_text: title,
        ...(initialComment ? { initial_comment: initialComment } : {}),
      }),
    );
    return {
      uploaded: true,
      channel,
      ...(threadTs ? { threadTs } : {}),
      bytes: visual.png.byteLength,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const type = errorType(error);
    (operatorLog ?? writeStructuredLog)({
      event: "operator_error",
      component: "slack",
      message: "Slack visual upload failed",
      error_type: type,
    });
    return {
      uploaded: false,
      channel,
      ...(threadTs ? { threadTs } : {}),
      bytes: visual.png.byteLength,
      error: type,
    };
  }
}

const MEDIA_TYPE_EXTENSIONS: Record<OutboundFileMediaType, readonly string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/gif": [".gif"],
  "image/webp": [".webp"],
  "text/markdown": [".md"],
  "text/csv": [".csv"],
  "application/json": [".json"],
  "text/plain": [".txt"],
};

const MAX_OUTBOUND_FILENAME_STEM = 80;
const MAX_OUTBOUND_TITLE_LENGTH = 120;

/**
 * Strips path segments, control characters, and unsafe punctuation from an outbound filename
 * and enforces an extension matching the validated media type.
 */
export function sanitizeOutboundFilename(raw: string, mediaType: OutboundFileMediaType): string {
  const allowedExtensions = MEDIA_TYPE_EXTENSIONS[mediaType];
  const defaultExt = allowedExtensions[0] ?? ".txt";

  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII/Unicode control characters from filenames
  const stripped = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  const leaf = stripped.split(/[/\\]/).pop() ?? "";
  const cleaned = leaf
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");

  const lower = cleaned.toLowerCase();
  const matchedExt = allowedExtensions.find((ext) => lower.endsWith(ext));
  const rawStem = matchedExt
    ? cleaned.slice(0, cleaned.length - matchedExt.length)
    : cleaned.replace(/\.[A-Za-z0-9]+$/, "");
  const stem = rawStem.replace(/^[._-]+|[._-]+$/g, "").slice(0, MAX_OUTBOUND_FILENAME_STEM);

  return `${stem || "attachment"}${matchedExt ?? defaultExt}`;
}

function sanitizeOutboundTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters from Slack file titles
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_OUTBOUND_TITLE_LENGTH);
  return cleaned || fallback;
}

/**
 * Uploads a validated image or generated text file directly to the active Slack thread or DM.
 * Uploads are not retried to avoid duplicate files, and failures return a fallback receipt
 * so the agent can complete its text reply without crashing the turn.
 */
export async function uploadSlackFile(
  client: SlackClient,
  ops: SlackOperationRunner,
  channel: string,
  threadTs: string | undefined,
  file: OutboundFileUpload,
  allowedUserMentions: ReadonlySet<string> = new Set(),
  operatorLog?: LogWriter,
  signal?: AbortSignal,
): Promise<OutboundFileUploadReceipt> {
  if (signal?.aborted) throw signal.reason;
  const filename = sanitizeOutboundFilename(file.filename, file.mediaType);
  const title = sanitizeOutboundTitle(file.title, filename);
  const altText = isImageMediaType(file.mediaType)
    ? sanitizeOutboundTitle(file.altText ?? file.title, filename)
    : undefined;
  const initialComment = file.caption?.trim()
    ? formatSlackText(file.caption.trim(), allowedUserMentions)
    : undefined;

  try {
    await ops.slackOperation(
      client.files.uploadV2({
        ...(threadTs ? { channel_id: channel, thread_ts: threadTs } : { channel_id: channel }),
        file: Buffer.from(file.data),
        filename,
        title,
        ...(altText ? { alt_text: altText } : {}),
        ...(initialComment ? { initial_comment: initialComment } : {}),
      }),
    );
    return {
      uploaded: true,
      channel,
      ...(threadTs ? { threadTs } : {}),
      filename,
      bytes: file.data.byteLength,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const type = errorType(error);
    (operatorLog ?? writeStructuredLog)({
      event: "operator_error",
      component: "slack",
      message: "Slack file upload failed",
      error_type: type,
    });
    return {
      uploaded: false,
      channel,
      ...(threadTs ? { threadTs } : {}),
      filename,
      bytes: file.data.byteLength,
      error: type,
    };
  }
}

/**
 * Escapes untrusted text so one oversized frame cannot fail delivery. Shared conversations get
 * one budgeted message with any overflow attached; DMs keep chunked delivery.
 */
async function publishAttributed(
  client: SlackClient,
  ops: SlackOperationRunner,
  operatorLog: LogWriter | undefined,
  destination: { channel: string; thread_ts?: string },
  label: string,
  text: string,
  sharedChannel: boolean,
): Promise<void> {
  if (sharedChannel) {
    const delivery = await publishChannelResult(
      client,
      ops,
      destination.channel,
      destination.thread_ts,
      planChannelReply(text, new Set(), { label }),
      { unfurl_links: false, unfurl_media: false },
    );
    if (delivery.outcome !== "success") {
      (operatorLog ?? writeStructuredLog)({
        event: "operator_error",
        component: "slack",
        message: "Slack operator exchange delivery failure",
        error_type: delivery.errorType ?? "UnknownDeliveryError",
      });
    }
    if (delivery.outcome === "failure") throw new Error("Slack operator exchange delivery failed");
    return;
  }
  const chunks = splitSlackMessage(formatSlackText(text));
  for (const [index, chunk] of chunks.entries()) {
    await ops.chatOperation(() =>
      client.chat.postMessage({
        ...destination,
        text: index === 0 ? `${label} ${chunk}` : chunk,
        unfurl_links: false,
        unfurl_media: false,
      }),
    );
  }
}

export async function publishSlackOperatorExchange(
  client: SlackClient,
  ops: SlackOperationRunner,
  operatorLog: LogWriter | undefined,
  conversation: string,
  prompt: string,
  response: string,
): Promise<void> {
  const destination = slackDestination(conversation);
  // Operator conversation IDs carry no channel type; only `dm:` IDs are known to be private.
  const sharedChannel = !conversation.startsWith("dm:");
  await publishAttributed(
    client,
    ops,
    operatorLog,
    destination,
    "*Local operator:*",
    prompt,
    sharedChannel,
  );
  await publishAttributed(
    client,
    ops,
    operatorLog,
    destination,
    "*Agent (operator request):*",
    response,
    sharedChannel,
  );
}

/** Allows only mentions that an authorized user previously wrote in this thread. */
async function explicitThreadUserMentions(
  appClient: SlackClient,
  ops: SlackOperationRunner,
  isUserAllowed: (userId: string) => boolean | Promise<boolean>,
  channel: string,
  threadTs: string,
  requestedMentions: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  if (requestedMentions.size === 0) return found;

  let cursor: string | undefined;
  let pages = 0;
  do {
    pages++;
    const response = await ops.bestEffortSlackOperation(
      appClient.conversations.replies({
        channel,
        ts: threadTs,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }),
    );
    if (!response || !Array.isArray(response.messages)) return found;
    for (const message of response.messages as SlackHistoryMessage[]) {
      if (!message.user || message.bot_id || !(await isUserAllowed(message.user))) {
        continue;
      }
      for (const mention of slackUserMentions(message.text ?? "")) {
        if (requestedMentions.has(mention)) found.add(mention);
      }
    }
    cursor = response.response_metadata?.next_cursor || undefined;
  } while (cursor && found.size < requestedMentions.size && pages < MAX_EXPLICIT_MENTION_PAGES);

  return found;
}

async function publishResult(
  client: SlackClient,
  ops: SlackOperationRunner,
  message: InboundSlackMessage,
  output: string,
  allowedUserMentions: ReadonlySet<string>,
  detail?: string,
): Promise<DeliveryResult> {
  const { channel, threadTs } = message;
  if (!message.directMessage) {
    const limit = message.dedicatedChannel ? DEDICATED_CHANNEL_REPLY_LIMIT : CHANNEL_REPLY_LIMIT;
    return publishChannelResult(
      client,
      ops,
      channel,
      threadTs,
      planChannelReply(output, allowedUserMentions, {
        ...(detail === undefined ? {} : { detail }),
        limit,
      }),
    );
  }
  const [first, ...rest] = splitSlackMessage(formatSlackText(output, allowedUserMentions));
  let publishedMessages = 0;
  try {
    await ops.chatOperation(() =>
      client.chat.postMessage({ channel, thread_ts: threadTs, text: first }),
    );
    publishedMessages++;
  } catch (error) {
    return { outcome: "failure", publishedMessages, errorType: errorType(error) };
  }
  for (const text of rest) {
    try {
      await ops.chatOperation(() =>
        client.chat.postMessage({ channel, thread_ts: threadTs, text }),
      );
      publishedMessages++;
    } catch (error) {
      return { outcome: "partial", publishedMessages, errorType: errorType(error) };
    }
  }
  return { outcome: "success", publishedMessages, postedText: rest.at(-1) ?? first };
}

export interface DeliverSlackRequestDeps {
  appClient: SlackClient;
  ops: SlackOperationRunner;
  isUserAllowed: (userId: string) => boolean | Promise<boolean>;
  workspaceEmojiNames: readonly string[];
  health?: HealthState;
  random?: () => number;
}

export async function deliverSlackRequest(
  deps: DeliverSlackRequestDeps,
  client: SlackClient,
  message: InboundSlackMessage,
  execution: ExecutionResult,
): Promise<DeliveryResult> {
  let delivery = execution.delivery ?? { outcome: "failure", publishedMessages: 0 };
  if (execution.finalOutput !== undefined) {
    const allowedUserMentions = new Set(requestUserMentions(message));
    if (message.threadTs) {
      const unresolvedMentions = new Set(
        [...slackUserMentions(execution.finalOutput)].filter(
          (mention) => !allowedUserMentions.has(mention),
        ),
      );
      for (const mention of await explicitThreadUserMentions(
        deps.appClient,
        deps.ops,
        deps.isUserAllowed,
        message.channel,
        message.threadTs,
        unresolvedMentions,
      )) {
        allowedUserMentions.add(mention);
      }
    }
    delivery = await publishResult(
      client,
      deps.ops,
      message,
      execution.finalOutput,
      allowedUserMentions,
      execution.detail,
    );
    if (delivery.outcome !== "success") {
      deps.ops.reportOperatorError(
        "Slack result delivery failure",
        message.requestId,
        delivery.errorType ?? "UnknownDeliveryError",
      );
    }
  }
  const successful = execution.outcome === "success" && delivery.outcome === "success";
  if (delivery.outcome === "success") deps.health?.recordSlackDeliverySuccess();
  else if (execution.finalOutput !== undefined) deps.health?.recordSlackDeliveryFailure();
  if (!successful) {
    await deps.ops.bestEffortSlackOperation(
      client.reactions.add({
        channel: message.channel,
        timestamp: message.messageTs,
        name: "x",
      }),
    );
  }
  if (successful) {
    const random = deps.random ?? Math.random;
    if (deps.workspaceEmojiNames.length > 0 && random() < WORKSPACE_REACTION_PROBABILITY) {
      const name = deps.workspaceEmojiNames[Math.floor(random() * deps.workspaceEmojiNames.length)];
      if (name) {
        await deps.ops.bestEffortSlackOperation(
          client.reactions.add({
            channel: message.channel,
            timestamp: message.messageTs,
            name,
          }),
        );
      }
    }
  }
  return delivery;
}
