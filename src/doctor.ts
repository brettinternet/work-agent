import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { access, lstat, readFile, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
import { type Config, loadConfig } from "./config.ts";
import { isConversationStoreCorrupt } from "./conversation-store.ts";
import {
  checkInboxReadiness,
  checkTellReadiness,
  type InboxEscalationConfig,
  type InboxReadinessResult,
  type TellEscalationConfig,
  type TellReadinessResult,
} from "./escalation.ts";
import { checkGithubReadiness } from "./github-client.ts";
import type { ReadinessStatus } from "./health.ts";
import {
  isLocalServerMessage,
  LOCAL_PROTOCOL_VERSION,
  MAX_LOCAL_FRAME_BYTES,
} from "./local-protocol.ts";
import { McpContextProvider } from "./mcp-context.ts";
import { defaultSessionDirectory, PI_RESOURCE_POLICY_DESCRIPTION } from "./pi-backend.ts";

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
  githubReady?: () => Promise<string>;
  tellReady?: (config: TellEscalationConfig) => Promise<TellReadinessResult>;
  inboxReady?: (config: InboxEscalationConfig) => Promise<InboxReadinessResult>;
  homeDirectory?: string;
  agentDirectory?: string;
}

export interface BackendReadinessChecks {
  pi?: (workspace: string) => Promise<string>;
  github?: () => Promise<string>;
  mcpProvider?: McpContextProvider;
}

const REQUIRED_SETTINGS = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "WORK_AGENT_CWD",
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
    ["WORK_AGENT_SESSION_DIR", sessionDirectory(config)],
    ["the local control socket directory", dirname(config.socketPath)],
    ["the service environment file", join(homeDirectory, ".config", "work-agent", "service.env")],
    ...(config.escalation?.inbox
      ? ([["WORK_AGENT_INBOX_TOKEN_FILE", config.escalation.inbox.tokenFile]] as Array<
          [string, string]
        >)
      : []),
  ];
  for (const [label, path] of protectedPaths) {
    if (await workspaceContains(config.workspace, path)) return label;
  }
  return undefined;
}

function sessionDirectory(config: Config): string {
  return config.sessionDir ?? defaultSessionDirectory(config.workspace);
}

function conversationStorePath(config: Config): string {
  return join(sessionDirectory(config), "conversations.json");
}

async function checkSessionPath(config: Config): Promise<void> {
  const existing = await nearestExistingPath(sessionDirectory(config));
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

export async function checkBackendReadiness(
  config: Config,
  checks: BackendReadinessChecks = {},
): Promise<string> {
  const base = await (checks.pi ?? checkPiReadiness)(config.workspace);
  const github = config.github ? `; ${await (checks.github ?? checkGithubReadiness)()}` : "";
  if (!config.mcp) return base + github;
  const provider = checks.mcpProvider ?? new McpContextProvider(config.mcp.config);
  try {
    const catalog = await provider.catalog();
    return `${base}${github}; ${catalog.length} allowed MCP context tool${catalog.length === 1 ? "" : "s"} available`;
  } finally {
    if (!checks.mcpProvider) await provider.close();
  }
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
      "WORK_AGENT_CWD access",
      `Workspace is accessible in ${config.agentMode} mode`,
    );
  } catch {
    diagnostic(
      diagnostics,
      "fail",
      "WORK_AGENT_CWD access",
      `WORK_AGENT_CWD lacks permissions required for ${config.agentMode} mode`,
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
        ? `WORK_AGENT_CWD contains ${overlap}; choose a workspace that cannot expose service credentials`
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

  try {
    await checkSessionPath(config);
    diagnostic(diagnostics, "pass", "Session storage", "Pi session storage is writable");
  } catch {
    diagnostic(
      diagnostics,
      "fail",
      "Session storage",
      "WORK_AGENT_SESSION_DIR must be a creatable, writable directory",
    );
  }

  const storePath = conversationStorePath(config);
  if (isConversationStoreCorrupt(storePath)) {
    diagnostic(
      diagnostics,
      "fail",
      "Session storage",
      `Pi conversation store at ${storePath} is unreadable; restore it from backup or let the service quarantine it and start fresh`,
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
          `Health port ${config.healthPort} is in use by a running Work Agent (${runningStatus})`,
        );
      } else {
        diagnostic(
          diagnostics,
          "fail",
          "Health port",
          `Health port ${config.healthPort} is unavailable; stop its listener or change WORK_AGENT_HEALTH_PORT`,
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
        "Local control socket is in use by a running Work Agent",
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

  diagnostic(
    diagnostics,
    "pass",
    "Pi resources",
    `Agent directory: ${getAgentDir()}. ${PI_RESOURCE_POLICY_DESCRIPTION}; brokered commands are ${config.agentCommandMode}`,
  );

  try {
    const message = await checkBackendReadiness(config, {
      pi: dependencies.piReady,
      github: dependencies.githubReady,
    });
    diagnostic(diagnostics, "pass", "Pi readiness", message);
  } catch (error) {
    diagnostic(
      diagnostics,
      "fail",
      "Pi readiness",
      error instanceof Error ? error.message : "Pi readiness could not be checked",
    );
  }

  if (config.escalation?.tell?.enabled) {
    try {
      const tellResult = await (dependencies.tellReady ?? checkTellReadiness)(
        config.escalation.tell,
      );
      diagnostic(diagnostics, tellResult.status, "Tell escalation", tellResult.message);
    } catch {
      diagnostic(
        diagnostics,
        "warning",
        "Tell escalation",
        "Tell CLI availability could not be checked",
      );
    }
  }

  if (config.escalation?.inbox) {
    try {
      const inboxResult = await (dependencies.inboxReady ?? checkInboxReadiness)(
        config.escalation.inbox,
      );
      diagnostic(diagnostics, inboxResult.status, "Inbox escalation", inboxResult.message);
    } catch {
      diagnostic(
        diagnostics,
        "warning",
        "Inbox escalation",
        "Personal agent Inbox reachability could not be checked",
      );
    }
  }

  return { diagnostics, ok: diagnostics.every(({ status }) => status !== "fail") };
}
