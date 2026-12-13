import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { z } from "zod";
import { MAX_DIRECT_MESSAGE_CHARACTERS } from "../direct-message-tool.ts";
import { type LogWriter, type OperatorErrorLog, writeStructuredLog } from "../log.ts";
import { migrateAppDatabase } from "./app-db.ts";

export interface LegacyJsonStatePaths {
  abuseStatePath: string;
  schedulesPath: string;
  automationsPath: string;
  denialStatePath: string;
  threadReplyStatePath: string;
  catchUpStatePath: string;
}

export interface LegacyMigrationResult {
  migrated: string[];
  quarantined: string[];
}

export interface LegacyMigrationOptions {
  log?: LogWriter;
  now?: () => number;
}

const isoDateString = z.string().refine((value) => Number.isFinite(Date.parse(value)));

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const storedRecurrenceSchema = z
  .object({
    time: z.string(),
    timezone: z.string(),
    weekdays: z.array(z.number()).optional(),
  })
  .refine(
    (value) =>
      /^([01]\d|2[0-3]):[0-5]\d$/.test(value.time) &&
      validZone(value.timezone) &&
      (value.weekdays === undefined ||
        (value.weekdays.length > 0 &&
          value.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6))),
  );

const storedScheduleStoreSchema = z.object({
  version: z.literal(1),
  schedules: z.array(
    z.object({
      id: z.string().min(1),
      creatorId: z.string().min(1),
      authorId: z.string().min(1),
      userId: z.string().regex(/^[UW][A-Z0-9]{2,}$/),
      text: z.string().min(1).max(MAX_DIRECT_MESSAGE_CHARACTERS),
      nextAt: isoDateString,
      recurrence: storedRecurrenceSchema.optional(),
      status: z.enum(["active", "completed", "failed"]),
      finishedAt: isoDateString.optional(),
      lastError: z.string().optional(),
    }),
  ),
});

const storedAutomationStoreSchema = z.object({
  version: z.literal(1),
  automations: z.array(
    z.object({
      id: z.string(),
      creatorId: z.string(),
      source: z.object({ kind: z.string(), id: z.string() }),
      condition: z.object({ field: z.string(), equals: z.string() }),
      recipientId: z.string(),
      lastValue: z.string(),
      nextAt: isoDateString,
      expiresAt: isoDateString,
      status: z.enum(["active", "paused", "completed"]),
      completedAt: isoDateString.optional(),
      failures: z.number().int().nonnegative(),
      errorNotified: z.boolean(),
    }),
  ),
});

const storedAbuseStateSchema = z.object({
  version: z.literal(1),
  blocks: z.array(
    z.object({
      userId: z.string(),
      kind: z.enum(["block", "cooldown"]),
      createdAt: z.number(),
      until: z.number().optional(),
    }),
  ),
  grants: z.array(
    z.object({
      userId: z.string(),
      createdAt: z.number(),
      until: z.number(),
    }),
  ),
});

interface PendingQuarantine {
  path: string;
  component: OperatorErrorLog["component"];
  errorType: string;
  message: string;
}

function parseThreadReplyEntries(
  entries: unknown,
): Array<{ threadId: string; userId: string; expiresAt: number }> {
  if (!Array.isArray(entries)) return [];
  const result: Array<{ threadId: string; userId: string; expiresAt: number }> = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
    const reply: unknown = entry[1];
    if (
      reply &&
      typeof reply === "object" &&
      "userId" in reply &&
      typeof reply.userId === "string" &&
      "expiresAt" in reply &&
      typeof reply.expiresAt === "number" &&
      Number.isFinite(reply.expiresAt)
    ) {
      result.push({ threadId: entry[0], userId: reply.userId, expiresAt: reply.expiresAt });
    }
  }
  return result;
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function backupPathFor(path: string, now: () => number): string {
  const primary = `${path}.migrated`;
  if (!existsSync(primary)) return primary;
  return `${path}.migrated.${now()}`;
}

/**
 * Imports any existing legacy JSON flat-file stores transactionally into `app.sqlite`
 * and renames each imported original to `<file>.migrated` (never deleting user data).
 *
 * `abuse-state.json` fails closed if unreadable or invalid so users are never silently unblocked.
 * Corrupt non-abuse legacy files are quarantined aside (`<file>.corrupt-<timestamp>`) and logged.
 */
