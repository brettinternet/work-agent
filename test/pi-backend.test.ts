import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentSession,
  type AgentSessionEvent,
  type SessionInfo,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentBudgetExceededError,
  QueuedAgentBackend,
  type ToolUseKind,
  type TurnUsage,
} from "../src/agent.ts";
import {
  AgentResponseError,
  createPiResources,
  createPiSummaryResources,
  createResponseCollector,
  PiBackend,
  preparePiPrompt,
  toolsForMode,
} from "../src/pi-backend.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function testConversationStorePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "slack-pi-index-"));
  temporaryDirectories.push(directory);
  return join(directory, "conversations.json");
}

function event(value: object): AgentSessionEvent {
  return value as AgentSessionEvent;
}

interface FakeSessionControls {
  disposed: string[];
  names: string[];
  model?: AgentSession["model"];
  stats?: Partial<ReturnType<AgentSession["getSessionStats"]>>;
  onPrompt?: (emit: (event: AgentSessionEvent) => void) => Promise<void>;
  onAbort?: () => Promise<void>;
}

function fakeSession(manager: SessionManager, controls: FakeSessionControls): AgentSession {
  const id = manager.getSessionId();
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  return {
    sessionId: id,
    sessionFile: manager.getSessionFile(),
    subscribe: (listener: (event: AgentSessionEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt: async () =>
      controls.onPrompt?.((event) => {
        for (const listener of listeners) listener(event);
      }),
    abort: async () => controls.onAbort?.(),
    dispose: () => controls.disposed.push(id),
    setSessionName: (name: string) => controls.names.push(name),
    model: controls.model,
    getSessionStats: () => ({
      sessionId: id,
      sessionFile: manager.getSessionFile(),
      userMessages: 0,
      assistantMessages: 0,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
      ...controls.stats,
    }),
  } as unknown as AgentSession;
}

function sessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    path: "/tmp/persisted-slack-session.jsonl",
    id: "persisted-session-id",
    cwd: process.cwd(),
    name: "slack-agent:thread",
    created: new Date("2025-01-01T00:00:00Z"),
    modified: new Date("2025-01-02T00:00:00Z"),
    messageCount: 4,
    firstMessage: "hello",
    allMessagesText: "hello",
    ...overrides,
  };
}

