import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentAttachment, AgentRequest, AgentRunObserver, ToolUseKind } from "./agent.ts";
import { prepareTextPrompt } from "./agent-prompt.ts";
import {
  hasTurnCapabilities,
  isClaudeBridgedToolName,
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
import type { AgentMode } from "./config.ts";
import { seatbeltProfile, writeVerifiedPolicyFile } from "./seatbelt.ts";
import { claudeSensitiveReadPermissions } from "./sensitive-paths.ts";

const SETTINGS_FILE = "settings.json";

interface StoredConversation {
  sessionId: string;
  lastActiveAt: number;
}

export interface ClaudeBackendOptions extends CliBackendOptions {
  mode?: AgentMode;
}

export class ClaudeCapabilityError extends Error {}
export class ClaudeOutputError extends Error {}
export class ClaudeProviderError extends Error {
  constructor() {
    super("The Claude provider request failed");
  }
}

/**
 * Claude Code keeps interrupt sockets and lock state under fixed `/tmp` paths,
 * so those two directories are writable in addition to the backend home.
 */
function claudeRuntimePaths(): string[] {
  const uid = process.getuid?.() ?? 0;
  return [`/private/tmp/claude-${uid}`, "/private/tmp/cc-socks"];
}

/** Independent Seatbelt boundary for Claude and every tool process it starts. */
export function claudeSandboxProfile(
  workspace: string,
  claudeHome: string,
  executable: string,
  mode: AgentMode = "read-only",
  settingsPath?: string,
  bridgeOptions?: {
    extraReadFiles?: readonly string[];
    allowedLoopbackPort?: number;
  },
): string {
  const runtimePaths = claudeRuntimePaths();
  const extraReadFiles = [
    ...(settingsPath ? [settingsPath] : []),
    ...(bridgeOptions?.extraReadFiles ?? []),
  ];
  return seatbeltProfile({
    workspace,
    home: claudeHome,
    executable,
    allowWorkspaceWrite: mode === "read-write",
    extraWritePaths: runtimePaths,
    extraReadFiles: extraReadFiles.length > 0 ? extraReadFiles : undefined,
    extraUnixSocketPaths: runtimePaths,
    allowedLoopbackPort: bridgeOptions?.allowedLoopbackPort,
  });
}

export function prepareClaudePrompt(
  prompt: string,
  attachments: readonly AgentAttachment[] = [],
  instructions?: string,
): string {
  if (attachments.some((attachment) => attachment.kind === "image")) {
    throw new ClaudeCapabilityError(
      "The Claude backend does not support image attachments without writing them to disk.",
    );
  }
  return prepareTextPrompt([instructions, prompt], attachments, "Respond to the Slack message.");
}

export function defaultClaudeHome(workspace: string): string {
  return defaultCliBackendHome("claude", workspace);
}

export function claudeProcessEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    CLAUDE_CONFIG_DIR: home,
    HOME: home,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    PATH: process.env.PATH,
    TMPDIR: join(home, "tmp"),
  };
}

export function claudeSupportsSystemPrompt(help: string): boolean {
  return help.includes("--append-system-prompt");
}

export function claudeSupportsMcpBridge(help: string): boolean {
  return help.includes("--mcp-config") && help.includes("--strict-mcp-config");
}

function extractClaudeTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const record = usage as Record<string, unknown>;
  const total =
    (finitePositive(record.input_tokens) ?? 0) +
    (finitePositive(record.output_tokens) ?? 0) +
    (finitePositive(record.cache_creation_input_tokens) ?? 0) +
    (finitePositive(record.cache_read_input_tokens) ?? 0);
  return total > 0 ? total : undefined;
}

function claudeTools(mode: AgentMode): string[] {
  return mode === "read-write"
    ? ["Read", "Glob", "Grep", "Edit", "Write"]
    : ["Read", "Glob", "Grep"];
}

/** Web and MCP tools are denied by settings, but still count as research if one runs. */
function claudeToolKind(name: unknown): ToolUseKind {
  return typeof name === "string" && (name.startsWith("Web") || name.startsWith("mcp__"))
    ? "research"
    : "local";
}

