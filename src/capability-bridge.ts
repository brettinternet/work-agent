import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import type { AgentRequest, AgentRunObserver, ToolUseKind } from "./agent.ts";
import { AUTOMATION_TOOL, type AutomationKind, slackAutomationTool } from "./automation-tool.ts";
import { type BrokeredToolsOptions, brokeredTools } from "./brokered-commands.ts";
import type { AgentCommandMode } from "./config.ts";
import { DIRECT_MESSAGE_TOOL, slackDirectMessageTool } from "./direct-message-tool.ts";
import { GITHUB_PR_TOOL, type GitHubPrReader, githubPrTool } from "./github-pr-tool.ts";
import { type McpContextProvider, mcpContextTools } from "./mcp-context.ts";
import { SCHEDULE_TOOL, slackScheduleTool } from "./schedule-tool.ts";
import { slackThreadHistoryTool, THREAD_HISTORY_TOOL } from "./thread-history-tool.ts";

export const CAPABILITY_BRIDGE_SERVER_NAME = "slack_desk";
export const CAPABILITY_BRIDGE_TOKEN_ENV_VAR = "SLACK_DESK_BRIDGE_TOKEN";
const BRIDGE_PATH = "/mcp";
const MAX_BRIDGE_REQUEST_BYTES = 1_048_576;

/**
 * Capability tools that stay inside the workspace or this Slack conversation.
 * Any other bridged tool (GitHub PR reads, upstream MCP context) counts as `research`.
 */
export const LOCAL_CAPABILITY_TOOLS: ReadonlySet<string> = new Set([
  "git_inspect",
  "system_info",
  "repo_fun",
  THREAD_HISTORY_TOOL,
  DIRECT_MESSAGE_TOOL,
  SCHEDULE_TOOL,
  AUTOMATION_TOOL,
]);

export function bridgedToolKind(toolName: string): ToolUseKind {
  return LOCAL_CAPABILITY_TOOLS.has(toolName) ? "local" : "research";
}

export function claudeBridgedToolName(toolName: string): string {
  return `mcp__${CAPABILITY_BRIDGE_SERVER_NAME}__${toolName}`;
}

export function isClaudeBridgedToolName(name: unknown): name is string {
  return typeof name === "string" && name.startsWith(`mcp__${CAPABILITY_BRIDGE_SERVER_NAME}__`);
}

export interface GitHubPrCapability {
  reader: GitHubPrReader;
  repos: readonly string[];
}

export interface CapabilityBridgeOptions {
  commandMode?: AgentCommandMode;
  brokeredToolsOptions?: BrokeredToolsOptions;
  mcpProvider?: McpContextProvider;
  schedulesEnabled?: boolean;
  automationKinds?: readonly AutomationKind[];
  github?: GitHubPrCapability;
}

