import type { AgentCommand } from "./agent.ts";

export const SLACK_MESSAGE_LIMIT = 3_500;
export const MAX_SLACK_RESPONSE_MESSAGES = 3;
export const TRUNCATION_MARKER =
  "\n\n_Output truncated. Ask for a narrower response to see the omitted portion._";
const AGENT_COMMANDS = new Set<AgentCommand>(["reset", "status", "cancel"]);

/** Hard inline budget for one formatted reply in a shared channel, including thread replies. */
export const CHANNEL_REPLY_LIMIT = 1_000;
/** Hard inline budget for one formatted reply in a dedicated bot channel. */
export const DEDICATED_CHANNEL_REPLY_LIMIT = 2_500;
const EMPTY_RESPONSE = "Completed without a text response.";
const DETAIL_UNAVAILABLE_NOTE = "\n\n_The full response could not be attached._";
/** Requested summary length; leaves room for formatting expansion before the hard check. */
const SUMMARY_TARGET = 700;
const DEDICATED_SUMMARY_TARGET = 1_800;
const SUMMARY_UNAVAILABLE = "The full response is long, so it is attached as a file.";
const LONG_REPLY_FAILED =
  "The response was too long to post here, and attaching it as a file failed. Ask for a shorter answer or try again.";

const SLACK_FORMAT_GUIDANCE =
  "Format for Slack: no Markdown `#` headings or pipe tables (use `*bold*` lead-ins, flat bullets, a short code block, or a visual instead), bare URLs instead of `[text](url)`, and no closing offers unless genuinely blocked.";

/** Per-request guidance for Slack DMs. */
export const DM_REPLY_GUIDANCE = `<slack-delivery>
This is a Slack DM. Be concise and easy to scan: lead with the answer, scale detail to the ask, and skip pleasantries or tool narration. ${SLACK_FORMAT_GUIDANCE}
</slack-delivery>`;

/** Per-request guidance for shared channels. */
export const CHANNEL_REPLY_GUIDANCE = `<slack-delivery>
This is a shared Slack channel thread. Reply in about 50–100 words: lead with the answer, then only the important caveat and next step. Skip routine reports, repeated context, and tool narration. ${SLACK_FORMAT_GUIDANCE} Write extensive detail only when requested or genuinely necessary; a reply over ${CHANNEL_REPLY_LIMIT.toLocaleString("en-US")} characters is posted as a short summary with the full text attached as a file.
</slack-delivery>`;

/** Per-request guidance for dedicated channels where the bot is the primary host. */
export const DEDICATED_CHANNEL_REPLY_GUIDANCE = `<slack-delivery>
This is your dedicated Slack channel where you are the primary host rather than a guest in a shared channel. Give clear, direct answers scaled to the question—concise for quick asks and thorough when detail helps—without routine status filler or tool narration. ${SLACK_FORMAT_GUIDANCE} A reply over ${DEDICATED_CHANNEL_REPLY_LIMIT.toLocaleString("en-US")} characters is posted as a summary with the full text attached as a file.
</slack-delivery>`;

export const HELP_MESSAGE = `Work Agent commands:
• !help — show this help
• !status — show the conversation session
• !reset — start a fresh session
• !cancel (or cancel) — stop the active request

Send a prompt or attach a supported text/image file in a DM. In a shared channel, mention the bot to start or rejoin a thread; clear requests in an active bot thread and answers to a question directed at you need no mention (use an @mention or \`laptop:\` for other follow-ups). In a dedicated channel, top-level posts start a thread without an @mention; skip the bot with \`//\`, \`fyi:\`, \`@person\`, or \`no reply needed\`.`;

export type SlackCommand =
  | { kind: "agent"; command: AgentCommand }
  | { kind: "help" }
  | { kind: "unknown" };

export function parseSlackCommand(text: string): SlackCommand | undefined {
  const value = text.trim().toLowerCase();
  if (value === "!help") return { kind: "help" };
  if (value === "cancel") return { kind: "agent", command: "cancel" };

  const match = /^!(reset|status|cancel)$/.exec(value);
  const command = match?.[1] as AgentCommand | undefined;
  if (command && AGENT_COMMANDS.has(command)) return { kind: "agent", command };
  return value.startsWith("!") ? { kind: "unknown" } : undefined;
}

