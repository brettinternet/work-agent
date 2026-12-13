import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { readPrivateOAuthCredential } from "../src/credentials.ts";
import { openStore } from "../src/storage/store.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OwnedStore", () => {
  test("creates 0700 state dir with 0600 SQLite files and prevents duplicate owners", async () => {
    const root = createTempDir("work-agent-store-");
    const stateDir = join(root, "durable");
    const store = await openStore(stateDir);
    try {
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
      for (const file of ["owner.sqlite", "session.sqlite", "app.sqlite"]) {
        expect(statSync(join(stateDir, file)).mode & 0o077).toBe(0);
      }

      // Duplicate instance must fail immediately on owner.sqlite exclusive lock.
      await expect(openStore(stateDir)).rejects.toThrow("already owned");
    } finally {
      await store.storage.close(context);
      await store.release();
    }

    // Reopening after clean release succeeds.
    const reopened = await openStore(stateDir);
    try {
      expect(reopened.path).toBe(stateDir);
    } finally {
      await reopened.storage.close(context);
      await reopened.release();
    }
  });

  test("rejects symlinked state directories, loose permissions, symlinks, hardlinks, and subdirs", async () => {
    const root = createTempDir("work-agent-store-perms-");

    // 1. Symlinked state directory
    const realDir = join(root, "real");
    const linkDir = join(root, "link");
    mkdirSync(realDir, { mode: 0o700 });
    symlinkSync(realDir, linkDir);
    await expect(openStore(linkDir)).rejects.toThrow("symlink");

    // 2. Group/world-readable state directory
    const looseDir = join(root, "loose");
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    await expect(openStore(looseDir)).rejects.toThrow("owner-only");

    // 3. Symlink inside state directory
    const withSymlink = join(root, "with-symlink");
    mkdirSync(withSymlink, { mode: 0o700 });
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "x", { mode: 0o600 });
    symlinkSync(outside, join(withSymlink, "auth.json"));
    await expect(openStore(withSymlink)).rejects.toThrow("private regular files");

    // 4. Hardlink (nlink > 1) inside state directory
    const withHardlink = join(root, "with-hardlink");
    mkdirSync(withHardlink, { mode: 0o700 });
    linkSync(outside, join(withHardlink, "auth.json"));
    await expect(openStore(withHardlink)).rejects.toThrow("private regular files");

    // 5. Loose file (0644) inside state directory
    const withLooseFile = join(root, "with-loose-file");
    mkdirSync(withLooseFile, { mode: 0o700 });
    const looseFile = join(withLooseFile, "auth.json");
    writeFileSync(looseFile, "null");
    chmodSync(looseFile, 0o644);
    await expect(openStore(withLooseFile)).rejects.toThrow("private regular files");

    // 6. Unexpected subdirectory inside state directory
    const withSubdir = join(root, "with-subdir");
    mkdirSync(join(withSubdir, "nested"), { recursive: true, mode: 0o700 });
    await expect(openStore(withSubdir)).rejects.toThrow("Unexpected subdirectory");
  });

  test("persists openai-codex OAuth credentials privately with 0600 permissions", async () => {
    const root = createTempDir("work-agent-store-auth-");
    const stateDir = join(root, "durable");
    const store = await openStore(stateDir);
    try {
      expect(await store.credentials.read("openai-codex")).toBeUndefined();
      await store.credentials.modify("openai-codex", async () => ({
        type: "oauth",
        access: "access-token-1",
        refresh: "refresh-token-1",
        expires: Date.now() + 60_000,
      }));
      expect(statSync(join(stateDir, "auth.json")).mode & 0o777).toBe(0o600);
      const readBack = await readPrivateOAuthCredential(stateDir);
      expect(readBack).toMatchObject({
        type: "oauth",
        access: "access-token-1",
        refresh: "refresh-token-1",
      });
      await expect(
        store.credentials.modify("anthropic", async () => ({
          type: "api_key",
          key: "sk-ant-test",
        })),
      ).rejects.toThrow("Unsupported stored provider");
    } finally {
      await store.storage.close(context);
      await store.release();
    }
  });
});
