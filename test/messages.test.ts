import { describe, expect, test } from "bun:test";
import {
  awaitsThreadReply,
  CHANNEL_REPLY_LIMIT,
  channelSummaryPrompt,
  channelThreadIntent,
  conversationId,
  DEDICATED_CHANNEL_REPLY_LIMIT,
  dedicatedChannelIntent,
  escapeSlackText,
  formatSlackText,
  isSupportedChannelMessage,
  isSupportedDirectMessage,
  MAX_SLACK_RESPONSE_MESSAGES,
  needsChannelSummary,
  parseSlackCommand,
  planChannelReply,
  slackUserMentions,
  splitSlackMessage,
  stripBotMention,
  TRUNCATION_MARKER,
  threadReplyRecipient,
} from "../src/messages.ts";

describe("Slack message helpers", () => {
  test("removes only the bot mention", () => {
    expect(stripBotMention("<@BOT> please ask <@HUMAN>", "BOT")).toBe("please ask <@HUMAN>");
  });

  test("accepts user-authored message subtypes but ignores system subtypes", () => {
    expect(isSupportedDirectMessage()).toBe(true);
    expect(isSupportedDirectMessage("file_share")).toBe(true);
    expect(isSupportedDirectMessage("thread_broadcast")).toBe(false);
    expect(isSupportedChannelMessage("thread_broadcast")).toBe(true);
    expect(isSupportedChannelMessage("bot_message")).toBe(false);
    expect(isSupportedChannelMessage("message_changed")).toBe(false);
  });

  test("recognizes commands case-insensitively with surrounding whitespace", () => {
    expect(parseSlackCommand(" !STATUS ")).toEqual({ kind: "agent", command: "status" });
    expect(parseSlackCommand("  !HeLp\n")).toEqual({ kind: "help" });
    expect(parseSlackCommand("cancel")).toEqual({ kind: "agent", command: "cancel" });
  });

  test("classifies unsupported bang commands without affecting ordinary prompts", () => {
    expect(parseSlackCommand("!stats")).toEqual({ kind: "unknown" });
    expect(parseSlackCommand("!reset please")).toEqual({ kind: "unknown" });
    expect(parseSlackCommand("please! reset")).toBeUndefined();
    expect(parseSlackCommand("What?!")).toBeUndefined();
    expect(parseSlackCommand("reset")).toBeUndefined();
  });

  test("maps channel threads and DMs to stable conversations", () => {
    expect(conversationId("C123", "100.1")).toBe("C123:100.1");
    expect(conversationId("D123")).toBe("dm:D123");
  });

  test("recognizes channel-thread requests without requiring another mention", () => {
    expect(channelThreadIntent("Could you check staging?", "U_BOT", false)).toEqual({
      prompt: "Could you check staging?",
      respond: true,
    });
    expect(channelThreadIntent("laptop: main", "U_BOT", false)).toEqual({
      prompt: "main",
      respond: true,
    });
    expect(channelThreadIntent("<@U_BOT> main", "U_BOT", false)).toEqual({
      prompt: "main",
      respond: true,
    });
  });

  test("ignores acknowledgements, observations, and messages addressed to people", () => {
    expect(channelThreadIntent("Thanks!", "U_BOT", false).respond).toBe(false);
    expect(channelThreadIntent("thanks brett", "U_BOT", true).respond).toBe(false);
    expect(channelThreadIntent("ok main", "U_BOT", true).respond).toBe(true);
    expect(channelThreadIntent("sounds good, proceed", "U_BOT", true).respond).toBe(true);
    expect(channelThreadIntent("thanks <@U_BRETT>", "U_BOT", true).respond).toBe(false);
    expect(channelThreadIntent("What time works for you?", "U_BOT", false).respond).toBe(false);
    expect(channelThreadIntent("FYI, production is healthy.", "U_BOT", false).respond).toBe(false);
    expect(
      channelThreadIntent("No reply needed; production is healthy.", "U_BOT", true).respond,
    ).toBe(false);
    expect(channelThreadIntent("<@U_JANE> can you check this?", "U_BOT", true).respond).toBe(false);
  });

  test("accepts terse answers only while the bot is awaiting a reply", () => {
    expect(channelThreadIntent("the second one", "U_BOT", false).respond).toBe(false);
    expect(channelThreadIntent("the second one", "U_BOT", true).respond).toBe(true);
    expect(awaitsThreadReply("I found two options. Which one should I use?")).toBe(true);
    expect(awaitsThreadReply("Production is healthy.")).toBe(false);
    expect(awaitsThreadReply("See https://example.com/search?q=1&page=2 for details.")).toBe(false);
    expect(awaitsThreadReply("See <https://example.com?foo=bar|search results>.")).toBe(false);
    expect(awaitsThreadReply("See [docs](https://example.com?foo=bar).")).toBe(false);
    expect(awaitsThreadReply("The field type is `foo?: string` and ternary `a ? b : c`.")).toBe(
      false,
    );
    expect(
      awaitsThreadReply(
        "Why did it fail? Missing config.\n\n```ts\nconst x = a ? b : c;\n\nconst y = d ? e : f;\n```",
      ),
    ).toBe(false);
    expect(awaitsThreadReply("Did you check https://example.com?foo=bar?")).toBe(true);
    expect(awaitsThreadReply("Should I use `foo?: string`?")).toBe(true);
    expect(threadReplyRecipient("I sent <@U_CFB> a reminder. What time works?", "U_BRETT")).toBe(
      "U_BRETT",
    );
    expect(threadReplyRecipient("<@U_CFB>, what time works?", "U_BRETT")).toBe("U_CFB");
    expect(threadReplyRecipient("Should I ping <@U_CFB>?", "U_BRETT")).toBe("U_BRETT");
    expect(threadReplyRecipient("Done. <@U_CFB>, what time works?", "U_BRETT")).toBe("U_CFB");
  });

  test("preserves only user mentions explicitly included in the request", () => {
    const allowed = slackUserMentions("ask <@U04ET2XUC3B> about this");

    expect(escapeSlackText("<@U04ET2XUC3B> hi <@U999> & <!channel>", allowed)).toBe(
      "<@U04ET2XUC3B> hi &lt;@U999&gt; &amp; &lt;!channel&gt;",
    );
  });

  test("formats Markdown bold and headings as Slack mrkdwn without changing code", () => {
    const markdown = [
      "## **Summary** ##",
      "### Check `src/messages.ts` in C#",
      "Short answer: **Amp is better**; __Pi is flexible__.",
      "#123 stays literal",
      "",
      "``**literal**``",
      "",
      "```md",
      "## Not a heading",
      "**also literal**",
      "```",
    ].join("\n");

    expect(formatSlackText(markdown)).toBe(
      [
        "*Summary*",
        "*Check `src/messages.ts` in C#*",
        "Short answer: *Amp is better*; *Pi is flexible*.",
        "#123 stays literal",
        "",
        "``**literal**``",
        "",
        "```md",
        "## Not a heading",
        "**also literal**",
        "```",
      ].join("\n"),
    );
  });

  test("splits long output without dropping text", () => {
    const chunks = splitSlackMessage("alpha beta gamma delta", 12);
    expect(chunks).toEqual(["alpha beta", "gamma delta"]);
    expect(chunks.join(" ")).toBe("alpha beta gamma delta");
  });

  test("bounds total output and marks truncation", () => {
    const chunks = splitSlackMessage("word ".repeat(100), 100, 3);

    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
    expect(chunks[2]).toEndWith(TRUNCATION_MARKER);
  });

  test("does not mark output within the total message limit", () => {
    const chunks = splitSlackMessage("word ".repeat(100), 200, MAX_SLACK_RESPONSE_MESSAGES);

    expect(chunks).toHaveLength(MAX_SLACK_RESPONSE_MESSAGES);
    expect(chunks.join(" ")).not.toContain("Output truncated");
  });

  test("provides a visible response for empty agent output", () => {
    expect(splitSlackMessage("  ")).toEqual(["Completed without a text response."]);
  });

  test("detects channel replies exceeding the formatted limit and builds standalone summary prompts", () => {
    expect(needsChannelSummary("short reply")).toBe(false);
    expect(needsChannelSummary("a".repeat(CHANNEL_REPLY_LIMIT))).toBe(false);
    expect(needsChannelSummary("a".repeat(CHANNEL_REPLY_LIMIT + 1))).toBe(true);
    // 250 '&' characters expand to 1,250 characters once escaped.
    expect(needsChannelSummary("&".repeat(250))).toBe(true);

    const prompt = channelSummaryPrompt("  Long answer body.  ");
    expect(prompt).toContain("at most 700 characters");
    expect(prompt).toContain("Do not mention the file or use tools");
    expect(prompt).toContain("<response>\nLong answer body.\n</response>");
  });

  test("plans channel replies with validated summaries and honest fallbacks", () => {
    const allowed = new Set(["<@U1>"]);
    expect(planChannelReply("Short <@U1> <!channel>", allowed)).toEqual({
      kind: "inline",
      text: "Short <@U1> &lt;!channel&gt;",
    });

    const full = "x".repeat(1_500);
    expect(planChannelReply("Summary <@U1> <!channel>", allowed, { detail: full })).toEqual({
      kind: "detail",
      text: "Summary <@U1> &lt;!channel&gt;",
      fallback: "Summary <@U1> &lt;!channel&gt;\n\n_The full response could not be attached._",
      detail: full,
    });

    expect(planChannelReply("", allowed, { detail: full })).toEqual({
      kind: "detail",
      text: "The full response is long, so it is attached as a file.",
      fallback:
        "The response was too long to post here, and attaching it as a file failed. Ask for a shorter answer or try again.",
      detail: full,
    });

    expect(planChannelReply("&".repeat(250), allowed, { detail: full })).toEqual({
      kind: "detail",
      text: "The full response is long, so it is attached as a file.",
      fallback:
        "The response was too long to post here, and attaching it as a file failed. Ask for a shorter answer or try again.",
      detail: full,
    });
  });

  test("dedicatedChannelIntent uses an opt-out blocklist with hybrid non-owner thread gating", () => {
    // Top-level / owner messages respond by default, including file-only uploads.
    expect(dedicatedChannelIntent("prod deploy looks slow today", "U_BOT", false, true)).toEqual({
      prompt: "prod deploy looks slow today",
      respond: true,
    });
    expect(dedicatedChannelIntent("", "U_BOT", false, true, true)).toEqual({
      prompt: "",
      respond: true,
    });
    expect(dedicatedChannelIntent("", "U_BOT", false, true, false).respond).toBe(false);

    // Explicit mentions, laptop:, commands, and pending answers always respond.
    expect(dedicatedChannelIntent("<@U_BOT> // actually look", "U_BOT", false, false)).toEqual({
      prompt: "// actually look",
      respond: true,
    });
    expect(dedicatedChannelIntent("laptop: check CI", "U_BOT", false, false)).toEqual({
      prompt: "check CI",
      respond: true,
    });
    expect(dedicatedChannelIntent("!status", "U_BOT", false, false)).toEqual({
      prompt: "!status",
      respond: true,
    });
    expect(dedicatedChannelIntent("yep", "U_BOT", true, false)).toEqual({
      prompt: "yep",
      respond: true,
    });

    // Opt-out blocklist skips no-reply, //, fyi:/(fyi), acknowledgements, @other-user, and trivial chatter.
    for (const skipped of [
      "No reply needed, just logging this.",
      "// sidebar note for humans",
      "fyi: deploying to staging now",
      "(FYI) rotating keys shortly",
      "Thanks!",
      "got it",
      "<@U_ALICE> can you take a look?",
      ":thumbsup: :fire:",
      "👍",
      "+1",
      "lol",
      "nice!",
      "same",
      "yep",
      "yup",
      "nope",
      "...",
    ]) {
      expect(dedicatedChannelIntent(skipped, "U_BOT", false, true).respond).toBe(false);
    }

    // Hybrid non-owner thread guard: skips plain observations, responds to ?, REQUEST, or files.
    expect(
      dedicatedChannelIntent("I noticed the same latency in us-east", "U_BOT", false, false)
        .respond,
    ).toBe(false);
    expect(
      dedicatedChannelIntent("Is that related to the cache change?", "U_BOT", false, false).respond,
    ).toBe(true);
    expect(
      dedicatedChannelIntent("please check the error logs", "U_BOT", false, false).respond,
    ).toBe(true);
    expect(dedicatedChannelIntent("attached trace", "U_BOT", false, false, true).respond).toBe(
      true,
    );
  });

  test("enforces the 2,500-character dedicated channel reply limit and summary prompt", () => {
    expect(DEDICATED_CHANNEL_REPLY_LIMIT).toBe(2_500);
    expect(needsChannelSummary("a".repeat(2_000), new Set(), DEDICATED_CHANNEL_REPLY_LIMIT)).toBe(
      false,
    );
    expect(needsChannelSummary("a".repeat(2_500), new Set(), DEDICATED_CHANNEL_REPLY_LIMIT)).toBe(
      false,
    );
    expect(needsChannelSummary("a".repeat(2_501), new Set(), DEDICATED_CHANNEL_REPLY_LIMIT)).toBe(
      true,
    );
    expect(channelSummaryPrompt("Long answer", true)).toContain(
      "dedicated Slack channel in at most 1800 characters",
    );
    expect(
      planChannelReply("a".repeat(2_000), new Set(), { limit: DEDICATED_CHANNEL_REPLY_LIMIT }),
    ).toEqual({
      kind: "inline",
      text: "a".repeat(2_000),
    });
    const full = "x".repeat(3_000);
    expect(
      planChannelReply("a".repeat(1_500), new Set(), {
        detail: full,
        limit: DEDICATED_CHANNEL_REPLY_LIMIT,
      }),
    ).toEqual({
      kind: "detail",
      text: "a".repeat(1_500),
      fallback: `${"a".repeat(1_500)}\n\n_The full response could not be attached._`,
      detail: full,
    });
  });
});
