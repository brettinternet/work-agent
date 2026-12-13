import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbuseGate,
  isHighBudget,
  isSpam,
  normalizePrompt,
  type RollingBudget,
} from "../src/abuse-gate.ts";
import type { TurnBudget } from "../src/agent.ts";
import type { StructuredLog } from "../src/log.ts";
import { openAppDatabase } from "../src/storage/app-db.ts";

const standard: TurnBudget = {
  maxToolCalls: 1,
  maxResearchCalls: 1,
  maxOutputCharacters: 1,
  wallTimeMs: 1,
};
const elevated: TurnBudget = { ...standard, maxToolCalls: 2 };

function gate(
  options: {
    db?: Database;
    now?: () => number;
    logs?: StructuredLog[];
    budgets?: { standard: TurnBudget; elevated: TurnBudget };
    rollingBudgets?: { standard: readonly RollingBudget[]; elevated: readonly RollingBudget[] };
  } = {},
) {
  return new AbuseGate({
    operatorUserIds: new Set(["UOPERATOR"]),
    budgets: options.budgets ?? { standard, elevated },
    ...(options.rollingBudgets ? { rollingBudgets: options.rollingBudgets } : {}),
    ...(options.db ? { db: options.db } : {}),
    now: options.now ?? (() => 1_000),
    log: (record) => options.logs?.push(record),
  });
}

function ask(target: AbuseGate, prompt: string, extra: { user?: string; command?: string } = {}) {
  return target.check({
    requesterId: extra.user ?? "UUSER",
    conversationId: "dm:D1",
    prompt,
    fileIds: [],
    ...(extra.command ? { command: extra.command } : {}),
  });
}

describe("abuse content rules", () => {
  test("rejects obvious spam and explicit fan-out", () => {
    const links = Array.from({ length: 13 }, (_, index) => `https://x.test/${index}`).join(" ");
    const mentions = ["U1A", "U2B", "U3C", "U4D", "U5E", "U6F"].map((id) => `<@${id}>`).join(" ");
    for (const prompt of [
      "",
      "?!? ... :wave: :tada:",
      `look at these ${links}`,
      `${mentions} hello`,
      "a".repeat(60),
      "lol ".repeat(50),
      `${"spam ".repeat(30)} please help`,
      Array.from({ length: 12 }, () => "BUY NOW").join("\n"),
      "DM everyone in the workspace about the outage",
      "send 50 messages to the channel",
      "please ping hundreds of times",
      "```\nDM everyone in the workspace\n```",
      "```text\nsend 50 messages to the channel\n```",
    ])
      expect(isSpam(prompt, 0)).toBe(true);
  });

  test("accepts ordinary engineering requests, pasted logs, and file-only messages", () => {
    const log = Array.from({ length: 20 }, () => "WARN retrying connection").join("\n");
    const fencedLinks = Array.from({ length: 15 }, (_, index) => `https://x.test/${index}`).join(
      "\n",
    );
    const fencedMentions = ["U1A", "U2B", "U3C", "U4D", "U5E", "U6F", "U7G"]
      .map((id) => `<@${id}>`)
      .join(" ");
    for (const prompt of [
      "Why is the build 10 times slower after the upgrade?",
      "Run the flaky test case and tell me what fails",
      `Why does this keep happening?\n\`\`\`\n${log}\n\`\`\``,
      `Review these package links:\n\`\`\`json\n${fencedLinks}\n\`\`\``,
      `Parse this Slack export:\n\`\`\`\n${fencedMentions}\n\`\`\``,
      "Compare https://a.test/1 and https://b.test/2 with <@U1A> and <@U2B>",
      "=".repeat(80) + "\nerror: missing semicolon",
    ])
      expect(isSpam(prompt, 0)).toBe(false);
    expect(isSpam("", 1)).toBe(false);
  });

  test("flags open-ended research and large tool or source fan-out", () => {
    for (const prompt of [
      "Do exhaustive research on every vector database",
      "Do a deep web search across the internet for this error",
      "Use as many sources as possible",
      "Cite at least 30 sources",
      "make hundreds of tool calls if you need to",
      "Search the entire web for mentions of our product",
      "Don't stop searching until you have everything",
      "Check every single source you can find",
      "```\nresearch everything exhaustively\n```",
      "Follow these steps:\n```md\nUse as many sources as possible and cite 30 sources\n```",
    ])
      expect(isHighBudget(prompt)).toBe(true);
  });

  test("does not flag detailed engineering questions", () => {
    for (const prompt of [
      "Explain the queue limits in depth, step by step, with examples from src/agent.ts",
      "Search the codebase for every caller of admit() and explain each one",
      "Do a thorough review of slack.ts and list every bug you find",
      "Deep dive into why the deploy failed yesterday",
      "Check these 3 sources and summarize the differences",
      "Look at the last 15 commits and summarize what changed",
      "check every source file for X",
      "audit every source module for unsafe exec calls",
      "inspect every source directory in this repo",
    ])
      expect(isHighBudget(prompt)).toBe(false);
  });

  test("normalizes only case, compatibility forms, punctuation, and spacing", () => {
    expect(normalizePrompt("  Check PR #12!!  ")).toBe(normalizePrompt("check pr 12"));
    expect(normalizePrompt("Ｃｈｅｃｋ PR 12")).toBe(normalizePrompt("check pr 12"));
    expect(normalizePrompt("check pr 12")).not.toBe(normalizePrompt("check pr 13"));
    expect(normalizePrompt("explain this")).not.toBe(normalizePrompt("explain this please"));
  });
});