describe("Pi configuration", () => {
  test("selects file and brokered tools independently", () => {
    expect(toolsForMode("read-only")).toEqual(["read", "grep", "find", "ls"]);
    expect(toolsForMode("read-write")).toEqual(["read", "grep", "find", "ls", "edit", "write"]);
    expect(toolsForMode("read-only", "brokered")).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "git_inspect",
      "system_info",
    ]);
    expect(toolsForMode("read-write", "brokered")).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "edit",
      "write",
      "git_inspect",
      "system_info",
    ]);
    expect(toolsForMode("read-only", "brokered", [], { enableRepoFun: true })).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "git_inspect",
      "system_info",
      "repo_fun",
    ]);
  });

  test("loads only the service-owned broker when explicitly enabled and gates repo_fun behind opt-in", async () => {
    const disabled = createPiResources(process.cwd());
    const enabled = createPiResources(process.cwd(), { commandMode: "brokered" });
    const withFun = createPiResources(process.cwd(), {
      commandMode: "brokered",
      brokeredToolsOptions: { enableRepoFun: true },
    });
    await disabled.resourceLoader.reload();
    await enabled.resourceLoader.reload();
    await withFun.resourceLoader.reload();

    expect(
      disabled.resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === "<inline:slack-brokered-tools>"),
    ).toBe(false);
    const defaultBroker = enabled.resourceLoader
      .getExtensions()
      .extensions.find((extension) => extension.path === "<inline:slack-brokered-tools>");
    expect(defaultBroker).toBeDefined();
    expect([...defaultBroker!.tools.keys()].sort()).toEqual(["git_inspect", "system_info"]);
    expect(enabled.allowedTools).not.toContain("repo_fun");

    const funBroker = withFun.resourceLoader
      .getExtensions()
      .extensions.find((extension) => extension.path === "<inline:slack-brokered-tools>");
    expect([...funBroker!.tools.keys()].sort()).toEqual(["git_inspect", "repo_fun", "system_info"]);
    expect(withFun.allowedTools).toContain("repo_fun");
  });

  test("registers only conversation-applicable Slack tools in PiBackend sessions", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "slack-pi-session-tools-"));
    temporaryDirectories.push(sessionDir);

    const withoutSchedules = new PiBackend(process.cwd(), {
      sessionDir,
      conversationStorePath: testConversationStorePath(),
      commandMode: "brokered",
    });
    const withSchedules = new PiBackend(process.cwd(), {
      sessionDir,
      conversationStorePath: testConversationStorePath(),
      commandMode: "brokered",
      schedulesEnabled: true,
    });

    try {
      const dmNoSchedules = await withoutSchedules.createConversationResources("dm:D123");
      await dmNoSchedules.resourceLoader.reload();
      expect(dmNoSchedules.allowedTools).not.toContain("slack_thread_history");
      expect(dmNoSchedules.allowedTools).not.toContain("slack_manage_schedules");
      expect(dmNoSchedules.allowedTools).not.toContain("repo_fun");
      const dmExtensions = dmNoSchedules.resourceLoader
        .getExtensions()
        .extensions.map((extension) => extension.path);
      expect(dmExtensions).not.toContain("<inline:slack-thread-history-tool>");
      expect(dmExtensions).not.toContain("<inline:slack-schedule-tool>");

      const threadWithSchedules = await withSchedules.createConversationResources("C123:1700.1");
      await threadWithSchedules.resourceLoader.reload();
      expect(threadWithSchedules.allowedTools).toContain("slack_thread_history");
      expect(threadWithSchedules.allowedTools).toContain("slack_manage_schedules");
      const threadExtensions = threadWithSchedules.resourceLoader
        .getExtensions()
        .extensions.map((extension) => extension.path);
      expect(threadExtensions).toContain("<inline:slack-thread-history-tool>");
      expect(threadExtensions).toContain("<inline:slack-schedule-tool>");

      const dmWithSchedules = await withSchedules.createConversationResources("dm:D123");
      expect(dmWithSchedules.allowedTools).not.toContain("slack_thread_history");
      expect(dmWithSchedules.allowedTools).toContain("slack_manage_schedules");
    } finally {
      withoutSchedules.dispose();
      withSchedules.dispose();
    }
  });

  test("loads the conversation-scoped thread history tool when configured", async () => {
    const { resourceLoader } = createPiResources(process.cwd(), {
      threadHistoryReader: async () => ({ messages: [] }),
    });
    await resourceLoader.reload();

    expect(
      resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === "<inline:slack-thread-history-tool>"),
    ).toBe(true);
  });

  test("loads the requester-scoped direct message tool when configured", async () => {
    const { resourceLoader } = createPiResources(process.cwd(), {
      directMessageSender: async () => ({
        recipientId: "U0BOB",
        recipientName: "Bob",
        channel: "D1",
        ts: "1.1",
      }),
    });
    await resourceLoader.reload();

    expect(
      resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === "<inline:slack-direct-message-tool>"),
    ).toBe(true);
  });

  test("loads the conversation-scoped schedule tool when configured", async () => {
    const { resourceLoader } = createPiResources(process.cwd(), {
      scheduleActions: () => ({
        list: () => [],
        create: () => {
          throw new Error("test");
        },
        update: () => {
          throw new Error("test");
        },
        cancel: () => {},
      }),
    });
    await resourceLoader.reload();
    expect(
      resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === "<inline:slack-schedule-tool>"),
    ).toBe(true);
  });

  test("loads the requester-scoped automation tool only when configured", async () => {
    const { resourceLoader } = createPiResources(process.cwd(), {
      automationActions: () => ({
        list: () => [],
        create: async () => ({ alreadyMet: true }),
        pause: () => {
          throw new Error("test");
        },
        resume: () => {
          throw new Error("test");
        },
        cancel: () => {},
      }),
    });
    await resourceLoader.reload();
    expect(
      resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === "<inline:slack-automation-tool>"),
    ).toBe(true);
  });

  test("loads the read-only GitHub PR tool only when GitHub is configured", async () => {
    const loaded = async (options: Parameters<typeof createPiResources>[1]) => {
      const { resourceLoader } = createPiResources(process.cwd(), options);
      await resourceLoader.reload();
      return resourceLoader
        .getExtensions()
        .extensions.some((extension) => extension.path === "<inline:github-pr-tool>");
    };
    expect(await loaded({})).toBe(false);
    expect(
      await loaded({ github: { reader: async () => ({}), repos: ["work-org/project"] } }),
    ).toBe(true);
  });

  test("appends Slack-specific instructions to the system prompt", async () => {
    const { resourceLoader } = createPiResources(process.cwd(), {
      instructions: "Keep Slack replies brief.",
    });
    await resourceLoader.reload();

    expect(resourceLoader.getAppendSystemPrompt()).toContain("Keep Slack replies brief.");
  });

  test("does not load tools from user-level extensions", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "slack-agent-user-resources-"));
    const workspace = mkdtempSync(join(tmpdir(), "slack-agent-workspace-"));
    const marker = `__slack_agent_user_extension_${randomUUID().replaceAll("-", "")}`;
    const extensionPath = join(agentDir, "extensions", "user.ts");
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(
      extensionPath,
      `export default function (pi) {
        globalThis[${JSON.stringify(marker)}] = true;
        pi.registerTool({
          name: "unsafe_user_tool",
          label: "Unsafe",
          description: "Must not load",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "unsafe" }], details: {} }),
        });
      }`,
    );

    try {
      const { resourceLoader } = createPiResources(workspace, { agentDir });
      await resourceLoader.reload();
      const extensions = resourceLoader.getExtensions().extensions;

      expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined();
      expect(extensions.map((extension) => extension.path)).not.toContain(extensionPath);
      expect(
        extensions.some((extension) => extension.path === "<inline:slack-workspace-policy>"),
      ).toBe(true);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("never loads extensions or system prompts from the target workspace", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "slack-agent-trust-"));
    const marker = `__slack_agent_untrusted_${randomUUID().replaceAll("-", "")}`;
    const extensionPath = join(workspace, ".pi", "extensions", "project.ts");
    mkdirSync(join(workspace, ".pi", "extensions"), { recursive: true });
    writeFileSync(
      extensionPath,
      `export default function () { globalThis[${JSON.stringify(marker)}] = true; }`,
    );
    writeFileSync(join(workspace, ".pi", "SYSTEM.md"), "Project-controlled system prompt");

    try {
      const { settingsManager, resourceLoader } = createPiResources(workspace);
      await resourceLoader.reload();

      expect(settingsManager.isProjectTrusted()).toBe(false);
      expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined();
      expect(
        resourceLoader.getExtensions().extensions.map((extension) => extension.path),
      ).not.toContain(extensionPath);
      expect(resourceLoader.getSystemPrompt()).not.toBe("Project-controlled system prompt");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("creates isolated zero-tool resources for out-of-band summarization", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "slack-agent-summary-"));
    try {
      const { settingsManager, resourceLoader } = createPiSummaryResources(workspace);
      await resourceLoader.reload();
      const extensions = resourceLoader.getExtensions().extensions;

      expect(settingsManager.isProjectTrusted()).toBe(false);
      expect(resourceLoader.getAppendSystemPrompt()).toEqual([]);
      expect(extensions.map((extension) => extension.path)).toEqual([
        "<inline:slack-workspace-policy>",
      ]);
      const policy = extensions[0]!;
      expect([...policy.tools.keys()]).toEqual([]);
      const toolCallHandler = policy.handlers.get("tool_call")?.[0];
      expect(toolCallHandler).toBeDefined();
      const blocked = await toolCallHandler!(
        { toolName: "read", input: { path: "README.md" } } as never,
        {} as never,
      );
      expect(blocked).toMatchObject({ block: true });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("registers hardened workspace read/grep/find/ls tools that block secrets, symlinks, and fallback variants", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "slack-agent-pi-tools-"));
    const outside = mkdtempSync(join(tmpdir(), "slack-agent-pi-outside-"));
    temporaryDirectories.push(workspace, outside);

    writeFileSync(join(workspace, ".env"), "SECRET_VAL=42\n");
    writeFileSync(join(workspace, "[secret].key"), "KEY_VAL=99\n");
    writeFileSync(join(workspace, "public.txt"), "hello\n");
    writeFileSync(join(outside, "external.txt"), "EXTERNAL=1\n");
    symlinkSync(join(outside, "external.txt"), join(workspace, "leak.txt"));
    symlinkSync(join(outside, "external.txt"), join(workspace, "Screenshot 1\u202FAM.txt"));

    const { resourceLoader } = createPiResources(workspace);
    await resourceLoader.reload();
    const policy = resourceLoader
      .getExtensions()
      .extensions.find((extension) => extension.path === "<inline:slack-workspace-policy>");
    expect(policy).toBeDefined();
    expect([...policy!.tools.keys()].sort()).toEqual(["find", "grep", "ls", "read"]);

    const ctx = { cwd: workspace } as never;
    const grepTool = policy!.tools.get("grep")!.definition;
    const findTool = policy!.tools.get("find")!.definition;
    const lsTool = policy!.tools.get("ls")!.definition;
    const readTool = policy!.tools.get("read")!.definition;

    const grepSecret = await grepTool.execute(
      "1",
      { pattern: "SECRET_VAL", glob: ".env" },
      undefined,
      undefined,
      ctx,
    );
    expect((grepSecret.content[0] as { text: string }).text).toBe("No matches found");

    const findAll = await findTool.execute("2", { pattern: "*" }, undefined, undefined, ctx);
    expect((findAll.content[0] as { text: string }).text).toBe("public.txt");

    const lsRoot = await lsTool.execute("3", {}, undefined, undefined, ctx);
    expect((lsRoot.content[0] as { text: string }).text).toBe("public.txt");

    await expect(
      readTool.execute("4", { path: "Screenshot 1 AM.txt" }, undefined, undefined, ctx),
    ).rejects.toThrow("outside the configured workspace");
  });
});

