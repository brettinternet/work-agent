import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as backgroundContext } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  AssistantEntry,
  type Conversation,
  type ConversationId,
  createRegistry,
  defineExtension,
  type Extension,
  GenerationTask,
  Harness,
  hook,
  LiveDoc,
  type LiveState,
  MemoryStorage,
  type ModelRef,
  type Storage,
  section,
  type ToolRegistration,
  ToolTask,
  UsageDoc,
  type UserInput,
} from "@earendil-works/pi-durable";
import { createFitImagesExtension, fitImages } from "@earendil-works/pi-durable/images/fit";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import {
  type ImageLimits,
  type ImageProcessor,
  imageLimits,
} from "@earendil-works/pi-durable/tools";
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
import { AGENT_LOGS_TOOL, createAgentLogsExtension } from "./agent-logs.ts";
import { prepareTextPrompt } from "./agent-prompt.ts";
import { AUTOMATION_TOOL, type AutomationKind, slackAutomationTool } from "./automation-tool.ts";
import { type BrokeredToolsOptions, brokeredTools } from "./brokered-commands.ts";
import { CHANNEL_ADMIN_TOOL, slackChannelAdminTool } from "./channel-admin-tool.ts";
import { type AgentCommandMode, type AgentMode, defaultLogDirectory } from "./config.ts";
import { formatTimeHeader, lastUserTimestamp, prependTimeHeader } from "./context-time.ts";
import { DIRECT_MESSAGE_TOOL, slackDirectMessageTool } from "./direct-message-tool.ts";
import { ESCALATE_TO_OPERATOR_TOOL, operatorEscalationTool } from "./escalation.ts";
import { GITHUB_PR_TOOL, type GitHubPrReader, githubPrTool } from "./github-pr-tool.ts";
import { LOCAL_OPERATOR_ID } from "./local-protocol.ts";
import { type McpContextProvider, mcpContextTools } from "./mcp-context.ts";
import { MemoryStore } from "./memory-store.ts";
import { createMemoryExtension, MEMORY_TOOL_NAMES } from "./memory-tools.ts";
import { buildAgentModels, type ModelSelection, resolveModelSelection } from "./models.ts";
import { SCHEDULE_TOOL, slackScheduleTool } from "./schedule-tool.ts";
import { SLACK_UPLOAD_TOOL, slackUploadTool } from "./slack-upload-tool.ts";
import { migrateAppDatabase } from "./storage/app-db.ts";
import { type OwnedStore, openStore } from "./storage/store.ts";
import {
  slackThreadFileTool,
  slackThreadHistoryTool,
  THREAD_FILE_TOOL,
  THREAD_HISTORY_TOOL,
} from "./thread-history-tool.ts";
import {
  buildToolCatalog,
  ENABLE_TOOLS_TOOL,
  type ToolCatalog,
  toolGroupsExtension,
} from "./tool-groups.ts";
import { slackVisualTool, VISUAL_TOOL } from "./visuals.ts";
import {
  createWebFetchExtension,
  WEB_FETCH_TOOL,
  type WebFetchExtensionOptions,
} from "./web-fetch.ts";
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
  THREAD_FILE_TOOL,
  DIRECT_MESSAGE_TOOL,
  VISUAL_TOOL,
  SLACK_UPLOAD_TOOL,
  ESCALATE_TO_OPERATOR_TOOL,
  SCHEDULE_TOOL,
  AUTOMATION_TOOL,
  CHANNEL_ADMIN_TOOL,
  ENABLE_TOOLS_TOOL,
  AGENT_LOGS_TOOL,
  ...MEMORY_TOOL_NAMES,
]);

export const PI_RESOURCE_POLICY_DESCRIPTION =
  "Durable Pi harness with SQLite persistence; only explicitly registered mode-approved tools are allowed";

