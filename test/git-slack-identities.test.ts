import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrokeredCommandExecutor, BrokeredCommandSpec } from "../src/brokered-commands.ts";
import { GIT } from "../src/brokered-runner.ts";
import {
  GitSlackIdentityResolver,
  gitAuthors,
  linkIdentity,
  loadExplicitIdentities,
  projectIdentityPath,
} from "../src/git-slack-identities.ts";
import { runIdentityCommand } from "../src/identity-cli.ts";
import { SlackUserDirectory } from "../src/slack-user-directory.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "slack-identities-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("Git-to-Slack identities", () => {
  test("merges global aliases with project overrides", () => {
    const repository = temporaryDirectory();
    const globalPath = join(temporaryDirectory(), "identities.yaml");
    linkIdentity(globalPath, "UGLOBAL", "person@example.com");
    linkIdentity(globalPath, "UOTHER", "other@example.com");
    linkIdentity(projectIdentityPath(repository), "ULOCAL", "person@example.com");

    expect(loadExplicitIdentities(repository, globalPath)).toEqual(
      new Map([
        ["person@example.com", "ULOCAL"],
        ["other@example.com", "UOTHER"],
      ]),
    );
    expect(readFileSync(projectIdentityPath(repository), "utf8")).toContain("git_emails");
  });

  test("prefers explicit aliases and only accepts unique exact Slack email matches", async () => {
    const repository = temporaryDirectory();
    const globalPath = join(temporaryDirectory(), "identities.yaml");
    linkIdentity(globalPath, "UEXPLICIT", "alias@example.com");
    const resolver = new GitSlackIdentityResolver(
      async () => [
        { id: "UAUTO", email: "person@example.com", name: "Person" },
        { id: "UDUP1", email: "duplicate@example.com" },
        { id: "UDUP2", email: "DUPLICATE@example.com" },
      ],
      globalPath,
    );

    expect(await resolver.resolve(repository, "ALIAS@example.com")).toMatchObject({
      slackUserId: "UEXPLICIT",
      source: "explicit",
    });
    expect(await resolver.resolve(repository, "Person@Example.com")).toMatchObject({
      slackUserId: "UAUTO",
      source: "email",
      slackName: "Person",
    });
    expect(await resolver.resolve(repository, "duplicate@example.com")).toBeUndefined();
    expect(await resolver.resolve(repository, "missing@example.com")).toBeUndefined();
  });

  test("degrades malformed config and retries a transient Slack failure", async () => {
    const repository = temporaryDirectory();
    const globalPath = join(temporaryDirectory(), "identities.yaml");
    writeFileSync(globalPath, "not: an identity file\n");
    let attempts = 0;
    const resolver = new GitSlackIdentityResolver(async () => {
      attempts++;
      if (attempts === 1) throw new Error("temporary Slack failure");
      return [{ id: "WGRID", email: "person@example.com" }];
    }, globalPath);

    expect(await resolver.resolve(repository, "person@example.com")).toBeUndefined();
    expect(await resolver.resolve(repository, "person@example.com")).toMatchObject({
      slackUserId: "WGRID",
      source: "email",
    });
    expect(attempts).toBe(2);
  });

  test("refreshes Slack users after five minutes and retries failed refreshes", async () => {
    const repository = temporaryDirectory();
    let now = 0;
    let loads = 0;
    const resolver = new GitSlackIdentityResolver(
      async () => {
        loads++;
        if (loads === 2) throw new Error("temporary Slack failure");
        return [{ id: "UPERSON", email: loads === 1 ? "old@example.com" : "new@example.com" }];
      },
      join(temporaryDirectory(), "identities.yaml"),
      () => now,
    );

    expect(await resolver.resolve(repository, "old@example.com")).toMatchObject({
      slackUserId: "UPERSON",
    });
    now = 299_999;
    expect(await resolver.resolve(repository, "old@example.com")).toBeDefined();
    expect(loads).toBe(1);

    now = 300_000;
    expect(await resolver.resolve(repository, "new@example.com")).toBeUndefined();
    expect(await resolver.resolve(repository, "new@example.com")).toMatchObject({
      slackUserId: "UPERSON",
    });
    expect(await resolver.resolve(repository, "old@example.com")).toBeUndefined();
    expect(loads).toBe(3);
  });

  test("accepts Enterprise Grid user IDs in explicit mappings", () => {
    const path = join(temporaryDirectory(), "identities.yaml");
    linkIdentity(path, "WGRID", "person@example.com");
    expect(readFileSync(path, "utf8")).toContain("WGRID");
  });

  test("uses mailmap-canonicalized author names and emails", async () => {
    const repository = temporaryDirectory();
    execFileSync("/usr/bin/git", ["init", "-q", "-b", "main", repository]);
    execFileSync("/usr/bin/git", ["-C", repository, "config", "user.name", "Alias Name"]);
    execFileSync("/usr/bin/git", ["-C", repository, "config", "user.email", "alias@example.com"]);
    writeFileSync(join(repository, "file.txt"), "content\n");
    execFileSync("/usr/bin/git", ["-C", repository, "add", "file.txt"]);
    execFileSync("/usr/bin/git", [
      "-C",
      repository,
      "commit",
      "-q",
      "--author=Alias Name <alias@example.com>",
      "-m",
      "Initial",
    ]);
    writeFileSync(
      join(repository, ".mailmap"),
      "Canonical Name <canonical@example.com> <alias@example.com>\n",
    );

    expect(await gitAuthors(repository)).toEqual([
      { name: "Canonical Name", email: "canonical@example.com" },
    ]);
  });

  test("runs gitAuthors and identity-cli with hardened read-only Git arguments without safe.directory=*", async () => {
    const repository = temporaryDirectory();
    execFileSync("/usr/bin/git", ["init", "-q", "-b", "main", repository]);
    execFileSync("/usr/bin/git", ["-C", repository, "config", "user.name", "Author"]);
    execFileSync("/usr/bin/git", ["-C", repository, "config", "user.email", "author@example.com"]);
    writeFileSync(join(repository, "file.txt"), "content\n");
    execFileSync("/usr/bin/git", ["-C", repository, "add", "file.txt"]);
    execFileSync("/usr/bin/git", ["-C", repository, "commit", "-q", "-m", "Initial"]);
    const nestedDir = join(repository, "sub", "dir");
    mkdirSync(nestedDir, { recursive: true });
    const canonicalRepo = realpathSync(repository);

    const authorCalls: BrokeredCommandSpec[] = [];
    const authorExecute: BrokeredCommandExecutor = async (spec) => {
      authorCalls.push(spec);
      return { stdout: "     1\tAuthor <author@example.com>\n", stderr: "", code: 0, signal: null };
    };
    expect(await gitAuthors(repository, authorExecute)).toEqual([
      { name: "Author", email: "author@example.com" },
    ]);
    expect(authorCalls).toHaveLength(1);
    expect(authorCalls[0]?.executable).toBe(GIT);
    expect(authorCalls[0]?.sandbox).toEqual({ kind: "git-read-only", repository: canonicalRepo });
    expect(authorCalls[0]?.arguments).toContain("--no-pager");
    expect(authorCalls[0]?.arguments).toContain("core.hooksPath=/dev/null");
    expect(authorCalls[0]?.arguments).toContain("core.fsmonitor=false");
    expect(authorCalls[0]?.arguments).toContain("core.attributesFile=/dev/null");
    expect(authorCalls[0]?.arguments).toContain(`safe.directory=${canonicalRepo}`);
    expect(authorCalls[0]?.arguments).not.toContain("safe.directory=*");

    const cliCalls: BrokeredCommandSpec[] = [];
    const output: string[] = [];
    const cliExecute: BrokeredCommandExecutor = async (spec) => {
      cliCalls.push(spec);
      return { stdout: `${canonicalRepo}\n`, stderr: "", code: 0, signal: null };
    };
    await runIdentityCommand(["list"], {
      cwd: nestedDir,
      output: (line) => output.push(line),
      execute: cliExecute,
    });
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0]?.executable).toBe(GIT);
    expect(cliCalls[0]?.sandbox).toEqual({ kind: "git-read-only", repository: canonicalRepo });
    expect(cliCalls[0]?.arguments).toContain("--no-pager");
    expect(cliCalls[0]?.arguments).toContain("core.hooksPath=/dev/null");
    expect(cliCalls[0]?.arguments).toContain(`safe.directory=${canonicalRepo}`);
    expect(cliCalls[0]?.arguments).not.toContain("safe.directory=*");
  });

  test("SlackUserDirectory bounds cached users with LRU and TTL eviction", async () => {
    let now = 1_000;
    let listLoads = 0;
    const directory = new SlackUserDirectory({
      loadUsers: async () => {
        listLoads++;
        return [
          { id: "U1", name: "One", email: "one@example.com" },
          { id: "U2", name: "Two", email: "two@example.com" },
          { id: "U3", name: "Three", email: "three@example.com" },
        ];
      },
      maxUsers: 2,
      ttlMs: 10_000,
      now: () => now,
    });

    // Directory list is bounded to maxUsers and populates lookups by ID.
    expect((await directory.listUsers()).map((user) => user.id)).toEqual(["U1", "U2"]);
    expect(directory.getCachedUser("U1")?.name).toBe("One");
    expect(directory.getCachedUser("U3")).toBeUndefined();
    expect(listLoads).toBe(1);

    // Individual cache evicts least-recently-used entry when exceeding maxUsers.
    directory.cacheUser({ id: "UA", name: "Alpha" });
    directory.cacheUser({ id: "UB", name: "Beta" });
    expect(directory.getCachedUser("UA")?.name).toBe("Alpha"); // Refresh UA recency
    directory.cacheUser({ id: "UC", name: "Gamma" });
    expect(directory.getCachedUser("UB")).toBeUndefined();
    expect(directory.getCachedUser("UA")?.name).toBe("Alpha");
    expect(directory.getCachedUser("UC")?.name).toBe("Gamma");

    // TTL expiration evicts both individual and directory entries.
    now = 11_000;
    expect(directory.getCachedUser("UA")).toBeUndefined();
    expect(directory.getCachedUser("U1")).toBeUndefined();
    expect((await directory.listUsers()).map((user) => user.id)).toEqual(["U1", "U2"]);
    expect(listLoads).toBe(2);
  });
});
