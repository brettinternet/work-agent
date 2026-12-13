import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AgentBudgetExceededError, QueuedAgentBackend, type VisualUpload } from "../src/agent.ts";
import { DurableAgentBackend } from "../src/durable-backend.ts";
import type { LogWriter } from "../src/log.ts";
import { uploadSlackVisual } from "../src/slack-delivery.ts";
import {
  buildSlackRequestContext,
  MAX_VISUALS_PER_REQUEST,
  type SlackClient,
  SlackOperationRunner,
} from "../src/slack-transport.ts";
import {
  MAX_BAR_ITEMS,
  MAX_LINE_POINTS,
  MAX_RENDER_WIDTH,
  MAX_STATS_METRICS,
  MAX_SVG_HEIGHT,
  MAX_TIMELINE_EVENTS,
  renderVisualSvg,
  renderVisualToPng,
  type VisualSpec,
} from "../src/visuals.ts";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(png: Uint8Array): { width: number; height: number } {
  expect(png.byteLength).toBeGreaterThan(24);
  expect(png.subarray(0, 8)).toEqual(PNG_MAGIC);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("visual renderer", () => {
  test("renders valid PNG buffers for bar, line, timeline, and stats specs", () => {
    const specs: VisualSpec[] = [
      {
        type: "bar",
        title: "Top Contributors",
        subtitle: "Last 30 days",
        unit: "commits",
        items: [
          { label: "Alice", value: 42, accent: "blue" },
          { label: "Bob", value: 28, accent: "green" },
          { label: "Carol", value: 19, accent: "violet" },
        ],
      },
      {
        type: "line",
        title: "Weekly Commit Velocity",
        unit: "commits",
        accent: "green",
        points: [
          { label: "W1", value: 18 },
          { label: "W2", value: 24 },
          { label: "W3", value: 21 },
          { label: "W4", value: 35 },
        ],
      },
      {
        type: "timeline",
        title: "Deploy Window",
        subtitle: "Mon Dec 14",
        events: [
          { start: "09:00", end: "10:30", title: "Canary rollout", location: "us-west" },
          { start: "11:00", end: "12:00", title: "Soak & verification", accent: "green" },
        ],
      },
      {
        type: "stats",
        title: "Sprint Summary",
        subtitle: "ENG team",
        metrics: [
          {
            label: "PRs Merged",
            value: "34",
            delta: "+18%",
            detail: "vs prior 14d",
            accent: "green",
          },
          { label: "Median Review", value: "2.4h", delta: "-30m", accent: "blue" },
          { label: "Open Incidents", value: 0, detail: "all clear", accent: "violet" },
        ],
      },
    ];

    for (const spec of specs) {
      const png = renderVisualToPng(spec);
      const dims = readPngDimensions(png);
      expect(dims.width).toBeGreaterThanOrEqual(800);
      expect(dims.width).toBeLessThanOrEqual(MAX_RENDER_WIDTH);
      expect(dims.height).toBeGreaterThan(100);
    }
  });

  test("escapes XML metacharacters and control characters safely across all chart types", () => {
    const hostile = `<script>alert("x")</script> & 'quoted' \u0007`;
    const specs: VisualSpec[] = [
      {
        type: "bar",
        title: hostile,
        subtitle: hostile,
        unit: "<&>",
        items: [{ label: hostile, value: 10 }],
      },
      {
        type: "line",
        title: hostile,
        points: [
          { label: hostile, value: 1 },
          { label: `b<&>"'`, value: 2 },
        ],
      },
      {
        type: "timeline",
        title: hostile,
        events: [{ start: "09:00", end: "10:00", title: hostile, location: hostile }],
      },
      {
        type: "stats",
        title: hostile,
        metrics: [{ label: hostile, value: hostile, delta: hostile, detail: hostile }],
      },
    ];

    for (const spec of specs) {
      const { svg } = renderVisualSvg(spec);
      expect(svg).not.toContain("<script>");
      expect(svg).not.toContain("\u0007");
      expect(svg).toContain("&lt;script&gt;");
      expect(svg).toContain("&amp;");
      const png = renderVisualToPng(spec);
      readPngDimensions(png);
    }
  });

  test("rejects raw SVG, unknown visual types, invalid values, and item/dimension overflows", () => {
    expect(() =>
      renderVisualToPng({ type: "svg", svg: "<svg></svg>" } as unknown as VisualSpec),
    ).toThrow(/Unsupported visual type/);

    expect(() =>
      renderVisualToPng({
        type: "bar",
        title: "Empty",
        items: [],
      }),
    ).toThrow(/at least 1 item/);

    expect(() =>
      renderVisualToPng({
        type: "bar",
        title: "Too many",
        items: Array.from({ length: MAX_BAR_ITEMS + 1 }, (_, i) => ({
          label: `item-${i}`,
          value: i + 1,
        })),
      }),
    ).toThrow(/at most 14 items/);

    expect(() =>
      renderVisualToPng({
        type: "bar",
        title: "Non-finite",
        items: [{ label: "bad", value: Number.NaN }],
      }),
    ).toThrow(/finite number/);

    expect(() =>
      renderVisualToPng({
        type: "line",
        title: "Too few",
        points: [{ label: "A", value: 1 }],
      }),
    ).toThrow(/at least 2 points/);

    expect(() =>
      renderVisualToPng({
        type: "line",
        title: "Too many",
        points: Array.from({ length: MAX_LINE_POINTS + 1 }, (_, i) => ({
          label: `P${i}`,
          value: i,
        })),
      }),
    ).toThrow(/at most 32 points/);

    expect(() =>
      renderVisualToPng({
        type: "timeline",
        title: "Too many",
        events: Array.from({ length: MAX_TIMELINE_EVENTS + 1 }, (_, i) => ({
          start: "09:00",
          end: "10:00",
          title: `E${i}`,
        })),
      }),
    ).toThrow(/at most 16 events/);

    expect(() =>
      renderVisualToPng({
        type: "timeline",
        title: "Reversed",
        events: [{ start: "12:00", end: "11:00", title: "Backwards" }],
      }),
    ).toThrow(/precedes start time/);

    expect(() =>
      renderVisualToPng({
        type: "stats",
        title: "Too many",
        metrics: Array.from({ length: MAX_STATS_METRICS + 1 }, (_, i) => ({
          label: `M${i}`,
          value: String(i),
        })),
      }),
    ).toThrow(/at most 8 metrics/);

    // Full 24h timeline stays within bounded SVG height and PNG width
    const fullDay = renderVisualSvg({
      type: "timeline",
      title: "Full Day",
      events: [
        { start: "00:00", end: "01:00", title: "Start" },
        { start: "23:00", end: "24:00", title: "End" },
      ],
    });
    expect(fullDay.height).toBeLessThanOrEqual(MAX_SVG_HEIGHT);
    const pngDims = readPngDimensions(
      renderVisualToPng({
        type: "timeline",
        title: "Full Day",
        events: [
          { start: "00:00", end: "01:00", title: "Start" },
          { start: "23:00", end: "24:00", title: "End" },
        ],
      }),
    );
    expect(pngDims.width).toBeLessThanOrEqual(MAX_RENDER_WIDTH);
  });
});

describe("Slack visual delivery, routing, budgets, and fallback", () => {
  test("uploadSlackVisual routes to active thread or DM, sanitizes captions, and returns fallback receipt on failure", async () => {
    const uploadV2 = mock(async () => ({ ok: true }));
    const client = { files: { uploadV2 } } as unknown as SlackClient;
    const ops = new SlackOperationRunner({});
    const png = renderVisualToPng({
      type: "stats",
      title: "Quick Stats",
      metrics: [{ label: "Open PRs", value: "5" }],
    });

    const threadReceipt = await uploadSlackVisual(
      client,
      ops,
      "C123",
      "1700000000.000100",
      {
        png,
        filename: "stats-quick.png",
        title: "Quick Stats",
        caption: "Summary for <@U_REQ> <!channel>",
      },
      new Set(["<@U_REQ>"]),
    );

    expect(threadReceipt).toEqual({
      uploaded: true,
      channel: "C123",
      threadTs: "1700000000.000100",
      bytes: png.byteLength,
    });
    expect(uploadV2).toHaveBeenCalledTimes(1);
    const firstCall = (uploadV2.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(firstCall.channel_id).toBe("C123");
    expect(firstCall.thread_ts).toBe("1700000000.000100");
    expect(firstCall.filename).toBe("stats-quick.png");
    expect(firstCall.initial_comment).toContain("<@U_REQ>");
    expect(firstCall.initial_comment).not.toContain("<!channel>");
    expect(Buffer.isBuffer(firstCall.file)).toBe(true);

    // DM routing omits thread_ts
    const dmReceipt = await uploadSlackVisual(client, ops, "D999", undefined, {
      png,
      filename: "stats-dm.png",
      title: "DM Stats",
    });
    expect(dmReceipt.uploaded).toBe(true);
    const dmCall = (uploadV2.mock.calls[1] as unknown as [Record<string, unknown>])[0];
    expect(dmCall.channel_id).toBe("D999");
    expect("thread_ts" in dmCall).toBe(false);

    // Upload failure returns fallback receipt and logs operator_error without throwing
    const logged: Array<Parameters<LogWriter>[0]> = [];
    const failingUpload = mock(async () => {
      throw new Error("missing_scope");
    });
    const failingClient = { files: { uploadV2: failingUpload } } as unknown as SlackClient;
    const failedReceipt = await uploadSlackVisual(
      failingClient,
      ops,
      "C123",
      "1700000000.000100",
      { png, filename: "stats-fail.png", title: "Fail" },
      new Set(),
      (entry) => logged.push(entry),
    );
    expect(failedReceipt).toEqual({
      uploaded: false,
      channel: "C123",
      threadTs: "1700000000.000100",
      bytes: png.byteLength,
      error: "Error",
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ event: "operator_error", component: "slack" });
  });

  test("buildSlackRequestContext enforces per-request visual limit and locks routing to active thread", async () => {
    const routed: Array<{ channel: string; threadTs?: string }> = [];
    const ctx = buildSlackRequestContext(
      {
        readThreadHistoryPage: async () => ({ messages: [] }),
        sendDirectMessage: async () => ({
          recipientId: "U1",
          recipientName: "u1",
          channel: "D1",
          ts: "1",
        }),
        sendVisual: async (channel, threadTs, visual) => {
          routed.push({ channel, threadTs });
          return { uploaded: true, channel, threadTs, bytes: visual.png.byteLength };
        },
      },
      { channel: "C_THREAD", threadTs: "1700000000.000200", requesterId: "U_REQ", prompt: "chart" },
    );

    const sample: VisualUpload = {
      png: new Uint8Array([1, 2, 3]),
      filename: "bar.png",
      title: "Bar",
    };

    for (let i = 0; i < MAX_VISUALS_PER_REQUEST; i++) {
      const receipt = await ctx.sendVisual!(sample);
      expect(receipt.uploaded).toBe(true);
    }
    expect(routed).toEqual(
      Array.from({ length: MAX_VISUALS_PER_REQUEST }, () => ({
        channel: "C_THREAD",
        threadTs: "1700000000.000200",
      })),
    );
    await expect(ctx.sendVisual!(sample)).rejects.toThrow(/At most 3 visuals/);
  });

  test("DurableAgentBackend completes text reply when Slack visual upload fails and counts visual calls against turn tool budgets", async () => {
    const workspace = createTempDir("work-agent-visual-fallback-");
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("slack_send_visual", {
          type: "bar",
          title: "Commits",
          items: [{ label: "Alice", value: 12 }],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Upload failed, so here are the numbers: Alice has 12 commits."),
      // Second turn exceeds maxToolCalls=1
      fauxAssistantMessage(
        fauxToolCall("slack_send_visual", {
          type: "stats",
          title: "One",
          metrics: [{ label: "A", value: "1" }],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("slack_send_visual", {
          type: "stats",
          title: "Two",
          metrics: [{ label: "B", value: "2" }],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Should be aborted by budget"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const modelId = faux.provider.getModels()[0]!.id;

    const durable = await DurableAgentBackend.fromStorage(workspace, new MemoryStorage(), models, {
      modelSelection: { model: { provider: faux.provider.id, modelId }, thinkingLevel: "off" },
      lazyTools: false,
    });
    const queued = new QueuedAgentBackend(durable, {
      timeoutMs: 10_000,
      queueWaitMs: 10_000,
      maxQueuedPerConversation: 4,
      maxConcurrentConversations: 2,
      maxGlobalQueue: 8,
      maxPendingPerRequester: 4,
      rateLimitBurst: 10,
      rateLimitRefillMs: 60_000,
    });

    try {
      // Turn 1: upload fails gracefully -> text reply still succeeds
      const reply = await queued.run({
        conversationId: "C1:1700000000.000500",
        requesterId: "U1",
        prompt: "Chart commits",
        context: {
          sendVisual: async (visual) => ({
            uploaded: false,
            channel: "C1",
            threadTs: "1700000000.000500",
            bytes: visual.png.byteLength,
            error: "MissingScopeError",
          }),
        },
      });
      expect(reply).toContain("Alice has 12 commits");

      // Turn 2: turn tool budget stops excessive visual tool calls
      await expect(
        queued.run({
          conversationId: "C1:1700000000.000500",
          requesterId: "U1",
          prompt: "Chart twice",
          budget: {
            maxToolCalls: 1,
            maxResearchCalls: 0,
            maxOutputCharacters: 4_000,
            wallTimeMs: 10_000,
          },
          context: {
            sendVisual: async (visual) => ({
              uploaded: true,
              channel: "C1",
              threadTs: "1700000000.000500",
              bytes: visual.png.byteLength,
            }),
          },
        }),
      ).rejects.toThrow(AgentBudgetExceededError);
    } finally {
      queued.dispose();
      await durable.close();
    }
  });
});
