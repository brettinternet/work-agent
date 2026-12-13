import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { access, lstat, mkdir, readFile, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from "@earendil-works/pi-ai";
import {
  getAgentDir,
  ModelRuntime,
  readStoredCredential,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { WebClient } from "@slack/web-api";
import { z } from "zod";
import { BACKENDS } from "./backend-table.ts";
import {
  claudeProcessEnvironment,
  claudeSandboxProfile,
  claudeSupportsMcpBridge,
  claudeSupportsSystemPrompt,
  defaultClaudeHome,
} from "./claude-backend.ts";
import {
  codexProcessEnvironment,
  codexSandboxProfile,
  codexSupportsMcpBridge,
  codexSupportsSystemPrompt,
  defaultCodexHome,
} from "./codex-backend.ts";
import { type Config, loadConfig } from "./config.ts";
import { isConversationStoreCorrupt } from "./conversation-store.ts";
import { checkGithubReadiness } from "./github-client.ts";
import type { ReadinessStatus } from "./health.ts";
import {
  isLocalServerMessage,
  LOCAL_PROTOCOL_VERSION,
  MAX_LOCAL_FRAME_BYTES,
} from "./local-protocol.ts";
import { PI_RESOURCE_POLICY_DESCRIPTION } from "./pi-backend.ts";
import { backendServiceDir, writeVerifiedPolicyFile } from "./seatbelt.ts";

export type DoctorStatus = "pass" | "fail" | "warning";

export interface DoctorDiagnostic {
  status: DoctorStatus;
  check: string;
  message: string;
}

export interface DoctorResult {
  diagnostics: DoctorDiagnostic[];
  ok: boolean;
}

interface SlackAuthentication {
  user_id?: string;
  /** Granted bot scopes, parsed by the Slack client from `x-oauth-scopes`. */
  response_metadata?: { scopes?: string[] };
}

interface DoctorDependencies {
  slackAuth?: (token: string) => Promise<SlackAuthentication>;
  slackCatchUpAccess?: (token: string) => Promise<void>;
  portAvailable?: (port: number, host: string) => Promise<boolean>;
  runningHealthStatus?: (port: number, host: string) => Promise<ReadinessStatus | undefined>;
  socketAvailable?: (path: string) => Promise<boolean>;
  runningLocalSocket?: (path: string) => Promise<boolean>;
  piReady?: (workspace: string) => Promise<string>;
  codexReady?: (config: Config) => Promise<string>;
  claudeReady?: (config: Config) => Promise<string>;
  githubReady?: () => Promise<string>;
  homeDirectory?: string;
  agentDirectory?: string;
}

const REQUIRED_SETTINGS = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_AGENT_CWD",
  "SLACK_ALLOWED_USER_IDS",
] as const;

function diagnostic(
  diagnostics: DoctorDiagnostic[],
  status: DoctorStatus,
  check: string,
  message: string,
): void {
  diagnostics.push({ status, check, message });
}

async function nearestExistingPath(path: string): Promise<string> {
  let candidate = path;
  while (true) {
    try {
      await stat(candidate);
      return candidate;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

async function checkWorkspace(config: Config): Promise<void> {
  const permissions =
    constants.R_OK | constants.X_OK | (config.agentMode === "read-write" ? constants.W_OK : 0);
  await access(config.workspace, permissions);
}

async function canonicalPotentialPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const existing = await nearestExistingPath(absolute);
  return resolve(realpathSync(existing), relative(existing, absolute));
}

async function workspaceContains(workspace: string, protectedPath: string): Promise<boolean> {
  const nested = relative(
    await canonicalPotentialPath(workspace),
    await canonicalPotentialPath(protectedPath),
  );
  return (
    nested === "" || (nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested))
  );
}

export async function workspaceCredentialOverlap(
  config: Config,
  homeDirectory = homedir(),
  agentDirectory = getAgentDir(),
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const ghConfigDir = environment.GH_CONFIG_DIR?.trim();
  const xdgConfigHome = environment.XDG_CONFIG_HOME?.trim();
  const protectedPaths: Array<[string, string]> = [
    ["the user home directory", homeDirectory],
    ["the Pi agent directory", agentDirectory],
    ["the Codex credential directory", join(homeDirectory, ".codex")],
    ["the Claude credential directory", join(homeDirectory, ".claude")],
    ["the default Pi agent directory", join(homeDirectory, ".pi", "agent")],
    ["the macOS keychain directory", join(homeDirectory, "Library", "Keychains")],
    ...(config.github
      ? [
          ...(ghConfigDir ? ([["GH_CONFIG_DIR", ghConfigDir]] as Array<[string, string]>) : []),
          ...(xdgConfigHome
            ? ([["the GitHub CLI config directory", join(xdgConfigHome, "gh")]] as Array<
                [string, string]
              >)
            : []),
          ["the default GitHub CLI config directory", join(homeDirectory, ".config", "gh")] as [
            string,
            string,
          ],
        ]
      : []),
    ...Object.values(BACKENDS).flatMap(
      (backend): Array<[string, string]> => [
        [backend.storageSetting, backend.sessionHome(config)],
        ...(backend.serviceDir
          ? [[`${backend.label} service directory`, backend.serviceDir(config)] as [string, string]]
          : []),
      ],
    ),
    ["the local control socket directory", dirname(config.socketPath)],
    [
      "the service environment file",
      join(homeDirectory, ".config", "slack-desk-bot", "service.env"),
    ],
  ];
  for (const [label, path] of protectedPaths) {
    if (await workspaceContains(config.workspace, path)) return label;
  }
  return undefined;
}

/** Only backends with an external conversation mapping store return a path. */
function backendStorePath(config: Config): string | undefined {
  const backend = BACKENDS[config.agentBackend];
  if (!backend.hasConversationStore) return undefined;
  return join(backend.serviceDir?.(config) ?? backend.sessionHome(config), "conversations.json");
}

async function checkSessionPath(config: Config): Promise<void> {
  const sessionPath = BACKENDS[config.agentBackend].sessionHome(config);
  const existing = await nearestExistingPath(sessionPath);
  const metadata = await stat(existing);
  if (!metadata.isDirectory()) throw new Error("an existing path component is not a directory");
  await access(existing, constants.W_OK | constants.X_OK);
}

export async function isLocalSocketAvailable(path: string): Promise<boolean> {
  const parent = await nearestExistingPath(dirname(path));
  await access(parent, constants.W_OK | constants.X_OK);
  try {
    const metadata = await lstat(path);
    if (!metadata.isSocket() || metadata.uid !== process.getuid?.()) return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(true);
      else reject(error);
    });
  });
}

