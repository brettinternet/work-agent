import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { startApplication } from "../src/application.ts";
import { loadConfig } from "../src/config.ts";
import { runDoctor } from "../src/doctor.ts";
import { DurableAgentBackend } from "../src/durable-backend.ts";
import {
  CategoryRateLimiter,
  checkInboxReadiness,
  checkTellReadiness,
  deriveIdempotencyKey,
  ESCALATE_TO_OPERATOR_TOOL,
  INBOX_MAX_BODY_BYTES,
  InboxTransport,
  OperatorNotifier,
  operatorEscalationTool,
  redactSecrets,
  TELL_MAX_BODY_CHARS,
  TELL_MAX_TITLE_CHARS,
  TELL_TIMEOUT_MS,
  type TellExecOptions,
  TellTransport,
  validateInboxTokenFile,
  validateInboxUrl,
} from "../src/escalation.ts";
import { buildSlackRequestContext } from "../src/slack-transport.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "work-agent-escalation-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTokenFile(dir: string, token = "inbox-secret-token-0123456789abcdef", mode = 0o600) {
  const path = join(dir, "inbox.token");
  writeFileSync(path, `${token}\n`, { mode });
  chmodSync(path, mode);
  return path;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TellTransport", () => {
  test("sends bounded notifications via argv-only exec with stdin payload and sanitized env", async () => {
    const calls: Array<{ argv: readonly string[]; options: TellExecOptions }> = [];
    const transport = new TellTransport(
      { enabled: true, defaultLevel: "normal" },
      {
        runner: async (argv, options) => {
          calls.push({ argv, options });
          return { exitCode: 0 };
        },
        environment: {
          PATH: "/usr/bin:/bin",
          HOME: "/Users/operator",
          SLACK_BOT_TOKEN: "xoxb-should-not-leak",
          SLACK_APP_TOKEN: "xapp-should-not-leak",
        },
      },
    );

    const longTitle = `Alert ${"T".repeat(150)}`;
    const longBody = `Body ${"B".repeat(1500)}`;
    const outcome = await transport.send({
      title: longTitle,
      body: longBody,
      level: "high",
    });

    expect(outcome).toEqual({ delivered: true });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.argv[0]).toBe("tell");
    expect(call.argv[1]).toBe("notify");
    expect(call.argv[2]).toBe("--level");
    expect(call.argv[3]).toBe("high");
    expect(call.argv[4]).toBe("--title");
    expect(call.argv[5]!.length).toBeLessThanOrEqual(TELL_MAX_TITLE_CHARS);
    expect(call.argv[6]).toBe("-");
    expect(call.options.stdin.length).toBeLessThanOrEqual(TELL_MAX_BODY_CHARS);
    expect(call.options.timeoutMs).toBe(TELL_TIMEOUT_MS);
    expect(call.options.env.PATH).toBe("/usr/bin:/bin");
    expect(call.options.env.SLACK_BOT_TOKEN).toBeUndefined();
    expect(call.options.env.SLACK_APP_TOKEN).toBeUndefined();
  });

  test("degrades cleanly when disabled, absent, or exiting non-zero", async () => {
    const disabled = new TellTransport({ enabled: false, defaultLevel: "normal" });
    expect(await disabled.send({ body: "hello" })).toEqual({
      delivered: false,
      reason: "tell disabled",
    });

    const missing = new TellTransport(
      { enabled: true, executable: "/nonexistent/tell-binary-missing", defaultLevel: "normal" },
      {},
    );
    expect(await missing.send({ body: "hello" })).toEqual({
      delivered: false,
      reason: "tell unavailable",
    });

    const failed = new TellTransport(
      { enabled: true, defaultLevel: "normal" },
      { runner: async () => ({ exitCode: 2 }) },
    );
    expect(await failed.send({ body: "hello" })).toEqual({
      delivered: false,
      reason: "tell exited 2",
    });
  });
});