function claudeSettings(mode: AgentMode, extraAllowedTools: readonly string[] = []): string {
  const tools = [...claudeTools(mode), ...extraAllowedTools];
  return `${JSON.stringify(
    {
      permissions: {
        deny: [
          "Bash",
          "WebFetch",
          "WebSearch",
          "NotebookEdit",
          ...claudeSensitiveReadPermissions(),
        ],
        allow: tools,
      },
    },
    null,
    2,
  )}\n`;
}

const CLAUDE_SPEC: SandboxedCliBackendSpec<StoredConversation> = {
  component: "claude",
  command: "claude",
  cliLabel: "Claude Code CLI",
  backendLabel: "Claude Code CLI",
  historyLabel: "Claude",
  sessionNoun: "session",
  disposedLabel: "Claude",
  activeRequestLabel: "Claude",
  exitLabel: "Claude Code",
  unsupportedPlatformMessage:
    "The Claude Code backend currently requires macOS Seatbelt sandboxing",
  helpArgs: ["--help"],
  env: claudeProcessEnvironment,
  supportsSystemPrompt: claudeSupportsSystemPrompt,
  isValidStored: (mapping) =>
    typeof mapping.sessionId === "string" && Number.isFinite(mapping.lastActiveAt),
  sessionIdOf: (mapping) => mapping.sessionId,
};

export class ClaudeBackend extends SandboxedCliBackend<StoredConversation> {
  private readonly settingsPath: string;

  constructor(workspace: string, options: ClaudeBackendOptions = {}) {
    super(workspace, options, CLAUDE_SPEC, options.mode ?? "read-only");
    this.settingsPath = join(this.serviceDir, SETTINGS_FILE);
    this.preparePolicyFiles();
  }

