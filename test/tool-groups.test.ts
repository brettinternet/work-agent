import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { ToolUseKind } from "../src/agent.ts";
import { AGENT_LOGS_TOOL } from "../src/agent-logs.ts";
import { AUTOMATION_TOOL } from "../src/automation-tool.ts";
import { CHANNEL_ADMIN_TOOL } from "../src/channel-admin-tool.ts";
import { DIRECT_MESSAGE_TOOL } from "../src/direct-message-tool.ts";
import { DurableAgentBackend } from "../src/durable-backend.ts";
import { ESCALATE_TO_OPERATOR_TOOL } from "../src/escalation.ts";
import { GITHUB_PR_TOOL, githubPrReader } from "../src/github-pr-tool.ts";
import { type DiscoveredMcpTool, McpContextProvider } from "../src/mcp-context.ts";
import {
  MEMORY_FORGET_TOOL,
  MEMORY_READ_CURATED_TOOL,
  MEMORY_READ_TOOL_NAMES,
  MEMORY_SAVE_TOOL,
  MEMORY_SEARCH_TOOL,
  MEMORY_UPDATE_CURATED_TOOL,
  MEMORY_WRITE_TOOL_NAMES,
} from "../src/memory-tools.ts";
import { SCHEDULE_TOOL } from "../src/schedule-tool.ts";
import { THREAD_FILE_TOOL, THREAD_HISTORY_TOOL } from "../src/thread-history-tool.ts";
import { buildToolCatalog, ENABLE_TOOLS_TOOL } from "../src/tool-groups.ts";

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

function createFauxSetup(
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
) {
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const modelId = faux.provider.getModels()[0]!.id;
  return {
    faux,
    models,
    selection: {
      model: { provider: faux.provider.id, modelId },
      thinkingLevel: "off" as const,
    },
  };
}

function createFakeMcpProvider(
  servers: Record<string, Array<{ remoteName: string; localName?: string }>>,
  onCall?: (server: string, tool: string, args: Record<string, unknown>) => string,
): McpContextProvider {
  const configServers: Record<
    string,
    { url: string; allowedTools: Record<string, { localName: string }> }
  > = {};
  for (const [serverName, tools] of Object.entries(servers)) {
    configServers[serverName] = {
      url: `https://${serverName}.example.test/mcp`,
      allowedTools: Object.fromEntries(
        tools.map((tool) => [
          tool.remoteName,
          { localName: tool.localName ?? `mcp_${serverName}_${tool.remoteName}` },
        ]),
      ),
    };
  }
  return new McpContextProvider(
    { version: 1, servers: configServers },
    {
      connect: async (server) => {
        const serverName = Object.entries(configServers).find(([, s]) => s.url === server.url)![0];
        const tools = servers[serverName]!;
        return {
          async listTools() {
            return {
              tools: tools.map((tool) => ({
                name: tool.remoteName,
                description: `Read ${tool.remoteName}`,
                inputSchema: {
                  type: "object",
                  properties: { id: { type: "string" } },
                },
                annotations: { readOnlyHint: true },
              })),
            };
          },
          async callTool(params) {
            const text = onCall
              ? onCall(serverName, params.name, params.arguments)
              : JSON.stringify({ server: serverName, tool: params.name, args: params.arguments });
            return { content: [{ type: "text", text }] };
          },
          async close() {},
        };
      },
    },
  );
}

function toolNames(ctx: Context): string[] {
  return getCurrentTools(ctx.messages).map((tool) => tool.name);
}

function systemPrompt(ctx: Context): string {
  return getCurrentSystemPrompt(ctx.messages);
}