export async function isPortAvailable(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen({ host, port, exclusive: true }, () => {
      server.close((error) => (error ? reject(error) : resolve(true)));
    });
  });
}

const healthSnapshotSchema = z.object({
  status: z.enum(["ready", "degraded", "unhealthy"]),
  started_at: z.string(),
  uptime_ms: z.number(),
  slack: z.object({ connection: z.string() }),
  backend: z.object({ available: z.boolean() }),
  queue: z.object({ active: z.number() }),
});

function parseHealthSnapshotStatus(body: unknown): ReadinessStatus | undefined {
  const parsed = healthSnapshotSchema.safeParse(body);
  return parsed.success ? parsed.data.status : undefined;
}

function healthProbeHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export async function probeRunningHealthServer(
  port: number,
  host = "127.0.0.1",
): Promise<ReadinessStatus | undefined> {
  try {
    const response = await fetch(`http://${healthProbeHost(host)}:${port}/readyz`, {
      signal: AbortSignal.timeout(1_000),
    });
    if (response.status !== 200 && response.status !== 503) return undefined;
    return parseHealthSnapshotStatus(await response.json());
  } catch {
    return undefined;
  }
}

export async function probeRunningLocalSocket(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    const uid = process.getuid?.();
    if (!metadata.isSocket() || (uid !== undefined && metadata.uid !== uid)) return false;
  } catch {
    return false;
  }

  return new Promise((resolve) => {
    const requestId = randomUUID();
    const socket = createConnection(path);
    let buffer = "";
    let settled = false;

    const finish = (running: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(running);
    };

    socket.setEncoding("utf8");
    socket.setTimeout(1_000, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ v: LOCAL_PROTOCOL_VERSION, type: "status", requestId })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      if (Buffer.byteLength(buffer) > MAX_LOCAL_FRAME_BYTES) {
        finish(false);
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const message: unknown = JSON.parse(buffer.slice(0, newline));
        finish(
          isLocalServerMessage(message) &&
            message.type === "response" &&
            message.requestId === requestId,
        );
      } catch {
        finish(false);
      }
    });
  });
}

