#!/usr/bin/env bun
/**
 * Noon watchdog for the `com.workagent.agent` macOS LaunchAgent.
 * Exit 78 (Noon noop) when healthy, non-macOS, or not installed;
 * exit 1 + high-priority `tell notify` alert when down.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  defaultLogDirectory,
  type LaunchctlResult,
  parseLaunchctlStatus,
  plistPath,
  runLaunchctl,
  SERVICE_LABEL,
} from "./service.ts";

export const NOOP_EXIT_CODE = 78;

export interface TellResult {
  code: number;
  stderr?: string;
}

export interface WatchdogOptions {
  platform?: NodeJS.Platform;
  uid?: number | undefined;
  plist?: string;
  plistExists?: (path: string) => boolean;
  logDirectory?: string;
  env?: Record<string, string | undefined>;
  runLaunchctl?: (args: string[]) => LaunchctlResult;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  whichTell?: () => string | null;
  runTell?: (tellPath: string, args: string[], message: string) => TellResult;
  writeStderr?: (chunk: string) => void;
}

export interface WatchdogResult {
  exitCode: 1 | 78;
  status: "noop" | "healthy" | "down";
  reason?: string;
  alerted: boolean;
}

function defaultRunTell(tellPath: string, args: string[], message: string): TellResult {
  const proc = Bun.spawnSync([tellPath, ...args], {
    stdin: new TextEncoder().encode(message),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function parseHealthPort(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

async function probeReadyz(
  portRaw: string,
  errLogPath: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<string | null> {
  const port = parseHealthPort(portRaw);
  if (port === null) {
    return `Invalid WORK_AGENT_HEALTH_PORT configured for /readyz probe. Inspect ${errLogPath} or run \`task service:status\`.`;
  }

  let response: Response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${port}/readyz`, {
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `Work Agent /readyz probe failed on port ${port}: ${detail}. Inspect ${errLogPath} or run \`task service:status\`.`;
  }

  let readyStatus: string | undefined;
  try {
    const body = (await response.json()) as { status?: unknown };
    if (typeof body?.status === "string") {
      readyStatus = body.status;
    }
  } catch {
    // Non-JSON response body; fall through to status check below.
  }

  if (response.ok && readyStatus === "ready") {
    return null;
  }

  const statusDetail = readyStatus ? ` (status=${readyStatus})` : "";
  return `Work Agent /readyz returned HTTP ${response.status}${statusDetail}. Inspect ${errLogPath} or run \`task service:status\`.`;
}

function alertDown(
  reason: string,
  whichTell: () => string | null,
  runTell: (tellPath: string, args: string[], message: string) => TellResult,
  writeStderr: (chunk: string) => void,
): boolean {
  let alerted = false;
  const tellPath = whichTell();
  if (!tellPath) {
    writeStderr("tell not found on PATH; skipping Tell notification.\n");
  } else {
    const res = runTell(
      tellPath,
      ["notify", "--level", "high", "--title", "Work Agent down", "-"],
      reason,
    );
    if (res.code === 0) {
      alerted = true;
    } else {
      writeStderr(`tell notify failed (exit ${res.code}).\n`);
    }
  }
  writeStderr(`${reason}\n`);
  return alerted;
}

export async function runWatchdog(options: WatchdogOptions = {}): Promise<WatchdogResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { exitCode: NOOP_EXIT_CODE, status: "noop", reason: "non-darwin", alerted: false };
  }

  const plist = options.plist ?? plistPath();
  const plistExists = options.plistExists ?? existsSync;
  if (!plistExists(plist)) {
    return { exitCode: NOOP_EXIT_CODE, status: "noop", reason: "not-installed", alerted: false };
  }

  const uid = "uid" in options ? options.uid : process.getuid?.();
  if (uid === undefined) {
    return { exitCode: NOOP_EXIT_CODE, status: "noop", reason: "no-uid", alerted: false };
  }

  const execLaunchctl = options.runLaunchctl ?? runLaunchctl;
  const logDirectory = options.logDirectory ?? defaultLogDirectory();
  const errLogPath = join(logDirectory, "launchd.err.log");
  const whichTell = options.whichTell ?? (() => Bun.which("tell"));
  const execTell = options.runTell ?? defaultRunTell;
  const writeStderr = options.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));

  const status = parseLaunchctlStatus(execLaunchctl(["print", `gui/${uid}/${SERVICE_LABEL}`]));
  if (!status.running) {
    const reason = `LaunchAgent ${SERVICE_LABEL} is not running. Inspect ${errLogPath} or run \`task service:status\`.`;
    const alerted = alertDown(reason, whichTell, execTell, writeStderr);
    return { exitCode: 1, status: "down", reason, alerted };
  }

  const env = options.env ?? process.env;
  const healthPort = env.WORK_AGENT_HEALTH_PORT?.trim();
  if (healthPort) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const probeError = await probeReadyz(healthPort, errLogPath, fetchImpl);
    if (probeError) {
      const alerted = alertDown(probeError, whichTell, execTell, writeStderr);
      return { exitCode: 1, status: "down", reason: probeError, alerted };
    }
  }

  return { exitCode: NOOP_EXIT_CODE, status: "healthy", alerted: false };
}

if (import.meta.main) {
  const result = await runWatchdog();
  process.exit(result.exitCode);
}
