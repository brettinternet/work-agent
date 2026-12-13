import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  type SessionInfo,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentAttachment,
  AgentBackend,
  AgentConversationContext,
  AgentRequest,
  AgentRunObserver,
  ConversationSummary,
  SessionCommand,
  TurnUsage,
} from "./agent.ts";
import { prepareTextPrompt } from "./agent-prompt.ts";
import {
  AUTOMATION_TOOL,
  type AutomationActions,
  type AutomationKind,
  slackAutomationTool,
} from "./automation-tool.ts";
import { type BrokeredToolsOptions, brokeredTools } from "./brokered-commands.ts";
import type { AgentCommandMode, AgentMode } from "./config.ts";
import { ConversationStore } from "./conversation-store.ts";
import {
  DIRECT_MESSAGE_TOOL,
  type DirectMessageSender,
  slackDirectMessageTool,
} from "./direct-message-tool.ts";
import {
  ESCALATE_TO_OPERATOR_TOOL,
  type OperatorEscalator,
  operatorEscalationTool,
} from "./escalation.ts";
import { GITHUB_PR_TOOL, type GitHubPrReader, githubPrTool } from "./github-pr-tool.ts";
import { type DiscoveredMcpTool, type McpContextProvider, mcpContextTools } from "./mcp-context.ts";
import { SCHEDULE_TOOL, type ScheduleActions, slackScheduleTool } from "./schedule-tool.ts";
import {
  slackThreadHistoryTool,
  THREAD_HISTORY_TOOL,
  type ThreadHistoryReader,
} from "./thread-history-tool.ts";
import { workspacePolicy } from "./workspace-policy.ts";

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const BROKERED_TOOLS = ["git_inspect", "system_info"];
const REPO_FUN_TOOL = "repo_fun";
/** Tools that stay inside the workspace or this Slack conversation; any other tool is research. */
const LOCAL_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  "edit",
  "write",
  ...BROKERED_TOOLS,
  REPO_FUN_TOOL,
  THREAD_HISTORY_TOOL,
  DIRECT_MESSAGE_TOOL,
  ESCALATE_TO_OPERATOR_TOOL,
  SCHEDULE_TOOL,
  AUTOMATION_TOOL,
]);
export const PI_RESOURCE_POLICY_DESCRIPTION =
  "User extensions, skills, and prompt templates are disabled; only mode-approved tools are allowed";

export function toolsForMode(
  mode: AgentMode,
  commandMode: AgentCommandMode = "off",
  contextTools: readonly string[] = [],
  options: { enableRepoFun?: boolean } = {},
): string[] {
  const fileTools = mode === "read-write" ? [...READ_ONLY_TOOLS, "edit", "write"] : READ_ONLY_TOOLS;
  const brokered =
    commandMode === "brokered"
      ? options.enableRepoFun
        ? [...BROKERED_TOOLS, REPO_FUN_TOOL]
        : BROKERED_TOOLS
      : [];
  return [...fileTools, ...brokered, ...contextTools];
}
const SESSION_NAME_PREFIX = "slack-agent:";
const DEFAULT_MAX_ACTIVE_SESSIONS = 32;
const DEFAULT_SESSION_IDLE_MS = 60 * 60 * 1_000;
const CLEANUP_INTERVAL_MS = 60_000;
const STORE_FILE = "conversations.json";

interface StoredPiConversation {
  sessionId: string;
  sessionFile: string;
  lastActiveAt: number;
  messageCount: number;
}

interface CachedSession {
  ready: Promise<AgentSession>;
  session?: AgentSession;
  lastUsedAt: number;
  activeRuns: number;
}

export interface PiBackendOptions {
  mode?: AgentMode;
  instructions?: string;
  sessionDir?: string;
  maxActiveSessions?: number;
  sessionIdleMs?: number;
  now?: () => number;
  sessionFactory?: (sessionManager: SessionManager) => Promise<AgentSession>;
  summarySessionFactory?: (sessionManager: SessionManager) => Promise<AgentSession>;
  sessionLister?: () => Promise<SessionInfo[]>;
  freshSessionManagerFactory?: () => SessionManager;
  conversationStorePath?: string;
  commandMode?: AgentCommandMode;
  brokeredToolsOptions?: BrokeredToolsOptions;
  mcpProvider?: McpContextProvider;
  schedulesEnabled?: boolean;
  escalationEnabled?: boolean;
  automationKinds?: readonly AutomationKind[];
  github?: GitHubPrAccess;
}