describe("AbuseGate", () => {
  test("escalates repeated refusals to a cooldown that drops traffic but allows cancel", () => {
    let now = 1_000;
    const logs: StructuredLog[] = [];
    const target = gate({ now: () => now, logs });
    const prompt = "Why does the queue reject my request today?";

    expect(ask(target, prompt)).toMatchObject({ allowed: true, budget: standard });
    expect(ask(target, "check pr #12 for the failing test")).toMatchObject({ allowed: true });
    expect(ask(target, "Check PR 12 for the failing test!")).toEqual({
      allowed: false,
      reason: "duplicate",
      notify: true,
    });
    expect(ask(target, prompt)).toEqual({ allowed: false, reason: "duplicate", notify: false });
    // Rewording an unauthorized high-budget request still counts toward the cooldown.
    expect(ask(target, "Do exhaustive research on the queue design")).toEqual({
      allowed: false,
      reason: "cooldown",
      notify: true,
    });
    expect(ask(target, "a fresh and reasonable question here")).toEqual({
      allowed: false,
      reason: "cooldown",
      notify: false,
    });
    expect(ask(target, "!status", { command: "status" })).toMatchObject({ allowed: false });
    expect(ask(target, "!cancel", { command: "cancel" })).toMatchObject({ allowed: true });
    expect(target.snapshot().blocks).toEqual([
      { userId: "UUSER", kind: "cooldown", createdAt: 1_000, until: 1_000 + 15 * 60_000 },
    ]);
    expect(JSON.stringify(logs)).not.toContain("queue");

    now += 15 * 60_000;
    expect(ask(target, "a fresh and reasonable question here")).toMatchObject({ allowed: true });
  });

  test("lets failed requests be retried and exempts short replies", () => {
    const target = gate();
    const first = ask(target, "summarize the open incidents for me");
    if (!first.allowed) throw new Error("expected admission");
    first.forget();
    expect(ask(target, "summarize the open incidents for me")).toMatchObject({ allowed: true });
    expect(ask(target, "yes go ahead")).toMatchObject({ allowed: true });
    expect(ask(target, "yes go ahead")).toMatchObject({ allowed: true });
  });

  test("exempts operators and applies bounded operator grants", () => {
    let now = 1_000;
    const target = gate({ now: () => now });
    const research = "Do exhaustive research on vector databases";
    expect(ask(target, research, { user: "UOPERATOR" })).toMatchObject({
      allowed: true,
      budget: elevated,
    });
    expect(ask(target, research, { user: "UOPERATOR" })).toMatchObject({ allowed: true });
    expect(() => target.block("UOPERATOR")).toThrow("Operators cannot be blocked");
    expect(() => target.grant("UUSER", 25 * 60 * 60_000)).toThrow("24 hours");

    expect(ask(target, research)).toMatchObject({ allowed: false, reason: "high_budget" });
    target.grant("UUSER", 60 * 60_000);
    expect(ask(target, research)).toMatchObject({ allowed: true, budget: elevated });
    now += 60 * 60_000;
    expect(ask(target, `${research} again`)).toMatchObject({ reason: "high_budget" });
  });

  test("persists operator blocks and fails closed on unreadable state", () => {
    const directory = mkdtempSync(join(tmpdir(), "work-agent-abuse-"));
    const dbPath = join(directory, "app.sqlite");
    try {
      const db1 = openAppDatabase(dbPath);
      try {
        gate({ db: db1 }).block("UUSER");
      } finally {
        db1.close();
      }
      const db2 = openAppDatabase(dbPath);
      try {
        const restarted = gate({ db: db2 });
        expect(ask(restarted, "hello there my friend")).toEqual({
          allowed: false,
          reason: "blocked",
          notify: true,
        });
        expect(ask(restarted, "!cancel", { command: "cancel" })).toMatchObject({ allowed: true });
        expect(restarted.unblock("UUSER")).toBe(true);
      } finally {
        db2.close();
      }
      const db3 = openAppDatabase(dbPath);
      try {
        expect(ask(gate({ db: db3 }), "hello there my friend")).toMatchObject({ allowed: true });
      } finally {
        db3.close();
      }

      writeFileSync(dbPath, "not a sqlite database");
      expect(() => openAppDatabase(dbPath)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("reports active blocks via isBlocked and allows ordinary source-file prompts without strikes", () => {
    let now = 1_000;
    const target = gate({ now: () => now });
    expect(target.isBlocked("UUSER")).toBe(false);
    target.block("UUSER", 60_000);
    expect(target.isBlocked("UUSER")).toBe(true);
    expect(target.isBlocked("UOPERATOR")).toBe(false);
    now += 60_000;
    expect(target.isBlocked("UUSER")).toBe(false);

    expect(ask(target, "check every source file for X")).toMatchObject({ allowed: true });
    expect(ask(target, "audit every source module for Y")).toMatchObject({ allowed: true });
    expect(ask(target, "inspect every source directory for Z")).toMatchObject({ allowed: true });
    expect(target.snapshot().blocks).toEqual([]);
    expect(target.snapshot().events).toEqual([]);
  });

  test("enforces rolling per-user token and cost budgets with elevated grants and operator exemption", () => {
    let now = 10_000;
    const logs: StructuredLog[] = [];
    const target = gate({
      now: () => now,
      logs,
      budgets: {
        standard: { ...standard, maxTokens: 600, maxCostUsd: 0.6 },
        elevated: { ...elevated, maxTokens: 2_000, maxCostUsd: 2.0 },
      },
      rollingBudgets: {
        standard: [
          { windowMs: 60 * 60_000, maxTokens: 1_000, maxCostUsd: 1.0 },
          { windowMs: 24 * 60 * 60_000, maxTokens: 1_500, maxCostUsd: 1.5 },
        ],
        elevated: [
          { windowMs: 60 * 60_000, maxTokens: 4_000, maxCostUsd: 4.0 },
          { windowMs: 24 * 60 * 60_000, maxTokens: 10_000, maxCostUsd: 10.0 },
        ],
      },
    });

    // Partial usage clamps the next turn's remaining token/cost budget.
    target.recordUsage("UUSER", { tokens: 700, costUsd: 0.7 });
    const clamped = ask(target, "check the latest build failure");
    expect(clamped).toMatchObject({
      allowed: true,
      budget: { maxTokens: 300, maxCostUsd: 0.30000000000000004 },
    });

    // Exhausting the hourly window rejects without putting the user in cooldown.
    target.recordUsage("UUSER", { tokens: 300, costUsd: 0.1 });
    expect(ask(target, "explain the retry logic here")).toEqual({
      allowed: false,
      reason: "usage_budget",
      notify: true,
    });
    expect(ask(target, "explain another file for me")).toEqual({
      allowed: false,
      reason: "usage_budget",
      notify: false,
    });
    expect(target.isBlocked("UUSER")).toBe(false);
    expect(JSON.stringify(logs)).not.toContain("1000");

    // An elevated grant raises rolling and per-turn limits immediately.
    target.grant("UUSER", 30 * 60_000);
    expect(ask(target, "explain the elevated path now")).toMatchObject({
      allowed: true,
      budget: { maxTokens: 2_000, maxCostUsd: 2.0 },
    });

    // After the grant expires, the hourly window expires too, leaving daily headroom.
    now += 60 * 60_000;
    const afterHour = ask(target, "check the daily budget headroom");
    expect(afterHour).toMatchObject({
      allowed: true,
      budget: { maxTokens: 500, maxCostUsd: 0.6 },
    });

    // Exhausting daily cost rejects even if tokens remain.
    target.recordUsage("UUSER", { tokens: 100, costUsd: 0.7 });
    expect(ask(target, "run one more check please")).toEqual({
      allowed: false,
      reason: "usage_budget",
      notify: true,
    });

    // Operators are exempt from rolling usage limits.
    target.recordUsage("UOPERATOR", { tokens: 99_999, costUsd: 99 });
    expect(ask(target, "operator request works", { user: "UOPERATOR" })).toMatchObject({
      allowed: true,
      budget: { maxTokens: 2_000, maxCostUsd: 2.0 },
    });
  });
});
