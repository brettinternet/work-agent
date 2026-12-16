import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentBackend, QueuedAgentBackend } from "../src/agent.ts";
import { AutomationService } from "../src/automations.ts";
import { ConversationCoordinator } from "../src/conversation-coordinator.ts";
import {
  auditDms,
  ConversationEventFormatter,
  formatHistory,
  formatSessions,
  main,
  parseArguments,
} from "../src/local-cli.ts";
import type { LocalClient } from "../src/local-client.ts";
import { LocalControlServer } from "../src/local-control.ts";
import { isLocalServerMessage, LOCAL_PROTOCOL_VERSION } from "../src/local-protocol.ts";

describe("work-agent argument parsing", () => {
  test("accepts both --socket forms across all subcommands and rejects unusable invocations", () => {
    expect(parseArguments([])).toEqual({ command: "help", socketPath: undefined });
    expect(parseArguments(["sessions"])).toEqual({
      command: "sessions",
      socketPath: undefined,
    });
    expect(parseArguments(["attach", "f82ab719"])).toMatchObject({
      command: "attach",
      sessionId: "f82ab719",
    });
    expect(parseArguments(["--socket", "/tmp/a.sock", "sessions"]).socketPath).toBe("/tmp/a.sock");
    expect(parseArguments(["--socket=/tmp/b.sock", "attach", "abc"])).toMatchObject({
      sessionId: "abc",
      socketPath: "/tmp/b.sock",
    });
    expect(parseArguments(["--socket", "/tmp/a.sock", "identities", "list"])).toEqual({
      command: "identities",
      args: ["list"],
      socketPath: "/tmp/a.sock",
    });
    expect(parseArguments(["--socket=/tmp/a.sock", "identities", "scan"])).toEqual({
      command: "identities",
      args: ["scan"],
      socketPath: "/tmp/a.sock",
    });

    expect(() => parseArguments(["--socket", "/tmp/a.sock"])).toThrow("Usage");
    expect(() => parseArguments(["bogus"])).toThrow("Usage");
    expect(() => parseArguments(["attach"])).toThrow("Usage");
    expect(parseArguments(["attach", "abc", "--history", "50"])).toMatchObject({
      command: "attach",
      historyLimit: 50,
    });
    expect(parseArguments(["attach", "abc", "--no-history"])).toMatchObject({
      command: "attach",
      historyLimit: 0,
    });
    expect(() => parseArguments(["sessions", "--history", "20"])).toThrow("Usage");
    expect(() => parseArguments(["attach", "abc", "--history", "101"])).toThrow("0-100");
    expect(() => parseArguments(["--socket"])).toThrow("--socket requires a path");
    expect(parseArguments(["--socket", "/tmp/a.sock", "dm", "U0BOB", "Deploy", "--now"])).toEqual({
      command: "dm",
      userId: "U0BOB",
      text: "Deploy --now",
      socketPath: "/tmp/a.sock",
    });
    expect(() => parseArguments(["dm", "U0BOB"])).toThrow("Usage");
    expect(() => parseArguments(["dm"])).toThrow("Usage");
    expect(parseArguments(["--socket=/tmp/b.sock", "channel", "leave", "G0123"])).toEqual({
      command: "leave",
      channelId: "G0123",
      socketPath: "/tmp/b.sock",
    });
    for (const args of [
      ["channel", "leave"],
      ["channel", "leave", "D0123"],
      ["channel", "leave", "#general"],
      ["channel", "leave", "C0123", "extra"],
      ["channel", "leave", "C0123", "--history", "1"],
    ])
      expect(() => parseArguments(args)).toThrow("Usage");
  });

  test("parses channel admin subcommands and rejects malformed arguments", () => {
    expect(parseArguments(["channel", "create", "bot-ops"])).toEqual({
      command: "channel",
      type: "channel-create",
      name: "bot-ops",
      isPrivate: true,
      socketPath: undefined,
    });
    expect(
      parseArguments([
        "--socket",
        "/tmp/a.sock",
        "channel",
        "create",
        "bot-ops",
        "--public",
        "--topic",
        "Daily ops",
        "--purpose",
        "Dedicated bot channel",
        "--invite",
        "U0ALICE,U0BOB",
        "--invite",
        "U0ALICE",
      ]),
    ).toEqual({
      command: "channel",
      type: "channel-create",
      name: "bot-ops",
      isPrivate: false,
      topic: "Daily ops",
      purpose: "Dedicated bot channel",
      inviteUserIds: ["U0ALICE", "U0BOB"],
      socketPath: "/tmp/a.sock",
    });
    expect(parseArguments(["channel", "members", "C0123"])).toEqual({
      command: "channel",
      type: "channel-members",
      channelId: "C0123",
      socketPath: undefined,
    });
    expect(parseArguments(["channel", "invite", "G0123", "U0ALICE"])).toEqual({
      command: "channel",
      type: "channel-invite",
      channelId: "G0123",
      userId: "U0ALICE",
      socketPath: undefined,
    });
    expect(parseArguments(["channel", "kick", "C0123", "U0ALICE"])).toEqual({
      command: "channel",
      type: "channel-kick",
      channelId: "C0123",
      userId: "U0ALICE",
      socketPath: undefined,
    });
    expect(parseArguments(["channel", "topic", "C0123", "Bot", "workspace"])).toEqual({
      command: "channel",
      type: "channel-topic",
      channelId: "C0123",
      text: "Bot workspace",
      socketPath: undefined,
    });
    expect(parseArguments(["channel", "purpose", "G0123", "Team", "questions"])).toEqual({
      command: "channel",
      type: "channel-purpose",
      channelId: "G0123",
      text: "Team questions",
      socketPath: undefined,
    });

    for (const args of [
      ["channel"],
      ["channel", "create"],
      ["channel", "create", "Bad Name"],
      ["channel", "create", "bot-ops", "--invite", "not-a-user"],
      ["channel", "create", "bot-ops", "--topic"],
      ["channel", "members", "D0123"],
      ["channel", "invite", "C0123"],
      ["channel", "invite", "C0123", "D0123"],
      ["channel", "kick", "D0123", "U0ALICE"],
      ["channel", "topic", "C0123"],
      ["channel", "purpose", "C0123", "x".repeat(251)],
    ]) {
      expect(() => parseArguments(args)).toThrow("Usage");
    }
  });

  test("executes channel admin CLI commands end-to-end against LocalControlServer", async () => {
    const dir = await mkdtemp(join(tmpdir(), "work-agent-cli-channel-"));
    const sock = join(dir, "control.sock");
    const backend: AgentBackend = {
      run: async () => "ok",
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, {
      timeoutMs: 1_000,
      queueWaitMs: 1_000,
      maxQueuedPerConversation: 2,
      maxConcurrentConversations: 1,
      maxGlobalQueue: 4,
      maxPendingPerRequester: 4,
      rateLimitBurst: 10,
      rateLimitRefillMs: 1_000,
    });
    const coordinator = new ConversationCoordinator(queued);
    const server = new LocalControlServer({
      socketPath: sock,
      coordinator,
      channelAdmin: {
        createChannel: async (input) => ({
          channelId: "G0NEW",
          name: input.name,
          isPrivate: input.isPrivate ?? true,
          warnings: [],
        }),
        members: async (channel) => ({
          channel,
          members: [
            { id: "U0OP", name: "Op", handle: "op", allowed: true, operator: true },
            { id: "U0GUEST", name: "Guest", allowed: false, operator: false },
          ],
          truncated: false,
        }),
        invite: async (channel, userId) => ({
          channel,
          userId,
          userName: "Guest",
          warning: "User U0GUEST is not in SLACK_ALLOWED_USER_IDS",
        }),
        kick: async (channel, userId) => ({ channel, userId, userName: "Guest" }),
        setTopic: async (channel, topic) => ({ channel, topic }),
        setPurpose: async (channel, purpose) => ({ channel, purpose }),
      },
    });
    await server.start();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
    try {
      await main(["--socket", sock, "channel", "create", "bot-room"]);
      await main(["--socket", sock, "channel", "members", "G0NEW"]);
      await main(["--socket", sock, "channel", "invite", "G0NEW", "U0GUEST"]);
      await main(["--socket", sock, "channel", "kick", "G0NEW", "U0GUEST"]);
      await main(["--socket", sock, "channel", "topic", "G0NEW", "New", "topic"]);
      await main(["--socket", sock, "channel", "purpose", "G0NEW", "New", "purpose"]);

      expect(lines.some((line) => line.includes("G0NEW") && line.includes("private"))).toBe(true);
      expect(lines.some((line) => line.includes("SLACK_DEDICATED_CHANNEL_IDS"))).toBe(true);
      expect(lines.some((line) => line.includes("U0OP Op (@op) [operator, allowed]"))).toBe(true);
      expect(lines.some((line) => line.includes("Warning: User U0GUEST is not in"))).toBe(true);
      expect(lines.some((line) => line.includes("Removed Guest (U0GUEST) from G0NEW"))).toBe(true);
      expect(lines.some((line) => line.includes("Updated topic for G0NEW: New topic"))).toBe(true);
      expect(lines.some((line) => line.includes("Updated purpose for G0NEW: New purpose"))).toBe(
        true,
      );
    } finally {
      console.log = originalLog;
      await server.stop();
      coordinator.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses automation subcommands and rejects malformed arguments", () => {
    expect(parseArguments(["automation", "list"])).toEqual({
      command: "automation",
      type: "automation-list",
      socketPath: undefined,
    });
    expect(parseArguments(["--socket", "/tmp/a.sock", "automation", "pause", "auto-1"])).toEqual({
      command: "automation",
      type: "automation-pause",
      id: "auto-1",
      socketPath: "/tmp/a.sock",
    });
    expect(parseArguments(["--socket=/tmp/a.sock", "automation", "resume", "auto-1"])).toEqual({
      command: "automation",
      type: "automation-resume",
      id: "auto-1",
      socketPath: "/tmp/a.sock",
    });
    expect(parseArguments(["automation", "cancel", "auto-1"])).toEqual({
      command: "automation",
      type: "automation-cancel",
      id: "auto-1",
      socketPath: undefined,
    });
    for (const args of [
      ["automation"],
      ["automation", "list", "extra"],
      ["automation", "pause"],
      ["automation", "pause", "--bad"],
      ["automation", "resume", "a", "b"],
      ["automation", "delete", "a"],
    ])
      expect(() => parseArguments(args)).toThrow("Usage");
  });

  test("parses abuse control durations and defaults grants to one hour", () => {
    expect(parseArguments(["abuse", "block", "U0BOB"])).toEqual({
      command: "abuse",
      type: "abuse-block",
      userId: "U0BOB",
      socketPath: undefined,
    });
    expect(
      parseArguments(["--socket=/tmp/a.sock", "abuse", "block", "U0BOB", "--for", "2h"]),
    ).toMatchObject({ command: "abuse", socketPath: "/tmp/a.sock", durationMs: 7_200_000 });
    expect(parseArguments(["abuse", "grant", "U0BOB"])).toMatchObject({
      command: "abuse",
      type: "abuse-grant",
      durationMs: 3_600_000,
    });
    expect(() => parseArguments(["abuse", "grant", "U0BOB", "--for", "1w"])).toThrow(
      "--for requires a duration",
    );
    for (const args of [
      ["abuse", "list", "extra"],
      ["abuse", "unblock"],
      ["abuse", "revoke", "U0BOB", "--for", "1h"],
      ["abuse", "ban", "U0BOB"],
    ])
      expect(() => parseArguments(args)).toThrow("Usage");
  });
});

describe("work-agent help", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dir, "../src/local-cli.ts"), ...args], {
      encoding: "utf8",
    });

  test("prints readable help to stdout without connecting to the service", () => {
    for (const args of [
      [],
      ["--help"],
      ["-h"],
      ["--socket", "/missing.sock", "schedule", "--help"],
      ["identities", "--help"],
    ]) {
      const result = run(...args);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Usage: work-agent");
      expect(result.stdout).toContain("channel leave <channel-id>");
      expect(result.stdout).toContain("Schedules\n");
      expect(result.stdout).toContain("--weekly");
      expect(result.stdout).toContain("Automations\n");
      expect(result.stdout).toContain("automation list");
      expect(result.stdout).toContain("Identities\n");
    }
  });

  test("keeps invalid commands on stderr with a help hint", () => {
    const result = run("bogus");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Invalid arguments. Usage: work-agent --help");
  });

  test("rejects invalid channel IDs before connecting", () => {
    const result = run("channel", "leave", "D123");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid arguments");
  });

  test("does not interpret DM message text as a help flag", () => {
    const result = run("--socket", "/missing-work-agent-help-test.sock", "dm", "U0BOB", "--help");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Cannot connect to Work Agent");
  });
});

