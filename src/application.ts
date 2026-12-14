import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AbuseGate } from "./abuse-gate.ts";
import {
  type CancellableAgentBackend,
  type ConversationInspector,
  type DirectMessage,
  type DirectMessageReceipt,
  QueuedAgentBackend,
  type QueueSnapshot,
} from "./agent.ts";
import { AutomationService } from "./automations.ts";
import type {
  ChannelInviteReceipt,
  ChannelKickReceipt,
  ChannelMembersResult,
  ChannelPurposeReceipt,
  ChannelTopicReceipt,
  CreateChannelInput,
  CreateChannelResult,
  LocalChannelAdminService,
} from "./channel-admin-tool.ts";
import type { Config } from "./config.ts";
import { ConversationCoordinator } from "./conversation-coordinator.ts";
import type { DmAuditConversationsPage, DmAuditMessagesPage, DmAuditQuery } from "./dm-audit.ts";
import { checkBackendReadiness, workspaceCredentialOverlap } from "./doctor.ts";
import { DurableAgentBackend } from "./durable-backend.ts";
import {
  type OperatorEscalationInput,
  type OperatorEscalationReceipt,
  OperatorNotifier,
} from "./escalation.ts";
import { GitSlackIdentityResolver } from "./git-slack-identities.ts";
import { githubSources } from "./github-automation-source.ts";
import { githubCliClient, githubJsonLookup } from "./github-client.ts";
import { githubPrReader } from "./github-pr-tool.ts";
import { HealthState, startHealthServer } from "./health.ts";
import { linearIssueSource } from "./linear-automation-source.ts";
import { LocalControlServer } from "./local-control.ts";
import { LOCAL_OPERATOR_ID } from "./local-protocol.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";
import { type McpConfig, McpContextProvider } from "./mcp-context.ts";
import type { MemoryStore } from "./memory-store.ts";
import { findPeople, type PersonMatch } from "./people-lookup.ts";
import { ScheduleService } from "./schedules.ts";
import { SlackAgent } from "./slack.ts";
import {
  loadSlackUsers,
  type SlackDirectoryUser,
  SlackUserDirectory,
} from "./slack-user-directory.ts";
import { migrateAppDatabase, openAppDatabase } from "./storage/app-db.ts";
import { migrateLegacyJsonStores } from "./storage/legacy-migration.ts";

interface SlackLifecycle extends Partial<ConversationInspector> {
  start(): Promise<void>;
  stop(): Promise<void>;
  isUserAllowed?(userId: string): Promise<boolean>;
  publishOperatorExchange?(conversationId: string, prompt: string, response: string): Promise<void>;
  sendDirectMessage?(message: DirectMessage, requesterId?: string): Promise<DirectMessageReceipt>;
  leaveChannel?(channel: string): Promise<void>;
  createChannel?(input: CreateChannelInput, actor?: string): Promise<CreateChannelResult>;
  listChannelMembers?(channel: string): Promise<ChannelMembersResult>;
  inviteChannelMember?(
    channel: string,
    userId: string,
    actor?: string,
  ): Promise<ChannelInviteReceipt>;
  kickChannelMember?(channel: string, userId: string, actor?: string): Promise<ChannelKickReceipt>;
  setChannelTopic?(channel: string, topic: string, actor?: string): Promise<ChannelTopicReceipt>;
  setChannelPurpose?(
    channel: string,
    purpose: string,
    actor?: string,
  ): Promise<ChannelPurposeReceipt>;
  listDmAuditConversations?(cursor?: string): Promise<DmAuditConversationsPage>;
  auditDmMessages?(query: DmAuditQuery): Promise<DmAuditMessagesPage>;
}

interface LocalControlLifecycle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface HealthServer {
  readonly port?: number;
  stop(closeActiveConnections?: boolean): void;
}

interface RuntimeBackend extends CancellableAgentBackend {
  snapshot(): QueueSnapshot;
  close?(): Promise<void>;
  readonly appDatabase?: Database;
  memory?: MemoryStore;
}

