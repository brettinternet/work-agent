import type { Database } from "bun:sqlite";
import type { LogWriter } from "./log.ts";
import { migrateAppDatabase } from "./storage/app-db.ts";

const REPLY_WINDOW_MS = 24 * 60 * 60 * 1_000;
const MAX_PENDING_THREADS = 500;

interface PendingReply {
  userId: string;
  expiresAt: number;
}

interface ThreadReplyRow {
  kind: "pending" | "owner";
  thread_id: string;
  user_id: string;
  expires_at: number;
}

/** Persists the one respondent expected in each bot-owned thread. Expired turns are never accepted. */
export class ThreadReplyStore {
  private readonly pending = new Map<string, PendingReply>();
  private readonly owners = new Map<string, PendingReply>();

  constructor(
    private readonly db?: Database,
    private readonly now: () => number = Date.now,
    _log?: LogWriter,
  ) {
    if (!this.db) return;
    migrateAppDatabase(this.db, this.now);
    const rows = this.db
      .prepare(
        `SELECT kind, thread_id, user_id, expires_at
         FROM thread_replies
         WHERE expires_at > ?
         ORDER BY seq ASC`,
      )
      .all(this.now()) as ThreadReplyRow[];
    for (const row of rows) {
      const target = row.kind === "owner" ? this.owners : this.pending;
      target.set(row.thread_id, { userId: row.user_id, expiresAt: row.expires_at });
    }
  }

  hasOwner(thread: string): boolean {
    const owner = this.owners.get(thread);
    return Boolean(owner && owner.expiresAt > this.now());
  }

  isOwner(thread: string, userId: string): boolean {
    const owner = this.owners.get(thread);
    return owner?.userId === userId && owner.expiresAt > this.now();
  }

  setOwner(thread: string, userId: string): void {
    this.owners.delete(thread);
    this.owners.set(thread, { userId, expiresAt: this.now() + REPLY_WINDOW_MS });
    for (const [key, owner] of this.owners) {
      if (owner.expiresAt <= this.now()) this.owners.delete(key);
    }
    while (this.owners.size > MAX_PENDING_THREADS)
      this.owners.delete(this.owners.keys().next().value!);
    this.save();
  }

  expects(thread: string, userId: string): boolean {
    const reply = this.pending.get(thread);
    if (reply && reply.expiresAt <= this.now()) {
      this.clear(thread);
      return false;
    }
    return reply?.userId === userId;
  }

  set(thread: string, userId: string): void {
    this.pending.delete(thread);
    this.pending.set(thread, { userId, expiresAt: this.now() + REPLY_WINDOW_MS });
    for (const [key, reply] of this.pending) {
      if (reply.expiresAt <= this.now()) this.pending.delete(key);
    }
    while (this.pending.size > MAX_PENDING_THREADS)
      this.pending.delete(this.pending.keys().next().value!);
    this.save();
  }

  clear(thread: string): void {
    if (this.pending.delete(thread)) this.save();
  }

  private save(): void {
    if (!this.db) return;
    try {
      const clear = this.db.prepare("DELETE FROM thread_replies");
      const insert = this.db.prepare(
        "INSERT INTO thread_replies (kind, thread_id, user_id, expires_at, seq) VALUES (?, ?, ?, ?, ?)",
      );
      this.db.exec("BEGIN IMMEDIATE");
      try {
        clear.run();
        let seq = 1;
        for (const [thread, reply] of this.pending) {
          insert.run("pending", thread, reply.userId, reply.expiresAt, seq++);
        }
        seq = 1;
        for (const [thread, owner] of this.owners) {
          insert.run("owner", thread, owner.userId, owner.expiresAt, seq++);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    } catch {
      // Keep routing in memory if the database temporarily becomes unavailable.
    }
  }
}