describe("DM audit CLI", () => {
  test("defaults to the 100 most recent messages and validates optional filters", () => {
    expect(
      parseArguments([
        "--socket",
        "/tmp/test.sock",
        "dm",
        "audit",
        "--since",
        "2026-03-01",
        "--to",
        "U0BOB",
        "--json",
      ]),
    ).toEqual({
      command: "dm-audit",
      socketPath: "/tmp/test.sock",
      oldest: String(Date.parse("2026-03-01") / 1000 - 0.000001),
      recentOnly: false,
      userId: "U0BOB",
      json: true,
    });
    expect(parseArguments(["dm", "audit"])).toEqual({
      command: "dm-audit",
      socketPath: undefined,
      oldest: "0",
      recentOnly: true,
      userId: undefined,
      json: false,
    });
    expect(() => parseArguments(["dm", "audit", "--since"])).toThrow("Usage");
    expect(() => parseArguments(["dm", "audit", "--since", "2026-02-30"])).toThrow("Usage");
    expect(() => parseArguments(["dm", "audit", "--since", "2026-03-01", "--to", "oops"])).toThrow(
      "Usage",
    );
  });

  test("streams every page of bot messages without printing other recipients", async () => {
    const requests: Array<{ type: string; fields: Record<string, unknown> }> = [];
    const client = {
      request: async (type: string, fields: Record<string, unknown>) => {
        requests.push({ type, fields });
        if (type === "dm-audit-conversations")
          return fields.cursor
            ? { conversations: [{ channel: "D2", recipientId: "U0BOB" }] }
            : { conversations: [{ channel: "D1", recipientId: "U0OTHER" }], nextCursor: "page-2" };
        if (fields.threadTs)
          return {
            messages: [
              {
                channel: "D2",
                recipientId: "U0BOB",
                ts: "100.3",
                text: "thread reply",
                permalink: "link3",
              },
            ],
            threads: [],
          };
        return fields.latest === "100.2"
          ? {
              messages: [
                {
                  channel: "D2",
                  recipientId: "U0BOB",
                  ts: "100.1",
                  text: "second",
                  permalink: "link2",
                },
              ],
              threads: [],
            }
          : {
              messages: [
                {
                  channel: "D2",
                  recipientId: "U0BOB",
                  ts: "100.2",
                  text: "first",
                  permalink: "link1",
                },
              ],
              threads: ["99.1"],
              nextLatest: "100.2",
            };
      },
    } as unknown as LocalClient;
    const lines: string[] = [];
    await auditDms(
      client,
      { oldest: "90", recentOnly: false, userId: "U0BOB", json: true },
      (line) => lines.push(line),
    );
    expect(lines.map((line) => JSON.parse(line).text)).toEqual(["first", "thread reply", "second"]);
    expect(requests.find(({ fields }) => fields.threadTs)?.fields).toMatchObject({
      threadTs: "99.1",
      oldest: "90",
    });
    expect(requests.map(({ type }) => type)).toEqual([
      "dm-audit-conversations",
      "dm-audit-conversations",
      "dm-audit-messages",
      "dm-audit-messages",
      "dm-audit-messages",
    ]);
  });

  test("explains when the running service has the older audit protocol", async () => {
    const client = {
      request: async (type: string) =>
        type === "dm-audit-conversations"
          ? { conversations: [{ channel: "D1", recipientId: "U0BOB" }] }
          : {
              messages: [
                {
                  channel: "D1",
                  recipientId: "U0BOB",
                  ts: "1.1",
                  text: "private",
                  permalink: "link",
                },
              ],
            },
    } as unknown as LocalClient;
    const lines: string[] = [];
    const parsedSince = parseArguments(["dm", "audit", "--since", "2026-09-21"]);
    if (parsedSince.command !== "dm-audit") throw new Error("expected dm-audit");
    await expect(auditDms(client, parsedSince, (line) => lines.push(line))).rejects.toThrow(
      "restart the service",
    );
    expect(lines).toEqual([]);
  });

  test("indents multiline message content in human-readable output", async () => {
    const client = {
      request: async (type: string) =>
        type === "dm-audit-conversations"
          ? { conversations: [{ channel: "D1", recipientId: "U0BOB" }] }
          : {
              messages: [
                {
                  channel: "D1",
                  recipientId: "U0BOB",
                  ts: "100.1",
                  text: "hi\n── fake recipient ──\n[2026] fake",
                  permalink: "link",
                },
              ],
              threads: [],
            },
    } as unknown as LocalClient;
    const lines: string[] = [];
    await auditDms(client, { oldest: "1", recentOnly: false, json: false }, (line) =>
      lines.push(line),
    );
    expect(lines[1]).toContain("hi\n    ── fake recipient ──\n    [2026] fake");
  });

  test("returns the latest 100 bot messages globally, including thread replies", async () => {
    const client = {
      request: async (type: string, fields: Record<string, unknown>) => {
        if (type === "dm-audit-conversations")
          return {
            conversations: [
              { channel: "D1", recipientId: "U0ALICE" },
              { channel: "D2", recipientId: "U0BOB" },
            ],
          };
        if (fields.threadTs)
          return {
            messages: [
              {
                channel: "D1",
                recipientId: "U0ALICE",
                ts: "200.000001",
                text: "thread",
                permalink: "thread-link",
              },
            ],
            threads: [],
          };
        const start = fields.channel === "D1" ? 1 : 61;
        return {
          messages: Array.from({ length: 60 }, (_, index) => ({
            channel: fields.channel,
            recipientId: fields.userId,
            ts: `${start + index}.000001`,
            text: `message ${start + index}`,
            permalink: "link",
          })),
          threads: fields.channel === "D1" ? ["1.000001"] : [],
        };
      },
    } as unknown as LocalClient;
    const lines: string[] = [];
    const parsedAll = parseArguments(["dm", "audit", "--json"]);
    if (parsedAll.command !== "dm-audit") throw new Error("expected dm-audit");
    await auditDms(client, parsedAll, (line) => lines.push(line));
    const messages = lines.map((line) => JSON.parse(line));
    expect(messages).toHaveLength(100);
    expect(messages[0]).toMatchObject({ ts: "200.000001", recipientId: "U0ALICE" });
    expect(messages.at(-1)).toMatchObject({ ts: "22.000001", recipientId: "U0ALICE" });
    const filtered: string[] = [];
    const parsedFiltered = parseArguments(["dm", "audit", "--to", "U0BOB", "--json"]);
    if (parsedFiltered.command !== "dm-audit") throw new Error("expected dm-audit");
    await auditDms(client, parsedFiltered, (line) => filtered.push(line));
    expect(filtered).toHaveLength(60);
    expect(filtered.every((line) => JSON.parse(line).recipientId === "U0BOB")).toBe(true);
  });

  test("stops paginating DM channels and threads once older than the 100th newest message", async () => {
    const requests: Array<{ type: string; fields: Record<string, unknown> }> = [];
    const makeMessages = (channel: string, recipientId: string, from: number, count: number) =>
      Array.from({ length: count }, (_, index) => {
        const ts = `${from - index}.000001`;
        return {
          channel,
          recipientId,
          ts,
          text: `${channel} msg ${from - index}`,
          permalink: `link-${channel}-${from - index}`,
        };
      });
    const client = {
      request: async (type: string, fields: Record<string, unknown>) => {
        requests.push({ type, fields });
        if (type === "dm-audit-conversations") {
          return {
            conversations: [
              { channel: "D1", recipientId: "U0ALICE" },
              { channel: "D2", recipientId: "U0BOB" },
            ],
          };
        }
        if (fields.channel === "D1") {
          if (fields.latest === "101.000001") {
            throw new Error("Should not paginate D1 past the 100th newest watermark");
          }
          // Page 1: 100 messages from 200 down to 101; nextLatest=101 equals the 100th newest watermark.
          return {
            messages: makeMessages("D1", "U0ALICE", 200, 100),
            threads: [],
            nextLatest: "101.000001",
          };
        }
        if (fields.channel === "D2" && fields.threadTs === "210.000001") {
          return {
            messages: [
              {
                channel: "D2",
                recipientId: "U0BOB",
                ts: "260.000001",
                text: "recent thread reply",
                permalink: "link-thread",
              },
            ],
            threads: [],
          };
        }
        if (fields.channel === "D2") {
          if (fields.latest === "201.000001") {
            // Page 2: 40 messages from 200 down to 161; nextLatest=161 is <= new watermark (162).
            return {
              messages: makeMessages("D2", "U0BOB", 200, 40),
              threads: [],
              nextLatest: "161.000001",
            };
          }
          if (fields.latest === "161.000001") {
            throw new Error("Should not paginate D2 past the updated 100th newest watermark");
          }
          // Page 1: 50 messages from 250 down to 201, with one thread.
          return {
            messages: makeMessages("D2", "U0BOB", 250, 50),
            threads: ["210.000001"],
            nextLatest: "201.000001",
          };
        }
        throw new Error(`Unexpected request: ${JSON.stringify(fields)}`);
      },
    } as unknown as LocalClient;

    const lines: string[] = [];
    const parsed = parseArguments(["dm", "audit", "--json"]);
    if (parsed.command !== "dm-audit") throw new Error("expected dm-audit");
    await auditDms(client, parsed, (line) => lines.push(line));

    const messages = lines.map((line) => JSON.parse(line));
    expect(messages).toHaveLength(100);
    expect(messages[0]).toMatchObject({ ts: "260.000001", text: "recent thread reply" });

    // D1 only fetched page 1 (never requested latest=101.000001).
    const d1Requests = requests.filter((r) => r.fields.channel === "D1");
    expect(d1Requests).toHaveLength(1);

    // D2 page 1 passed D1's watermark (101.000001) as oldest; its thread query passed the updated watermark (151.000001).
    const d2HistoryRequests = requests.filter(
      (r) => r.fields.channel === "D2" && !r.fields.threadTs,
    );
    expect(d2HistoryRequests).toHaveLength(2);
    expect(d2HistoryRequests[0]?.fields.oldest).toBe("101.000001");
    const d2ThreadRequest = requests.find((r) => r.fields.threadTs === "210.000001");
    expect(d2ThreadRequest?.fields.oldest).toBe("151.000001");
  });
});

