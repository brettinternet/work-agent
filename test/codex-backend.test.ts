import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  CodexBackend,
  CodexCapabilityError,
  CodexOutputError,
  CodexProviderError,
  prepareCodexPrompt,
} from "../src/codex-backend.ts";
import { backendServiceDir } from "../src/seatbelt.ts";

interface FakeRun {
  events: string[];
  code?: number;
  stderr?: string;
  wait?: boolean;
  /** Writes events but keeps the process running until it is killed. */
  hold?: boolean;
  exitBeforeEvents?: boolean;
  /** Destroys stdin before the prompt is written, reproducing an EPIPE. */
  stdinEpipe?: boolean;
}

function fakeSpawner(runs: FakeRun[], calls: string[][], inputs?: string[]) {
  return ((command: string, args: readonly string[]) => {
    const run = runs.shift();
    if (!run) throw new Error("Unexpected spawn");
    calls.push([command, ...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: (signal?: string) => boolean;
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
        child.emit("exit", null, "SIGTERM");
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
        if (run.exitBeforeEvents) child.emit("exit", run.code ?? 0, null);
        for (const event of run.events) child.stdout.write(`${event}\n`);
        if (run.hold) return;
        if (run.stderr) child.stderr.write(run.stderr);
        child.stdout.end();
        child.stderr.end();
        if (!run.exitBeforeEvents) child.emit("exit", run.code ?? 0, null);
        child.emit("close", run.code ?? 0, null);
      });
    });
    return child;
  }) as never;
}

function temporaryBackend(
  runs: FakeRun[],
  calls: string[][],
  now = () => 1234,
  instructions?: string,
  inputs?: string[],
) {
  const home = mkdtempSync(join(tmpdir(), "work-agent-codex-home-"));
  const backend = new CodexBackend(process.cwd(), {
    executable: "/usr/bin/true",
    home,
    platform: "darwin",
    now,
    instructions,
    systemPromptSupported: true,
    spawnProcess: fakeSpawner(runs, calls, inputs),
  });
  return { backend, home };
}

const success = (threadId: string, text: string): FakeRun => ({
  events: [
    JSON.stringify({ type: "thread.started", thread_id: threadId }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text },
    }),
    JSON.stringify({ type: "turn.completed" }),
  ],
});