describe("Inbox endpoint & token validation", () => {
  test("enforces HTTPS or loopback/Tailscale HTTP endpoints and rejects unsafe URLs", () => {
    expect(validateInboxUrl("https://inbox.example.com")).toEqual({
      url: "https://inbox.example.com/v1/events",
      healthUrl: "https://inbox.example.com/healthz",
    });
    expect(validateInboxUrl("https://inbox.example.com/v1/events")).toEqual({
      url: "https://inbox.example.com/v1/events",
      healthUrl: "https://inbox.example.com/healthz",
    });
    expect(validateInboxUrl("http://127.0.0.1:8787")).toEqual({
      url: "http://127.0.0.1:8787/v1/events",
      healthUrl: "http://127.0.0.1:8787/healthz",
    });
    expect(validateInboxUrl("http://localhost:8787/")).toEqual({
      url: "http://localhost:8787/v1/events",
      healthUrl: "http://localhost:8787/healthz",
    });
    expect(validateInboxUrl("http://[::1]:8787")).toEqual({
      url: "http://[::1]:8787/v1/events",
      healthUrl: "http://[::1]:8787/healthz",
    });
    expect(validateInboxUrl("http://100.64.0.1:8787")).toEqual({
      url: "http://100.64.0.1:8787/v1/events",
      healthUrl: "http://100.64.0.1:8787/healthz",
    });
    expect(validateInboxUrl("http://100.127.255.254:8787")).toEqual({
      url: "http://100.127.255.254:8787/v1/events",
      healthUrl: "http://100.127.255.254:8787/healthz",
    });
    expect(validateInboxUrl("http://[fd7a:115c:a1e0::42]:8787")).toEqual({
      url: "http://[fd7a:115c:a1e0::42]:8787/v1/events",
      healthUrl: "http://[fd7a:115c:a1e0::42]:8787/healthz",
    });
    expect(validateInboxUrl("http://personal.tailnet.ts.net:8787")).toEqual({
      url: "http://personal.tailnet.ts.net:8787/v1/events",
      healthUrl: "http://personal.tailnet.ts.net:8787/healthz",
    });

    // Rejected non-HTTPS / non-loopback / non-Tailscale endpoints
    expect(() => validateInboxUrl("http://example.com:8787")).toThrow("HTTPS");
    expect(() => validateInboxUrl("http://192.168.1.10:8787")).toThrow("HTTPS");
    expect(() => validateInboxUrl("http://100.63.255.255:8787")).toThrow("HTTPS");
    expect(() => validateInboxUrl("http://100.128.0.1:8787")).toThrow("HTTPS");
    expect(() => validateInboxUrl("file:///etc/passwd")).toThrow("https:");
    expect(() => validateInboxUrl("https://user:pass@inbox.example.com")).toThrow("credentials");
    expect(() => validateInboxUrl("https://inbox.example.com?foo=bar")).toThrow("query");
    expect(() => validateInboxUrl("https://inbox.example.com/other/path")).toThrow("/v1/events");
  });

  test("requires operator-owned 0600 token file outside WORK_AGENT_CWD", () => {
    const root = makeTempDir();
    const workspace = join(root, "workspace");
    const outside = join(root, "secrets");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const validToken = writeTokenFile(outside);
    expect(validateInboxTokenFile(workspace, validToken)).toBe(realpathSync(validToken));

    const insideWorkspace = writeTokenFile(workspace);
    expect(() => validateInboxTokenFile(workspace, insideWorkspace)).toThrow(
      "outside WORK_AGENT_CWD",
    );

    const worldReadable = writeTokenFile(outside, "inbox-secret-token-0123456789abcdef", 0o644);
    expect(() => validateInboxTokenFile(workspace, worldReadable)).toThrow("chmod 600");

    const shortToken = writeTokenFile(outside, "too-short", 0o600);
    expect(() => validateInboxTokenFile(workspace, shortToken)).toThrow("at least 16");

    expect(() => validateInboxTokenFile(workspace, "relative/token.txt")).toThrow("absolute path");
  });
});

