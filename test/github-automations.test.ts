import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slackAutomationTool } from "../src/automation-tool.ts";
import { AutomationService } from "../src/automations.ts";
import { githubSources } from "../src/github-automation-source.ts";
import {
  type GhExecutor,
  type GitHubLookup,
  ghEnvironment,
  githubCliClient,
  githubJsonLookup,
  parseIncludedResponse,
} from "../src/github-client.ts";

const repo = { full_name: "work-org/project", owner: { type: "Organization" } };
const prInput = {
  source: { kind: "github-pr", id: "work-org/project#42" },
  condition: { field: "merged", equals: "true" },
};
const issueInput = {
  source: { kind: "github-issue", id: "work-org/project#17" },
  condition: { field: "state", equals: "closed" },
};
const file = () => join(mkdtempSync(join(tmpdir(), "github-watches-")), "automations.json");
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

function fixture() {
  let pr = {
    number: 42,
    state: "open",
    merged_at: null as string | null,
    html_url: "https://github.com/work-org/project/pull/42",
    base: { repo },
  };
  let issue = {
    number: 17,
    state: "open",
    html_url: "https://github.com/work-org/project/issues/17",
  };
  const calls: string[] = [];
  const lookup: GitHubLookup = {
    get: async (endpoint) => {
      calls.push(endpoint);
      if (endpoint === "repos/work-org/project") return repo;
      if (endpoint.endsWith("/pulls/42")) return pr;
      if (endpoint.endsWith("/issues/17")) return issue;
      throw new Error("not found or inaccessible");
    },
  };
  return {
    lookup,
    calls,
    setPr: (value: typeof pr) => {
      pr = value;
    },
    setIssue: (value: typeof issue) => {
      issue = value;
    },
    pr: () => pr,
    issue: () => issue,
  };
}

