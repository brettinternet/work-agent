import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AgentBackend,
  AgentRequest,
  AgentRunObserver,
  ConversationSummary,
  SessionCommand,
} from "./agent.ts";
import type { CapabilityBridgeOptions, TurnCapabilityBridge } from "./capability-bridge.ts";
import { type SandboxedJsonlExit, terminateProcessTree } from "./cli-process.ts";
import type { AgentMode } from "./config.ts";
import { ConversationStore } from "./conversation-store.ts";
import { resolveBackendServiceDir } from "./seatbelt.ts";

const SANDBOX_PROFILE = "sandbox.sb";
const STORE_FILE = "conversations.json";

export interface CliBackendOptions {
  executable?: string;
  home?: string;
  serviceDir?: string;
  instructions?: string;
  capabilities?: CapabilityBridgeOptions;
  now?: () => number;
  spawnProcess?: typeof spawn;
  platform?: NodeJS.Platform;
  systemPromptSupported?: boolean;
}

export interface SandboxedCliBackendSpec<TStored extends { lastActiveAt: number }> {
  component: "codex" | "claude";
  command: string;
  cliLabel: string;
  backendLabel: string;
  historyLabel: string;
  sessionNoun: string;
  disposedLabel: string;
  activeRequestLabel: string;
  exitLabel: string;
  unsupportedPlatformMessage: string;
  helpArgs: readonly string[];
  env(home: string): NodeJS.ProcessEnv;
  supportsSystemPrompt(help: string): boolean;
  isValidStored(mapping: TStored): boolean;
  sessionIdOf(mapping: TStored): string;
}

export function defaultCliBackendHome(component: string, workspace: string): string {
  const key = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
  return join(homedir(), "Library", "Application Support", "SlackDeskBot", component, key);
}

export function findCliExecutable(command: string, cliLabel: string, configured?: string): string {
  const executable =
    configured ?? execFileSync("/usr/bin/which", [command], { encoding: "utf8" }).trim();
  if (!executable) throw new Error(`${cliLabel} is not installed or is not on PATH`);
  return realpathSync(executable);
}

export function detectCliSystemPromptSupport(
  executable: string,
  helpArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  supports: (help: string) => boolean,
): boolean {
  try {
    const help = execFileSync(executable, helpArgs, {
      encoding: "utf8",
      env,
      timeout: 10_000,
    });
    return supports(help);
  } catch {
    return false;
  }
}

