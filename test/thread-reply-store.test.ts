import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAppDatabase } from "../src/storage/app-db.ts";
import { ThreadReplyStore } from "../src/thread-reply-store.ts";

describe("ThreadReplyStore", () => {
  test("persists addressed turns across restarts and expires them after a day", () => {
    const directory = mkdtempSync(join(tmpdir(), "slack-thread-replies-"));
    try {
      const dbPath = join(directory, "app.sqlite");
      let now = 100_000;
      const db1 = openAppDatabase(dbPath);
      try {
        const store = new ThreadReplyStore(db1, () => now);
        store.setOwner("C1:1", "U_BRETT");
        store.set("C1:1", "U_BRETT");
        expect(store.isOwner("C1:1", "U_CFB")).toBe(false);
        expect(store.expects("C1:1", "U_CFB")).toBe(false);
      } finally {
        db1.close();
      }

      const db2 = openAppDatabase(dbPath);
      try {
        const restarted = new ThreadReplyStore(db2, () => now);
        expect(restarted.isOwner("C1:1", "U_BRETT")).toBe(true);
        expect(restarted.expects("C1:1", "U_BRETT")).toBe(true);
        now += 24 * 60 * 60 * 1_000;
        expect(new ThreadReplyStore(db2, () => now).isOwner("C1:1", "U_BRETT")).toBe(false);
        expect(new ThreadReplyStore(db2, () => now).expects("C1:1", "U_BRETT")).toBe(false);
        restarted.clear("C1:1");
        expect(new ThreadReplyStore(db2, () => now).expects("C1:1", "U_BRETT")).toBe(false);
      } finally {
        db2.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps routing in memory when the database cannot be written", () => {
    const db = new Database(":memory:");
    const store = new ThreadReplyStore(db);
    db.close();
    store.set("C1:1", "U_BRETT");
    expect(store.expects("C1:1", "U_BRETT")).toBe(true);
    store.clear("C1:1");
    expect(store.expects("C1:1", "U_BRETT")).toBe(false);
  });
});
