import { describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../src/config.ts";
import {
  checkClaudeReadiness,
  checkCodexReadiness,
  isPortAvailable,
  probeRunningHealthServer,
  probeRunningLocalSocket,
  runDoctor,
} from "../src/doctor.ts";
import { HealthState, type ReadinessStatus, startHealthServer } from "../src/health.ts";
import { LOCAL_PROTOCOL_VERSION } from "../src/local-protocol.ts";
import { backendServiceDir } from "../src/seatbelt.ts";

const workspace = join(process.cwd(), "test");
const valid = {
  SLACK_BOT_TOKEN: "xoxb-test-secret",
  SLACK_APP_TOKEN: "xapp-test-secret",
  WORK_AGENT_CWD: workspace,
  WORK_AGENT_SESSION_DIR: join(tmpdir(), "work-agent-doctor-sessions"),
  SLACK_ALLOWED_USER_IDS: "U0123",
};

function dependencies() {
  return {
    slackAuth: mock(async () => ({ user_id: "U_BOT" })),
    slackCatchUpAccess: mock(async () => {}),
    portAvailable: mock(async () => true),
    runningHealthStatus: mock(async (): Promise<ReadinessStatus | undefined> => undefined),
    socketAvailable: mock(async () => true),
    runningLocalSocket: mock(async () => false),
    piReady: mock(async () => "Pi model test/model is available"),
    codexReady: mock(async () => "Codex CLI is ready"),
    claudeReady: mock(async () => "Claude Code is ready"),
  };
}

describe("runDoctor", () => {
  test("checks configuration, paths, port, Slack, and Pi readiness", async () => {
    const checks = dependencies();
    const result = await runDoctor(valid, checks);

    expect(result.ok).toBe(true);
    expect(result.diagnostics.map(({ status, check }) => [status, check])).toEqual(
      expect.arrayContaining([
        ["pass", "Configuration"],
        ["pass", "WORK_AGENT_CWD access"],
        ["pass", "Session storage"],
        ["pass", "Health port"],
        ["pass", "Local control socket"],
        ["pass", "Slack authentication"],
        ["pass", "Slack catch-up access"],
        ["pass", "Pi resources"],
        ["pass", "Pi readiness"],
      ]),
    );
    expect(checks.slackAuth).toHaveBeenCalledWith("xoxb-test-secret");
    expect(checks.slackCatchUpAccess).toHaveBeenCalledWith("xoxb-test-secret");
    expect(checks.portAvailable).toHaveBeenCalledWith(3210, "127.0.0.1");
    expect(checks.socketAvailable).toHaveBeenCalledTimes(1);
    expect(checks.piReady).toHaveBeenCalledWith(workspace);
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "Pi resources",
      message: `Agent directory: ${getAgentDir()}. User extensions, skills, and prompt templates are disabled; only mode-approved tools are allowed; brokered commands are off`,
    });
  });

  test("fails when the installed Slack app lacks catch-up permissions", async () => {
    const checks = dependencies();
    checks.slackCatchUpAccess.mockImplementationOnce(async () => {
      throw new Error("missing_scope");
    });

    const result = await runDoctor(valid, checks);

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual({
      status: "fail",
      check: "Slack catch-up access",
      message:
        "Slack conversation discovery failed; update the app from slack-app-manifest.yaml, reinstall it, and refresh SLACK_BOT_TOKEN",
    });
  });

  test("warns when the installed Slack app cannot attach full channel responses", async () => {
    const checks = dependencies();
    checks.slackAuth.mockImplementationOnce(async () => ({
      user_id: "U_BOT",
      response_metadata: { scopes: ["chat:write", "files:read"] },
    }));

    const result = await runDoctor(valid, checks);

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "warning",
      check: "Slack file uploads",
      message:
        "files:write is missing, so long channel replies cannot attach the full response; update the app from slack-app-manifest.yaml and reinstall it",
    });
  });

  test("fails when the workspace exposes a credential or service-state path", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-overlap-"));
    const workspace = join(root, "workspace");
    const agentDirectory = join(root, "pi", "agent");
    mkdirSync(workspace);
    mkdirSync(agentDirectory, { recursive: true });
    const cases: Array<[string, NodeJS.ProcessEnv]> = [
      ["the user home directory", { WORK_AGENT_CWD: homedir() }],
      ["the Pi agent directory", { WORK_AGENT_CWD: dirname(agentDirectory) }],
      [
        "WORK_AGENT_SESSION_DIR",
        { WORK_AGENT_CWD: workspace, WORK_AGENT_SESSION_DIR: join(workspace, "sessions") },
      ],
      [
        "WORK_AGENT_CODEX_HOME",
        { WORK_AGENT_CWD: workspace, WORK_AGENT_CODEX_HOME: join(workspace, "codex") },
      ],
      [
        "WORK_AGENT_CLAUDE_HOME",
        { WORK_AGENT_CWD: workspace, WORK_AGENT_CLAUDE_HOME: join(workspace, "claude") },
      ],
      [
        "the local control socket directory",
        {
          WORK_AGENT_CWD: workspace,
          WORK_AGENT_SOCKET_PATH: join(workspace, "run", "control.sock"),
        },
      ],
      ["the service environment file", { WORK_AGENT_CWD: join(homedir(), ".config") }],
    ];

    try {
      for (const [label, environment] of cases) {
        const result = await runDoctor(
          { ...valid, ...environment },
          { ...dependencies(), agentDirectory },
        );
        expect(result.ok, label).toBe(false);
        expect(result.diagnostics, label).toContainEqual({
          status: "fail",
          check: "Workspace credential isolation",
          message: expect.stringContaining(label),
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when a credential directory itself is the workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-credential-root-"));
    const fakeHome = join(root, "home");
    const credentialDirectories = [
      ["the Codex credential directory", join(fakeHome, ".codex")],
      ["the Claude credential directory", join(fakeHome, ".claude")],
      ["the default Pi agent directory", join(fakeHome, ".pi", "agent")],
      ["the macOS keychain directory", join(fakeHome, "Library", "Keychains")],
    ] as const;
    for (const [, path] of credentialDirectories) mkdirSync(path, { recursive: true });

    try {
      for (const [label, workspace] of credentialDirectories) {
        const result = await runDoctor(
          { ...valid, WORK_AGENT_CWD: workspace },
          { ...dependencies(), homeDirectory: fakeHome, agentDirectory: join(root, "agent") },
        );
        expect(result.ok, label).toBe(false);
        expect(result.diagnostics, label).toContainEqual({
          status: "fail",
          check: "Workspace credential isolation",
          message: expect.stringContaining(label),
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("checks default ~/.config/gh overlap when GitHub integration is enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-gh-"));
    const fakeHome = join(root, "home");
    const ghDir = join(fakeHome, ".config", "gh");
    mkdirSync(ghDir, { recursive: true });

    try {
      const enabled = await runDoctor(
        { ...valid, WORK_AGENT_CWD: ghDir, WORK_AGENT_GITHUB_REPOS: "work-org/repo" },
        {
          ...dependencies(),
          homeDirectory: fakeHome,
          agentDirectory: join(root, "agent"),
          githubReady: async () => "gh ready",
        },
      );
      expect(enabled.ok).toBe(false);
      expect(enabled.diagnostics).toContainEqual({
        status: "fail",
        check: "Workspace credential isolation",
        message: expect.stringContaining("GitHub CLI config directory"),
      });

      const disabled = await runDoctor(
        { ...valid, WORK_AGENT_CWD: ghDir },
        { ...dependencies(), homeDirectory: fakeHome, agentDirectory: join(root, "agent") },
      );
      expect(disabled.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("checks health port availability against config.healthHost", async () => {
    const checks = dependencies();
    checks.portAvailable.mockImplementation(async () => false);
    checks.runningHealthStatus.mockImplementation(async () => "ready");

    const result = await runDoctor(
      { ...valid, WORK_AGENT_HEALTH_HOST: "0.0.0.0", WORK_AGENT_HEALTH_PORT: "4321" },
      checks,
    );

    expect(result.ok).toBe(true);
    expect(checks.portAvailable).toHaveBeenCalledWith(4321, "0.0.0.0");
    expect(checks.runningHealthStatus).toHaveBeenCalledWith(4321, "0.0.0.0");

    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0 }, resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP port");
    try {
      expect(await isPortAvailable(address.port, "127.0.0.1")).toBe(false);
      expect(await isPortAvailable(0, "0.0.0.0")).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("passes only minimal runtime environments to CLI readiness children", async () => {
    const calls: Array<{ env?: NodeJS.ProcessEnv }> = [];
    const executeFile = mock(
      async (_file: string, _args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
        calls.push(options ?? {});
        return { stdout: "", stderr: "" };
      },
    );

    for (const backend of ["codex", "claude"] as const) {
      calls.length = 0;
      const home = join(tmpdir(), `work-agent-doctor-env-${backend}`);
      const config = loadConfig({
        ...valid,
        WORK_AGENT_BACKEND: backend,
        WORK_AGENT_CODEX_HOME: home,
        WORK_AGENT_CLAUDE_HOME: home,
        WORK_AGENT_CODEX_EXECUTABLE: "/usr/bin/true",
        WORK_AGENT_CLAUDE_EXECUTABLE: "/usr/bin/true",
      });
      if (backend === "codex") {
        await checkCodexReadiness(config, {
          executeFile: executeFile as never,
          platform: "darwin",
        });
      } else {
        await checkClaudeReadiness(config, {
          executeFile: executeFile as never,
          platform: "darwin",
        });
      }
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.env).toBeDefined();
        expect(Object.keys(call.env ?? {}).some((name) => name.startsWith("SLACK_"))).toBe(false);
      }
    }
  });

  test("reports prompt-prefix fallback when a CLI lacks system prompt support", async () => {
    const executeFile = mock(async () => ({ stdout: "", stderr: "" }));
    for (const backend of ["codex", "claude"] as const) {
      const home = join(tmpdir(), `work-agent-doctor-instructions-${backend}`);
      const config = loadConfig({
        ...valid,
        WORK_AGENT_BACKEND: backend,
        WORK_AGENT_INSTRUCTIONS: "Be concise.",
        WORK_AGENT_CODEX_HOME: home,
        WORK_AGENT_CLAUDE_HOME: home,
        WORK_AGENT_CODEX_EXECUTABLE: "/usr/bin/true",
        WORK_AGENT_CLAUDE_EXECUTABLE: "/usr/bin/true",
      });
      const message =
        backend === "codex"
          ? await checkCodexReadiness(config, {
              executeFile: executeFile as never,
              platform: "darwin",
            })
          : await checkClaudeReadiness(config, {
              executeFile: executeFile as never,
              platform: "darwin",
            });
      expect(message).toContain("instructions will be prefixed to prompts");
    }
  });

  test("runs only Codex readiness for the Codex backend", async () => {
    const checks = dependencies();
    const result = await runDoctor(
      {
        ...valid,
        WORK_AGENT_BACKEND: "codex",
        WORK_AGENT_CODEX_HOME: join(tmpdir(), "work-agent-doctor-codex"),
        WORK_AGENT_CODEX_EXECUTABLE: "/usr/bin/true",
      },
      checks,
    );

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "Codex readiness",
      message: "Codex CLI is ready",
    });
    expect(checks.codexReady).toHaveBeenCalledTimes(1);
    expect(checks.piReady).not.toHaveBeenCalled();
  });

  test("runs only Claude readiness for the Claude backend", async () => {
    const checks = dependencies();
    const result = await runDoctor(
      {
        ...valid,
        WORK_AGENT_BACKEND: "claude",
        WORK_AGENT_CLAUDE_HOME: join(tmpdir(), "work-agent-doctor-claude"),
        WORK_AGENT_CLAUDE_EXECUTABLE: "/usr/bin/true",
      },
      checks,
    );

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "Claude readiness",
      message: "Claude Code is ready",
    });
    expect(checks.claudeReady).toHaveBeenCalledTimes(1);
    expect(checks.codexReady).not.toHaveBeenCalled();
    expect(checks.piReady).not.toHaveBeenCalled();
  });

  test("names the backend's own storage setting when session storage fails", async () => {
    // A regular file blocks directory creation, so every backend's storage
    // check fails and must name its own setting.
    const blocked = join(mkdtempSync(join(tmpdir(), "work-agent-doctor-blocked-")), "file");
    writeFileSync(blocked, "");
    const unwritable = join(blocked, "sessions");
    for (const [environment, setting] of [
      [{ WORK_AGENT_SESSION_DIR: unwritable }, "WORK_AGENT_SESSION_DIR"],
      [
        {
          WORK_AGENT_BACKEND: "codex",
          WORK_AGENT_CODEX_HOME: unwritable,
          WORK_AGENT_CODEX_EXECUTABLE: "/usr/bin/true",
        },
        "WORK_AGENT_CODEX_HOME",
      ],
      [
        {
          WORK_AGENT_BACKEND: "claude",
          WORK_AGENT_CLAUDE_HOME: unwritable,
          WORK_AGENT_CLAUDE_EXECUTABLE: "/usr/bin/true",
        },
        "WORK_AGENT_CLAUDE_HOME",
      ],
    ] as Array<[Record<string, string>, string]>) {
      const result = await runDoctor({ ...valid, ...environment }, dependencies());
      const storage = result.diagnostics.find(({ check }) => check === "Session storage");
      expect(storage?.message).toContain(setting);
    }
  });

  test("fails when a CLI backend conversation store is unreadable", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-store-"));
    const home = join(root, "home");
    const serviceDir = backendServiceDir(home);
    mkdirSync(home, { recursive: true });
    mkdirSync(serviceDir, { recursive: true });
    try {
      writeFileSync(join(serviceDir, "conversations.json"), '{"version":1,"conversations":{"C1"');
      const result = await runDoctor(
        {
          ...valid,
          WORK_AGENT_BACKEND: "codex",
          WORK_AGENT_CODEX_HOME: home,
          WORK_AGENT_CODEX_EXECUTABLE: "/usr/bin/true",
        },
        dependencies(),
      );
      expect(result.ok).toBe(false);
      expect(
        result.diagnostics.some(
          ({ check, message }) =>
            check === "Session storage" && message.includes("conversation store"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses the same trimmed Slack token as production", async () => {
    const checks = dependencies();
    const result = await runDoctor({ ...valid, SLACK_BOT_TOKEN: "  xoxb-test-secret  " }, checks);

    expect(result.ok).toBe(true);
    expect(checks.slackAuth).toHaveBeenCalledWith("xoxb-test-secret");
  });

  test("reports every missing required setting without running external checks", async () => {
    const checks = dependencies();
    const result = await runDoctor({}, checks);

    expect(result.ok).toBe(false);
    expect(result.diagnostics.filter(({ status }) => status === "fail")).toHaveLength(4);
    expect(checks.slackAuth).not.toHaveBeenCalled();
    expect(checks.portAvailable).not.toHaveBeenCalled();
    expect(checks.socketAvailable).not.toHaveBeenCalled();
    expect(checks.piReady).not.toHaveBeenCalled();
  });

  test("reports invalid token prefixes and configuration paths without exposing tokens", async () => {
    const checks = dependencies();
    const result = await runDoctor(
      {
        ...valid,
        SLACK_BOT_TOKEN: "bot-super-secret",
        SLACK_APP_TOKEN: "app-super-secret",
        WORK_AGENT_CWD: ".",
      },
      checks,
    );

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "fail", check: "SLACK_BOT_TOKEN format" }),
        expect.objectContaining({ status: "fail", check: "SLACK_APP_TOKEN format" }),
        expect.objectContaining({ status: "fail", check: "Configuration" }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain("super-secret");
    expect(checks.slackAuth).not.toHaveBeenCalled();
  });

  test("turns Slack authentication failures into actionable sanitized diagnostics", async () => {
    const checks = dependencies();
    checks.slackAuth.mockImplementation(async () => {
      throw new Error("Slack rejected xoxb-test-secret");
    });
    const result = await runDoctor(valid, checks);
    const slack = result.diagnostics.find(({ check }) => check === "Slack authentication");

    expect(result.ok).toBe(false);
    expect(slack).toEqual({
      status: "fail",
      check: "Slack authentication",
      message: "Slack auth.test failed; verify SLACK_BOT_TOKEN and reinstall the app if needed",
    });
    expect(JSON.stringify(result)).not.toContain("xoxb-test-secret");
  });

  test("passes when health port and local control socket belong to a running Work Agent", async () => {
    const checks = dependencies();
    checks.portAvailable.mockImplementation(async () => false);
    checks.runningHealthStatus.mockImplementation(async () => "ready");
    checks.socketAvailable.mockImplementation(async () => false);
    checks.runningLocalSocket.mockImplementation(async () => true);

    const result = await runDoctor(valid, checks);

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "Health port",
      message: "Health port 3210 is in use by a running Work Agent (ready)",
    });
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "Local control socket",
      message: "Local control socket is in use by a running Work Agent",
    });
  });

  test("warns when a running Work Agent health server is not ready", async () => {
    const checks = dependencies();
    checks.portAvailable.mockImplementation(async () => false);
    checks.runningHealthStatus.mockImplementation(async () => "degraded");

    const result = await runDoctor(valid, checks);

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "warning",
      check: "Health port",
      message: "Health port 3210 is in use by a running Work Agent (degraded)",
    });
  });

  test("probes live health servers and rejects unrelated HTTP listeners", async () => {
    const state = new HealthState();
    state.setSlackConnection("connected");
    const healthServer = startHealthServer(0, { state });
    const unrelatedServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ status: "ready" }),
    });
    try {
      expect(await probeRunningHealthServer(healthServer.port!)).toBe("ready");
      state.setSlackConnection("reconnecting");
      expect(await probeRunningHealthServer(healthServer.port!)).toBe("degraded");
      expect(await probeRunningHealthServer(unrelatedServer.port!)).toBeUndefined();
    } finally {
      healthServer.stop(true);
      unrelatedServer.stop(true);
    }
  });

  test("probes live local control sockets and rejects non-protocol listeners or regular files", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-sock-"));
    const protocolSocket = join(root, "protocol.sock");
    const otherSocket = join(root, "other.sock");
    const regularFile = join(root, "file.sock");
    writeFileSync(regularFile, "");

    const protocolServer = createServer((socket) => {
      socket.once("data", (chunk) => {
        const request = JSON.parse(String(chunk).trim()) as { requestId: string };
        socket.write(
          `${JSON.stringify({
            v: LOCAL_PROTOCOL_VERSION,
            type: "response",
            requestId: request.requestId,
            ok: false,
            error: "Attach to a session first",
          })}\n`,
        );
      });
    });
    const otherServer = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      });
    });

    await Promise.all([
      new Promise<void>((resolve) => protocolServer.listen(protocolSocket, resolve)),
      new Promise<void>((resolve) => otherServer.listen(otherSocket, resolve)),
    ]);

    try {
      expect(await probeRunningLocalSocket(protocolSocket)).toBe(true);
      expect(await probeRunningLocalSocket(otherSocket)).toBe(false);
      expect(await probeRunningLocalSocket(regularFile)).toBe(false);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => protocolServer.close(() => resolve())),
        new Promise<void>((resolve) => otherServer.close(() => resolve())),
      ]);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports occupied health ports and unavailable Pi authentication", async () => {
    const checks = dependencies();
    checks.portAvailable.mockImplementation(async () => false);
    checks.piReady.mockImplementation(async () => {
      throw new Error("No authenticated Pi model is available; run `pi` and /login");
    });
    const result = await runDoctor(valid, checks);

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "fail", check: "Health port" }),
        expect.objectContaining({
          status: "fail",
          check: "Pi readiness",
          message: expect.stringContaining("/login"),
        }),
      ]),
    );
  });

  test("checks GitHub readiness and CLI MCP bridge flags for Claude and Codex", async () => {
    for (const backend of ["claude", "codex"] as const) {
      const checks = dependencies();
      const githubReady = mock(async () => "gh authenticated");
      const home = join(tmpdir(), `work-agent-doctor-bridge-${backend}`);
      const result = await runDoctor(
        {
          ...valid,
          WORK_AGENT_BACKEND: backend,
          WORK_AGENT_COMMAND_MODE: "brokered",
          WORK_AGENT_GITHUB_REPOS: "work-org/repo",
          WORK_AGENT_CLAUDE_HOME: home,
          WORK_AGENT_CODEX_HOME: home,
        },
        { ...checks, githubReady },
      );
      expect(result.ok).toBe(true);
      expect(githubReady).toHaveBeenCalledTimes(1);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          status: "pass",
          check: `${backend === "claude" ? "Claude" : "Codex"} readiness`,
          message: expect.stringContaining("gh authenticated"),
        }),
      );

      const oldCliConfig = loadConfig({
        ...valid,
        WORK_AGENT_BACKEND: backend,
        WORK_AGENT_COMMAND_MODE: "brokered",
        WORK_AGENT_CLAUDE_HOME: home,
        WORK_AGENT_CODEX_HOME: home,
        WORK_AGENT_CLAUDE_EXECUTABLE: "/usr/bin/true",
        WORK_AGENT_CODEX_EXECUTABLE: "/usr/bin/true",
      });
      const executeFile = mock(async () => ({ stdout: "", stderr: "" }));
      if (backend === "claude") {
        await expect(
          checkClaudeReadiness(oldCliConfig, {
            executeFile: executeFile as never,
            platform: "darwin",
          }),
        ).rejects.toThrow("--mcp-config");
      } else {
        await expect(
          checkCodexReadiness(oldCliConfig, {
            executeFile: executeFile as never,
            platform: "darwin",
          }),
        ).rejects.toThrow("--config/-c");
      }
    }
  });
});
