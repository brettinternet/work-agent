import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type AgentBudgetExceededError,
  type AgentRequest,
  QueuedAgentBackend,
  type ToolUseKind,
} from "../src/agent.ts";
import {
  CAPABILITY_BRIDGE_SERVER_NAME,
  CAPABILITY_BRIDGE_TOKEN_ENV_VAR,
  startTurnCapabilityBridge,
} from "../src/capability-bridge.ts";
import { ClaudeBackend } from "../src/claude-backend.ts";
import { CodexBackend } from "../src/codex-backend.ts";
import { McpContextProvider } from "../src/mcp-context.ts";
import { backendServiceDir } from "../src/seatbelt.ts";

async function connectBridgeClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "bridge-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

describe("turn-scoped internal MCP capability bridge", () => {
  test("authenticates bearer token, validates host/path, and enforces per-request limits", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-bridge-"));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    let dmCount = 0;
    const mcpProvider = new McpContextProvider(
      {
        version: 1,
        servers: {
          linear: {
            url: "https://mcp.linear.app/mcp/readonly",
            allowedTools: { get_issue: { localName: "linear_get_issue" } },
          },
        },
      },
      {
        connect: async () => ({
          listTools: async () => ({
            tools: [
              {
                name: "get_issue",
                description: "Read a Linear issue",
                inputSchema: {
                  type: "object",
                  properties: { id: { type: "string" } },
                  required: ["id"],
                },
                annotations: { readOnlyHint: true },
              },
            ],
          }),
          callTool: async ({ arguments: args }) => ({
            content: [{ type: "text", text: `issue:${String(args.id)}` }],
          }),
          close: async () => {},
        }),
      },
    );

    const request: AgentRequest = {
      conversationId: "C1:100.1",
      requesterId: "U0ALICE",
      prompt: "help",
      context: {
        readThreadHistory: async ({ limit }) => ({
          messages: [
            { timestamp: 1, authorName: "Alice", kind: "user", text: `limit=${limit ?? 0}` },
          ],
        }),
        sendDirectMessage: async ({ userId, text }) => {
          if (++dmCount > 2) throw new Error("Direct message limit reached for this request");
          return {
            recipientId: userId,
            recipientName: "Bob",
            channel: "D1",
            ts: `ts-${dmCount}:${text}`,
          };
        },
        schedules: {
          list: () => [],
          create: () => {
            throw new Error("Maximum active schedules reached for U0ALICE");
          },
          update: () => {
            throw new Error("not implemented");
          },
          cancel: () => {},
        },
      },
    };

    const kinds: Array<ToolUseKind | undefined> = [];
    const bridge = await startTurnCapabilityBridge(
      workspace,
      request,
      {
        commandMode: "brokered",
        mcpProvider,
        github: {
          repos: ["work-org/repo"],
          reader: async ({ repository }) => {
            if (repository !== "work-org/repo") {
              throw new Error("Repository is not in WORK_AGENT_GITHUB_REPOS");
            }
            return { repository, complete: true };
          },
        },
      },
      { onToolUse: (kind) => kinds.push(kind) },
    );

    try {
      expect(bridge).toBeDefined();
      expect(bridge!.token).toMatch(/^[a-f0-9]{64}$/);

      // Reject missing/wrong bearer token, wrong host, and wrong path.
      expect((await fetch(bridge!.url, { method: "POST" })).status).toBe(401);
      expect(
        (
          await fetch(bridge!.url, {
            method: "POST",
            headers: { Authorization: "Bearer wrong-token" },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`http://127.0.0.1:${bridge!.port}/other`, {
            method: "POST",
            headers: { Authorization: `Bearer ${bridge!.token}` },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(bridge!.url, {
            method: "POST",
            headers: {
              Host: "evil.example",
              Authorization: `Bearer ${bridge!.token}`,
            },
          })
        ).status,
      ).toBe(403);

      const client = await connectBridgeClient(bridge!.url, bridge!.token);
      try {
        const listed = await client.listTools();
        const names = listed.tools.map((tool) => tool.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "git_inspect",
            "system_info",
            "slack_thread_history",
            "slack_send_direct_message",
            "slack_manage_schedules",
            "github_pr",
            "linear_get_issue",
          ]),
        );

        // Local tools: DM cap enforced on the 3rd attempt.
        const dm1 = await client.callTool({
          name: "slack_send_direct_message",
          arguments: { userId: "U0BOB", text: "first" },
        });
        expect(dm1.isError).not.toBe(true);
        const dm2 = await client.callTool({
          name: "slack_send_direct_message",
          arguments: { userId: "U0BOB", text: "second" },
        });
        expect(dm2.isError).not.toBe(true);
        const dm3 = await client.callTool({
          name: "slack_send_direct_message",
          arguments: { userId: "U0BOB", text: "third" },
        });
        expect(dm3.isError).toBe(true);
        expect((dm3.content as Array<{ text: string }>)[0]?.text).toContain(
          "Direct message limit reached",
        );

        // Schedule cap error is surfaced cleanly.
        const schedule = await client.callTool({
          name: "slack_manage_schedules",
          arguments: { action: "create", text: "ping", at: "2026-12-01T09:00:00Z" },
        });
        expect(schedule.isError).toBe(true);
        expect((schedule.content as Array<{ text: string }>)[0]?.text).toContain(
          "Maximum active schedules reached",
        );

        // GitHub repo allowlist enforced; counts as research.
        const ghDenied = await client.callTool({
          name: "github_pr",
          arguments: { action: "list", repository: "other-org/private" },
        });
        expect(ghDenied.isError).toBe(true);
        expect((ghDenied.content as Array<{ text: string }>)[0]?.text).toContain(
          "not in WORK_AGENT_GITHUB_REPOS",
        );

        // Upstream MCP context tool works without exposing upstream credentials; counts as research.
        const linear = await client.callTool({
          name: "linear_get_issue",
          arguments: { id: "ENG-42" },
        });
        expect(linear.isError).not.toBe(true);
        expect((linear.content as Array<{ text: string }>)[0]?.text).toBe("issue:ENG-42");

        // Local vs research classification matches Pi exactly.
        expect(kinds).toEqual(["local", "local", "local", "local", "research", "research"]);
      } finally {
        await client.close();
      }

      // DM conversations must not expose slack_thread_history.
      const dmBridge = await startTurnCapabilityBridge(workspace, {
        ...request,
        conversationId: "dm:D1",
      });
      expect(dmBridge?.toolNames).not.toContain("slack_thread_history");
      dmBridge?.close();

      // Closing the bridge immediately stops accepting requests.
      const closedUrl = bridge!.url;
      const closedToken = bridge!.token;
      bridge!.close();
      await expect(
        fetch(closedUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${closedToken}` },
        }),
      ).rejects.toThrow();
    } finally {
      bridge?.close();
      await mcpProvider.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("bridges ClaudeBackend tools with identical budget counting and cleans up turn files", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-claude-bridge-"));
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    mkdirSync(workspace);
    mkdirSync(home);

    let githubCalls = 0;
    const kinds: Array<ToolUseKind | undefined> = [];
    const backend = new ClaudeBackend(workspace, {
      executable: "/usr/bin/true",
      home,
      mode: "read-only",
      platform: "darwin",
      systemPromptSupported: true,
      capabilities: {
        github: {
          repos: ["work-org/repo"],
          reader: async ({ repository }) => {
            githubCalls++;
            return { repository, complete: true };
          },
        },
      },
      spawnProcess: ((_command: string, args: readonly string[]) => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {
          queueMicrotask(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit("close", null, "SIGTERM");
          });
          return true;
        };

        const mcpFlag = args.indexOf("--mcp-config");
        const settingsFlag = args.indexOf("--settings");
        expect(mcpFlag).toBeGreaterThan(-1);
        expect(settingsFlag).toBeGreaterThan(-1);
        const mcpConfig = JSON.parse(readFileSync(args[mcpFlag + 1]!, "utf8")) as {
          mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
        };
        const settings = JSON.parse(readFileSync(args[settingsFlag + 1]!, "utf8")) as {
          permissions: { allow: string[] };
        };
        expect(settings.permissions.allow).toContain(
          `mcp__${CAPABILITY_BRIDGE_SERVER_NAME}__github_pr`,
        );
        expect(settings.permissions.allow).toContain(
          `mcp__${CAPABILITY_BRIDGE_SERVER_NAME}__slack_send_direct_message`,
        );

        const serverCfg = mcpConfig.mcpServers[CAPABILITY_BRIDGE_SERVER_NAME]!;
        const token = serverCfg.headers.Authorization.replace(/^Bearer /, "");

        child.stdin.once("finish", () => {
          void (async () => {
            const client = await connectBridgeClient(serverCfg.url, token);
            try {
              child.stdout.write(
                `${JSON.stringify({ type: "system", subtype: "init", session_id: "s-bridge" })}\n`,
              );
              // Claude emits tool_use for bridged MCP tool — must NOT double-count!
              child.stdout.write(
                `${JSON.stringify({
                  type: "assistant",
                  message: {
                    content: [
                      {
                        type: "tool_use",
                        name: `mcp__${CAPABILITY_BRIDGE_SERVER_NAME}__slack_send_direct_message`,
                      },
                    ],
                  },
                })}\n`,
              );
              await client.callTool({
                name: "slack_send_direct_message",
                arguments: { userId: "U0BOB", text: "hi" },
              });

              // First research call (within maxResearchCalls=1).
              child.stdout.write(
                `${JSON.stringify({
                  type: "assistant",
                  message: {
                    content: [
                      {
                        type: "tool_use",
                        name: `mcp__${CAPABILITY_BRIDGE_SERVER_NAME}__github_pr`,
                      },
                    ],
                  },
                })}\n`,
              );
              await client.callTool({
                name: "github_pr",
                arguments: { action: "list", repository: "work-org/repo" },
              });

              // Second research call exceeds maxResearchCalls=1 -> aborts turn before reader runs!
              await client.callTool({
                name: "github_pr",
                arguments: { action: "list", repository: "work-org/repo" },
              });
            } catch {
              // Bridge closed on budget abort.
            } finally {
              await client.close().catch(() => {});
            }
          })();
        });
        return child;
      }) as never,
    });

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

    try {
      const error = await queued
        .run(
          {
            conversationId: "C1:1",
            requesterId: "U1",
            prompt: "review",
            context: {
              sendDirectMessage: async ({ userId }) => ({
                recipientId: userId,
                recipientName: "Bob",
                channel: "D1",
                ts: "1",
              }),
            },
            budget: {
              maxToolCalls: 10,
              maxResearchCalls: 1,
              maxOutputCharacters: 1_000,
              wallTimeMs: 10_000,
            },
          },
          { onToolUse: (kind) => kinds.push(kind) },
        )
        .catch((caught: unknown) => caught);

      expect((error as AgentBudgetExceededError).reason).toBe("research_budget");
      // Exactly 1 local + 2 research calls (no double counting from stream-json tool_use).
      expect(kinds).toEqual(["local", "research", "research"]);
      // The 2nd over-budget github_pr call must never reach the underlying reader.
      expect(githubCalls).toBe(1);

      for (let attempt = 0; attempt < 50 && queued.snapshot().active > 0; attempt++) {
        await Bun.sleep(5);
      }
      const turnsDir = join(backendServiceDir(home), "turns");
      expect(existsSync(turnsDir) ? readdirSync(turnsDir) : []).toEqual([]);
    } finally {
      queued.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("bridges CodexBackend tools with identical budget counting and cleans up turn files", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-codex-bridge-"));
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    mkdirSync(workspace);
    mkdirSync(home);

    let githubCalls = 0;
    const kinds: Array<ToolUseKind | undefined> = [];
    const backend = new CodexBackend(workspace, {
      executable: "/usr/bin/true",
      home,
      platform: "darwin",
      systemPromptSupported: true,
      capabilities: {
        github: {
          repos: ["work-org/repo"],
          reader: async ({ repository }) => {
            githubCalls++;
            return { repository, complete: true };
          },
        },
      },
      spawnProcess: ((
        _command: string,
        args: readonly string[],
        options: { env?: NodeJS.ProcessEnv },
      ) => {
        const child = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {
          queueMicrotask(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit("close", null, "SIGTERM");
          });
          return true;
        };

        const urlArg = args.find((arg) =>
          arg.startsWith(`mcp_servers.${CAPABILITY_BRIDGE_SERVER_NAME}.url=`),
        );
        expect(urlArg).toBeDefined();
        const url = JSON.parse(urlArg!.slice(urlArg!.indexOf("=") + 1)) as string;
        const token = options.env?.[CAPABILITY_BRIDGE_TOKEN_ENV_VAR];
        expect(token).toMatch(/^[a-f0-9]{64}$/);
        expect(options.env?.NO_PROXY).toContain("127.0.0.1");

        child.stdin.once("finish", () => {
          void (async () => {
            const client = await connectBridgeClient(url, token!);
            try {
              child.stdout.write(
                `${JSON.stringify({ type: "thread.started", thread_id: "t-bridge" })}\n`,
              );
              // Codex emits mcp_tool_call for bridged server — must NOT double-count!
              child.stdout.write(
                `${JSON.stringify({
                  type: "item.started",
                  item: {
                    type: "mcp_tool_call",
                    server: CAPABILITY_BRIDGE_SERVER_NAME,
                    tool: "slack_send_direct_message",
                  },
                })}\n`,
              );
              await client.callTool({
                name: "slack_send_direct_message",
                arguments: { userId: "U0BOB", text: "hi" },
              });

              child.stdout.write(
                `${JSON.stringify({
                  type: "item.started",
                  item: {
                    type: "mcp_tool_call",
                    server: CAPABILITY_BRIDGE_SERVER_NAME,
                    tool: "github_pr",
                  },
                })}\n`,
              );
              await client.callTool({
                name: "github_pr",
                arguments: { action: "list", repository: "work-org/repo" },
              });

              // Exceeds maxResearchCalls=1.
              await client.callTool({
                name: "github_pr",
                arguments: { action: "list", repository: "work-org/repo" },
              });
            } catch {
              // Bridge closed on budget abort.
            } finally {
              await client.close().catch(() => {});
            }
          })();
        });
        return child;
      }) as never,
    });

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

    try {
      const error = await queued
        .run(
          {
            conversationId: "C2:2",
            requesterId: "U2",
            prompt: "review",
            context: {
              sendDirectMessage: async ({ userId }) => ({
                recipientId: userId,
                recipientName: "Bob",
                channel: "D1",
                ts: "1",
              }),
            },
            budget: {
              maxToolCalls: 10,
              maxResearchCalls: 1,
              maxOutputCharacters: 1_000,
              wallTimeMs: 10_000,
            },
          },
          { onToolUse: (kind) => kinds.push(kind) },
        )
        .catch((caught: unknown) => caught);

      expect((error as AgentBudgetExceededError).reason).toBe("research_budget");
      expect(kinds).toEqual(["local", "research", "research"]);
      expect(githubCalls).toBe(1);

      for (let attempt = 0; attempt < 50 && queued.snapshot().active > 0; attempt++) {
        await Bun.sleep(5);
      }
      const turnsDir = join(backendServiceDir(home), "turns");
      expect(existsSync(turnsDir) ? readdirSync(turnsDir) : []).toEqual([]);
    } finally {
      queued.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
