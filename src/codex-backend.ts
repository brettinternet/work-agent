import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentAttachment, AgentRequest, AgentRunObserver, TurnUsage } from "./agent.ts";
import { prepareTextPrompt } from "./agent-prompt.ts";
import {
  CAPABILITY_BRIDGE_SERVER_NAME,
  CAPABILITY_BRIDGE_TOKEN_ENV_VAR,
  hasTurnCapabilities,
  startTurnCapabilityBridge,
  type TurnCapabilityBridge,
} from "./capability-bridge.ts";
import {
  type CliBackendOptions,
  defaultCliBackendHome,
  finitePositive,
  SandboxedCliBackend,
  type SandboxedCliBackendSpec,
} from "./cli-backend.ts";
import { runSandboxedJsonl } from "./cli-process.ts";
import { seatbeltProfile, writeVerifiedPolicyFile } from "./seatbelt.ts";

interface StoredConversation {
  threadId: string;
  lastActiveAt: number;
}

export type CodexBackendOptions = CliBackendOptions;

export class CodexCapabilityError extends Error {}
export class CodexOutputError extends Error {}
export class CodexProviderError extends Error {
  constructor() {
    super("The Codex provider request failed");
  }
}

/** Seatbelt boundary around Codex and every command it starts. */
export function codexSandboxProfile(
  workspace: string,
  codexHome: string,
  executable: string,
  bridgeOptions?: { allowedLoopbackPort?: number },
): string {
  return seatbeltProfile({
    workspace,
    home: codexHome,
    executable,
    allowedLoopbackPort: bridgeOptions?.allowedLoopbackPort,
  });
}

export function prepareCodexPrompt(
  prompt: string,
  attachments: readonly AgentAttachment[] = [],
  instructions?: string,
): string {
  if (attachments.some((attachment) => attachment.kind === "image")) {
    throw new CodexCapabilityError(
      "The Codex backend does not support image attachments without writing them to disk.",
    );
  }
  return prepareTextPrompt([instructions, prompt], attachments, "Respond to the Slack message.");
}

export function defaultCodexHome(workspace: string): string {
  return defaultCliBackendHome("codex", workspace);
}