describe("buildToolCatalog", () => {
  test("partitions core, static optional, and per-MCP-server groups accurately", () => {
    const mcpRefs: Array<Pick<DiscoveredMcpTool, "serverName" | "localName" | "remoteName">> = [
      { serverName: "linear", localName: "mcp_linear_get_issue", remoteName: "get_issue" },
      { serverName: "linear", localName: "linear_list_issues", remoteName: "list_issues" },
      ...Array.from({ length: 7 }, (_, i) => ({
        serverName: "docs-hub",
        localName: `mcp_docs_hub_tool_${i}`,
        remoteName: `tool_${i}`,
      })),
    ];

    const registered = [
      "read",
      "grep",
      "find",
      "ls",
      "git_inspect",
      "system_info",
      "repo_fun",
      THREAD_HISTORY_TOOL,
      THREAD_FILE_TOOL,
      DIRECT_MESSAGE_TOOL,
      SCHEDULE_TOOL,
      AUTOMATION_TOOL,
      GITHUB_PR_TOOL,
      ESCALATE_TO_OPERATOR_TOOL,
      ...MEMORY_READ_TOOL_NAMES,
      ...MEMORY_WRITE_TOOL_NAMES,
      AGENT_LOGS_TOOL,
      ENABLE_TOOLS_TOOL,
      ...mcpRefs.map((ref) => ref.localName),
    ];

    const catalog = buildToolCatalog(registered, mcpRefs);
    expect(catalog.coreTools).toEqual([
      "read",
      "grep",
      "find",
      "ls",
      "git_inspect",
      THREAD_HISTORY_TOOL,
      THREAD_FILE_TOOL,
      ...MEMORY_READ_TOOL_NAMES,
      ENABLE_TOOLS_TOOL,
    ]);
    expect(catalog.groups.map((g) => g.id)).toEqual([
      "git_insights",
      "system",
      "github",
      "schedules",
      "automations",
      "direct_message",
      "escalation",
      "memory_write",
      "ops",
      "mcp_linear",
      "mcp_docs_hub",
    ]);
    expect(catalog.groupById.get("memory_write")).toMatchObject({
      id: "memory_write",
      operatorOnly: true,
      tools: [...MEMORY_WRITE_TOOL_NAMES],
    });
    expect(catalog.groupById.get("mcp_linear")?.tools).toEqual([
      "mcp_linear_get_issue",
      "linear_list_issues",
    ]);
    expect(catalog.groupById.get("mcp_docs_hub")?.summary).toContain("(+1 more)");

    expect(catalog.resolveGroups(["memory_write"], { isOperator: false })).toEqual({
      tools: [],
      unknown: ["memory_write"],
      matchedGroups: [],
    });
    expect(catalog.resolveGroups(["memory_write"], { isOperator: true })).toEqual({
      tools: [...MEMORY_WRITE_TOOL_NAMES],
      unknown: [],
      matchedGroups: ["memory_write"],
    });
    const nonOperatorAll = catalog.resolveGroups(["all"], { isOperator: false });
    expect(nonOperatorAll.tools).toContain(MEMORY_SEARCH_TOOL);
    expect(nonOperatorAll.tools).toContain(MEMORY_READ_CURATED_TOOL);
    expect(nonOperatorAll.tools).not.toContain(MEMORY_SAVE_TOOL);
    expect(nonOperatorAll.tools).not.toContain(MEMORY_FORGET_TOOL);
    expect(nonOperatorAll.tools).not.toContain(MEMORY_UPDATE_CURATED_TOOL);
    expect(nonOperatorAll.tools).not.toContain(AGENT_LOGS_TOOL);
    expect(nonOperatorAll.matchedGroups).not.toContain("memory_write");
    expect(nonOperatorAll.matchedGroups).not.toContain("ops");

    const operatorPrompt = catalog.renderCatalogPrompt({ isOperator: true });
    expect(operatorPrompt).toContain("`github`");
    expect(operatorPrompt).toContain("`memory_write`");
    expect(operatorPrompt).toContain("`ops`");
    expect(operatorPrompt).toContain("`mcp_linear`");
    expect(operatorPrompt).toContain("`mcp_docs_hub`");

    const nonOperatorPrompt = catalog.renderCatalogPrompt({ isOperator: false });
    expect(nonOperatorPrompt).toContain("`github`");
    expect(nonOperatorPrompt).not.toContain("`memory_write`");
    expect(nonOperatorPrompt).not.toContain("`ops`");
  });

  test("omits unconfigured groups and rejects unknown or disabled group IDs", () => {
    const catalog = buildToolCatalog([
      "read",
      "grep",
      "find",
      "ls",
      THREAD_HISTORY_TOOL,
      DIRECT_MESSAGE_TOOL,
      ENABLE_TOOLS_TOOL,
    ]);

    expect(catalog.groups.map((g) => g.id)).toEqual(["direct_message"]);
    expect(catalog.resolveGroups(["github", "git_insights", "unknown"])).toEqual({
      tools: [],
      unknown: ["github", "git_insights", "unknown"],
      matchedGroups: [],
    });
    expect(catalog.resolveGroups(["direct_message"])).toEqual({
      tools: [DIRECT_MESSAGE_TOOL],
      unknown: [],
      matchedGroups: ["direct_message"],
    });
    expect(catalog.resolveGroups(["direct_message", "github"])).toEqual({
      tools: [DIRECT_MESSAGE_TOOL],
      unknown: ["github"],
      matchedGroups: ["direct_message"],
    });
  });
});