class ReadOnlyPiCredentials implements CredentialStore {
  constructor(private readonly authPath: string) {}

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return readStoredCredential(providerId, this.authPath);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    let contents: string;
    try {
      contents = await readFile(this.authPath, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
    const stored = JSON.parse(contents) as Record<string, { type?: unknown }>;
    return Object.entries(stored)
      .filter((entry): entry is [string, { type: "api_key" | "oauth" }] =>
        ["api_key", "oauth"].includes(String(entry[1]?.type)),
      )
      .map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  async modify(): Promise<Credential | undefined> {
    throw new Error("Doctor credential storage is read-only");
  }

  async delete(): Promise<void> {
    throw new Error("Doctor credential storage is read-only");
  }
}

const executeFile = promisify(execFile);

interface CliReadinessDependencies {
  executeFile?: typeof executeFile;
  platform?: NodeJS.Platform;
}

interface CliReadinessSpec {
  command: string;
  cliLabel: string;
  unsupportedPlatformMessage: string;
  readOnlyOnlyMessage?: string;
  home(config: Config): string;
  executable(config: Config): string | undefined;
  executableEnvVar: string;
  env(home: string): NodeJS.ProcessEnv;
  helpArgs: readonly string[];
  supportsSystemPrompt(help: string): boolean;
  supportsMcpBridge(help: string): boolean;
  mcpBridgeUnsupportedMessage: string;
  authArgs: readonly string[];
  missingAuthMessage(home: string): string;
  sandboxProfile(config: Config, home: string, executable: string): string;
  confinementErrorMessage: string;
  readyMessage(config: Config): string;
  systemPromptFallbackMessage: string;
}

/**
 * `sandbox-exec -p` truncates long profiles, so readiness checks the same way
 * the backends run: from a verified profile file in the service-owned directory.
 */
function writeProfile(home: string, profile: string): string {
  const path = join(backendServiceDir(home), "readiness.sb");
  writeVerifiedPolicyFile(path, profile);
  return path;
}

async function checkCliReadiness(
  spec: CliReadinessSpec,
  config: Config,
  dependencies: CliReadinessDependencies = {},
): Promise<string> {
  const run = dependencies.executeFile ?? executeFile;
  if ((dependencies.platform ?? process.platform) !== "darwin") {
    throw new Error(spec.unsupportedPlatformMessage);
  }
  if (spec.readOnlyOnlyMessage && config.agentMode !== "read-only") {
    throw new Error(spec.readOnlyOnlyMessage);
  }
  const home = spec.home(config);
  await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
  const environment = spec.env(home);
  let executable = spec.executable(config);
  if (!executable) {
    try {
      executable = (
        await run("/usr/bin/which", [spec.command], { env: environment })
      ).stdout.trim();
    } catch {
      throw new Error(`${spec.cliLabel} is not installed or is not on PATH`);
    }
  }
  try {
    executable = realpathSync(executable);
    await run(executable, ["--version"], { timeout: 10_000, env: environment });
  } catch {
    throw new Error(`${spec.cliLabel} could not be executed; verify ${spec.executableEnvVar}`);
  }
  const requiresMcpBridge = Boolean(
    config.agentCommandMode === "brokered" || config.mcp || config.github,
  );
  let systemPromptSupported = true;
  if (config.instructions || requiresMcpBridge) {
    let helpOutput: string | undefined;
    try {
      helpOutput = (
        await run(executable, spec.helpArgs, {
          timeout: 10_000,
          env: environment,
        })
      ).stdout;
    } catch {
      helpOutput = undefined;
    }
    if (config.instructions) {
      systemPromptSupported = helpOutput !== undefined && spec.supportsSystemPrompt(helpOutput);
    }
    if (requiresMcpBridge && (helpOutput === undefined || !spec.supportsMcpBridge(helpOutput))) {
      throw new Error(spec.mcpBridgeUnsupportedMessage);
    }
  }
  try {
    await run(executable, spec.authArgs, { timeout: 10_000, env: environment });
  } catch {
    throw new Error(spec.missingAuthMessage(home));
  }
  try {
    const profile = spec.sandboxProfile(config, home, executable);
    await run(
      "/usr/bin/sandbox-exec",
      ["-f", writeProfile(home, profile), executable, "--version"],
      {
        timeout: 20_000,
        cwd: config.workspace,
        env: environment,
      },
    );
  } catch {
    throw new Error(spec.confinementErrorMessage);
  }
  return (
    spec.readyMessage(config) + (systemPromptSupported ? "" : spec.systemPromptFallbackMessage)
  );
}

const CODEX_READINESS: CliReadinessSpec = {
  command: "codex",
  cliLabel: "Codex CLI",
  unsupportedPlatformMessage:
    "Codex requires macOS Seatbelt sandboxing; this platform is unsupported",
  readOnlyOnlyMessage: "Codex currently supports read-only mode only",
  home: (config) => config.codexHome ?? defaultCodexHome(config.workspace),
  executable: (config) => config.codexExecutable,
  executableEnvVar: "SLACK_CODEX_EXECUTABLE",
  env: codexProcessEnvironment,
  helpArgs: ["exec", "--help"],
  supportsSystemPrompt: codexSupportsSystemPrompt,
  supportsMcpBridge: codexSupportsMcpBridge,
  mcpBridgeUnsupportedMessage:
    "Codex CLI does not support --config/-c overrides required for the internal MCP capability bridge",
  authArgs: ["login", "status"],
  missingAuthMessage: (home) =>
    `Codex authentication is missing; run \`CODEX_HOME=${home} codex login\``,
  sandboxProfile: (config, home, executable) =>
    codexSandboxProfile(config.workspace, home, executable),
  confinementErrorMessage:
    "Codex process confinement is unavailable; macOS Seatbelt must be enabled",
  readyMessage: () => "Codex CLI authentication and read-only process confinement are available",
  systemPromptFallbackMessage:
    "; this CLI lacks developer instruction support, so instructions will be prefixed to prompts",
};

const CLAUDE_READINESS: CliReadinessSpec = {
  command: "claude",
  cliLabel: "Claude Code CLI",
  unsupportedPlatformMessage:
    "Claude Code requires macOS Seatbelt sandboxing; this platform is unsupported",
  home: (config) => config.claudeHome ?? defaultClaudeHome(config.workspace),
  executable: (config) => config.claudeExecutable,
  executableEnvVar: "SLACK_CLAUDE_EXECUTABLE",
  env: claudeProcessEnvironment,
  helpArgs: ["--help"],
  supportsSystemPrompt: claudeSupportsSystemPrompt,
  supportsMcpBridge: claudeSupportsMcpBridge,
  mcpBridgeUnsupportedMessage:
    "Claude Code CLI does not support --mcp-config and --strict-mcp-config required for the internal MCP capability bridge",
  authArgs: ["auth", "status"],
  missingAuthMessage: (home) =>
    `Claude Code authentication is missing; run \`CLAUDE_CONFIG_DIR=${home} claude auth login\``,
  sandboxProfile: (config, home, executable) =>
    claudeSandboxProfile(config.workspace, home, executable, config.agentMode),
  confinementErrorMessage:
    "Claude process confinement is unavailable; macOS Seatbelt must be enabled",
  readyMessage: (config) =>
    `Claude Code authentication and ${config.agentMode} process confinement are available`,
  systemPromptFallbackMessage:
    "; this CLI lacks --append-system-prompt, so instructions will be prefixed to prompts",
};

export function checkCodexReadiness(
  config: Config,
  dependencies: CliReadinessDependencies = {},
): Promise<string> {
  return checkCliReadiness(CODEX_READINESS, config, dependencies);
}

export function checkClaudeReadiness(
  config: Config,
  dependencies: CliReadinessDependencies = {},
): Promise<string> {
  return checkCliReadiness(CLAUDE_READINESS, config, dependencies);
}

export async function checkPiReadiness(workspace: string): Promise<string> {
  const agentDir = getAgentDir();
  const authPath = join(agentDir, "auth.json");
  const settings = SettingsManager.create(workspace, agentDir, { projectTrusted: false });
  const settingsErrors = settings.drainErrors();
  if (settingsErrors.length > 0)
    throw new Error("Pi settings could not be read; run `pi` to repair them");

  const runtime = await ModelRuntime.create({
    credentials: new ReadOnlyPiCredentials(authPath),
    modelsPath: join(agentDir, "models.json"),
    refreshOnCreate: false,
  });
  const runtimeError = runtime.getError();
  if (runtimeError) throw new Error("Pi model configuration is invalid; run `pi` to repair it");

  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  if ((provider && !modelId) || (!provider && modelId)) {
    throw new Error("Pi's default provider/model setting is incomplete; select a model in `pi`");
  }

  if (provider && modelId) {
    if (!runtime.getModel(provider, modelId)) {
      throw new Error("Pi's default model is unavailable; select another model in `pi`");
    }
    const auth = await runtime.checkAuth(provider, { signal: AbortSignal.timeout(10_000) });
    if (!auth)
      throw new Error(`Pi authentication is missing for ${provider}; run \`pi\` and /login`);
    return `Pi model ${provider}/${modelId} has local ${auth.type} authentication`;
  }

  const available = await runtime.getAvailable(undefined, { signal: AbortSignal.timeout(10_000) });
  const model = available[0];
  if (!model) throw new Error("No authenticated Pi model is available; run `pi` and /login");
  return `Pi model ${model.provider}/${model.id} is available`;
}

export async function runDoctor(
  environment: NodeJS.ProcessEnv = process.env,
  dependencies: DoctorDependencies = {},
): Promise<DoctorResult> {
  const diagnostics: DoctorDiagnostic[] = [];
  const missing = REQUIRED_SETTINGS.filter((name) => !environment[name]?.trim());
  for (const name of REQUIRED_SETTINGS) {
    diagnostic(
      diagnostics,
      missing.includes(name) ? "fail" : "pass",
      name,
      missing.includes(name) ? `${name} is required; set it in .env` : `${name} is set`,
    );
  }

  const prefixes = [
    ["SLACK_BOT_TOKEN", "xoxb-"],
    ["SLACK_APP_TOKEN", "xapp-"],
  ] as const;
  for (const [name, prefix] of prefixes) {
    const value = environment[name]?.trim();
    if (!value) continue;
    const valid = value.startsWith(prefix);
    diagnostic(
      diagnostics,
      valid ? "pass" : "fail",
      `${name} format`,
      valid ? `${name} has the expected prefix` : `${name} must start with ${prefix}`,
    );
  }

  if (missing.length > 0) return { diagnostics, ok: false };

  let config: Config;
  try {
    config = loadConfig(environment);
    diagnostic(diagnostics, "pass", "Configuration", "Configuration values are valid");
  } catch (error) {
    diagnostic(
      diagnostics,
      "fail",
      "Configuration",
      error instanceof Error ? error.message : "Configuration could not be loaded",
    );
    return { diagnostics, ok: false };
  }

  try {
    await checkWorkspace(config);
    diagnostic(
      diagnostics,
      "pass",
      "SLACK_AGENT_CWD access",
      `Workspace is accessible in ${config.agentMode} mode`,
    );
  } catch {
    diagnostic(
      diagnostics,
      "fail",
      "SLACK_AGENT_CWD access",
      `SLACK_AGENT_CWD lacks permissions required for ${config.agentMode} mode`,
    );
  }

  try {
    const overlap = await workspaceCredentialOverlap(
      config,
      dependencies.homeDirectory,
      dependencies.agentDirectory,
      environment,
    );
    diagnostic(
      diagnostics,
      overlap ? "fail" : "pass",
      "Workspace credential isolation",
      overlap
        ? `SLACK_AGENT_CWD contains ${overlap}; choose a workspace that cannot expose service credentials`
        : "Workspace does not contain service credential or state paths",
    );
  } catch {
    diagnostic(
      diagnostics,
      "fail",
      "Workspace credential isolation",
      "Workspace credential overlap could not be checked",
    );
  }

  const backend = BACKENDS[config.agentBackend];
  try {
    await checkSessionPath(config);
    diagnostic(
      diagnostics,
      "pass",
      "Session storage",
      `${backend.label} session storage is writable`,
    );
  } catch {
    diagnostic(
      diagnostics,
      "fail",
      "Session storage",
      `${backend.storageSetting} must be a creatable, writable directory`,
    );
  }

  const storePath = backendStorePath(config);
  if (storePath && isConversationStoreCorrupt(storePath)) {
    diagnostic(
      diagnostics,
      "fail",
      "Session storage",
      `${backend.label} conversation store at ${storePath} is unreadable; restore it from backup or let the service quarantine it and start fresh`,
    );
  }

  try {
    const available = await (dependencies.portAvailable ?? isPortAvailable)(
      config.healthPort,
      config.healthHost,
    );
    if (available) {
      diagnostic(
        diagnostics,
        "pass",
        "Health port",
        `Health port ${config.healthPort} is available`,
      );
    } else {
      const runningStatus = await (dependencies.runningHealthStatus ?? probeRunningHealthServer)(
        config.healthPort,
        config.healthHost,
      );
      if (runningStatus) {
        diagnostic(
          diagnostics,
          runningStatus === "ready" ? "pass" : "warning",
          "Health port",
          `Health port ${config.healthPort} is in use by a running SlackDeskBot (${runningStatus})`,
        );
      } else {
        diagnostic(
          diagnostics,
          "fail",
          "Health port",
          `Health port ${config.healthPort} is unavailable; stop its listener or change SLACK_AGENT_HEALTH_PORT`,
        );
      }
    }
  } catch {
    diagnostic(diagnostics, "fail", "Health port", "Health port availability could not be checked");
  }

  try {
    const available = await (dependencies.socketAvailable ?? isLocalSocketAvailable)(
      config.socketPath,
    );
    if (available) {
      diagnostic(
        diagnostics,
        "pass",
        "Local control socket",
        "Local control socket path is available",
      );
    } else if (
      await (dependencies.runningLocalSocket ?? probeRunningLocalSocket)(config.socketPath)
    ) {
      diagnostic(
        diagnostics,
        "pass",
        "Local control socket",
        "Local control socket is in use by a running SlackDeskBot",
      );
    } else {
      diagnostic(
        diagnostics,
        "fail",
        "Local control socket",
        "Local control socket path is occupied or unsafe",
      );
    }
  } catch {
    diagnostic(
      diagnostics,
      "fail",
      "Local control socket",
      "Local control socket parent must be writable and owner-controlled",
    );
  }

  if (config.slackBotToken.startsWith("xoxb-")) {
    try {
      const authenticate =
        dependencies.slackAuth ??
        ((token: string) => new WebClient(token).auth.test() as Promise<SlackAuthentication>);
      const authentication = await authenticate(config.slackBotToken);
      if (!authentication.user_id) throw new Error("bot user ID missing");
      diagnostic(diagnostics, "pass", "Slack authentication", "Slack bot authentication succeeded");
      const scopes = authentication.response_metadata?.scopes;
      if (scopes) {
        const uploads = scopes.includes("files:write");
        diagnostic(
          diagnostics,
          uploads ? "pass" : "warning",
          "Slack file uploads",
          uploads
            ? "Long channel replies can attach the full response"
            : "files:write is missing, so long channel replies cannot attach the full response; update the app from slack-app-manifest.yaml and reinstall it",
        );
      }
    } catch {
      diagnostic(
        diagnostics,
        "fail",
        "Slack authentication",
        "Slack auth.test failed; verify SLACK_BOT_TOKEN and reinstall the app if needed",
      );
    }

    try {
      const checkCatchUpAccess =
        dependencies.slackCatchUpAccess ??
        (async (token: string) => {
          await new WebClient(token).users.conversations({
            types: "public_channel,private_channel,im",
            exclude_archived: true,
            limit: 1,
          });
        });
      await checkCatchUpAccess(config.slackBotToken);
      diagnostic(
        diagnostics,
        "pass",
        "Slack catch-up access",
        "Slack conversation discovery permissions succeeded",
      );
    } catch {
      diagnostic(
        diagnostics,
        "fail",
        "Slack catch-up access",
        "Slack conversation discovery failed; update the app from slack-app-manifest.yaml, reinstall it, and refresh SLACK_BOT_TOKEN",
      );
    }
  }

  if (config.agentBackend === "pi") {
    diagnostic(
      diagnostics,
      "pass",
      "Pi resources",
      `Agent directory: ${getAgentDir()}. ${PI_RESOURCE_POLICY_DESCRIPTION}; brokered commands are ${config.agentCommandMode}`,
    );
  }

  const readinessCheck = `${backend.label} readiness`;
  try {
    const message = await backend.checkReady(config, {
      pi: dependencies.piReady ?? checkPiReadiness,
      codex: dependencies.codexReady ?? checkCodexReadiness,
      claude: dependencies.claudeReady ?? checkClaudeReadiness,
      github: dependencies.githubReady ?? checkGithubReadiness,
    });
    diagnostic(diagnostics, "pass", readinessCheck, message);
  } catch (error) {
    diagnostic(
      diagnostics,
      "fail",
      readinessCheck,
      error instanceof Error ? error.message : `${readinessCheck} could not be checked`,
    );
  }

  return { diagnostics, ok: diagnostics.every(({ status }) => status !== "fail") };
}