describe("GitHub client", () => {
  test("runs one fixed read-only gh api command and rejects option-like endpoints", async () => {
    const calls: { args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
    const execute: GhExecutor = async (_file, args, options) => {
      calls.push({ args, env: options.env, cwd: options.cwd });
      return { stdout: 'HTTP/2.0 200 OK\r\nLink: <x>; rel="next"\r\n\r\ndiff --git a/x b/x' };
    };
    const client = githubCliClient(execute);
    const response = await client.get("repos/work-org/project/pulls/42", {
      accept: "application/vnd.github.diff",
    });
    expect(response.body).toBe("diff --git a/x b/x");
    expect(response.headers.get("link")).toContain('rel="next"');
    expect(calls[0]!.args).toEqual([
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "--include",
      "--header",
      "Accept: application/vnd.github.diff",
      "repos/work-org/project/pulls/42",
    ]);
    expect(calls[0]!.cwd).toBe("/");
    expect(calls[0]!.env.GH_PROMPT_DISABLED).toBe("1");
    for (const endpoint of [
      "--method=POST",
      "https://evil.example/x",
      "repos/a/b -X POST",
      "graphql\nquery",
      "repos/{owner}/{repo}",
    ])
      await expect(client.get(endpoint)).rejects.toThrow("Invalid GitHub endpoint");
    expect(calls).toHaveLength(1);
  });

  test("maps failures to fixed messages without leaking gh diagnostics", async () => {
    const secret = "gho_secretTokenValue";
    const failing =
      (error: object): GhExecutor =>
      async () => {
        throw Object.assign(new Error(`gh: ${secret}`), error);
      };
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: string) => logged.push(line);
    try {
      const cases: [object, RegExp][] = [
        [
          { code: 1, stdout: `HTTP/2.0 401 Unauthorized\r\n\r\n{"message":"${secret}"}` },
          /re-authenticate/,
        ],
        [
          {
            code: 1,
            stdout: `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\n\r\n{"message":"${secret}"}`,
          },
          /rate limit/,
        ],
        [{ code: 1, stdout: "HTTP/2.0 429 Too Many Requests\r\n\r\n{}" }, /rate limit/],
        [{ killed: true, signal: "SIGTERM" }, /timed out/],
        [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, /size limit/],
        [{ code: 4, stdout: "" }, /verify the service owner's gh login/],
      ];
      for (const [error, message] of cases) {
        const failure = githubCliClient(failing(error)).get("repos/work-org/project");
        await expect(failure).rejects.toThrow(message);
        await failure.catch((caught: Error) => expect(caught.message).not.toContain(secret));
      }
    } finally {
      console.log = log;
    }
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain(secret);
  });

  test("parseIncludedResponse skips proxy CONNECT, 1xx, and 3xx preamble blocks without stripping body text", async () => {
    const proxied = parseIncludedResponse(
      [
        "HTTP/1.1 200 Connection established",
        "Proxy-Agent: corporate-proxy/1.0",
        "",
        "HTTP/2 200 OK",
        "Content-Type: application/json",
        'Link: <https://api.github.com/x?page=2>; rel="next"',
        "",
        '{"ok":true}',
      ].join("\r\n"),
    );
    expect(proxied).toEqual({
      status: 200,
      headers: new Map([
        ["content-type", "application/json"],
        ["link", '<https://api.github.com/x?page=2>; rel="next"'],
      ]),
      body: '{"ok":true}',
    });

    const chained = parseIncludedResponse(
      [
        "HTTP/1.1 200 Connection established",
        "",
        "HTTP/1.1 100 Continue",
        "",
        "HTTP/2 301 Moved Permanently",
        "Location: https://api.github.com/repositories/123",
        "",
        "HTTP/2 200",
        "X-Test: yes",
        "",
        '{"full_name":"other-org/renamed"}',
      ].join("\r\n"),
    );
    expect(chained?.status).toBe(200);
    expect(chained?.headers.get("x-test")).toBe("yes");
    expect(chained?.body).toBe('{"full_name":"other-org/renamed"}');

    const proxiedError = parseIncludedResponse(
      'HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 404 Not Found\r\n\r\n{"message":"Not Found"}',
    );
    expect(proxiedError?.status).toBe(404);

    expect(parseIncludedResponse("HTTP/1.1 200 Connection established\r\n\r\n")).toBeUndefined();

    const bodyLooksLikeHttp = parseIncludedResponse(
      "HTTP/2 200 OK\r\nContent-Type: text/plain\r\n\r\nHTTP/1.1 200 OK\r\n\r\nfixture body",
    );
    expect(bodyLooksLikeHttp?.status).toBe(200);
    expect(bodyLooksLikeHttp?.body).toBe("HTTP/1.1 200 OK\r\n\r\nfixture body");

    const client = githubCliClient(async () => ({
      stdout:
        'HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 200 OK\r\n\r\n{"full_name":"work-org/project"}',
    }));
    const res = await client.get("repos/work-org/project");
    expect(res.body).toBe('{"full_name":"work-org/project"}');
  });

  test("cancellation terminates the gh process", async () => {
    const bin = mkdtempSync(join(tmpdir(), "github-client-gh-"));
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const controller = new AbortController();
      const started = Date.now();
      const request = githubCliClient().get("repos/work-org/project", {
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 50);
      await expect(request).rejects.toThrow("cancelled");
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("GitHub watches", () => {
  test("uses the saved gh login without inherited token overrides or prompts", () => {
    expect(
      ghEnvironment({
        GH_TOKEN: "personal-token",
        GITHUB_TOKEN: "another-token",
        GH_ENTERPRISE_TOKEN: "enterprise-token",
        GH_CONFIG_DIR: "/service/gh-config",
        GH_HOST: "untrusted.example",
      }),
    ).toEqual({
      GH_CONFIG_DIR: "/service/gh-config",
      GH_HOST: "github.com",
      GH_PROMPT_DISABLED: "1",
    });
  });
  test("tool schema only offers configured sources and fields", () => {
    function schema(kinds: ("linear-issue" | "github-pr" | "github-issue")[]) {
      let parameters: any;
      const extension = slackAutomationTool(() => {
        throw new Error("not called");
      }, kinds);
      if (typeof extension === "function") throw new Error("Unexpected extension factory");
      extension.factory({
        registerTool: (tool: { parameters: unknown }) => {
          parameters = tool.parameters;
        },
      } as any);
      return parameters.properties;
    }
    expect(schema(["linear-issue"]).source.properties.kind.enum).toEqual(["linear-issue"]);
    expect(schema(["github-pr", "github-issue"]).source.properties.kind.enum).toEqual([
      "github-pr",
      "github-issue",
    ]);
    expect(schema(["github-pr", "github-issue"]).condition.properties.field.enum).toEqual([
      "merged",
      "state",
    ]);
  });
  test("closed-but-unmerged PR never matches; merged PR and closed issue DM once across restart", async () => {
    const f = fixture();
    const filename = file();
    let now = Date.parse("2026-01-01T08:00:00Z");
    const sent: string[] = [];
    const build = () =>
      new AutomationService(
        filename,
        githubSources(f.lookup, ["work-org/project"]),
        async (_recipient, text) => {
          expect(
            JSON.parse(readFileSync(filename, "utf8")).automations.filter(
              (a: { status: string }) => a.status === "completed",
            ).length,
          ).toBeGreaterThan(0);
          sent.push(text);
        },
        () => now,
      );
    const service = build();
    await service.create(prInput, "U0ALICE");
    await service.create(issueInput, "U0ALICE");
    f.setPr({ ...f.pr(), state: "closed" });
    now += 15 * 60_000;
    service.start();
    await tick();
    await service.stop();
    expect(sent).toEqual([]);
    f.setPr({ ...f.pr(), merged_at: "2026-01-01T09:00:00Z" });
    f.setIssue({ ...f.issue(), state: "closed" });
    now += 15 * 60_000;
    const restored = build();
    restored.start();
    await tick();
    await restored.stop();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("https://github.com/work-org/project/pull/42");
    expect(sent[1]).toContain("https://github.com/work-org/project/issues/17");
    const again = build();
    again.start();
    await tick();
    await again.stop();
    expect(sent).toHaveLength(2);
  });

  test("already met, invalid, unapproved, personal, inaccessible and mismatched targets cannot create", async () => {
    const f = fixture();
    const service = new AutomationService(
      file(),
      githubSources(f.lookup, ["work-org/project"]),
      async () => {},
    );
    f.setPr({ ...f.pr(), state: "closed", merged_at: "2026-01-01T09:00:00Z" });
    f.setIssue({ ...f.issue(), state: "closed" });
    expect(await service.create(prInput, "U0ALICE")).toEqual({ alreadyMet: true });
    expect(await service.create(issueInput, "U0ALICE")).toEqual({ alreadyMet: true });
    expect(service.list("U0ALICE")).toEqual([]);
    for (const id of [
      "personal/repo#42",
      "work-org/project#0",
      "work-org/project#42;evil",
      "work-org/other#42",
    ])
      await expect(
        service.create({ ...prInput, source: { kind: "github-pr", id } }, "U0ALICE"),
      ).rejects.toThrow("invalid source identifier");
    expect(f.calls).toEqual([
      "repos/work-org/project/pulls/42",
      "repos/work-org/project",
      "repos/work-org/project/issues/17",
    ]);
    await expect(
      service.create({ ...prInput, condition: { field: "merged", equals: "false" } }, "U0ALICE"),
    ).rejects.toThrow("Unsupported condition");
    await expect(
      service.create({ ...issueInput, condition: { field: "state", equals: "open" } }, "U0ALICE"),
    ).rejects.toThrow("Unsupported condition");
    const unavailable = new AutomationService(
      file(),
      githubSources(
        {
          get: async () => {
            throw new Error("not found");
          },
        },
        ["work-org/project"],
      ),
      async () => {},
    );
    await expect(unavailable.create(prInput, "U0ALICE")).rejects.toThrow("not found");
    const personal = new AutomationService(
      file(),
      githubSources(
        {
          get: async () => ({ ...f.pr(), base: { repo: { ...repo, owner: { type: "User" } } } }),
        },
        ["work-org/project"],
      ),
      async () => {},
    );
    await expect(personal.create(prInput, "U0ALICE")).rejects.toThrow("organization repository");
    const renamed = new AutomationService(
      file(),
      githubSources(
        {
          get: async () => ({
            ...f.pr(),
            base: { repo: { ...repo, full_name: "other-org/project" } },
          }),
        },
        ["work-org/project"],
      ),
      async () => {},
    );
    await expect(renamed.create(prInput, "U0ALICE")).rejects.toThrow("organization repository");
    f.setIssue({ ...f.issue(), html_url: "https://evil.example/issues/17" });
    await expect(service.create(issueInput, "U0ALICE")).rejects.toThrow(
      "Invalid GitHub target response",
    );
    const prAsIssue = new AutomationService(
      file(),
      githubSources(
        {
          get: async (endpoint) =>
            endpoint === "repos/work-org/project"
              ? repo
              : {
                  ...f.issue(),
                  html_url: "https://github.com/work-org/project/issues/17",
                  pull_request: {},
                },
        },
        ["work-org/project"],
      ),
      async () => {},
    );
    await expect(prAsIssue.create(issueInput, "U0ALICE")).rejects.toThrow("not an issue");
  });

  test("cancel during GitHub lookup suppresses delivery; missing source is not polled after restart", async () => {
    let now = Date.parse("2026-01-01T08:00:00Z");
    let finish: ((value: unknown) => void) | undefined;
    let pending = false;
    let sent = 0;
    const f = fixture();
    const lookup: GitHubLookup = {
      get: async (endpoint) =>
        endpoint.endsWith("/pulls/42") && pending
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : f.lookup.get(endpoint),
    };
    const filename = file();
    const build = (sources = githubSources(lookup, ["work-org/project"])) =>
      new AutomationService(
        filename,
        sources,
        async () => {
          sent++;
        },
        () => now,
      );
    const service = build();
    const created = (await service.create(prInput, "U0ALICE")).automation!;
    pending = true;
    now += 15 * 60_000;
    service.start();
    await tick();
    service.cancel(created.id, "U0ALICE");
    finish!({ ...f.pr(), state: "closed", merged_at: "2026-01-01T09:00:00Z" });
    await service.stop();
    expect(sent).toBe(0);
    pending = false;
    await service.create(prInput, "U0ALICE");
    now += 15 * 60_000;
    const withoutGithub = build({});
    withoutGithub.start();
    await tick();
    await withoutGithub.stop();
    expect(sent).toBe(0);
  });

  test("AutomationService.stop() aborts an in-flight GitHub poll via githubJsonLookup", async () => {
    let now = Date.parse("2026-01-01T08:00:00Z");
    let pending = false;
    let pollStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const f = fixture();
    const client = githubCliClient(async (_file, args, options) => {
      const endpoint = args[args.length - 1]!;
      if (pending && endpoint.endsWith("/pulls/42")) {
        pollStarted();
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
      }
      const body = JSON.stringify(await f.lookup.get(endpoint));
      return { stdout: `HTTP/2.0 200 OK\r\n\r\n${body}` };
    });
    const service = new AutomationService(
      file(),
      githubSources(githubJsonLookup(client), ["work-org/project"]),
      async () => {},
      () => now,
    );
    await service.create(prInput, "U0ALICE");
    pending = true;
    now += 15 * 60_000;
    service.start();
    await startedPromise;
    const stopStarted = Date.now();
    await service.stop();
    expect(Date.now() - stopStarted).toBeLessThan(1_000);
    expect(service.list("U0ALICE")[0]?.failures).toBe(0);
  });
});
