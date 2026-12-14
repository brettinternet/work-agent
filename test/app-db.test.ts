import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbuseGate } from "../src/abuse-gate.ts";
import { resolveServiceStatePaths } from "../src/application.ts";
import { AutomationService } from "../src/automations.ts";
import { EventDeduplicator } from "../src/event-deduplicator.ts";
import type { StructuredLog } from "../src/log.ts";
import { ScheduleService } from "../src/schedules.ts";
import { SlackCatchUpStore } from "../src/slack-catch-up-store.ts";
import {
  APP_SCHEMA_TABLES,
  LATEST_APP_SCHEMA_VERSION,
  migrateAppDatabase,
  openAppDatabase,
} from "../src/storage/app-db.ts";
import { migrateLegacyJsonStores } from "../src/storage/legacy-migration.ts";
import { ThreadReplyStore } from "../src/thread-reply-store.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("app.sqlite schema migrations", () => {
  test("applies versioned migrations idempotently, preserves SDB-88 conversations, and rejects future versions", () => {
    const dir = createTempDir("work-agent-app-db-");
    const dbPath = join(dir, "app.sqlite");

    // Simulate an SDB-88 app.sqlite with only slack_conversations (user_version = 0).
    const preMigration = new Database(dbPath, { create: true });
    preMigration.exec(`
      CREATE TABLE slack_conversations (
        conversation_key TEXT PRIMARY KEY,
        durable_id INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL
      );
      INSERT INTO slack_conversations (conversation_key, durable_id, last_active_at)
      VALUES ('C1:100', 42, 1710000000000);
    `);
    preMigration.close();

    const db = openAppDatabase(dbPath);
    try {
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(version).toBe(LATEST_APP_SCHEMA_VERSION);

      const tables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((row) => row.name),
      );
      for (const table of APP_SCHEMA_TABLES) {
        expect(tables.has(table)).toBe(true);
      }

      // Existing conversation row must be preserved.
      expect(
        db
          .prepare("SELECT conversation_key, durable_id, last_active_at FROM slack_conversations")
          .all(),
      ).toEqual([
        { conversation_key: "C1:100", durable_id: 42, last_active_at: 1_710_000_000_000 },
      ]);

      // Re-running migration is idempotent.
      migrateAppDatabase(db);
      expect(db.prepare("SELECT version, name FROM schema_migrations").all()).toEqual([
        { version: 1, name: "initial_runtime_stores" },
        { version: 2, name: "slack_dedicated_channel_watermarks" },
      ]);

      // Future schema version fails closed.
      db.exec(`PRAGMA user_version = ${LATEST_APP_SCHEMA_VERSION + 1}`);
      expect(() => migrateAppDatabase(db)).toThrow("newer than supported version");
    } finally {
      db.close();
    }
  });
});

