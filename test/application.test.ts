import { describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AbuseGate } from "../src/abuse-gate.ts";
import type { QueueSnapshot } from "../src/agent.ts";
import { resolveServiceStatePaths, resolveStateDir, startApplication } from "../src/application.ts";
import type { AutomationService } from "../src/automations.ts";
import type { Config } from "../src/config.ts";
import type { StructuredLog } from "../src/log.ts";
import { McpContextProvider } from "../src/mcp-context.ts";
import type { ScheduleService } from "../src/schedules.ts";
import { SlackAuthenticationError } from "../src/slack.ts";

const queue: QueueSnapshot = {
  active: 0,
  queued: 0,
  limits: { max_concurrent: 3, max_queued: 20 },
  saturated: false,
  backend_available: true,
};

function config(): Config {
  return {
    slackBotToken: "xoxb-test",
    slackAppToken: "xapp-test",
    workspace: process.cwd(),
    allowedUserIds: new Set(["U_TEST"]),
    operatorUserIds: new Set(),
    agentBackend: "pi",
    agentMode: "read-only",
    agentCommandMode: "off",
    instructions: undefined,
    codexExecutable: undefined,
    codexHome: undefined,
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
    maxActiveSessions: 32,
    sessionIdleMs: 3_600_000,
    healthHost: "127.0.0.1",
    healthPort: 0,
    socketPath: join(tmpdir(), `slack-desk-application-${process.pid}`, "control.sock"),
  };
}

function backend() {
  return {
    run: mock(async () => "response"),
    handleCommand: mock(async () => "done"),
    cancelActive: mock(() => false),
    snapshot: mock(() => queue),
    dispose: mock(() => {}),
  };
}

