import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServiceEnv, parseEnvFile } from "../scripts/launch-agent.ts";
import { launchAgentPlist } from "../scripts/service.ts";
import { loadConfig } from "../src/config.ts";

async function yaml(path: string): Promise<Record<string, any>> {
  return Bun.YAML.parse(await readFile(path, "utf8")) as Record<string, any>;
}

describe("configuration documents", () => {
  test("CI runs macOS-sensitive and Seatbelt suites on macOS", async () => {
    const workflow = await yaml(".github/workflows/ci.yaml");
    expect(workflow.jobs?.seatbelt).toMatchObject({
      "runs-on": "macos-latest",
      steps: expect.arrayContaining([
        {
          run: [
            "bun test",
            "test/seatbelt.test.ts",
            "test/workspace-policy.test.ts",
            "test/sensitive-paths.test.ts",
            "test/codex-backend.test.ts",
            "test/claude-backend.test.ts",
            "test/brokered-commands.test.ts",
          ].join(" "),
        },
      ]),
    });
  });

  test("@slack/socket-mode patch remains necessary for WebSocket dispatcher socket capture on Bun", async () => {
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
      dependencies?: Record<string, string>;
      patchedDependencies?: Record<string, string>;
    };
    const patchPath = pkg.patchedDependencies?.["@slack/socket-mode@3.2.0"];
    expect(patchPath).toBe("patches/@slack%2Fsocket-mode@3.2.0.patch");
    expect(pkg.dependencies?.["undici-real"]).toBeDefined();
    expect(await Bun.file(patchPath!).exists()).toBe(true);

    const { createRequire } = await import("node:module");
    const { channel } = await import("node:diagnostics_channel");
    const req = createRequire(import.meta.url);

    async function probeWebSocketContract(modName: string) {
      const mod = req(modName) as any;
      let capturedSocket = false;
      let serverPingOk = false;
      let pongOk = false;
      let messageOk = false;
      let closeOk = false;

      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request, srv) {
          if (srv.upgrade(request)) return;
          return new Response("upgrade required", { status: 426 });
        },
        websocket: {
          open(socket) {
            socket.send("hello");
            socket.ping("server-ping");
          },
          message() {},
        },
      });

      const pingChannel = channel("undici:websocket:ping");
      const pongChannel = channel("undici:websocket:pong");
      let ws: any;
      const onPing = (msg: any) => {
        if (
          msg?.websocket === ws &&
          Buffer.isBuffer(msg?.payload) &&
          msg.payload.toString() === "server-ping"
        ) {
          serverPingOk = true;
        }
      };
      const onPong = (msg: any) => {
        if (
          msg?.websocket === ws &&
          Buffer.isBuffer(msg?.payload) &&
          msg.payload.toString() === "ping-check"
        ) {
          pongOk = true;
        }
      };
      pingChannel.subscribe(onPing);
      pongChannel.subscribe(onPong);

      try {
        const baseConnect = mod.buildConnector({ allowH2: false });
        const dispatcher = new mod.Agent({
          connect: (opts: any, cb: any) => {
            baseConnect(opts, (err: any, socket: any) => {
              capturedSocket = Boolean(socket && typeof socket.destroy === "function");
              cb(err, socket);
            });
          },
        });
        ws = new mod.WebSocket(`ws://127.0.0.1:${server.port}/`, { dispatcher });

        const messageReceived = new Promise<void>((resolve) => {
          ws.addEventListener("message", (event: any) => {
            messageOk = event instanceof mod.MessageEvent && event.data === "hello";
            resolve();
          });
        });
        const closeReceived = new Promise<void>((resolve) => {
          ws.addEventListener("close", (event: any) => {
            closeOk = event instanceof mod.CloseEvent;
            resolve();
          });
        });

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("open timeout")), 1500);
          ws.addEventListener("open", () => {
            clearTimeout(timer);
            resolve();
          });
          ws.addEventListener("error", (event: any) => {
            clearTimeout(timer);
            reject(event.error ?? new Error(event.message ?? "ws error"));
          });
        });

        await messageReceived;
        mod.ping(ws, Buffer.from("ping-check"));
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            clearInterval(poll);
            reject(new Error("ping/pong timeout"));
          }, 1000);
          const poll = setInterval(() => {
            if (serverPingOk && pongOk) {
              clearTimeout(timer);
              clearInterval(poll);
              resolve();
            }
          }, 10);
        });

        ws.close(1000);
        await Promise.race([closeReceived, new Promise((resolve) => setTimeout(resolve, 500))]);
        return { capturedSocket, serverPingOk, pongOk, messageOk, closeOk };
      } finally {
        pingChannel.unsubscribe(onPing);
        pongChannel.unsubscribe(onPong);
        server.stop(true);
      }
    }

    // undici-real satisfies SlackWebSocket's full contract including defaultSocket capture.
    expect(await probeWebSocketContract("undici-real")).toEqual({
      capturedSocket: true,
      serverPingOk: true,
      pongOk: true,
      messageOk: true,
      closeOk: true,
    });

    // Upstream removal condition: when Bun's built-in `undici` honors WebSocket `{ dispatcher }`
    // `Agent({ connect })` hooks (so `capturedSocket` becomes true), remove
    // `patches/@slack%2Fsocket-mode@3.2.0.patch` and the `undici-real` alias from package.json.
    const bunUndici = await probeWebSocketContract("undici");
    expect(bunUndici.capturedSocket).toBe(false);
  });

  test("container image is validated and published to GHCR", async () => {
    const workflow = await yaml(".github/workflows/container.yaml");
    expect(workflow.jobs?.image?.permissions).toMatchObject({
      contents: "read",
      packages: "write",
      attestations: "write",
      "id-token": "write",
    });
    const build = workflow.jobs?.image?.steps?.find(
      (step: Record<string, unknown>) => step.uses === "docker/build-push-action@v7",
    );
    expect(build?.with).toMatchObject({
      context: ".",
      push: "${{ github.event_name != 'pull_request' }}",
      provenance: "mode=max",
      sbom: true,
    });
    expect(build?.with?.platforms).toContain("linux/amd64,linux/arm64");

    const dockerfile = await readFile("Dockerfile", "utf8");
    expect(dockerfile).toContain("FROM oven/bun:1.4.5-slim");
    expect(dockerfile).toContain("bun install --frozen-lockfile --production");
    expect(dockerfile).toContain("ca-certificates git gh ripgrep fd-find");
    expect(dockerfile).toContain("ln -s /usr/bin/fdfind /usr/local/bin/fd");
    const userBunIndex = dockerfile.indexOf("USER bun");
    const importCheckIndex = dockerfile.indexOf("RUN bun -e \"await import('./src/index.ts')\"");
    expect(userBunIndex).toBeGreaterThan(-1);
    expect(importCheckIndex).toBeGreaterThan(userBunIndex);
    expect(dockerfile).toContain('CMD ["bun", "src/healthcheck.ts"]');
  });

  test("Compose keeps workspace, credentials, and state in separate mounts", async () => {
    const compose = await yaml("compose.yaml");
    const agent = compose.services?.agent;
    expect(agent).toMatchObject({
      image: "${SLACK_DESK_IMAGE:-ghcr.io/brettinternet/slack-desk-bot:main}",
      init: true,
      stop_grace_period: "20s",
      cap_drop: ["ALL"],
      security_opt: ["no-new-privileges:true"],
    });
    expect(agent.environment).toMatchObject({
      SLACK_AGENT_BACKEND: "pi",
      SLACK_AGENT_CWD: "/workspace",
      PI_CODING_AGENT_DIR: "/config/pi-agent",
      SLACK_AGENT_SESSION_DIR: "/var/lib/slack-desk/sessions",
      SLACK_AGENT_INSTRUCTIONS: "${SLACK_AGENT_INSTRUCTIONS:-}",
      SLACK_AGENT_INSTRUCTIONS_FILE: "${SLACK_AGENT_INSTRUCTIONS_FILE:-}",
      SLACK_AGENT_MAX_ACTIVE_SESSIONS: "${SLACK_AGENT_MAX_ACTIVE_SESSIONS:-}",
      SLACK_AGENT_SESSION_IDLE_MS: "${SLACK_AGENT_SESSION_IDLE_MS:-}",
      SLACK_AGENT_TIMEOUT_MS: "${SLACK_AGENT_TIMEOUT_MS:-}",
      SLACK_AGENT_QUEUE_WAIT_MS: "${SLACK_AGENT_QUEUE_WAIT_MS:-}",
      SLACK_AGENT_MAX_QUEUE_PER_CONVERSATION: "${SLACK_AGENT_MAX_QUEUE_PER_CONVERSATION:-}",
      SLACK_AGENT_MAX_CONCURRENT_CONVERSATIONS: "${SLACK_AGENT_MAX_CONCURRENT_CONVERSATIONS:-}",
      SLACK_AGENT_MAX_GLOBAL_QUEUE: "${SLACK_AGENT_MAX_GLOBAL_QUEUE:-}",
      SLACK_AGENT_MAX_PENDING_PER_USER: "${SLACK_AGENT_MAX_PENDING_PER_USER:-}",
      SLACK_AGENT_RATE_LIMIT_BURST: "${SLACK_AGENT_RATE_LIMIT_BURST:-}",
      SLACK_AGENT_RATE_LIMIT_REFILL_MS: "${SLACK_AGENT_RATE_LIMIT_REFILL_MS:-}",
    });

    const requiredValues: Record<string, string> = {
      SLACK_BOT_TOKEN: "xoxb-example",
      SLACK_APP_TOKEN: "xapp-example",
      SLACK_ALLOWED_USER_IDS: "U01234567",
    };
    const resolvedEnv: NodeJS.ProcessEnv = {};
    for (const [key, rawValue] of Object.entries(agent.environment as Record<string, unknown>)) {
      const text = String(rawValue);
      const match = text.match(/^\$\{([A-Z0-9_]+)(?::([?-])(.*))?\}$/);
      if (!match) {
        resolvedEnv[key] = text;
        continue;
      }
      const [, name, operator, fallback = ""] = match;
      if (operator === "?") {
        resolvedEnv[key] = requiredValues[name!];
      } else {
        resolvedEnv[key] = fallback;
      }
    }
    resolvedEnv.SLACK_AGENT_CWD = process.cwd();
    const config = loadConfig(resolvedEnv);
    expect(config.instructions).toBeUndefined();
    expect(config.queueLimits.timeoutMs).toBe(300_000);

    expect(agent.volumes).toHaveLength(3);
    expect(agent.volumes[1]).not.toHaveProperty("read_only");
  });

  test("Slack manifest enables the required Socket Mode events and scopes", async () => {
    const manifest = await yaml("slack-app-manifest.yaml");
    expect(manifest.features?.app_home).toEqual({
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });
    expect(manifest.settings?.socket_mode_enabled).toBe(true);
    expect(manifest.settings?.event_subscriptions?.bot_events).toEqual([
      "app_mention",
      "message.channels",
      "message.groups",
      "message.im",
    ]);
    expect(manifest.oauth_config?.scopes?.bot).toEqual(
      expect.arrayContaining([
        "app_mentions:read",
        "channels:history",
        "channels:manage",
        "chat:write",
        "emoji:read",
        "files:read",
        "files:write",
        "groups:history",
        "groups:write",
        "im:history",
        "reactions:write",
      ]),
    );
  });

  test("Hum uses the production command, readiness probe, and restart policy", async () => {
    const manifest = await yaml("hum.yaml");
    expect(manifest).toMatchObject({
      version: 1,
      processes: {
        agent: {
          argv: ["bun", "run", "start"],
          ready: { exec: ["bun", "src/healthcheck.ts"] },
          restart: "on-failure",
        },
      },
    });
  });

  test("macOS service definition starts Hum without a login shell or embedded secrets", () => {
    const plist = launchAgentPlist(
      "/Users/example/Slack Desk Bot",
      "/Users/example/.local/bin/mise",
      "/Users/example/.config/slack-desk-bot/service.env",
      "/Users/example/Library/Logs/SlackDeskBot",
    );
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("<string>/Users/example/.local/bin/mise</string>");
    expect(plist).toContain("scripts/launch-agent.ts");
    expect(plist).toContain("service.env");
    expect(plist).toContain(
      "<key>StandardOutPath</key><string>/Users/example/Library/Logs/SlackDeskBot/launchd.out.log</string>",
    );
    expect(plist).toContain(
      "<key>StandardErrorPath</key><string>/Users/example/Library/Logs/SlackDeskBot/launchd.err.log</string>",
    );
    expect(plist).not.toContain("/bin/zsh");
    expect(plist).not.toContain("-lc");
    expect(plist).not.toContain("source ");
    expect(plist).not.toContain("xoxb-");
  });

  test("LaunchAgent env loader loads shell metacharacters literally without evaluation", async () => {
    const root = mkdtempSync(join(tmpdir(), "slack-desk-launch-env-"));
    const marker = join(root, "should-not-exist");
    const envFile = join(root, "service.env");
    const rawInstructions = `Use $(touch ${marker}) and \`touch ${marker}\`; keep $HOME literal`;

    try {
      writeFileSync(
        envFile,
        [
          "# Service configuration",
          "",
          "SLACK_BOT_TOKEN=xoxb-test",
          "export SLACK_APP_TOKEN='xapp-test'",
          `SLACK_AGENT_INSTRUCTIONS=${rawInstructions}`,
          `QUOTED_DOUBLE="literal $(id) and \`uname\` and $HOME\\nline2"`,
          `QUOTED_SINGLE='literal $(id) and \`uname\` and $HOME'`,
        ].join("\n"),
      );

      const loaded = await loadServiceEnv(envFile, { EXISTING: "keep" });
      expect(loaded.EXISTING).toBe("keep");
      expect(loaded.SLACK_BOT_TOKEN).toBe("xoxb-test");
      expect(loaded.SLACK_APP_TOKEN).toBe("xapp-test");
      expect(loaded.SLACK_AGENT_INSTRUCTIONS).toBe(rawInstructions);
      expect(loaded.QUOTED_DOUBLE).toBe("literal $(id) and `uname` and $HOME\nline2");
      expect(loaded.QUOTED_SINGLE).toBe("literal $(id) and `uname` and $HOME");
      expect(await Bun.file(marker).exists()).toBe(false);

      expect(() => parseEnvFile("BAD LINE WITHOUT EQUALS")).toThrow("Invalid entry on line 1");
      expect(() => parseEnvFile('SECRET="unterminated-secret')).toThrow(
        "Unterminated double quote",
      );
      expect(() => parseEnvFile('SECRET="unterminated-secret')).not.toThrow("unterminated-secret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("example environment contains every production requirement and remains loadable", async () => {
    const contents = await readFile(".env.example", "utf8");
    const names = new Set(
      contents
        .split("\n")
        .map((line) => line.match(/^(?:# )?([A-Z][A-Z0-9_]*)=/)?.[1])
        .filter((name): name is string => Boolean(name)),
    );
    const configSource = await readFile("src/config.ts", "utf8");
    const productionNames = new Set(configSource.match(/SLACK_[A-Z0-9_]+/g) ?? []);
    expect([...productionNames].filter((name) => !names.has(name))).toEqual([]);

    for (const required of [
      "SLACK_BOT_TOKEN",
      "SLACK_APP_TOKEN",
      "SLACK_AGENT_CWD",
      "SLACK_ALLOWED_USER_IDS",
    ]) {
      expect(names.has(required)).toBe(true);
    }

    expect(() =>
      loadConfig({
        SLACK_BOT_TOKEN: "xoxb-example",
        SLACK_APP_TOKEN: "xapp-example",
        SLACK_AGENT_CWD: process.cwd(),
        SLACK_ALLOWED_USER_IDS: "U01234567",
      }),
    ).not.toThrow();
  });
});