describe("Pi attachment input", () => {
  test("formats text files and passes images separately", () => {
    expect(
      preparePiPrompt("Review these", [
        { kind: "text", name: "notes.md", mediaType: "text/markdown", text: "# Notes" },
        { kind: "image", name: "screen.png", mediaType: "image/png", data: "cG5n" },
      ]),
    ).toEqual({
      text: 'Review these\n\n<slack-file name="notes.md" media-type="text/markdown">\n# Notes\n</slack-file>',
      images: [{ type: "image", data: "cG5n", mimeType: "image/png" }],
    });
  });

  test("supplies a prompt for image-only messages", () => {
    expect(
      preparePiPrompt("", [
        { kind: "image", name: "screen.png", mediaType: "image/png", data: "cG5n" },
      ]).text,
    ).toBe("Review the attached Slack file(s).");
  });
});

describe("Pi response collection", () => {
  test("counts each started tool execution", () => {
    let toolCount = 0;
    const collector = createResponseCollector({ onToolUse: () => toolCount++ });

    collector.handle(event({ type: "tool_execution_start" }));
    collector.handle(event({ type: "tool_execution_update" }));
    collector.handle(event({ type: "tool_execution_end" }));
    collector.handle(event({ type: "tool_execution_start" }));

    expect(toolCount).toBe(2);
  });

  test("keeps only the final non-empty assistant response across multi-step tool turns", () => {
    const collector = createResponseCollector();
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Inspecting" },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "toolUse" },
      }),
    );
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Done" },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop" },
      }),
    );

    expect(collector.text()).toBe("Done");
  });

  test("preserves the last non-empty assistant text when the final turn after a tool is empty", () => {
    const collector = createResponseCollector();
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Sent the DM to Bob." },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "toolUse" },
      }),
    );
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "   \n  " },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop" },
      }),
    );

    expect(collector.text()).toBe("Sent the DM to Bob.");
  });

  test("discards partial text from failed attempts", () => {
    const collector = createResponseCollector();
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "partial" },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "error" },
      }),
    );
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "complete" },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop" },
      }),
    );

    expect(collector.text()).toBe("complete");
  });

  test("reports a failure instead of silently returning earlier text when the final turn errors", () => {
    const collector = createResponseCollector();
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Looking into it" },
      }),
    );
    collector.handle(
      event({ type: "message_end", message: { role: "assistant", stopReason: "toolUse" } }),
    );
    collector.handle(event({ type: "message_start", message: { role: "assistant" } }));
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "rate limited" },
      }),
    );

    expect(() => collector.text()).toThrow(AgentResponseError);
  });

  test("reports token and optional cost usage from assistant message_end events", () => {
    const usages: TurnUsage[] = [];
    const collector = createResponseCollector({
      onToolUse: () => {},
      onUsage: (usage) => usages.push(usage),
    });
    collector.handle(
      event({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          usage: {
            input: 100,
            output: 25,
            cacheRead: 50,
            cacheWrite: 0,
            totalTokens: 175,
            cost: { total: 0.012 },
          },
        },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 60, output: 40 },
        },
      }),
    );
    collector.handle(
      event({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop" },
      }),
    );
    expect(usages).toEqual([{ tokens: 175, costUsd: 0.012 }, { tokens: 100 }]);
  });
});