interface ApplicationDependencies {
  log?: LogWriter;
  appDb?: Database;
  loadUsers?: () => Promise<SlackDirectoryUser[]>;
  piReady?: (workspace: string) => Promise<string>;
  githubReady?: () => Promise<string>;
  homeDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  notifier?: OperatorNotifier;
  createMcpProvider?: (config: McpConfig) => McpContextProvider;
  createBackend?: (
    config: Config,
    mcpProvider?: McpContextProvider,
    options?: { userDirectory?: SlackUserDirectory },
  ) => RuntimeBackend | Promise<RuntimeBackend>;
  createSlackAgent?: (options: {
    config: Config;
    agent: RuntimeBackend;
    health: HealthState;
    schedules: ScheduleService;
    automations?: AutomationService;
    escalateToOperator?: (
      input: OperatorEscalationInput,
      requesterId: string,
      conversation: string,
      signal?: AbortSignal,
    ) => Promise<OperatorEscalationReceipt>;
    abuse: AbuseGate;
    userDirectory: SlackUserDirectory;
  }) => SlackLifecycle;
  startHealthServer?: (
    port: number,
    options: Parameters<typeof startHealthServer>[1],
  ) => HealthServer;
  createLocalControl?: (options: {
    socketPath: string;
    coordinator: ConversationCoordinator;
    inspector?: ConversationInspector;
    sendDirectMessage?: (message: DirectMessage) => Promise<DirectMessageReceipt>;
    leaveChannel?: (channel: string) => Promise<void>;
    channelAdmin?: LocalChannelAdminService;
    listDmAuditConversations?: (cursor?: string) => Promise<DmAuditConversationsPage>;
    auditDmMessages?: (query: DmAuditQuery) => Promise<DmAuditMessagesPage>;
    findPeople?: (query: string) => Promise<PersonMatch[]>;
    schedules: ScheduleService;
    automations?: AutomationService;
    abuse: AbuseGate;
    memory?: MemoryStore;
  }) => LocalControlLifecycle;
}

export type ShutdownStage = "health_server" | "local_control" | "slack" | "backend";

export interface RunningApplication {
  readonly healthPort: number;
  stop(onStage?: (stage: ShutdownStage) => void): Promise<void>;
}

async function defaultBackend(
  config: Config,
  mcpProvider?: McpContextProvider,
  options?: { userDirectory?: SlackUserDirectory },
): Promise<RuntimeBackend> {
  const durable = await DurableAgentBackend.open(config.workspace, {
    mode: config.agentMode,
    instructions: config.instructions,
    stateDir: config.durableStateDir,
    memoryDir: config.memoryDir,
    logDir: config.logDir,
    webFetch: config.webFetch,
    operatorUserIds: config.operatorUserIds,
    modelSelection: config.modelSelection,
    commandMode: config.agentCommandMode,
    lazyTools: config.lazyTools,
    brokeredToolsOptions: {
      identityResolver: new GitSlackIdentityResolver(
        options?.userDirectory ?? new SlackUserDirectory({ botToken: config.slackBotToken }),
      ),
      enableRepoFun: config.enableRepoFun,
    },
    schedulesEnabled: true,
    escalationEnabled: Boolean(config.escalation?.toolEnabled),
    channelAdminEnabled: config.dedicatedChannelIds.size > 0,
    mcpProvider:
      mcpProvider ?? (config.mcp ? new McpContextProvider(config.mcp.config) : undefined),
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
  });
  const queued = new QueuedAgentBackend(durable, config.queueLimits) as RuntimeBackend & {
    appDatabase?: Database;
  };
  queued.close = () => durable.close();
  queued.appDatabase = durable.appDatabase;
  queued.memory = durable.memoryStore;
  return queued;
}

