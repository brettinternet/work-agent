import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  type AgentBudgetExceededError,
  QueuedAgentBackend,
  type ToolUseKind,
  type TurnUsage,
} from "../src/agent.ts";
import {
  ClaudeBackend,
  ClaudeCapabilityError,
  ClaudeOutputError,
  ClaudeProviderError,
  claudeSandboxProfile,
  prepareClaudePrompt,
} from "../src/claude-backend.ts";
import { backendServiceDir } from "../src/seatbelt.ts";

interface FakeRun {
  events: string[];
  code?: number;
  wait?: boolean;
  /** Writes events but keeps the process running until it is killed. */
  hold?: boolean;
  stderr?: string;
  /** Destroys stdin before the prompt is written, reproducing an EPIPE. */
  stdinEpipe?: boolean;
}
function fakeSpawner(runs: FakeRun[], calls: string[][], inputs?: string[]) {
  return ((command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    const run = runs.shift();
    if (!run) throw new Error("Unexpected spawn");
    calls.push([command, ...args]);
    expect(options.env?.ANTHROPIC_API_KEY).toBeUndefined();
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    if (inputs) {
      let input = "";
      child.stdin.on("data", (chunk) => (input += String(chunk)));
      child.stdin.on("finish", () => inputs.push(input));
    }
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit("close", null, "SIGTERM");
      });
      return true;
    };
    if (run.stdinEpipe) {
      child.stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      queueMicrotask(() => {
        child.stdout.end();
        child.stderr.write(run.stderr ?? "");
        child.stderr.end();
        child.emit("close", run.code ?? 1, null);
      });
    }
    child.stdin.once("finish", () => {
      if (run.wait) return;
      queueMicrotask(() => {
        for (const event of run.events) child.stdout.write(`${event}\n`);
        if (run.hold) return;
        if (run.stderr) child.stderr.write(run.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", run.code ?? 0, null);
      });
    });
    return child;
  }) as never;
}
function backend(
  runs: FakeRun[],
  calls: string[][],
  mode: "read-only" | "read-write" = "read-only",
  instructions?: string,
  inputs?: string[],
) {
  const root = mkdtempSync(join(tmpdir(), "work-agent-claude-"));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  writeFileSync(join(workspace, "visible.txt"), "visible");
  return {
    root,
    backend: new ClaudeBackend(workspace, {
      executable: "/usr/bin/true",
      home,
      mode,
      instructions,
      systemPromptSupported: true,
      platform: "darwin",
      spawnProcess: fakeSpawner(runs, calls, inputs),
    }),
    workspace,
    home,
  };
}
const success = (id: string, result: string): FakeRun => ({
  events: [
    JSON.stringify({ type: "system", subtype: "init", session_id: id }),
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Read", input: { file_path: "visible.txt" } }],
      },
    }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: id }),
  ],
});