export interface GitHubPrAccess {
  reader: GitHubPrReader;
  repos: readonly string[];
}

export function preparePiPrompt(prompt: string, attachments: readonly AgentAttachment[] = []) {
  const images = attachments
    .filter((attachment) => attachment.kind === "image")
    .map((attachment) => ({
      type: "image" as const,
      data: attachment.data,
      mimeType: attachment.mediaType,
    }));
  return {
    text: prepareTextPrompt([prompt], attachments, "Review the attached Slack file(s)."),
    images,
  };
}

export class AgentResponseError extends Error {
  constructor() {
    super("The agent's final response ended with a provider error");
    this.name = "AgentResponseError";
  }
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function extractPiUsage(message: unknown): TurnUsage | undefined {
  if (!message || typeof message !== "object") return undefined;
  const usage = (message as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return undefined;
  const record = usage as Record<string, unknown>;
  const summed =
    (finitePositive(record.input) ?? 0) +
    (finitePositive(record.output) ?? 0) +
    (finitePositive(record.cacheRead) ?? 0) +
    (finitePositive(record.cacheWrite) ?? 0);
  const tokens = finitePositive(record.totalTokens) ?? (summed > 0 ? summed : undefined);
  const costRecord =
    record.cost && typeof record.cost === "object"
      ? (record.cost as Record<string, unknown>)
      : undefined;
  const costUsd = finitePositive(costRecord?.total);
  if (tokens === undefined && costUsd === undefined) return undefined;
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export function createResponseCollector(observer?: AgentRunObserver) {
  let lastMessage = "";
  let currentMessage: string[] | undefined;
  let failed = false;

  return {
    handle(event: AgentSessionEvent): void {
      if (event.type === "tool_execution_start") {
        observer?.onToolUse(LOCAL_TOOLS.has(event.toolName) ? "local" : "research");
      } else if (event.type === "message_start" && event.message.role === "assistant") {
        currentMessage = [];
      } else if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        currentMessage?.push(event.assistantMessageEvent.delta);
        observer?.onOutput?.(event.assistantMessageEvent.delta.length);
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        const usage = extractPiUsage(event.message);
        if (usage) observer?.onUsage?.(usage);
        failed = event.message.stopReason === "error";
        if (!failed && currentMessage?.length) {
          const text = currentMessage.join("").trim();
          if (text) lastMessage = text;
        }
        currentMessage = undefined;
      }
    },
    /** Returns the final non-empty assistant text, or throws when the final assistant turn failed. */
    text(): string {
      if (failed) throw new AgentResponseError();
      return lastMessage;
    },
  };
}

export function defaultSessionDirectory(workspace: string): string {
  const workspaceKey = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
  return join(getAgentDir(), "slack-agent", "sessions", workspaceKey);
}

/**
 * Loads Pi settings and credentials from the configured agent directory while disabling discovered
 * extensions, skills, and prompt templates. The workspace is also untrusted, so project resources
 * never run as service code. The inline policy remains enabled to enforce the service tool allowlist.
 */
interface PiResourceOptions {
  instructions?: string;
  mode?: AgentMode;
  commandMode?: AgentCommandMode;
  brokeredToolsOptions?: BrokeredToolsOptions;
  mcpProvider?: McpContextProvider;
  mcpCatalog?: readonly DiscoveredMcpTool[];
  threadHistoryReader?: ThreadHistoryReader;
  directMessageSender?: DirectMessageSender;
  operatorEscalator?: OperatorEscalator;
  scheduleActions?: () => ScheduleActions;
  automationActions?: () => AutomationActions;
  automationKinds?: readonly AutomationKind[];
  github?: GitHubPrAccess;
  agentDir?: string;
}

export function createPiResources(workspace: string, options: PiResourceOptions = {}) {
  const agentDir = options.agentDir ?? getAgentDir();
  const commandMode = options.commandMode ?? "off";
  const contextToolNames = [
    ...(options.mcpCatalog?.map((tool) => tool.localName) ?? []),
    ...(options.threadHistoryReader ? [THREAD_HISTORY_TOOL] : []),
    ...(options.directMessageSender ? [DIRECT_MESSAGE_TOOL] : []),
    ...(options.operatorEscalator ? [ESCALATE_TO_OPERATOR_TOOL] : []),
    ...(options.scheduleActions ? [SCHEDULE_TOOL] : []),
    ...(options.automationActions ? [AUTOMATION_TOOL] : []),
    ...(options.github ? [GITHUB_PR_TOOL] : []),
  ];
  const allowedTools = toolsForMode(options.mode ?? "read-only", commandMode, contextToolNames, {
    enableRepoFun: options.brokeredToolsOptions?.enableRepoFun,
  });
  const settingsManager = SettingsManager.create(workspace, agentDir, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    appendSystemPrompt: options.instructions ? [options.instructions] : [],
    extensionFactories: [
      workspacePolicy(workspace, allowedTools),
      ...(commandMode === "brokered"
        ? [brokeredTools(workspace, options.brokeredToolsOptions)]
        : []),
      ...(options.mcpProvider && options.mcpCatalog
        ? [mcpContextTools(options.mcpProvider, options.mcpCatalog)]
        : []),
      ...(options.threadHistoryReader ? [slackThreadHistoryTool(options.threadHistoryReader)] : []),
      ...(options.directMessageSender ? [slackDirectMessageTool(options.directMessageSender)] : []),
      ...(options.operatorEscalator ? [operatorEscalationTool(options.operatorEscalator)] : []),
      ...(options.scheduleActions ? [slackScheduleTool(options.scheduleActions)] : []),
      ...(options.automationActions
        ? [slackAutomationTool(options.automationActions, options.automationKinds)]
        : []),
      ...(options.github ? [githubPrTool(options.github.reader, options.github.repos)] : []),
    ],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
  });
  return { agentDir, settingsManager, resourceLoader, allowedTools };
}

/**
 * Loads isolated Pi resources for one-shot out-of-band summarization: no extensions, no skills,
 * no prompt templates, untrusted workspace, and an empty tool allowlist.
 */
export function createPiSummaryResources(workspace: string, options: { agentDir?: string } = {}) {
  const agentDir = options.agentDir ?? getAgentDir();
  const settingsManager = SettingsManager.create(workspace, agentDir, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    extensionFactories: [workspacePolicy(workspace, [])],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
  });
  return { agentDir, settingsManager, resourceLoader };
}