/** Default base persona and reply-style soul rendered before tool sections and operator instructions. */
export const DEFAULT_AGENT_SOUL = [
  "You are a pragmatic engineering teammate answering questions with context from the workspace and connected tools.",
  "",
  "Style and scannability:",
  "- Lead with the answer or verdict in 1–2 sentences; put supporting detail below.",
  "- Match length to the ask: 1–2 sentences for lookups, compact bullets for diagnoses or reviews, deep detail only when asked.",
  "- Format for fast scanning: short paragraphs (1–3 lines), flat bullets with bold lead-ins, and inline `code` for paths, symbols, and commands.",
  '- Skip filler: no opening pleasantries, no restating the question, no tool narration, and no closing offers ("let me know if…", "would you like me to…"). End with a question only when genuinely blocked on a decision.',
  "",
  "Accuracy and judgment:",
  "- Cite concrete anchors (`path:line`, commit SHA, PR #, issue ID) for codebase or status claims.",
  "- Distinguish verified facts from inference. If a check was partial, read-only, or unavailable, state the gap plainly in one line.",
  "- Never dump raw tool output when a distilled summary answers the question.",
].join("\n");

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

export interface GitHubPrAccess {
  reader: GitHubPrReader;
  repos: readonly string[];
}

export interface DurableBackendOptions {
  mode?: AgentMode;
  instructions?: string;
  stateDir?: string;
  modelSelection?: ModelSelection;
  env?: Record<string, string | undefined>;
  now?: () => number;
  timeZone?: string;
  commandMode?: AgentCommandMode;
  brokeredToolsOptions?: BrokeredToolsOptions;
  mcpProvider?: McpContextProvider;
  schedulesEnabled?: boolean;
  escalationEnabled?: boolean;
  channelAdminEnabled?: boolean;
  automationKinds?: readonly AutomationKind[];
  github?: GitHubPrAccess;
  lazyTools?: boolean;
  memoryDir?: string;
  logDir?: string;
  webFetch?: { enabled: boolean } & WebFetchExtensionOptions;
  operatorUserIds?: ReadonlySet<string>;
  imageProcessor?: ImageProcessor;
}

export class AgentResponseError extends Error {
  constructor(message = "The agent's final response ended with a provider error") {
    super(message);
    this.name = "AgentResponseError";
  }
}

export function prepareDurableInput(
  prompt: string,
  attachments: readonly AgentAttachment[] = [],
): UserInput {
  const text = prepareTextPrompt([prompt], attachments, "Review the attached Slack file(s).");
  const images = attachments.flatMap((attachment) => {
    if (attachment.kind === "image") {
      return [
        {
          type: "image" as const,
          data: attachment.data,
          mimeType: attachment.mediaType,
        },
      ];
    }
    if (attachment.kind === "pdf-images") {
      return attachment.pages.map((page) => ({
        type: "image" as const,
        data: page.data,
        mimeType: page.mediaType,
      }));
    }
    return [];
  });
  if (images.length === 0) return text;
  return [{ type: "text", text }, ...images];
}