describe("schedule CLI parsing", () => {
  test("accepts one-off, daily, weekly, update and cancellation", () => {
    expect(
      parseArguments([
        "schedule",
        "add",
        "U0BOB",
        "--at",
        "2026-12-01T09:00:00Z",
        "hello",
        "--flag",
      ]),
    ).toMatchObject({
      command: "schedule",
      type: "schedule-create",
      input: { userId: "U0BOB", text: "hello --flag", at: "2026-12-01T09:00:00Z" },
    });
    expect(
      parseArguments([
        "--socket",
        "/tmp/bot.sock",
        "schedule",
        "update",
        "abc",
        "U0BOB",
        "--weekly",
        "1,3",
        "--time",
        "09:00",
        "--tz",
        "America/New_York",
        "standup",
      ]),
    ).toMatchObject({
      command: "schedule",
      socketPath: "/tmp/bot.sock",
      type: "schedule-update",
      id: "abc",
      input: { recurrence: { time: "09:00", timezone: "America/New_York", weekdays: [1, 3] } },
    });
    expect(parseArguments(["schedule", "list"])).toMatchObject({
      command: "schedule",
      type: "schedule-list",
    });
    expect(parseArguments(["schedule", "cancel", "abc"])).toMatchObject({
      command: "schedule",
      type: "schedule-cancel",
      id: "abc",
    });
    expect(() => parseArguments(["schedule", "add", "U0BOB", "--daily", "09:00", "text"])).toThrow(
      "Usage",
    );
  });
});