describe("legacy JSON store migration", () => {
  test("migrates all 6 JSON stores without data loss, retains .migrated backups, and is idempotent", () => {
    const dir = createTempDir("work-agent-legacy-migrate-");
    const paths = resolveServiceStatePaths(join(dir, "control.sock"), {}, "darwin");
    const now = Date.now();
    const futureIso = new Date(now + 86_400_000).toISOString();
    const expiresIso = new Date(now + 30 * 86_400_000).toISOString();

    const abusePayload = {
      version: 1,
      blocks: [{ userId: "U0BLOCKED", kind: "block", createdAt: now - 10_000 }],
      grants: [{ userId: "U0GRANTED", createdAt: now - 5_000, until: now + 3_600_000 }],
    };
    const schedulesPayload = {
      version: 1,
      schedules: [
        {
          id: "sched-1",
          creatorId: "U0ALICE",
          authorId: "U0ALICE",
          userId: "U0BOB",
          text: "standup reminder",
          nextAt: futureIso,
          recurrence: { time: "09:00", timezone: "UTC", weekdays: [1, 3, 5] },
          status: "active" as const,
        },
      ],
    };
    const automationsPayload = {
      version: 1,
      automations: [
        {
          id: "auto-1",
          creatorId: "U0ALICE",
          source: { kind: "linear-issue", id: "ENG-42" },
          condition: { field: "status", equals: "Done" },
          recipientId: "U0ALICE",
          lastValue: "In Progress",
          nextAt: futureIso,
          expiresAt: expiresIso,
          status: "active" as const,
          failures: 1,
          errorNotified: false,
        },
      ],
    };
    const denialsPayload = {
      version: 1,
      expirations: [{ id: "U_DENIED:C1:1", expiresAt: now + 600_000 }],
    };
    const threadRepliesPayload = {
      pending: [["C1:10", { userId: "U0ALICE", expiresAt: now + 600_000 }]],
      owners: [["C1:10", { userId: "U0ALICE", expiresAt: now + 600_000 }]],
    };
    const catchUpPayload = {
      version: 1,
      lastReconciledAt: now - 120_000,
      processedMessages: [{ key: "D1:1709999900.000100", processedAt: now - 100_000 }],
    };

    writeFileSync(paths.abuseStatePath, JSON.stringify(abusePayload));
    writeFileSync(paths.schedulesPath, JSON.stringify(schedulesPayload));
    writeFileSync(paths.automationsPath, JSON.stringify(automationsPayload));
    writeFileSync(paths.denialStatePath, JSON.stringify(denialsPayload));
    writeFileSync(paths.threadReplyStatePath, JSON.stringify(threadRepliesPayload));
    writeFileSync(paths.catchUpStatePath, JSON.stringify(catchUpPayload));

    const db = openAppDatabase(join(dir, "app.sqlite"));
    try {
      const first = migrateLegacyJsonStores(db, paths, { now: () => now });
      expect(first.migrated).toHaveLength(6);
      expect(first.quarantined).toEqual([]);

      // Originals are renamed to .migrated backups with original contents intact.
      for (const originalPath of Object.values(paths)) {
        expect(existsSync(originalPath)).toBe(false);
        expect(existsSync(`${originalPath}.migrated`)).toBe(true);
      }
      expect(JSON.parse(readFileSync(`${paths.abuseStatePath}.migrated`, "utf8"))).toEqual(
        abusePayload,
      );

      // Second boot is a clean no-op.
      expect(migrateLegacyJsonStores(db, paths, { now: () => now })).toEqual({
        migrated: [],
        quarantined: [],
      });

      // Verify every store reads back the migrated state without data loss.
      const abuse = new AbuseGate({
        operatorUserIds: new Set(["U0OP"]),
        budgets: {
          standard: {
            maxToolCalls: 10,
            maxResearchCalls: 5,
            maxOutputCharacters: 1000,
            wallTimeMs: 1000,
          },
          elevated: {
            maxToolCalls: 20,
            maxResearchCalls: 10,
            maxOutputCharacters: 2000,
            wallTimeMs: 2000,
          },
        },
        db,
        now: () => now,
      });
      expect(abuse.isBlocked("U0BLOCKED")).toBe(true);
      expect(abuse.snapshot().grants).toEqual(abusePayload.grants);

      const schedules = new ScheduleService(
        db,
        async () => {},
        () => now,
      );
      expect(schedules.list("U0ALICE")).toEqual(schedulesPayload.schedules);

      const automations = new AutomationService(
        db,
        {},
        async () => {},
        () => now,
      );
      expect(automations.list("U0ALICE")).toEqual(automationsPayload.automations);

      const denials = new EventDeduplicator({ db, scope: "slack-denials" });
      expect(denials.accept(["U_DENIED:C1:1"], now + 1)).toBe(false);

      const replies = new ThreadReplyStore(db, () => now);
      expect(replies.expects("C1:10", "U0ALICE")).toBe(true);
      expect(replies.isOwner("C1:10", "U0ALICE")).toBe(true);

      const catchUp = new SlackCatchUpStore(db, now);
      expect(catchUp.lastReconciledAt).toBe(now - 120_000);
      expect(catchUp.hasProcessed("D1:1709999900.000100")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("fails closed on corrupt abuse-state.json without importing or renaming any files", () => {
    const dir = createTempDir("work-agent-legacy-corrupt-abuse-");
    const paths = resolveServiceStatePaths(join(dir, "control.sock"), {}, "darwin");
    writeFileSync(paths.abuseStatePath, "{corrupt json");
    writeFileSync(
      paths.schedulesPath,
      JSON.stringify({
        version: 1,
        schedules: [
          {
            id: "sched-1",
            creatorId: "U0ALICE",
            authorId: "U0ALICE",
            userId: "U0BOB",
            text: "hello",
            nextAt: new Date(Date.now() + 86_400_000).toISOString(),
            status: "active",
          },
        ],
      }),
    );

    const db = openAppDatabase(join(dir, "app.sqlite"));
    try {
      expect(() => migrateLegacyJsonStores(db, paths)).toThrow("Abuse state is unreadable");
      expect(existsSync(paths.abuseStatePath)).toBe(true);
      expect(existsSync(paths.schedulesPath)).toBe(true);
      expect(db.prepare("SELECT COUNT(*) as n FROM schedules").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  test("quarantines corrupt non-abuse JSON files and still migrates valid sibling files", () => {
    const dir = createTempDir("work-agent-legacy-corrupt-other-");
    const paths = resolveServiceStatePaths(join(dir, "control.sock"), {}, "darwin");
    const logs: StructuredLog[] = [];
    writeFileSync(paths.schedulesPath, "{bad json");
    writeFileSync(
      paths.catchUpStatePath,
      JSON.stringify({ version: 1, lastReconciledAt: 1_710_000_000_000, processedMessages: [] }),
    );

    const db = openAppDatabase(join(dir, "app.sqlite"));
    try {
      const result = migrateLegacyJsonStores(db, paths, {
        log: (entry) => logs.push(entry),
        now: () => 1_710_000_001_000,
      });
      expect(result.migrated).toEqual([`${paths.catchUpStatePath}.migrated`]);
      expect(result.quarantined).toEqual([`${paths.schedulesPath}.corrupt-1710000001000`]);
      expect(existsSync(`${paths.schedulesPath}.corrupt-1710000001000`)).toBe(true);
      expect(logs).toEqual([
        expect.objectContaining({
          event: "operator_error",
          component: "schedules",
          error_type: "CorruptScheduleStore",
          moved_to: `${paths.schedulesPath}.corrupt-1710000001000`,
        }),
      ]);
      expect(new SlackCatchUpStore(db, 0).lastReconciledAt).toBe(1_710_000_000_000);
    } finally {
      db.close();
    }
  });
});

describe("transactional crash-atomicity", () => {
  test("rolls back entire legacy migration transaction and leaves JSON files intact on mid-transaction failure", () => {
    const dir = createTempDir("work-agent-atomic-migration-");
    const paths = resolveServiceStatePaths(join(dir, "control.sock"), {}, "darwin");
    const now = 1_710_000_000_000;
    writeFileSync(
      paths.abuseStatePath,
      JSON.stringify({
        version: 1,
        blocks: [{ userId: "U0BLOCKED", kind: "block", createdAt: now }],
        grants: [],
      }),
    );
    writeFileSync(
      paths.catchUpStatePath,
      JSON.stringify({ version: 1, lastReconciledAt: now, processedMessages: [] }),
    );

    const db = openAppDatabase(join(dir, "app.sqlite"));
    try {
      // Simulate a failure on the final table insert inside the migration transaction.
      db.exec(`
        CREATE TRIGGER fail_catch_up_insert BEFORE INSERT ON slack_catch_up_meta
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-migration crash');
        END;
      `);

      expect(() => migrateLegacyJsonStores(db, paths, { now: () => now })).toThrow(
        "simulated mid-migration crash",
      );

      // Earlier table insert (abuse_blocks) must have been rolled back, and no files renamed.
      expect(db.prepare("SELECT COUNT(*) as n FROM abuse_blocks").get()).toEqual({ n: 0 });
      expect(existsSync(paths.abuseStatePath)).toBe(true);
      expect(existsSync(paths.catchUpStatePath)).toBe(true);
      expect(existsSync(`${paths.abuseStatePath}.migrated`)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("rolls back store writes atomically when a save fails mid-transaction", () => {
    const dir = createTempDir("work-agent-atomic-store-");
    const db = openAppDatabase(join(dir, "app.sqlite"));
    const now = Date.parse("2026-01-01T08:00:00Z");
    try {
      const schedules = new ScheduleService(
        db,
        async () => {},
        () => now,
      );
      const first = schedules.create(
        { userId: "U0BOB", text: "first", at: "2026-01-01T09:00:00Z" },
        "U0ALICE",
      );

      // Abort the second row insert inside the save transaction.
      db.exec(`
        CREATE TRIGGER fail_second_schedule BEFORE INSERT ON schedules
        WHEN NEW.text = 'second'
        BEGIN
          SELECT RAISE(ABORT, 'simulated disk error');
        END;
      `);

      expect(() =>
        schedules.create(
          { userId: "U0BOB", text: "second", at: "2026-01-01T10:00:00Z" },
          "U0ALICE",
        ),
      ).toThrow("simulated disk error");

      // Both DB and in-memory state must still contain the first schedule untouched.
      expect(schedules.list("U0ALICE").map((item) => item.id)).toEqual([first.id]);
      expect(db.prepare("SELECT id, text FROM schedules").all()).toEqual([
        { id: first.id, text: "first" },
      ]);
    } finally {
      db.close();
    }
  });
});
