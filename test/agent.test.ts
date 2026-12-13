import { describe, expect, test } from "bun:test";
import {
  type AgentBackend,
  AgentBudgetExceededError,
  AgentCancelledError,
  AgentTimeoutError,
  ConversationQueueFullError,
  GlobalQueueFullError,
  QueuedAgentBackend,
  type QueueLimits,
  QueueWaitTimeoutError,
  RateLimitError,
  RequesterLimitError,
  type ToolUseKind,
  type TurnBudget,
} from "../src/agent.ts";
import { LOCAL_OPERATOR_ID } from "../src/local-protocol.ts";

function deferred<T = string>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function limits(overrides: Partial<QueueLimits> = {}): QueueLimits {
  return {
    timeoutMs: 10_000,
    queueWaitMs: 10_000,
    maxQueuedPerConversation: 2,
    maxConcurrentConversations: 3,
    maxGlobalQueue: 20,
    maxPendingPerRequester: 10,
    rateLimitBurst: 20,
    rateLimitRefillMs: 60_000,
    ...overrides,
  };
}

function request(conversationId: string, prompt: string, requesterId = "user") {
  return { conversationId, requesterId, prompt };
}

describe("QueuedAgentBackend", () => {
  test("serializes requests in one conversation", async () => {
    const first = deferred();
    const calls: string[] = [];
    const backend: AgentBackend = {
      hasConversation: async (conversationId) => conversationId === "thread",
      run: async ({ prompt }) => {
        calls.push(prompt);
        if (prompt === "first") return first.promise;
        return prompt;
      },
      sessionCommand: async (_, command) => command,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits());

    expect(await queued.hasConversation("thread")).toBe(true);
    const firstRun = queued.run(request("thread", "first"));
    const secondRun = queued.run(request("thread", "second"));
    await Bun.sleep(0);
    expect(calls).toEqual(["first"]);

    first.resolve("done");
    expect(await firstRun).toBe("done");
    expect(await secondRun).toBe("second");
    expect(calls).toEqual(["first", "second"]);
    queued.dispose();
  });

  test("runs out-of-band summarization without touching conversation runs and enforces timeout and disposal", async () => {
    const runCalls: string[] = [];
    const summaryCalls: string[] = [];
    const pending = deferred();
    let aborted = false;
    const backend: AgentBackend = {
      run: async ({ prompt }) => {
        runCalls.push(prompt);
        return "full";
      },
      summarize: async (prompt, signal) => {
        summaryCalls.push(prompt);
        if (prompt === "hang") {
          signal?.addEventListener("abort", () => {
            aborted = true;
          });
          return pending.promise;
        }
        return `summary:${prompt}`;
      },
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits({ timeoutMs: 25 }));

    expect(await queued.summarize("long text")).toBe("summary:long text");
    expect(runCalls).toEqual([]);
    expect(summaryCalls).toEqual(["long text"]);

    await expect(queued.summarize("hang")).rejects.toBeInstanceOf(AgentTimeoutError);
    expect(aborted).toBe(true);
    pending.resolve("late");

    const unsupported = new QueuedAgentBackend(
      { run: async () => "ok", dispose: () => {} },
      limits(),
    );
    expect(await unsupported.summarize("long text")).toBeUndefined();
    unsupported.dispose();

    const slow = deferred();
    const disposing = new QueuedAgentBackend(
      { run: async () => "ok", summarize: () => slow.promise, dispose: () => {} },
      limits(),
    );
    const inFlight = disposing.summarize("in-flight");
    await Bun.sleep(0);
    disposing.dispose();
    await expect(inFlight).rejects.toThrow("disposed");
    slow.resolve("late");
    queued.dispose();
  });

  test("reports sanitized active, queued, limit, and disposal state", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async () => active.promise,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({ maxConcurrentConversations: 1, maxGlobalQueue: 2 }),
    );

    const first = queued.run(request("one", "first"));
    const second = queued.run(request("two", "second"));
    const third = queued.run(request("three", "third"));
    await Bun.sleep(0);
    expect(queued.snapshot()).toEqual({
      active: 1,
      queued: 2,
      limits: { max_concurrent: 1, max_queued: 2 },
      saturated: true,
      backend_available: true,
    });

    queued.dispose();
    expect(queued.snapshot().backend_available).toBe(false);
    active.resolve("done");
    await expect(first).rejects.toThrow("disposed");
    await expect(second).rejects.toThrow("disposed");
    await expect(third).rejects.toThrow("disposed");
  });

  test("reports immediate and queued lifecycle transitions", async () => {
    const first = deferred();
    const events: string[] = [];
    const backend: AgentBackend = {
      run: async ({ prompt }) => {
        events.push(`run:${prompt}`);
        return prompt === "first" ? first.promise : prompt;
      },
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits({ maxConcurrentConversations: 1 }));
    const observer = (name: string) => ({
      onQueued: () => events.push(`queued:${name}`),
      onStarted: () => events.push(`started:${name}`),
      onToolUse: () => {},
    });

    const firstRun = queued.run(request("first", "first", "first"), observer("first"));
    const secondRun = queued.run(request("second", "second", "second"), observer("second"));
    await Bun.sleep(0);
    expect(events).toEqual(["queued:first", "started:first", "run:first", "queued:second"]);

    first.resolve("done");
    await firstRun;
    expect(await secondRun).toBe("second");
    expect(events).toEqual([
      "queued:first",
      "started:first",
      "run:first",
      "queued:second",
      "started:second",
      "run:second",
    ]);
    queued.dispose();
  });

  test("does not report a queued request as started when it expires", async () => {
    const active = deferred();
    const events: string[] = [];
    const backend: AgentBackend = {
      run: async ({ prompt }) => (prompt === "active" ? active.promise : prompt),
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({ maxConcurrentConversations: 1, queueWaitMs: 10 }),
    );
    const first = queued.run(request("active", "active", "one"));
    const stale = queued.run(request("stale", "stale", "two"), {
      onQueued: () => events.push("queued"),
      onStarted: () => events.push("started"),
      onToolUse: () => {},
    });

    await expect(stale).rejects.toBeInstanceOf(QueueWaitTimeoutError);
    expect(events).toEqual(["queued"]);
    active.resolve("done");
    await first;
    queued.dispose();
  });

  test("limits concurrent conversations", async () => {
    const releases = [deferred(), deferred(), deferred()];
    const calls: string[] = [];
    const backend: AgentBackend = {
      run: async ({ conversationId }) => {
        calls.push(conversationId);
        return releases[Number(conversationId) - 1].promise;
      },
      sessionCommand: async (_, command) => command,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits({ maxConcurrentConversations: 2 }));

    const runs = ["1", "2", "3"].map((id) => queued.run(request(id, id, id)));
    await Bun.sleep(0);
    expect(calls).toEqual(["1", "2"]);

    releases[0].resolve("one");
    await runs[0];
    await Bun.sleep(0);
    expect(calls).toEqual(["1", "2", "3"]);

    releases[1].resolve("two");
    releases[2].resolve("three");
    await Promise.all(runs);
    queued.dispose();
  });

  test("schedules busy conversations fairly", async () => {
    const first = deferred();
    const second = deferred();
    const calls: string[] = [];
    const backend: AgentBackend = {
      run: async ({ prompt }) => {
        calls.push(prompt);
        if (prompt === "a1") return first.promise;
        if (prompt === "b1") return second.promise;
        return prompt;
      },
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits({ maxConcurrentConversations: 1 }));

    const a1 = queued.run(request("a", "a1", "a"));
    const a2 = queued.run(request("a", "a2", "a"));
    const b1 = queued.run(request("b", "b1", "b"));
    first.resolve("a1");
    await a1;
    await Bun.sleep(0);
    expect(calls).toEqual(["a1", "b1"]);

    second.resolve("b1");
    await Promise.all([a2, b1]);
    expect(calls).toEqual(["a1", "b1", "a2"]);
    queued.dispose();
  });

  test("rejects requests beyond conversation and global queue limits", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async ({ conversationId }) =>
        conversationId === "active" ? active.promise : conversationId,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({
        maxConcurrentConversations: 1,
        maxQueuedPerConversation: 1,
        maxGlobalQueue: 2,
      }),
    );

    const first = queued.run(request("active", "first", "a"));
    const sameConversation = queued.run(request("active", "second", "b"));
    await expect(queued.run(request("active", "third", "c"))).rejects.toBeInstanceOf(
      ConversationQueueFullError,
    );
    const otherConversation = queued.run(request("other", "first", "d"));
    await expect(queued.run(request("third", "first", "e"))).rejects.toBeInstanceOf(
      GlobalQueueFullError,
    );

    active.resolve("done");
    await Promise.all([first, sameConversation, otherConversation]);
    queued.dispose();
  });

  test("reserves requester admission before a request is enqueued", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async () => active.promise,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({ maxPendingPerRequester: 1, rateLimitBurst: 1 }),
    );

    const admission = queued.admit("user");
    expect(() => queued.admit("user")).toThrow(RequesterLimitError);
    const running = queued.run(request("thread", "hold"), undefined, admission);
    admission.release();
    await expect(queued.run(request("other", "next"))).rejects.toBeInstanceOf(RequesterLimitError);

    active.resolve("done");
    await running;
    admission.release();
    await expect(queued.run(request("other", "next"))).rejects.toBeInstanceOf(RateLimitError);
    queued.dispose();
  });

  test("releases unused requester admission", () => {
    const queued = new QueuedAgentBackend(
      { run: async ({ prompt }) => prompt, dispose: () => {} },
      limits({ maxPendingPerRequester: 1 }),
    );

    const admission = queued.admit("user");
    admission.release();
    const replacement = queued.admit("user");
    replacement.release();
    queued.dispose();
  });

  test("limits pending requests and request rate per requester", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async ({ prompt }) => (prompt === "hold" ? active.promise : prompt),
      dispose: () => {},
    };
    const pendingLimited = new QueuedAgentBackend(backend, limits({ maxPendingPerRequester: 1 }));
    const first = pendingLimited.run(request("one", "hold"));
    await expect(pendingLimited.run(request("two", "next"))).rejects.toBeInstanceOf(
      RequesterLimitError,
    );
    active.resolve("done");
    await first;
    pendingLimited.dispose();

    const rateLimited = new QueuedAgentBackend(
      { run: async ({ prompt }) => prompt, dispose: () => {} },
      limits({ rateLimitBurst: 2 }),
    );
    await rateLimited.run(request("one", "one"));
    await rateLimited.run(request("two", "two"));
    await expect(rateLimited.run(request("three", "three"))).rejects.toBeInstanceOf(RateLimitError);
    rateLimited.dispose();
  });

  test("times out and aborts an active request", async () => {
    let receivedSignal: AbortSignal | undefined;
    const backend: AgentBackend = {
      run: ({ signal }) => {
        receivedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits({ timeoutMs: 10 }));

    await expect(queued.run(request("thread", "slow"))).rejects.toBeInstanceOf(AgentTimeoutError);
    await Bun.sleep(20);
    expect(receivedSignal?.aborted).toBe(true);
    queued.dispose();
  });

  test("keeps a concurrency slot until a timed-out backend settles", async () => {
    const blocked = deferred();
    const calls: string[] = [];
    const backend: AgentBackend = {
      run: async ({ prompt }) => {
        calls.push(prompt);
        return prompt === "slow" ? blocked.promise : prompt;
      },
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({ timeoutMs: 10, maxConcurrentConversations: 1 }),
    );

    const slow = queued.run(request("slow", "slow", "a"));
    const next = queued.run(request("next", "next", "b"));
    await expect(slow).rejects.toBeInstanceOf(AgentTimeoutError);
    await Bun.sleep(20);
    expect(calls).toEqual(["slow"]);

    blocked.resolve("late");
    await next;
    expect(calls).toEqual(["slow", "next"]);
    queued.dispose();
  });

  test("lets only the owner cancel an active request by default without removing queued work", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async ({ prompt }) => (prompt === "active" ? active.promise : prompt),
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits());

    const first = queued.run(request("thread", "active"));
    const second = queued.run(request("thread", "queued", "other"));
    expect(queued.cancelActive("thread", "other")).toBe(false);
    expect(queued.cancelActive("thread", "user")).toBe(true);
    expect(queued.cancelActive("thread", "user")).toBe(false);
    await expect(first).rejects.toBeInstanceOf(AgentCancelledError);

    active.resolve("stopped");
    expect(await second).toBe("queued");
    queued.dispose();
  });

  test("lets an operator cancel another user's active request", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async () => active.promise,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits());

    const running = queued.run(request("thread", "active", "owner"));
    expect(queued.cancelActive("thread", "ordinary-user")).toBe(false);
    expect(queued.cancelActive("thread", "operator", true)).toBe(true);
    await expect(running).rejects.toBeInstanceOf(AgentCancelledError);

    active.resolve("stopped");
    queued.dispose();
  });

  test("expires stale queued requests", async () => {
    const active = deferred();
    const backend: AgentBackend = {
      run: async ({ prompt }) => (prompt === "active" ? active.promise : prompt),
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits({ queueWaitMs: 10 }));

    const first = queued.run(request("thread", "active", "one"));
    const stale = queued.run(request("thread", "stale", "two"));
    await expect(stale).rejects.toBeInstanceOf(QueueWaitTimeoutError);
    await Bun.sleep(20);

    active.resolve("done");
    await first;
    queued.dispose();
  });

  test("queues reset but lets cancel bypass a running request", async () => {
    const first = deferred();
    const calls: string[] = [];
    const backend: AgentBackend = {
      run: async () => {
        calls.push("run");
        return first.promise;
      },
      sessionCommand: async (_, command) => {
        calls.push(command);
        return command;
      },
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(backend, limits());

    const running = queued.run(request("thread", "work"));
    const reset = queued.handleCommand("thread", "user", "reset");
    expect(await queued.handleCommand("thread", "user", "cancel")).toBe(
      "Cancelled the active request.",
    );
    expect(calls).toEqual(["run"]);

    first.resolve("done");
    await expect(running).rejects.toBeInstanceOf(AgentCancelledError);
    expect(await reset).toBe("reset");
    expect(calls).toEqual(["run", "reset"]);
  });

  test("stops a turn at each per-turn budget and releases queue and requester accounting", async () => {
    const budget: TurnBudget = {
      maxToolCalls: 3,
      maxResearchCalls: 1,
      maxOutputCharacters: 10,
      wallTimeMs: 10_000,
      maxTokens: 100,
      maxCostUsd: 0.5,
    };
    const activity = new Map<
      string,
      Array<ToolUseKind | number | { tokens?: number; costUsd?: number }>
    >([
      ["tools", ["local", "local", "local", "local"]],
      ["research", ["research", "local", "research"]],
      ["output", [6, 6]],
      ["tokens", [{ tokens: 60 }, { tokens: 50 }]],
      ["cost", [{ tokens: 20, costUsd: 0.3 }, { costUsd: 0.3 }]],
    ]);
    let settled = 0;
    const backend: AgentBackend = {
      run: ({ prompt, signal }, observer) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              settled++;
              reject(signal.reason);
            },
            { once: true },
          );
          for (const item of activity.get(prompt)!) {
            if (typeof item === "number") observer?.onOutput?.(item);
            else if (typeof item === "object") observer?.onUsage?.(item);
            else observer?.onToolUse(item);
          }
        }),
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({ maxPendingPerRequester: 1, rateLimitBurst: 10 }),
    );

    const observedUsage: Array<{ tokens?: number; costUsd?: number }> = [];
    for (const [prompt, reason] of [
      ["tools", "tool_budget"],
      ["research", "research_budget"],
      ["output", "output_budget"],
      ["tokens", "token_budget"],
      ["cost", "cost_budget"],
    ] as const) {
      const admission = queued.admit("user");
      const error = await queued
        .run(
          { ...request("thread", prompt), budget },
          { onToolUse: () => {}, onUsage: (usage) => observedUsage.push(usage) },
          admission,
        )
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AgentBudgetExceededError);
      expect((error as AgentBudgetExceededError).reason).toBe(reason);
      await Bun.sleep(0);
      expect(queued.snapshot()).toMatchObject({ active: 0, queued: 0 });
    }
    expect(settled).toBe(5);
    expect(observedUsage).toEqual([
      { tokens: 60 },
      { tokens: 50 },
      { tokens: 20, costUsd: 0.3 },
      { costUsd: 0.3 },
    ]);

    const timed = queued.run({
      ...request("thread", "output"),
      budget: { ...budget, maxOutputCharacters: 100, wallTimeMs: 10 },
    });
    await expect(timed).rejects.toBeInstanceOf(AgentTimeoutError);
    queued.dispose();
  });

  test("exempts LOCAL_OPERATOR_ID from user rate limits", async () => {
    const backend: AgentBackend = {
      run: async ({ prompt }) => `ok:${prompt}`,
      dispose: () => {},
    };
    const queued = new QueuedAgentBackend(
      backend,
      limits({ rateLimitBurst: 1, rateLimitRefillMs: 60_000 }),
    );

    expect(await queued.run(request("thread", "u1", "U0USER"))).toBe("ok:u1");
    await expect(queued.run(request("thread", "u2", "U0USER"))).rejects.toBeInstanceOf(
      RateLimitError,
    );

    for (const prompt of ["op1", "op2", "op3"]) {
      expect(await queued.run(request("thread", prompt, LOCAL_OPERATOR_ID))).toBe(`ok:${prompt}`);
    }
    queued.dispose();
  });
});
