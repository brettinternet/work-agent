import type { AgentBackend } from "./agent.ts";
import type { CapabilityBridgeOptions } from "./capability-bridge.ts";
import { ClaudeBackend, defaultClaudeHome } from "./claude-backend.ts";
import { CodexBackend, defaultCodexHome } from "./codex-backend.ts";
import type { AgentBackendKind, Config } from "./config.ts";
import { GitSlackIdentityResolver } from "./git-slack-identities.ts";
import { githubCliClient } from "./github-client.ts";
import { githubPrReader } from "./github-pr-tool.ts";
import { McpContextProvider } from "./mcp-context.ts";
import { defaultSessionDirectory, PiBackend } from "./pi-backend.ts";
import { backendServiceDir } from "./seatbelt.ts";
import { SlackUserDirectory } from "./slack-user-directory.ts";

export interface BackendReadinessChecks {
  pi(workspace: string): Promise<string>;
  codex(config: Config): Promise<string>;
  claude(config: Config): Promise<string>;
  github(): Promise<string>;
  mcpProvider?: McpContextProvider;
}

export interface BackendCreateOptions {
  mcpProvider?: McpContextProvider;
  userDirectory?: SlackUserDirectory;
}

interface BackendDefinition {
  label: string;
  storageSetting: string;
  hasConversationStore: boolean;
  create(config: Config, options?: BackendCreateOptions): AgentBackend;
  checkReady(config: Config, checks: BackendReadinessChecks): Promise<string>;
  sessionHome(config: Config): string;
  serviceDir?(config: Config): string;
}

function sharedCapabilities(
  config: Config,
  options?: BackendCreateOptions,
): CapabilityBridgeOptions {
  return {
    commandMode: config.agentCommandMode,
    brokeredToolsOptions: {
      identityResolver: new GitSlackIdentityResolver(
        options?.userDirectory ?? new SlackUserDirectory({ botToken: config.slackBotToken }),
      ),
      enableRepoFun: config.enableRepoFun,
    },
    schedulesEnabled: true,
    mcpProvider:
      options?.mcpProvider ?? (config.mcp ? new McpContextProvider(config.mcp.config) : undefined),
    automationKinds: [
      ...(config.mcp?.config.servers.linear?.allowedTools.get_issue
        ? ["linear-issue" as const]
        : []),
      ...(config.github ? ["github-pr" as const, "github-issue" as const] : []),
    ],
    github: config.github && {
      reader: githubPrReader(githubCliClient(), config.github.repos),
      repos: config.github.repos,
    },
  };
}

async function checkSharedCapabilities(
  base: string,
  config: Config,
  checks: BackendReadinessChecks,
): Promise<string> {
  const github = config.github ? `; ${await checks.github()}` : "";
  if (!config.mcp) return base + github;
  const provider = checks.mcpProvider ?? new McpContextProvider(config.mcp.config);
  try {
    const catalog = await provider.catalog();
    return `${base}${github}; ${catalog.length} allowed MCP context tool${catalog.length === 1 ? "" : "s"} available`;
  } finally {
    if (!checks.mcpProvider) await provider.close();
  }
}

export const BACKENDS: Record<AgentBackendKind, BackendDefinition> = {
  pi: {
    label: "Pi",
    storageSetting: "WORK_AGENT_SESSION_DIR",
    hasConversationStore: true,
    create: (config, options) =>
      new PiBackend(config.workspace, {
        mode: config.agentMode,
        instructions: config.instructions,
        sessionDir: config.sessionDir,
        maxActiveSessions: config.maxActiveSessions,
        sessionIdleMs: config.sessionIdleMs,
        ...sharedCapabilities(config, options),
      }),
    checkReady: async (config, checks) =>
      checkSharedCapabilities(await checks.pi(config.workspace), config, checks),
    sessionHome: (config) => config.sessionDir ?? defaultSessionDirectory(config.workspace),
  },
  codex: {
    label: "Codex",
    storageSetting: "WORK_AGENT_CODEX_HOME",
    hasConversationStore: true,
    create: (config, options) =>
      new CodexBackend(config.workspace, {
        executable: config.codexExecutable,
        home: config.codexHome,
        instructions: config.instructions,
        capabilities: sharedCapabilities(config, options),
      }),
    checkReady: async (config, checks) =>
      checkSharedCapabilities(await checks.codex(config), config, checks),
    sessionHome: (config) => config.codexHome ?? defaultCodexHome(config.workspace),
    serviceDir: (config) =>
      backendServiceDir(config.codexHome ?? defaultCodexHome(config.workspace)),
  },
  claude: {
    label: "Claude",
    storageSetting: "WORK_AGENT_CLAUDE_HOME",
    hasConversationStore: true,
    create: (config, options) =>
      new ClaudeBackend(config.workspace, {
        executable: config.claudeExecutable,
        home: config.claudeHome,
        instructions: config.instructions,
        mode: config.agentMode,
        capabilities: sharedCapabilities(config, options),
      }),
    checkReady: async (config, checks) =>
      checkSharedCapabilities(await checks.claude(config), config, checks),
    sessionHome: (config) => config.claudeHome ?? defaultClaudeHome(config.workspace),
    serviceDir: (config) =>
      backendServiceDir(config.claudeHome ?? defaultClaudeHome(config.workspace)),
  },
};
