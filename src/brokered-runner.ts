import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { gitSeatbeltProfile } from "./seatbelt.ts";

export const COMMAND_TIMEOUT_MS = 10_000;
export const MAX_CAPTURE_BYTES = 1024 * 1024;
const FORCE_KILL_DELAY_MS = 1_000;

/**
 * Signals the child's entire process group when spawned with `detached: true` on POSIX,
 * falling back to signaling the direct child handle for mocks or exited groups.
 */
function signalProcessTree(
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
function terminateProcessTree(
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

const TRUSTED_DARWIN_GIT_PREFIXES = [
  "/Applications/Xcode",
  "/Library/Developer/",
  "/usr/bin/git",
] as const;

/**
 * Resolves the trusted system Git binary. On macOS, `/usr/bin/git` is an
 * `xcrun` shim that tries to write `/tmp/xcrun_db-*` and invoke `xcodebuild`
 * when run inside a read-only Seatbelt profile, so resolve the underlying
 * Apple Developer / CommandLineTools binary once when available.
 */
function resolveSystemGit(): string {
  if (process.platform !== "darwin") return "/usr/bin/git";
  const candidates: string[] = [];
  try {
    const found = execFileSync("/usr/bin/xcrun", ["--find", "git"], {
      encoding: "utf8",
      timeout: 5_000,
      env: { PATH: "/usr/bin:/bin" },
    }).trim();
    if (found) candidates.push(found);
  } catch {
    // Fall back to fixed CommandLineTools / system path.
  }
  candidates.push("/Library/Developer/CommandLineTools/usr/bin/git", "/usr/bin/git");
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      const canonical = realpathSync(candidate);
      if (
        TRUSTED_DARWIN_GIT_PREFIXES.some((prefix) => canonical.startsWith(prefix)) &&
        statSync(canonical).isFile()
      ) {
        return canonical;
      }
    } catch {}
  }
  return "/usr/bin/git";
}

export const GIT = resolveSystemGit();

export interface BrokeredCommandSpec {
  executable: string;
  arguments: string[];
  cwd: string;
  timeoutMs?: number;
  sandbox?: {
    kind: "git-read-only";
    repository: string;
  };
}

export interface BrokeredCommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export type BrokeredCommandExecutor = (
  spec: BrokeredCommandSpec,
  signal?: AbortSignal,
) => Promise<BrokeredCommandResult>;

