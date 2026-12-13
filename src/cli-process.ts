import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

const MAX_STDERR_TAIL_BYTES = 4 * 1024;
const FORCE_KILL_DELAY_MS = 5_000;
export const DEFAULT_MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;

/**
 * Signals the child's entire process group when spawned with `detached: true` on POSIX,
 * falling back to signaling the direct child handle for mocks or exited groups.
 */
export function signalProcessTree(
  child: Pick<ChildProcess, "pid" | "kill">,
  signal: NodeJS.Signals,
): void {
  if (typeof child.pid === "number" && child.pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore errors when the process has already exited.
  }
}

/**
 * Sends SIGTERM to a child's process group and escalates to SIGKILL after `forceKillDelayMs`.
 * Returns an idempotent cleanup callback that cancels the pending SIGKILL timer.
 */
export function terminateProcessTree(
  child: Pick<ChildProcess, "pid" | "kill" | "once">,
  forceKillDelayMs = FORCE_KILL_DELAY_MS,
): () => void {
  signalProcessTree(child, "SIGTERM");
  const forceKillTimer = setTimeout(() => signalProcessTree(child, "SIGKILL"), forceKillDelayMs);
  forceKillTimer.unref();
  const clear = () => clearTimeout(forceKillTimer);
  child.once("close", clear);
  return clear;
}

export interface CliProcessStreams {
  /** Bounded tail of the child's stderr, for operator logs only. */
  stderrTail(): string;
  /** Rejects with the first stdin/spawn failure, so EPIPE never goes unhandled. */
  failure(): Error | undefined;
}

/**
 * Writes the prompt to stdin and captures failures that would otherwise become
 * unhandled stream errors and crash the service, plus a bounded stderr tail so
 * a nonzero exit is diagnosable.
 */
export function writePromptAndCapture(
  child: ChildProcessWithoutNullStreams,
  prompt: string,
): CliProcessStreams {
  let tail = "";
  let failure: Error | undefined;

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    tail = `${tail}${chunk}`.slice(-MAX_STDERR_TAIL_BYTES);
  });
  // An early child exit makes this write fail with EPIPE; record it instead of
  // letting it reach the process-level error handler.
  child.stdin.on("error", (error: Error) => {
    failure ??= error;
  });
  child.stdin.end(prompt);

  return { stderrTail: () => tail.trim(), failure: () => failure };
}

export interface SandboxedJsonlExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  stdinFailure?: Error;
}

interface SandboxedJsonlOptions {
  profile: string;
  executable: string;
  arguments: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  signal?: AbortSignal;
  maxLineBytes?: number;
  spawnProcess?: typeof spawn;
  onSpawn?(process: ChildProcessWithoutNullStreams): void;
  onEvent(event: Record<string, unknown>): void;
  malformedOutputError(): Error;
}

/** Runs a CLI inside Seatbelt, aborts it safely, and drains its JSONL output. */
export async function runSandboxedJsonl({
  profile,
  executable,
  arguments: processArguments,
  cwd,
  env,
  prompt,
  signal,
  maxLineBytes = DEFAULT_MAX_JSONL_LINE_BYTES,
  spawnProcess = spawn,
  onSpawn,
  onEvent,
  malformedOutputError,
}: SandboxedJsonlOptions): Promise<SandboxedJsonlExit> {
  const child = spawnProcess(
    "/usr/bin/sandbox-exec",
    ["-f", profile, executable, ...processArguments],
    { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true },
  ) as ChildProcessWithoutNullStreams;
  onSpawn?.(child);

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
    },
  );

  let clearForceKill: (() => void) | undefined;
  const terminate = () => {
    clearForceKill ??= terminateProcessTree(child, FORCE_KILL_DELAY_MS);
  };
  signal?.addEventListener("abort", terminate, { once: true });
  if (signal?.aborted) terminate();

  const streams = writePromptAndCapture(child, prompt);
  let parseError: Error | undefined;
  const chunks: Buffer[] = [];
  let bufferedBytes = 0;

  const failMalformed = () => {
    chunks.length = 0;
    bufferedBytes = 0;
    if (parseError) return;
    parseError = malformedOutputError();
    terminate();
  };

  const processLineBuffer = (lineBuffer: Buffer) => {
    const trimmed =
      lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d
        ? lineBuffer.subarray(0, -1)
        : lineBuffer;
    const line = trimmed.toString("utf8");
    if (!line.trim()) return;
    try {
      onEvent(JSON.parse(line) as Record<string, unknown>);
    } catch {
      failMalformed();
    }
  };

  const onStdoutData = (chunk: Buffer | string) => {
    if (parseError) return;
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let offset = 0;
    while (offset < buffer.length) {
      const newlineIndex = buffer.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        const remaining = buffer.subarray(offset);
        if (bufferedBytes + remaining.length > maxLineBytes) {
          failMalformed();
          return;
        }
        chunks.push(remaining);
        bufferedBytes += remaining.length;
        return;
      }
      const part = buffer.subarray(offset, newlineIndex);
      const endsWithCr =
        part.length > 0
          ? part[part.length - 1] === 0x0d
          : chunks.length > 0 &&
            chunks[chunks.length - 1]![chunks[chunks.length - 1]!.length - 1] === 0x0d;
      const lineBytes = bufferedBytes + part.length;
      if ((endsWithCr ? lineBytes - 1 : lineBytes) > maxLineBytes) {
        failMalformed();
        return;
      }
      let lineBuffer: Buffer;
      if (chunks.length === 0) {
        lineBuffer = part;
      } else {
        chunks.push(part);
        lineBuffer = Buffer.concat(chunks, lineBytes);
        chunks.length = 0;
        bufferedBytes = 0;
      }
      processLineBuffer(lineBuffer);
      if (parseError) return;
      offset = newlineIndex + 1;
    }
  };

  const flushPendingLine = () => {
    if (parseError || bufferedBytes === 0) {
      chunks.length = 0;
      bufferedBytes = 0;
      return;
    }
    const lineBuffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
    chunks.length = 0;
    bufferedBytes = 0;
    processLineBuffer(lineBuffer);
  };

  child.stdout.on("data", onStdoutData);
  child.stdout.on("end", flushPendingLine);

  try {
    const exit = await exitPromise;
    flushPendingLine();
    if (signal?.aborted) throw signal.reason;
    if (parseError) throw parseError;
    return {
      ...exit,
      stderrTail: streams.stderrTail(),
      stdinFailure: streams.failure(),
    };
  } finally {
    signal?.removeEventListener("abort", terminate);
    clearForceKill?.();
    child.stdout.off("data", onStdoutData);
    child.stdout.off("end", flushPendingLine);
  }
}