describe("application startup", () => {
  test("shares one McpContextProvider across readiness, backend, and Linear automations and closes it on shutdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-desk-app-mcp-"));
    const socketPath = join(dir, "control.sock");
    let providersCreated = 0;
    let connects = 0;
    let listToolsCalls = 0;
    let closes = 0;
    let backendProvider: McpContextProvider | undefined;
    let automations: AutomationService | undefined;

    const mcpConfig: Config["mcp"] = {
      path: join(dir, "mcp.json"),
      config: {
        version: 1,
        servers: {
          linear: {
            url: "https://mcp.linear.app/mcp/readonly",
            allowedTools: {
              get_issue: { localName: "linear_get_issue" },
            },
          },
        },
      },
    };

    const createMcpProvider = (cfg: NonNullable<Config["mcp"]>["config"]) => {
      providersCreated++;
      return new McpContextProvider(cfg, {
        connect: async () => {
          connects++;
          return {
            listTools: async () => {
              listToolsCalls++;
              return {
                tools: [
                  {
                    name: "get_issue",
                    inputSchema: { type: "object" as const },
                    annotations: { readOnlyHint: true },
                  },
                ],
              };
            },
            callTool: async () => ({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    id: "ENG-42",
                    status: "In Progress",
                    statusType: "started",
                    url: "https://linear.app/issue/ENG-42",
                  }),
                },
              ],
            }),
            close: async () => {
              closes++;
            },
          };
        },
      });
    };

    try {
      const application = await startApplication(
        { ...config(), socketPath, mcp: mcpConfig },
        {
          piReady: async () => "Pi ready",
          createMcpProvider,
          createBackend: (_cfg, mcpProvider) => {
            backendProvider = mcpProvider;
            return backend();
          },
          createSlackAgent: (options) => {
            automations = options.automations;
            return { start: async () => {}, stop: async () => {} };
          },
          createLocalControl: () => ({ start: async () => {}, stop: async () => {} }),
        },
      );

      expect(providersCreated).toBe(1);
      expect(connects).toBe(1);
      expect(listToolsCalls).toBe(1);
      expect(backendProvider).toBeDefined();

      // Backend calling catalog() reuses the catalog already discovered during readiness.
      const catalog = await backendProvider!.catalog();
      expect(catalog).toHaveLength(1);
      expect(listToolsCalls).toBe(1);
      expect(connects).toBe(1);

      // Linear automation uses the same pooled provider session without opening a second connection.
      expect(automations).toBeDefined();
      await automations!.create(
        {
          source: { kind: "linear-issue", id: "ENG-42" },
          condition: { field: "status", equals: "Done" },
        },
        "U_TEST",
      );
      expect(connects).toBe(1);
      expect(closes).toBe(0);

      await application.stop();
      expect(closes).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("offers GitHub watches without Linear only when runtime lookup is configured", async () => {
    let seen: AutomationService | undefined;
    const setup = async (github?: Config["github"], githubReady = async () => "gh ready") =>
      startApplication(
        { ...config(), github },
        {
          piReady: async () => "Pi ready",
          githubReady,
          createBackend: () => backend(),
          createSlackAgent: ({ automations }) => {
            seen = automations;
            return { start: async () => {}, stop: async () => {} };
          },
          createLocalControl: () => ({ start: async () => {}, stop: async () => {} }),
        },
      );
    const off = await setup();
    expect(seen).toBeUndefined();
    await off.stop();
    const on = await setup({
      repos: ["work-org/project"],
    });
    expect(seen).toBeDefined();
    await expect(
      seen!.create(
        {
          source: { kind: "github-pr", id: "other/repo#42" },
          condition: { field: "merged", equals: "true" },
        },
        "U_TEST",
      ),
    ).rejects.toThrow("invalid source identifier");
    await on.stop();
    await expect(
      setup({ repos: ["work-org/project"] }, async () => {
        throw new Error("gh login is unavailable to the service");
      }),
    ).rejects.toThrow("gh login is unavailable to the service");
  });
  test("resolves all Linux durable state files outside XDG_RUNTIME_DIR", () => {
    const runtimeDir = "/run/user/1234";
    const expectedStateDir = join(homedir(), ".local", "state", "slack-desk-bot");
    expect(
      resolveStateDir(`${runtimeDir}/control.sock`, { XDG_RUNTIME_DIR: runtimeDir }, "linux"),
    ).toBe(expectedStateDir);
    expect(
      resolveStateDir(
        `${runtimeDir}/nested/control.sock`,
        { XDG_RUNTIME_DIR: runtimeDir },
        "linux",
      ),
    ).toBe(expectedStateDir);
    expect(
      resolveServiceStatePaths(
        `${runtimeDir}/control.sock`,
        { XDG_RUNTIME_DIR: runtimeDir },
        "linux",
      ),
    ).toEqual({
      abuseStatePath: join(expectedStateDir, "abuse-state.json"),
      schedulesPath: join(expectedStateDir, "schedules.json"),
      automationsPath: join(expectedStateDir, "automations.json"),
      denialStatePath: join(expectedStateDir, "slack-denials.json"),
      threadReplyStatePath: join(expectedStateDir, "slack-thread-replies.json"),
      catchUpStatePath: join(expectedStateDir, "slack-catch-up.json"),
    });
    expect(
      resolveStateDir("/var/lib/slack-desk/control.sock", { XDG_RUNTIME_DIR: runtimeDir }, "linux"),
    ).toBe("/var/lib/slack-desk");
    expect(
      resolveStateDir("/run/user/12345/control.sock", { XDG_RUNTIME_DIR: runtimeDir }, "linux"),
    ).toBe("/run/user/12345");
    expect(
      resolveStateDir(`${runtimeDir}/control.sock`, { XDG_RUNTIME_DIR: runtimeDir }, "darwin"),
    ).toBe(runtimeDir);
  });
  test("assembles startup, reports readiness, and shuts down gracefully", async () => {
    const agent = backend();
    const slackStop = mock(async () => {});
    const records: StructuredLog[] = [];
    const application = await startApplication(config(), {
      log: (record) => records.push(record),
      piReady: async () => "Pi model test/model is available",
      createBackend: () => agent,
      createSlackAgent: ({ health }) => ({
        start: mock(async () => {
          health.setSlackConnection("connected");
          health.recordSuccessfulSlackOperation();
        }),
        stop: slackStop,
      }),
    });

    expect(records).toEqual([
      {
        event: "startup",
        component: "application",
        outcome: "starting",
        backend: "pi",
        mode: "read-only",
        max_concurrent: 3,
        configured_max_concurrent: 3,
      },
    ]);

    const response = await fetch(`http://127.0.0.1:${application.healthPort}/readyz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ready" });

    const shutdownStages: string[] = [];
    await application.stop((stage) => shutdownStages.push(stage));
    await application.stop();
    expect(shutdownStages).toEqual(["health_server", "local_control", "slack", "backend"]);
    expect(slackStop).toHaveBeenCalledTimes(1);
    expect(agent.dispose).toHaveBeenCalledTimes(1);
  });

  test("wires the channel leave command to the Slack transport", async () => {
    const leaveChannel = mock(async (_channel: string) => {});
    let localLeave: ((channel: string) => Promise<void>) | undefined;
    const application = await startApplication(config(), {
      piReady: async () => "Pi ready",
      createBackend: () => backend(),
      createSlackAgent: () => ({ start: async () => {}, stop: async () => {}, leaveChannel }),
      createLocalControl: ({ leaveChannel }) => {
        localLeave = leaveChannel;
        return { start: async () => {}, stop: async () => {} };
      },
    });
    try {
      await localLeave!("C123");
      expect(leaveChannel).toHaveBeenCalledWith("C123");
    } finally {
      await application.stop();
    }
  });

  test("wires the local people lookup and shares a concurrent directory load", async () => {
    const loadUsers = mock(async () => [
      { id: "U0BOB", name: "Bob", handle: "bob", email: "bob@work.test" },
    ]);
    let lookup: ((query: string) => Promise<unknown>) | undefined;
    let backendDirectory: unknown;
    let slackDirectory: unknown;
    const application = await startApplication(config(), {
      piReady: async () => "Pi ready",
      createBackend: (_config, _mcpProvider, options) => {
        backendDirectory = options?.userDirectory;
        return backend();
      },
      createSlackAgent: ({ userDirectory }) => {
        slackDirectory = userDirectory;
        return { start: async () => {}, stop: async () => {} };
      },
      createLocalControl: ({ findPeople }) => {
        lookup = findPeople;
        return { start: async () => {}, stop: async () => {} };
      },
      loadUsers,
    });
    try {
      expect(lookup).toBeDefined();
      expect(backendDirectory).toBeDefined();
      expect(slackDirectory).toBe(backendDirectory);
      const [email, name] = await Promise.all([lookup!("bob@work.test"), lookup!("Bob")]);
      expect(email).toEqual([{ userId: "U0BOB", name: "Bob", handle: "bob", match: "email" }]);
      expect(name).toEqual([{ userId: "U0BOB", name: "Bob", handle: "bob", match: "handle" }]);
      expect(loadUsers).toHaveBeenCalledTimes(1);
      expect(
        (slackDirectory as { getCachedUser(id: string): unknown }).getCachedUser("U0BOB"),
      ).toMatchObject({ id: "U0BOB", name: "Bob" });
    } finally {
      await application.stop();
    }
  });

  test("reports the failing cleanup stage after finishing the remaining stages", async () => {
    const agent = backend();
    const slackStop = mock(async () => {});
    const application = await startApplication(config(), {
      piReady: async () => "Pi model test/model is available",
      createBackend: () => agent,
      createSlackAgent: () => ({ start: async () => {}, stop: slackStop }),
      createLocalControl: () => ({
        start: async () => {},
        stop: async () => {
          throw new Error("socket cleanup failed");
        },
      }),
    });

    const stages: string[] = [];
    await expect(application.stop((stage) => stages.push(stage))).rejects.toThrow(
      "socket cleanup failed",
    );
    expect(stages).toEqual(["health_server", "local_control", "slack", "backend", "local_control"]);
    expect(slackStop).toHaveBeenCalledTimes(1);
    expect(agent.dispose).toHaveBeenCalledTimes(1);
  });

  test("uses Codex readiness without checking Pi", async () => {
    const createBackend = mock(() => backend());
    const piReady = mock(async () => "Pi ready");
    const codexReady = mock(async () => "Codex ready");
    const application = await startApplication(
      { ...config(), agentBackend: "codex" },
      {
        piReady,
        codexReady,
        createBackend,
        createSlackAgent: () => ({ start: async () => {}, stop: async () => {} }),
      },
    );

    expect(codexReady).toHaveBeenCalledTimes(1);
    expect(piReady).not.toHaveBeenCalled();
    expect(createBackend).toHaveBeenCalledTimes(1);
    await application.stop();
  });

  test("uses Claude readiness without checking Pi or Codex", async () => {
    const createBackend = mock(() => backend());
    const piReady = mock(async () => "Pi ready");
    const codexReady = mock(async () => "Codex ready");
    const claudeReady = mock(async () => "Claude ready");
    const application = await startApplication(
      { ...config(), agentBackend: "claude" },
      {
        piReady,
        codexReady,
        claudeReady,
        createBackend,
        createSlackAgent: () => ({ start: async () => {}, stop: async () => {} }),
      },
    );

    expect(claudeReady).toHaveBeenCalledTimes(1);
    expect(piReady).not.toHaveBeenCalled();
    expect(codexReady).not.toHaveBeenCalled();
    await application.stop();
  });

  test("fails closed before creating runtime resources when SLACK_AGENT_CWD overlaps credentials or state", async () => {
    const root = mkdtempSync(join(tmpdir(), "slack-desk-app-isolation-"));
    const fakeHome = join(root, "home");
    const agentDirectory = join(root, "pi-agent");
    const safeWorkspace = join(root, "workspace");
    const codexDir = join(fakeHome, ".codex");
    const ghDir = join(fakeHome, ".config", "gh");
    const serviceEnvDir = join(fakeHome, ".config", "slack-desk-bot");
    for (const dir of [fakeHome, agentDirectory, safeWorkspace, codexDir, ghDir, serviceEnvDir]) {
      mkdirSync(dir, { recursive: true });
    }

    const cases: Array<[string, Partial<Config>]> = [
      ["the user home directory", { workspace: fakeHome }],
      ["the Codex credential directory", { workspace: codexDir }],
      [
        "the default GitHub CLI config directory",
        { workspace: ghDir, github: { repos: ["org/repo"] } },
      ],
      [
        "the local control socket directory",
        { workspace: safeWorkspace, socketPath: join(safeWorkspace, "run", "control.sock") },
      ],
      ["the service environment file", { workspace: serviceEnvDir }],
    ];

    try {
      for (const [label, overrides] of cases) {
        const piReady = mock(async () => "Pi ready");
        const createBackend = mock(() => backend());
        const createSlackAgent = mock(() => ({ start: async () => {}, stop: async () => {} }));
        await expect(
          startApplication(
            { ...config(), ...overrides },
            {
              homeDirectory: fakeHome,
              agentDirectory,
              environment: {},
              piReady,
              createBackend,
              createSlackAgent,
            },
          ),
        ).rejects.toThrow(`SLACK_AGENT_CWD contains ${label}`);
        expect(piReady).not.toHaveBeenCalled();
        expect(createBackend).not.toHaveBeenCalled();
        expect(createSlackAgent).not.toHaveBeenCalled();
      }

      // Default ~/.config/gh is only treated as a credential overlap when GitHub is enabled.
      const allowed = await startApplication(
        { ...config(), workspace: ghDir, github: undefined },
        {
          homeDirectory: fakeHome,
          agentDirectory,
          environment: {},
          piReady: async () => "Pi ready",
          createBackend: () => backend(),
          createSlackAgent: () => ({ start: async () => {}, stop: async () => {} }),
          createLocalControl: () => ({ start: async () => {}, stop: async () => {} }),
        },
      );
      await allowed.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails before creating runtime resources when Pi is not ready", async () => {
    const createBackend = mock(() => backend());
    const createSlackAgent = mock(() => ({ start: async () => {}, stop: async () => {} }));

    await expect(
      startApplication(config(), {
        piReady: async () => {
          throw new Error("No authenticated Pi model is available; run `pi` and /login");
        },
        createBackend,
        createSlackAgent,
      }),
    ).rejects.toThrow("No authenticated Pi model is available; run `pi` and /login");
    expect(createBackend).not.toHaveBeenCalled();
    expect(createSlackAgent).not.toHaveBeenCalled();
  });

  test("reports invalid Slack authentication without exposing credentials", async () => {
    const agent = backend();
    await expect(
      startApplication(config(), {
        piReady: async () => "Pi model test/model is available",
        createBackend: () => agent,
        createSlackAgent: () => ({
          start: async () => {
            throw new SlackAuthenticationError();
          },
          stop: async () => {},
        }),
      }),
    ).rejects.toThrow("verify SLACK_BOT_TOKEN");
    expect(agent.dispose).toHaveBeenCalledTimes(1);
  });

  test("reports an occupied health port before contacting Slack", async () => {
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen({ host: "127.0.0.1", port: 0 }, resolve);
    });
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP port");

    const agent = backend();
    const slackStart = mock(async () => {});
    try {
      await expect(
        startApplication(
          { ...config(), healthPort: address.port },
          {
            piReady: async () => "Pi model test/model is available",
            createBackend: () => agent,
            createSlackAgent: () => ({ start: slackStart, stop: async () => {} }),
          },
        ),
      ).rejects.toThrow(`Health port ${address.port} is unavailable`);
      expect(slackStart).not.toHaveBeenCalled();
      expect(agent.dispose).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        occupied.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("blocks scheduled DMs for removed or abuse-blocked creators while allowing local-operator", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-desk-app-schedules-"));
    const socketPath = join(dir, "control.sock");
    const past = "2020-01-01T00:00:00.000Z";
    writeFileSync(
      join(dir, "schedules.json"),
      JSON.stringify({
        version: 1,
        schedules: [
          {
            id: "removed",
            creatorId: "U_REMOVED",
            authorId: "U_REMOVED",
            userId: "U0BOB",
            text: "removed user msg",
            nextAt: past,
            status: "active",
          },
          {
            id: "blocked",
            creatorId: "U_BLOCKED",
            authorId: "U_BLOCKED",
            userId: "U0BOB",
            text: "blocked user msg",
            nextAt: past,
            status: "active",
          },
          {
            id: "operator",
            creatorId: "local-operator",
            authorId: "local-operator",
            userId: "U0BOB",
            text: "operator msg",
            nextAt: past,
            status: "active",
          },
        ],
      }),
    );
    writeFileSync(
      join(dir, "abuse-state.json"),
      JSON.stringify({
        version: 1,
        blocks: [{ userId: "U_BLOCKED", kind: "block", createdAt: 1_000 }],
        grants: [],
      }),
    );

    const sent: string[] = [];
    let schedules: ScheduleService | undefined;
    let abuse: AbuseGate | undefined;
    try {
      const application = await startApplication(
        {
          ...config(),
          socketPath,
          allowedUserIds: new Set(["U_TEST", "U_BLOCKED"]),
        },
        {
          piReady: async () => "Pi ready",
          createBackend: () => backend(),
          createSlackAgent: (options) => {
            schedules = options.schedules;
            abuse = options.abuse;
            return {
              start: async () => {},
              stop: async () => {},
              sendDirectMessage: async (message) => {
                sent.push(message.text);
                return {
                  channel: "D1",
                  recipientId: message.userId,
                  recipientName: "Bob",
                  ts: "1",
                };
              },
            };
          },
          createLocalControl: () => ({ start: async () => {}, stop: async () => {} }),
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      await application.stop();

      expect(abuse?.isBlocked("U_BLOCKED")).toBe(true);
      expect(sent).toEqual(["operator msg"]);
      const items = schedules!.list("local-operator", true);
      expect(items.find((item) => item.id === "removed")?.status).toBe("failed");
      expect(items.find((item) => item.id === "blocked")?.status).toBe("failed");
      expect(items.find((item) => item.id === "operator")?.status).toBe("completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
