import { describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPortAvailable,
  probeRunningHealthServer,
  probeRunningLocalSocket,
  runDoctor,
} from "../src/doctor.ts";
import { PI_RESOURCE_POLICY_DESCRIPTION } from "../src/durable-backend.ts";
import { HealthState, type ReadinessStatus, startHealthServer } from "../src/health.ts";
import { LOCAL_PROTOCOL_VERSION } from "../src/local-protocol.ts";
import { LATEST_APP_SCHEMA_VERSION, openAppDatabase } from "../src/storage/app-db.ts";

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
    slackMemberChannels: mock(async () => new Set<string>()),
    portAvailable: mock(async () => true),
    runningHealthStatus: mock(async (): Promise<ReadinessStatus | undefined> => undefined),
    socketAvailable: mock(async () => true),
    runningLocalSocket: mock(async () => false),
    piReady: mock(async () => "Pi model test/model is available"),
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
      message: `State directory: ${valid.WORK_AGENT_SESSION_DIR}. ${PI_RESOURCE_POLICY_DESCRIPTION}; brokered commands are off; lazy tool groups are enabled`,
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
    mkdirSync(workspace);
    const cases: Array<[string, NodeJS.ProcessEnv]> = [
      ["the user home directory", { WORK_AGENT_CWD: homedir() }],
      [
        "WORK_AGENT_SESSION_DIR",
        { WORK_AGENT_CWD: workspace, WORK_AGENT_SESSION_DIR: join(workspace, "sessions") },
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
        const result = await runDoctor({ ...valid, ...environment }, dependencies());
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
          { ...dependencies(), homeDirectory: fakeHome },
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
        { ...dependencies(), homeDirectory: fakeHome },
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

  test("rejects legacy WORK_AGENT_BACKEND=claude|codex with a clear migration error", async () => {
    for (const retired of ["claude", "codex"] as const) {
      const checks = dependencies();
      const result = await runDoctor({ ...valid, WORK_AGENT_BACKEND: retired }, checks);

      expect(result.ok).toBe(false);
      expect(result.diagnostics).toContainEqual({
        status: "fail",
        check: "Configuration",
        message: expect.stringContaining(
          `WORK_AGENT_BACKEND=${retired} has been retired; use WORK_AGENT_BACKEND=pi`,
        ),
      });
      expect(checks.piReady).not.toHaveBeenCalled();
    }
  });

  test("names WORK_AGENT_SESSION_DIR when session storage fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-blocked-"));
    const blocked = join(root, "file");
    writeFileSync(blocked, "");
    const unwritable = join(blocked, "sessions");
    try {
      const result = await runDoctor(
        { ...valid, WORK_AGENT_SESSION_DIR: unwritable },
        dependencies(),
      );
      const storage = result.diagnostics.find(({ check }) => check === "Session storage");
      expect(storage?.status).toBe("fail");
      expect(storage?.message).toContain("WORK_AGENT_SESSION_DIR");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails when WORK_AGENT_SESSION_DIR is a symlink", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-doctor-store-"));
    const realDir = join(root, "real");
    const linkDir = join(root, "link");
    mkdirSync(realDir, { recursive: true });
    const { symlinkSync } = await import("node:fs");
    symlinkSync(realDir, linkDir);
    try {
      const result = await runDoctor(
        {
          ...valid,
          WORK_AGENT_SESSION_DIR: linkDir,
        },
        dependencies(),
      );
      expect(result.ok).toBe(false);
      expect(
        result.diagnostics.some(
          ({ check, status }) => check === "Session storage" && status === "fail",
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

  test("checks GitHub readiness alongside Pi readiness when GitHub is configured", async () => {
    const checks = dependencies();
    const githubReady = mock(async () => "gh authenticated");
    const result = await runDoctor(
      {
        ...valid,
        WORK_AGENT_COMMAND_MODE: "brokered",
        WORK_AGENT_GITHUB_REPOS: "work-org/repo",
      },
      { ...checks, githubReady },
    );
    expect(result.ok).toBe(true);
    expect(githubReady).toHaveBeenCalledTimes(1);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        status: "pass",
        check: "Pi readiness",
        message: expect.stringContaining("gh authenticated"),
      }),
    );
  });

  test("validates app.sqlite integrity, schema version, required tables, and permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "work-agent-doctor-app-db-"));
    try {
      const env = { ...valid, WORK_AGENT_SESSION_DIR: dir };
      const checks = dependencies();

      // 1. Healthy initialized app.sqlite
      const db = openAppDatabase(join(dir, "app.sqlite"));
      db.close();
      const healthy = await runDoctor(env, checks);
      expect(healthy.ok).toBe(true);
      expect(healthy.diagnostics).toContainEqual(
        expect.objectContaining({
          status: "pass",
          check: "App database",
          message: `app.sqlite is healthy (schema v${LATEST_APP_SCHEMA_VERSION})`,
        }),
      );

      // 2. Unsupported future schema version fails closed
      const future = openAppDatabase(join(dir, "app.sqlite"));
      future.exec("PRAGMA user_version = 99");
      future.close();
      const futureResult = await runDoctor(env, checks);
      expect(futureResult.ok).toBe(false);
      expect(futureResult.diagnostics).toContainEqual(
        expect.objectContaining({
          status: "fail",
          check: "App database",
          message: expect.stringContaining("newer than supported"),
        }),
      );

      // 3. Loose file permissions fail closed
      chmodSync(join(dir, "app.sqlite"), 0o644);
      const permResult = await runDoctor(env, checks);
      expect(permResult.ok).toBe(false);
      expect(permResult.diagnostics).toContainEqual(
        expect.objectContaining({
          status: "fail",
          check: "App database",
          message: expect.stringContaining("owner-only"),
        }),
      );

      // 4. Corrupt non-SQLite file fails closed
      chmodSync(join(dir, "app.sqlite"), 0o600);
      writeFileSync(join(dir, "app.sqlite"), "not a valid sqlite db");
      const corruptResult = await runDoctor(env, checks);
      expect(corruptResult.ok).toBe(false);
      expect(corruptResult.diagnostics).toContainEqual(
        expect.objectContaining({
          status: "fail",
          check: "App database",
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifies bot membership for configured SLACK_DEDICATED_CHANNEL_IDS", async () => {
    const checks = dependencies();
    checks.slackMemberChannels.mockImplementationOnce(async () => new Set(["C0123", "G0456"]));
    const passResult = await runDoctor(
      { ...valid, SLACK_DEDICATED_CHANNEL_IDS: "C0123,G0456" },
      checks,
    );
    expect(passResult.ok).toBe(true);
    expect(passResult.diagnostics).toContainEqual({
      status: "pass",
      check: "Dedicated Slack channels",
      message: "Bot is a member of all 2 configured dedicated channel(s)",
    });

    checks.slackMemberChannels.mockImplementationOnce(async () => new Set(["C0123"]));
    const missingResult = await runDoctor(
      { ...valid, SLACK_DEDICATED_CHANNEL_IDS: "C0123,G0456" },
      checks,
    );
    expect(missingResult.ok).toBe(false);
    expect(missingResult.diagnostics).toContainEqual({
      status: "fail",
      check: "Dedicated Slack channels",
      message:
        "Bot is not a member of dedicated channel(s): G0456; invite the bot or update SLACK_DEDICATED_CHANNEL_IDS",
    });
  });

  test("passes without SLACK_ALLOWED_USER_IDS when SLACK_USER_ACCESS=workspace", async () => {
    const { SLACK_ALLOWED_USER_IDS: _omit, ...withoutAllowlist } = valid;
    const result = await runDoctor(
      {
        ...withoutAllowlist,
        SLACK_USER_ACCESS: "workspace",
        SLACK_BLOCKED_USER_IDS: "U0BLOCK",
      },
      dependencies(),
    );
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "SLACK_USER_ACCESS",
      message:
        "Workspace member access enabled (guests/external users rejected, 1 blocked user(s))",
    });
  });
});