describe("Codex input", () => {
  test("inlines text attachments and instructions", () => {
    expect(
      prepareCodexPrompt(
        "Review it",
        [{ kind: "text", name: "notes.md", mediaType: "text/markdown", text: "# Notes" }],
        "Be concise.",
      ),
    ).toBe(
      'Be concise.\n\nReview it\n\n<slack-file name="notes.md" media-type="text/markdown">\n# Notes\n</slack-file>',
    );
  });

  test("passes instructions as developer configuration, not prompt input", async () => {
    const calls: string[][] = [];
    const inputs: string[] = [];
    const { backend, home } = temporaryBackend(
      [success("thread-123", "done")],
      calls,
      undefined,
      "Be concise.",
      inputs,
    );
    try {
      await backend.run({ conversationId: "C1", requesterId: "U1", prompt: "hello" });
      expect(calls[0]).toContain('developer_instructions="Be concise."');
      expect(inputs).toEqual(["hello"]);
    } finally {
      backend.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects images instead of writing them to disk", () => {
    expect(() =>
      prepareCodexPrompt("Review", [
        { kind: "image", name: "screen.png", mediaType: "image/png", data: "cG5n" },
      ]),
    ).toThrow(CodexCapabilityError);
  });
});

describe("Codex sessions", () => {
  test("creates, persists, restores, and resumes the exact thread", async () => {
    const calls: string[][] = [];
    const first = temporaryBackend([success("thread-123", "first")], calls);
    try {
      expect(
        await first.backend.run({ conversationId: "C1:1", requesterId: "U1", prompt: "hello" }),
      ).toBe("first");
      first.backend.dispose();

      const restored = new CodexBackend(process.cwd(), {
        executable: "/usr/bin/true",
        home: first.home,
        platform: "darwin",
        spawnProcess: fakeSpawner([success("thread-123", "second")], calls),
      });
      expect(await restored.hasConversation("C1:1")).toBe(true);
      expect((await restored.listConversations())[0]?.sessionId).toBe("thread-123");
      expect(
        await restored.run({ conversationId: "C1:1", requesterId: "U1", prompt: "continue" }),
      ).toBe("second");
      expect(calls[0]).toContain("--sandbox");
      expect(calls[1]).toContain("resume");
      expect(calls[1]).toContain("thread-123");
      expect(calls[1]).not.toContain("--sandbox");
      expect(calls[1]).toContain('sandbox_mode="read-only"');
      restored.dispose();
    } finally {
      rmSync(first.home, { recursive: true, force: true });
    }
  });

  test("reports tools, status, reset, and retained provider history", async () => {
    const calls: string[][] = [];
    const run = success("thread-456", "done");
    run.events.splice(
      1,
      0,
      JSON.stringify({ type: "item.started", item: { type: "command_execution" } }),
    );
    const { backend, home } = temporaryBackend([run], calls);
    let tools = 0;
    try {
      await backend.run(
        { conversationId: "C2:2", requesterId: "U2", prompt: "inspect" },
        { onToolUse: () => tools++ },
      );
      expect(tools).toBe(1);
      expect(await backend.sessionCommand("C2:2", "status")).toContain(
        "Session: thread-4\nState: inactive\nBackend: Codex CLI\nMode: read-only",
      );
      expect(await backend.sessionCommand("C2:2", "reset")).toContain(
        "Previous Codex history was retained",
      );
      expect(await backend.hasConversation("C2:2")).toBe(false);
    } finally {
      backend.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("cancels an active process and disposal terminates remaining processes", async () => {
    const calls: string[][] = [];
    const first = temporaryBackend([{ events: [], wait: true }], calls);
    try {
      const controller = new AbortController();
      const cancelled = new Error("cancelled");
      const pending = first.backend.run({
        conversationId: "C3:3",
        requesterId: "U3",
        prompt: "wait",
        signal: controller.signal,
      });
      controller.abort(cancelled);
      await expect(pending).rejects.toBe(cancelled);

      const second = first.backend.run({
        conversationId: "C4:4",
        requesterId: "U4",
        prompt: "wait",
      });
      first.backend.dispose();
      await expect(second).rejects.toThrow();
    } finally {
      rmSync(first.home, { recursive: true, force: true });
    }
  });

  test("dispose terminates both the active child and its spawned descendants", async () => {
    const home = mkdtempSync(join(tmpdir(), "work-agent-codex-tree-"));
    const pidFile = join(home, "descendant.pid");
    let descendantPid: number | undefined;
    const backend = new CodexBackend(process.cwd(), {
      executable: "/usr/bin/true",
      home,
      platform: "darwin",
      systemPromptSupported: true,
      spawnProcess: ((_command, _args, options) =>
        spawn("/bin/sh", ["-c", '/bin/sleep 30 & echo $! > "$1"; wait', "--", pidFile], {
          cwd: home,
          stdio: ["pipe", "pipe", "pipe"],
          detached: options?.detached,
        })) as typeof spawn,
    });
    try {
      const pending = backend.run({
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
      backend.dispose();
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
      backend.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Codex output", () => {
  test("drains final JSONL emitted after process exit", async () => {
    const calls: string[][] = [];
    const run = { ...success("thread-drain", "complete"), exitBeforeEvents: true };
    const { backend, home } = temporaryBackend([run], calls);
    try {
      await expect(
        backend.run({ conversationId: "C", requesterId: "U", prompt: "hello" }),
      ).resolves.toBe("complete");
    } finally {
      backend.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("reports stdin failures and stderr instead of crashing the service", async () => {
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", capture);
    process.on("uncaughtException", capture);
    const epipe = temporaryBackend([{ events: [], stdinEpipe: true, code: 1 }], []);
    try {
      await expect(
        epipe.backend.run({ conversationId: "C", requesterId: "U", prompt: "hello" }),
      ).rejects.toThrow(/did not accept the prompt|EPIPE/);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", capture);
      process.off("uncaughtException", capture);
      epipe.backend.dispose();
      rmSync(epipe.home, { recursive: true, force: true });
    }

    const failing = temporaryBackend([{ events: [], code: 3, stderr: "boom: bad flag" }], []);
    try {
      await expect(
        failing.backend.run({ conversationId: "C", requesterId: "U", prompt: "hello" }),
      ).rejects.toThrow("boom: bad flag");
    } finally {
      failing.backend.dispose();
      rmSync(failing.home, { recursive: true, force: true });
    }
  });

  test("stores profile and conversation store outside home and regenerates profile before each run", async () => {
    const calls: string[][] = [];
    const root = mkdtempSync(join(tmpdir(), "work-agent-codex-policy-"));
    const home = join(root, "home");
    const serviceDir = backendServiceDir(home);
    const backend = new CodexBackend(process.cwd(), {
      executable: "/usr/bin/true",
      home,
      platform: "darwin",
      systemPromptSupported: true,
      spawnProcess: fakeSpawner([success("thread-1", "first")], calls),
    });
    try {
      const sandboxPath = join(serviceDir, "sandbox.sb");
      const expectedSandbox = readFileSync(sandboxPath, "utf8");
      writeFileSync(sandboxPath, "(version 1)\n(allow default)\n");
      await backend.run({ conversationId: "C1:1", requesterId: "U1", prompt: "hello" });
      expect(readFileSync(sandboxPath, "utf8")).toBe(expectedSandbox);
      expect(readFileSync(join(serviceDir, "conversations.json"), "utf8")).toContain("thread-1");
      expect(existsSync(join(home, "sandbox.sb"))).toBe(false);
      expect(existsSync(join(home, "conversations.json"))).toBe(false);
      expect(calls[0]).toContain(sandboxPath);
    } finally {
      backend.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("starts with an empty mapping when the store is corrupt", async () => {
    const root = mkdtempSync(join(tmpdir(), "work-agent-codex-corrupt-"));
    const home = join(root, "home");
    const serviceDir = backendServiceDir(home);
    mkdirSync(serviceDir, { recursive: true });
    try {
      writeFileSync(join(serviceDir, "conversations.json"), '{"version":1,"conversations":{"C1:1"');
      const backend = new CodexBackend(process.cwd(), {
        executable: "/usr/bin/true",
        home,
        platform: "darwin",
        spawnProcess: fakeSpawner([success("thread-new", "fresh")], []),
      });
      expect(await backend.hasConversation("C1:1")).toBe(false);
      expect(await backend.run({ conversationId: "C1:1", requesterId: "U", prompt: "hello" })).toBe(
        "fresh",
      );
      backend.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Codex emits an `error` item for recoverable problems, such as an ignored
  // malformed config file, in turns that still produce a response.
  test("ignores recoverable error items when the turn still answers", async () => {
    const { backend, home } = temporaryBackend(
      [
        {
          events: [
            JSON.stringify({ type: "thread.started", thread_id: "t1" }),
            JSON.stringify({
              type: "item.completed",
              item: { type: "error", message: "Ignoring malformed agent role definition" },
            }),
            JSON.stringify({
              type: "item.completed",
              item: { type: "agent_message", text: "answered" },
            }),
            JSON.stringify({ type: "turn.completed" }),
          ],
        },
      ],
      [],
    );
    try {
      expect(await backend.run({ conversationId: "C1:1", requesterId: "U", prompt: "hello" })).toBe(
        "answered",
      );
    } finally {
      backend.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects malformed output, provider failures, and nonzero exits", async () => {
    const cases: Array<[FakeRun, new (...args: never[]) => Error]> = [
      [{ events: ["not-json"] }, CodexOutputError],
      [
        {
          events: [
            JSON.stringify({ type: "thread.started", thread_id: "t" }),
            JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } }),
          ],
        },
        CodexProviderError,
      ],
      [{ events: [], code: 2, stderr: "bad invocation" }, CodexOutputError],
      [
        {
          events: [
            JSON.stringify({ type: "thread.started", thread_id: "t" }),
            JSON.stringify({
              type: "item.completed",
              item: { type: "error", message: "model unavailable" },
            }),
          ],
        },
        CodexProviderError,
      ],
    ];
    for (const [run, errorType] of cases) {
      const { backend, home } = temporaryBackend([run], []);
      try {
        await expect(
          backend.run({ conversationId: "C", requesterId: "U", prompt: "hello" }),
        ).rejects.toBeInstanceOf(errorType);
      } finally {
        backend.dispose();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  test("reports tool kinds and output, and a queue budget stops the running process", async () => {
    const started = (type: string) => JSON.stringify({ type: "item.started", item: { type } });
    const { backend, home } = temporaryBackend(
      [
        {
          events: [
            JSON.stringify({ type: "thread.started", thread_id: "thread-budget" }),
            started("command_execution"),
            JSON.stringify({
              type: "item.completed",
              item: { type: "agent_message", text: "abc" },
            }),
            started("web_search"),
            started("mcp_tool_call"),
          ],
          hold: true,
        },
      ],
      [],
    );
    const kinds: Array<ToolUseKind | undefined> = [];
    let output = 0;
    const queued = new QueuedAgentBackend(backend, {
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
            conversationId: "C5:5",
            requesterId: "U5",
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
      expect(output).toBe(3);
      for (let attempt = 0; attempt < 50 && queued.snapshot().active > 0; attempt++)
        await Bun.sleep(5);
      expect(queued.snapshot().active).toBe(0);
      queued.admit("U5").release();
    } finally {
      queued.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("streams incremental item updates so output_budget aborts mid-response", async () => {
    const { backend, home } = temporaryBackend(
      [
        {
          events: [
            JSON.stringify({ type: "thread.started", thread_id: "thread-stream" }),
            JSON.stringify({
              type: "item.updated",
              item: { id: "msg_1", type: "agent_message", text: "hello " },
            }),
            JSON.stringify({
              type: "item.updated",
              item: { id: "msg_1", type: "agent_message", text: "hello world!" },
            }),
          ],
          hold: true,
        },
      ],
      [],
    );
    let output = 0;
    const queued = new QueuedAgentBackend(backend, {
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
      expect((error as AgentBudgetExceededError).reason).toBe("output_budget");
      expect(output).toBe(12);
    } finally {
      queued.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("deduplicates streamed output and reports turn usage with or without cost", async () => {
    const { backend, home } = temporaryBackend(
      [
        {
          events: [
            JSON.stringify({ type: "thread.started", thread_id: "thread-usage" }),
            JSON.stringify({
              type: "item.updated",
              item: { id: "msg_1", type: "agent_message", text: "abc" },
            }),
            JSON.stringify({
              type: "item.delta",
              item_id: "msg_1",
              item_type: "agent_message",
              delta: "de",
            }),
            JSON.stringify({
              type: "item.completed",
              item: { id: "msg_1", type: "agent_message", text: "abcde!" },
            }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 30 },
            }),
          ],
        },
        {
          events: [
            JSON.stringify({
              type: "item.completed",
              item: { id: "msg_2", type: "agent_message", text: "priced" },
            }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 80, output_tokens: 20, cost_usd: 0.015 },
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
        await backend.run(
          { conversationId: "C-usage", requesterId: "U-usage", prompt: "one" },
          {
            onToolUse: () => {},
            onOutput: (characters) => (output += characters),
            onUsage: (usage) => usages.push(usage),
          },
        ),
      ).toBe("abcde!");
      expect(output).toBe(6);
      expect(usages).toEqual([{ tokens: 150 }]);

      usages.length = 0;
      expect(
        await backend.run(
          { conversationId: "C-usage", requesterId: "U-usage", prompt: "two" },
          {
            onToolUse: () => {},
            onUsage: (usage) => usages.push(usage),
          },
        ),
      ).toBe("priced");
      expect(usages).toEqual([{ tokens: 100, costUsd: 0.015 }]);
    } finally {
      backend.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