describe("DurableAgentBackend lazy tool-group loading", () => {
  test("reduces default prompt tool count, summarizes groups in system prompt, activates on demand, and resets cleanly", async () => {
    const workspace = createTempDir("work-agent-lazy-ws-");
    const mcpProvider = createFakeMcpProvider({
      linear: [{ remoteName: "get_issue" }, { remoteName: "list_issues" }],
      docs: [{ remoteName: "search" }],
    });

    const observedContexts: Context[] = [];
    const setup = createFauxSetup([
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(
          fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["github", "mcp_linear"] }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(
          [
            fauxToolCall(GITHUB_PR_TOOL, {
              action: "list",
              repository: "work-org/app",
            }),
            fauxToolCall("mcp_linear_get_issue", { id: "ENG-42" }),
          ],
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Checked PRs and ENG-42.");
      },
      // Turn 2 in same conversation: previously enabled tools stay active.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Follow-up done.");
      },
      // Turn 3 after reset: back to core tools only.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Fresh after reset.");
      },
      // DM conversation: excludes slack_thread_history from initial core tools.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("DM reply.");
      },
    ]);

    const prCalls: string[] = [];
    const backend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      setup.models,
      {
        mode: "read-only",
        commandMode: "brokered",
        brokeredToolsOptions: { enableRepoFun: true },
        schedulesEnabled: true,
        escalationEnabled: true,
        automationKinds: ["linear-issue", "github-pr"],
        github: {
          repos: ["work-org/app"],
          reader: async (req) => {
            prCalls.push(`${req.action}:${req.repository}`);
            return { items: [] };
          },
        },
        mcpProvider,
        modelSelection: setup.selection,
      },
    );

    const toolKinds: Array<ToolUseKind | undefined> = [];
    try {
      const reply1 = await backend.run(
        {
          conversationId: "C1:100.1",
          requesterId: "U1",
          prompt: "Check PRs and Linear ENG-42",
        },
        { onToolUse: (kind) => toolKinds.push(kind) },
      );
      expect(reply1).toBe("Checked PRs and ENG-42.");
      expect(prCalls).toEqual(["list:work-org/app"]);
      // enable_tools is counted as local; github_pr and mcp_linear_get_issue are research.
      expect(toolKinds).toEqual(["local", "research", "research"]);

      // Turn 1 step 1: strictly core (including read-only memory recall) + enable_tools, significantly fewer than all configured tools.
      const initialTools = toolNames(observedContexts[0]!);
      expect(initialTools).toEqual([
        "read",
        "grep",
        "find",
        "ls",
        "git_inspect",
        THREAD_HISTORY_TOOL,
        THREAD_FILE_TOOL,
        ...MEMORY_READ_TOOL_NAMES,
        ENABLE_TOOLS_TOOL,
      ]);
      expect(initialTools.length).toBeLessThan(backend.toolCatalog.allTools.length);
      const initialPrompt = systemPrompt(observedContexts[0]!);
      expect(initialPrompt).toContain("<tool_groups>");
      expect(initialPrompt).toContain("`git_insights`");
      expect(initialPrompt).toContain("`github`");
      expect(initialPrompt).toContain("`mcp_linear`");
      expect(initialPrompt).toContain("`mcp_docs`");
      expect(initialPrompt).not.toContain("`memory_write`");
      expect(initialPrompt).not.toContain("`ops`");

      // Turn 1 step 2: only requested groups were activated; unrequested groups remain hidden.
      const activatedTools = toolNames(observedContexts[1]!);
      expect(activatedTools).toContain(GITHUB_PR_TOOL);
      expect(activatedTools).toContain("mcp_linear_get_issue");
      expect(activatedTools).toContain("mcp_linear_list_issues");
      expect(activatedTools).not.toContain(SCHEDULE_TOOL);
      expect(activatedTools).not.toContain(DIRECT_MESSAGE_TOOL);
      expect(activatedTools).not.toContain("repo_fun");
      expect(activatedTools).not.toContain("mcp_docs_search");

      // Turn 2 in same conversation retains activated tools.
      expect(
        await backend.run({
          conversationId: "C1:100.1",
          requesterId: "U1",
          prompt: "Follow-up",
        }),
      ).toBe("Follow-up done.");
      expect(toolNames(observedContexts[3]!)).toContain(GITHUB_PR_TOOL);

      // Reset restores core-only toolset.
      await backend.sessionCommand("C1:100.1", "reset");
      expect(
        await backend.run({
          conversationId: "C1:100.1",
          requesterId: "U1",
          prompt: "After reset",
        }),
      ).toBe("Fresh after reset.");
      expect(toolNames(observedContexts[4]!)).toEqual(initialTools);

      // DM conversation excludes slack_thread_history from initial core tools.
      expect(
        await backend.run({
          conversationId: "dm:D1",
          requesterId: "U1",
          prompt: "Hi DM",
        }),
      ).toBe("DM reply.");
      expect(toolNames(observedContexts[5]!)).not.toContain(THREAD_HISTORY_TOOL);
      expect(toolNames(observedContexts[5]!)).toContain(ENABLE_TOOLS_TOOL);
    } finally {
      await backend.close();
      await mcpProvider.close();
    }
  });

  test("returns structured errors for unknown or disabled groups and enforces fail-closed mode, repo allowlist, and requester checks", async () => {
    const workspace = createTempDir("work-agent-lazy-guard-");
    const observedContexts: Context[] = [];
    const setup = createFauxSetup([
      // 1. Unknown + disabled group IDs fail closed without activating anything.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(
          fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["schedules", "git_insights", "bogus"] }),
          { stopReason: "toolUse" },
        );
      },
      // 2. Calling enable_tools(['all']) in read-only mode never adds edit/write; also test repo allowlist + requester check.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["all"] }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(
          [
            fauxToolCall(GITHUB_PR_TOOL, {
              action: "list",
              repository: "other-org/unapproved",
            }),
            fauxToolCall(DIRECT_MESSAGE_TOOL, {
              userId: "U0TARGET",
              text: "hello",
            }),
          ],
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Handled errors cleanly.");
      },
    ]);

    const realReader = githubPrReader(
      {
        get: async () => {
          throw new Error("should not call gh for unapproved repo");
        },
      },
      ["work-org/approved"],
    );

    const backend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      setup.models,
      {
        mode: "read-only",
        commandMode: "off",
        schedulesEnabled: true,
        github: {
          repos: ["work-org/approved"],
          reader: realReader,
        },
        modelSelection: setup.selection,
      },
    );

    try {
      const reply = await backend.run({
        conversationId: "C1:guard",
        requesterId: "U1",
        prompt: "Test guards",
        // Deliberately omit context.sendDirectMessage to verify requester-scoped capability check.
      });
      expect(reply).toBe("Handled errors cleanly.");

      // Step 1 tool result: structured error listing available groups, and schedules was NOT enabled.
      const step2Messages = observedContexts[1]!.messages;
      const enableErrorResult = step2Messages.find(
        (m) => m.role === "toolResult" && m.toolName === ENABLE_TOOLS_TOOL,
      );
      expect(enableErrorResult).toBeDefined();
      expect(enableErrorResult!.role === "toolResult" && enableErrorResult!.isError).toBe(true);
      const errorText =
        enableErrorResult!.role === "toolResult" && enableErrorResult!.content[0]?.type === "text"
          ? enableErrorResult!.content[0].text
          : "";
      const parsedError = JSON.parse(errorText) as {
        error: string;
        unknown_groups: string[];
        available_groups: string[];
      };
      expect(parsedError.error).toBe("unknown_or_disabled_tool_groups");
      expect(parsedError.unknown_groups).toEqual(["git_insights", "bogus"]);
      expect(parsedError.available_groups).toEqual([
        "github",
        "schedules",
        "direct_message",
        "visuals",
      ]);
      // Fail-closed: mixed valid + invalid call must not activate `schedules`.
      expect(toolNames(observedContexts[1]!)).not.toContain(SCHEDULE_TOOL);

      // After enable_tools(['all']) in read-only mode: edit/write and operator-only tools are still absent.
      const afterAllTools = toolNames(observedContexts[2]!);
      expect(afterAllTools).not.toContain("edit");
      expect(afterAllTools).not.toContain("write");
      expect(afterAllTools).not.toContain("git_inspect");
      expect(afterAllTools).not.toContain(MEMORY_SAVE_TOOL);
      expect(afterAllTools).not.toContain(MEMORY_FORGET_TOOL);
      expect(afterAllTools).not.toContain(MEMORY_UPDATE_CURATED_TOOL);
      expect(afterAllTools).not.toContain(AGENT_LOGS_TOOL);
      expect(afterAllTools).toContain(MEMORY_SEARCH_TOOL);
      expect(afterAllTools).toContain(GITHUB_PR_TOOL);
      expect(afterAllTools).toContain(DIRECT_MESSAGE_TOOL);

      // Repo allowlist and requester-scoped DM check both failed closed on step 3.
      const step4Messages = observedContexts[3]!.messages;
      const githubResult = step4Messages.find(
        (m) => m.role === "toolResult" && m.toolName === GITHUB_PR_TOOL,
      );
      const dmResult = step4Messages.find(
        (m) => m.role === "toolResult" && m.toolName === DIRECT_MESSAGE_TOOL,
      );
      expect(githubResult?.role === "toolResult" && githubResult.isError).toBe(true);
      expect(dmResult?.role === "toolResult" && dmResult.isError).toBe(true);
    } finally {
      await backend.close();
    }
  });

  test("exposes all configured tools upfront without enable_tools when lazyTools is false", async () => {
    const workspace = createTempDir("work-agent-eager-ws-");
    let capturedContext: Context | undefined;
    const setup = createFauxSetup([
      (ctx) => {
        capturedContext = ctx;
        return fauxAssistantMessage("Eager reply.");
      },
    ]);

    const backend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      setup.models,
      {
        mode: "read-only",
        commandMode: "brokered",
        schedulesEnabled: true,
        lazyTools: false,
        modelSelection: setup.selection,
      },
    );

    try {
      expect(
        await backend.run({
          conversationId: "C1:eager",
          requesterId: "U1",
          prompt: "Hello",
        }),
      ).toBe("Eager reply.");

      const names = toolNames(capturedContext!);
      expect(names).toContain(SCHEDULE_TOOL);
      expect(names).toContain(DIRECT_MESSAGE_TOOL);
      expect(names).toContain("system_info");
      expect(names).not.toContain(ENABLE_TOOLS_TOOL);
      expect(systemPrompt(capturedContext!)).not.toContain("<tool_groups>");
    } finally {
      await backend.close();
    }
  });

  test("restricts channel_admin lazy tool group strictly to operators and omits channel creation", async () => {
    const workspace = createTempDir("work-agent-channel-admin-ws-");
    const nonOpContexts: Context[] = [];
    const nonOpSetup = createFauxSetup([
      (ctx) => {
        nonOpContexts.push(ctx);
        return fauxAssistantMessage(
          fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["channel_admin"] }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        nonOpContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["all"] }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        nonOpContexts.push(ctx);
        return fauxAssistantMessage("No admin access.");
      },
    ]);

    const nonOpBackend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      nonOpSetup.models,
      {
        mode: "read-only",
        channelAdminEnabled: true,
        operatorUserIds: new Set(["U0OP"]),
        lazyTools: true,
        modelSelection: nonOpSetup.selection,
      },
    );

    try {
      expect(
        await nonOpBackend.run({
          conversationId: "C0DED:1",
          requesterId: "U0COWORKER",
          prompt: "List members",
        }),
      ).toBe("No admin access.");
      // Hidden from <tool_groups> prompt and blocked from enable_tools(["channel_admin"]) and enable_tools(["all"]).
      expect(systemPrompt(nonOpContexts[0]!)).not.toContain("channel_admin");
      expect(toolNames(nonOpContexts[1]!)).not.toContain(CHANNEL_ADMIN_TOOL);
      expect(toolNames(nonOpContexts[2]!)).not.toContain(CHANNEL_ADMIN_TOOL);
    } finally {
      await nonOpBackend.close();
    }

    // Operator sees channel_admin, enables slack_channel_admin, and executes scoped actions (never create).
    const opContexts: Context[] = [];
    const opSetup = createFauxSetup([
      (ctx) => {
        opContexts.push(ctx);
        return fauxAssistantMessage(
          fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["channel_admin"] }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        opContexts.push(ctx);
        return fauxAssistantMessage(
          fauxToolCall(CHANNEL_ADMIN_TOOL, { action: "members", channel: "C0DED" }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        opContexts.push(ctx);
        return fauxAssistantMessage("Listed members.");
      },
    ]);

    const opBackend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      opSetup.models,
      {
        mode: "read-only",
        channelAdminEnabled: true,
        operatorUserIds: new Set(["U0OP"]),
        lazyTools: true,
        modelSelection: opSetup.selection,
      },
    );

    const called: string[] = [];
    try {
      expect(
        await opBackend.run({
          conversationId: "C0DED:2",
          requesterId: "U0OP",
          prompt: "List members",
          context: {
            channelAdmin: {
              members: async (channel) => {
                called.push(`members:${channel}`);
                return {
                  channel,
                  members: [{ id: "U0OP", name: "Operator", allowed: true, operator: true }],
                  truncated: false,
                };
              },
              invite: async () => {
                throw new Error("unused");
              },
              kick: async () => {
                throw new Error("unused");
              },
              setTopic: async () => {
                throw new Error("unused");
              },
              setPurpose: async () => {
                throw new Error("unused");
              },
            },
          },
        }),
      ).toBe("Listed members.");

      expect(systemPrompt(opContexts[0]!)).toContain("channel_admin");
      expect(toolNames(opContexts[1]!)).toContain(CHANNEL_ADMIN_TOOL);
      const adminTool = getCurrentTools(opContexts[1]!.messages).find(
        (tool) => tool.name === CHANNEL_ADMIN_TOOL,
      );
      expect(JSON.stringify(adminTool?.parameters)).not.toContain('"create"');
      expect(called).toEqual(["members:C0DED"]);
    } finally {
      await opBackend.close();
    }

    // Fail-closed authorization even when lazyTools is false and a non-operator attempts to call the tool directly.
    const eagerSetup = createFauxSetup([
      () =>
        fauxAssistantMessage(
          fauxToolCall(CHANNEL_ADMIN_TOOL, { action: "members", channel: "C0DED" }),
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        const result = ctx.messages.find(
          (m) => m.role === "toolResult" && m.toolName === CHANNEL_ADMIN_TOOL,
        );
        expect(result?.role === "toolResult" && result.isError).toBe(true);
        const text =
          result?.role === "toolResult" && result.content[0]?.type === "text"
            ? result.content[0].text
            : "";
        expect(text).toContain("Unauthorized");
        return fauxAssistantMessage("Denied.");
      },
    ]);
    const eagerBackend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      eagerSetup.models,
      {
        mode: "read-only",
        channelAdminEnabled: true,
        operatorUserIds: new Set(["U0OP"]),
        lazyTools: false,
        modelSelection: eagerSetup.selection,
      },
    );
    try {
      expect(
        await eagerBackend.run({
          conversationId: "C0DED:3",
          requesterId: "U0COWORKER",
          prompt: "Try direct call",
        }),
      ).toBe("Denied.");
    } finally {
      await eagerBackend.close();
    }
  });
});