export function migrateLegacyJsonStores(
  db: Database,
  paths: LegacyJsonStatePaths,
  options: LegacyMigrationOptions = {},
): LegacyMigrationResult {
  migrateAppDatabase(db, options.now);
  const log = options.log ?? writeStructuredLog;
  const now = options.now ?? Date.now;

  const filesToMigrate: string[] = [];
  const toQuarantine: PendingQuarantine[] = [];

  // 1. Abuse state (fail-closed)
  let abuseData: z.infer<typeof storedAbuseStateSchema> | undefined;
  if (existsSync(paths.abuseStatePath)) {
    let raw: unknown;
    try {
      raw = readJsonFile(paths.abuseStatePath);
    } catch {
      throw new Error(`Abuse state is unreadable; repair or remove ${paths.abuseStatePath}`);
    }
    const parsed = storedAbuseStateSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Abuse state is invalid; repair or remove ${paths.abuseStatePath}`);
    }
    abuseData = parsed.data;
    filesToMigrate.push(paths.abuseStatePath);
  }

  // 2. Schedules
  let scheduleData: z.infer<typeof storedScheduleStoreSchema> | undefined;
  if (existsSync(paths.schedulesPath)) {
    try {
      const parsed = storedScheduleStoreSchema.safeParse(readJsonFile(paths.schedulesPath));
      if (!parsed.success) throw new Error("Invalid schedule store");
      scheduleData = parsed.data;
      filesToMigrate.push(paths.schedulesPath);
    } catch {
      toQuarantine.push({
        path: paths.schedulesPath,
        component: "schedules",
        errorType: "CorruptScheduleStore",
        message: "Schedule store unreadable; moved aside",
      });
    }
  }

  // 3. Automations
  let automationData: z.infer<typeof storedAutomationStoreSchema> | undefined;
  if (existsSync(paths.automationsPath)) {
    try {
      const parsed = storedAutomationStoreSchema.safeParse(readJsonFile(paths.automationsPath));
      if (!parsed.success) throw new Error("Invalid automation store");
      automationData = parsed.data;
      filesToMigrate.push(paths.automationsPath);
    } catch {
      toQuarantine.push({
        path: paths.automationsPath,
        component: "automations",
        errorType: "CorruptAutomationStore",
        message: "Automation store unreadable; moved aside",
      });
    }
  }

  // 4. Event deduplicator (slack-denials)
  let denialData: Array<{ id: string; expiresAt: number }> | undefined;
  if (existsSync(paths.denialStatePath)) {
    try {
      const raw = readJsonFile(paths.denialStatePath) as {
        version?: unknown;
        expirations?: unknown;
      } | null;
      if (!raw || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.expirations)) {
        throw new Error("Invalid event deduplicator state");
      }
      denialData = raw.expirations.filter(
        (entry): entry is { id: string; expiresAt: number } =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as { id?: unknown }).id === "string" &&
          typeof (entry as { expiresAt?: unknown }).expiresAt === "number" &&
          Number.isFinite((entry as { expiresAt: number }).expiresAt),
      );
      filesToMigrate.push(paths.denialStatePath);
    } catch {
      toQuarantine.push({
        path: paths.denialStatePath,
        component: "slack",
        errorType: "CorruptEventDeduplicatorStore",
        message: "Event deduplicator store unreadable; moved aside",
      });
    }
  }

  // 5. Thread replies
  let threadReplyData:
    | {
        pending: Array<{ threadId: string; userId: string; expiresAt: number }>;
        owners: Array<{ threadId: string; userId: string; expiresAt: number }>;
      }
    | undefined;
  if (existsSync(paths.threadReplyStatePath)) {
    try {
      const raw = readJsonFile(paths.threadReplyStatePath) as {
        pending?: unknown;
        owners?: unknown;
      } | null;
      if (!raw || typeof raw !== "object" || !Array.isArray(raw.pending)) {
        throw new Error("Invalid pending thread replies");
      }
      threadReplyData = {
        pending: parseThreadReplyEntries(raw.pending),
        owners: parseThreadReplyEntries(raw.owners ?? []),
      };
      filesToMigrate.push(paths.threadReplyStatePath);
    } catch {
      toQuarantine.push({
        path: paths.threadReplyStatePath,
        component: "slack",
        errorType: "CorruptThreadReplyStore",
        message: "Thread reply store unreadable; moved aside",
      });
    }
  }

  // 6. Slack catch-up
  let catchUpData:
    | {
        lastReconciledAt: number;
        processedMessages: Array<{ key: string; processedAt: number }>;
      }
    | undefined;
  if (existsSync(paths.catchUpStatePath)) {
    try {
      const raw = readJsonFile(paths.catchUpStatePath) as {
        version?: unknown;
        lastReconciledAt?: unknown;
        processedMessages?: unknown;
      } | null;
      if (
        !raw ||
        typeof raw !== "object" ||
        raw.version !== 1 ||
        typeof raw.lastReconciledAt !== "number" ||
        !Number.isFinite(raw.lastReconciledAt) ||
        !Array.isArray(raw.processedMessages)
      ) {
        throw new Error("Invalid catch-up state");
      }
      catchUpData = {
        lastReconciledAt: raw.lastReconciledAt,
        processedMessages: raw.processedMessages.filter(
          (entry): entry is { key: string; processedAt: number } =>
            Boolean(entry) &&
            typeof entry === "object" &&
            typeof (entry as { key?: unknown }).key === "string" &&
            typeof (entry as { processedAt?: unknown }).processedAt === "number" &&
            Number.isFinite((entry as { processedAt: number }).processedAt),
        ),
      };
      filesToMigrate.push(paths.catchUpStatePath);
    } catch {
      toQuarantine.push({
        path: paths.catchUpStatePath,
        component: "slack",
        errorType: "CorruptCatchUpStore",
        message: "Slack catch-up store unreadable; moved aside",
      });
    }
  }

  // Import all valid legacy files atomically in one transaction.
  if (filesToMigrate.length > 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (abuseData) {
        const insertBlock = db.prepare(
          "INSERT OR IGNORE INTO abuse_blocks (user_id, kind, created_at, until) VALUES (?, ?, ?, ?)",
        );
        for (const block of abuseData.blocks) {
          insertBlock.run(block.userId, block.kind, block.createdAt, block.until ?? null);
        }
        const insertGrant = db.prepare(
          "INSERT OR IGNORE INTO abuse_grants (user_id, created_at, until) VALUES (?, ?, ?)",
        );
        for (const grant of abuseData.grants) {
          insertGrant.run(grant.userId, grant.createdAt, grant.until);
        }
      }

      if (scheduleData) {
        const insertSchedule = db.prepare(
          `INSERT OR IGNORE INTO schedules (
            id, creator_id, author_id, user_id, text, next_at,
            recurrence_json, status, finished_at, last_error
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const item of scheduleData.schedules) {
          insertSchedule.run(
            item.id,
            item.creatorId,
            item.authorId,
            item.userId,
            item.text,
            item.nextAt,
            item.recurrence ? JSON.stringify(item.recurrence) : null,
            item.status,
            item.finishedAt ?? null,
            item.lastError ?? null,
          );
        }
      }

      if (automationData) {
        const insertAutomation = db.prepare(
          `INSERT OR IGNORE INTO automations (
            id, creator_id, source_kind, source_id, condition_field, condition_equals,
            recipient_id, last_value, next_at, expires_at, status, completed_at,
            failures, error_notified
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const item of automationData.automations) {
          insertAutomation.run(
            item.id,
            item.creatorId,
            item.source.kind,
            item.source.id,
            item.condition.field,
            item.condition.equals,
            item.recipientId,
            item.lastValue,
            item.nextAt,
            item.expiresAt,
            item.status,
            item.completedAt ?? null,
            item.failures,
            item.errorNotified ? 1 : 0,
          );
        }
      }

      if (denialData) {
        const insertDenial = db.prepare(
          "INSERT OR IGNORE INTO event_deduplicator (scope, event_id, expires_at, seq) VALUES (?, ?, ?, ?)",
        );
        for (let i = 0; i < denialData.length; i++) {
          const entry = denialData[i]!;
          insertDenial.run("slack-denials", entry.id, entry.expiresAt, i + 1);
        }
      }

      if (threadReplyData) {
        const insertReply = db.prepare(
          "INSERT OR IGNORE INTO thread_replies (kind, thread_id, user_id, expires_at, seq) VALUES (?, ?, ?, ?, ?)",
        );
        for (let i = 0; i < threadReplyData.pending.length; i++) {
          const entry = threadReplyData.pending[i]!;
          insertReply.run("pending", entry.threadId, entry.userId, entry.expiresAt, i + 1);
        }
        for (let i = 0; i < threadReplyData.owners.length; i++) {
          const entry = threadReplyData.owners[i]!;
          insertReply.run("owner", entry.threadId, entry.userId, entry.expiresAt, i + 1);
        }
      }

      if (catchUpData) {
        db.prepare(
          "INSERT OR IGNORE INTO slack_catch_up_meta (id, last_reconciled_at) VALUES (1, ?)",
        ).run(catchUpData.lastReconciledAt);
        const insertProcessed = db.prepare(
          "INSERT OR IGNORE INTO slack_catch_up_processed (message_key, processed_at, seq) VALUES (?, ?, ?)",
        );
        for (let i = 0; i < catchUpData.processedMessages.length; i++) {
          const entry = catchUpData.processedMessages[i]!;
          insertProcessed.run(entry.key, entry.processedAt, i + 1);
        }
      }

      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  // Rename imported JSON files to `.migrated` backups only after COMMIT succeeded.
  const migrated: string[] = [];
  for (const filePath of filesToMigrate) {
    const backup = backupPathFor(filePath, now);
    renameSync(filePath, backup);
    migrated.push(backup);
  }

  // Quarantine corrupt non-abuse files aside and emit operator_error logs.
  const quarantined: string[] = [];
  for (const item of toQuarantine) {
    const movedTo = `${item.path}.corrupt-${now()}`;
    try {
      renameSync(item.path, movedTo);
      quarantined.push(movedTo);
      log({
        event: "operator_error",
        component: item.component,
        message: item.message,
        error_type: item.errorType,
        moved_to: movedTo,
      });
    } catch {}
  }

  return { migrated, quarantined };
}