export async function fitDurableInput(
  input: UserInput,
  limits: ImageLimits,
  processor: ImageProcessor,
): Promise<UserInput> {
  if (typeof input === "string") return input;
  const fitted = await fitImages(input, limits, processor);
  if (fitted.kind === "unchanged") return input;
  if (fitted.notes.length === 0) return fitted.content;
  return [...fitted.content, { type: "text", text: fitted.notes.join("\n") }];
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function extractPiUsage(message: unknown): TurnUsage | undefined {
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

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

interface ActiveTurnState {
  conversationKey: string;
  requesterId: string;
  context?: AgentConversationContext;
  observer?: AgentRunObserver;
  reportedChars: number;
  lastAttempt?: number;
}

interface ConversationRow {
  conversation_key: string;
  durable_id: number;
  last_active_at: number;
}

export class DurableAgentBackend implements AgentBackend {
  private readonly activeTurns = new Map<ConversationId, ActiveTurnState>();
  private readonly activeKeys = new Set<string>();
  private readonly now: () => number;
  private readonly timeZone?: string;
  private readonly model: ModelRef;
  private readonly thinkingLevel: ModelThinkingLevel;
  private readonly instructions?: string;
  private readonly threadHistoryExtension: Extension<ToolRegistration<any, any>>;
  private readonly coreTools?: readonly ToolRegistration<any, any>[];
  private readonly catalog: ToolCatalog;
  private readonly ownedAppDb: boolean;
  private closed = false;
  private closePromise?: Promise<void>;

  private constructor(
    private readonly workspace: string,
    private readonly harness: Harness,
    private readonly models: Models,
    private readonly appDb: Database,
    private readonly store: OwnedStore | undefined,
    ownedAppDb: boolean,
    modelSelection: ModelSelection,
    instructions: string | undefined,
    now: () => number,
    timeZone: string | undefined,
    threadHistoryExtension: Extension<ToolRegistration<any, any>>,
    catalog: ToolCatalog,
    coreTools: readonly ToolRegistration<any, any>[] | undefined,
    private readonly memory: MemoryStore,
    private readonly imageProcessor: ImageProcessor,
  ) {
    this.ownedAppDb = ownedAppDb;
    this.model = modelSelection.model;
    this.thinkingLevel = modelSelection.thinkingLevel;
    this.instructions = instructions;
    this.now = now;
    this.timeZone = timeZone;
    this.threadHistoryExtension = threadHistoryExtension;
    this.catalog = catalog;
    this.coreTools = coreTools;
    migrateAppDatabase(this.appDb);
  }

  /**
   * Opens an owned SQLite durable store (`owner.sqlite`, `session.sqlite`, `app.sqlite`)
   * and initializes the `pi-durable` Harness with all configured tools and hooks.
   */
  static async open(
    workspace: string,
    options: DurableBackendOptions & { stateDir: string },
  ): Promise<DurableAgentBackend> {
    const env = options.env ?? process.env;
    const selection = options.modelSelection ?? resolveModelSelection(env);
    const store = await openStore(options.stateDir);
    try {
      const models = buildAgentModels(
        store.credentials,
        selection.model.provider,
        env,
        selection.model.modelId,
      );
      return await DurableAgentBackend.createInternal(
        workspace,
        store.storage,
        models,
        store.appDb,
        store,
        false,
        selection,
        options,
      );
    } catch (error) {
      await store.storage.close(backgroundContext).catch(() => {});
      await store.release().catch(() => {});
      throw error;
    }
  }

  /**
   * Opens a `DurableAgentBackend` over caller-supplied storage and models (for tests
   * using `MemoryStorage` or a custom `OwnedStore` with a `fauxProvider`).
   */
  static async fromStorage(
    workspace: string,
    storage: Storage,
    models: Models,
    options: DurableBackendOptions & { appDb?: Database; store?: OwnedStore } = {},
  ): Promise<DurableAgentBackend> {
    const env = options.env ?? process.env;
    const selection =
      options.modelSelection ?? resolveModelSelection({ WORK_AGENT_PROVIDER: "faux", ...env });
    const appDb = options.appDb ?? options.store?.appDb ?? new Database(":memory:");
    const ownedAppDb = !options.appDb && !options.store?.appDb;
    try {
      return await DurableAgentBackend.createInternal(
        workspace,
        storage,
        models,
        appDb,
        options.store,
        ownedAppDb,
        selection,
        options,
      );
    } catch (error) {
      if (ownedAppDb) appDb.close();
      throw error;
    }
  }

  private static async createInternal(
    workspace: string,
    storage: Storage,
    models: Models,
    appDb: Database,
    store: OwnedStore | undefined,
    ownedAppDb: boolean,
    selection: ModelSelection,
    options: DurableBackendOptions,
  ): Promise<DurableAgentBackend> {
    const mode = options.mode ?? "read-only";
    const commandMode = options.commandMode ?? "off";
    const now = options.now ?? Date.now;
    const mcpCatalog = options.mcpProvider ? await options.mcpProvider.catalog() : undefined;
    const schedulesEnabled = options.schedulesEnabled ?? true;
    const escalationEnabled = Boolean(options.escalationEnabled);
    const channelAdminEnabled = Boolean(options.channelAdminEnabled);
    const webFetchEnabled = Boolean(options.webFetch?.enabled);
    const lazyTools = options.lazyTools ?? true;

    const contextToolNames = [
      ...(mcpCatalog?.map((tool) => tool.localName) ?? []),
      THREAD_HISTORY_TOOL,
      THREAD_FILE_TOOL,
      DIRECT_MESSAGE_TOOL,
      VISUAL_TOOL,
      SLACK_UPLOAD_TOOL,
      ...(schedulesEnabled ? [SCHEDULE_TOOL] : []),
      ...(escalationEnabled ? [ESCALATE_TO_OPERATOR_TOOL] : []),
      ...(channelAdminEnabled ? [CHANNEL_ADMIN_TOOL] : []),
      ...(options.automationKinds?.length ? [AUTOMATION_TOOL] : []),
      ...(options.github ? [GITHUB_PR_TOOL] : []),
      ...(webFetchEnabled ? [WEB_FETCH_TOOL] : []),
      ...(lazyTools ? [ENABLE_TOOLS_TOOL] : []),
      AGENT_LOGS_TOOL,
      ...MEMORY_TOOL_NAMES,
    ];
    const allowedTools = toolsForMode(mode, commandMode, contextToolNames, {
      enableRepoFun: options.brokeredToolsOptions?.enableRepoFun,
    });
    const toolCatalog = buildToolCatalog(allowedTools, mcpCatalog ?? []);

    // Active-turn lookup table shared with tool closures, populated after construction.
    let activeTurnsRef: Map<ConversationId, ActiveTurnState> | undefined;

    const requireActiveTurn = (conversationId: ConversationId | undefined): ActiveTurnState => {
      if (!conversationId || !activeTurnsRef) {
        throw new Error("No active conversation turn for this tool call");
      }
      const turn = activeTurnsRef.get(conversationId);
      if (!turn) {
        throw new Error("No active conversation turn for this tool call");
      }
      return turn;
    };

    const threadHistoryExtension = slackThreadHistoryTool((params, signal, conversationId) => {
      const turn = requireActiveTurn(conversationId);
      if (turn.conversationKey.startsWith("dm:")) {
        throw new Error("Slack thread history is unavailable in direct messages");
      }
      const reader = turn.context?.readThreadHistory;
      if (!reader) throw new Error("Slack thread history is unavailable for this request");
      return reader(params, signal);
    });

    const threadFileExtension = slackThreadFileTool((fileId, signal, conversationId) => {
      const turn = requireActiveTurn(conversationId);
      const reader = turn.context?.readThreadFile;
      if (!reader) throw new Error("Slack thread files are unavailable for this request");
      return reader(fileId, signal);
    });

    const directMessageExtension = slackDirectMessageTool((message, signal, conversationId) => {
      const turn = requireActiveTurn(conversationId);
      const send = turn.context?.sendDirectMessage;
      if (!send) throw new Error("Slack direct messages are unavailable for this request");
      return send(message, signal);
    });

    const visualExtension = slackVisualTool((visual, signal, conversationId) => {
      const turn = requireActiveTurn(conversationId);
      const send = turn.context?.sendVisual;
      if (!send) throw new Error("Slack visuals are unavailable for this request");
      return send(visual, signal);
    });

    const uploadExtension = slackUploadTool(workspace, (file, signal, conversationId) => {
      const turn = requireActiveTurn(conversationId);
      const upload = turn.context?.uploadFile;
      if (!upload) throw new Error("Slack file uploads are unavailable for this request");
      return upload(file, signal);
    });

    const observerExtension = defineExtension({
      name: "slack-run-observer",
      hooks: [
        hook(ToolTask, {
          beforeTool(call, api) {
            const turn = activeTurnsRef?.get(api.conversationId);
            turn?.observer?.onToolUse(LOCAL_TOOLS.has(call.name) ? "local" : "research");
            return undefined;
          },
        }),
        hook(GenerationTask, {
          afterResponse(message, api) {
            const turn = activeTurnsRef?.get(api.conversationId);
            if (!turn?.observer) return;
            const usage = extractPiUsage(message);
            if (usage) turn.observer.onUsage?.(usage);
            const fullText = extractTextFromMessageContent(message.content);
            if (fullText.length > turn.reportedChars) {
              const delta = fullText.length - turn.reportedChars;
              turn.reportedChars = fullText.length;
              turn.observer.onOutput?.(delta);
            }
          },
        }),
      ],
    });

    const soulExtension = defineExtension({
      name: "agent-soul",
      sections: [section("soul", () => DEFAULT_AGENT_SOUL)],
    });

    const imageProcessor = options.imageProcessor ?? (await createNodePhotonImages());
    const registry = createRegistry<ToolRegistration<any, any>>();
    registry.install(soulExtension);
    registry.install(observerExtension);
    registry.install(createFitImagesExtension(imageProcessor));
    registry.install(workspacePolicy(workspace, allowedTools));
    if (commandMode === "brokered") {
      registry.install(brokeredTools(workspace, options.brokeredToolsOptions));
    }
    if (options.mcpProvider && mcpCatalog) {
      registry.install(mcpContextTools(options.mcpProvider, mcpCatalog));
    }
    registry.install(threadHistoryExtension);
    registry.install(threadFileExtension);
    registry.install(directMessageExtension);
    registry.install(visualExtension);
    registry.install(uploadExtension);
    if (schedulesEnabled) {
      registry.install(
        slackScheduleTool((conversationId) => {
          const turn = requireActiveTurn(conversationId);
          const actions = turn.context?.schedules;
          if (!actions) throw new Error("Schedules are unavailable for this request");
          return actions;
        }),
      );
    }
    if (escalationEnabled) {
      registry.install(
        operatorEscalationTool((input, signal, conversationId) => {
          const turn = requireActiveTurn(conversationId);
          const escalate = turn.context?.escalateToOperator;
          if (!escalate) throw new Error("Operator escalation is unavailable for this request");
          return escalate(input, signal);
        }),
      );
    }
    if (options.automationKinds?.length) {
      registry.install(
        slackAutomationTool((conversationId) => {
          const turn = requireActiveTurn(conversationId);
          const actions = turn.context?.automations;
          if (!actions) throw new Error("Automations are unavailable for this request");
          return actions;
        }, options.automationKinds),
      );
    }
    if (options.github) {
      registry.install(githubPrTool(options.github.reader, options.github.repos));
    }

    const memory = new MemoryStore(appDb, options.memoryDir, { workspace });
    const operatorUserIds = options.operatorUserIds ?? new Set<string>();
    const resolveOperatorTurn = (conversationId: ConversationId | undefined) => {
      const turn = requireActiveTurn(conversationId);
      return {
        requesterId: turn.requesterId,
        conversationKey: turn.conversationKey,
        isOperator: turn.requesterId === LOCAL_OPERATOR_ID || operatorUserIds.has(turn.requesterId),
      };
    };
    if (channelAdminEnabled) {
      registry.install(
        slackChannelAdminTool((conversationId) => {
          const turn = requireActiveTurn(conversationId);
          return {
            requesterId: turn.requesterId,
            isOperator:
              turn.requesterId === LOCAL_OPERATOR_ID || operatorUserIds.has(turn.requesterId),
            actions: turn.context?.channelAdmin,
          };
        }),
      );
    }
    registry.install(createMemoryExtension(memory, resolveOperatorTurn));
    registry.install(
      createAgentLogsExtension(
        { logDir: options.logDir ?? defaultLogDirectory(), workspace },
        resolveOperatorTurn,
      ),
    );
    if (webFetchEnabled) {
      registry.install(createWebFetchExtension(options.webFetch));
    }

    if (lazyTools) {
      registry.install(
        toolGroupsExtension(toolCatalog, {
          isOperator: (conversationId) => {
            if (!conversationId || !activeTurnsRef) return false;
            const turn = activeTurnsRef.get(conversationId);
            if (!turn) return false;
            return turn.requesterId === LOCAL_OPERATOR_ID || operatorUserIds.has(turn.requesterId);
          },
        }),
      );
    }

    const coreToolSet = new Set(toolCatalog.coreTools);
    const coreTools = lazyTools
      ? registry
          .snapshot()
          .tools()
          .map((entry) => entry.tool)
          .filter((tool) => coreToolSet.has(tool.name))
      : undefined;

    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        now,
        settings: {
          progress: {
            partialIntervalMs: 50,
            outputIntervalMs: 100,
          },
        },
      },
      backgroundContext,
    );

    const backend = new DurableAgentBackend(
      workspace,
      harness,
      models,
      appDb,
      store,
      ownedAppDb,
      selection,
      options.instructions,
      now,
      options.timeZone,
      threadHistoryExtension,
      toolCatalog,
      coreTools,
      memory,
      imageProcessor,
    );
    activeTurnsRef = backend.activeTurns;
    return backend;
  }

  /** Exposed for tests and diagnostics to inspect the underlying durable Harness. */
  get durableHarness(): Harness {
    return this.harness;
  }

  /** Exposed for tests and diagnostics to inspect the resolved lazy tool-group catalog. */
  get toolCatalog(): ToolCatalog {
    return this.catalog;
  }

  /** Exposed for tests to inspect the owned store when opened via `DurableAgentBackend.open`. */
  get ownedStore(): OwnedStore | undefined {
    return this.store;
  }

  /** Exposed so the application runtime shares the same `app.sqlite` handle for operational stores. */
  get appDatabase(): Database {
    return this.appDb;
  }

  /** Exposed for local CLI/control management and tests. */
  get memoryStore(): MemoryStore {
    return this.memory;
  }

  async hasConversation(conversationKey: string): Promise<boolean> {
    if (this.closed) return false;
    const row = this.getRow(conversationKey);
    if (!row) return false;
    const conv = await this.harness.conversation(
      row.durable_id as ConversationId,
      backgroundContext,
    );
    return conv !== undefined;
  }

  async listConversations(): Promise<ConversationSummary[]> {
    if (this.closed) return [];
    const rows = this.appDb
      .prepare(
        "SELECT conversation_key, durable_id, last_active_at FROM slack_conversations ORDER BY last_active_at DESC",
      )
      .all() as ConversationRow[];
    return rows.map((row) => ({
      conversationId: row.conversation_key,
      sessionId: String(row.durable_id),
      state: this.activeKeys.has(row.conversation_key) ? "running" : "idle",
      lastActiveAt: row.last_active_at,
    }));
  }

  async run(
    {
      conversationId: conversationKey,
      requesterId,
      prompt,
      attachments,
      context,
      signal,
    }: AgentRequest,
    observer?: AgentRunObserver,
  ): Promise<string> {
    if (this.closed) throw new Error("Durable agent backend is disposed");
    if (signal?.aborted) throw signal.reason;

    const conversation = await this.getOrCreateConversation(conversationKey);
    const durableId = conversation.id;
    const turn: ActiveTurnState = {
      conversationKey,
      requesterId,
      context,
      observer,
      reportedChars: 0,
    };

    this.activeTurns.set(durableId, turn);
    this.activeKeys.add(conversationKey);
    this.touchConversation(conversationKey, durableId);

    let abortPromise: Promise<void> | undefined;
    const onAbort = () => {
      abortPromise ??= conversation.abort(backgroundContext).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let detachView: (() => void) | undefined;
    try {
      if (observer?.onOutput) {
        const observation = await this.harness.observeConversation(
          durableId,
          {
            advance: (call) => {
              if (call.kind !== "value") return;
              const live = call.value.docs["pi.live"] as LiveState | undefined;
              const gen = live?.generation;
              if (!gen) return;
              if (turn.lastAttempt !== gen.attempt) {
                turn.lastAttempt = gen.attempt;
                turn.reportedChars = 0;
              }
              if (gen.message) {
                const len = extractTextFromMessageContent(gen.message.content).length;
                if (len > turn.reportedChars) {
                  const delta = len - turn.reportedChars;
                  turn.reportedChars = len;
                  observer.onOutput?.(delta);
                }
              }
            },
            end: () => {},
          },
          backgroundContext,
        );
        detachView = () => observation.detach();
      }

      if (signal?.aborted) {
        onAbort();
        throw signal.reason;
      }

      const view = await conversation.context(backgroundContext);
      const timeHeader = formatTimeHeader(
        this.now(),
        lastUserTimestamp(view),
        this.timeZone ? { timeZone: this.timeZone } : undefined,
      );
      const preparedInput = prepareDurableInput(prompt, attachments);
      let fittedInput = preparedInput;
      if (typeof preparedInput !== "string") {
        const agentDoc = await this.harness.snapshot(AgentDoc, durableId, backgroundContext);
        const modelRef = agentDoc?.model ?? this.model;
        const model = this.models.getModel(modelRef.provider, modelRef.modelId);
        fittedInput = await fitDurableInput(preparedInput, imageLimits(model), this.imageProcessor);
        if (signal?.aborted) {
          onAbort();
          throw signal.reason;
        }
      }
      const input = timeHeader ? prependTimeHeader(fittedInput, timeHeader) : fittedInput;
      const submission = await conversation.submit(
        {
          type: "input",
          content: input,
          whenBusy: "reject",
        },
        backgroundContext,
      );

      const settled = await submission.wait(backgroundContext);
      this.touchConversation(conversationKey, durableId);

      if (signal?.aborted) throw signal.reason;

      if (settled.status !== "done" || settled.answer === undefined) {
        throw new AgentResponseError();
      }

      const answerPage = await conversation.entries(
        { minEntryId: settled.answer, maxEntryId: settled.answer },
        1,
        undefined,
        backgroundContext,
      );
      const answerEntry = answerPage.items[0];
      const message =
        answerEntry && AssistantEntry.is(answerEntry) ? answerEntry.model?.[0] : undefined;
      if (!message || message.role !== "assistant") {
        throw new AgentResponseError();
      }
      if (message.stopReason === "error") {
        throw new AgentResponseError();
      }
      return extractTextFromMessageContent(message.content).trim();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      detachView?.();
      signal?.removeEventListener("abort", onAbort);
      if (abortPromise) await abortPromise;
      if (this.activeTurns.get(durableId) === turn) {
        this.activeTurns.delete(durableId);
      }
      this.activeKeys.delete(conversationKey);
    }
  }

  sessionCommand(conversationKey: string, command: SessionCommand): Promise<string> {
    return command === "status" ? this.status(conversationKey) : this.reset(conversationKey);
  }

  /**
   * Runs a single out-of-band, zero-tool summarization in an ephemeral in-memory Harness so it
   * never touches a conversation's persisted transcript or exposes workspace/MCP/Slack tools.
   */
  async summarize(prompt: string, signal?: AbortSignal): Promise<string> {
    if (this.closed) throw new Error("Durable agent backend is disposed");
    if (signal?.aborted) throw signal.reason;

    const ephemeralStorage = new MemoryStorage();
    const ephemeralRegistry = createRegistry();
    const ephemeralHarness = await Harness.open(
      ephemeralStorage,
      {
        models: this.models,
        registry: ephemeralRegistry,
        now: this.now,
      },
      backgroundContext,
    );

    let abortPromise: Promise<void> | undefined;
    let conversation: Conversation | undefined;
    const onAbort = () => {
      if (conversation) {
        abortPromise ??= conversation.abort(backgroundContext).catch(() => {});
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (signal?.aborted) throw signal.reason;
      conversation = await ephemeralHarness.root(backgroundContext, {
        agent: {
          model: this.model,
          thinkingLevel: this.thinkingLevel,
        },
      });
      if (signal?.aborted) throw signal.reason;
      const submission = await conversation.submit(
        { type: "input", content: prompt },
        backgroundContext,
      );
      const settled = await submission.wait(backgroundContext);
      if (signal?.aborted) throw signal.reason;
      if (settled.status !== "done" || settled.answer === undefined) {
        throw new AgentResponseError();
      }
      const entryPage = await conversation.entries(
        { minEntryId: settled.answer, maxEntryId: settled.answer },
        1,
        undefined,
        backgroundContext,
      );
      const entry = entryPage.items[0];
      const message = entry && AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
      if (!message || message.role !== "assistant" || message.stopReason === "error") {
        throw new AgentResponseError();
      }
      return extractTextFromMessageContent(message.content).trim();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (abortPromise) await abortPromise;
      await ephemeralHarness.close(backgroundContext).catch(() => {});
    }
  }

  /** Gracefully closes the durable Harness and releases the SQLite ownership lock. */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      try {
        await this.harness.close(backgroundContext);
      } finally {
        if (this.store) {
          await this.store.release();
        } else if (this.ownedAppDb) {
          this.appDb.close();
        }
      }
    })();
    return this.closePromise;
  }

  dispose(): void {
    void this.close().catch(() => {});
  }

  private getRow(conversationKey: string): ConversationRow | undefined {
    const row = this.appDb
      .prepare(
        "SELECT conversation_key, durable_id, last_active_at FROM slack_conversations WHERE conversation_key = ?",
      )
      .get(conversationKey) as ConversationRow | null;
    return row ?? undefined;
  }

  private touchConversation(conversationKey: string, durableId: ConversationId): void {
    this.appDb
      .prepare(
        `INSERT INTO slack_conversations (conversation_key, durable_id, last_active_at)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_key) DO UPDATE SET durable_id = excluded.durable_id, last_active_at = excluded.last_active_at`,
      )
      .run(conversationKey, durableId, this.now());
  }

  private async createDurableConversation(conversationKey: string): Promise<Conversation> {
    const isDirectMessage = conversationKey.startsWith("dm:");
    const initialTools = this.coreTools
      ? isDirectMessage
        ? this.coreTools.filter((tool) => tool.name !== THREAD_HISTORY_TOOL)
        : this.coreTools
      : undefined;
    return this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: this.model,
          thinkingLevel: this.thinkingLevel,
          cwd: this.workspace,
          ...(this.instructions ? { instructions: this.instructions } : {}),
          ...(isDirectMessage ? { extensions: { remove: [this.threadHistoryExtension] } } : {}),
          ...(initialTools ? { tools: initialTools } : {}),
        },
      },
      backgroundContext,
    );
  }

  private async getOrCreateConversation(conversationKey: string): Promise<Conversation> {
    const existing = this.getRow(conversationKey);
    if (existing) {
      const conv = await this.harness.conversation(
        existing.durable_id as ConversationId,
        backgroundContext,
      );
      if (conv) return conv;
    }
    const created = await this.createDurableConversation(conversationKey);
    this.touchConversation(conversationKey, created.id);
    return created;
  }

  private async status(conversationKey: string): Promise<string> {
    const row = this.getRow(conversationKey);
    if (!row) return "No session exists for this conversation.";
    const durableId = row.durable_id as ConversationId;
    const conv = await this.harness.conversation(durableId, backgroundContext);
    if (!conv) return "No session exists for this conversation.";

    const [agentDoc, usageDoc, liveDoc, entriesPage] = await Promise.all([
      this.harness.snapshot(AgentDoc, durableId, backgroundContext),
      this.harness.snapshot(UsageDoc, durableId, backgroundContext),
      this.harness.snapshot(LiveDoc, durableId, backgroundContext),
      conv.entries({}, 1_000, undefined, backgroundContext),
    ]);

    const model = agentDoc?.model ?? this.model;
    const running = this.activeKeys.has(conversationKey) || Boolean(liveDoc?.run);
    let totalCost = 0;
    if (usageDoc) {
      for (const usage of Object.values(usageDoc.models)) {
        if (typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total)) {
          totalCost += usage.cost.total;
        }
      }
      for (const usage of Object.values(usageDoc.tools)) {
        if (typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total)) {
          totalCost += usage.cost.total;
        }
      }
    }

    const messageCount = entriesPage.items.filter(
      (entry) => entry.kind === "pi.user" || entry.kind === "pi.assistant",
    ).length;

    return [
      `Session: ${String(durableId).slice(0, 8)}`,
      `State: ${running ? "running" : "idle"}`,
      `Model: ${model.provider}/${model.modelId}`,
      `Messages: ${messageCount}`,
      `Cost: $${totalCost.toFixed(3)}`,
      `Last active: ${new Date(row.last_active_at).toISOString()}`,
      `Persisted: ${this.store ? "yes" : "no"}`,
    ].join("\n");
  }

  private async reset(conversationKey: string): Promise<string> {
    if (this.activeKeys.has(conversationKey)) {
      return "Cannot reset while a request is running. Cancel it first.";
    }
    const fresh = await this.createDurableConversation(conversationKey);
    this.touchConversation(conversationKey, fresh.id);
    return `Session reset. Previous history was retained; new session: ${String(fresh.id).slice(0, 8)}.`;
  }
}
