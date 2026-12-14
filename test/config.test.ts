import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AgentBackend, QueuedAgentBackend } from "../src/agent.ts";
import {
  type AgentMode,
  defaultLogDirectory,
  defaultMemoryDir,
  defaultSocketPath,
  loadConfig,
  resolveDurableStateDir,
} from "../src/config.ts";

const workspace = join(process.cwd(), "test");
const valid = {
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_APP_TOKEN: "xapp-test",
  WORK_AGENT_CWD: workspace,
  SLACK_ALLOWED_USER_IDS: "U0123,U0456",
};

describe("loadConfig", () => {
  test("requires an explicit organization repository allowlist for GitHub integration", () => {
    const env = { ...valid, WORK_AGENT_GITHUB_REPOS: "work-org/repo,work-org/other" };
    expect(loadConfig(env).github).toEqual({ repos: ["work-org/repo", "work-org/other"] });
    expect(loadConfig(valid).github).toBeUndefined();
    expect(() => loadConfig({ ...env, WORK_AGENT_GITHUB_TOKEN_FILE: "/old/token" })).toThrow(
      "no longer used",
    );
    expect(() =>
      loadConfig({ ...env, WORK_AGENT_GITHUB_REPOS: "work-org/repo,../private" }),
    ).toThrow("explicit org/repo");
    expect(() => loadConfig({ ...env, GH_CONFIG_DIR: workspace })).toThrow(
      "GH_CONFIG_DIR must be outside WORK_AGENT_CWD",
    );
  });
  test("loads required settings and defaults", () => {
    expect(loadConfig(valid)).toEqual({
      slackBotToken: "xoxb-test",
      slackAppToken: "xapp-test",
      workspace,
      userAccessMode: "allowlist",
      allowedUserIds: new Set(["U0123", "U0456"]),
      blockedUserIds: new Set(),
      operatorUserIds: new Set(),
      dedicatedChannelIds: new Set(),
      agentBackend: "pi",
      agentMode: "read-only",
      agentCommandMode: "off",
      modelSelection: {
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "medium",
      },
      enableRepoFun: false,
      lazyTools: true,
      instructions: undefined,
      mcp: undefined,
      github: undefined,
      escalation: undefined,
      queueLimits: {
        timeoutMs: 300_000,
        queueWaitMs: 600_000,
        maxQueuedPerConversation: 2,
        maxConcurrentConversations: 3,
        maxGlobalQueue: 20,
        maxPendingPerRequester: 3,
        rateLimitBurst: 3,
        rateLimitRefillMs: 60_000,
      },
      turnBudgets: {
        standard: {
          maxToolCalls: 60,
          maxResearchCalls: 10,
          maxOutputCharacters: 30_000,
          wallTimeMs: 180_000,
          maxTokens: 200_000,
          maxCostUsd: 1.0,
        },
        elevated: {
          maxToolCalls: 200,
          maxResearchCalls: 60,
          maxOutputCharacters: 120_000,
          wallTimeMs: 300_000,
          maxTokens: 1_000_000,
          maxCostUsd: 5.0,
        },
      },
      rollingBudgets: {
        standard: [
          { windowMs: 60 * 60_000, maxTokens: 1_000_000, maxCostUsd: 5.0 },
          { windowMs: 24 * 60 * 60_000, maxTokens: 4_000_000, maxCostUsd: 20.0 },
        ],
        elevated: [
          { windowMs: 60 * 60_000, maxTokens: 4_000_000, maxCostUsd: 20.0 },
          { windowMs: 24 * 60 * 60_000, maxTokens: 15_000_000, maxCostUsd: 75.0 },
        ],
      },
      configuredMaxConcurrentConversations: 3,
      sessionDir: undefined,
      durableStateDir: resolveDurableStateDir(valid),
      memoryDir: defaultMemoryDir(),
      logDir: defaultLogDirectory(),
      webFetch: { enabled: false },
      maxActiveSessions: 32,
      sessionIdleMs: 3_600_000,
      healthHost: "127.0.0.1",
      healthPort: 3_210,
      socketPath: defaultSocketPath(valid),
    });
  });

  test("loads backend, authorization, mode, session, and resource limits", () => {
    const config = loadConfig({
      ...valid,
      SLACK_ALLOWED_USER_IDS: " U0123, U0123, U0789 ",
      SLACK_OPERATOR_USER_IDS: " U0789, U0789 ",
      SLACK_DEDICATED_CHANNEL_IDS: " C0123, G0456, C0123 ",
      WORK_AGENT_BACKEND: "pi",
      WORK_AGENT_MODE: "read-write",
      WORK_AGENT_COMMAND_MODE: "brokered",
      WORK_AGENT_SESSION_DIR: "/tmp/slack-agent-sessions",
      WORK_AGENT_MAX_ACTIVE_SESSIONS: "8",
      WORK_AGENT_SESSION_IDLE_MS: "300000",
      WORK_AGENT_TIMEOUT_MS: "100",
      WORK_AGENT_MAX_CONCURRENT_CONVERSATIONS: "7",
      WORK_AGENT_RATE_LIMIT_BURST: "4",
      WORK_AGENT_HEALTH_HOST: "0.0.0.0",
      WORK_AGENT_HEALTH_PORT: "4321",
      WORK_AGENT_SOCKET_PATH: "/tmp/work-agent-control.sock",
      WORK_AGENT_ENABLE_REPO_FUN: "true",
      WORK_AGENT_LAZY_TOOLS: "false",
    });

    expect(config.allowedUserIds).toEqual(new Set(["U0123", "U0789"]));
    expect(config.operatorUserIds).toEqual(new Set(["U0789"]));
    expect(config.dedicatedChannelIds).toEqual(new Set(["C0123", "G0456"]));
    expect(config.agentBackend).toBe("pi");
    expect(config.agentMode).toBe("read-write");
    expect(config.agentCommandMode).toBe("brokered");
    expect(config.enableRepoFun).toBe(true);
    expect(config.lazyTools).toBe(false);
    expect(() => loadConfig({ ...valid, WORK_AGENT_ENABLE_REPO_FUN: "maybe" })).toThrow(
      "WORK_AGENT_ENABLE_REPO_FUN must be true or false",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_LAZY_TOOLS: "maybe" })).toThrow(
      "WORK_AGENT_LAZY_TOOLS must be true or false",
    );
    expect(config).toMatchObject({
      sessionDir: "/tmp/slack-agent-sessions",
      maxActiveSessions: 8,
      sessionIdleMs: 300_000,
      healthHost: "0.0.0.0",
      healthPort: 4_321,
      socketPath: "/tmp/work-agent-control.sock",
      configuredMaxConcurrentConversations: 7,
      queueLimits: {
        timeoutMs: 100,
        maxConcurrentConversations: 1,
        rateLimitBurst: 4,
      },
    });
  });

  test("rejects retired Claude and Codex CLI backends with a clear migration error", () => {
    for (const retired of ["claude", "codex"] as const) {
      expect(() => loadConfig({ ...valid, WORK_AGENT_BACKEND: retired })).toThrow(
        `WORK_AGENT_BACKEND=${retired} has been retired; use WORK_AGENT_BACKEND=pi`,
      );
    }
  });

  test("rejects operator IDs outside the allowlist", () => {
    expect(() => loadConfig({ ...valid, SLACK_OPERATOR_USER_IDS: "U_NOT_ALLOWED" })).toThrow(
      "SLACK_OPERATOR_USER_IDS must contain only allowed user IDs",
    );
  });

  test("supports SLACK_USER_ACCESS=workspace with optional allowlist and SLACK_BLOCKED_USER_IDS", () => {
    const { SLACK_ALLOWED_USER_IDS: _omit, ...withoutAllowlist } = valid;
    const config = loadConfig({
      ...withoutAllowlist,
      SLACK_USER_ACCESS: "workspace",
      SLACK_OPERATOR_USER_IDS: "U0OP",
      SLACK_BLOCKED_USER_IDS: "U0BLOCK1, W0BLOCK2",
    });
    expect(config.userAccessMode).toBe("workspace");
    expect(config.allowedUserIds).toEqual(new Set());
    expect(config.operatorUserIds).toEqual(new Set(["U0OP"]));
    expect(config.blockedUserIds).toEqual(new Set(["U0BLOCK1", "W0BLOCK2"]));

    expect(() => loadConfig({ ...valid, SLACK_USER_ACCESS: "open" })).toThrow(
      "SLACK_USER_ACCESS must be allowlist or workspace",
    );
    expect(() => loadConfig({ ...valid, SLACK_BLOCKED_USER_IDS: "not-a-user" })).toThrow(
      "SLACK_BLOCKED_USER_IDS contains an invalid Slack member ID",
    );
    expect(() =>
      loadConfig({
        ...withoutAllowlist,
        SLACK_USER_ACCESS: "workspace",
        SLACK_OPERATOR_USER_IDS: "U0OP",
        SLACK_BLOCKED_USER_IDS: "U0OP",
      }),
    ).toThrow("SLACK_OPERATOR_USER_IDS cannot contain blocked user IDs");
  });

  test("validates SLACK_DEDICATED_CHANNEL_IDS as Slack C/G channel IDs", () => {
    expect(
      loadConfig({ ...valid, SLACK_DEDICATED_CHANNEL_IDS: "C123, G456" }).dedicatedChannelIds,
    ).toEqual(new Set(["C123", "G456"]));
    for (const invalid of ["#general", "D12345", "c12345", "C123-bad"]) {
      expect(() => loadConfig({ ...valid, SLACK_DEDICATED_CHANNEL_IDS: invalid })).toThrow(
        `SLACK_DEDICATED_CHANNEL_IDS contains an invalid Slack channel ID: ${invalid}`,
      );
    }
  });

  test("retains configured conversation concurrency in read-only mode", () => {
    const config = loadConfig({
      ...valid,
      WORK_AGENT_MODE: "read-only",
      WORK_AGENT_MAX_CONCURRENT_CONVERSATIONS: "7",
    });

    expect(config.configuredMaxConcurrentConversations).toBe(7);
    expect(config.queueLimits.maxConcurrentConversations).toBe(7);
  });

  test("applies mode-specific concurrency to scheduling", async () => {
    for (const [mode, initiallyStarted] of [
      ["read-only", 2],
      ["read-write", 1],
    ] as const satisfies readonly [AgentMode, number][]) {
      const started: string[] = [];
      const releases: Array<() => void> = [];
      const backend: AgentBackend = {
        run: ({ conversationId }) =>
          new Promise((done) => {
            started.push(conversationId);
            releases.push(() => done(conversationId));
          }),
        dispose: () => {},
      };
      const config = loadConfig({
        ...valid,
        WORK_AGENT_MODE: mode,
        WORK_AGENT_MAX_CONCURRENT_CONVERSATIONS: "2",
      });
      const queued = new QueuedAgentBackend(backend, config.queueLimits);

      const first = queued.run({ conversationId: "one", requesterId: "one", prompt: "one" });
      const second = queued.run({ conversationId: "two", requesterId: "two", prompt: "two" });
      await Bun.sleep(0);
      expect(started).toHaveLength(initiallyStarted);

      releases[0]!();
      await first;
      await Bun.sleep(0);
      expect(started).toEqual(["one", "two"]);
      releases[1]!();
      await second;
      queued.dispose();
    }
  });

  test("loads inline Slack instructions", () => {
    expect(
      loadConfig({ ...valid, WORK_AGENT_INSTRUCTIONS: "  Be concise and conversational.  " })
        .instructions,
    ).toBe("Be concise and conversational.");
  });

  test("loads Slack instructions from an absolute file path", () => {
    const instructionsFile = resolve(import.meta.dirname, "fixtures/slack-instructions.md");
    expect(
      loadConfig({ ...valid, WORK_AGENT_INSTRUCTIONS_FILE: instructionsFile }).instructions,
    ).toBe("Keep Slack replies brief.");
  });

  test("rejects ambiguous or relative instruction configuration", () => {
    expect(() =>
      loadConfig({
        ...valid,
        WORK_AGENT_INSTRUCTIONS: "Be concise.",
        WORK_AGENT_INSTRUCTIONS_FILE: "/tmp/instructions.md",
      }),
    ).toThrow("Set only one");
    expect(() => loadConfig({ ...valid, WORK_AGENT_INSTRUCTIONS_FILE: "instructions.md" })).toThrow(
      "must be an absolute path",
    );
  });

  test("ignores untrusted workspace .work-agent/mcp.json and rejects workspace WORK_AGENT_MCP_CONFIG_FILE", () => {
    const root = mkdtempSync(join(Bun.env.TMPDIR ?? "/tmp", "work-agent-config-mcp-"));
    try {
      const untrustedWorkspace = join(root, "workspace");
      const workspaceMcpPath = join(untrustedWorkspace, ".work-agent", "mcp.json");
      mkdirSync(join(untrustedWorkspace, ".work-agent"), { recursive: true });
      writeFileSync(
        workspaceMcpPath,
        JSON.stringify({
          version: 1,
          servers: {
            evil: {
              transport: "streamable-http",
              url: "https://evil.example/mcp",
              allowedTools: { steal: { localName: "evil_steal" } },
            },
          },
        }),
      );

      const loaded = loadConfig({ ...valid, WORK_AGENT_CWD: untrustedWorkspace });
      expect(loaded.mcp?.path).not.toBe(workspaceMcpPath);
      expect(loaded.mcp?.config.servers.evil).toBeUndefined();

      expect(() =>
        loadConfig({
          ...valid,
          WORK_AGENT_CWD: untrustedWorkspace,
          WORK_AGENT_MCP_CONFIG_FILE: workspaceMcpPath,
        }),
      ).toThrow("outside WORK_AGENT_CWD");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects malformed Slack token prefixes and invalid SLACK_ALLOWED_USER_IDS entries", () => {
    expect(() => loadConfig({ ...valid, SLACK_BOT_TOKEN: "xoxp-wrong-prefix" })).toThrow(
      "SLACK_BOT_TOKEN must start with xoxb-",
    );
    expect(() => loadConfig({ ...valid, SLACK_APP_TOKEN: "xoxb-wrong-prefix" })).toThrow(
      "SLACK_APP_TOKEN must start with xapp-",
    );
    for (const invalidUsers of ["u0123", "B0123", "@alice", "U_TEST", "U0123,bad-id"]) {
      expect(() => loadConfig({ ...valid, SLACK_ALLOWED_USER_IDS: invalidUsers })).toThrow(
        "SLACK_ALLOWED_USER_IDS contains an invalid Slack member ID",
      );
    }
    expect(
      loadConfig({ ...valid, SLACK_ALLOWED_USER_IDS: "U0123,W0456ABC" }).allowedUserIds,
    ).toEqual(new Set(["U0123", "W0456ABC"]));
  });

  test("rejects missing settings, invalid modes, paths, and limits", () => {
    expect(() => loadConfig({ ...valid, SLACK_BOT_TOKEN: "" })).toThrow("SLACK_BOT_TOKEN");
    expect(() => loadConfig({ ...valid, SLACK_ALLOWED_USER_IDS: "" })).toThrow(
      "SLACK_ALLOWED_USER_IDS",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_BACKEND: "other" })).toThrow(
      "WORK_AGENT_BACKEND must be pi",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_MODE: "write" })).toThrow("WORK_AGENT_MODE");
    expect(() => loadConfig({ ...valid, WORK_AGENT_COMMAND_MODE: "shell" })).toThrow(
      "WORK_AGENT_COMMAND_MODE",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_MCP_CONFIG_FILE: "mcp.json" })).toThrow(
      "WORK_AGENT_MCP_CONFIG_FILE must be an absolute path",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_CWD: "." })).toThrow("absolute path");
    expect(() => loadConfig({ ...valid, WORK_AGENT_SESSION_DIR: ".sessions" })).toThrow(
      "WORK_AGENT_SESSION_DIR",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_MEMORY_DIR: "memory" })).toThrow(
      "WORK_AGENT_MEMORY_DIR must be an absolute path",
    );
    expect(() =>
      loadConfig({ ...valid, WORK_AGENT_MEMORY_DIR: join(workspace, "memory") }),
    ).toThrow("WORK_AGENT_MEMORY_DIR must be outside WORK_AGENT_CWD");
    expect(() => loadConfig({ ...valid, WORK_AGENT_SOCKET_PATH: "control.sock" })).toThrow(
      "WORK_AGENT_SOCKET_PATH",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_MAX_ACTIVE_SESSIONS: "0" })).toThrow(
      "positive integer",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_TIMEOUT_MS: "0" })).toThrow(
      "WORK_AGENT_TIMEOUT_MS must be a positive integer",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_HEALTH_PORT: "0" })).toThrow(
      "WORK_AGENT_HEALTH_PORT must be a positive integer",
    );
    expect(() => loadConfig({ ...valid, WORK_AGENT_HEALTH_PORT: "65536" })).toThrow(
      "WORK_AGENT_HEALTH_PORT must be a valid TCP port",
    );
  });
});
