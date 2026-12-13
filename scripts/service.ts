#!/usr/bin/env bun
/**
 * Manage the macOS launchd LaunchAgent for SlackDeskBot.
 * Usage: bun scripts/service.ts <install|start|stop|restart|status|logs|uninstall>
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { chmod, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const SERVICE_LABEL = "com.slackdeskbot.agent";
export const LAUNCHD_EXIT_TIMEOUT_SECONDS = 25;

export interface LaunchctlResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LaunchctlStatus {
  loaded: boolean;
  running: boolean;
  pid: number | null;
  lastExitCode: string | null;
}

export function parseLaunchctlStatus(res: LaunchctlResult): LaunchctlStatus {
  const loaded = res.code === 0;
  const running = loaded && /state = running/.test(res.stdout);
  const pidMatch = /pid = (\d+)/.exec(res.stdout);
  const lastExit = /last exit code = ([^\n]+)/.exec(res.stdout);
  return {
    loaded,
    running,
    pid: pidMatch ? Number(pidMatch[1]) : null,
    lastExitCode: lastExit?.[1]?.trim() ?? null,
  };
}

export interface GracefulRestartOptions {
  serviceTarget: string;
  domain: string;
  plist: string;
  plistExists: boolean;
  runLaunchctl: (args: string[]) => LaunchctlResult;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  drainTimeoutMs?: number;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface GracefulRestartResult {
  ok: boolean;
  oldPid: number | null;
  newPid: number | null;
  forced: boolean;
  error?: string;
}

/**
 * Gracefully restarts the launchd service:
 * 1. Sends SIGTERM so Hum and the service drain in-flight requests cleanly.
 * 2. Waits for the old PID to exit (falling back to `kickstart -k` only on timeout).
 * 3. Kicks the service without `-k` if KeepAlive is waiting on ThrottleInterval,
 *    then waits until a new PID is running.
 */
