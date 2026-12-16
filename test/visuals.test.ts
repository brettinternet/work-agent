import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import {
  AgentBudgetExceededError,
  type OutboundFileUpload,
  QueuedAgentBackend,
  type VisualUpload,
} from "../src/agent.ts";
import { DurableAgentBackend } from "../src/durable-backend.ts";
import type { LogWriter } from "../src/log.ts";
import {
  sanitizeOutboundFilename,
  uploadSlackFile,
  uploadSlackVisual,
} from "../src/slack-delivery.ts";
import {
  buildSlackRequestContext,
  MAX_OUTBOUND_FILE_BYTES,
  MAX_OUTBOUND_FILES_PER_REQUEST,
  MAX_OUTBOUND_TOTAL_BYTES_PER_REQUEST,
  MAX_VISUALS_PER_REQUEST,
  type SlackClient,
  SlackOperationRunner,
} from "../src/slack-transport.ts";
import {
  MAX_GENERATED_TEXT_BYTES,
  prepareGeneratedTextUpload,
  readWorkspaceImageForUpload,
  renderDiagramSvgToPng,
  SLACK_UPLOAD_TOOL,
} from "../src/slack-upload-tool.ts";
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

describe("Slack outbound file, workspace image, and diagram uploads", () => {
  test("uploadSlackFile routes to active thread or DM, sanitizes filenames/captions, and returns fallback receipt on failure", async () => {
    const uploadV2 = mock(async () => ({ ok: true }));
    const client = { files: { uploadV2 } } as unknown as SlackClient;
    const ops = new SlackOperationRunner({});

    const csvData = new TextEncoder().encode("name,count\nalice,12\n");
    const threadReceipt = await uploadSlackFile(
      client,
      ops,
      "C123",
      "1700000000.000100",
      {
        data: csvData,
        filename: "../../weird report\n.csv",
        mediaType: "text/csv",
        title: "Summary\nReport",
        caption: "Report for <@U_REQ> <!channel>",
      },
      new Set(["<@U_REQ>"]),
    );

    expect(threadReceipt).toEqual({
      uploaded: true,
      channel: "C123",
      threadTs: "1700000000.000100",
      filename: "weird-report.csv",
      bytes: csvData.byteLength,
    });
    const firstCall = (uploadV2.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(firstCall.channel_id).toBe("C123");
    expect(firstCall.thread_ts).toBe("1700000000.000100");
    expect(firstCall.filename).toBe("weird-report.csv");
    expect(firstCall.title).toBe("Summary Report");
    expect("alt_text" in firstCall).toBe(false);
    expect(firstCall.initial_comment).toContain("<@U_REQ>");
    expect(firstCall.initial_comment).not.toContain("<!channel>");

    const dmReceipt = await uploadSlackFile(client, ops, "D999", undefined, {
      data: PNG_MAGIC,
      filename: ".hidden-image",
      mediaType: "image/png",
      title: "Architecture",
    });
    expect(dmReceipt.uploaded).toBe(true);
    expect(dmReceipt.filename).toBe("hidden-image.png");
    const dmCall = (uploadV2.mock.calls[1] as unknown as [Record<string, unknown>])[0];
    expect(dmCall.channel_id).toBe("D999");
    expect("thread_ts" in dmCall).toBe(false);
    expect(dmCall.alt_text).toBe("Architecture");

    const logged: Array<Parameters<LogWriter>[0]> = [];
    const failingClient = {
      files: {
        uploadV2: mock(async () => {
          throw new Error("missing_scope");
        }),
      },
    } as unknown as SlackClient;
    const failedReceipt = await uploadSlackFile(
      failingClient,
      ops,
      "C123",
      "1700000000.000100",
      { data: csvData, filename: "report.csv", mediaType: "text/csv" },
      new Set(),
      (entry) => logged.push(entry),
    );
    expect(failedReceipt).toEqual({
      uploaded: false,
      channel: "C123",
      threadTs: "1700000000.000100",
      filename: "report.csv",
      bytes: csvData.byteLength,
      error: "Error",
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ event: "operator_error", component: "slack" });
  });

  test("buildSlackRequestContext locks uploadFile routing and enforces per-request count and byte caps", async () => {
    const routed: Array<{ channel: string; threadTs?: string; bytes: number }> = [];
    const makeCtx = () =>
      buildSlackRequestContext(
        {
          readThreadHistoryPage: async () => ({ messages: [] }),
          sendDirectMessage: async () => ({
            recipientId: "U1",
            recipientName: "u1",
            channel: "D1",
            ts: "1",
          }),
          uploadFile: async (channel, threadTs, file) => {
            routed.push({ channel, threadTs, bytes: file.data.byteLength });
            return {
              uploaded: true,
              channel,
              threadTs,
              filename: file.filename,
              bytes: file.data.byteLength,
            };
          },
        },
        {
          channel: "C_LOCKED",
          threadTs: "1700000000.000300",
          requesterId: "U_REQ",
          prompt: "upload",
        },
      );

    // Count cap + routing lock + empty/oversize rejection
    const ctx = makeCtx();
    const small: OutboundFileUpload = {
      data: new Uint8Array([1, 2, 3]),
      filename: "a.txt",
      mediaType: "text/plain",
    };

    await expect(
      ctx.uploadFile!({ data: new Uint8Array(0), filename: "empty.txt", mediaType: "text/plain" }),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      ctx.uploadFile!({
        data: new Uint8Array(MAX_OUTBOUND_FILE_BYTES + 1),
        filename: "huge.png",
        mediaType: "image/png",
      }),
    ).rejects.toThrow(/exceeds maximum size/);

    for (let i = 0; i < MAX_OUTBOUND_FILES_PER_REQUEST; i++) {
      const receipt = await ctx.uploadFile!(small);
      expect(receipt.uploaded).toBe(true);
    }
    expect(routed).toEqual(
      Array.from({ length: MAX_OUTBOUND_FILES_PER_REQUEST }, () => ({
        channel: "C_LOCKED",
        threadTs: "1700000000.000300",
        bytes: 3,
      })),
    );
    await expect(ctx.uploadFile!(small)).rejects.toThrow(/At most 3 files/);

    // Cumulative per-request byte cap (8 MiB + 8 MiB > 15 MiB)
    const byteCtx = makeCtx();
    const eightMiB = new Uint8Array(8 * 1024 * 1024);
    expect(eightMiB.byteLength * 2).toBeGreaterThan(MAX_OUTBOUND_TOTAL_BYTES_PER_REQUEST);
    const firstBig = await byteCtx.uploadFile!({
      data: eightMiB,
      filename: "one.png",
      mediaType: "image/png",
    });
    expect(firstBig.uploaded).toBe(true);
    await expect(
      byteCtx.uploadFile!({
        data: eightMiB,
        filename: "two.png",
        mediaType: "image/png",
      }),
    ).rejects.toThrow(/per-request limit/);
  });

  test("readWorkspaceImageForUpload enforces workspace confinement, sensitive paths, symlinks, and magic bytes", async () => {
    const workspace = createTempDir("work-agent-upload-ws-");
    const outsideDir = createTempDir("work-agent-upload-outside-");
    const validPng = renderVisualToPng({
      type: "stats",
      title: "Sample",
      metrics: [{ label: "A", value: "1" }],
    });

    mkdirSync(join(workspace, "docs"), { recursive: true });
    mkdirSync(join(workspace, ".ssh"), { recursive: true });
    mkdirSync(join(workspace, ".git"), { recursive: true });

    const validPath = join(workspace, "docs", "arch.png");
    writeFileSync(validPath, validPng);
    writeFileSync(join(workspace, "docs", "fake.png"), "not actually a png");
    writeFileSync(join(workspace, ".env.png"), validPng);
    writeFileSync(join(workspace, ".ssh", "key.png"), validPng);
    writeFileSync(join(workspace, ".git", "pic.png"), validPng);
    writeFileSync(join(outsideDir, "outside.png"), validPng);

    // Symlink to valid file inside workspace (O_NOFOLLOW must reject)
    symlinkSync(validPath, join(workspace, "docs", "link-inside.png"));
    // Symlink to file outside workspace
    symlinkSync(join(outsideDir, "outside.png"), join(workspace, "docs", "link-outside.png"));
    // Symlinked parent directory
    symlinkSync(join(workspace, "docs"), join(workspace, "docs-link"));

    // Valid relative workspace image succeeds
    const loaded = await readWorkspaceImageForUpload(workspace, "docs/arch.png");
    expect(loaded.mediaType).toBe("image/png");
    expect(loaded.filename).toBe("arch.png");
    expect(loaded.data.byteLength).toBe(validPng.byteLength);

    // Rejects absolute, tilde, file://, and traversal paths
    await expect(readWorkspaceImageForUpload(workspace, validPath)).rejects.toThrow(/relative/);
    await expect(readWorkspaceImageForUpload(workspace, "~/arch.png")).rejects.toThrow(/relative/);
    await expect(readWorkspaceImageForUpload(workspace, `file://${validPath}`)).rejects.toThrow(
      /relative/,
    );
    await expect(readWorkspaceImageForUpload(workspace, "../outside.png")).rejects.toThrow(
      /traversal/,
    );

    // Rejects sensitive paths fail-closed
    await expect(readWorkspaceImageForUpload(workspace, ".env.png")).rejects.toThrow(/sensitive/);
    await expect(readWorkspaceImageForUpload(workspace, ".ssh/key.png")).rejects.toThrow(
      /sensitive/,
    );
    await expect(readWorkspaceImageForUpload(workspace, ".git/pic.png")).rejects.toThrow(
      /sensitive/,
    );

    // Rejects symlinks (file and intermediate directory)
    await expect(readWorkspaceImageForUpload(workspace, "docs/link-inside.png")).rejects.toThrow(
      /Symlinks/,
    );
    await expect(readWorkspaceImageForUpload(workspace, "docs/link-outside.png")).rejects.toThrow(
      /outside|Symlinks/,
    );
    await expect(readWorkspaceImageForUpload(workspace, "docs-link/arch.png")).rejects.toThrow(
      /Symlinks/,
    );

    // Rejects magic-byte mismatch
    await expect(readWorkspaceImageForUpload(workspace, "docs/fake.png")).rejects.toThrow(
      /image signature/,
    );
  });

  test("prepareGeneratedTextUpload redacts secrets, sanitizes filenames, and enforces size caps", () => {
    const raw = [
      "# Security Report",
      "token=ghp_1234567890abcdefghij1234567890",
      "slack=xoxb-1234567890-abcdef123456",
      "password=supersecretvalue123",
    ].join("\n");

    const prepared = prepareGeneratedTextUpload({
      content: raw,
      format: "markdown",
      filename: "../../.env report\x00.txt",
    });

    expect(prepared.mediaType).toBe("text/markdown");
    expect(prepared.filename).toBe("env-report.md");
    expect(prepared.redacted).toBe(true);
    const decoded = new TextDecoder().decode(prepared.data);
    expect(decoded).not.toContain("ghp_1234567890");
    expect(decoded).not.toContain("xoxb-1234567890");
    expect(decoded).not.toContain("supersecretvalue123");
    expect(decoded).toContain("[REDACTED]");

    expect(sanitizeOutboundFilename("../../../secret.csv", "text/csv")).toBe("secret.csv");
    expect(sanitizeOutboundFilename("...", "application/json")).toBe("attachment.json");

    expect(() =>
      prepareGeneratedTextUpload({
        content: "a".repeat(MAX_GENERATED_TEXT_BYTES + 1),
        format: "plain",
        filename: "big.txt",
      }),
    ).toThrow(/exceeds maximum size/);
  });

  test("renderDiagramSvgToPng renders safe SVG and blocks external resource fetches and active content", () => {
    const safeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#0f172a"/>
          <stop offset="100%" stop-color="#1e293b"/>
        </linearGradient>
      </defs>
      <rect width="320" height="160" rx="12" fill="url(#bg)"/>
      <text x="24" y="90" fill="#f8fafc" font-size="20">Service Flow</text>
    </svg>`;
    const png = renderDiagramSvgToPng(safeSvg);
    const dims = readPngDimensions(png);
    expect(dims.width).toBeGreaterThanOrEqual(640);
    expect(dims.height).toBeGreaterThan(0);

    // External image / network / file references must be rejected fail-closed
    expect(() =>
      renderDiagramSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><image href="file:///etc/passwd" width="100" height="100"/></svg>`,
      ),
    ).toThrow(/external|image/i);
    expect(() =>
      renderDiagramSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><use href="https://evil.example/a.svg#x"/></svg>`,
      ),
    ).toThrow(/external/i);
    expect(() =>
      renderDiagramSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><style>@import url("https://evil.example/a.css");</style></svg>`,
      ),
    ).toThrow(/@import/i);
    expect(() =>
      renderDiagramSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect fill="url(https://evil.example/bg.png)" width="100" height="100"/></svg>`,
      ),
    ).toThrow(/external/i);
    expect(() =>
      renderDiagramSvgToPng(
        `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><text>&xxe;</text></svg>`,
      ),
    ).toThrow(/DOCTYPE|ENTITY/i);
    expect(() =>
      renderDiagramSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>`,
      ),
    ).toThrow(/script/i);
    expect(() =>
      renderDiagramSvgToPng(
        `<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="100"><rect width="5000" height="100"/></svg>`,
      ),
    ).toThrow(/exceed limits/i);
  });

  test("DurableAgentBackend runs slack_upload_file for workspace images, redacted text, diagrams, fallback, and turn budgets", async () => {
    const workspace = createTempDir("work-agent-upload-durable-");
    mkdirSync(join(workspace, "assets"), { recursive: true });
    const samplePng = renderVisualToPng({
      type: "bar",
      title: "Demo",
      items: [{ label: "One", value: 1 }],
    });
    writeFileSync(join(workspace, "assets", "demo.png"), samplePng);

    const faux = fauxProvider();
    faux.setResponses([
      // Turn 1: upload workspace image + redacted CSV + SVG diagram
      fauxAssistantMessage(
        fauxToolCall(SLACK_UPLOAD_TOOL, {
          kind: "workspace_image",
          path: "assets/demo.png",
          caption: "Here is the screenshot",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall(SLACK_UPLOAD_TOOL, {
          kind: "text",
          format: "csv",
          filename: "metrics.csv",
          content: "key,val\ntoken,ghp_1234567890abcdefghij1234567890\n",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall(SLACK_UPLOAD_TOOL, {
          kind: "diagram",
          filename: "flow.png",
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="#0f172a"/></svg>`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Uploaded all three artifacts."),
      // Turn 2: upload failure returns graceful fallback -> agent still answers
      fauxAssistantMessage(
        fauxToolCall(SLACK_UPLOAD_TOOL, {
          kind: "text",
          format: "markdown",
          filename: "notes.md",
          content: "# Notes\nEverything is green.",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Upload failed, so here is the summary: everything is green."),
      // Turn 3: exceeds maxToolCalls=1
      fauxAssistantMessage(
        fauxToolCall(SLACK_UPLOAD_TOOL, {
          kind: "text",
          format: "plain",
          filename: "one.txt",
          content: "one",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall(SLACK_UPLOAD_TOOL, {
          kind: "text",
          format: "plain",
          filename: "two.txt",
          content: "two",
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
      const uploads: OutboundFileUpload[] = [];
      const reply1 = await queued.run({
        conversationId: "C1:1700000000.000600",
        requesterId: "U1",
        prompt: "Upload artifacts",
        context: {
          uploadFile: async (file) => {
            uploads.push(file);
            return {
              uploaded: true,
              channel: "C1",
              threadTs: "1700000000.000600",
              filename: file.filename,
              bytes: file.data.byteLength,
            };
          },
        },
      });
      expect(reply1).toContain("Uploaded all three artifacts");
      expect(uploads).toHaveLength(3);
      expect(uploads[0]?.mediaType).toBe("image/png");
      expect(uploads[0]?.filename).toBe("demo.png");
      expect(uploads[1]?.mediaType).toBe("text/csv");
      expect(new TextDecoder().decode(uploads[1]!.data)).not.toContain("ghp_1234567890");
      expect(new TextDecoder().decode(uploads[1]!.data)).toContain("[REDACTED]");
      expect(uploads[2]?.mediaType).toBe("image/png");
      expect(uploads[2]?.filename).toBe("flow.png");

      // Turn 2: upload failure fallback
      const reply2 = await queued.run({
        conversationId: "C1:1700000000.000600",
        requesterId: "U1",
        prompt: "Upload notes",
        context: {
          uploadFile: async (file) => ({
            uploaded: false,
            channel: "C1",
            threadTs: "1700000000.000600",
            filename: file.filename,
            bytes: file.data.byteLength,
            error: "MissingScopeError",
          }),
        },
      });
      expect(reply2).toContain("everything is green");

      // Turn 3: turn tool budget stops excessive uploads
      await expect(
        queued.run({
          conversationId: "C1:1700000000.000600",
          requesterId: "U1",
          prompt: "Upload twice",
          budget: {
            maxToolCalls: 1,
            maxResearchCalls: 0,
            maxOutputCharacters: 4_000,
            wallTimeMs: 10_000,
          },
          context: {
            uploadFile: async (file) => ({
              uploaded: true,
              channel: "C1",
              threadTs: "1700000000.000600",
              filename: file.filename,
              bytes: file.data.byteLength,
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
