import type { Database } from "bun:sqlite";
import type { LogWriter } from "./log.ts";
import { migrateAppDatabase } from "./storage/app-db.ts";

const MAX_PROCESSED_MESSAGES = 500;

interface CatchUpState {
  lastReconciledAt: number;
  processedMessages: Array<{ key: string; processedAt: number }>;
}

interface CatchUpMetaRow {
  last_reconciled_at: number;
}

interface CatchUpProcessedRow {
  message_key: string;
  processed_at: number;
}

export class SlackCatchUpStore {
  private state: CatchUpState;

  constructor(
    private readonly db: Database,
    now: number,
    _log?: LogWriter,
  ) {
    migrateAppDatabase(this.db);
    this.state = this.load(now);
  }

  get lastReconciledAt(): number {
    return this.state.lastReconciledAt;
  }

  hasProcessed(key: string): boolean {
    return this.state.processedMessages.some((message) => message.key === key);
  }

  markProcessed(key: string, processedAt: number): void {
    this.state.processedMessages = [
      ...this.state.processedMessages.filter((message) => message.key !== key),
      { key, processedAt },
    ].slice(-MAX_PROCESSED_MESSAGES);
    this.save();
  }

  markReconciled(reconciledAt: number, oldestRetainedAt: number): void {
    this.state = {
      lastReconciledAt: reconciledAt,
      processedMessages: this.state.processedMessages.filter(
        (message) => message.processedAt >= oldestRetainedAt,
      ),
    };
    this.save();
  }

  private load(now: number): CatchUpState {
    const meta = this.db
      .prepare("SELECT last_reconciled_at FROM slack_catch_up_meta WHERE id = 1")
      .get() as CatchUpMetaRow | null;
    if (meta && Number.isFinite(meta.last_reconciled_at)) {
      const rows = this.db
        .prepare("SELECT message_key, processed_at FROM slack_catch_up_processed ORDER BY seq ASC")
        .all() as CatchUpProcessedRow[];
      return {
        lastReconciledAt: meta.last_reconciled_at,
        processedMessages: rows
          .filter((row) => typeof row.message_key === "string" && Number.isFinite(row.processed_at))
          .map((row) => ({ key: row.message_key, processedAt: row.processed_at })),
      };
    }
    const initial: CatchUpState = {
      lastReconciledAt: now,
      processedMessages: [],
    };
    this.state = initial;
    this.save();
    return initial;
  }

  private save(): void {
    const upsertMeta = this.db.prepare(
      `INSERT INTO slack_catch_up_meta (id, last_reconciled_at) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET last_reconciled_at = excluded.last_reconciled_at`,
    );
    const clearProcessed = this.db.prepare("DELETE FROM slack_catch_up_processed");
    const insertProcessed = this.db.prepare(
      "INSERT INTO slack_catch_up_processed (message_key, processed_at, seq) VALUES (?, ?, ?)",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      upsertMeta.run(this.state.lastReconciledAt);
      clearProcessed.run();
      for (let i = 0; i < this.state.processedMessages.length; i++) {
        const message = this.state.processedMessages[i]!;
        insertProcessed.run(message.key, message.processedAt, i + 1);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
}
