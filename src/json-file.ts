import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { type LogWriter, type OperatorErrorLog, writeStructuredLog } from "./log.ts";

/** Replaces `path` with owner-only, pretty-printed JSON via a same-directory rename, so readers never see a partial file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(temporary);
    } catch {}
    throw error;
  }
}

/** Moves an unreadable state file aside for operator recovery and returns its new path; throws if the move fails. */
export function quarantineFile(path: string): string {
  const movedTo = `${path}.corrupt-${Date.now()}`;
  renameSync(path, movedTo);
  return movedTo;
}

export interface JsonStateStoreQuarantineOptions<T> {
  path: string;
  parse: (raw: unknown) => T;
  onCorrupt: "quarantine";
  component: OperatorErrorLog["component"];
  errorType: string;
  corruptMessage?: string;
  log?: LogWriter;
  onQuarantine?: (details: { path: string; movedTo: string; reason: string }) => void;
}

export interface JsonStateStoreThrowOptions<T> {
  path: string;
  parse: (raw: unknown) => T;
  onCorrupt: "throw";
  onReadError?: (path: string, error: unknown) => Error;
}

export type JsonStateStoreOptions<T> =
  | JsonStateStoreQuarantineOptions<T>
  | JsonStateStoreThrowOptions<T>;

/** Shared durable JSON state store with atomic writes and explicit corruption handling. */
export class JsonStateStore<T> {
  constructor(private readonly options: JsonStateStoreOptions<T>) {}

  get path(): string {
    return this.options.path;
  }

  load(): T | undefined {
    if (!existsSync(this.options.path)) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.options.path, "utf8"));
    } catch (error) {
      if (this.options.onCorrupt === "throw") {
        throw this.options.onReadError ? this.options.onReadError(this.options.path, error) : error;
      }
      this.quarantine(error);
      return undefined;
    }
    try {
      return this.options.parse(raw);
    } catch (error) {
      if (this.options.onCorrupt === "throw") {
        throw error;
      }
      this.quarantine(error);
      return undefined;
    }
  }

  save(value: T): void {
    writeJsonAtomic(this.options.path, value);
  }

  private quarantine(error: unknown): void {
    if (this.options.onCorrupt !== "quarantine") return;
    const reason = error instanceof Error ? error.message : "unreadable store";
    let movedTo: string;
    try {
      movedTo = quarantineFile(this.options.path);
    } catch {
      return;
    }
    (this.options.log ?? writeStructuredLog)({
      event: "operator_error",
      component: this.options.component,
      message: this.options.corruptMessage ?? "State store unreadable; moved aside",
      error_type: this.options.errorType,
      moved_to: movedTo,
    });
    this.options.onQuarantine?.({ path: this.options.path, movedTo, reason });
  }
}
