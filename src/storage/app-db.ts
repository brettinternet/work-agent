import { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");

export function assertValidSqliteHeaderIfNonEmpty(path: string): void {
  if (path === ":memory:") return;
  let size: number;
  try {
    size = statSync(path).size;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (size === 0) return;
  if (size < SQLITE_HEADER.length) {
    throw new Error(`SQLite database is truncated or corrupt: ${path}`);
  }
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const bytesRead = readSync(fd, header, 0, SQLITE_HEADER.length, 0);
    if (bytesRead < SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
      throw new Error(`File is not a valid SQLite database: ${path}`);
    }
  } finally {
    closeSync(fd);
  }
}

export const LATEST_APP_SCHEMA_VERSION = 2;

export const APP_SCHEMA_TABLES = [
  "schema_migrations",
  "slack_conversations",
  "schedules",
  "automations",
  "event_deduplicator",
  "thread_replies",
  "slack_catch_up_meta",
  "slack_catch_up_processed",
  "slack_dedicated_channels",
  "abuse_blocks",
  "abuse_grants",
] as const;

export interface AppMigration {
  version: number;
  name: string;
  up(db: Database): void;
}

export const APP_MIGRATIONS: readonly AppMigration[] = [
  {
    version: 1,
    name: "initial_runtime_stores",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS slack_conversations (
          conversation_key TEXT PRIMARY KEY,
          durable_id INTEGER NOT NULL,
          last_active_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS schedules (
          id TEXT PRIMARY KEY,
          creator_id TEXT NOT NULL,
          author_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          text TEXT NOT NULL,
          next_at TEXT NOT NULL,
          recurrence_json TEXT,
          status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'failed')),
          finished_at TEXT,
          last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_schedules_status_next_at
          ON schedules (status, next_at);

        CREATE TABLE IF NOT EXISTS automations (
          id TEXT PRIMARY KEY,
          creator_id TEXT NOT NULL,
          source_kind TEXT NOT NULL,
          source_id TEXT NOT NULL,
          condition_field TEXT NOT NULL,
          condition_equals TEXT NOT NULL,
          recipient_id TEXT NOT NULL,
          last_value TEXT NOT NULL,
          next_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
          completed_at TEXT,
          failures INTEGER NOT NULL DEFAULT 0,
          error_notified INTEGER NOT NULL DEFAULT 0 CHECK (error_notified IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS idx_automations_status_next_at
          ON automations (status, next_at);

        CREATE TABLE IF NOT EXISTS event_deduplicator (
          scope TEXT NOT NULL,
          event_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          PRIMARY KEY (scope, event_id)
        );
        CREATE INDEX IF NOT EXISTS idx_event_deduplicator_scope_expires
          ON event_deduplicator (scope, expires_at);

        CREATE TABLE IF NOT EXISTS thread_replies (
          kind TEXT NOT NULL CHECK (kind IN ('pending', 'owner')),
          thread_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          PRIMARY KEY (kind, thread_id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_replies_kind_expires
          ON thread_replies (kind, expires_at);

        CREATE TABLE IF NOT EXISTS slack_catch_up_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_reconciled_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS slack_catch_up_processed (
          message_key TEXT PRIMARY KEY,
          processed_at INTEGER NOT NULL,
          seq INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_slack_catch_up_processed_at
          ON slack_catch_up_processed (processed_at);

        CREATE TABLE IF NOT EXISTS abuse_blocks (
          user_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('block', 'cooldown')),
          created_at INTEGER NOT NULL,
          until INTEGER
        );

        CREATE TABLE IF NOT EXISTS abuse_grants (
          user_id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          until INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 2,
    name: "slack_dedicated_channel_watermarks",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS slack_dedicated_channels (
          channel_id TEXT PRIMARY KEY,
          dedicated_since INTEGER NOT NULL
        );
      `);
    },
  },
];

function readUserVersion(db: Database): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | null;
  return row?.user_version ?? 0;
}

/**
 * Applies all pending versioned schema migrations to `app.sqlite`.
 * Safe to call repeatedly; fails closed if the database has a newer unsupported schema version.
 */
export function migrateAppDatabase(db: Database, now: () => number = Date.now): void {
  const currentVersion = readUserVersion(db);
  if (currentVersion > LATEST_APP_SCHEMA_VERSION) {
    throw new Error(
      `app.sqlite schema version ${currentVersion} is newer than supported version ${LATEST_APP_SCHEMA_VERSION}`,
    );
  }
  if (currentVersion === LATEST_APP_SCHEMA_VERSION) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `);

  const appliedRows = db.prepare("SELECT version FROM schema_migrations").all() as Array<{
    version: number;
  }>;
  const applied = new Set(appliedRows.map((row) => row.version));

  const insertMigration = db.prepare(
    "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );

  for (const migration of APP_MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      insertMigration.run(migration.version, migration.name, now());
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  if (readUserVersion(db) < LATEST_APP_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${LATEST_APP_SCHEMA_VERSION}`);
  }
}

/**
 * Opens an `app.sqlite` database with owner-only permissions, WAL mode, and schema migrations applied.
 */
export function openAppDatabase(path: string): Database {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    assertValidSqliteHeaderIfNonEmpty(path);
  }
  const db = new Database(path, { create: true });
  try {
    if (path !== ":memory:") {
      chmodSync(path, 0o600);
    }
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
    migrateAppDatabase(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface AppDatabaseHealth {
  status: "pass" | "warning" | "fail";
  message: string;
}

/**
 * Validates `app.sqlite` file permissions, SQLite integrity, schema version, and expected tables
 * without mutating the database.
 */
export async function inspectAppDatabase(stateDir: string): Promise<AppDatabaseHealth> {
  const appPath = join(stateDir, "app.sqlite");
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(appPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { status: "pass", message: "app.sqlite will be initialized on first start" };
    }
    return {
      status: "fail",
      message: "app.sqlite metadata could not be read",
    };
  }

  const uid = process.getuid?.();
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    (metadata.mode & 0o077) !== 0 ||
    (uid !== undefined && metadata.uid !== uid)
  ) {
    return {
      status: "fail",
      message: "app.sqlite must be an owner-only regular file (mode 0600) with a single link",
    };
  }

  let db: Database | undefined;
  try {
    assertValidSqliteHeaderIfNonEmpty(appPath);
    db = new Database(appPath, { readonly: true });
    const checkRow = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | null;
    if (checkRow?.quick_check !== "ok") {
      return {
        status: "fail",
        message: `app.sqlite failed integrity check (${checkRow?.quick_check ?? "unknown error"})`,
      };
    }

    const version = readUserVersion(db);
    if (version > LATEST_APP_SCHEMA_VERSION) {
      return {
        status: "fail",
        message: `app.sqlite schema version ${version} is newer than supported version ${LATEST_APP_SCHEMA_VERSION}`,
      };
    }
    if (version < LATEST_APP_SCHEMA_VERSION) {
      return {
        status: "warning",
        message: `app.sqlite schema version ${version} is behind v${LATEST_APP_SCHEMA_VERSION} and will migrate on next start`,
      };
    }

    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name),
    );
    const missing = APP_SCHEMA_TABLES.filter((table) => !tables.has(table));
    if (missing.length > 0) {
      return {
        status: "fail",
        message: `app.sqlite is missing required tables: ${missing.join(", ")}`,
      };
    }

    return {
      status: "pass",
      message: `app.sqlite is healthy (schema v${version})`,
    };
  } catch (error) {
    return {
      status: "fail",
      message: `app.sqlite could not be opened or validated: ${error instanceof Error ? error.message : "unknown error"}`,
    };
  } finally {
    db?.close();
  }
}
