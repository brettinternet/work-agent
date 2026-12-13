import type { Database } from "bun:sqlite";
import type { LogWriter } from "./log.ts";
import { migrateAppDatabase } from "./storage/app-db.ts";

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_PERSISTED_IDS = 500;

interface EventDeduplicatorOptions {
  ttlMs?: number;
  db?: Database;
  scope?: string;
  log?: LogWriter;
}

interface EventDeduplicatorRow {
  event_id: string;
  expires_at: number;
}

export class EventDeduplicator {
  private readonly expirations = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly db: Database | undefined;
  private readonly scope: string;

  constructor(options: EventDeduplicatorOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.db = options.db;
    this.scope = options.scope ?? "default";
    if (this.db) {
      migrateAppDatabase(this.db);
      this.load(Date.now());
    }
  }

  accept(ids: readonly string[], now = Date.now()): boolean {
    for (const [id, expiresAt] of this.expirations) {
      if (expiresAt <= now) this.expirations.delete(id);
    }

    if (ids.some((id) => this.expirations.has(id))) return false;

    const expiresAt = now + this.ttlMs;
    for (const id of ids) this.expirations.set(id, expiresAt);
    while (this.db && this.expirations.size > MAX_PERSISTED_IDS) {
      const oldest = this.expirations.keys().next().value;
      if (oldest === undefined) break;
      this.expirations.delete(oldest);
    }
    this.save();
    return true;
  }

  private load(now: number): void {
    if (!this.db) return;
    const rows = this.db
      .prepare(
        `SELECT event_id, expires_at
         FROM event_deduplicator
         WHERE scope = ? AND expires_at > ?
         ORDER BY seq ASC`,
      )
      .all(this.scope, now) as EventDeduplicatorRow[];
    for (const row of rows.slice(-MAX_PERSISTED_IDS)) {
      if (typeof row.event_id === "string" && Number.isFinite(row.expires_at)) {
        this.expirations.set(row.event_id, row.expires_at);
      }
    }
  }

  private save(): void {
    if (!this.db) return;
    try {
      const clear = this.db.prepare("DELETE FROM event_deduplicator WHERE scope = ?");
      const insert = this.db.prepare(
        "INSERT INTO event_deduplicator (scope, event_id, expires_at, seq) VALUES (?, ?, ?, ?)",
      );
      this.db.exec("BEGIN IMMEDIATE");
      try {
        clear.run(this.scope);
        let seq = 1;
        for (const [id, expiresAt] of this.expirations) {
          insert.run(this.scope, id, expiresAt, seq++);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {}
        throw error;
      }
    } catch {}
  }
}
