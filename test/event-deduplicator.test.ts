import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventDeduplicator } from "../src/event-deduplicator.ts";
import { openAppDatabase } from "../src/storage/app-db.ts";

describe("EventDeduplicator", () => {
  test("accepts new IDs and rejects a duplicate ID", () => {
    const events = new EventDeduplicator();

    expect(events.accept(["event:one", "message:one"])).toBe(true);
    expect(events.accept(["event:one", "message:two"])).toBe(false);
    expect(events.accept(["event:two", "message:one"])).toBe(false);
  });

  test("reserves IDs before another request can accept them", async () => {
    const events = new EventDeduplicator();

    expect(
      await Promise.all([
        Promise.resolve().then(() => events.accept(["event:one"])),
        Promise.resolve().then(() => events.accept(["event:one"])),
      ]),
    ).toEqual([true, false]);
  });

  test("accepts IDs again after they expire", () => {
    const events = new EventDeduplicator({ ttlMs: 1_000 });

    expect(events.accept(["event:one"], 1_000)).toBe(true);
    expect(events.accept(["event:one"], 1_999)).toBe(false);
    expect(events.accept(["event:one"], 2_000)).toBe(true);
  });

  test("restores unexpired IDs from persistent state", () => {
    const directory = mkdtempSync(join(tmpdir(), "work-agent-deduplicator-"));
    const dbPath = join(directory, "app.sqlite");
    const now = Date.now();
    try {
      const db1 = openAppDatabase(dbPath);
      try {
        const first = new EventDeduplicator({ db: db1, scope: "slack-denials" });
        expect(first.accept(["event:one"], now)).toBe(true);
      } finally {
        db1.close();
      }

      const db2 = openAppDatabase(dbPath);
      try {
        const restarted = new EventDeduplicator({ db: db2, scope: "slack-denials" });
        expect(restarted.accept(["event:one"], now + 1)).toBe(false);
        const rows = db2
          .prepare(
            "SELECT event_id, expires_at FROM event_deduplicator WHERE scope = 'slack-denials'",
          )
          .all();
        expect(rows).toEqual([{ event_id: "event:one", expires_at: now + 10 * 60_000 }]);
      } finally {
        db2.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("does not restore expired IDs from persistent state", () => {
    const directory = mkdtempSync(join(tmpdir(), "work-agent-deduplicator-"));
    const dbPath = join(directory, "app.sqlite");
    const now = Date.now();
    try {
      const db1 = openAppDatabase(dbPath);
      try {
        const first = new EventDeduplicator({ ttlMs: 1, db: db1 });
        expect(first.accept(["event:one"], now)).toBe(true);
      } finally {
        db1.close();
      }

      const db2 = openAppDatabase(dbPath);
      try {
        const restarted = new EventDeduplicator({ ttlMs: 1, db: db2 });
        expect(restarted.accept(["event:one"], now + 1)).toBe(true);
      } finally {
        db2.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