export async function gracefulRestart(
  options: GracefulRestartOptions,
): Promise<GracefulRestartResult> {
  if (!options.plistExists) {
    return {
      ok: false,
      oldPid: null,
      newPid: null,
      forced: false,
      error: "Service not installed; run `task service:install` first.",
    };
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const drainTimeoutMs = options.drainTimeoutMs ?? LAUNCHD_EXIT_TIMEOUT_SECONDS * 1000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;

  let status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
  if (!status.loaded) {
    const boot = options.runLaunchctl(["bootstrap", options.domain, options.plist]);
    if (boot.code !== 0) {
      return {
        ok: false,
        oldPid: null,
        newPid: null,
        forced: false,
        error: `Failed to start ${SERVICE_LABEL}: ${boot.stderr.trim()}`,
      };
    }
  }

  const oldPid = status.running ? status.pid : null;
  let forced = false;

  if (oldPid !== null) {
    const term = options.runLaunchctl(["kill", "SIGTERM", options.serviceTarget]);
    if (term.code !== 0) {
      return {
        ok: false,
        oldPid,
        newPid: null,
        forced: false,
        error: `Failed to signal ${SERVICE_LABEL}: ${term.stderr.trim()}`,
      };
    }

    const drainDeadline = now() + drainTimeoutMs;
    while (now() < drainDeadline) {
      await sleep(pollIntervalMs);
      status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
      if (!status.running || status.pid !== oldPid) break;
    }

    if (status.running && status.pid === oldPid) {
      const kick = options.runLaunchctl(["kickstart", "-k", options.serviceTarget]);
      if (kick.code !== 0) {
        return {
          ok: false,
          oldPid,
          newPid: null,
          forced: true,
          error: `Forced restart failed: ${kick.stderr.trim()}`,
        };
      }
      forced = true;
      status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
    }
  }

  if (!status.running || status.pid === null || status.pid === oldPid) {
    const kick = options.runLaunchctl(["kickstart", options.serviceTarget]);
    if (kick.code !== 0) {
      return {
        ok: false,
        oldPid,
        newPid: null,
        forced,
        error: `Failed to start ${SERVICE_LABEL} after drain: ${kick.stderr.trim()}`,
      };
    }
  }

  const startDeadline = now() + startupTimeoutMs;
  for (;;) {
    status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
    if (status.running && status.pid !== null && status.pid !== oldPid) {
      return { ok: true, oldPid, newPid: status.pid, forced };
    }
    if (now() >= startDeadline) {
      return {
        ok: false,
        oldPid,
        newPid: status.pid,
        forced,
        error: `Timed out waiting for ${SERVICE_LABEL} to start after restart.`,
      };
    }
    await sleep(pollIntervalMs);
  }
}

export function plistPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

export function defaultLogDirectory(home = homedir()): string {
  return join(home, "Library", "Logs", "SlackDeskBot");
}

export function defaultServiceEnvPath(home = homedir()): string {
  return join(home, ".config", "slack-desk-bot", "service.env");
}

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function launchAgentPlist(
  repository: string,
  mise: string,
  environmentFile: string,
  logDirectory = defaultLogDirectory(),
): string {
  const entry = join(repository, "scripts", "launch-agent.ts");
  const stdoutLog = join(logDirectory, "launchd.out.log");
  const stderrLog = join(logDirectory, "launchd.err.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(mise)}</string>
    <string>exec</string>
    <string>bun</string>
    <string>--</string>
    <string>bun</string>
    <string>${xml(entry)}</string>
    <string>${xml(environmentFile)}</string>
    <string>${xml(mise)}</string>
    <string>${xml(repository)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(repository)}</string>
  <key>StandardOutPath</key><string>${xml(stdoutLog)}</string>
  <key>StandardErrorPath</key><string>${xml(stderrLog)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ExitTimeOut</key><integer>${LAUNCHD_EXIT_TIMEOUT_SECONDS}</integer>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>Umask</key><integer>63</integer>
</dict>
</plist>
`;
}

function runLaunchctl(args: string[]): LaunchctlResult {
  const proc = Bun.spawnSync(["/bin/launchctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function uidTarget(): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("launchd service requires POSIX uid");
  return `gui/${uid}`;
}

function findMiseBin(): string {
  const found = Bun.which("mise");
  if (found) return found;
  const fallback = join(homedir(), ".local", "bin", "mise");
  if (existsSync(fallback)) return fallback;
  throw new Error("Mise is not installed or is not on PATH");
}

export async function installLaunchAgent(): Promise<string> {
  if (process.platform !== "darwin") {
    throw new Error("The supported service deployment requires macOS");
  }
  const mise = findMiseBin();
  const repository = await realpath(process.cwd());
  const environmentFile = defaultServiceEnvPath();
  if (!(await Bun.file(environmentFile).exists())) {
    throw new Error(`Create ${environmentFile} from .env.example before installing the service`);
  }
  if ((await stat(environmentFile)).mode & 0o077) {
    throw new Error(`Protect service credentials first: chmod 600 ${environmentFile}`);
  }

  const logDirectory = defaultLogDirectory();
  const agentsDirectory = join(homedir(), "Library", "LaunchAgents");
  const plist = plistPath();
  await mkdir(logDirectory, { recursive: true, mode: 0o700 });
  await mkdir(agentsDirectory, { recursive: true });
  await Bun.write(plist, launchAgentPlist(repository, mise, environmentFile, logDirectory));
  await chmod(plist, 0o600);

  const domain = uidTarget();
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;
  runLaunchctl(["bootout", serviceTarget]);
  const unloadDeadline = Date.now() + LAUNCHD_EXIT_TIMEOUT_SECONDS * 1000;
  while (Date.now() < unloadDeadline) {
    if (runLaunchctl(["print", serviceTarget]).code !== 0) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const boot = runLaunchctl(["bootstrap", domain, plist]);
  if (boot.code !== 0) {
    throw new Error(`launchctl could not load ${plist}: ${boot.stderr.trim()}`);
  }
  const kick = runLaunchctl(["kickstart", "-k", serviceTarget]);
  if (kick.code !== 0) {
    throw new Error(`launchctl could not start ${SERVICE_LABEL}: ${kick.stderr.trim()}`);
  }
  return plist;
}

async function main(): Promise<void> {
  if (process.platform !== "darwin") {
    console.error("launchd service manager is macOS-only.");
    process.exitCode = 1;
    return;
  }

  const command = process.argv[2] ?? "status";
  const plist = plistPath();
  const logDirectory = defaultLogDirectory();
  const domain = uidTarget();
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;

  switch (command) {
    case "install": {
      console.log(`Installed and started ${await installLaunchAgent()}`);
      break;
    }
    case "start": {
      if (!existsSync(plist)) {
        throw new Error("Service not installed; run `task service:install` first.");
      }
      const boot = runLaunchctl(["bootstrap", domain, plist]);
      if (boot.code !== 0) {
        const kick = runLaunchctl(["kickstart", "-k", serviceTarget]);
        if (kick.code !== 0) {
          throw new Error(`Failed to start ${SERVICE_LABEL}: ${kick.stderr.trim()}`);
        }
      }
      console.log(`Started ${SERVICE_LABEL}`);
      break;
    }
    case "stop": {
      runLaunchctl(["bootout", serviceTarget]);
      console.log(`Stopped ${SERVICE_LABEL}`);
      break;
    }
    case "restart": {
      const result = await gracefulRestart({
        serviceTarget,
        domain,
        plist,
        plistExists: existsSync(plist),
        runLaunchctl,
      });
      if (!result.ok) {
        throw new Error(result.error ?? `Restart failed for ${SERVICE_LABEL}`);
      }
      const transition =
        result.oldPid !== null
          ? ` (pid ${result.oldPid} -> ${result.newPid})`
          : ` (pid ${result.newPid})`;
      const mode = result.forced ? "Restarted (after drain timeout)" : "Gracefully restarted";
      console.log(`${mode} ${SERVICE_LABEL}${transition}`);
      break;
    }
    case "status": {
      const installed = existsSync(plist);
      const parsed = parseLaunchctlStatus(runLaunchctl(["print", serviceTarget]));
      console.log(
        JSON.stringify(
          {
            label: SERVICE_LABEL,
            installed,
            loaded: parsed.loaded,
            running: parsed.running,
            pid: parsed.pid,
            lastExitCode: parsed.lastExitCode,
            plist,
            logs: {
              stdout: join(logDirectory, "launchd.out.log"),
              stderr: join(logDirectory, "launchd.err.log"),
            },
          },
          null,
          2,
        ),
      );
      break;
    }
    case "logs": {
      const errPath = join(logDirectory, "launchd.err.log");
      const outPath = join(logDirectory, "launchd.out.log");
      if (existsSync(errPath)) {
        const lines = readFileSync(errPath, "utf8").trimEnd().split("\n").slice(-40);
        console.log(`=== stderr (${errPath}) ===\n${lines.join("\n")}`);
      }
      if (existsSync(outPath)) {
        const lines = readFileSync(outPath, "utf8").trimEnd().split("\n").slice(-40);
        console.log(`=== stdout (${outPath}) ===\n${lines.join("\n")}`);
      }
      break;
    }
    case "uninstall": {
      runLaunchctl(["bootout", serviceTarget]);
      if (existsSync(plist)) unlinkSync(plist);
      console.log(`Uninstalled ${SERVICE_LABEL}`);
      break;
    }
    default:
      console.error(
        "Usage: bun scripts/service.ts <install|start|stop|restart|status|logs|uninstall>",
      );
      process.exitCode = 2;
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Service command failed");
    process.exitCode = 1;
  }
}
