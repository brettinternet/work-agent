import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StructuredLog } from "../src/log.ts";
import {
  MAX_RETAINED_TERMINAL_SCHEDULES,
  nextOccurrence,
  ScheduleService,
  TERMINAL_SCHEDULE_RETENTION_MS,
} from "../src/schedules.ts";
import { openAppDatabase } from "../src/storage/app-db.ts";

const dbPath = () => join(mkdtempSync(join(tmpdir(), "work-agent-schedules-")), "app.sqlite");
const memDb = () => new Database(":memory:");
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("scheduled DMs", () => {
  test("persists creator ownership and lets operator manage all schedules", () => {
    const filename = dbPath();
    const db = openAppDatabase(filename);
    const service = new ScheduleService(db, async () => {});
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const created = service.create({ userId: "U0BOB", text: "hello", at }, "U0ALICE");
    expect(statSync(filename).mode & 0o777).toBe(0o600);
    const restored = new ScheduleService(db, async () => {});
    expect(restored.list("U0BOB")).toEqual([]);
    expect(() => restored.cancel(created.id, "U0BOB")).toThrow("not found");
    expect(restored.list("local-operator", true)).toHaveLength(1);
    const updated = restored.update(
      created.id,
      { userId: "U0BOB", text: "new", at },
      "local-operator",
      true,
    );
    expect(updated.creatorId).toBe("U0ALICE");
    expect(updated.authorId).toBe("local-operator");
    restored.cancel(created.id, "U0ALICE");
    expect(new ScheduleService(db, async () => {}).list("local-operator", true)).toEqual([]);
    db.close();
  });

  test("attributes administrator edits to the editor without changing ownership", async () => {
    const db = memDb();
    let now = Date.parse("2026-01-01T08:00:00Z");
    const senders: Array<string | undefined> = [];
    const service = new ScheduleService(
      db,
      async (_message, authorId) => {
        senders.push(authorId);
      },
      () => now,
    );
    const created = service.create(
      { userId: "U0BOB", text: "original", at: "2026-01-01T09:00:00Z" },
      "U0ALICE",
    );
    const edited = service.update(
      created.id,
      { userId: "", text: "operator edit", at: "2026-01-01T09:00:00Z" },
      "local-operator",
      true,
    );
    expect(edited).toMatchObject({
      creatorId: "U0ALICE",
      authorId: "local-operator",
      userId: "U0BOB",
    });
    now = Date.parse("2026-01-01T09:01:00Z");
    service.start();
    await tick();
    await service.stop();
    expect(senders).toEqual([undefined]);
  });

  test("uses local wall clock through DST and weekly weekdays", () => {
    expect(
      nextOccurrence(
        { time: "09:00", timezone: "America/New_York", weekdays: [1] },
        Date.parse("2026-03-06T15:00:00Z"),
      ),
    ).toBe("2026-03-09T13:00:00.000Z");
    expect(
      nextOccurrence(
        { time: "02:30", timezone: "America/New_York" },
        Date.parse("2026-03-08T05:00:00Z"),
      ),
    ).toBe("2026-03-09T06:30:00.000Z");
    expect(
      nextOccurrence(
        { time: "01:30", timezone: "America/New_York" },
        Date.parse("2026-11-01T05:30:00Z"),
      ),
    ).toBe("2026-11-01T06:30:00.000Z");
    expect(
      nextOccurrence(
        { time: "01:30", timezone: "America/New_York" },
        Date.parse("2026-11-01T05:30:00Z"),
        Date.parse("2026-11-01T05:30:00Z"),
      ),
    ).toBe("2026-11-02T06:30:00.000Z");
    // Half-hour DST (Australia/Lord_Howe: 02:00 -> 02:30 spring forward, 02:00 -> 01:30 fall back).
    expect(
      nextOccurrence(
        { time: "02:15", timezone: "Australia/Lord_Howe" },
        Date.parse("2026-10-03T15:00:00Z"),
      ),
    ).toBe("2026-10-04T15:15:00.000Z");
    expect(
      nextOccurrence(
        { time: "01:45", timezone: "Australia/Lord_Howe" },
        Date.parse("2026-04-04T14:30:00Z"),
      ),
    ).toBe("2026-04-04T14:45:00.000Z");
    expect(
      nextOccurrence(
        { time: "01:45", timezone: "Australia/Lord_Howe" },
        Date.parse("2026-04-04T14:45:00Z"),
      ),
    ).toBe("2026-04-04T15:15:00.000Z");
    // Midnight and 45-minute offset zone (Pacific/Chatham UTC+12:45 / +13:45).
    expect(
      nextOccurrence(
        { time: "00:00", timezone: "Pacific/Chatham" },
        Date.parse("2026-06-01T11:15:00Z"),
      ),
    ).toBe("2026-06-02T11:15:00.000Z");
  });

  test("computes weekly nextOccurrence in O(days) without minute-by-minute iteration", () => {
    const original = Intl.DateTimeFormat.prototype.formatToParts;
    let calls = 0;
    Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
      calls++;
      return original.apply(this, args);
    };
    try {
      const next = nextOccurrence(
        { time: "09:00", timezone: "America/New_York", weekdays: [1] },
        Date.parse("2026-03-02T14:01:00Z"), // Monday 09:01 EST -> next Monday 2026-03-09 09:00 EDT
      );
      expect(next).toBe("2026-03-09T13:00:00.000Z");
      expect(calls).toBeLessThanOrEqual(8);
    } finally {
      Intl.DateTimeFormat.prototype.formatToParts = original;
    }
  });

  test("prunes expired and excess completed or failed schedules while keeping active ones", () => {
    const db = openAppDatabase(dbPath());
    const base = Date.parse("2026-06-01T12:00:00Z");
    const oldTime = new Date(base - TERMINAL_SCHEDULE_RETENTION_MS - 60_000).toISOString();
    const insert = db.prepare(
      `INSERT INTO schedules (
        id, creator_id, author_id, user_id, text, next_at,
        recurrence_json, status, finished_at, last_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "active-1",
      "U0ALICE",
      "U0ALICE",
      "U0BOB",
      "still active",
      new Date(base + 3_600_000).toISOString(),
      null,
      "active",
      null,
      null,
    );
    insert.run(
      "old-completed",
      "U0ALICE",
      "U0ALICE",
      "U0BOB",
      "old done",
      oldTime,
      null,
      "completed",
      null,
      null,
    );
    insert.run(
      "old-failed",
      "U0ALICE",
      "U0ALICE",
      "U0BOB",
      "old failed",
      oldTime,
      null,
      "failed",
      oldTime,
      null,
    );
    for (let i = 0; i < MAX_RETAINED_TERMINAL_SCHEDULES + 10; i++) {
      const finishedAt = new Date(
        base - (MAX_RETAINED_TERMINAL_SCHEDULES + 10 - i) * 1000,
      ).toISOString();
      insert.run(
        `recent-${i}`,
        "U0ALICE",
        "U0ALICE",
        "U0BOB",
        `done ${i}`,
        finishedAt,
        null,
        i % 2 === 0 ? "completed" : "failed",
        finishedAt,
        null,
      );
    }

    const service = new ScheduleService(
      db,
      async () => {},
      () => base,
    );
    // Trigger a save so disk is pruned too.
    service.create(
      { userId: "U0BOB", text: "new active", at: new Date(base + 7_200_000).toISOString() },
      "U0ALICE",
    );
    const persisted = db.prepare("SELECT id, status FROM schedules").all() as Array<{
      id: string;
      status: string;
    }>;
    const ids = new Set(persisted.map((item) => item.id));
    expect(ids.has("active-1")).toBe(true);
    expect(ids.has("old-completed")).toBe(false);
    expect(ids.has("old-failed")).toBe(false);
    expect(ids.has("recent-0")).toBe(false);
    expect(ids.has(`recent-${MAX_RETAINED_TERMINAL_SCHEDULES + 9}`)).toBe(true);
    expect(persisted.filter((item) => item.status !== "active")).toHaveLength(
      MAX_RETAINED_TERMINAL_SCHEDULES,
    );
    db.close();
  });

  test("claims due slots before send, handles failures and restart without replay", async () => {
    const db = openAppDatabase(dbPath());
    let now = Date.parse("2026-01-01T08:00:00Z");
    const sent: unknown[] = [];
    const service = new ScheduleService(
      db,
      async (message, creator) => {
        sent.push({
          message,
          creator,
          disk: db.prepare("SELECT text, status FROM schedules").all(),
        });
        if (message.text === "fail") throw new Error("offline");
      },
      () => now,
    );
    service.create({ userId: "U0BOB", text: "hello", at: "2026-01-01T09:00:00Z" }, "U0ALICE");
    service.create({ userId: "U0BOB", text: "fail", at: "2026-01-01T09:00:00Z" }, "local-operator");
    service.create(
      { userId: "U0BOB", text: "daily", recurrence: { time: "09:00", timezone: "UTC" } },
      "U0ALICE",
    );
    now = Date.parse("2026-01-01T09:01:00Z");
    service.start();
    await tick();
    await service.stop();
    expect(sent).toHaveLength(3);
    expect((sent[0] as any).disk.find((item: any) => item.text === "hello").status).toBe(
      "completed",
    );
    expect(
      service
        .list("local-operator", true)
        .map((item) => item.status)
        .sort(),
    ).toEqual(["active", "completed", "failed"]);
    const restarted = new ScheduleService(
      db,
      async () => {
        throw new Error("duplicate");
      },
      () => now,
    );
    restarted.start();
    await tick();
    await restarted.stop();
    expect(restarted.list("U0ALICE").find((item) => item.text === "daily")?.nextAt).toBe(
      "2026-01-02T09:00:00.000Z",
    );
    db.close();
  });

  test("sends overdue one-offs after restart and coalesces missed recurring slots", async () => {
    const db = openAppDatabase(dbPath());
    let now = Date.parse("2026-01-01T08:00:00Z");
    const initial = new ScheduleService(
      db,
      async () => {},
      () => now,
    );
    initial.create({ userId: "U0BOB", text: "once", at: "2026-01-01T09:00:00Z" }, "U0ALICE");
    initial.create(
      { userId: "U0BOB", text: "daily", recurrence: { time: "09:00", timezone: "UTC" } },
      "U0ALICE",
    );
    now = Date.parse("2026-01-05T12:00:00Z");
    const sent: string[] = [];
    const restarted = new ScheduleService(
      db,
      async (message) => {
        sent.push(message.text);
      },
      () => now,
    );
    restarted.start();
    await tick();
    await restarted.stop();
    expect(sent).toEqual(["once", "daily"]);
    expect(restarted.list("U0ALICE").find((item) => item.text === "daily")?.nextAt).toBe(
      "2026-01-06T09:00:00.000Z",
    );
    db.close();
  });

  test("does not claim a due slot when persistence fails", async () => {
    const db = openAppDatabase(dbPath());
    let now = Date.parse("2026-01-01T08:00:00Z");
    const sent: string[] = [];
    const service = new ScheduleService(
      db,
      async (message) => {
        sent.push(message.text);
      },
      () => now,
    );
    service.create({ userId: "U0BOB", text: "once", at: "2026-01-01T09:00:00Z" }, "U0ALICE");
    (service as any).save = () => {
      throw new Error("disk full");
    };
    now = Date.parse("2026-01-01T09:01:00Z");
    service.start();
    await tick();
    expect(sent).toEqual([]);
    expect(service.list("U0ALICE")[0]!.status).toBe("active");
    await service.stop();
    const restarted = new ScheduleService(
      db,
      async (message) => {
        sent.push(message.text);
      },
      () => now,
    );
    restarted.start();
    await tick();
    await restarted.stop();
    expect(sent).toEqual(["once"]);
    db.close();
  });

  test("keeps today's recurring slot after a late delivery before its scheduled time", async () => {
    const db = openAppDatabase(dbPath());
    let now = Date.parse("2026-01-01T08:00:00Z");
    new ScheduleService(
      db,
      async () => {},
      () => now,
    ).create(
      { userId: "U0BOB", text: "daily", recurrence: { time: "09:00", timezone: "UTC" } },
      "U0ALICE",
    );
    now = Date.parse("2026-01-02T08:00:00Z");
    const sent: string[] = [];
    const restarted = new ScheduleService(
      db,
      async (message) => {
        sent.push(message.text);
      },
      () => now,
    );
    restarted.start();
    await tick();
    await restarted.stop();
    expect(sent).toEqual(["daily"]);
    expect(restarted.list("U0ALICE")[0]!.nextAt).toBe("2026-01-02T09:00:00.000Z");
    db.close();
  });

  test("rejects ambiguous, invalid, or past schedules", () => {
    const service = new ScheduleService(memDb(), async () => {});
    expect(() =>
      service.create({ userId: "C123", text: "hi", at: "2027-01-01T00:00:00Z" }, "U0A"),
    ).toThrow("Recipient");
    expect(() =>
      service.create({ userId: "U0BOB", text: "hi", at: "2020-01-01T00:00:00Z" }, "U0A"),
    ).toThrow("future");
    expect(() =>
      service.create(
        { userId: "U0BOB", text: "hi", recurrence: { time: "9am", timezone: "UTC" } },
        "U0A",
      ),
    ).toThrow("HH:mm");
  });

  test("skips or fails disallowed user schedules while local-operator schedules still fire", async () => {
    const db = memDb();
    let now = Date.parse("2026-01-01T08:00:00Z");
    const allowed = new Set(["U0ALICE"]);
    const sent: string[] = [];
    const service = new ScheduleService(
      db,
      async (message) => {
        sent.push(message.text);
      },
      () => now,
      (creatorId) => allowed.has(creatorId),
    );
    const once = service.create(
      { userId: "U0BOB", text: "alice once", at: "2026-01-01T09:00:00Z" },
      "U0ALICE",
    );
    const daily = service.create(
      { userId: "U0BOB", text: "alice daily", recurrence: { time: "09:00", timezone: "UTC" } },
      "U0ALICE",
    );
    service.create(
      { userId: "U0BOB", text: "operator once", at: "2026-01-01T09:00:00Z" },
      "local-operator",
    );
    allowed.delete("U0ALICE");
    now = Date.parse("2026-01-01T09:01:00Z");
    service.start();
    await tick();
    await service.stop();

    expect(sent).toEqual(["operator once"]);
    const items = service.list("local-operator", true);
    expect(items.find((item) => item.id === once.id)).toMatchObject({
      status: "failed",
      lastError: "Schedule creator is not allowed",
    });
    expect(items.find((item) => item.id === daily.id)).toMatchObject({
      status: "active",
      nextAt: "2026-01-02T09:00:00.000Z",
      lastError: "Schedule creator is not allowed",
    });
  });

  test("emits structured operator_error logs on delivery failure without leaking message text", async () => {
    const db = memDb();
    let now = Date.parse("2026-01-01T08:00:00Z");
    const logs: StructuredLog[] = [];
    const secretText = "top-secret-schedule-payload";
    const service = new ScheduleService(
      db,
      async () => {
        throw new TypeError(`Slack failed for ${secretText}`);
      },
      () => now,
      () => true,
      (record) => logs.push(record),
    );
    service.create(
      { userId: "U0BOB", text: secretText, recurrence: { time: "09:00", timezone: "UTC" } },
      "U0ALICE",
    );
    now = Date.parse("2026-01-01T09:01:00Z");
    service.start();
    await tick();
    await service.stop();

    expect(logs).toEqual([
      {
        event: "operator_error",
        component: "schedules",
        message: "Scheduled DM delivery failed",
        error_type: "TypeError",
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(secretText);
  });
});
