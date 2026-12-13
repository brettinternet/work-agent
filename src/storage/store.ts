import { Database } from "bun:sqlite";
import { chmod, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { credentialsForOwnedStore } from "../credentials.ts";
import { assertValidSqliteHeaderIfNonEmpty, migrateAppDatabase } from "./app-db.ts";
import { openBunSqliteDatabase } from "./bun-sqlite.ts";

async function assertPrivateTree(dir: string): Promise<void> {
  const uid = process.getuid?.();
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) {
      throw new Error("State files must be private regular files with one link");
    }
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error("State files must be owned by current user");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error("State files must be private regular files with one link");
    }
    if (stat.isDirectory()) {
      throw new Error("Unexpected subdirectory in private state directory");
    }
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error("State files must be private regular files with one link");
    }
  }
}

export interface OwnedStore {
  readonly path: string;
  readonly storage: SqliteStorage;
  readonly appDb: Database;
  readonly credentials: ReturnType<typeof credentialsForOwnedStore>["credentials"];
  release(): Promise<void>;
}

/**
 * Opens an owner-only state directory locked by an exclusive SQLite transaction.
 * The OS releases the lock on SIGKILL without stale-PID races.
 */
export async function openStore(directory: string): Promise<OwnedStore> {
  process.umask(0o077);
  const path = resolve(directory);
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  const uid = process.getuid?.();
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  ) {
    throw new Error("State directory must be canonical, owner-only, and not a symlink");
  }
  await assertPrivateTree(path);

  // A separate SQLite EXCLUSIVE transaction is the process lock.
  // The OS releases it automatically on SIGKILL; never unlink it or steal stale locks.
  const ownerPath = join(path, "owner.sqlite");
  const lock = new Database(ownerPath, { create: true });
  try {
    await chmod(ownerPath, 0o600);
    lock.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw new Error("State store already owned or unavailable");
  }

  try {
    const sessionPath = join(path, "session.sqlite");
    const database = await openBunSqliteDatabase(sessionPath);
    try {
      await chmod(sessionPath, 0o600);
      const policy = await database.get<{ synchronous: number }>("PRAGMA synchronous");
      if (policy?.synchronous !== 1) {
        throw new Error("Unexpected SQLite flush policy");
      }
      const storage = await SqliteStorage.open(database);
      const appPath = join(path, "app.sqlite");
      assertValidSqliteHeaderIfNonEmpty(appPath);
      const appDb = new Database(appPath, { create: true });
      try {
        await chmod(appPath, 0o600);
        appDb.exec(
          "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL",
        );
        migrateAppDatabase(appDb);
      } catch (error) {
        appDb.close();
        throw error;
      }
      const auth = credentialsForOwnedStore(path);
      let released = false;
      return {
        path,
        storage,
        appDb,
        credentials: auth.credentials,
        async release() {
          if (released) return;
          released = true;
          try {
            await auth.close().catch(() => {});
          } finally {
            try {
              appDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
              appDb.close();
            } finally {
              lock.close();
            }
          }
        },
      };
    } catch (error) {
      await database.close();
      throw error;
    }
  } catch (error) {
    lock.close();
    throw error;
  }
}
