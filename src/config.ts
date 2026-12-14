import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RollingBudget } from "./abuse-gate.ts";
import type { QueueLimits, TurnBudget } from "./agent.ts";
import {
  type EscalationConfig,
  TELL_LEVELS,
  type TellLevel,
  validateInboxTokenFile,
  validateInboxUrl,
} from "./escalation.ts";
import { loadMcpConfig, type McpConfig } from "./mcp-context.ts";
import { type ModelSelection, resolveModelSelection } from "./models.ts";
import { validateAllowedDomainPattern } from "./web-fetch.ts";

export type AgentMode = "read-only" | "read-write";
export type AgentCommandMode = "off" | "brokered";
export type AgentBackendKind = "pi";
export type SlackUserAccessMode = "allowlist" | "workspace";

export interface Config {
  slackBotToken: string;
  slackAppToken: string;
  workspace: string;
  userAccessMode: SlackUserAccessMode;
  allowedUserIds: Set<string>;
  blockedUserIds: Set<string>;
  operatorUserIds: Set<string>;
  dedicatedChannelIds: Set<string>;
  agentBackend: AgentBackendKind;
  agentMode: AgentMode;
  agentCommandMode: AgentCommandMode;
  modelSelection: ModelSelection;
  enableRepoFun?: boolean;
  lazyTools: boolean;
  instructions?: string;
  mcp?: { path: string; config: McpConfig };
  github?: { repos: string[] };
  escalation?: EscalationConfig;
  queueLimits: QueueLimits;
  /** Ordinary users get `standard`; operators and operator-authorized users get `elevated`. */
  turnBudgets: { standard: TurnBudget; elevated: TurnBudget };
  /** Rolling per-user token/USD budgets for non-operator users. */
  rollingBudgets: { standard: readonly RollingBudget[]; elevated: readonly RollingBudget[] };
  configuredMaxConcurrentConversations: number;
  sessionDir?: string;
  durableStateDir: string;
  memoryDir: string;
  logDir: string;
  webFetch: {
    enabled: boolean;
    allowedDomains?: string[];
  };
  maxActiveSessions: number;
  sessionIdleMs: number;
  healthHost: string;
  healthPort: number;
  socketPath: string;
}

const DEFAULTS = {
  timeoutMs: 300_000,
  queueWaitMs: 600_000,
  maxQueuedPerConversation: 2,
  maxConcurrentConversations: 3,
  maxGlobalQueue: 20,
  maxPendingPerRequester: 3,
  rateLimitBurst: 3,
  rateLimitRefillMs: 60_000,
  maxActiveSessions: 32,
  sessionIdleMs: 3_600_000,
  standardWallTimeMs: 180_000,
  healthHost: "127.0.0.1",
  healthPort: 3_210,
} as const;

export const MEMBER_ID_PATTERN = /^[UW][A-Z0-9]+$/;
export const CHANNEL_ID_PATTERN = /^[CG][A-Z0-9]+$/;

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optional(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  return environment[name]?.trim() || undefined;
}

function optionalBoolean(environment: NodeJS.ProcessEnv, name: string, fallback = false): boolean {
  const configured = environment[name]?.trim().toLowerCase();
  if (!configured) return fallback;
  if (configured === "true" || configured === "1") return true;
  if (configured === "false" || configured === "0") return false;
  throw new Error(`${name} must be true or false`);
}

function positiveInteger(environment: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const configured = environment[name]?.trim();
  if (!configured) return fallback;
  const value = Number(configured);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function port(environment: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = positiveInteger(environment, name, fallback);
  if (value > 65_535) throw new Error(`${name} must be a valid TCP port`);
  return value;
}

export function defaultSocketPath(environment: NodeJS.ProcessEnv = process.env): string {
  const base =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "work-agent")
      : environment.XDG_RUNTIME_DIR?.trim() || join(homedir(), ".local", "state", "work-agent");
  return join(base, "control.sock");
}

