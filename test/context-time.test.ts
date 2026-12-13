import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, UserEntry } from "@earendil-works/pi-durable";
import {
  DEFAULT_TIME_GAP_MS,
  formatCompactDuration,
  formatTimeHeader,
  lastUserTimestamp,
  prependTimeHeader,
} from "../src/context-time.ts";
import { DurableAgentBackend } from "../src/durable-backend.ts";

describe("context-time", () => {
  test("formatCompactDuration formats sub-minute, minute, hour, and day gaps", () => {
    expect(formatCompactDuration(-500)).toBe("<1m");
    expect(formatCompactDuration(30_000)).toBe("<1m");
    expect(formatCompactDuration(15 * 60_000)).toBe("15m");
    expect(formatCompactDuration(3 * 3_600_000)).toBe("3h");
    expect(formatCompactDuration(2 * 86_400_000)).toBe("2d");
  });

  test("lastUserTimestamp uses the most recent timestamp even if entries are out of order", () => {
    const view = {
      entries: [
        { kind: "pi.user", model: [{ timestamp: 300 }] },
        { kind: "pi.assistant", model: [{ timestamp: 400 }] },
        { kind: "pi.user", model: [{ timestamp: 200 }] },
        { kind: "pi.user", model: [{ timestamp: 350 }] },
      ],
    } as never;

    expect(lastUserTimestamp(view)).toBe(350);
  });

  test("formatTimeHeader emits on first turn, idle gaps >= 15m, and local date rollover, and returns null during active exchanges", () => {
    const base = Date.UTC(2026, 11, 14, 16, 15, 0); // Mon Dec 14 2026, 16:15 UTC (09:15 MST)

    // First turn (fresh conversation)
    expect(formatTimeHeader(base, null, { timeZone: "UTC" })).toBe("[Mon Dec 14, 16:15 UTC]");

    // Active back-and-forth exchanges (< 15m, same local day) return null
    expect(formatTimeHeader(base + 60_000, base, { timeZone: "UTC" })).toBeNull();
    expect(
      formatTimeHeader(base + DEFAULT_TIME_GAP_MS - 1_000, base, { timeZone: "UTC" }),
    ).toBeNull();

    // Idle gap >= 15m emits header with compact duration
    expect(formatTimeHeader(base + DEFAULT_TIME_GAP_MS, base, { timeZone: "UTC" })).toBe(
      "[Mon Dec 14, 16:30 UTC — 15m since last message]",
    );
    expect(formatTimeHeader(base + 3 * 3_600_000, base, { timeZone: "UTC" })).toBe(
      "[Mon Dec 14, 19:15 UTC — 3h since last message]",
    );

    // Local calendar date rollover (< 15m gap) emits date header without elapsed suffix
    const beforeMidnightUtc = Date.UTC(2026, 11, 14, 23, 55, 0);
    const afterMidnightUtc = Date.UTC(2026, 11, 15, 0, 5, 0);
    expect(formatTimeHeader(afterMidnightUtc, beforeMidnightUtc, { timeZone: "UTC" })).toBe(
      "[Tue Dec 15, 00:05 UTC]",
    );

    // Local date rollover respects non-UTC timezone (06:55 UTC -> 07:05 UTC is 23:55 -> 00:05 MST)
    const beforeMidnightMst = Date.UTC(2026, 11, 15, 6, 55, 0);
    const afterMidnightMst = Date.UTC(2026, 11, 15, 7, 5, 0);
    expect(formatTimeHeader(afterMidnightMst, beforeMidnightMst, { timeZone: "UTC" })).toBeNull();
    expect(
      formatTimeHeader(afterMidnightMst, beforeMidnightMst, { timeZone: "America/Denver" }),
    ).toMatch(/^\[Tue Dec 15, 00:05 M[SD]T\]$/);
  });

  test("prependTimeHeader prepends cleanly to text and multimodal inputs", () => {
    expect(prependTimeHeader("hello", "[Mon Dec 14, 09:15 MST]")).toBe(
      "[Mon Dec 14, 09:15 MST]\nhello",
    );
    expect(
      prependTimeHeader(
        [
          { type: "text", text: "inspect" },
          { type: "image", data: "abc", mimeType: "image/png" },
        ],
        "[Mon Dec 14, 09:15 MST]",
      ),
    ).toEqual([
      { type: "text", text: "[Mon Dec 14, 09:15 MST]\ninspect" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ]);
  });

  test("DurableAgentBackend prepends time headers from ContextView timestamps only on first turn, rollover, or >= 15m gap", async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "work-agent-time-")));
    let clock = Date.UTC(2026, 11, 14, 23, 30, 0);
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage("r1"),
      fauxAssistantMessage("r2"),
      fauxAssistantMessage("r3"),
      fauxAssistantMessage("r4"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const modelId = faux.provider.getModels()[0]!.id;

    const backend = await DurableAgentBackend.fromStorage(workspace, new MemoryStorage(), models, {
      modelSelection: { model: { provider: faux.provider.id, modelId }, thinkingLevel: "off" },
      now: () => clock,
      timeZone: "UTC",
    });

    try {
      const convId = "C1:1700000000.000100";
      // Turn 1: fresh conversation -> header emitted
      await backend.run({ conversationId: convId, requesterId: "U1", prompt: "first" });

      // Turn 2: +5m same day -> no header
      clock += 5 * 60_000;
      await backend.run({ conversationId: convId, requesterId: "U1", prompt: "second" });

      // Turn 3: +20m (23:55 UTC) -> idle-gap header emitted
      clock += 20 * 60_000;
      await backend.run({ conversationId: convId, requesterId: "U1", prompt: "third" });

      // Turn 4: +10m across UTC midnight (00:05 UTC) -> date rollover header emitted
      clock += 10 * 60_000;
      await backend.run({ conversationId: convId, requesterId: "U1", prompt: "fourth" });

      const listed = await backend.listConversations();
      const conv = await backend.durableHarness.conversation(
        Number(listed[0]!.sessionId) as never,
        context,
      );
      const view = await conv!.context(context);
      const userTexts = view.entries
        .filter((entry) => UserEntry.is(entry))
        .map((entry) => {
          const content = entry.model?.[0]?.content;
          if (typeof content === "string") return content;
          return content?.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
        });

      expect(userTexts).toEqual([
        "[Mon Dec 14, 23:30 UTC]\nfirst",
        "second",
        "[Mon Dec 14, 23:55 UTC — 20m since last message]\nthird",
        "[Tue Dec 15, 00:05 UTC]\nfourth",
      ]);
    } finally {
      await backend.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