function appendLoopbackNoProxy(existing: string | undefined): string {
  const entries = (existing ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  for (const host of ["127.0.0.1", "localhost"]) {
    if (!entries.includes(host)) entries.push(host);
  }
  return entries.join(",");
}

export function codexProcessEnvironment(
  home: string,
  options?: { bridgeToken?: string },
): NodeJS.ProcessEnv {
  return {
    CODEX_HOME: home,
    HOME: home,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    NO_PROXY: options?.bridgeToken
      ? appendLoopbackNoProxy(process.env.NO_PROXY)
      : process.env.NO_PROXY,
    PATH: process.env.PATH,
    SSL_CERT_DIR: process.env.SSL_CERT_DIR,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    TMPDIR: join(home, "tmp"),
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
    no_proxy: options?.bridgeToken
      ? appendLoopbackNoProxy(process.env.no_proxy)
      : process.env.no_proxy,
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ...(options?.bridgeToken ? { [CAPABILITY_BRIDGE_TOKEN_ENV_VAR]: options.bridgeToken } : {}),
  };
}

export function codexSupportsSystemPrompt(help: string): boolean {
  return help.includes("--config") || help.includes("-c, ");
}

export function codexSupportsMcpBridge(help: string): boolean {
  return codexSupportsSystemPrompt(help);
}

function extractCodexUsage(event: Record<string, unknown>): TurnUsage | undefined {
  const usage =
    event.usage && typeof event.usage === "object"
      ? (event.usage as Record<string, unknown>)
      : undefined;
  const inputTokens = finitePositive(usage?.input_tokens) ?? 0;
  const outputTokens = finitePositive(usage?.output_tokens) ?? 0;
  const totalTokens =
    finitePositive(usage?.total_tokens) ??
    (inputTokens + outputTokens > 0 ? inputTokens + outputTokens : undefined);
  const costUsd =
    finitePositive(usage?.cost_usd) ??
    finitePositive(usage?.total_cost_usd) ??
    finitePositive(event.cost_usd) ??
    finitePositive(event.total_cost_usd);
  if (totalTokens === undefined && costUsd === undefined) return undefined;
  return {
    ...(totalTokens !== undefined ? { tokens: totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

const CODEX_SPEC: SandboxedCliBackendSpec<StoredConversation> = {
  component: "codex",
  command: "codex",
  cliLabel: "Codex CLI",
  backendLabel: "Codex CLI",
  historyLabel: "Codex",
  sessionNoun: "thread",
  disposedLabel: "Codex",
  activeRequestLabel: "Codex",
  exitLabel: "Codex",
  unsupportedPlatformMessage: "The Codex backend currently requires macOS Seatbelt sandboxing",
  helpArgs: ["exec", "--help"],
  env: codexProcessEnvironment,
  supportsSystemPrompt: codexSupportsSystemPrompt,
  isValidStored: (mapping) =>
    typeof mapping.threadId === "string" && Number.isFinite(mapping.lastActiveAt),
  sessionIdOf: (mapping) => mapping.threadId,
};

export class CodexBackend extends SandboxedCliBackend<StoredConversation> {
  constructor(workspace: string, options: CodexBackendOptions = {}) {
    super(workspace, options, CODEX_SPEC);
    this.preparePolicyFiles();
  }

  async run(request: AgentRequest, observer?: AgentRunObserver): Promise<string> {
    const existing = this.assertCanRun(request);
    const prompt = prepareCodexPrompt(
      request.prompt,
      request.attachments,
      this.systemPromptSupported ? undefined : this.options.instructions,
    );
    this.prepareRunEnvironment();

    let bridge: TurnCapabilityBridge | undefined;
    const turnFiles: string[] = [];
    let sandboxPath = this.sandboxPath;

    let threadId = existing?.threadId;
    let finalResponse = "";
    // Codex reports recoverable problems (for example an ignored malformed
    // config file) as `error` items in a turn that still succeeds, so an item
    // error only fails the request when no response arrives.
    let itemError: string | undefined;
    let turnError: string | undefined;
    const streamedCharsByItem = new Map<string, number>();
    try {
      if (hasTurnCapabilities(request, this.options.capabilities)) {
        bridge = await startTurnCapabilityBridge(
          this.workspace,
          request,
          this.options.capabilities,
          observer,
        );
      }
      if (bridge) {
        this.activeBridges.add(bridge);
        const turnId = randomUUID();
        sandboxPath = join(this.turnsDir, `${turnId}.sandbox.sb`);
        turnFiles.push(sandboxPath);
        writeVerifiedPolicyFile(
          sandboxPath,
          codexSandboxProfile(this.workspace, this.home, this.executable, {
            allowedLoopbackPort: bridge.port,
          }),
        );
      }

      const common = [
        "--json",
        ...(this.options.instructions && this.systemPromptSupported
          ? ["-c", `developer_instructions=${JSON.stringify(this.options.instructions)}`]
          : []),
        ...(bridge
          ? [
              "-c",
              `mcp_servers.${CAPABILITY_BRIDGE_SERVER_NAME}.url=${JSON.stringify(bridge.url)}`,
              "-c",
              `mcp_servers.${CAPABILITY_BRIDGE_SERVER_NAME}.bearer_token_env_var=${JSON.stringify(CAPABILITY_BRIDGE_TOKEN_ENV_VAR)}`,
              "-c",
              `mcp_servers.${CAPABILITY_BRIDGE_SERVER_NAME}.enabled=true`,
            ]
          : []),
        "-c",
        'shell_environment_policy.inherit="none"',
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
      ];
      const codexArguments = existing
        ? ["exec", "resume", ...common, "-c", 'sandbox_mode="read-only"', existing.threadId, "-"]
        : ["exec", ...common, "--sandbox", "read-only", "-"];

      const exit = await runSandboxedJsonl({
        profile: sandboxPath,
        executable: this.executable,
        arguments: codexArguments,
        cwd: this.workspace,
        env: codexProcessEnvironment(this.home, bridge ? { bridgeToken: bridge.token } : undefined),
        prompt,
        signal: request.signal,
        spawnProcess: this.spawnProcess,
        onSpawn: (process) => this.active.set(request.conversationId, { process }),
        malformedOutputError: () => new CodexOutputError("Codex emitted malformed JSONL output"),
        onEvent: (event) => {
          if (event.type === "thread.started" && typeof event.thread_id === "string") {
            threadId = event.thread_id;
            this.mappings.set(request.conversationId, {
              threadId,
              lastActiveAt: this.now(),
            });
            this.saveMappings();
          } else if (event.type === "item.started") {
            const item = event.item as Record<string, unknown> | undefined;
            if (item?.type === "command_execution") observer?.onToolUse("local");
            else if (
              item?.type === "web_search" ||
              (item?.type === "mcp_tool_call" &&
                !(bridge && item.server === CAPABILITY_BRIDGE_SERVER_NAME))
            )
              observer?.onToolUse("research");
          } else if (event.type === "item.updated") {
            const item = event.item as Record<string, unknown> | undefined;
            if (item?.type === "agent_message") {
              const key = typeof item.id === "string" ? item.id : "";
              if (typeof item.delta === "string" && item.delta.length > 0) {
                streamedCharsByItem.set(
                  key,
                  (streamedCharsByItem.get(key) ?? 0) + item.delta.length,
                );
                observer?.onOutput?.(item.delta.length);
              } else if (typeof item.text === "string") {
                const previous = streamedCharsByItem.get(key) ?? 0;
                const delta = Math.max(0, item.text.length - previous);
                if (delta > 0) {
                  streamedCharsByItem.set(key, item.text.length);
                  observer?.onOutput?.(delta);
                }
              }
            }
          } else if (event.type === "item.delta" || event.type === "agent_message.delta") {
            const item = event.item as Record<string, unknown> | undefined;
            const itemType =
              typeof event.item_type === "string"
                ? event.item_type
                : typeof item?.type === "string"
                  ? item.type
                  : undefined;
            if (
              event.type === "agent_message.delta" ||
              itemType === undefined ||
              itemType === "agent_message"
            ) {
              const deltaText =
                typeof event.delta === "string"
                  ? event.delta
                  : typeof item?.delta === "string"
                    ? item.delta
                    : undefined;
              if (deltaText && deltaText.length > 0) {
                const key =
                  typeof event.item_id === "string"
                    ? event.item_id
                    : typeof item?.id === "string"
                      ? item.id
                      : "";
                streamedCharsByItem.set(
                  key,
                  (streamedCharsByItem.get(key) ?? 0) + deltaText.length,
                );
                observer?.onOutput?.(deltaText.length);
              }
            }
          } else if (event.type === "item.completed") {
            const item = event.item as Record<string, unknown> | undefined;
            if (item?.type === "agent_message" && typeof item.text === "string") {
              const key = typeof item.id === "string" ? item.id : "";
              const streamed = streamedCharsByItem.get(key) ?? 0;
              streamedCharsByItem.delete(key);
              const remaining = Math.max(0, item.text.length - streamed);
              if (remaining > 0) observer?.onOutput?.(remaining);
              finalResponse = item.text.trim();
            } else if (item?.type === "error" && typeof item.message === "string") {
              itemError = item.message;
            }
          } else if (event.type === "turn.completed") {
            const usage = extractCodexUsage(event);
            if (usage) observer?.onUsage?.(usage);
          } else if (event.type === "turn.failed" || event.type === "error") {
            const error = event.error as Record<string, unknown> | undefined;
            turnError =
              (typeof error?.message === "string" && error.message) ||
              (typeof event.message === "string" && event.message) ||
              "Codex provider request failed";
          }
        },
      });
      this.assertCleanExit(exit, (message) => new CodexOutputError(message));
      if (turnError) throw new CodexProviderError();
      if (!threadId) throw new CodexOutputError("Codex did not report a thread ID");
      if (!finalResponse) {
        if (itemError) throw new CodexProviderError();
        throw new CodexOutputError("Codex did not return a final response");
      }
      this.mappings.set(request.conversationId, { threadId, lastActiveAt: this.now() });
      this.saveMappings();
      return finalResponse;
    } finally {
      if (bridge) {
        this.activeBridges.delete(bridge);
        bridge.close();
      }
      this.cleanupTurnFiles(turnFiles);
      this.active.delete(request.conversationId);
    }
  }

  protected preparePolicyFiles(): void {
    writeVerifiedPolicyFile(
      this.sandboxPath,
      codexSandboxProfile(this.workspace, this.home, this.executable),
    );
  }
}
