import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStateStore, writeJsonAtomic } from "../src/json-file.ts";
import type { StructuredLog } from "../src/log.ts";
import { SlackCatchUpStore } from "../src/slack-catch-up-store.ts";

describe("writeJsonAtomic", () => {
  test("creates missing parent directories (0o700) and writes owner-only JSON (0o600)", () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-json-"));
    try {
      const nestedDir = join(root, "state", "nested");
      const target = join(nestedDir, "data.json");
      writeJsonAtomic(target, { version: 1, ok: true });

      expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ version: 1, ok: true });
      expect(readdirSync(nestedDir)).toEqual(["data.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("leaves no orphan temp files when rename or serialization fails", () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-json-"));
    try {
      const directoryTarget = join(root, "occupied");
      mkdirSync(directoryTarget);
      expect(() => writeJsonAtomic(directoryTarget, { version: 1 })).toThrow();
      expect(readdirSync(root)).toEqual(["occupied"]);

      const unserializable = join(root, "bigint.json");
      expect(() => writeJsonAtomic(unserializable, { count: 1n })).toThrow();
      expect(readdirSync(root)).toEqual(["occupied"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("JsonStateStore", () => {
  test("quarantines corrupt files and emits a structured operator_error log with moved_to", () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-json-store-"));
    try {
      const target = join(root, "state.json");
      writeFileSync(target, "{not valid json");
      const logs: StructuredLog[] = [];
      const store = new JsonStateStore<{ version: 1 }>({
        path: target,
        onCorrupt: "quarantine",
        component: "slack",
        errorType: "CorruptTestStore",
        log: (entry) => logs.push(entry),
        parse: (raw) => raw as { version: 1 },
      });

      expect(store.load()).toBeUndefined();
      expect(existsSync(target)).toBe(false);
      expect(logs).toEqual([
        expect.objectContaining({
          event: "operator_error",
          component: "slack",
          error_type: "CorruptTestStore",
          moved_to: expect.stringContaining("state.json.corrupt-"),
        }),
      ]);
      const movedTo = (logs[0] as { moved_to: string }).moved_to;
      expect(existsSync(movedTo)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails closed without quarantining when onCorrupt is throw", () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-json-store-"));
    try {
      const target = join(root, "state.json");
      writeFileSync(target, "{bad");
      const store = new JsonStateStore<{ version: 1 }>({
        path: target,
        onCorrupt: "throw",
        onReadError: (path) => new Error(`Unreadable: ${path}`),
        parse: (raw) => raw as { version: 1 },
      });

      expect(() => store.load()).toThrow(`Unreadable: ${target}`);
      expect(existsSync(target)).toBe(true);
      expect(readdirSync(root)).toEqual(["state.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("SlackCatchUpStore", () => {
  test("quarantines corrupt catch-up state, logs operator_error, and reinitializes v1 schema", () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-catch-up-"));
    try {
      const target = join(root, "slack-catch-up.json");
      writeFileSync(target, '{"version":99}');
      const logs: StructuredLog[] = [];
      const store = new SlackCatchUpStore(target, 1_700_000_000_000, (entry) => logs.push(entry));

      expect(store.lastReconciledAt).toBe(1_700_000_000_000);
      expect(logs).toEqual([
        expect.objectContaining({
          event: "operator_error",
          component: "slack",
          error_type: "CorruptCatchUpStore",
          moved_to: expect.stringContaining(".corrupt-"),
        }),
      ]);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
        version: 1,
        lastReconciledAt: 1_700_000_000_000,
        processedMessages: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
