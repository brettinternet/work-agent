import type { Stats } from "node:fs";
import { constants, type FileHandle, lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ConversationId,
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { redactSecrets } from "./secret-redaction.ts";

export const AGENT_LOGS_TOOL = "agent_logs";
export const MAX_LOG_OUTPUT_BYTES = 32 * 1024;
export const DEFAULT_LOG_FILES = ["launchd.err.log", "launchd.out.log"] as const;

export interface AgentLogsTurnContext {
  requesterId: string;
  conversationKey: string;
  isOperator: boolean;
}

export type AgentLogsTurnContextResolver = (
  conversationId: ConversationId | undefined,
) => AgentLogsTurnContext;

export interface AgentLogsOptions {
  logDir: string;
  workspace?: string;
  extraSecrets?: readonly string[];
}

export interface AgentLogsReadRequest {
  file?: string;
  maxBytes?: number;
  lines?: number;
}

export interface AgentLogFileSlice {
  file: string;
  sizeBytes: number;
  truncated: boolean;
  content: string;
}

export interface AgentLogsReadResult {
  available: boolean;
  logDir: string;
  message?: string;
  availableFiles: string[];
  files: AgentLogFileSlice[];
}

function isInsideOrEqualDir(candidate: string, directory: string): boolean {
  const rel = relative(directory, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isStrictlyInsideDir(candidate: string, directory: string): boolean {
  const rel = relative(directory, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertSafeLogFilename(file: string): string {
  const trimmed = file.trim();
  if (!trimmed) {
    throw new Error("Log file name must not be empty");
  }
  if (
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new Error(`Log file path must stay inside the configured log directory: ${file}`);
  }
  return trimmed;
}

function trimLeadingToUtf8ByteLimit(
  text: string,
  maxBytes: number,
): {
  text: string;
  trimmed: boolean;
} {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, trimmed: false };
  }
  const encoded = Buffer.from(text, "utf8");
  const slice = encoded.subarray(encoded.byteLength - maxBytes);
  // Advance past any UTF-8 continuation bytes (10xxxxxx) so we do not emit a split rune.
  let offset = 0;
  while (offset < slice.length && (slice[offset]! & 0xc0) === 0x80) {
    offset += 1;
  }
  return { text: slice.subarray(offset).toString("utf8"), trimmed: true };
}

async function resolveSafeLogDir(logDir: string, workspace?: string): Promise<string | undefined> {
  let info: Stats;
  try {
    info = await lstat(logDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Configured log directory must be a real directory, not a symlink");
  }
  const canonicalDir = await realpath(logDir);
  if (workspace) {
    const canonicalWorkspace = await realpath(workspace);
    if (isInsideOrEqualDir(canonicalDir, canonicalWorkspace)) {
      throw new Error("Configured log directory must be outside WORK_AGENT_CWD");
    }
  }
  return canonicalDir;
}

async function listRegularLogFiles(canonicalDir: string): Promise<string[]> {
  const names = await readdir(canonicalDir);
  const regular: string[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    try {
      const info = await lstat(join(canonicalDir, name));
      if (!info.isSymbolicLink() && info.isFile()) {
        regular.push(name);
      }
    } catch {
      // Skip entries that vanish or cannot be inspected.
    }
  }
  return regular.sort();
}

async function readTrailingLogFile(
  canonicalDir: string,
  filename: string,
  budgetBytes: number,
  options: { lines?: number; extraSecrets?: readonly string[] },
): Promise<AgentLogFileSlice | undefined> {
  const safeName = assertSafeLogFilename(filename);
  const candidatePath = resolve(canonicalDir, safeName);
  if (!isStrictlyInsideDir(candidatePath, canonicalDir)) {
    throw new Error(`Log file path escapes configured log directory: ${filename}`);
  }

  let handle: FileHandle;
  try {
    handle = await open(candidatePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new Error(`Log file must not be a symlink: ${safeName}`);
    }
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Log path is not a regular file: ${safeName}`);
    }
    const canonicalFile = await realpath(candidatePath);
    if (!isStrictlyInsideDir(canonicalFile, canonicalDir)) {
      throw new Error(`Log file escapes configured log directory: ${safeName}`);
    }

    const startOffset = Math.max(0, info.size - budgetBytes);
    const bytesToRead = Math.min(info.size, budgetBytes);
    let truncated = startOffset > 0;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        bytesToRead - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    let rawSlice = buffer.subarray(0, totalRead);
    if (truncated) {
      // Advance past any leading UTF-8 continuation bytes so decoding stays clean.
      let utf8Start = 0;
      while (utf8Start < rawSlice.length && (rawSlice[utf8Start]! & 0xc0) === 0x80) {
        utf8Start += 1;
      }
      rawSlice = rawSlice.subarray(utf8Start);
    }

    let text = rawSlice.toString("utf8");
    if (options.lines !== undefined) {
      const allLines = text.split("\n");
      if (allLines.length > options.lines) {
        text = allLines.slice(-options.lines).join("\n");
        truncated = true;
      }
    }

    const redacted = redactSecrets(text, options.extraSecrets);
    const capped = trimLeadingToUtf8ByteLimit(redacted, budgetBytes);
    if (capped.trimmed) truncated = true;

    return {
      file: safeName,
      sizeBytes: info.size,
      truncated,
      content: capped.text,
    };
  } finally {
    await handle.close();
  }
}

export async function readAgentLogs(
  options: AgentLogsOptions,
  request: AgentLogsReadRequest = {},
): Promise<AgentLogsReadResult> {
  const maxBytes = Math.min(
    MAX_LOG_OUTPUT_BYTES,
    Math.max(1, Math.floor(request.maxBytes ?? MAX_LOG_OUTPUT_BYTES)),
  );
  const canonicalDir = await resolveSafeLogDir(options.logDir, options.workspace);
  if (!canonicalDir) {
    return {
      available: false,
      logDir: options.logDir,
      message: "Configured log directory does not exist.",
      availableFiles: [],
      files: [],
    };
  }

  const availableFiles = await listRegularLogFiles(canonicalDir);

  if (request.file !== undefined) {
    const slice = await readTrailingLogFile(canonicalDir, request.file, maxBytes, {
      lines: request.lines,
      extraSecrets: options.extraSecrets,
    });
    if (!slice) {
      return {
        available: false,
        logDir: canonicalDir,
        message: `Log file not found: ${request.file}`,
        availableFiles,
        files: [],
      };
    }
    return {
      available: true,
      logDir: canonicalDir,
      availableFiles,
      files: [slice],
    };
  }

  const defaultTargets = DEFAULT_LOG_FILES.filter((name) => availableFiles.includes(name));
  if (defaultTargets.length === 0) {
    return {
      available: false,
      logDir: canonicalDir,
      message:
        availableFiles.length > 0
          ? "Default launchd log files are absent; specify one of availableFiles."
          : "No readable log files found in the configured log directory.",
      availableFiles,
      files: [],
    };
  }

  const perFileBudget = Math.max(1, Math.floor(maxBytes / defaultTargets.length));
  const files: AgentLogFileSlice[] = [];
  for (const target of defaultTargets) {
    const slice = await readTrailingLogFile(canonicalDir, target, perFileBudget, {
      lines: request.lines,
      extraSecrets: options.extraSecrets,
    });
    if (slice) files.push(slice);
  }

  return {
    available: files.length > 0,
    logDir: canonicalDir,
    ...(files.length === 0 ? { message: "No readable log files found." } : {}),
    availableFiles,
    files,
  };
}

function requireOperator(
  resolveTurn: AgentLogsTurnContextResolver,
  conversationId?: ConversationId,
): AgentLogsTurnContext {
  const turn = resolveTurn(conversationId);
  if (!turn.isOperator) {
    throw new Error("Unauthorized: only configured operators can read agent logs");
  }
  return turn;
}

export function createAgentLogsExtension(
  options: AgentLogsOptions,
  resolveTurn: AgentLogsTurnContextResolver,
): Extension<ToolRegistration<any, any>> {
  const tool = defineTool({
    name: AGENT_LOGS_TOOL,
    description:
      "Read bounded, secret-redacted trailing slices (max 32 KiB) of service log files from the configured log directory for operator self-diagnosis. Strictly restricted to configured operators (SLACK_OPERATOR_USER_IDS or local CLI/MCP).",
    parameters: Type.Object(
      {
        file: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 128,
            description:
              "Optional log filename inside the configured log directory (defaults to launchd.err.log and launchd.out.log).",
          }),
        ),
        max_bytes: Type.Optional(
          Type.Integer({
            minimum: 256,
            maximum: MAX_LOG_OUTPUT_BYTES,
            description: "Maximum trailing bytes to read (capped at 32768).",
          }),
        ),
        lines: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 500,
            description: "Optional trailing line limit applied after the byte slice.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args, api) {
      requireOperator(resolveTurn, api.conversationId);
      const result = await readAgentLogs(options, {
        file: args.file,
        maxBytes: args.max_bytes,
        lines: args.lines,
      });
      return {
        output: [{ type: "text", text: JSON.stringify(result) }],
        details: {
          available: result.available,
          fileCount: result.files.length,
        },
      };
    },
  });

  return defineExtension({
    name: "agent-logs",
    tools: [tool],
  });
}