function isInsideDirectory(filePath: string, directoryPath: string): boolean {
  const rel = relative(resolve(directoryPath), resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Resolves the directory for durable service state files.
 * XDG_RUNTIME_DIR is often tmpfs on Linux; keep durable state outside it across reboots.
 */
export function resolveStateDir(
  socketPath: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const runtimeDir = environment.XDG_RUNTIME_DIR?.trim();
  return platform !== "darwin" && runtimeDir && isInsideDirectory(socketPath, runtimeDir)
    ? join(homedir(), ".local", "state", "work-agent")
    : dirname(socketPath);
}

export function resolveServiceStatePaths(
  socketPath: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
) {
  const stateDir = resolveStateDir(socketPath, environment, platform);
  return {
    abuseStatePath: join(stateDir, "abuse-state.json"),
    schedulesPath: join(stateDir, "schedules.json"),
    automationsPath: join(stateDir, "automations.json"),
    denialStatePath: join(stateDir, "slack-denials.json"),
    threadReplyStatePath: join(stateDir, "slack-thread-replies.json"),
    catchUpStatePath: join(stateDir, "slack-catch-up.json"),
  };
}

export async function startApplication(
  config: Config,
  dependencies: ApplicationDependencies = {},
): Promise<RunningApplication> {
  const baseLog = dependencies.log ?? writeStructuredLog;
  const notifier =
    dependencies.notifier ??
    (config.escalation
      ? new OperatorNotifier(config.escalation, { project: basename(config.workspace) })
      : undefined);
  const log: LogWriter = notifier
    ? (fields) => {
        baseLog(fields);
        if (fields.event === "operator_error") {
          const detailParts = [
            `Component: ${fields.component}`,
            `Error type: ${fields.error_type}`,
            ...(fields.error_code ? [`Error code: ${fields.error_code}`] : []),
            ...(fields.request_id ? [`Request ID: ${fields.request_id}`] : []),
          ];
          void notifier
            .notify({
              category: "service_error",
              kind: "alert",
              urgency: "high",
              title: `Work Agent error (${fields.component})`,
              summary: fields.message,
              details: detailParts.join("\n"),
              ...(fields.request_id
                ? { idempotencyKey: `service-error:${fields.component}:${fields.request_id}` }
                : {}),
            })
            .catch(() => {});
        }
      }
    : baseLog;
  log({
    event: "startup",
    component: "application",
    outcome: "starting",
    backend: config.agentBackend,
    mode: config.agentMode,
    max_concurrent: config.queueLimits.maxConcurrentConversations,
    configured_max_concurrent: config.configuredMaxConcurrentConversations,
  });

  const overlap = await workspaceCredentialOverlap(
    config,
    dependencies.homeDirectory,
    dependencies.environment,
  );
  if (overlap) {
    throw new Error(
      `WORK_AGENT_CWD contains ${overlap}; choose a workspace that cannot expose service credentials`,
    );
  }

  const mcpProvider = config.mcp
    ? (dependencies.createMcpProvider ?? ((mcpConfig) => new McpContextProvider(mcpConfig)))(
        config.mcp.config,
      )
    : undefined;

  try {
    await checkBackendReadiness(config, {
      pi: dependencies.piReady,
      github: dependencies.githubReady,
      mcpProvider,
      environment: dependencies.environment,
    });
  } catch (error) {
    await mcpProvider?.close().catch(() => {});
    throw error;
  }

  const health = new HealthState();
  const userDirectory = new SlackUserDirectory({
    loadUsers: dependencies.loadUsers ?? (() => loadSlackUsers(config.slackBotToken)),
  });
  const backend = await (dependencies.createBackend ?? defaultBackend)(config, mcpProvider, {
    userDirectory,
  });
  const ownsAppDb = !dependencies.appDb && !backend.appDatabase;
  let appDb: Database | undefined;
  const closeOwnedAppDb = () => {
    if (!ownsAppDb || !appDb) return;
    try {
      appDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
    try {
      appDb.close();
    } catch {}
  };

  let abuse: AbuseGate;
  try {
    appDb =
      dependencies.appDb ??
      backend.appDatabase ??
      openAppDatabase(join(config.durableStateDir, "app.sqlite"));
    migrateAppDatabase(appDb);
    const legacyPaths = resolveServiceStatePaths(config.socketPath, dependencies.environment);
    migrateLegacyJsonStores(appDb, legacyPaths, { log });
    abuse = new AbuseGate({
      operatorUserIds: config.operatorUserIds,
      budgets: config.turnBudgets,
      rollingBudgets: config.rollingBudgets,
      db: appDb,
      log,
    });
  } catch (error) {
    closeOwnedAppDb();
    await backend.close?.().catch(() => {});
    await mcpProvider?.close().catch(() => {});
    throw error;
  }

  const agent = new ConversationCoordinator(backend);
  let slack: SlackLifecycle;
  const isCreatorAllowed = async (creatorId: string): Promise<boolean> => {
    if (creatorId === LOCAL_OPERATOR_ID) return true;
    if (config.blockedUserIds.has(creatorId) || abuse.isBlocked(creatorId)) return false;
    if (slack.isUserAllowed) return await slack.isUserAllowed(creatorId);
    return (
      config.userAccessMode === "workspace" ||
      config.operatorUserIds.has(creatorId) ||
      config.allowedUserIds.has(creatorId)
    );
  };
  const schedules = new ScheduleService(
    appDb,
    (message, creatorId) => {
      if (!slack.sendDirectMessage) throw new Error("Direct messages are unavailable");
      return slack.sendDirectMessage(message, creatorId);
    },
    Date.now,
    isCreatorAllowed,
    log,
  );
  const linearConfigured = Boolean(config.mcp?.config.servers.linear?.allowedTools.get_issue);
  const automations =
    linearConfigured || config.github
      ? new AutomationService(
          appDb,
          {
            ...(linearConfigured ? { "linear-issue": linearIssueSource(mcpProvider!) } : {}),
            ...(config.github
              ? githubSources(githubJsonLookup(githubCliClient()), config.github.repos)
              : {}),
          },
          async (recipientId, text, creatorId) => {
            if (!(await isCreatorAllowed(creatorId)))
              throw new Error("Automation creator is no longer allowed");
            if (!slack.sendDirectMessage) throw new Error("Direct messages are unavailable");
            const receipt = await slack.sendDirectMessage({ userId: recipientId, text }, creatorId);
            if (notifier) {
              void notifier
                .notify({
                  category: "automation",
                  kind: "update",
                  urgency: "normal",
                  title: "Work Agent automation",
                  summary: text,
                  details: `Recipient: ${recipientId} (created by ${creatorId})`,
                })
                .catch(() => {});
            }
            return receipt;
          },
          Date.now,
          isCreatorAllowed,
          log,
        )
      : undefined;
  const escalateToOperator =
    notifier && (config.escalation?.toolEnabled ?? true)
      ? async (
          input: OperatorEscalationInput,
          requesterId: string,
          conversation: string,
        ): Promise<OperatorEscalationReceipt> => {
          const outcome = await notifier.notify({
            category: "coworker_request",
            kind: "question",
            urgency: input.urgency ?? "normal",
            title: `Work Agent escalation (${requesterId})`,
            summary: input.summary,
            details: [
              `Requester: ${requesterId}`,
              `Conversation: ${conversation}`,
              ...(input.details ? ["", input.details] : []),
            ].join("\n"),
          });
          if (outcome.rateLimited) {
            return { notified: false, reason: "rate_limited" };
          }
          return outcome.delivered
            ? { notified: true }
            : { notified: false, reason: "unavailable" };
        }
      : undefined;
  slack = (
    dependencies.createSlackAgent ??
    (({
      config,
      agent,
      health,
      schedules,
      automations,
      escalateToOperator,
      abuse,
      userDirectory,
    }) =>
      new SlackAgent({
        schedules,
        automations,
        escalateToOperator,
        abuse,
        userDirectory,
        botToken: config.slackBotToken,
        appToken: config.slackAppToken,
        userAccessMode: config.userAccessMode,
        allowedUserIds: config.allowedUserIds,
        blockedUserIds: config.blockedUserIds,
        operatorUserIds: config.operatorUserIds,
        dedicatedChannelIds: config.dedicatedChannelIds,
        agent,
        health,
        operatorLog: log,
        appDb,
        catchUp: { db: appDb },
      }))
  )({ config, agent, health, schedules, automations, escalateToOperator, abuse, userDirectory });
  const lookup = async (query: string): Promise<PersonMatch[]> =>
    findPeople(query, await userDirectory.listUsers(), config.workspace);
  const local = (dependencies.createLocalControl ?? ((options) => new LocalControlServer(options)))(
    {
      socketPath: config.socketPath,
      coordinator: agent,
      schedules,
      ...(automations ? { automations } : {}),
      abuse,
      ...(backend.memory ? { memory: backend.memory } : {}),
      findPeople: lookup,
      ...(slack.inspectConversation
        ? { inspector: { inspectConversation: slack.inspectConversation.bind(slack) } }
        : {}),
      ...(slack.sendDirectMessage
        ? { sendDirectMessage: (message: DirectMessage) => slack.sendDirectMessage!(message) }
        : {}),
      ...(slack.leaveChannel ? { leaveChannel: slack.leaveChannel.bind(slack) } : {}),
      ...(slack.createChannel &&
      slack.listChannelMembers &&
      slack.inviteChannelMember &&
      slack.kickChannelMember &&
      slack.setChannelTopic &&
      slack.setChannelPurpose
        ? {
            channelAdmin: {
              createChannel: (input: CreateChannelInput) =>
                slack.createChannel!(input, LOCAL_OPERATOR_ID),
              members: (channel: string) => slack.listChannelMembers!(channel),
              invite: (channel: string, userId: string) =>
                slack.inviteChannelMember!(channel, userId, LOCAL_OPERATOR_ID),
              kick: (channel: string, userId: string) =>
                slack.kickChannelMember!(channel, userId, LOCAL_OPERATOR_ID),
              setTopic: (channel: string, topic: string) =>
                slack.setChannelTopic!(channel, topic, LOCAL_OPERATOR_ID),
              setPurpose: (channel: string, purpose: string) =>
                slack.setChannelPurpose!(channel, purpose, LOCAL_OPERATOR_ID),
            },
          }
        : {}),
      ...(slack.listDmAuditConversations && slack.auditDmMessages
        ? {
            listDmAuditConversations: slack.listDmAuditConversations.bind(slack),
            auditDmMessages: slack.auditDmMessages.bind(slack),
          }
        : {}),
    },
  );
  const unsubscribeOperator = agent.onOperatorExchange((exchange) =>
    slack.publishOperatorExchange?.(exchange.conversationId, exchange.prompt, exchange.response),
  );
  const disposeRuntime = async (onStage?: (stage: ShutdownStage) => void): Promise<void> => {
    let cleanupError: unknown;
    let failedStage: ShutdownStage | undefined;
    onStage?.("local_control");
    try {
      await local.stop();
    } catch (error) {
      cleanupError = error;
      failedStage = "local_control";
    }
    await schedules.stop();
    await automations?.stop();
    onStage?.("slack");
    try {
      await slack.stop();
    } catch (error) {
      if (cleanupError === undefined) {
        cleanupError = error;
        failedStage = "slack";
      }
    }
    unsubscribeOperator();
    health.markBackendDisposed();
    onStage?.("backend");
    agent.dispose();
    if (backend.close) {
      try {
        await backend.close();
      } catch (error) {
        if (cleanupError === undefined) {
          cleanupError = error;
          failedStage = "backend";
        }
      }
    }
    closeOwnedAppDb();
    if (mcpProvider) {
      try {
        await mcpProvider.close();
      } catch (error) {
        if (cleanupError === undefined) {
          cleanupError = error;
          failedStage = "backend";
        }
      }
    }
    if (cleanupError) {
      // Cleanup is best effort, so later stages still run; report the stage
      // that actually failed rather than the last one attempted.
      if (failedStage) onStage?.(failedStage);
      throw cleanupError;
    }
  };

  let healthServer: HealthServer;
  try {
    healthServer = (dependencies.startHealthServer ?? startHealthServer)(config.healthPort, {
      host: config.healthHost,
      state: health,
      queue: () => agent.snapshot(),
    });
  } catch {
    agent.dispose();
    closeOwnedAppDb();
    await mcpProvider?.close().catch(() => {});
    throw new Error(
      `Health port ${config.healthPort} is unavailable; stop its listener or change WORK_AGENT_HEALTH_PORT`,
    );
  }

  try {
    await local.start();
    await slack.start();
    schedules.start();
    automations?.start();
  } catch (error) {
    healthServer.stop(true);
    await disposeRuntime().catch(() => {});
    throw error;
  }

  const healthPort = healthServer.port;
  if (healthPort === undefined) {
    healthServer.stop(true);
    await disposeRuntime();
    throw new Error("Health server did not report its listening port");
  }

  let stopped = false;
  return {
    healthPort,
    async stop(onStage) {
      if (stopped) return;
      stopped = true;
      onStage?.("health_server");
      healthServer.stop(true);
      await disposeRuntime(onStage);
    },
  };
}