  async run(request: AgentRequest, observer?: AgentRunObserver): Promise<string> {
    const existing = this.assertCanRun(request);
    const prompt = prepareClaudePrompt(
      request.prompt,
      request.attachments,
      this.systemPromptSupported ? undefined : this.options.instructions,
    );
    const generatedSessionId = existing?.sessionId ?? randomUUID();
    this.prepareRunEnvironment();

    let bridge: TurnCapabilityBridge | undefined;
    const turnFiles: string[] = [];
    let settingsPath = this.settingsPath;
    let sandboxPath = this.sandboxPath;
    let mcpConfigPath: string | undefined;

    let sessionId: string | undefined = existing?.sessionId;
    let finalResponse = "";
    let providerError = false;
    let streamedTextChars = 0;
    let reportedTokens = 0;
    let reportedCostUsd = 0;
    const reportedMessageTokens = new Map<string, number>();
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
        settingsPath = join(this.turnsDir, `${turnId}.settings.json`);
        mcpConfigPath = join(this.turnsDir, `${turnId}.mcp.json`);
        sandboxPath = join(this.turnsDir, `${turnId}.sandbox.sb`);
        turnFiles.push(settingsPath, mcpConfigPath, sandboxPath);
        writeVerifiedPolicyFile(settingsPath, claudeSettings(this.mode, bridge.claudeAllowedTools));
        writeVerifiedPolicyFile(mcpConfigPath, bridge.mcpConfigJson());
        writeVerifiedPolicyFile(
          sandboxPath,
          claudeSandboxProfile(
            this.workspace,
            this.home,
            this.executable,
            this.mode,
            settingsPath,
            {
              extraReadFiles: [mcpConfigPath],
              allowedLoopbackPort: bridge.port,
            },
          ),
        );
      }
      const claudeArguments = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode",
        "dontAsk",
        "--restricted",
        "--strict-mcp-config",
        ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
        "--disable-slash-commands",
        "--settings",
        settingsPath,
        "--tools",
        claudeTools(this.mode).join(","),
        ...(this.options.instructions && this.systemPromptSupported
          ? ["--append-system-prompt", this.options.instructions]
          : []),
        ...(existing ? ["--resume", existing.sessionId] : ["--session-id", generatedSessionId]),
      ];

      const exit = await runSandboxedJsonl({
        profile: sandboxPath,
        executable: this.executable,
        arguments: claudeArguments,
        cwd: this.workspace,
        env: claudeProcessEnvironment(this.home),
        prompt,
        signal: request.signal,
        spawnProcess: this.spawnProcess,
        onSpawn: (process) => this.active.set(request.conversationId, { process }),
        malformedOutputError: () =>
          new ClaudeOutputError("Claude Code emitted malformed JSONL output"),
        onEvent: (event) => {
          if (typeof event.session_id === "string") sessionId = event.session_id;
          if (event.type === "stream_event") {
            const streamEvent = event.event as Record<string, unknown> | undefined;
            if (streamEvent?.type === "content_block_delta") {
              const delta = streamEvent.delta as Record<string, unknown> | undefined;
              if (
                delta?.type === "text_delta" &&
                typeof delta.text === "string" &&
                delta.text.length > 0
              ) {
                streamedTextChars += delta.text.length;
                observer?.onOutput?.(delta.text.length);
              }
            }
          } else if (event.type === "assistant") {
            const message = event.message as Record<string, unknown> | undefined;
            const content = Array.isArray(message?.content) ? message.content : [];
            let messageTextChars = 0;
            for (const block of content) {
              if (!block || typeof block !== "object") continue;
              const { type, name, text } = block as Record<string, unknown>;
              if (type === "tool_use" && !(bridge && isClaudeBridgedToolName(name))) {
                observer?.onToolUse(claudeToolKind(name));
              }
              if (type === "text" && typeof text === "string") {
                messageTextChars += text.length;
                finalResponse = text.trim();
              }
            }
            const unstreamedChars = Math.max(0, messageTextChars - streamedTextChars);
            streamedTextChars = 0;
            if (unstreamedChars > 0) observer?.onOutput?.(unstreamedChars);

            const stepTokens = extractClaudeTokens(message?.usage);
            if (stepTokens !== undefined) {
              if (typeof message?.id === "string") {
                const previous = reportedMessageTokens.get(message.id) ?? 0;
                const deltaTokens = Math.max(0, stepTokens - previous);
                if (deltaTokens > 0) {
                  reportedMessageTokens.set(message.id, previous + deltaTokens);
                  reportedTokens += deltaTokens;
                  observer?.onUsage?.({ tokens: deltaTokens });
                }
              } else {
                reportedTokens += stepTokens;
                observer?.onUsage?.({ tokens: stepTokens });
              }
            }
          } else if (event.type === "result") {
            if (
              event.is_error === true ||
              (typeof event.subtype === "string" && event.subtype !== "success")
            )
              providerError = true;
            if (typeof event.result === "string" && !providerError)
              finalResponse = event.result.trim();

            const totalTokens = extractClaudeTokens(event.usage);
            const deltaTokens =
              totalTokens !== undefined ? Math.max(0, totalTokens - reportedTokens) : 0;
            const totalCostUsd =
              finitePositive(event.total_cost_usd) ?? finitePositive(event.cost_usd);
            const deltaCostUsd =
              totalCostUsd !== undefined ? Math.max(0, totalCostUsd - reportedCostUsd) : 0;
            if (deltaTokens > 0 || deltaCostUsd > 0) {
              reportedTokens += deltaTokens;
              reportedCostUsd += deltaCostUsd;
              observer?.onUsage?.({
                ...(deltaTokens > 0 ? { tokens: deltaTokens } : {}),
                ...(deltaCostUsd > 0 ? { costUsd: deltaCostUsd } : {}),
              });
            }
          }
        },
      });
      this.assertCleanExit(exit, (message) => new ClaudeOutputError(message));
      if (providerError) throw new ClaudeProviderError();
      if (!sessionId) throw new ClaudeOutputError("Claude Code did not report a session ID");
      if (!finalResponse)
        throw new ClaudeOutputError("Claude Code did not return a final response");
      this.mappings.set(request.conversationId, { sessionId, lastActiveAt: this.now() });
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
    writeVerifiedPolicyFile(this.settingsPath, claudeSettings(this.mode));
    writeVerifiedPolicyFile(
      this.sandboxPath,
      claudeSandboxProfile(
        this.workspace,
        this.home,
        this.executable,
        this.mode,
        this.settingsPath,
      ),
    );
  }
}
