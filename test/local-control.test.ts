import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentBackend, QueuedAgentBackend, type QueueLimits } from "../src/agent.ts";
import { AutomationService } from "../src/automations.ts";
import { ConversationCoordinator } from "../src/conversation-coordinator.ts";
import { LocalClient } from "../src/local-client.ts";
import { LocalControlServer, MAX_LOCAL_FRAME_BYTES } from "../src/local-control.ts";
import { ScheduleService } from "../src/schedules.ts";

const limits: QueueLimits = {
  timeoutMs: 1_000,
  queueWaitMs: 1_000,
  maxQueuedPerConversation: 2,
  maxConcurrentConversations: 1,
  maxGlobalQueue: 4,
  maxPendingPerRequester: 4,
  rateLimitBurst: 10,
  rateLimitRefillMs: 1_000,
};

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch {}
  }
});

async function socketPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "work-agent-control-"));
  directories.push(directory);
  return join(directory, "control.sock");
}

class ProtocolClient {
  private buffer = "";
  private readonly messages: any[] = [];
  private waiters: Array<{
    predicate: (message: any) => boolean;
    resolve: (message: any) => void;
  }> = [];

  private constructor(readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      this.buffer += String(chunk);
      for (;;) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.push(JSON.parse(line));
      }
    });
  }

  static connect(path: string): Promise<ProtocolClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("connect", () => resolve(new ProtocolClient(socket)));
      socket.once("error", reject);
    });
  }

  send(type: string, requestId: string, fields = {}): void {
    this.socket.write(`${JSON.stringify({ v: 1, type, requestId, ...fields })}\n`);
  }

  next(): Promise<any> {
    return this.waitFor(() => true);
  }

  response(requestId: string): Promise<any> {
    return this.waitFor(
      (message) => message.type === "response" && message.requestId === requestId,
    );
  }

  event(type: string): Promise<any> {
    return this.waitFor((message) => message.type === "event" && message.event.type === type);
  }

  private waitFor(predicate: (message: any) => boolean): Promise<any> {
    const index = this.messages.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve) => this.waiters.push({ predicate, resolve }));
  }

  private push(message: unknown): void {
    const index = this.waiters.findIndex(({ predicate }) => predicate(message));
    if (index >= 0) this.waiters.splice(index, 1)[0]!.resolve(message);
    else this.messages.push(message);
  }
}

function fixture(run?: AgentBackend["run"]) {
  const calls: string[] = [];
  const backend: AgentBackend = {
    hasConversation: async (id) => id === "C123:100.1",
    listConversations: async () => [
      {
        conversationId: "C123:100.1",
        sessionId: "f82ab719-full-session-id",
        state: "idle",
        lastActiveAt: 1_700_000_000_000,
      },
    ],
    run:
      run ??
      (async ({ prompt }) => {
        calls.push(prompt);
        return `answer:${prompt}`;
      }),
    sessionCommand: async (_, command) => (command === "status" ? "State: idle" : "reset"),
    dispose: () => {},
  };
  const coordinator = new ConversationCoordinator(new QueuedAgentBackend(backend, limits));
  return { calls, coordinator };
}