describe("InboxTransport", () => {
  test("sends authenticated POST /v1/events with deterministic idempotency_key and body size cap", async () => {
    const secretDir = makeTempDir();
    const token = "inbox-bearer-token-9876543210abcdef";
    const tokenFile = writeTokenFile(secretDir, token);

    const received: Array<{
      auth: string | null;
      bodyBytes: number;
      json: Record<string, unknown>;
    }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/healthz") {
          return Response.json({ ok: true });
        }
        if (request.method === "POST" && url.pathname === "/v1/events") {
          const raw = await request.text();
          received.push({
            auth: request.headers.get("authorization"),
            bodyBytes: Buffer.byteLength(raw, "utf8"),
            json: JSON.parse(raw) as Record<string, unknown>,
          });
          return Response.json(
            {
              accepted: true,
              deduplicated: received.length > 1,
              event_id: "evt_private_123",
              client: "work-agent-private",
              personal_note: "should never leak",
            },
            { status: 202 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const config = {
        ...validateInboxUrl(`http://127.0.0.1:${server.port}`),
        tokenFile,
      };
      const transport = new InboxTransport(config);

      // Multi-byte UTF-8 details that would exceed 16 KiB if not capped
      const hugeMultiByteDetails = "🔥".repeat(5_000);
      const key = deriveIdempotencyKey({
        category: "service_error",
        kind: "alert",
        summary: "Slack delivery failed",
        details: "request 42",
      });
      const keyAgain = deriveIdempotencyKey({
        category: "service_error",
        kind: "alert",
        summary: "Slack delivery failed",
        details: "request 42",
      });
      expect(key).toBe(keyAgain);
      expect(key).toMatch(/^[a-zA-Z0-9._:/-]+$/);

      const first = await transport.send({
        kind: "alert",
        summary: "Slack delivery failed",
        details: hugeMultiByteDetails,
        urgency: "high",
        project: "work-repo",
        idempotencyKey: key,
      });
      expect(first).toEqual({ delivered: true });

      const second = await transport.send({
        kind: "alert",
        summary: "Slack delivery failed",
        urgency: "high",
        idempotencyKey: key,
      });
      expect(second).toEqual({ delivered: true, deduplicated: true });

      expect(received).toHaveLength(2);
      expect(received[0]!.auth).toBe(`Bearer ${token}`);
      expect(received[0]!.bodyBytes).toBeLessThanOrEqual(INBOX_MAX_BODY_BYTES);
      expect(Object.keys(received[0]!.json).sort()).toEqual([
        "details",
        "idempotency_key",
        "kind",
        "project",
        "summary",
        "urgency",
      ]);
      expect(received[0]!.json.idempotency_key).toBe(key);

      // Doctor health check passes against live /healthz
      const health = await checkInboxReadiness(config);
      expect(health.status).toBe("pass");
    } finally {
      await server.stop(true);
    }
  });

  test("enforces timeout and degrades cleanly on failure", async () => {
    const secretDir = makeTempDir();
    const tokenFile = writeTokenFile(secretDir);
    const transport = new InboxTransport(
      {
        ...validateInboxUrl("http://127.0.0.1:8787"),
        tokenFile,
      },
      {
        timeoutMs: 25,
        fetch: ((_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          })) as typeof fetch,
      },
    );

    const outcome = await transport.send({
      kind: "alert",
      summary: "Timeout test",
      urgency: "normal",
      idempotencyKey: "work-agent:service_error:timeout-test",
    });
    expect(outcome).toEqual({ delivered: false, reason: "inbox unavailable" });
  });
});