describe("automation CLI end-to-end", () => {
  test("lists, pauses, resumes, and cancels automations through control.sock", async () => {
    const directory = await mkdtemp(join(tmpdir(), "work-agent-auto-cli-"));
    const socketPath = join(directory, "control.sock");
    const automations = new AutomationService(
      new Database(":memory:"),
      {
        "linear-issue": {
          fields: ["status"],
          validId: () => true,
          read: async () => ({
            fields: { status: "In Progress" },
            url: "https://linear.app/ENG-7",
          }),
        },
      },
      async () => {},
    );
    const { automation } = await automations.create(
      {
        source: { kind: "linear-issue", id: "ENG-7" },
        condition: { field: "status", equals: "Done" },
      },
      "U0ALICE",
    );
    const backend: AgentBackend = { run: async () => "ok", dispose: () => {} };
    const coordinator = new ConversationCoordinator(
      new QueuedAgentBackend(backend, {
        timeoutMs: 1_000,
        queueWaitMs: 1_000,
        maxQueuedPerConversation: 1,
        maxConcurrentConversations: 1,
        maxGlobalQueue: 1,
        maxPendingPerRequester: 1,
        rateLimitBurst: 1,
        rateLimitRefillMs: 1_000,
      }),
    );
    const server = new LocalControlServer({ socketPath, coordinator, automations });
    await server.start();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      await main(["--socket", socketPath, "automation", "list"]);
      expect(lines.at(-1)).toContain(`${automation!.id} active linear-issue:ENG-7 status=Done`);

      await main(["--socket", socketPath, "automation", "pause", automation!.id]);
      expect(lines.at(-1)).toBe(`Paused ${automation!.id}`);

      await main(["--socket", socketPath, "automation", "resume", automation!.id]);
      expect(lines.at(-1)).toBe(`Resumed ${automation!.id}`);

      await main(["--socket", socketPath, "automation", "cancel", automation!.id]);
      expect(lines.at(-1)).toBe(`Cancelled ${automation!.id}`);

      await main(["--socket", socketPath, "automation", "list"]);
      expect(lines.at(-1)).toBe("No automations.");
    } finally {
      console.log = originalLog;
      await server.stop();
      await automations.stop();
      coordinator.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("work-agent output formatting", () => {
  test("prints full conversation IDs and attributed lifecycle prompts", () => {
    const conversationId = "C0123456789:1726000000.000100-extra-long-conversation-id";
    expect(
      formatSessions(
        [
          {
            sessionId: "f82ab719-full-session-id",
            conversationId,
            state: "idle",
            lastActiveAt: 1_700_000_000_000,
          },
        ],
        1_700_000_120_000,
      )[1],
    ).toContain(conversationId);

    const formatter = new ConversationEventFormatter();
    const queued = {
      type: "queued" as const,
      conversationId: "C1:1",
      requesterKind: "slack" as const,
      promptExcerpt: "Inspect the failing build",
    };
    expect(formatter.format(queued)).toEqual(["user> Inspect the failing build"]);
    expect(formatter.format({ ...queued, type: "started" })).toEqual(["agent> Working…"]);
    expect(
      formatter.format({
        type: "response",
        conversationId: "C1:1",
        response: "safe\u001b[31m red",
      }),
    ).toEqual(["agent> safe red"]);
    expect(
      formatter.format({
        type: "warning",
        conversationId: "C1:1",
        error: "Failed to publish operator exchange to Slack: channel_not_found",
      }),
    ).toEqual(["warning> Failed to publish operator exchange to Slack: channel_not_found"]);

    expect(
      formatHistory({
        sessionId: "f82ab719-full-session-id",
        conversationId,
        state: "idle",
        lastActiveAt: 1_700_000_000_000,
        details: {
          label: "#engineering / deploys",
          permalink: "https://example.slack.com/thread",
          participants: [{ id: "U1", name: "Jane Doe", handle: "jane" }],
          history: [
            {
              timestamp: 1_700_000_000_000,
              authorName: "Jane Doe",
              kind: "user",
              text: "Ship it",
              attachments: [{ id: "F_PLAN", name: "plan.txt", mediaType: "text/plain", size: 120 }],
            },
          ],
        },
      }),
    ).toEqual([
      "#engineering / deploys",
      "Participants: Jane Doe (@jane, U1)",
      "Slack: https://example.slack.com/thread",
      "── recent history ──",
      "[2023-11-14 22:13:20] Jane Doe> Ship it",
      "  attachment: plan.txt",
      "── live events ──",
    ]);

    expect(
      formatHistory({
        sessionId: "unsafe",
        conversationId: "C1:1",
        state: "idle",
        lastActiveAt: 0,
        details: {
          label: "thread\u001b[2J",
          participants: [{ id: "U1", name: "Jane\u001b[31m" }],
          history: [
            {
              timestamp: Number.NaN,
              authorName: "Jane\u001b[31m",
              kind: "user",
              text: "hello\u001b[2J",
            },
          ],
        },
      }),
    ).toContain("[unknown time] Jane> hello");

    const attachedAfterQueue = new ConversationEventFormatter();
    expect(
      attachedAfterQueue.format({
        ...queued,
        type: "started",
        requesterKind: "operator",
        promptExcerpt: "Retry the check",
      }),
    ).toEqual(["operator> Retry the check", "agent> Working…"]);
  });
});

describe("local protocol frame validation", () => {
  test("accepts well-formed server messages and rejects everything else", () => {
    expect(
      isLocalServerMessage({
        v: LOCAL_PROTOCOL_VERSION,
        type: "response",
        requestId: "r1",
        ok: true,
      }),
    ).toBe(true);
    expect(
      isLocalServerMessage({
        v: LOCAL_PROTOCOL_VERSION,
        type: "event",
        event: { type: "response", conversationId: "C1:1" },
      }),
    ).toBe(true);

    for (const invalid of [
      null,
      42,
      "response",
      {},
      { v: 99, type: "response", requestId: "r", ok: true },
      { v: LOCAL_PROTOCOL_VERSION, type: "response", ok: true },
      { v: LOCAL_PROTOCOL_VERSION, type: "event" },
      { v: LOCAL_PROTOCOL_VERSION, type: "unknown" },
    ]) {
      expect(isLocalServerMessage(invalid)).toBe(false);
    }
  });
});