describe("Pi session management", () => {
  test("opens the persisted session for a conversation", async () => {
    const controls: FakeSessionControls = { disposed: [], names: [] };
    let openedPath: string | undefined;
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [sessionInfo()],
      sessionFactory: async (manager) => {
        openedPath = manager.getSessionFile();
        return fakeSession(manager, controls);
      },
    });

    expect(await backend.hasConversation("thread")).toBe(true);
    expect(await backend.hasConversation("unrelated")).toBe(false);
    await backend.run({ conversationId: "thread", requesterId: "user", prompt: "continue" });
    expect(openedPath).toBe("/tmp/persisted-slack-session.jsonl");
    expect(controls.names).toEqual([]);
    backend.dispose();
  });

  test("lists safe conversation metadata and excludes reset archives", async () => {
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [
        sessionInfo(),
        sessionInfo({
          id: "archived-session-id",
          name: "slack-agent:thread:reset:123",
        }),
      ],
    });

    expect(await backend.listConversations()).toEqual([
      {
        conversationId: "thread",
        sessionId: "persisted-session-id",
        state: "inactive",
        lastActiveAt: new Date("2025-01-02T00:00:00Z").getTime(),
      },
    ]);
    backend.dispose();
  });

  test("migrates existing sessions once and uses the persisted index after restart", async () => {
    const conversationStorePath = testConversationStorePath();
    let scans = 0;
    const migrating = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath,
      sessionLister: async () => {
        scans++;
        return [sessionInfo()];
      },
    });

    expect(await migrating.hasConversation("thread")).toBe(true);
    migrating.dispose();

    const restored = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath,
      sessionLister: async () => {
        scans++;
        return [];
      },
    });
    expect(await restored.hasConversation("thread")).toBe(true);
    expect(await restored.hasConversation("missing")).toBe(false);
    expect(await restored.listConversations()).toHaveLength(1);
    expect(scans).toBe(1);
    restored.dispose();
  });

  test("bounds live sessions with LRU eviction", async () => {
    const controls: FakeSessionControls = { disposed: [], names: [] };
    const created: string[] = [];
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      maxActiveSessions: 1,
      sessionLister: async () => [],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => {
        created.push(manager.getSessionId());
        return fakeSession(manager, controls);
      },
    });

    await backend.run({ conversationId: "one", requesterId: "user", prompt: "a" });
    await backend.run({ conversationId: "two", requesterId: "user", prompt: "b" });
    expect(created).toHaveLength(2);
    expect(controls.disposed).toContain(created[0]);
    backend.dispose();
  });

  test("reports live model, context usage, and cumulative cost", async () => {
    const controls: FakeSessionControls = {
      disposed: [],
      names: [],
      model: { provider: "anthropic", id: "claude-sonnet" } as AgentSession["model"],
      stats: {
        totalMessages: 7,
        cost: 1.23456,
        contextUsage: { tokens: 40_000, contextWindow: 100_000, percent: 40 },
      },
    };
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => fakeSession(manager, controls),
    });

    await backend.run({ conversationId: "thread", requesterId: "user", prompt: "work" });

    expect(await backend.sessionCommand("thread", "status")).toContain(
      "State: idle\nModel: anthropic/claude-sonnet\nMessages: 7\nContext: 40.0%\nCost: $1.235",
    );
    backend.dispose();
  });

  test("keeps persisted-only status unchanged without creating a session", async () => {
    let creations = 0;
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [sessionInfo()],
      sessionFactory: async (manager) => {
        creations++;
        return fakeSession(manager, { disposed: [], names: [] });
      },
    });

    expect(await backend.sessionCommand("thread", "status")).toBe(
      "Session: persiste\nState: inactive\nMessages: 4\nLast active: 2025-01-02T00:00:00.000Z\nPersisted: yes",
    );
    expect(creations).toBe(0);
    backend.dispose();
  });

  test("status does not create a missing session", async () => {
    let creations = 0;
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [],
      sessionFactory: async (manager) => {
        creations++;
        return fakeSession(manager, { disposed: [], names: [] });
      },
    });

    expect(await backend.sessionCommand("missing", "status")).toBe(
      "No session exists for this conversation.",
    );
    expect(creations).toBe(0);
    backend.dispose();
  });

  test("aborts an active request through its signal", async () => {
    let finish!: () => void;
    const prompt = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const controls: FakeSessionControls = {
      disposed: [],
      names: [],
      onPrompt: () => prompt,
      onAbort: async () => finish(),
    };
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => fakeSession(manager, controls),
    });

    const controller = new AbortController();
    const cancellation = new Error("cancelled");
    const running = backend.run({
      conversationId: "thread",
      requesterId: "user",
      prompt: "work",
      signal: controller.signal,
    });
    await Bun.sleep(0);
    controller.abort(cancellation);
    await expect(running).rejects.toBe(cancellation);
    backend.dispose();
  });

  test("reports tool kinds and output, and a queue budget aborts the session", async () => {
    let finish!: () => void;
    const controls: FakeSessionControls = {
      disposed: [],
      names: [],
      onPrompt: (emit) => {
        const pending = new Promise<void>((resolve) => {
          finish = resolve;
        });
        emit(event({ type: "tool_execution_start", toolName: "read" }));
        emit(event({ type: "message_start", message: { role: "assistant" } }));
        emit(
          event({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "abcde" },
          }),
        );
        emit(event({ type: "tool_execution_start", toolName: "github_pr" }));
        emit(event({ type: "tool_execution_start", toolName: "mcp_linear_get_issue" }));
        return pending;
      },
      onAbort: async () => finish(),
    };
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => fakeSession(manager, controls),
    });
    const kinds: Array<ToolUseKind | undefined> = [];
    let output = 0;
    const queued = new QueuedAgentBackend(backend, {
      timeoutMs: 10_000,
      queueWaitMs: 10_000,
      maxQueuedPerConversation: 1,
      maxConcurrentConversations: 1,
      maxGlobalQueue: 1,
      maxPendingPerRequester: 1,
      rateLimitBurst: 5,
      rateLimitRefillMs: 60_000,
    });
    const error = await queued
      .run(
        {
          conversationId: "thread",
          requesterId: "user",
          prompt: "research",
          budget: {
            maxToolCalls: 10,
            maxResearchCalls: 1,
            maxOutputCharacters: 1_000,
            wallTimeMs: 10_000,
          },
        },
        { onToolUse: (kind) => kinds.push(kind), onOutput: (characters) => (output += characters) },
      )
      .catch((caught: unknown) => caught);
    expect((error as AgentBudgetExceededError).reason).toBe("research_budget");
    expect(kinds).toEqual(["local", "research", "research"]);
    expect(output).toBe(5);
    for (let attempt = 0; attempt < 50 && queued.snapshot().active > 0; attempt++)
      await Bun.sleep(5);
    expect(queued.snapshot().active).toBe(0);
    queued.admit("user").release();
    queued.dispose();
  });

  test("summarizes out-of-band in an ephemeral in-memory session without touching conversation transcripts", async () => {
    const conversationPrompts: string[] = [];
    const summaryPrompts: string[] = [];
    let summarySessionFile: string | undefined = "sentinel";
    let summaryAborted = false;
    const summaryControls: FakeSessionControls = {
      disposed: [],
      names: [],
      onPrompt: async (emit) => {
        emit(event({ type: "message_start", message: { role: "assistant" } }));
        emit(
          event({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "Short summary." },
          }),
        );
        emit(event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }));
      },
      onAbort: async () => {
        summaryAborted = true;
      },
    };
    const conversationControls: FakeSessionControls = {
      disposed: [],
      names: [],
      onPrompt: async (emit) => {
        emit(event({ type: "message_start", message: { role: "assistant" } }));
        emit(
          event({
            type: "message_update",
            assistantMessageEvent: { type: "text_delta", delta: "Full reply" },
          }),
        );
        emit(event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }));
      },
    };
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => {
        const session = fakeSession(manager, conversationControls);
        const origPrompt = session.prompt.bind(session);
        session.prompt = async (text: string, opts?: unknown) => {
          conversationPrompts.push(text);
          return origPrompt(text, opts as never);
        };
        return session;
      },
      summarySessionFactory: async (manager) => {
        summarySessionFile = manager.getSessionFile();
        const session = fakeSession(manager, summaryControls);
        const origPrompt = session.prompt.bind(session);
        session.prompt = async (text: string, opts?: unknown) => {
          summaryPrompts.push(text);
          return origPrompt(text, opts as never);
        };
        return session;
      },
    });

    const full = await backend.run({
      conversationId: "thread",
      requesterId: "user",
      prompt: "Explain everything",
    });
    const summary = await backend.summarize("Summarize this");

    expect(full).toBe("Full reply");
    expect(summary).toBe("Short summary.");
    expect(summarySessionFile).toBeUndefined();
    expect(conversationPrompts).toEqual(["Explain everything"]);
    expect(summaryPrompts).toEqual(["Summarize this"]);
    expect(summaryControls.disposed).toHaveLength(1);
    expect(summaryControls.names).toEqual([]);
    expect(await backend.listConversations()).toEqual([
      expect.objectContaining({ conversationId: "thread" }),
    ]);

    const abortController = new AbortController();
    abortController.abort(new Error("cancelled"));
    await expect(backend.summarize("Summarize again", abortController.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(summaryAborted).toBe(false);
    backend.dispose();
  });

  test("listConversations skips failed cached session promises without failing other conversations", async () => {
    const controls: FakeSessionControls = { disposed: [], names: [] };
    let failNext!: (error: Error) => void;
    const failingReady = new Promise<AgentSession>((_resolve, reject) => {
      failNext = reject;
    });
    const backend = new PiBackend(process.cwd(), {
      sessionDir: "/tmp",
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [sessionInfo({ name: "slack-agent:persisted" })],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => {
        if (controls.names.length === 0) {
          controls.names.push("created-healthy");
          return fakeSession(manager, controls);
        }
        return failingReady;
      },
    });

    await backend.run({ conversationId: "healthy", requesterId: "user", prompt: "ok" });
    const failingRun = backend.run({
      conversationId: "broken",
      requesterId: "user",
      prompt: "fail",
    });
    const listing = backend.listConversations();
    failNext(new Error("session init failed"));

    await expect(failingRun).rejects.toThrow("session init failed");
    const conversations = await listing;
    expect(conversations.map((item) => item.conversationId).sort()).toEqual([
      "healthy",
      "persisted",
    ]);
    backend.dispose();
  });

  test("reset disposes the fresh session when archiving the previous file fails", async () => {
    const controls: FakeSessionControls = { disposed: [], names: [] };
    const missingDir = mkdtempSync(join(tmpdir(), "slack-pi-reset-fail-"));
    temporaryDirectories.push(missingDir);
    const createdIds: string[] = [];
    const backend = new PiBackend(process.cwd(), {
      sessionDir: missingDir,
      conversationStorePath: testConversationStorePath(),
      sessionLister: async () => [
        sessionInfo({
          // A directory path cannot be opened/appended as a session JSONL file.
          path: missingDir,
          name: "slack-agent:thread",
        }),
      ],
      freshSessionManagerFactory: () => SessionManager.inMemory(process.cwd()),
      sessionFactory: async (manager) => {
        createdIds.push(manager.getSessionId());
        return fakeSession(manager, controls);
      },
    });

    await expect(backend.sessionCommand("thread", "reset")).rejects.toThrow();
    expect(createdIds).toHaveLength(1);
    expect(controls.disposed).toEqual(createdIds);
    backend.dispose();
  });
});