function commandEnvironment(): NodeJS.ProcessEnv {
  return {
    HOME: "/var/empty",
    LANG: "C",
    LC_ALL: "C",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: "/tmp",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Execute one fixed executable with argv; shell parsing and inherited credentials are never used. */
export function executeBrokeredCommand(
  spec: BrokeredCommandSpec,
  signal?: AbortSignal,
): Promise<BrokeredCommandResult> {
  return new Promise((resolveCommand, rejectCommand) => {
    signal?.throwIfAborted();
    const useGitSandbox = spec.sandbox?.kind === "git-read-only" && process.platform === "darwin";
    const executable = useGitSandbox ? "/usr/bin/sandbox-exec" : spec.executable;
    const arguments_ = useGitSandbox
      ? [
          "-p",
          gitSeatbeltProfile({ repository: spec.sandbox!.repository }),
          spec.executable,
          ...spec.arguments,
        ]
      : spec.arguments;
    const child = spawn(executable, arguments_, {
      cwd: spec.cwd,
      env: commandEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stdoutChunks: Buffer<ArrayBufferLike>[] = [];
    const stderrChunks: Buffer<ArrayBufferLike>[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputExceeded = false;
    let timedOut = false;
    let clearForceKill: (() => void) | undefined;

    const append = (
      chunks: Buffer<ArrayBufferLike>[],
      currentBytes: number,
      chunk: Buffer<ArrayBufferLike>,
    ): number => {
      if (chunk.length === 0) return currentBytes;
      const remaining = MAX_CAPTURE_BYTES - currentBytes;
      if (remaining <= 0) {
        outputExceeded = true;
        signalProcessTree(child, "SIGKILL");
        return currentBytes;
      }
      if (chunk.length > remaining) {
        outputExceeded = true;
        signalProcessTree(child, "SIGKILL");
        chunks.push(chunk.subarray(0, remaining));
        return currentBytes + remaining;
      }
      chunks.push(chunk);
      return currentBytes + chunk.length;
    };
    child.stdout.on("data", (chunk: Buffer<ArrayBufferLike>) => {
      stdoutBytes = append(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr.on("data", (chunk: Buffer<ArrayBufferLike>) => {
      stderrBytes = append(stderrChunks, stderrBytes, chunk);
    });

    const stop = () => {
      clearForceKill ??= terminateProcessTree(child, FORCE_KILL_DELAY_MS);
    };
    const abort = () => stop();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, spec.timeoutMs ?? COMMAND_TIMEOUT_MS);
    timeout.unref();

    child.once("error", (error) => {
      clearTimeout(timeout);
      clearForceKill?.();
      signal?.removeEventListener("abort", abort);
      rejectCommand(error);
    });
    child.once("close", (code, exitSignal) => {
      clearTimeout(timeout);
      clearForceKill?.();
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) {
        rejectCommand(new Error("Brokered command was cancelled"));
        return;
      }
      if (timedOut) {
        rejectCommand(new Error("Brokered command timed out"));
        return;
      }
      if (outputExceeded) {
        rejectCommand(
          new Error(`Brokered command exceeded the ${formatSize(MAX_CAPTURE_BYTES)} capture limit`),
        );
        return;
      }
      resolveCommand({
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
        code,
        signal: exitSignal,
      });
    });
  });
}

const CORE_GIT_ARGUMENTS = [
  "--no-pager",
  "-c",
  "color.ui=false",
  "-c",
  "core.pager=cat",
  "-c",
  "pager.branch=false",
  "-c",
  "pager.log=false",
  "-c",
  "pager.diff=false",
  "-c",
  "diff.external=",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.sshCommand=/usr/bin/false",
  "-c",
  "core.askPass=/usr/bin/false",
  "-c",
  "core.editor=/usr/bin/false",
  "-c",
  "credential.helper=",
  "-c",
  "gpg.program=/usr/bin/false",
  "-c",
  "gpg.ssh.program=/usr/bin/false",
  "-c",
  "gpg.x509.program=/usr/bin/false",
  "-c",
  "log.showSignature=false",
] as const;

const BASE_GIT_ARGUMENTS = [
  ...CORE_GIT_ARGUMENTS,
  "-c",
  "mailmap.file=/dev/null",
  "-c",
  "mailmap.blob=",
] as const;

export interface HardenedGitOptions {
  signal?: AbortSignal;
  execute?: BrokeredCommandExecutor;
  /** Permit `<repository>/.mailmap` while still overriding repo-configured `mailmap.file`/`mailmap.blob`. */
  allowRepositoryMailmap?: boolean;
}

function neutralizeGitConfigKeys(configOutput: string): string[] {
  const overrides = new Map<string, string>();
  for (const record of configOutput.split("\0")) {
    if (!record) continue;
    const newline = record.indexOf("\n");
    const key = newline === -1 ? record : record.slice(0, newline);
    const firstDot = key.indexOf(".");
    if (firstDot === -1) continue;
    const lastDot = key.lastIndexOf(".");
    const section = key.slice(0, firstDot).toLowerCase();
    const variable = key.slice(lastDot + 1).toLowerCase();
    const hasSubsection = firstDot !== lastDot;
    const subsection = hasSubsection ? key.slice(firstDot + 1, lastDot) : undefined;

    if (
      section === "filter" &&
      subsection !== undefined &&
      (variable === "clean" ||
        variable === "smudge" ||
        variable === "process" ||
        variable === "required")
    ) {
      if (subsection.includes("=")) {
        throw new Error("Refusing to inspect repository with unsafe Git filter configuration key");
      }
      overrides.set(`filter.${subsection}.clean`, "");
      overrides.set(`filter.${subsection}.smudge`, "");
      overrides.set(`filter.${subsection}.process`, "");
      overrides.set(`filter.${subsection}.required`, "false");
    } else if (
      section === "diff" &&
      subsection !== undefined &&
      (variable === "command" || variable === "textconv" || variable === "cachetextconv")
    ) {
      if (subsection.includes("=")) {
        throw new Error("Refusing to inspect repository with unsafe Git diff configuration key");
      }
      overrides.set(`diff.${subsection}.command`, "");
      overrides.set(`diff.${subsection}.textconv`, "");
      overrides.set(`diff.${subsection}.cachetextconv`, "false");
    } else if (section === "merge" && subsection !== undefined && variable === "driver") {
      if (subsection.includes("=")) {
        throw new Error("Refusing to inspect repository with unsafe Git merge configuration key");
      }
      overrides.set(`merge.${subsection}.driver`, "");
    } else if (section === "credential" && subsection !== undefined && variable === "helper") {
      if (subsection.includes("=")) {
        throw new Error(
          "Refusing to inspect repository with unsafe Git credential configuration key",
        );
      }
      overrides.set(`credential.${subsection}.helper`, "");
    } else if (section === "gpg" && subsection !== undefined && variable === "program") {
      if (subsection.includes("=")) {
        throw new Error("Refusing to inspect repository with unsafe Git gpg configuration key");
      }
      overrides.set(`gpg.${subsection}.program`, "/usr/bin/false");
    } else if (section === "protocol" && subsection !== undefined && variable === "allow") {
      if (subsection.includes("=")) {
        throw new Error(
          "Refusing to inspect repository with unsafe Git protocol configuration key",
        );
      }
      overrides.set(`protocol.${subsection}.allow`, "never");
    } else if (
      section === "mailmap" &&
      !hasSubsection &&
      (variable === "file" || variable === "blob")
    ) {
      overrides.set("mailmap.file", "/dev/null");
      overrides.set("mailmap.blob", "");
    }
  }

  const arguments_: string[] = [];
  for (const [key, value] of overrides) {
    arguments_.push("-c", `${key}=${value}`);
  }
  return arguments_;
}

async function readGitConfigOverrides(
  canonicalRepository: string,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const result = await executeBrokeredCommand(
    {
      executable: GIT,
      arguments: [
        ...CORE_GIT_ARGUMENTS,
        "-c",
        `safe.directory=${canonicalRepository}`,
        "-C",
        canonicalRepository,
        "config",
        "--list",
        "--includes",
        "--null",
      ],
      cwd: canonicalRepository,
      sandbox: { kind: "git-read-only", repository: canonicalRepository },
    },
    signal,
  );
  if (result.code !== 0) {
    const detail =
      result.stderr.trim() ||
      result.stdout.trim() ||
      `git config inspection exited with code ${result.code}`;
    throw new Error(detail);
  }
  return neutralizeGitConfigKeys(result.stdout);
}

export async function rawGit(
  repository: string,
  arguments_: readonly string[],
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
  options: { allowRepositoryMailmap?: boolean } = {},
): Promise<BrokeredCommandResult> {
  const canonicalRepository = realpathSync(repository);
  const configOverrides = await readGitConfigOverrides(canonicalRepository, signal);
  const baseArguments = options.allowRepositoryMailmap ? CORE_GIT_ARGUMENTS : BASE_GIT_ARGUMENTS;
  return execute(
    {
      executable: GIT,
      arguments: [
        ...baseArguments,
        ...configOverrides,
        "-c",
        `safe.directory=${canonicalRepository}`,
        "-C",
        canonicalRepository,
        ...arguments_,
      ],
      cwd: canonicalRepository,
      sandbox: { kind: "git-read-only", repository: canonicalRepository },
    },
    signal,
  );
}

/** Run one read-only Git command with hardened config overrides and macOS Seatbelt confinement. */
export async function runHardenedGit(
  repository: string,
  arguments_: readonly string[],
  options: HardenedGitOptions = {},
): Promise<string> {
  const result = await rawGit(
    repository,
    arguments_,
    options.signal,
    options.execute ?? executeBrokeredCommand,
    { allowRepositoryMailmap: options.allowRepositoryMailmap },
  );
  if (result.code !== 0) {
    const detail =
      result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.code}`;
    throw new Error(detail);
  }
  return result.stdout;
}

export async function git(
  repository: string,
  arguments_: readonly string[],
  signal: AbortSignal | undefined,
  execute: BrokeredCommandExecutor,
): Promise<string> {
  const result = await rawGit(repository, arguments_, signal, execute);
  if (result.code !== 0) {
    const detail =
      result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.code}`;
    throw new Error(detail);
  }
  return result.stdout;
}

export function present(output: string): string {
  const normalized = output.trimEnd();
  const truncation = truncateHead(normalized || "(no output)");
  if (!truncation.truncated) return truncation.content;
  return `${truncation.content}\n\n[Output truncated to ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).]`;
}

export function formatByteCount(bytes: number): string {
  return formatSize(bytes);
}