export function isSupportedDirectMessage(subtype?: string): boolean {
  return subtype === undefined || subtype === "file_share";
}

export function isSupportedChannelMessage(subtype?: string): boolean {
  return isSupportedDirectMessage(subtype) || subtype === "thread_broadcast";
}

export function stripBotMention(text: string, botUserId: string): string {
  return text.replaceAll(`<@${botUserId}>`, "").trim();
}

const ACKNOWLEDGEMENT =
  /^(?:(?:thanks|thank you|thx)(?:[,.!\s]+(?:<@[A-Z0-9_]+>|[a-z][\w'-]*))?|got it|okay|ok|sounds good|great|cool|perfect|done)[.!\s]*$/i;
const NO_REPLY = /\b(?:no (?:reply|response) (?:needed|required)|no need to (?:reply|respond))\b/i;
const SIDEBAR_OPT_OUT = /^(?:\/\/|\(fyi\)(?:\b|[\s:,-]|$)|fyi\s*:)/i;
const HUMAN_ADDRESSEE = /^<@[A-Z0-9_]+>[,:]?\s*/;
const TRIVIAL_CHATTER =
  /^(?:[\s.!?,…\-–—]*(?::[a-z0-9_+-]+:|(?:\p{Extended_Pictographic}|\uFE0F|\u200D)+|\+1|\b(?:lol|lmao|nice|same|yep|yup|nope)\b)[\s.!?,…\-–—]*)+$|^[\s.!?,…\-–—]+$/iu;
const REQUEST =
  /^(?:(?:also|actually|and|but|no)[,\s]+)*(?:(?:can|could|would|will|should) you\b|please\b|(?:check|compare|create|debug|explain|find|fix|implement|investigate|look|open|review|run|show|summarize|test|try|update|verify)\b)|\b(?:what about|how about|can we|could we|should we)\b/i;
const LAPTOP_PREFIX = /^laptop\s*[:,]\s*/i;

export interface ChannelThreadIntent {
  prompt: string;
  respond: boolean;
}

/** Conservatively infers whether a reply in a bot-owned channel thread is for the bot. */
export function channelThreadIntent(
  text: string,
  botUserId: string,
  awaitingReply: boolean,
  allowRequest = true,
): ChannelThreadIntent {
  const trimmed = text.trim();
  const explicitlyMentioned = trimmed.includes(`<@${botUserId}>`);
  const laptopPrompt = trimmed.replace(LAPTOP_PREFIX, "");
  const explicitlyAddressed = laptopPrompt !== trimmed;
  const prompt = stripBotMention(explicitlyAddressed ? laptopPrompt : trimmed, botUserId);

  if (explicitlyMentioned || explicitlyAddressed || parseSlackCommand(prompt)) {
    return { prompt, respond: true };
  }
  if (NO_REPLY.test(prompt) || ACKNOWLEDGEMENT.test(prompt) || HUMAN_ADDRESSEE.test(prompt)) {
    return { prompt, respond: false };
  }
  return {
    prompt,
    respond: awaitingReply || (allowRequest && REQUEST.test(prompt)),
  };
}

/**
 * Generous opt-out intent filter for dedicated bot channels.
 * Top-level posts and replies from the thread owner (or threads with no recorded owner) respond by
 * default unless matched by the opt-out blocklist. Replies from another allowed user in an owned
 * thread require a question, clear request, attached file, or explicit address/pending answer.
 */
export function dedicatedChannelIntent(
  text: string,
  botUserId: string,
  awaitingReply: boolean,
  isTopLevelOrOwner = true,
  hasFiles = false,
): ChannelThreadIntent {
  const trimmed = text.trim();
  const explicitlyMentioned = trimmed.includes(`<@${botUserId}>`);
  const laptopPrompt = trimmed.replace(LAPTOP_PREFIX, "");
  const explicitlyAddressed = laptopPrompt !== trimmed;
  const prompt = stripBotMention(explicitlyAddressed ? laptopPrompt : trimmed, botUserId);

  if (explicitlyMentioned || explicitlyAddressed || parseSlackCommand(prompt)) {
    return { prompt, respond: true };
  }
  if (!prompt) {
    return { prompt, respond: hasFiles };
  }
  if (
    NO_REPLY.test(prompt) ||
    SIDEBAR_OPT_OUT.test(prompt) ||
    ACKNOWLEDGEMENT.test(prompt) ||
    HUMAN_ADDRESSEE.test(prompt)
  ) {
    return { prompt, respond: false };
  }
  if (awaitingReply) {
    return { prompt, respond: true };
  }
  if (TRIVIAL_CHATTER.test(prompt)) {
    return { prompt, respond: false };
  }
  if (isTopLevelOrOwner) {
    return { prompt, respond: true };
  }
  return {
    prompt,
    respond: hasFiles || prompt.includes("?") || REQUEST.test(prompt),
  };
}

/** True when the end of an agent response appears to hand the turn back to a user. */
export function awaitsThreadReply(text: string): boolean {
  const withoutFencedCode = text.replace(/```[\s\S]*?```/g, "\u0000");
  const ending =
    withoutFencedCode
      .trim()
      .split(/\n\s*\n/)
      .at(-1) ?? "";
  const prose = ending
    .replaceAll("\0", "")
    .replace(/`+[^`\n]*`+/g, "")
    .replace(/<https?:\/\/[^>\n]+>|https?:\/\/[^\s<>()]*[^\s<>().,!?;:'"]/gi, "");
  return /\?|\b(?:let me know|which (?:one|option)|would you like|should I)\b/i.test(prose);
}

/** A direct @address on the question overrides the requester as the expected respondent. */
export function threadReplyRecipient(text: string, requesterId: string): string {
  const ending =
    text
      .trim()
      .split(/\n\s*\n/)
      .at(-1) ?? "";
  const addressedQuestion = /(?:^|[.!?]\s+)<@([A-Z0-9_]+)>[,:]?\s*[^.!?]*\?/g;
  let recipient = requesterId;
  for (const match of ending.matchAll(addressedQuestion)) recipient = match[1]!;
  return recipient;
}

export function splitSlackMessage(
  text: string,
  limit = SLACK_MESSAGE_LIMIT,
  maxMessages = MAX_SLACK_RESPONSE_MESSAGES,
): string[] {
  const value = text.trim();
  if (!value) return ["Completed without a text response."];

  const chunks: string[] = [];
  let remaining = value;
  while (remaining.length > limit) {
    const newline = remaining.lastIndexOf("\n", limit);
    const space = remaining.lastIndexOf(" ", limit);
    const splitAt = Math.max(newline, space, Math.floor(limit * 0.6));
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  chunks.push(remaining);

  if (chunks.length <= maxMessages) return chunks;
  const published = chunks.slice(0, maxMessages);
  published[maxMessages - 1] =
    published[maxMessages - 1]!.slice(0, limit - TRUNCATION_MARKER.length).trimEnd() +
    TRUNCATION_MARKER;
  return published;
}

/** Formats a shared-channel reply without splitting it. */
function formatChannelReply(
  text: string,
  allowedUserMentions: ReadonlySet<string> = new Set(),
): string {
  return formatSlackText(text.trim() || EMPTY_RESPONSE, allowedUserMentions);
}

function fitsSummary(
  summary: string,
  allowedUserMentions?: ReadonlySet<string>,
  prefix = "",
  limit = CHANNEL_REPLY_LIMIT,
): boolean {
  const summaryLimit = limit - DETAIL_UNAVAILABLE_NOTE.length;
  return (
    Boolean(summary.trim()) &&
    prefix.length + formatChannelReply(summary, allowedUserMentions).length <= summaryLimit
  );
}

/**
 * True when a channel reply exceeds `limit` (default {@link CHANNEL_REPLY_LIMIT}) after Slack
 * escaping. `allowedUserMentions` is a subset of the mentions allowed at delivery; any other
 * mention is checked escaped, which is only longer, so this check is never looser than delivery.
 */
export function needsChannelSummary(
  response: string,
  allowedUserMentions: ReadonlySet<string> = new Set(),
  limit = CHANNEL_REPLY_LIMIT,
): boolean {
  return formatChannelReply(response, allowedUserMentions).length > limit;
}

/** Prompts for a single standalone summary of an overflowing channel reply. */
export function channelSummaryPrompt(response: string, dedicated = false): string {
  const target = dedicated ? DEDICATED_SUMMARY_TARGET : SUMMARY_TARGET;
  const scope = dedicated ? "dedicated" : "shared";
  return [
    `Summarize the following response for a ${scope} Slack channel in at most ${target} characters.`,
    "Lead with the answer, then any material caveat and next step, so readers need not open the attached file.",
    "Format for Slack: use *bold* lead-ins and flat bullets where helpful; never use Markdown # headings, pipe tables, or [text](url) links.",
    "Do not mention the file or use tools. Reply with only the summary.",
    "",
    "<response>",
    response.trim(),
    "</response>",
  ].join("\n");
}

export type ChannelReply =
  | { kind: "inline"; text: string }
  | { kind: "detail"; text: string; fallback: string; detail: string };

/**
 * Plans one channel reply within `options.limit` (default {@link CHANNEL_REPLY_LIMIT}), including
 * an optional trusted mrkdwn `label`. A response that does not fit is preserved in full as `detail`
 * and introduced by a validated summary or an honest note. `fallback` is the single reply to send
 * when attaching the detail fails.
 */
export function planChannelReply(
  output: string,
  allowedUserMentions: ReadonlySet<string>,
  options: { detail?: string; label?: string; limit?: number } = {},
): ChannelReply {
  const { detail, label, limit = CHANNEL_REPLY_LIMIT } = options;
  const prefix = label ? `${label} ` : "";
  const text = `${prefix}${formatChannelReply(output, allowedUserMentions)}`;
  if (detail === undefined && text.length <= limit) return { kind: "inline", text };
  const summary =
    detail !== undefined && fitsSummary(output, allowedUserMentions, prefix, limit)
      ? text
      : undefined;
  return {
    kind: "detail",
    text: summary ?? `${prefix}${SUMMARY_UNAVAILABLE}`,
    fallback: summary ? `${summary}${DETAIL_UNAVAILABLE_NOTE}` : `${prefix}${LONG_REPLY_FAILED}`,
    detail: detail ?? output,
  };
}

/** Returns user mention entities that the Slack user explicitly included. */
export function slackUserMentions(text: string): ReadonlySet<string> {
  return new Set(text.match(/<@[A-Z0-9]+>/g) ?? []);
}

/**
 * Escapes Slack's three reserved characters so untrusted agent output cannot
 * inject special mentions (`<!channel>`), unapproved user mentions, fake
 * channel links, or disguised link labels. Slack renders escaped entities back
 * as literal text. User mentions explicitly present in the request may be
 * preserved so the agent can intentionally address the same person.
 */
export function escapeSlackText(
  text: string,
  allowedUserMentions: ReadonlySet<string> = new Set(),
): string {
  return text.replace(/<@[A-Z0-9_]+>|[&<>]/g, (value) => {
    if (allowedUserMentions.has(value)) return value;
    if (value === "&") return "&amp;";
    if (value === ">") return "&gt;";
    return value.length === 1 ? "&lt;" : `&lt;${value.slice(1, -1)}&gt;`;
  });
}

function stripMarkdownBoldOutsideCode(text: string): string {
  return text
    .split(/(`+[^`\n]*`+)/g)
    .map((part, index) =>
      index % 2 === 0
        ? part.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "$1").replace(/__(?=\S)([^\n]*?\S)__/g, "$1")
        : part,
    )
    .join("");
}

function formatSlackHeadingsAndBold(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const heading = /^#{1,6}[ \t]+([^\n]+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
      if (heading?.[1]) {
        const cleaned = stripMarkdownBoldOutsideCode(heading[1])
          .replace(/^\*(?=\S)([^\n]*?\S)\*$/, "$1")
          .trim();
        return cleaned ? `*${cleaned}*` : "";
      }
      return line
        .split(/(`+[^`\n]*`+)/g)
        .map((part, index) =>
          index % 2 === 0
            ? part
                .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "*$1*")
                .replace(/__(?=\S)([^\n]*?\S)__/g, "*$1*")
            : part,
        )
        .join("");
    })
    .join("\n");
}

/** Escapes untrusted text and translates Markdown bold and headings to Slack mrkdwn. */
export function formatSlackText(
  text: string,
  allowedUserMentions: ReadonlySet<string> = new Set(),
): string {
  return escapeSlackText(text, allowedUserMentions)
    .split(/(```[\s\S]*?```)/g)
    .map((part, index) => (index % 2 === 0 ? formatSlackHeadingsAndBold(part) : part))
    .join("");
}

export function conversationId(channel: string, threadTs?: string): string {
  return threadTs ? `${channel}:${threadTs}` : `dm:${channel}`;
}