export function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Shared lifecycle for macOS Seatbelt-confined CLI backends. */
export abstract class SandboxedCliBackend<TStored extends { lastActiveAt: number }>
  implements AgentBackend
{
  protected readonly executable: string;
  protected readonly home: string;
  protected readonly serviceDir: string;
  protected readonly mode: AgentMode;
  protected readonly sandboxPath: string;
  protected readonly turnsDir: string;
  protected readonly mappings = new Map<string, TStored>();
  protected readonly active = new Map<string, { process: ChildProcessWithoutNullStreams }>();
  protected readonly activeBridges = new Set<TurnCapabilityBridge>();
  protected readonly now: () => number;
  protected readonly spawnProcess: typeof spawn;
  protected readonly systemPromptSupported: boolean;
  private readonly store: ConversationStore<TStored>;
  protected disposed = false;

  constructor(
    protected readonly workspace: string,
    protected readonly options: CliBackendOptions,
    private readonly spec: SandboxedCliBackendSpec<TStored>,
    mode: AgentMode = "read-only",
  ) {
    if ((options.platform ?? process.platform) !== "darwin") {
      throw new Error(spec.unsupportedPlatformMessage);
    }
    this.executable = findCliExecutable(spec.command, spec.cliLabel, options.executable);
    this.home = resolve(options.home ?? defaultCliBackendHome(spec.component, workspace));
    this.serviceDir = resolveBackendServiceDir(this.home, workspace, options.serviceDir);
    this.mode = mode;
    this.store = new ConversationStore<TStored>(
      join(this.serviceDir, STORE_FILE),
      spec.isValidStored,
      undefined,
      { component: spec.component },
    );
    this.sandboxPath = join(this.serviceDir, SANDBOX_PROFILE);
    this.turnsDir = join(this.serviceDir, "turns");
    this.now = options.now ?? Date.now;
    this.spawnProcess = options.spawnProcess ?? spawn;
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    chmodSync(this.home, 0o700);
    mkdirSync(this.serviceDir, { recursive: true, mode: 0o700 });
    chmodSync(this.serviceDir, 0o700);
    this.systemPromptSupported =
      options.systemPromptSupported ??
      (!options.instructions ||
        detectCliSystemPromptSupport(
          this.executable,
          spec.helpArgs,
          spec.env(this.home),
          spec.supportsSystemPrompt,
        ));
    this.loadMappings();
  }

  abstract run(request: AgentRequest, observer?: AgentRunObserver): Promise<string>;
  protected abstract preparePolicyFiles(): void;

  hasConversation(conversationId: string): Promise<boolean> {
    return Promise.resolve(this.mappings.has(conversationId));
  }

  listConversations(): Promise<ConversationSummary[]> {
    return Promise.resolve(
      [...this.mappings.entries()]
        .map(([conversationId, mapping]) => ({
          conversationId,
          sessionId: this.spec.sessionIdOf(mapping),
          state: this.active.has(conversationId) ? ("running" as const) : ("inactive" as const),
          lastActiveAt: mapping.lastActiveAt,
        }))
        .sort((left, right) => right.lastActiveAt - left.lastActiveAt),
    );
  }

  sessionCommand(conversationId: string, command: SessionCommand): Promise<string> {
    if (command === "reset") {
      if (this.active.has(conversationId)) {
        return Promise.resolve("Cannot reset while a request is running. Cancel it first.");
      }
      const previous = this.mappings.get(conversationId);
      if (!previous) return Promise.resolve("No session exists for this conversation.");
      this.mappings.delete(conversationId);
      this.saveMappings();
      return Promise.resolve(
        `Session reset. Previous ${this.spec.historyLabel} history was retained; previous ${this.spec.sessionNoun}: ${this.spec.sessionIdOf(previous).slice(0, 8)}.`,
      );
    }
    const mapping = this.mappings.get(conversationId);
    if (!mapping) return Promise.resolve("No session exists for this conversation.");
    return Promise.resolve(
      [
        `Session: ${this.spec.sessionIdOf(mapping).slice(0, 8)}`,
        `State: ${this.active.has(conversationId) ? "running" : "inactive"}`,
        `Backend: ${this.spec.backendLabel}`,
        `Mode: ${this.mode}`,
        `Last active: ${new Date(mapping.lastActiveAt).toISOString()}`,
        "Persisted: yes",
      ].join("\n"),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const bridge of this.activeBridges) {
      bridge.close();
    }
    this.activeBridges.clear();
    for (const { process } of this.active.values()) {
      terminateProcessTree(process);
    }
  }

  protected assertCanRun(request: AgentRequest): TStored | undefined {
    if (this.disposed) throw new Error(`${this.spec.disposedLabel} backend is disposed`);
    if (this.active.has(request.conversationId)) {
      throw new Error(
        `A ${this.spec.activeRequestLabel} request is already active for this conversation`,
      );
    }
    request.signal?.throwIfAborted();
    return this.mappings.get(request.conversationId);
  }

  protected prepareRunEnvironment(): void {
    mkdirSync(join(this.home, "tmp"), { recursive: true, mode: 0o700 });
    this.preparePolicyFiles();
  }

  protected cleanupTurnFiles(paths: readonly string[]): void {
    for (const path of paths) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Best-effort cleanup of ephemeral per-turn policy files.
      }
    }
  }

  protected assertCleanExit(
    exit: SandboxedJsonlExit,
    outputError: (message: string) => Error,
  ): void {
    if (exit.stdinFailure) {
      throw outputError(
        `${this.spec.exitLabel} did not accept the prompt: ${exit.stdinFailure.message}`,
      );
    }
    if (exit.code !== 0) {
      throw outputError(
        `${this.spec.exitLabel} exited unsuccessfully${exit.code == null ? "" : ` (code ${exit.code})`}` +
          (exit.stderrTail ? `: ${exit.stderrTail}` : ""),
      );
    }
  }

  protected loadMappings(): void {
    for (const [conversationId, mapping] of this.store.load()) {
      this.mappings.set(conversationId, mapping);
    }
  }

  protected saveMappings(): void {
    this.store.save(this.mappings);
  }
}