export class PiBackend implements AgentBackend {
  private readonly sessions = new Map<string, CachedSession>();
  private readonly sessionDir: string;
  private readonly store: ConversationStore<StoredPiConversation>;
  private readonly mappings = new Map<string, StoredPiConversation>();
  private readonly activeContexts = new Map<string, AgentConversationContext>();
  private indexInitialized: boolean;
  private scanPromise?: Promise<void>;
  private readonly maxActiveSessions: number;
  private readonly sessionIdleMs: number;
  private readonly now: () => number;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(
    private readonly workspace: string,
    private readonly options: PiBackendOptions = {},
  ) {
    this.sessionDir = options.sessionDir ?? defaultSessionDirectory(workspace);
    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    const storePath = options.conversationStorePath ?? join(this.sessionDir, STORE_FILE);
    this.store = new ConversationStore<StoredPiConversation>(
      storePath,
      (mapping) =>
        typeof mapping.sessionId === "string" &&
        typeof mapping.sessionFile === "string" &&
        Number.isFinite(mapping.lastActiveAt) &&
        Number.isFinite(mapping.messageCount),
      undefined,
      { component: "pi" },
    );
    for (const [conversationId, mapping] of this.store.load()) {
      this.mappings.set(conversationId, mapping);
    }
    this.indexInitialized = existsSync(storePath);
    this.maxActiveSessions = options.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS;
    this.sessionIdleMs = options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
    this.now = options.now ?? Date.now;
    this.cleanupTimer = setInterval(() => this.sweep(), CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  async hasConversation(conversationId: string): Promise<boolean> {
    return this.sessions.has(conversationId) || Boolean(await this.findSession(conversationId));
  }

  async listConversations(): Promise<ConversationSummary[]> {
    await this.ensureIndex();
    const summaries = new Map<string, ConversationSummary>();
    for (const [conversationId, mapping] of this.mappings) {
      summaries.set(conversationId, {
        conversationId,
        sessionId: mapping.sessionId,
        state: "inactive",
        lastActiveAt: mapping.lastActiveAt,
      });
    }
    for (const [conversationId, entry] of this.sessions) {
      let session: AgentSession;
      try {
        session = await entry.ready;
      } catch {
        continue;
      }
      summaries.set(conversationId, {
        conversationId,
        sessionId: session.sessionId,
        state: entry.activeRuns > 0 ? "running" : "idle",
        lastActiveAt: entry.lastUsedAt,
      });
    }
    return [...summaries.values()].sort((left, right) => right.lastActiveAt - left.lastActiveAt);
  }

  async run(
    { conversationId, prompt, attachments, context, signal }: AgentRequest,
    observer?: AgentRunObserver,
  ): Promise<string> {
    if (this.disposed) throw new Error("Pi backend is disposed");
    if (context) this.activeContexts.set(conversationId, context);
    const entry = this.cachedSessionFor(conversationId);
    entry.activeRuns++;
    entry.lastUsedAt = this.now();

    try {
      const session = await entry.ready;
      if (signal?.aborted) throw signal.reason;

      const collector = createResponseCollector(observer);
      const unsubscribe = session.subscribe(collector.handle);
      let abortPromise: Promise<void> | undefined;
      const abort = () => {
        abortPromise ??= session.abort();
      };
      signal?.addEventListener("abort", abort, { once: true });

      try {
        const input = preparePiPrompt(prompt, attachments);
        await session.prompt(input.text, { images: input.images });
        this.indexSession(conversationId, session);
        if (signal?.aborted) throw signal.reason;
        return collector.text();
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
        if (abortPromise) await abortPromise;
        unsubscribe();
      }
    } finally {
      if (context && this.activeContexts.get(conversationId) === context) {
        this.activeContexts.delete(conversationId);
      }
      entry.activeRuns--;
      entry.lastUsedAt = this.now();
      this.sweep();
    }
  }

  sessionCommand(conversationId: string, command: SessionCommand): Promise<string> {
    return command === "status" ? this.status(conversationId) : this.reset(conversationId);
  }

  /**
   * Runs a single out-of-band, zero-tool summarization in an ephemeral in-memory session so it
   * never touches a conversation's persisted transcript or exposes workspace/MCP/Slack tools.
   */
  async summarize(prompt: string, signal?: AbortSignal): Promise<string> {
    if (this.disposed) throw new Error("Pi backend is disposed");
    if (signal?.aborted) throw signal.reason;

    const session = await this.createSummarySession(SessionManager.inMemory(this.workspace));
    const collector = createResponseCollector();
    const unsubscribe = session.subscribe(collector.handle);
    let abortPromise: Promise<void> | undefined;
    const abort = () => {
      abortPromise ??= session.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });

    try {
      if (signal?.aborted) throw signal.reason;
      await session.prompt(prompt);
      if (signal?.aborted) throw signal.reason;
      return collector.text();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (abortPromise) await abortPromise;
      unsubscribe();
      session.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.cleanupTimer);
    for (const entry of this.sessions.values()) {
      void entry.ready.then((session) => session.dispose()).catch(() => {});
    }
    this.sessions.clear();
  }

  private cachedSessionFor(conversationId: string): CachedSession {
    if (this.disposed) throw new Error("Pi backend is disposed");
    const existing = this.sessions.get(conversationId);
    if (existing) return existing;

    const entry: CachedSession = {
      ready: Promise.resolve(undefined as never),
      lastUsedAt: this.now(),
      activeRuns: 0,
    };
    entry.ready = this.restoreOrCreateSession(conversationId).then((session) => {
      entry.session = session;
      return session;
    });
    this.sessions.set(conversationId, entry);
    entry.ready.catch(() => {
      if (this.sessions.get(conversationId) === entry) this.sessions.delete(conversationId);
    });
    return entry;
  }

  private async restoreOrCreateSession(conversationId: string): Promise<AgentSession> {
    const persisted = await this.findSession(conversationId);
    const manager = persisted
      ? SessionManager.open(persisted.path, this.sessionDir, this.workspace)
      : this.createPersistentManager();
    const session = await this.createSession(manager, conversationId);
    if (!persisted) {
      session.setSessionName(this.sessionName(conversationId));
      this.indexSession(conversationId, session);
    }
    return session;
  }

  private async createFreshSession(conversationId: string): Promise<AgentSession> {
    const session = await this.createSession(this.createPersistentManager(), conversationId);
    session.setSessionName(this.sessionName(conversationId));
    return session;
  }

  async createConversationResources(conversationId: string) {
    const mode = this.options.mode ?? "read-only";
    const commandMode = this.options.commandMode ?? "off";
    const mcpCatalog = await this.options.mcpProvider?.catalog();
    const isDirectMessage = conversationId.startsWith("dm:");
    const schedulesEnabled =
      this.options.schedulesEnabled ?? Boolean(this.activeContexts.get(conversationId)?.schedules);
    const escalationEnabled =
      this.options.escalationEnabled ??
      Boolean(this.activeContexts.get(conversationId)?.escalateToOperator);
    return createPiResources(this.workspace, {
      instructions: this.options.instructions,
      mode,
      commandMode,
      brokeredToolsOptions: this.options.brokeredToolsOptions,
      mcpProvider: this.options.mcpProvider,
      mcpCatalog,
      threadHistoryReader: isDirectMessage
        ? undefined
        : (options, signal) => {
            const reader = this.activeContexts.get(conversationId)?.readThreadHistory;
            if (!reader) throw new Error("Slack thread history is unavailable for this request");
            return reader(options, signal);
          },
      directMessageSender: (message, signal) => {
        const send = this.activeContexts.get(conversationId)?.sendDirectMessage;
        if (!send) throw new Error("Slack direct messages are unavailable for this request");
        return send(message, signal);
      },
      operatorEscalator: escalationEnabled
        ? (input, signal) => {
            const escalate = this.activeContexts.get(conversationId)?.escalateToOperator;
            if (!escalate) throw new Error("Operator escalation is unavailable for this request");
            return escalate(input, signal);
          }
        : undefined,
      scheduleActions: schedulesEnabled
        ? () => {
            const actions = this.activeContexts.get(conversationId)?.schedules;
            if (!actions) throw new Error("Schedules are unavailable for this request");
            return actions;
          }
        : undefined,
      automationKinds: this.options.automationKinds,
      automationActions: this.options.automationKinds?.length
        ? () => {
            const actions = this.activeContexts.get(conversationId)?.automations;
            if (!actions) throw new Error("Automations are unavailable for this request");
            return actions;
          }
        : undefined,
      github: this.options.github,
    });
  }

  private async createSession(
    sessionManager: SessionManager,
    conversationId: string,
  ): Promise<AgentSession> {
    if (this.options.sessionFactory) return this.options.sessionFactory(sessionManager);

    const { settingsManager, resourceLoader, allowedTools } =
      await this.createConversationResources(conversationId);
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: this.workspace,
      resourceLoader,
      settingsManager,
      sessionManager,
      tools: allowedTools,
    });
    return session;
  }

  private async createSummarySession(sessionManager: SessionManager): Promise<AgentSession> {
    if (this.options.summarySessionFactory) {
      return this.options.summarySessionFactory(sessionManager);
    }
    const { settingsManager, resourceLoader } = createPiSummaryResources(this.workspace);
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: this.workspace,
      resourceLoader,
      settingsManager,
      sessionManager,
      noTools: "all",
      tools: [],
    });
    return session;
  }

  private async listSessionInfo(): Promise<SessionInfo[]> {
    return this.options.sessionLister
      ? this.options.sessionLister()
      : SessionManager.list(this.workspace, this.sessionDir);
  }

  private async findSession(conversationId: string): Promise<SessionInfo | undefined> {
    await this.ensureIndex();
    const mapping = this.mappings.get(conversationId);
    return mapping ? this.sessionInfo(conversationId, mapping) : undefined;
  }

  private async ensureIndex(): Promise<void> {
    if (!this.indexInitialized) await this.scanAndIndexSessions();
  }

  private async scanAndIndexSessions(): Promise<void> {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.listSessionInfo().then((sessions) => {
      for (const session of sessions) {
        if (!session.name?.startsWith(SESSION_NAME_PREFIX)) continue;
        const conversationId = session.name.slice(SESSION_NAME_PREFIX.length);
        if (conversationId.includes(":reset:")) continue;
        const existing = this.mappings.get(conversationId);
        if (!existing || existing.lastActiveAt < session.modified.getTime()) {
          this.mappings.set(conversationId, {
            sessionId: session.id,
            sessionFile: session.path,
            lastActiveAt: session.modified.getTime(),
            messageCount: session.messageCount,
          });
        }
      }
      this.store.save(this.mappings);
      this.indexInitialized = true;
    });
    try {
      await this.scanPromise;
    } finally {
      this.scanPromise = undefined;
    }
  }

  private indexSession(conversationId: string, session: AgentSession): void {
    const stats = session.getSessionStats();
    if (!stats.sessionFile) return;
    this.mappings.set(conversationId, {
      sessionId: stats.sessionId,
      sessionFile: stats.sessionFile,
      lastActiveAt: this.now(),
      messageCount: stats.totalMessages,
    });
    this.store.save(this.mappings);
    this.indexInitialized = true;
  }

  private sessionInfo(conversationId: string, mapping: StoredPiConversation): SessionInfo {
    const modified = new Date(mapping.lastActiveAt);
    return {
      path: mapping.sessionFile,
      id: mapping.sessionId,
      cwd: this.workspace,
      name: this.sessionName(conversationId),
      created: modified,
      modified,
      messageCount: mapping.messageCount,
      firstMessage: "",
      allMessagesText: "",
    };
  }

  private async status(conversationId: string): Promise<string> {
    const cached = this.sessions.get(conversationId);
    if (cached) {
      const session = await cached.ready;
      const stats = session.getSessionStats();
      const model = session.model;
      return [
        `Session: ${stats.sessionId.slice(0, 8)}`,
        `State: ${cached.activeRuns > 0 ? "running" : "idle"}`,
        `Model: ${model ? `${model.provider}/${model.id}` : "unavailable"}`,
        `Messages: ${stats.totalMessages}`,
        ...(stats.contextUsage?.percent == null
          ? []
          : [`Context: ${stats.contextUsage.percent.toFixed(1)}%`]),
        `Cost: $${stats.cost.toFixed(3)}`,
        `Last active: ${new Date(cached.lastUsedAt).toISOString()}`,
        `Persisted: ${stats.sessionFile && existsSync(stats.sessionFile) ? "yes" : "no"}`,
      ].join("\n");
    }

    const persisted = await this.findSession(conversationId);
    if (!persisted) return "No session exists for this conversation.";
    return [
      `Session: ${persisted.id.slice(0, 8)}`,
      "State: inactive",
      `Messages: ${persisted.messageCount}`,
      `Last active: ${persisted.modified.toISOString()}`,
      "Persisted: yes",
    ].join("\n");
  }

  private async reset(conversationId: string): Promise<string> {
    const cached = this.sessions.get(conversationId);
    if (cached?.activeRuns) return "Cannot reset while a request is running. Cancel it first.";

    const previousInfo = cached ? undefined : await this.findSession(conversationId);
    const previous = cached ? await cached.ready : undefined;
    const fresh = await this.createFreshSession(conversationId);
    const archiveName = `${this.sessionName(conversationId)}:reset:${this.now()}`;

    try {
      if (previous) {
        previous.setSessionName(archiveName);
        previous.dispose();
      } else if (previousInfo) {
        SessionManager.open(previousInfo.path, this.sessionDir, this.workspace).appendSessionInfo(
          archiveName,
        );
      }

      this.indexSession(conversationId, fresh);
    } catch (error) {
      fresh.dispose();
      throw error;
    }
    const entry: CachedSession = {
      ready: Promise.resolve(fresh),
      session: fresh,
      lastUsedAt: this.now(),
      activeRuns: 0,
    };
    this.sessions.set(conversationId, entry);
    this.sweep();
    return `Session reset. Previous history was retained; new session: ${fresh.sessionId.slice(0, 8)}.`;
  }

  private sweep(): void {
    const now = this.now();
    for (const [conversationId, entry] of this.sessions) {
      if (entry.activeRuns === 0 && now - entry.lastUsedAt >= this.sessionIdleMs) {
        this.evict(conversationId, entry);
      }
    }

    if (this.sessions.size <= this.maxActiveSessions) return;
    const candidates = [...this.sessions.entries()]
      .filter(([, entry]) => entry.activeRuns === 0)
      .sort(([, left], [, right]) => left.lastUsedAt - right.lastUsedAt);
    for (const [conversationId, entry] of candidates) {
      if (this.sessions.size <= this.maxActiveSessions) break;
      this.evict(conversationId, entry);
    }
  }

  private evict(conversationId: string, entry: CachedSession): void {
    if (this.sessions.get(conversationId) !== entry) return;
    this.sessions.delete(conversationId);
    void entry.ready.then((session) => session.dispose()).catch(() => {});
  }

  private createPersistentManager(): SessionManager {
    if (this.options.freshSessionManagerFactory) {
      return this.options.freshSessionManagerFactory();
    }
    const pending = SessionManager.create(this.workspace, this.sessionDir);
    const sessionFile = pending.getSessionFile();
    if (!sessionFile) throw new Error("Persistent session has no file path");
    writeFileSync(sessionFile, "", { flag: "wx" });
    return SessionManager.open(sessionFile, this.sessionDir, this.workspace);
  }

  private sessionName(conversationId: string): string {
    return `${SESSION_NAME_PREFIX}${conversationId}`;
  }
}