function isInsideDir(filePath: string, directoryPath: string): boolean {
  const rel = relative(resolve(directoryPath), resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Resolves the dedicated owner-only SQLite state directory (`owner.sqlite`, `session.sqlite`,
 * `app.sqlite`, `auth.json`). Kept separate from the control socket directory so `openStore`
 * enforces strict regular-file 0700/0600 tree invariants.
 */
export function resolveDurableStateDir(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const configuredSessionDir = environment.WORK_AGENT_SESSION_DIR?.trim();
  if (configuredSessionDir) return resolve(configuredSessionDir);
  const socketPath = resolve(
    optional(environment, "WORK_AGENT_SOCKET_PATH") ?? defaultSocketPath(environment),
  );
  const runtimeDir = environment.XDG_RUNTIME_DIR?.trim();
  const baseDir =
    platform !== "darwin" && runtimeDir && isInsideDir(socketPath, runtimeDir)
      ? join(homedir(), ".local", "state", "work-agent")
      : resolve(socketPath, "..");
  return join(baseDir, "durable");
}

export function defaultMemoryDir(): string {
  return join(homedir(), ".config", "work-agent", "memory");
}

export function defaultLogDirectory(home = homedir()): string {
  return join(home, "Library", "Logs", "work-agent");
}

function canonicalPotentialPathSync(path: string): string {
  const absolute = resolve(path);
  let candidate = absolute;
  while (!statSync(candidate, { throwIfNoEntry: false })) {
    const parent = dirname(candidate);
    if (parent === candidate) return absolute;
    candidate = parent;
  }
  return resolve(realpathSync(candidate), relative(candidate, absolute));
}

function isInsideOrEqualDir(candidate: string, directory: string): boolean {
  const rel = relative(directory, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function loadInstructions(environment: NodeJS.ProcessEnv): string | undefined {
  const inline = optional(environment, "WORK_AGENT_INSTRUCTIONS");
  const file = optional(environment, "WORK_AGENT_INSTRUCTIONS_FILE");

  if (inline && file) {
    throw new Error("Set only one of WORK_AGENT_INSTRUCTIONS or WORK_AGENT_INSTRUCTIONS_FILE");
  }
  if (!file) return inline;
  if (!isAbsolute(file)) {
    throw new Error("WORK_AGENT_INSTRUCTIONS_FILE must be an absolute path");
  }
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`WORK_AGENT_INSTRUCTIONS_FILE is not a file: ${file}`);
  }

  const instructions = readFileSync(file, "utf8").trim();
  if (!instructions) throw new Error(`WORK_AGENT_INSTRUCTIONS_FILE is empty: ${file}`);
  return instructions;
}

function loadEscalationConfig(
  workspace: string,
  environment: NodeJS.ProcessEnv,
): EscalationConfig | undefined {
  const tellEnabled = optionalBoolean(environment, "WORK_AGENT_TELL_ENABLED", false);
  const tellExecutable = optional(environment, "WORK_AGENT_TELL_EXECUTABLE");
  const rawTellLevel = optional(environment, "WORK_AGENT_TELL_DEFAULT_LEVEL");
  const inboxUrl = optional(environment, "WORK_AGENT_INBOX_URL");
  const inboxTokenFile = optional(environment, "WORK_AGENT_INBOX_TOKEN_FILE");
  const rawToolEnabled = optional(environment, "WORK_AGENT_ESCALATION_TOOL_ENABLED");

  if (tellExecutable && !isAbsolute(tellExecutable)) {
    throw new Error("WORK_AGENT_TELL_EXECUTABLE must be an absolute path");
  }
  const tellDefaultLevel: TellLevel = (rawTellLevel ?? "normal") as TellLevel;
  if (!TELL_LEVELS.includes(tellDefaultLevel)) {
    throw new Error("WORK_AGENT_TELL_DEFAULT_LEVEL must be low, normal, high, or urgent");
  }

  if ((inboxUrl && !inboxTokenFile) || (!inboxUrl && inboxTokenFile)) {
    throw new Error("WORK_AGENT_INBOX_URL and WORK_AGENT_INBOX_TOKEN_FILE must be set together");
  }

  const inbox =
    inboxUrl && inboxTokenFile
      ? {
          ...validateInboxUrl(inboxUrl),
          tokenFile: validateInboxTokenFile(workspace, inboxTokenFile),
        }
      : undefined;

  const tell = tellEnabled
    ? {
        enabled: true,
        ...(tellExecutable ? { executable: tellExecutable } : {}),
        defaultLevel: tellDefaultLevel,
      }
    : undefined;

  // Validate boolean format even when no transport is configured.
  const toolEnabled = optionalBoolean(
    environment,
    "WORK_AGENT_ESCALATION_TOOL_ENABLED",
    Boolean(tell || inbox),
  );

  if (!tell && !inbox) {
    if (rawToolEnabled !== undefined && toolEnabled) {
      throw new Error(
        "WORK_AGENT_ESCALATION_TOOL_ENABLED requires WORK_AGENT_TELL_ENABLED or WORK_AGENT_INBOX_URL",
      );
    }
    return undefined;
  }

  return {
    ...(tell ? { tell } : {}),
    ...(inbox ? { inbox } : {}),
    toolEnabled,
  };
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): Config {
  const slackBotToken = required(environment, "SLACK_BOT_TOKEN");
  const slackAppToken = required(environment, "SLACK_APP_TOKEN");
  const configuredWorkspace = required(environment, "WORK_AGENT_CWD");
  const workspace = resolve(configuredWorkspace);
  const rawUserAccessMode = optional(environment, "SLACK_USER_ACCESS") ?? "allowlist";
  if (rawUserAccessMode !== "allowlist" && rawUserAccessMode !== "workspace") {
    throw new Error("SLACK_USER_ACCESS must be allowlist or workspace");
  }
  const userAccessMode: SlackUserAccessMode = rawUserAccessMode;
  const rawAllowedUserIds =
    userAccessMode === "allowlist"
      ? required(environment, "SLACK_ALLOWED_USER_IDS")
      : (optional(environment, "SLACK_ALLOWED_USER_IDS") ?? "");
  const allowedUserIds = new Set(
    rawAllowedUserIds
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const blockedUserIds = new Set(
    (optional(environment, "SLACK_BLOCKED_USER_IDS") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const operatorUserIds = new Set(
    (optional(environment, "SLACK_OPERATOR_USER_IDS") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const dedicatedChannelIds = new Set(
    (optional(environment, "SLACK_DEDICATED_CHANNEL_IDS") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const agentBackend = environment.WORK_AGENT_BACKEND?.trim() || "pi";
  const agentMode = environment.WORK_AGENT_MODE?.trim() || "read-only";
  const agentCommandMode = environment.WORK_AGENT_COMMAND_MODE?.trim() || "off";
  const enableRepoFun = optionalBoolean(environment, "WORK_AGENT_ENABLE_REPO_FUN", false);
  const lazyTools = optionalBoolean(environment, "WORK_AGENT_LAZY_TOOLS", true);
  const configuredSessionDir = environment.WORK_AGENT_SESSION_DIR?.trim();
  const configuredMemoryDir = optional(environment, "WORK_AGENT_MEMORY_DIR");
  const memoryDir = configuredMemoryDir ? resolve(configuredMemoryDir) : defaultMemoryDir();
  const configuredLogDir = optional(environment, "WORK_AGENT_LOG_DIR");
  const logDir = configuredLogDir ? resolve(configuredLogDir) : defaultLogDirectory();
  const webFetchEnabled = optionalBoolean(environment, "WORK_AGENT_WEB_FETCH_ENABLED", false);
  const rawWebFetchAllowedDomains = optional(environment, "WORK_AGENT_WEB_FETCH_ALLOWED_DOMAINS");
  const webFetchAllowedDomains = rawWebFetchAllowedDomains
    ? rawWebFetchAllowedDomains
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map(validateAllowedDomainPattern)
    : undefined;
  const socketPath =
    optional(environment, "WORK_AGENT_SOCKET_PATH") ?? defaultSocketPath(environment);

  if (!slackBotToken.startsWith("xoxb-")) {
    throw new Error("SLACK_BOT_TOKEN must start with xoxb-");
  }
  if (!slackAppToken.startsWith("xapp-")) {
    throw new Error("SLACK_APP_TOKEN must start with xapp-");
  }
  if (userAccessMode === "allowlist" && allowedUserIds.size === 0) {
    throw new Error("SLACK_ALLOWED_USER_IDS must contain at least one user ID");
  }
  for (const userId of allowedUserIds) {
    if (!MEMBER_ID_PATTERN.test(userId)) {
      throw new Error(`SLACK_ALLOWED_USER_IDS contains an invalid Slack member ID: ${userId}`);
    }
  }
  for (const userId of blockedUserIds) {
    if (!MEMBER_ID_PATTERN.test(userId)) {
      throw new Error(`SLACK_BLOCKED_USER_IDS contains an invalid Slack member ID: ${userId}`);
    }
  }
  for (const operatorUserId of operatorUserIds) {
    if (userAccessMode === "allowlist" && !allowedUserIds.has(operatorUserId)) {
      throw new Error("SLACK_OPERATOR_USER_IDS must contain only allowed user IDs");
    }
    if (!MEMBER_ID_PATTERN.test(operatorUserId)) {
      throw new Error(
        `SLACK_OPERATOR_USER_IDS contains an invalid Slack member ID: ${operatorUserId}`,
      );
    }
    if (blockedUserIds.has(operatorUserId)) {
      throw new Error("SLACK_OPERATOR_USER_IDS cannot contain blocked user IDs");
    }
  }
  for (const channelId of dedicatedChannelIds) {
    if (!CHANNEL_ID_PATTERN.test(channelId)) {
      throw new Error(
        `SLACK_DEDICATED_CHANNEL_IDS contains an invalid Slack channel ID: ${channelId}`,
      );
    }
  }
  if (agentBackend === "claude" || agentBackend === "codex") {
    throw new Error(
      `WORK_AGENT_BACKEND=${agentBackend} has been retired; use WORK_AGENT_BACKEND=pi (or unset it) and configure WORK_AGENT_PROVIDER (or run \`task login\` for openai-codex)`,
    );
  }
  if (agentBackend !== "pi") {
    throw new Error("WORK_AGENT_BACKEND must be pi");
  }
  const modelSelection = resolveModelSelection(environment);
  if (agentMode !== "read-only" && agentMode !== "read-write") {
    throw new Error("WORK_AGENT_MODE must be read-only or read-write");
  }
  if (agentCommandMode !== "off" && agentCommandMode !== "brokered") {
    throw new Error("WORK_AGENT_COMMAND_MODE must be off or brokered");
  }
  if (!isAbsolute(configuredWorkspace)) {
    throw new Error("WORK_AGENT_CWD must be an absolute path");
  }
  if (!statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`WORK_AGENT_CWD is not a directory: ${workspace}`);
  }
  if (configuredSessionDir && !isAbsolute(configuredSessionDir)) {
    throw new Error("WORK_AGENT_SESSION_DIR must be an absolute path");
  }
  if (configuredMemoryDir && !isAbsolute(configuredMemoryDir)) {
    throw new Error("WORK_AGENT_MEMORY_DIR must be an absolute path");
  }
  if (
    configuredMemoryDir &&
    isInsideOrEqualDir(canonicalPotentialPathSync(memoryDir), realpathSync(workspace))
  ) {
    throw new Error("WORK_AGENT_MEMORY_DIR must be outside WORK_AGENT_CWD");
  }
  if (configuredLogDir && !isAbsolute(configuredLogDir)) {
    throw new Error("WORK_AGENT_LOG_DIR must be an absolute path");
  }
  if (
    configuredLogDir &&
    isInsideOrEqualDir(canonicalPotentialPathSync(logDir), realpathSync(workspace))
  ) {
    throw new Error("WORK_AGENT_LOG_DIR must be outside WORK_AGENT_CWD");
  }
  if (!isAbsolute(socketPath)) {
    throw new Error("WORK_AGENT_SOCKET_PATH must be an absolute path");
  }

  if (optional(environment, "WORK_AGENT_GITHUB_TOKEN_FILE"))
    throw new Error(
      "WORK_AGENT_GITHUB_TOKEN_FILE is no longer used; configure the service owner's gh login",
    );
  const githubRepos = optional(environment, "WORK_AGENT_GITHUB_REPOS");
  let github: Config["github"];
  if (githubRepos) {
    const repos = githubRepos.split(",").map((repo) => repo.trim());
    if (
      repos.some(
        (repo) =>
          !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) ||
          repo.endsWith("/.") ||
          repo.endsWith("/.."),
      )
    )
      throw new Error("WORK_AGENT_GITHUB_REPOS must list explicit org/repo names");
    github = { repos };
    const ghConfigDir = optional(environment, "GH_CONFIG_DIR");
    if (ghConfigDir && statSync(ghConfigDir, { throwIfNoEntry: false })?.isDirectory()) {
      const nested = relative(realpathSync(workspace), realpathSync(ghConfigDir));
      if (
        nested === "" ||
        (nested !== ".." && !nested.startsWith(`..${sep}`) && !isAbsolute(nested))
      )
        throw new Error("GH_CONFIG_DIR must be outside WORK_AGENT_CWD");
    }
  }

  const mcp = loadMcpConfig(workspace, optional(environment, "WORK_AGENT_MCP_CONFIG_FILE"));
  const escalation = loadEscalationConfig(workspace, environment);

  const timeoutMs = positiveInteger(environment, "WORK_AGENT_TIMEOUT_MS", DEFAULTS.timeoutMs);
  const configuredMaxConcurrentConversations = positiveInteger(
    environment,
    "WORK_AGENT_MAX_CONCURRENT_CONVERSATIONS",
    DEFAULTS.maxConcurrentConversations,
  );

  return {
    slackBotToken,
    slackAppToken,
    workspace,
    userAccessMode,
    allowedUserIds,
    blockedUserIds,
    operatorUserIds,
    dedicatedChannelIds,
    agentBackend,
    agentMode,
    agentCommandMode,
    modelSelection,
    enableRepoFun,
    lazyTools,
    instructions: loadInstructions(environment),
    mcp,
    github,
    escalation,
    queueLimits: {
      timeoutMs,
      queueWaitMs: positiveInteger(environment, "WORK_AGENT_QUEUE_WAIT_MS", DEFAULTS.queueWaitMs),
      maxQueuedPerConversation: positiveInteger(
        environment,
        "WORK_AGENT_MAX_QUEUE_PER_CONVERSATION",
        DEFAULTS.maxQueuedPerConversation,
      ),
      maxConcurrentConversations:
        agentMode === "read-write" ? 1 : configuredMaxConcurrentConversations,
      maxGlobalQueue: positiveInteger(
        environment,
        "WORK_AGENT_MAX_GLOBAL_QUEUE",
        DEFAULTS.maxGlobalQueue,
      ),
      maxPendingPerRequester: positiveInteger(
        environment,
        "WORK_AGENT_MAX_PENDING_PER_USER",
        DEFAULTS.maxPendingPerRequester,
      ),
      rateLimitBurst: positiveInteger(
        environment,
        "WORK_AGENT_RATE_LIMIT_BURST",
        DEFAULTS.rateLimitBurst,
      ),
      rateLimitRefillMs: positiveInteger(
        environment,
        "WORK_AGENT_RATE_LIMIT_REFILL_MS",
        DEFAULTS.rateLimitRefillMs,
      ),
    },
    // Thresholds are intentionally not environment-configurable or documented in detail.
    turnBudgets: {
      standard: {
        maxToolCalls: 60,
        maxResearchCalls: 10,
        maxOutputCharacters: 30_000,
        wallTimeMs: Math.min(timeoutMs, DEFAULTS.standardWallTimeMs),
        maxTokens: 200_000,
        maxCostUsd: 1.0,
      },
      elevated: {
        maxToolCalls: 200,
        maxResearchCalls: 60,
        maxOutputCharacters: 120_000,
        wallTimeMs: timeoutMs,
        maxTokens: 1_000_000,
        maxCostUsd: 5.0,
      },
    },
    rollingBudgets: {
      standard: [
        { windowMs: 60 * 60_000, maxTokens: 1_000_000, maxCostUsd: 5.0 },
        { windowMs: 24 * 60 * 60_000, maxTokens: 4_000_000, maxCostUsd: 20.0 },
      ],
      elevated: [
        { windowMs: 60 * 60_000, maxTokens: 4_000_000, maxCostUsd: 20.0 },
        { windowMs: 24 * 60 * 60_000, maxTokens: 15_000_000, maxCostUsd: 75.0 },
      ],
    },
    configuredMaxConcurrentConversations,
    sessionDir: configuredSessionDir ? resolve(configuredSessionDir) : undefined,
    durableStateDir: resolveDurableStateDir(environment),
    memoryDir,
    logDir,
    webFetch: {
      enabled: webFetchEnabled,
      ...(webFetchAllowedDomains && webFetchAllowedDomains.length > 0
        ? { allowedDomains: webFetchAllowedDomains }
        : {}),
    },
    maxActiveSessions: positiveInteger(
      environment,
      "WORK_AGENT_MAX_ACTIVE_SESSIONS",
      DEFAULTS.maxActiveSessions,
    ),
    sessionIdleMs: positiveInteger(
      environment,
      "WORK_AGENT_SESSION_IDLE_MS",
      DEFAULTS.sessionIdleMs,
    ),
    healthHost: optional(environment, "WORK_AGENT_HEALTH_HOST") ?? DEFAULTS.healthHost,
    healthPort: port(environment, "WORK_AGENT_HEALTH_PORT", DEFAULTS.healthPort),
    socketPath: resolve(socketPath),
  };
}