describe("Claude input and policy", () => {
  test("inlines text and rejects images", () => {
    expect(
      prepareClaudePrompt(
        "Review",
        [{ kind: "text", name: "a.txt", mediaType: "text/plain", text: "hello" }],
        "Be brief",
      ),
    ).toContain('<slack-file name="a.txt" media-type="text/plain">\nhello');
    expect(() =>
      prepareClaudePrompt("Review", [
        { kind: "image", name: "a.png", mediaType: "image/png", data: "x" },
      ]),
    ).toThrow(ClaudeCapabilityError);
  });
  test("passes instructions as a system prompt argument, not prompt input", async () => {
    const calls: string[][] = [];
    const inputs: string[] = [];
    const item = backend(
      [success("session-123", "done")],
      calls,
      "read-only",
      "Be concise.",
      inputs,
    );
    try {
      await item.backend.run({ conversationId: "C1", requesterId: "U1", prompt: "hello" });
      const argument = calls[0]?.indexOf("--append-system-prompt") ?? -1;
      expect(calls[0]?.[argument + 1]).toBe("Be concise.");
      expect(inputs).toEqual(["hello"]);
    } finally {
      item.backend.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });

  test("grants Claude's fixed runtime directories write access without widening the workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-claude-profile-"));
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    mkdirSync(workspace);
    mkdirSync(home);
    try {
      const readOnly = claudeSandboxProfile(workspace, home, "/usr/bin/true", "read-only");
      const readWrite = claudeSandboxProfile(workspace, home, "/usr/bin/true", "read-write");
      const uid = process.getuid?.() ?? 0;
      expect(readOnly).toContain(`(allow file-write* (subpath "/private/tmp/claude-${uid}"))`);
      expect(readOnly).toContain('(allow file-write* (subpath "/private/tmp/cc-socks"))');
      expect(readOnly).not.toContain(
        `allow file-write* (subpath ${JSON.stringify(realpathSync(workspace))})`,
      );
      expect(readWrite).toContain(
        `allow file-write* (subpath ${JSON.stringify(realpathSync(workspace))})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Claude sessions and stream output", () => {
  test("persists and resumes exact session, reports tool use and mode arguments", async () => {
    const calls: string[][] = [];
    const first = backend([success("session-123", "first")], calls, "read-write");
    try {
      let tools = 0;
      expect(
        await first.backend.run(
          { conversationId: "C1", requesterId: "U1", prompt: "hello" },
          { onToolUse: () => tools++ },
        ),
      ).toBe("first");
      expect(tools).toBe(1);
      const serviceDir = backendServiceDir(first.home);
      expect(readFileSync(join(serviceDir, "conversations.json"), "utf8")).toContain("session-123");
      expect(existsSync(join(first.home, "conversations.json"))).toBe(false);
      expect(existsSync(join(first.home, "sandbox.sb"))).toBe(false);
      expect(existsSync(join(first.home, "settings.json"))).toBe(false);
      expect(calls[0]).toContain(join(serviceDir, "sandbox.sb"));
      expect(calls[0]).toContain(join(serviceDir, "settings.json"));
      first.backend.dispose();
      const resumed = new ClaudeBackend(first.workspace, {
        executable: "/usr/bin/true",
        home: first.home,
        mode: "read-write",
        platform: "darwin",
        spawnProcess: fakeSpawner([success("session-123", "second")], calls),
      });
      expect(
        await resumed.run({ conversationId: "C1", requesterId: "U1", prompt: "continue" }),
      ).toBe("second");
      expect(calls[0]).toContain("--session-id");
      expect(calls[0]).toContain("--tools");
      expect(calls[0]).toContain("Read,Glob,Grep,Edit,Write");
      expect(calls[0]).toContain("--restricted");
      expect(calls[0]).toContain("--disable-slash-commands");
      expect(calls[0]).not.toContain("hello");
      expect(calls.at(-1)).toContain("--resume");
      expect(calls.at(-1)).toContain("session-123");
      expect(calls.at(-1)).not.toContain("Bash");
      resumed.dispose();
    } finally {
      rmSync(first.root, { recursive: true, force: true });
    }
  });
  test("rejects provider, malformed, and nonzero output without persisting failures", async () => {
    for (const [run, error] of [
      [
        {
          events: [
            JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "bad" }),
          ],
        },
        ClaudeProviderError,
      ],
      [{ events: ["not-json"] }, ClaudeOutputError],
      [{ events: [], code: 2 }, ClaudeOutputError],
    ] as Array<[FakeRun, new (...args: never[]) => Error]>) {
      const calls: string[][] = [];
      const item = backend([run], calls);
      try {
        await expect(
          item.backend.run({ conversationId: "C", requesterId: "U", prompt: "x" }),
        ).rejects.toBeInstanceOf(error);
        expect(await item.backend.hasConversation("C")).toBe(false);
      } finally {
        item.backend.dispose();
        rmSync(item.root, { recursive: true, force: true });
      }
    }
  });
  test("reports stdin failures and stderr instead of crashing the service", async () => {
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", capture);
    process.on("uncaughtException", capture);
    const epipe = backend([{ events: [], stdinEpipe: true, code: 1 }], []);
    try {
      await expect(
        epipe.backend.run({ conversationId: "C", requesterId: "U", prompt: "x" }),
      ).rejects.toThrow(/did not accept the prompt|EPIPE/);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", capture);
      process.off("uncaughtException", capture);
      epipe.backend.dispose();
      rmSync(epipe.root, { recursive: true, force: true });
    }

    const failing = backend([{ events: [], code: 3, stderr: "boom: bad flag" }], []);
    try {
      await expect(
        failing.backend.run({ conversationId: "C", requesterId: "U", prompt: "x" }),
      ).rejects.toThrow("boom: bad flag");
    } finally {
      failing.backend.dispose();
      rmSync(failing.root, { recursive: true, force: true });
    }
  });

  test("regenerates policy files outside home before each run", async () => {
    const calls: string[][] = [];
    const item = backend([success("session-1", "first"), success("session-1", "second")], calls);
    const serviceDir = backendServiceDir(item.home);
    const sandboxPath = join(serviceDir, "sandbox.sb");
    const settingsPath = join(serviceDir, "settings.json");
    try {
      const expectedSandbox = readFileSync(sandboxPath, "utf8");
      const expectedSettings = readFileSync(settingsPath, "utf8");
      writeFileSync(sandboxPath, "(version 1)\n(allow default)\n");
      writeFileSync(settingsPath, '{"permissions":{"allow":["Bash"]}}\n');
      await item.backend.run({ conversationId: "C1", requesterId: "U1", prompt: "first" });
      expect(readFileSync(sandboxPath, "utf8")).toBe(expectedSandbox);
      expect(readFileSync(settingsPath, "utf8")).toBe(expectedSettings);
    } finally {
      item.backend.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });

  test("starts with an empty mapping when the store is corrupt", async () => {
    const item = backend([success("session-new", "fresh")], []);
    try {
      writeFileSync(
        join(backendServiceDir(item.home), "conversations.json"),
        '{"version":1,"conversations":{"C1"',
      );
      const restarted = new ClaudeBackend(item.workspace, {
        executable: "/usr/bin/true",
        home: item.home,
        platform: "darwin",
        spawnProcess: fakeSpawner([success("session-new", "fresh")], []),
      });
      expect(await restarted.hasConversation("C1")).toBe(false);
      expect(await restarted.run({ conversationId: "C1", requesterId: "U", prompt: "x" })).toBe(
        "fresh",
      );
      restarted.dispose();
    } finally {
      item.backend.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });

  test("cancels and disposes active processes", async () => {
    const item = backend([{ events: [], wait: true }], []);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    try {
      const pending = item.backend.run({
        conversationId: "C",
        requesterId: "U",
        prompt: "wait",
        signal: controller.signal,
      });
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    } finally {
      item.backend.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });

  test("dispose terminates both the active child and its spawned descendants", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-claude-tree-"));
    const workspace = join(root, "workspace");
    const home = join(root, "home");
    mkdirSync(workspace);
    mkdirSync(home);
    const pidFile = join(root, "descendant.pid");
    let descendantPid: number | undefined;
    const claude = new ClaudeBackend(workspace, {
      executable: "/usr/bin/true",
      home,
      platform: "darwin",
      systemPromptSupported: true,
      spawnProcess: ((_command, _args, options) =>
        spawn("/bin/sh", ["-c", '/bin/sleep 30 & echo $! > "$1"; wait', "--", pidFile], {
          cwd: root,
          stdio: ["pipe", "pipe", "pipe"],
          detached: options?.detached,
        })) as typeof spawn,
    });
    try {
      const pending = claude.run({
        conversationId: "C-tree",
        requesterId: "U-tree",
        prompt: "wait",
      });
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          const parsed = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
          if (Number.isSafeInteger(parsed) && parsed > 0) {
            descendantPid = parsed;
            break;
          }
        } catch {}
        await Bun.sleep(10);
      }
      expect(descendantPid).toBeGreaterThan(0);
      claude.dispose();
      await expect(pending).rejects.toThrow();

      let dead = false;
      const exitDeadline = Date.now() + 2_000;
      while (Date.now() < exitDeadline) {
        try {
          process.kill(descendantPid!, 0);
          await Bun.sleep(10);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            dead = true;
            break;
          }
        }
      }
      expect(dead).toBe(true);
    } finally {
      if (descendantPid) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {}
      }
      claude.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports tool kinds and output, and a queue budget stops the running process", async () => {
    const assistant = (content: object[]) =>
      JSON.stringify({ type: "assistant", session_id: "session-budget", message: { content } });
    const item = backend(
      [
        {
          events: [
            assistant([
              { type: "tool_use", name: "Read" },
              { type: "text", text: "abcd" },
            ]),
            assistant([{ type: "tool_use", name: "WebSearch" }]),
            assistant([{ type: "tool_use", name: "mcp__linear__get_issue" }]),
          ],
          hold: true,
        },
      ],
      [],
    );
    const kinds: Array<ToolUseKind | undefined> = [];
    let output = 0;
    const queued = new QueuedAgentBackend(item.backend, {
      timeoutMs: 10_000,
      queueWaitMs: 10_000,
      maxQueuedPerConversation: 1,
      maxConcurrentConversations: 1,
      maxGlobalQueue: 1,
      maxPendingPerRequester: 1,
      rateLimitBurst: 5,
      rateLimitRefillMs: 60_000,
    });
    try {
      const error = await queued
        .run(
          {
            conversationId: "C",
            requesterId: "U",
            prompt: "research",
            budget: {
              maxToolCalls: 10,
              maxResearchCalls: 1,
              maxOutputCharacters: 1_000,
              wallTimeMs: 10_000,
            },
          },
          {
            onToolUse: (kind) => kinds.push(kind),
            onOutput: (characters) => (output += characters),
          },
        )
        .catch((caught: unknown) => caught);
      expect((error as AgentBudgetExceededError).reason).toBe("research_budget");
      expect(kinds).toEqual(["local", "research", "research"]);
      expect(output).toBe(4);
      for (let attempt = 0; attempt < 50 && queued.snapshot().active > 0; attempt++)
        await Bun.sleep(5);
      expect(queued.snapshot().active).toBe(0);
      queued.admit("U").release();
    } finally {
      queued.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });

  test("streams incremental text deltas so output_budget aborts mid-response", async () => {
    const calls: string[][] = [];
    const delta = (text: string) =>
      JSON.stringify({
        type: "stream_event",
        session_id: "session-stream",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        },
      });
    const item = backend(
      [
        {
          events: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "session-stream" }),
            delta("hello "),
            delta("world!"),
          ],
          hold: true,
        },
      ],
      calls,
    );
    let output = 0;
    const queued = new QueuedAgentBackend(item.backend, {
      timeoutMs: 10_000,
      queueWaitMs: 10_000,
      maxQueuedPerConversation: 1,
      maxConcurrentConversations: 1,
      maxGlobalQueue: 1,
      maxPendingPerRequester: 1,
      rateLimitBurst: 5,
      rateLimitRefillMs: 60_000,
    });
    try {
      const error = await queued
        .run(
          {
            conversationId: "C-stream",
            requesterId: "U-stream",
            prompt: "stream",
            budget: {
              maxToolCalls: 10,
              maxResearchCalls: 10,
              maxOutputCharacters: 10,
              wallTimeMs: 10_000,
            },
          },
          {
            onToolUse: () => {},
            onOutput: (characters) => (output += characters),
          },
        )
        .catch((caught: unknown) => caught);
      expect(calls[0]).toContain("--include-partial-messages");
      expect((error as AgentBudgetExceededError).reason).toBe("output_budget");
      expect(output).toBe(12);
    } finally {
      queued.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });

  test("deduplicates streamed output and reports token and optional cost usage", async () => {
    const item = backend(
      [
        {
          events: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "session-usage" }),
            JSON.stringify({
              type: "stream_event",
              event: {
                type: "content_block_delta",
                delta: { type: "text_delta", text: "abc" },
              },
            }),
            JSON.stringify({
              type: "stream_event",
              event: {
                type: "content_block_delta",
                delta: { type: "text_delta", text: "de" },
              },
            }),
            JSON.stringify({
              type: "assistant",
              message: {
                id: "msg_1",
                content: [{ type: "text", text: "abcde" }],
                usage: {
                  input_tokens: 100,
                  cache_read_input_tokens: 20,
                  output_tokens: 10,
                },
              },
            }),
            // Repeated assistant event for the same message ID must not double-count tokens.
            JSON.stringify({
              type: "assistant",
              message: {
                id: "msg_1",
                content: [{ type: "tool_use", name: "Read" }],
                usage: {
                  input_tokens: 100,
                  cache_read_input_tokens: 20,
                  output_tokens: 10,
                },
              },
            }),
            JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              result: "abcde",
              session_id: "session-usage",
              total_cost_usd: 0.042,
              usage: {
                input_tokens: 100,
                cache_read_input_tokens: 20,
                output_tokens: 15,
              },
            }),
          ],
        },
        {
          events: [
            JSON.stringify({ type: "system", subtype: "init", session_id: "session-usage" }),
            JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              result: "no cost",
              session_id: "session-usage",
              usage: { input_tokens: 40, output_tokens: 10 },
            }),
          ],
        },
      ],
      [],
    );
    const usages: TurnUsage[] = [];
    let output = 0;
    try {
      expect(
        await item.backend.run(
          { conversationId: "C-u", requesterId: "U-u", prompt: "one" },
          {
            onToolUse: () => {},
            onOutput: (characters) => (output += characters),
            onUsage: (usage) => usages.push(usage),
          },
        ),
      ).toBe("abcde");
      expect(output).toBe(5);
      expect(usages).toEqual([{ tokens: 130 }, { tokens: 5, costUsd: 0.042 }]);

      usages.length = 0;
      expect(
        await item.backend.run(
          { conversationId: "C-u", requesterId: "U-u", prompt: "two" },
          {
            onToolUse: () => {},
            onUsage: (usage) => usages.push(usage),
          },
        ),
      ).toBe("no cost");
      expect(usages).toEqual([{ tokens: 50 }]);
    } finally {
      item.backend.dispose();
      rmSync(item.root, { recursive: true, force: true });
    }
  });
});
