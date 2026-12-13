import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  loadMcpConfig,
  MAX_MCP_TOKEN_FILE_BYTES,
  McpContextProvider,
  mcpSchemaSha256,
  readMcpTokenAsync,
} from "../src/mcp-context.ts";

function fixture() {
  const root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "work-agent-mcp-test-"));
  const workspace = join(root, "workspace");
  const secrets = join(root, "secrets");
  const globalDir = join(root, "global");
  const explicitDir = join(root, "explicit");
  mkdirSync(join(workspace, ".work-agent"), { recursive: true });
  mkdirSync(secrets);
  mkdirSync(globalDir);
  mkdirSync(explicitDir);
  const tokenFile = join(secrets, "token");
  writeFileSync(tokenFile, "test-token\n", { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  return {
    root,
    workspace,
    secrets,
    tokenFile,
    workspaceConfigPath: join(workspace, ".work-agent", "mcp.json"),
    globalConfigPath: join(globalDir, "mcp.json"),
    explicitConfigPath: join(explicitDir, "mcp.json"),
  };
}

function config(tokenFile: string) {
  return {
    version: 1,
    servers: {
      linear: {
        transport: "streamable-http",
        url: "https://mcp.linear.app/mcp/readonly",
        tokenFile,
        allowedTools: {
          search_issues: { localName: "linear_search" },
        },
      },
    },
  };
}

describe("MCP configuration", () => {
  test("ignores .work-agent/mcp.json inside WORK_AGENT_CWD and loads only operator-owned paths", () => {
    const paths = fixture();
    writeFileSync(paths.workspaceConfigPath, JSON.stringify(config(paths.tokenFile)));

    expect(loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toBeUndefined();

    writeFileSync(paths.globalConfigPath, JSON.stringify(config(paths.tokenFile)));
    const loadedGlobal = loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath);
    expect(loadedGlobal?.path).toBe(realpathSync(paths.globalConfigPath));
    expect(loadedGlobal?.config.servers.linear).toEqual({
      url: "https://mcp.linear.app/mcp/readonly",
      tokenFile: realpathSync(paths.tokenFile),
      allowedTools: {
        search_issues: { localName: "linear_search" },
      },
    });

    writeFileSync(paths.explicitConfigPath, JSON.stringify(config(paths.tokenFile)));
    const loadedExplicit = loadMcpConfig(
      paths.workspace,
      paths.explicitConfigPath,
      paths.globalConfigPath,
    );
    expect(loadedExplicit?.path).toBe(realpathSync(paths.explicitConfigPath));
  });

  test("rejects any WORK_AGENT_MCP_CONFIG_FILE path that resolves inside WORK_AGENT_CWD", () => {
    const paths = fixture();
    writeFileSync(paths.workspaceConfigPath, JSON.stringify(config(paths.tokenFile)));
    expect(() => loadMcpConfig(paths.workspace, paths.workspaceConfigPath)).toThrow(
      "outside WORK_AGENT_CWD",
    );

    const customConfig = join(paths.workspace, "mcp-config.json");
    writeFileSync(customConfig, JSON.stringify(config(paths.tokenFile)));
    expect(() => loadMcpConfig(paths.workspace, customConfig)).toThrow("outside WORK_AGENT_CWD");

    const symlinkConfig = join(paths.root, "symlink-mcp.json");
    symlinkSync(paths.workspaceConfigPath, symlinkConfig);
    expect(() => loadMcpConfig(paths.workspace, symlinkConfig)).toThrow("outside WORK_AGENT_CWD");
  });

  test("is optional by default and rejects executable transports and workspace tokens", () => {
    const paths = fixture();
    expect(loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toBeUndefined();

    writeFileSync(
      paths.globalConfigPath,
      JSON.stringify({
        ...config(paths.tokenFile),
        servers: {
          linear: { ...config(paths.tokenFile).servers.linear, transport: "stdio" },
        },
      }),
    );
    expect(() => loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toThrow(
      "only streamable-http",
    );

    const workspaceToken = join(paths.workspace, "token");
    writeFileSync(workspaceToken, "secret", { mode: 0o600 });
    writeFileSync(paths.globalConfigPath, JSON.stringify(config(workspaceToken)));
    expect(() => loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toThrow(
      "outside WORK_AGENT_CWD",
    );
  });

  test("rejects non-loopback plaintext endpoints and duplicate local names", () => {
    const paths = fixture();
    const value = config(paths.tokenFile);
    value.servers.linear.url = "http://example.com/mcp";
    writeFileSync(paths.globalConfigPath, JSON.stringify(value));
    expect(() => loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toThrow(
      "must use HTTPS",
    );

    writeFileSync(
      paths.globalConfigPath,
      JSON.stringify({
        version: 1,
        servers: {
          service: {
            url: "http://127.0.0.1:4312/mcp",
            allowedTools: {
              first: { localName: "same_name" },
              second: { localName: "same_name" },
            },
          },
        },
      }),
    );
    expect(() => loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toThrow(
      "Duplicate local MCP tool name",
    );
  });

  test("rejects token files with newlines, control characters, or oversized contents before outbound HTTP requests", async () => {
    const paths = fixture();
    const invalidTokens = [
      { name: "embedded-lf", content: "first-line\nsecond-line\n", error: "newlines or control" },
      { name: "embedded-cr", content: "token\rX-Evil: 1", error: "newlines or control" },
      { name: "control-char", content: "token\u0000suffix", error: "newlines or control" },
      {
        name: "oversized",
        content: "a".repeat(MAX_MCP_TOKEN_FILE_BYTES + 1),
        error: `exceeds ${MAX_MCP_TOKEN_FILE_BYTES} bytes`,
      },
    ];

    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return new Response("ok");
      },
    });

    try {
      for (const testCase of invalidTokens) {
        const badTokenFile = join(paths.secrets, testCase.name);
        writeFileSync(badTokenFile, testCase.content, { mode: 0o600 });
        writeFileSync(paths.globalConfigPath, JSON.stringify(config(badTokenFile)));
        expect(() => loadMcpConfig(paths.workspace, undefined, paths.globalConfigPath)).toThrow(
          testCase.error,
        );

        const provider = new McpContextProvider({
          version: 1,
          servers: {
            linear: {
              url: `http://127.0.0.1:${server.port}/mcp`,
              tokenFile: badTokenFile,
              allowedTools: { search_issues: { localName: "linear_search" } },
            },
          },
        });
        await expect(provider.catalog()).rejects.toThrow(testCase.error);
      }
      expect(requests).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("MCP context provider", () => {
  test("discovers only configured tools, reuses pooled sessions across calls, and closes on close()", async () => {
    const schema = {
      type: "object" as const,
      properties: { query: { type: "string" } },
      required: ["query"],
    };
    const closed: string[] = [];
    const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    let connectionNumber = 0;
    const provider = new McpContextProvider(
      {
        version: 1,
        servers: {
          linear: {
            url: "https://mcp.linear.app/mcp/readonly",
            allowedTools: {
              search_issues: {
                localName: "linear_search",
                schemaSha256: mcpSchemaSha256(schema),
              },
            },
          },
        },
      },
      {
        connect: async () => {
          const id = String(++connectionNumber);
          return {
            listTools: async () => ({
              tools: [
                { name: "search_issues", description: "Search issues", inputSchema: schema },
                {
                  name: "create_issue",
                  description: "Create an issue",
                  inputSchema: { type: "object" as const },
                },
              ],
            }),
            callTool: async (params) => {
              calls.push(params);
              return { content: [{ type: "text", text: "Issue ENG-123" }] };
            },
            close: async () => {
              closed.push(id);
            },
          };
        },
      },
    );

    const catalog = await provider.catalog();
    expect(
      catalog.map(({ localName, remoteName, description }) => ({
        localName,
        remoteName,
        description,
      })),
    ).toEqual([
      {
        localName: "linear_search",
        remoteName: "search_issues",
        description:
          "Read-only context from the configured linear MCP service. Call search_issues.",
      },
    ]);
    expect(connectionNumber).toBe(1);
    expect(closed).toEqual([]);

    await expect(provider.call("linear", "search_issues", { query: "timeout" })).resolves.toBe(
      "Issue ENG-123",
    );
    await expect(provider.call("linear", "search_issues", { query: "latency" })).resolves.toBe(
      "Issue ENG-123",
    );
    expect(connectionNumber).toBe(1);
    expect(calls).toEqual([
      { name: "search_issues", arguments: { query: "timeout" } },
      { name: "search_issues", arguments: { query: "latency" } },
    ]);
    expect(closed).toEqual([]);
    await expect(provider.call("linear", "create_issue", {})).rejects.toThrow("not allowed");

    await provider.close();
    await provider.close();
    expect(closed).toEqual(["1"]);
  });

  test("evicts idle pooled connections and reconnects cleanly on the next call", async () => {
    const closed: string[] = [];
    let connectionNumber = 0;
    const provider = new McpContextProvider(
      {
        version: 1,
        servers: {
          linear: {
            url: "https://mcp.linear.app/mcp/readonly",
            allowedTools: { search_issues: { localName: "linear_search" } },
          },
        },
      },
      {
        idleTimeoutMs: 25,
        connect: async () => {
          const id = String(++connectionNumber);
          return {
            listTools: async () => ({ tools: [] }),
            callTool: async () => ({ content: [{ type: "text", text: `conn-${id}` }] }),
            close: async () => {
              closed.push(id);
            },
          };
        },
      },
    );

    try {
      expect(await provider.call("linear", "search_issues", {})).toBe("conn-1");
      expect(await provider.call("linear", "search_issues", {})).toBe("conn-1");
      expect(closed).toEqual([]);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toEqual(["1"]);

      expect(await provider.call("linear", "search_issues", {})).toBe("conn-2");
      expect(connectionNumber).toBe(2);
    } finally {
      await provider.close();
    }
    expect(closed).toEqual(["1", "2"]);
  });

  test("recovers after stale sessions or broken connections without blindly retrying non-read-only calls", async () => {
    const schema = { type: "object" as const };
    const closed: string[] = [];
    let connectionNumber = 0;
    let latestConnection: { onclose?: () => void } | undefined;
    let failMode: "none" | "expired" | "broken" = "none";

    const provider = new McpContextProvider(
      {
        version: 1,
        servers: {
          linear: {
            url: "https://mcp.linear.app/mcp/readonly",
            allowedTools: {
              read_tool: { localName: "linear_read" },
              unknown_mutability: { localName: "linear_unknown" },
            },
          },
        },
      },
      {
        connect: async () => {
          const id = String(++connectionNumber);
          const connection = {
            onclose: undefined as (() => void) | undefined,
            listTools: async () => ({
              tools: [
                {
                  name: "read_tool",
                  inputSchema: schema,
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "unknown_mutability",
                  inputSchema: schema,
                },
              ],
            }),
            callTool: async (params: { name: string }) => {
              if (failMode === "expired") {
                failMode = "none";
                throw new StreamableHTTPError(404, "Session not found");
              }
              if (failMode === "broken") {
                failMode = "none";
                throw new Error("Connection closed");
              }
              return { content: [{ type: "text", text: `${params.name}@${id}` }] };
            },
            close: async () => {
              closed.push(id);
            },
          };
          latestConnection = connection;
          return connection;
        },
      },
    );

    try {
      await provider.catalog();
      expect(await provider.call("linear", "read_tool", {})).toBe("read_tool@1");

      // Expired MCP session (HTTP 404) reconnects once transparently even for unknown_mutability.
      failMode = "expired";
      expect(await provider.call("linear", "unknown_mutability", {})).toBe("unknown_mutability@2");
      expect(closed).toEqual(["1"]);

      // Mid-flight broken transport on a readOnlyHint=true tool reconnects once transparently.
      failMode = "broken";
      expect(await provider.call("linear", "read_tool", {})).toBe("read_tool@3");
      expect(closed).toEqual(["1", "2"]);

      // Mid-flight broken transport on a tool without readOnlyHint=true evicts without blindly retrying,
      // and the subsequent call recovers cleanly on a fresh session.
      failMode = "broken";
      await expect(provider.call("linear", "unknown_mutability", {})).rejects.toThrow(
        "Connection closed",
      );
      expect(closed).toEqual(["1", "2", "3"]);
      expect(await provider.call("linear", "unknown_mutability", {})).toBe("unknown_mutability@4");

      // Unexpected transport close while idle evicts the session before the next call.
      latestConnection!.onclose?.();
      expect(await provider.call("linear", "read_tool", {})).toBe("read_tool@5");
    } finally {
      await provider.close();
    }
    expect(closed).toEqual(["1", "2", "3", "5"]);
  });

  test("caches token file reads asynchronously and reloads when the token file changes", async () => {
    const paths = fixture();
    const cache = new Map();

    expect(await readMcpTokenAsync(paths.tokenFile, cache)).toBe("test-token");
    expect(cache.size).toBe(1);
    expect(await readMcpTokenAsync(paths.tokenFile, cache)).toBe("test-token");

    writeFileSync(paths.tokenFile, "rotated-longer-token\n", { mode: 0o600 });
    expect(await readMcpTokenAsync(paths.tokenFile, cache)).toBe("rotated-longer-token");

    writeFileSync(paths.tokenFile, "bad\ntoken\n", { mode: 0o600 });
    await expect(readMcpTokenAsync(paths.tokenFile, cache)).rejects.toThrow("newlines or control");
    expect(cache.size).toBe(0);
  });

  test("returns bounded full JSON to trusted service code without exposing it to the agent", async () => {
    const body = JSON.stringify({ id: "ENG-123", description: "x".repeat(60_000) });
    const provider = new McpContextProvider(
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
          listTools: async () => ({ tools: [] }),
          callTool: async () => ({ content: [{ type: "text", text: body }] }),
          close: async () => {},
        }),
      },
    );
    expect(
      (
        (await provider.callJson("linear", "get_issue", { id: "ENG-123" })) as {
          description: string;
        }
      ).description.length,
    ).toBe(60_000);
    expect(await provider.call("linear", "get_issue", { id: "ENG-123" })).toContain(
      "Output truncated",
    );
  });

  test("fails closed for destructive or changed allowed tools", async () => {
    const schema = { type: "object" as const };
    const makeProvider = (destructiveHint: boolean, schemaSha256?: string) =>
      new McpContextProvider(
        {
          version: 1,
          servers: {
            service: {
              url: "https://example.com/mcp",
              allowedTools: { lookup: { localName: "service_lookup", schemaSha256 } },
            },
          },
        },
        {
          connect: async () => ({
            listTools: async () => ({
              tools: [
                {
                  name: "lookup",
                  inputSchema: schema,
                  annotations: { destructiveHint },
                },
              ],
            }),
            callTool: async () => ({ content: [] }),
            close: async () => {},
          }),
        },
      );

    await expect(makeProvider(true).catalog()).rejects.toThrow("marked destructive");
    await expect(makeProvider(false, "0".repeat(64)).catalog()).rejects.toThrow("schema changed");
  });
});