interface CollectedTool {
  name: string;
  description: string;
  parameters: TSchema;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

export interface TurnCapabilityBridge {
  readonly port: number;
  readonly url: string;
  readonly token: string;
  readonly toolNames: readonly string[];
  readonly claudeAllowedTools: readonly string[];
  mcpConfigJson(): string;
  close(): void;
}

function collectExtensionTools(extensions: readonly InlineExtension[]): Map<string, CollectedTool> {
  const tools = new Map<string, CollectedTool>();
  const collector = {
    registerTool(tool: {
      name: string;
      description: string;
      promptGuidelines?: readonly string[];
      parameters: TSchema;
      execute: CollectedTool["execute"];
    }) {
      const description = tool.promptGuidelines?.length
        ? `${tool.description}\n\n${tool.promptGuidelines.join("\n")}`
        : tool.description;
      tools.set(tool.name, {
        name: tool.name,
        description,
        parameters: tool.parameters,
        execute: tool.execute,
      });
    },
  };
  for (const extension of extensions) {
    const factory = typeof extension === "function" ? extension : extension.factory;
    factory(collector as never);
  }
  return tools;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasTurnCapabilities(
  request: AgentRequest,
  options: CapabilityBridgeOptions = {},
): boolean {
  const isDirectMessage = request.conversationId.startsWith("dm:");
  const context = request.context;
  return Boolean(
    options.commandMode === "brokered" ||
      (!isDirectMessage && context?.readThreadHistory) ||
      context?.sendDirectMessage ||
      context?.schedules ||
      context?.automations ||
      options.github ||
      options.mcpProvider,
  );
}

/**
 * Starts an ephemeral, turn-scoped, authenticated loopback Streamable HTTP MCP
 * server exposing only the requester-scoped tools enabled for this turn.
 * Returns `undefined` when no capability tools are enabled for the turn.
 */
export async function startTurnCapabilityBridge(
  workspace: string,
  request: AgentRequest,
  options: CapabilityBridgeOptions = {},
  observer?: AgentRunObserver,
): Promise<TurnCapabilityBridge | undefined> {
  const extensions: InlineExtension[] = [];
  const commandMode = options.commandMode ?? "off";
  const isDirectMessage = request.conversationId.startsWith("dm:");
  const context = request.context;

  if (commandMode === "brokered") {
    extensions.push(brokeredTools(workspace, options.brokeredToolsOptions));
  }
  if (!isDirectMessage && context?.readThreadHistory) {
    extensions.push(slackThreadHistoryTool(context.readThreadHistory));
  }
  if (context?.sendDirectMessage) {
    extensions.push(slackDirectMessageTool(context.sendDirectMessage));
  }
  if (context?.schedules) {
    extensions.push(slackScheduleTool(() => context.schedules!));
  }
  if (context?.automations) {
    extensions.push(slackAutomationTool(() => context.automations!, options.automationKinds));
  }
  if (options.github) {
    extensions.push(githubPrTool(options.github.reader, options.github.repos));
  }
  if (options.mcpProvider) {
    const catalog = await options.mcpProvider.catalog();
    if (catalog.length > 0) {
      extensions.push(mcpContextTools(options.mcpProvider, catalog));
    }
  }

  if (extensions.length === 0) return undefined;

  const tools = collectExtensionTools(extensions);
  if (tools.size === 0) return undefined;

  // 256-bit random bearer token for this turn only.
  const token = randomBytes(32).toString("hex");
  const expectedAuth = Buffer.from(`Bearer ${token}`, "utf8");
  const bridgeController = new AbortController();
  const onRequestAbort = () => bridgeController.abort(request.signal?.reason);
  if (request.signal) {
    if (request.signal.aborted) {
      bridgeController.abort(request.signal.reason);
    } else {
      request.signal.addEventListener("abort", onRequestAbort, { once: true });
    }
  }

  let closed = false;
  const toolList = [...tools.values()].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as {
      type: "object";
      properties?: Record<string, object>;
      required?: string[];
    },
  }));

  function createMcpServer(): Server {
    const server = new Server(
      { name: CAPABILITY_BRIDGE_SERVER_NAME, version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList }));
    server.setRequestHandler(CallToolRequestSchema, async (callRequest) => {
      if (closed || bridgeController.signal.aborted) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Turn has ended or was cancelled" }],
        };
      }
      const toolName = callRequest.params.name;
      const tool = tools.get(toolName);
      if (!tool) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Unknown tool: ${toolName}` }],
        };
      }
      const rawArgs = callRequest.params.arguments ?? {};
      if (!isPlainObject(rawArgs) || !Value.Check(tool.parameters, rawArgs)) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Invalid arguments for ${toolName}` }],
        };
      }

      // Count the tool call authoritatively on the host before execution so
      // per-turn tool/research budgets stop execution identically to Pi.
      observer?.onToolUse(bridgedToolKind(toolName));
      // Allow queued budget aborts (scheduled via microtask) to fire before execution.
      await Promise.resolve();
      if (closed || bridgeController.signal.aborted) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Turn budget exceeded or cancelled" }],
        };
      }

      try {
        const result = await tool.execute(randomUUID(), rawArgs, bridgeController.signal);
        return { content: result.content };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : "Tool execution failed",
            },
          ],
        };
      }
    });
    return server;
  }

  let port = 0;
  const httpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: MAX_BRIDGE_REQUEST_BYTES,
    async fetch(httpRequest) {
      if (closed) return new Response("Service Unavailable", { status: 503 });

      const url = new URL(httpRequest.url);
      if (url.pathname !== BRIDGE_PATH) return new Response("Not Found", { status: 404 });

      const host = httpRequest.headers.get("host");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        return new Response("Forbidden", { status: 403 });
      }

      const actualAuth = Buffer.from(httpRequest.headers.get("authorization") ?? "", "utf8");
      if (actualAuth.length !== expectedAuth.length || !timingSafeEqual(actualAuth, expectedAuth)) {
        return new Response("Unauthorized", { status: 401 });
      }

      const contentLength = Number(httpRequest.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLength) && contentLength > MAX_BRIDGE_REQUEST_BYTES) {
        return new Response("Payload Too Large", { status: 413 });
      }

      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const mcpServer = createMcpServer();
      await mcpServer.connect(transport);
      try {
        return await transport.handleRequest(httpRequest);
      } finally {
        await mcpServer.close().catch(() => {});
      }
    },
  });

  if (httpServer.port === undefined) {
    httpServer.stop(true);
    throw new Error("Capability bridge failed to bind an ephemeral loopback port");
  }
  port = httpServer.port;
  const url = `http://127.0.0.1:${port}${BRIDGE_PATH}`;
  const toolNames = [...tools.keys()];
  const claudeAllowedTools = toolNames.map(claudeBridgedToolName);

  return {
    port,
    url,
    token,
    toolNames,
    claudeAllowedTools,
    mcpConfigJson() {
      return `${JSON.stringify(
        {
          mcpServers: {
            [CAPABILITY_BRIDGE_SERVER_NAME]: {
              type: "http",
              url,
              headers: {
                Authorization: `Bearer ${token}`,
              },
            },
          },
        },
        null,
        2,
      )}\n`;
    },
    close() {
      if (closed) return;
      closed = true;
      request.signal?.removeEventListener("abort", onRequestAbort);
      bridgeController.abort(new Error("Capability bridge closed"));
      httpServer.stop(true);
    },
  };
}

export { GITHUB_PR_TOOL };