describe("local conversation control", () => {
  test("orders Slack and operator turns in one conversation and publishes bounded events", async () => {
    const path = await socketPath();
    const { calls, coordinator } = fixture();
    const exchanges: unknown[] = [];
    coordinator.onOperatorExchange((exchange) => {
      exchanges.push(exchange);
    });
    coordinator.onOperatorExchange(async () => {
      throw new Error("Slack delivery unavailable");
    });
    const inspectedLimits: number[] = [];
    const inspector = {
      inspectConversation: async (_conversationId: string, historyLimit: number) => {
        inspectedLimits.push(historyLimit);
        return {
          label: "#engineering / deploys",
          participants: [{ id: "U123", name: "Jane" }],
          history:
            historyLimit > 0
              ? [
                  {
                    timestamp: 1_700_000_000_000,
                    authorName: "Jane",
                    kind: "user" as const,
                    text: "Ship it",
                  },
                ]
              : [],
        };
      },
    };
    const server = new LocalControlServer({ socketPath: path, coordinator, inspector });
    await server.start();
    const client = await ProtocolClient.connect(path);

    client.send("list", "list");
    expect((await client.response("list")).result[0]).toMatchObject({
      sessionId: "f82ab719-full-session-id",
      conversationId: "C123:100.1",
      details: { label: "#engineering / deploys", history: [] },
    });
    client.send("attach", "attach", { sessionId: "f82ab719", historyLimit: 5 });
    expect((await client.response("attach")).result).toMatchObject({
      details: { history: [{ authorName: "Jane", text: "Ship it" }] },
    });
    expect(inspectedLimits).toEqual([0, 5]);

    const slack = coordinator.run({
      conversationId: "C123:100.1",
      requesterId: "U123",
      prompt: `from Slack\n${"x".repeat(220)}`,
    });
    expect((await client.event("queued")).event).toEqual({
      type: "queued",
      conversationId: "C123:100.1",
      requesterKind: "slack",
      promptExcerpt: `from Slack ${"x".repeat(188)}…`,
    });
    expect((await client.event("started")).event).toEqual({
      type: "started",
      conversationId: "C123:100.1",
      requesterKind: "slack",
      promptExcerpt: `from Slack ${"x".repeat(188)}…`,
    });
    client.send("run", "run", { prompt: "from terminal" });
    expect(await slack).toBe(`answer:from Slack\n${"x".repeat(220)}`);
    expect((await client.event("queued")).event).toMatchObject({
      requesterKind: "operator",
      promptExcerpt: "from terminal",
    });
    expect((await client.event("warning")).event).toEqual({
      type: "warning",
      conversationId: "C123:100.1",
      error: "Failed to publish operator exchange to Slack: Slack delivery unavailable",
    });
    expect((await client.response("run")).result).toEqual({ response: "answer:from terminal" });
    expect(calls).toEqual([`from Slack\n${"x".repeat(220)}`, "from terminal"]);
    expect(exchanges).toEqual([
      {
        conversationId: "C123:100.1",
        prompt: "from terminal",
        response: "answer:from terminal",
      },
    ]);

    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("supports status, operator cancellation, disconnect, and reconnect", async () => {
    const path = await socketPath();
    const { coordinator } = fixture(({ prompt, signal }) => {
      if (prompt === "boom") return Promise.reject(new Error("backend exploded"));
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason)),
      );
    });
    const exchanges: unknown[] = [];
    coordinator.onOperatorExchange((exchange) => {
      exchanges.push(exchange);
    });
    const server = new LocalControlServer({ socketPath: path, coordinator });
    await server.start();
    let client = await ProtocolClient.connect(path);
    client.send("attach", "a1", { sessionId: "f82ab719" });
    await client.response("a1");
    client.send("run", "run", { prompt: "wait" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.send("cancel", "cancel");
    expect((await client.response("cancel")).result).toEqual({ cancelled: true });
    expect((await client.response("run")).ok).toBe(false);
    expect(exchanges).toEqual([]);
    client.send("run", "fail", { prompt: "boom" });
    expect((await client.response("fail")).ok).toBe(false);
    expect(exchanges).toEqual([
      {
        conversationId: "C123:100.1",
        prompt: "boom",
        response: "The local operator request failed.",
      },
    ]);
    client.socket.destroy();

    client = await ProtocolClient.connect(path);
    client.send("attach", "a2", { sessionId: "f82ab719" });
    await client.response("a2");
    client.send("status", "status");
    expect((await client.response("status")).result).toEqual({ status: "State: idle" });
    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("leaves only validated channels without attaching to a session", async () => {
    const path = await socketPath();
    const { coordinator } = fixture();
    const left: string[] = [];
    const server = new LocalControlServer({
      socketPath: path,
      coordinator,
      leaveChannel: async (channel) => {
        if (channel === "GFAIL") throw new Error("Slack denied leave");
        left.push(channel);
      },
    });
    await server.start();
    const client = await ProtocolClient.connect(path);
    for (const [id, channel] of [
      ["bad", "D123"],
      ["name", "#general"],
      ["missing", undefined],
    ] as const) {
      client.send("channel-leave", id, { channel });
      expect((await client.response(id)).ok).toBe(false);
    }
    client.send("channel-leave", "public", { channel: "C123" });
    expect((await client.response("public")).result).toEqual({ channel: "C123" });
    client.send("channel-leave", "private", { channel: "G123" });
    expect((await client.response("private")).result).toEqual({ channel: "G123" });
    client.send("channel-leave", "failed", { channel: "GFAIL" });
    expect((await client.response("failed")).error).toBe("Slack denied leave");
    expect(left).toEqual(["C123", "G123"]);
    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("sends operator direct messages without attaching to a session", async () => {
    const path = await socketPath();
    const { coordinator } = fixture();
    const sent: unknown[] = [];
    const server = new LocalControlServer({
      socketPath: path,
      coordinator,
      sendDirectMessage: async (message) => {
        sent.push(message);
        return { recipientId: "U0BOB", recipientName: "Bob", channel: "D1", ts: "1.1" };
      },
    });
    await server.start();
    const client = await ProtocolClient.connect(path);

    client.send("dm", "dm", { userId: "U0BOB", text: "hello" });
    expect((await client.response("dm")).result).toMatchObject({ recipientName: "Bob" });
    client.send("dm", "bad", { userId: "U0BOB" });
    expect((await client.response("bad")).error).toBe("userId and text are required");
    expect(sent).toEqual([{ userId: "U0BOB", text: "hello" }]);

    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("audits DMs over the owner-only socket without a session", async () => {
    const path = await socketPath();
    const { coordinator } = fixture();
    const queries: unknown[] = [];
    const server = new LocalControlServer({
      socketPath: path,
      coordinator,
      listDmAuditConversations: async (cursor) => ({
        conversations: [{ channel: "D123", recipientId: "U0BOB" }],
        ...(cursor ? {} : { nextCursor: "next" }),
      }),
      auditDmMessages: async (query) => {
        queries.push(query);
        return {
          threads: [],
          messages: [
            {
              channel: query.channel,
              recipientId: query.recipientId,
              ts: "1.1",
              text: "hello",
              permalink: "https://app.slack.com/archives/D123/p11",
            },
          ],
        };
      },
    });
    await server.start();
    const client = await ProtocolClient.connect(path);
    client.send("dm-audit-conversations", "list", { cursor: "page-2" });
    expect((await client.response("list")).result.conversations).toEqual([
      { channel: "D123", recipientId: "U0BOB" },
    ]);
    client.send("dm-audit-messages", "history", {
      channel: "D123",
      userId: "U0BOB",
      oldest: "1",
      latest: "2",
    });
    expect((await client.response("history")).result.messages[0].text).toBe("hello");
    expect(queries).toEqual([
      {
        channel: "D123",
        recipientId: "U0BOB",
        oldest: "1",
        latest: "2",
      },
    ]);
    client.send("dm-audit-messages", "bad", { channel: "C123", userId: "U0BOB", oldest: "1" });
    expect((await client.response("bad")).error).toBe("Invalid DM audit query");
    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("looks up people without attaching or sending", async () => {
    const path = await socketPath();
    const { coordinator } = fixture();
    const queries: string[] = [];
    const server = new LocalControlServer({
      socketPath: path,
      coordinator,
      findPeople: async (query) => {
        queries.push(query);
        return [{ userId: "U0BOB", name: "Bob", match: "name" }];
      },
    });
    await server.start();
    const client = await ProtocolClient.connect(path);
    client.send("find-people", "lookup", { query: "Bob" });
    expect((await client.response("lookup")).result).toEqual([
      { userId: "U0BOB", name: "Bob", match: "name" },
    ]);
    client.send("find-people", "missing");
    expect((await client.response("missing")).error).toBe("query is required");
    expect(queries).toEqual(["Bob"]);
    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("manages persisted schedules from the local socket without attaching", async () => {
    const path = await socketPath();
    const schedules = new ScheduleService(new Database(":memory:"), async () => {});
    const { coordinator } = fixture();
    const server = new LocalControlServer({ socketPath: path, coordinator, schedules });
    await server.start();
    const client = await ProtocolClient.connect(path);
    client.send("schedule-create", "create", {
      userId: "U0BOB",
      text: "hi",
      at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const created = (await client.response("create")).result;
    expect(created.creatorId).toBe("local-operator");
    client.send("schedule-list", "list");
    expect((await client.response("list")).result).toHaveLength(1);
    client.send("schedule-cancel", "cancel", { id: created.id });
    expect((await client.response("cancel")).result).toEqual({ cancelled: created.id });
    client.socket.destroy();
    await server.stop();
    coordinator.dispose();
  });

  test("manages persisted automations from the local socket without attaching", async () => {
    const path = await socketPath();
    const automations = new AutomationService(
      new Database(":memory:"),
      {
        "linear-issue": {
          fields: ["status"],
          validId: () => true,
          read: async () => ({
            fields: { status: "In Progress" },
            url: "https://linear.app/ENG-1",
          }),
        },
      },
      async () => {},
    );
    const { automation } = await automations.create(
      {
        source: { kind: "linear-issue", id: "ENG-1" },
        condition: { field: "status", equals: "Done" },
      },
      "U0ALICE",
    );
    const { coordinator } = fixture();
    const server = new LocalControlServer({ socketPath: path, coordinator, automations });
    await server.start();
    const client = await LocalClient.connect(path);
    try {
      const listed = (await client.request("automation-list")) as Array<{
        id: string;
        status: string;
      }>;
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: automation!.id, status: "active" });

      const paused = (await client.request("automation-pause", { id: automation!.id })) as {
        id: string;
        status: string;
      };
      expect(paused.status).toBe("paused");

      const resumed = (await client.request("automation-resume", { id: automation!.id })) as {
        id: string;
        status: string;
      };
      expect(resumed.status).toBe("active");

      expect(await client.request("automation-cancel", { id: automation!.id })).toEqual({
        cancelled: automation!.id,
      });
      expect(await client.request("automation-list")).toEqual([]);
    } finally {
      client.close();
      await server.stop();
      await automations.stop();
      coordinator.dispose();
    }
  });

  test("handles list and attach responses exceeding 256 KiB and reports configured LocalClient timeout", async () => {
    const path = await socketPath();
    const summaries = Array.from({ length: 120 }, (_, index) => ({
      conversationId: `C123:${index}.1`,
      sessionId: `sess-${String(index).padStart(4, "0")}-full-id`,
      state: "idle" as const,
      lastActiveAt: 1_700_000_000_000 + index,
    }));
    const backend: AgentBackend = {
      hasConversation: async () => true,
      listConversations: async () => summaries,
      run: async () => "ok",
      dispose: () => {},
    };
    const coordinator = new ConversationCoordinator(new QueuedAgentBackend(backend, limits));
    const largeText = "a".repeat(3_500);
    const inspector = {
      inspectConversation: async (conversationId: string, historyLimit: number) => ({
        label: `#engineering / ${conversationId} ${"b".repeat(2_400)}`,
        participants: [{ id: "U123", name: "Jane" }],
        history: Array.from({ length: historyLimit }, (_, index) => ({
          timestamp: 1_700_000_000_000 + index,
          authorName: "Jane",
          kind: "user" as const,
          text: `msg-${index}: ${largeText}`,
        })),
      }),
    };
    const server = new LocalControlServer({
      socketPath: path,
      coordinator,
      inspector,
      findPeople: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return [];
      },
    });
    await server.start();
    const client = await LocalClient.connect(path);
    try {
      const listed = (await client.request("list")) as Array<{ conversationId: string }>;
      expect(Buffer.byteLength(JSON.stringify(listed))).toBeGreaterThan(256 * 1024);
      expect(listed).toHaveLength(120);

      const attached = (await client.request("attach", {
        sessionId: "sess-0000",
        historyLimit: 100,
      })) as { details: { history: unknown[] } };
      expect(Buffer.byteLength(JSON.stringify(attached))).toBeGreaterThan(256 * 1024);
      expect(attached.details.history).toHaveLength(100);
    } finally {
      client.close();
    }

    const timedClient = await LocalClient.connect(path, 25);
    try {
      await expect(timedClient.request("find-people", { query: "Bob" })).rejects.toThrow(
        "Work Agent did not respond in 25 ms",
      );
    } finally {
      timedClient.close();
      await server.stop();
      coordinator.dispose();
    }
  });

  test("rejects malformed, oversized, unauthorized, and colliding clients", async () => {
    const path = await socketPath();
    const { coordinator } = fixture();
    const server = new LocalControlServer({ socketPath: path, coordinator });
    const permissive = process.umask(0o000);
    try {
      await server.start();
    } finally {
      process.umask(permissive);
    }
    // Owner-only from the first accept, even under a permissive umask.
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect((await lstat(dirname(path))).mode & 0o777).toBe(0o700);
    await expect(new LocalControlServer({ socketPath: path, coordinator }).start()).rejects.toThrow(
      "Another Work Agent process",
    );

    const client = await ProtocolClient.connect(path);
    client.socket.write("not json\n");
    expect((await client.next()).ok).toBe(false);

    // Exact MAX_LOCAL_FRAME_BYTES frame delivered across multiple chunks succeeds.
    const prefix = '{"v":1,"requestId":"chunked","type":"list"';
    const padded = `${prefix}${" ".repeat(MAX_LOCAL_FRAME_BYTES - prefix.length - 1)}}`;
    expect(Buffer.byteLength(padded)).toBe(MAX_LOCAL_FRAME_BYTES);
    for (let offset = 0; offset < padded.length; offset += 4096) {
      client.socket.write(padded.slice(offset, offset + 4096));
    }
    client.socket.write("\n");
    const chunkedResponse = await client.next();
    expect(chunkedResponse.ok).toBe(true);
    expect(chunkedResponse.requestId).toBe("chunked");

    // Exceeding MAX_LOCAL_FRAME_BYTES across chunks without a newline is rejected.
    client.socket.write("x".repeat(MAX_LOCAL_FRAME_BYTES / 2));
    client.socket.write("x".repeat(MAX_LOCAL_FRAME_BYTES / 2 + 1));
    expect((await client.next()).error).toContain("maximum size");
    client.socket.destroy();
    await server.stop();

    const denied = new LocalControlServer({
      socketPath: path,
      coordinator,
      acceptPeer: () => false,
    });
    await denied.start();
    const unauthorized = await ProtocolClient.connect(path);
    await new Promise<void>((resolve) => unauthorized.socket.once("close", () => resolve()));
    await denied.stop();
    coordinator.dispose();
  });

  test("handles channel admin operations over the local socket with payload validation", async () => {
    const path = await socketPath();
    const { coordinator } = fixture();
    const calls: string[] = [];
    const server = new LocalControlServer({
      socketPath: path,
      coordinator,
      channelAdmin: {
        createChannel: async (input) => {
          calls.push(`create:${input.name}:${input.isPrivate ?? true}`);
          return {
            channelId: "C_NEW",
            name: input.name,
            isPrivate: input.isPrivate ?? true,
            warnings: [],
          };
        },
        members: async (channel) => {
          calls.push(`members:${channel}`);
          return {
            channel,
            members: [{ id: "U0OP", name: "Operator", allowed: true, operator: true }],
            truncated: false,
          };
        },
        invite: async (channel, userId) => {
          calls.push(`invite:${channel}:${userId}`);
          return { channel, userId, userName: "Alice" };
        },
        kick: async (channel, userId) => {
          calls.push(`kick:${channel}:${userId}`);
          return { channel, userId, userName: "Alice" };
        },
        setTopic: async (channel, topic) => {
          calls.push(`topic:${channel}:${topic}`);
          return { channel, topic };
        },
        setPurpose: async (channel, purpose) => {
          calls.push(`purpose:${channel}:${purpose}`);
          return { channel, purpose };
        },
      },
    });
    await server.start();
    const client = await LocalClient.connect(path);
    try {
      expect(
        await client.request("channel-create", {
          name: "bot-room",
          topic: "Ops",
          inviteUserIds: ["U0ALICE"],
        }),
      ).toMatchObject({ channelId: "C_NEW", name: "bot-room", isPrivate: true });
      expect(await client.request("channel-members", { channel: "C0123" })).toMatchObject({
        channel: "C0123",
      });
      expect(
        await client.request("channel-invite", { channel: "C0123", userId: "U0ALICE" }),
      ).toMatchObject({ channel: "C0123", userId: "U0ALICE" });
      expect(
        await client.request("channel-kick", { channel: "C0123", userId: "U0ALICE" }),
      ).toMatchObject({ channel: "C0123", userId: "U0ALICE" });
      expect(
        await client.request("channel-topic", { channel: "C0123", text: "New topic" }),
      ).toEqual({ channel: "C0123", topic: "New topic" });
      expect(
        await client.request("channel-purpose", { channel: "C0123", text: "New purpose" }),
      ).toEqual({ channel: "C0123", purpose: "New purpose" });

      await expect(client.request("channel-create", { name: "Bad Name!" })).rejects.toThrow(
        "Invalid channel creation parameters",
      );
      await expect(client.request("channel-members", { channel: "D0123" })).rejects.toThrow("C/G");
      await expect(
        client.request("channel-invite", { channel: "C0123", userId: "bad" }),
      ).rejects.toThrow("U/W");
      await expect(
        client.request("channel-topic", { channel: "C0123", text: "x".repeat(251) }),
      ).rejects.toThrow("1-250");

      expect(calls).toEqual([
        "create:bot-room:true",
        "members:C0123",
        "invite:C0123:U0ALICE",
        "kick:C0123:U0ALICE",
        "topic:C0123:New topic",
        "purpose:C0123:New purpose",
      ]);
    } finally {
      client.close();
      await server.stop();
      coordinator.dispose();
    }
  });
});