describe("Secret redaction, per-category rate limiting, and one-way boundary", () => {
  test("redacts tokens, keys, auth headers, and the inbox bearer token before emission", async () => {
    const secretDir = makeTempDir();
    const inboxToken = "inbox-super-secret-token-abcdef0123456789";
    const tokenFile = writeTokenFile(secretDir, inboxToken);

    let capturedTellStdin = "";
    let capturedInboxBody = "";

    const notifier = new OperatorNotifier(
      {
        tell: { enabled: true, defaultLevel: "normal" },
        inbox: { ...validateInboxUrl("https://inbox.example.com"), tokenFile },
        toolEnabled: true,
      },
      {
        tellRunner: async (_argv, options) => {
          capturedTellStdin = options.stdin;
          return { exitCode: 0 };
        },
        fetch: (async (_url, init) => {
          capturedInboxBody = String(init?.body ?? "");
          return Response.json({ accepted: true, event_id: "evt_secret_999" }, { status: 202 });
        }) as typeof fetch,
      },
    );

    const dirtySummary =
      "Failed with xoxb-1234567890-abcdef and ghp_abcdefghijklmnopqrstuvwxyz123456";
    const dirtyDetails = [
      "Authorization: Bearer topsecretbearertoken12345",
      `Leaked inbox token: ${inboxToken}`,
      "OpenAI sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "URL https://alice:s3cr3tpass@internal.example.com/hook",
      "password=myverylongsecretpassword",
    ].join("\n");

    const outcome = await notifier.notify({
      category: "service_error",
      title: "Error xapp-1-ABCDEF-999999999",
      summary: dirtySummary,
      details: dirtyDetails,
    });

    expect(outcome.delivered).toBe(true);
    for (const leaked of [
      "xoxb-1234567890-abcdef",
      "xapp-1-ABCDEF-999999999",
      "ghp_abcdefghijklmnopqrstuvwxyz123456",
      "topsecretbearertoken12345",
      inboxToken,
      "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "s3cr3tpass",
      "myverylongsecretpassword",
    ]) {
      expect(capturedTellStdin).not.toContain(leaked);
      expect(capturedInboxBody).not.toContain(leaked);
    }
    expect(capturedTellStdin).toContain("[REDACTED]");
    expect(capturedInboxBody).toContain("[REDACTED]");

    expect(
      redactSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"),
    ).toBe("[REDACTED PRIVATE KEY]");
  });

  test("enforces per-category rate limits independently and recovers after window", async () => {
    let clock = 1_000_000;
    const limiter = new CategoryRateLimiter(
      {
        coworker_request: { maxEvents: 2, windowMs: 60_000 },
        service_error: { maxEvents: 2, windowMs: 60_000 },
      },
      () => clock,
    );

    expect(limiter.allow("coworker_request")).toBe(true);
    expect(limiter.allow("coworker_request")).toBe(true);
    expect(limiter.allow("coworker_request")).toBe(false);

    // Other category is unaffected
    expect(limiter.allow("service_error")).toBe(true);

    // Window expires
    clock += 60_001;
    expect(limiter.allow("coworker_request")).toBe(true);
  });

  test("escalate_to_operator tool enforces one-way output and per-request cap", async () => {
    let clock = 10_000;
    const notifier = new OperatorNotifier(
      {
        tell: { enabled: true, defaultLevel: "normal" },
        toolEnabled: true,
      },
      {
        tellRunner: async () => ({ exitCode: 0 }),
        rateLimits: { coworker_request: { maxEvents: 1, windowMs: 60_000 } },
        now: () => clock,
      },
    );

    const context = buildSlackRequestContext(
      {
        readThreadHistoryPage: async () => ({ messages: [] }),
        sendDirectMessage: async () => ({
          recipientId: "U1",
          recipientName: "User",
          channel: "D1",
          ts: "1",
        }),
        escalateToOperator: async (input, requesterId, conversation) => {
          const outcome = await notifier.notify({
            category: "coworker_request",
            title: `Escalation from ${requesterId}`,
            summary: input.summary,
            details: `${conversation}: ${input.details ?? ""}`,
            urgency: input.urgency,
          });
          if (outcome.rateLimited) return { notified: false, reason: "rate_limited" };
          return outcome.delivered
            ? { notified: true }
            : { notified: false, reason: "unavailable" };
        },
      },
      { channel: "C123", threadTs: "1700000000.000100", requesterId: "U_COWORKER" },
    );

    // First call succeeds and returns strictly one-way receipt
    const first = await context.escalateToOperator!({
      summary: "Need operator approval for deploy",
      urgency: "high",
    });
    expect(first).toEqual({ notified: true });

    // Second call in the same Slack request is blocked by per-request cap
    await expect(
      context.escalateToOperator!({ summary: "Second escalation in same turn" }),
    ).rejects.toThrow("At most 1 operator escalation");

    // New request within the same rate-limit window gets rate_limited
    const nextContext = buildSlackRequestContext(
      {
        readThreadHistoryPage: async () => ({ messages: [] }),
        sendDirectMessage: async () => ({
          recipientId: "U1",
          recipientName: "User",
          channel: "D1",
          ts: "1",
        }),
        escalateToOperator: async (input) => {
          const outcome = await notifier.notify({
            category: "coworker_request",
            title: "Escalation",
            summary: input.summary,
          });
          if (outcome.rateLimited) return { notified: false, reason: "rate_limited" };
          return outcome.delivered
            ? { notified: true }
            : { notified: false, reason: "unavailable" };
        },
      },
      { channel: "C123", threadTs: "1700000000.000200", requesterId: "U_COWORKER" },
    );
    expect(await nextContext.escalateToOperator!({ summary: "Flood attempt" })).toEqual({
      notified: false,
      reason: "rate_limited",
    });

    // Tool wrapper strips any extra properties and registers via pi-durable defineTool
    const ext = operatorEscalationTool(async () => ({
      notified: true,
      // Simulate accidental extra fields to verify strict one-way filtering
      ...({ personalMemory: "private", event_id: "evt_1" } as object),
    }));
    const tool = ext.tools?.[0];
    expect(tool?.name).toBe(ESCALATE_TO_OPERATOR_TOOL);
    const toolResult = (await tool!.execute(
      { summary: "Urgent question" },
      {} as never,
      BACKGROUND_CONTEXT,
    )) as ToolExecutionResult;
    const firstOutput = toolResult.output?.[0] as { text?: string } | undefined;
    expect(JSON.parse(firstOutput?.text ?? "")).toEqual({
      notified: true,
    });

    // DurableAgentBackend wires escalate_to_operator with per-conversation active-turn isolation
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(ESCALATE_TO_OPERATOR_TOOL, { summary: "Urgent deploy blocker" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Escalated to operator."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const durable = await DurableAgentBackend.fromStorage(
      process.cwd(),
      new MemoryStorage(),
      models,
      {
        escalationEnabled: true,
        lazyTools: false,
        modelSelection: {
          model: { provider: faux.provider.id, modelId: faux.provider.getModels()[0]!.id },
          thinkingLevel: "off",
        },
      },
    );
    const escalatedSummaries: string[] = [];
    try {
      const reply = await durable.run({
        conversationId: "C1:esc",
        requesterId: "U_COWORKER",
        prompt: "Alert the operator",
        context: {
          escalateToOperator: async (input) => {
            escalatedSummaries.push(input.summary);
            return { notified: true };
          },
        },
      });
      expect(reply).toBe("Escalated to operator.");
      expect(escalatedSummaries).toEqual(["Urgent deploy blocker"]);
    } finally {
      await durable.close();
    }
    clock += 60_001;
  });
});

describe("Config validation, doctor checks, and application hooks", () => {
  test("loadConfig validates Tell and Inbox escalation settings", () => {
    const root = makeTempDir();
    const workspace = join(root, "workspace");
    const secrets = join(root, "secrets");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(secrets, { recursive: true });
    const tokenFile = writeTokenFile(secrets);

    const baseEnv = {
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_APP_TOKEN: "xapp-test",
      WORK_AGENT_CWD: workspace,
      SLACK_ALLOWED_USER_IDS: "U0123",
    };

    expect(loadConfig(baseEnv).escalation).toBeUndefined();

    const loaded = loadConfig({
      ...baseEnv,
      WORK_AGENT_TELL_ENABLED: "true",
      WORK_AGENT_TELL_DEFAULT_LEVEL: "high",
      WORK_AGENT_INBOX_URL: "http://127.0.0.1:8787",
      WORK_AGENT_INBOX_TOKEN_FILE: tokenFile,
      WORK_AGENT_ESCALATION_TOOL_ENABLED: "false",
    });
    expect(loaded.escalation).toEqual({
      tell: { enabled: true, defaultLevel: "high" },
      inbox: {
        url: "http://127.0.0.1:8787/v1/events",
        healthUrl: "http://127.0.0.1:8787/healthz",
        tokenFile: realpathSync(tokenFile),
      },
      toolEnabled: false,
    });

    expect(() => loadConfig({ ...baseEnv, WORK_AGENT_INBOX_URL: "http://127.0.0.1:8787" })).toThrow(
      "must be set together",
    );
    expect(() => loadConfig({ ...baseEnv, WORK_AGENT_TELL_DEFAULT_LEVEL: "critical" })).toThrow(
      "low, normal, high, or urgent",
    );
    expect(() => loadConfig({ ...baseEnv, WORK_AGENT_TELL_EXECUTABLE: "relative/tell" })).toThrow(
      "absolute path",
    );
    expect(() => loadConfig({ ...baseEnv, WORK_AGENT_ESCALATION_TOOL_ENABLED: "true" })).toThrow(
      "requires WORK_AGENT_TELL_ENABLED or WORK_AGENT_INBOX_URL",
    );
  });

  test("runDoctor checks Tell and Inbox escalation readiness and reports warnings/failures", async () => {
    const root = makeTempDir();
    const workspace = join(root, "workspace");
    const secrets = join(root, "secrets");
    const home = join(root, "home");
    const agentDir = join(root, "pi-agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(secrets, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const tokenFile = writeTokenFile(secrets);

    const env = {
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_APP_TOKEN: "xapp-test",
      WORK_AGENT_CWD: workspace,
      SLACK_ALLOWED_USER_IDS: "U0123",
      WORK_AGENT_SESSION_DIR: join(root, "sessions"),
      WORK_AGENT_SOCKET_PATH: join(root, "control.sock"),
      WORK_AGENT_TELL_ENABLED: "true",
      WORK_AGENT_INBOX_URL: "http://127.0.0.1:8787",
      WORK_AGENT_INBOX_TOKEN_FILE: tokenFile,
    };

    const result = await runDoctor(env, {
      homeDirectory: home,
      portAvailable: async () => true,
      socketAvailable: async () => true,
      slackAuth: async () => ({ user_id: "U_BOT", response_metadata: { scopes: ["files:write"] } }),
      slackCatchUpAccess: async () => {},
      piReady: async () => "Pi ready",
      tellReady: async () => ({ status: "pass", message: "Tell CLI is available" }),
      inboxReady: async () => ({ status: "warning", message: "Inbox not reachable" }),
    });

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toContainEqual({
      status: "pass",
      check: "Tell escalation",
      message: "Tell CLI is available",
    });
    expect(result.diagnostics).toContainEqual({
      status: "warning",
      check: "Inbox escalation",
      message: "Inbox not reachable",
    });

    // Direct readiness helpers degrade gracefully
    const tellMissing = await checkTellReadiness({
      enabled: true,
      executable: "/nonexistent/tell-cli",
      defaultLevel: "normal",
    });
    expect(tellMissing.status).toBe("fail");
  });

  test("startApplication forwards operator_error logs and wires escalateToOperator into SlackAgent", async () => {
    const root = makeTempDir();
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    const agentDir = join(root, "pi-agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(agentDir, { recursive: true });

    const tellCalls: Array<{ argv: readonly string[]; stdin: string }> = [];
    const notifier = new OperatorNotifier(
      { tell: { enabled: true, defaultLevel: "normal" }, toolEnabled: true },
      {
        tellRunner: async (argv, options) => {
          tellCalls.push({ argv, stdin: options.stdin });
          return { exitCode: 0 };
        },
      },
    );

    const config = loadConfig({
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_APP_TOKEN: "xapp-test",
      WORK_AGENT_CWD: workspace,
      SLACK_ALLOWED_USER_IDS: "U0123",
      WORK_AGENT_SESSION_DIR: join(root, "sessions"),
      WORK_AGENT_SOCKET_PATH: join(root, "control.sock"),
      WORK_AGENT_TELL_ENABLED: "true",
    });

    let wiredEscalate:
      | ((
          input: { summary: string },
          requesterId: string,
          conversation: string,
        ) => Promise<{ notified: boolean }>)
      | undefined;

    const app = await startApplication(config, {
      log: () => {},
      homeDirectory: home,
      notifier,
      piReady: async () => "ok",
      loadUsers: async () => [],
      createBackend: () => ({
        run: async () => "ok",
        cancelActive: () => false,
        handleCommand: async () => "ok",
        dispose: () => {},
        snapshot: () => ({
          active: 0,
          queued: 0,
          limits: { max_concurrent: 1, max_queued: 1 },
          saturated: false,
          backend_available: true,
        }),
      }),
      createSlackAgent: ({ escalateToOperator }) => {
        wiredEscalate = escalateToOperator;
        return {
          start: async () => {},
          stop: async () => {},
        };
      },
      createLocalControl: () => ({
        start: async () => {},
        stop: async () => {},
      }),
      startHealthServer: () => ({
        port: 4321,
        stop: () => {},
      }),
    });

    try {
      expect(wiredEscalate).toBeDefined();
      const receipt = await wiredEscalate!(
        { summary: "Coworker needs help" },
        "U0123",
        "C1:1700000000.000100",
      );
      expect(receipt).toEqual({ notified: true });
      expect(tellCalls).toHaveLength(1);
      expect(tellCalls[0]!.stdin).toContain("Coworker needs help");
      expect(tellCalls[0]!.stdin).toContain("U0123");
    } finally {
      await app.stop();
    }
  });
});
