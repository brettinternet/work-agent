import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { redactSecrets, redactStructuredSecrets } from "../src/secret-redaction.ts";
import {
  checkWorkspaceToolCall,
  createWorkspaceTools,
  filterSensitiveToolOutput,
  isPathInWorkspace,
  isSensitiveWorkspacePath,
  workspacePolicy,
} from "../src/workspace-policy.ts";

function resultText(result: unknown): string {
  const output = (result as ToolExecutionResult).output;
  const first = output?.[0] as { type?: string; text?: string } | undefined;
  return first?.text ?? "";
}

const workspace = process.cwd();
const temporaryDirectories: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace policy", () => {
  test("blocks every tool outside the service allowlist", () => {
    const allowed = new Set(["read"]);
    expect(
      checkWorkspaceToolCall(workspace, "read", { path: "README.md" }, allowed),
    ).toBeUndefined();
    expect(checkWorkspaceToolCall(workspace, "write", { path: "output.txt" }, allowed)).toEqual({
      block: "Tool is not allowed for the Slack service: write",
    });
    expect(checkWorkspaceToolCall(workspace, "extension_shell", {}, allowed)).toEqual({
      block: "Tool is not allowed for the Slack service: extension_shell",
    });
  });

  test("allows existing and prospective paths inside the workspace", () => {
    expect(isPathInWorkspace("package.json", workspace)).toBe(true);
    expect(isPathInWorkspace("future/directory/file.ts", workspace)).toBe(true);
    expect(isPathInWorkspace(resolve(workspace, "src/index.ts"), workspace)).toBe(true);
  });

  test("blocks relative and absolute paths outside the workspace", () => {
    expect(isPathInWorkspace("../outside.txt", workspace)).toBe(false);
    expect(isPathInWorkspace("/etc/passwd", workspace)).toBe(false);
  });

  test("normalizes paths the same way Pi's tools do before checking them", () => {
    for (const path of ["~", "~/.ssh/id_rsa", "@~/.ssh/id_rsa", "file:///etc/passwd"]) {
      expect(isPathInWorkspace(path, workspace), path).toBe(false);
    }
    expect(isPathInWorkspace(`file://${resolve(workspace, "package.json")}`, workspace)).toBe(true);
    expect(isPathInWorkspace("@package.json", workspace)).toBe(true);
    expect(isSensitiveWorkspacePath("secrets\u00A0dir/.env", workspace)).toBe(true);
  });

  test("blocks documented sensitive paths and allows near-matches", () => {
    const sensitivePaths = [
      ".env",
      ".env.local",
      "nested/.env.production",
      "server.key",
      "certificates/client.pem",
      "identity.p12",
      ".ssh/config",
      ".git/config",
      ".git/hooks/pre-commit",
      ".aws/credentials",
      ".config/gcloud/application_default_credentials.json",
      ".docker/config.json",
      ".npmrc",
      "auth.json",
      ".codex/config.toml",
      ".claude/settings.json",
      ".pi/agent/auth.json",
      "Library/Keychains/login.keychain-db",
      "id_ed25519",
    ];
    for (const path of sensitivePaths) {
      expect(isSensitiveWorkspacePath(path, workspace), path).toBe(true);
      expect(isSensitiveWorkspacePath(resolve(workspace, path), workspace), path).toBe(true);
    }

    for (const path of [
      ".environment",
      "src/environment.ts",
      "server.key.test.ts",
      "id_ed25519.pub",
      "credentials.ts",
      ".gitignore",
      ".github/workflows/ci.yaml",
    ]) {
      expect(isSensitiveWorkspacePath(path, workspace), path).toBe(false);
    }
  });

  test("filters sensitive entries from recursive discovery tool results", () => {
    expect(
      filterSensitiveToolOutput(
        "grep",
        { path: "." },
        ".env:1: SECRET=:2: value\nsrc/index.ts:2: safe\nserver.key-2- private",
        workspace,
      ),
    ).toEqual({ text: "src/index.ts:2: safe", blocked: true });
    expect(
      filterSensitiveToolOutput(
        "find",
        { path: "." },
        ".env\nsrc/index.ts\ncertificates/client.pem",
        workspace,
      ),
    ).toEqual({ text: "src/index.ts", blocked: true });
    expect(
      filterSensitiveToolOutput("ls", { path: "." }, ".ssh/\nsrc/\n.env.example", workspace),
    ).toEqual({ text: "src/", blocked: true });
  });

  test("filters grep output reached through a benign symlink name", () => {
    const temporaryWorkspace = createTempDir("slack-agent-result-policy-");
    const secret = join(temporaryWorkspace, ".env");
    const alias = join(temporaryWorkspace, "settings");
    writeFileSync(secret, "SECRET=value");
    symlinkSync(secret, alias);

    expect(
      filterSensitiveToolOutput(
        "grep",
        { path: temporaryWorkspace },
        "settings:1: SECRET=value",
        temporaryWorkspace,
      ),
    ).toEqual({ text: "No matches found", blocked: true });
  });

  test("blocks aliases and prospective descendants of sensitive paths", () => {
    const temporaryWorkspace = createTempDir("slack-agent-sensitive-policy-");
    const nested = join(temporaryWorkspace, "nested");
    const secret = join(nested, ".env");
    const alias = join(temporaryWorkspace, "settings");
    mkdirSync(nested);
    writeFileSync(secret, "SECRET=value");
    symlinkSync(secret, alias);

    expect(isSensitiveWorkspacePath(alias, temporaryWorkspace)).toBe(true);
    expect(isSensitiveWorkspacePath(".ssh/future-key", temporaryWorkspace)).toBe(true);
  });

  test("blocks broken symlinks that point outside the workspace", () => {
    const temporaryWorkspace = createTempDir("slack-agent-policy-");
    const symlink = join(temporaryWorkspace, "escape");
    symlinkSync(join(tmpdir(), `slack-agent-missing-${randomUUID()}`), symlink);

    expect(isPathInWorkspace(symlink, temporaryWorkspace)).toBe(false);
  });

  test("blocks out-of-workspace symlinks in filterSensitiveToolOutput across grep, find, and ls", () => {
    const temporaryWorkspace = createTempDir("slack-agent-symlink-ws-");
    const outsideDir = createTempDir("slack-agent-symlink-outside-");
    const outsideFile = join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, "OUTSIDE_SECRET=1\n");
    symlinkSync(outsideFile, join(temporaryWorkspace, "escape.txt"));
    symlinkSync(outsideDir, join(temporaryWorkspace, "escape-dir"));

    expect(
      filterSensitiveToolOutput(
        "grep",
        { path: "." },
        "escape.txt:1: OUTSIDE_SECRET=1",
        temporaryWorkspace,
      ),
    ).toEqual({ text: "No matches found", blocked: true });
    expect(
      filterSensitiveToolOutput(
        "find",
        { path: "." },
        "escape.txt\nescape-dir/",
        temporaryWorkspace,
      ),
    ).toEqual({ text: "No files found matching pattern", blocked: true });
    expect(
      filterSensitiveToolOutput("ls", { path: "." }, "escape.txt\nescape-dir/", temporaryWorkspace),
    ).toEqual({ text: "(empty directory)", blocked: true });
  });

  test("blocks sensitive filenames starting with '[', 'No ', or containing ':1: ' / '-1- '", async () => {
    const temporaryWorkspace = createTempDir("slack-agent-tricky-names-");
    writeFileSync(join(temporaryWorkspace, "[secret].key"), "SECRET_KEY=1\n");
    writeFileSync(join(temporaryWorkspace, "No secrets.pem"), "SECRET_PEM=1\n");
    writeFileSync(join(temporaryWorkspace, "a:1: b.key"), "SECRET_COLON=1\n");
    writeFileSync(join(temporaryWorkspace, "a-1- b.pem"), "SECRET_DASH=1\n");
    writeFileSync(join(temporaryWorkspace, "[notes].txt"), "PUBLIC_BRACKET=1\n");
    writeFileSync(join(temporaryWorkspace, "No issues.md"), "PUBLIC_NO=1\n");

    expect(
      filterSensitiveToolOutput(
        "find",
        { path: "." },
        "[secret].key\nNo secrets.pem\na:1: b.key\na-1- b.pem\n[notes].txt\nNo issues.md",
        temporaryWorkspace,
      ),
    ).toEqual({ text: "[notes].txt\nNo issues.md", blocked: true });
    expect(
      filterSensitiveToolOutput(
        "ls",
        { path: "." },
        "[secret].key\nNo secrets.pem\n[notes].txt\nNo issues.md",
        temporaryWorkspace,
      ),
    ).toEqual({ text: "[notes].txt\nNo issues.md", blocked: true });
    expect(
      filterSensitiveToolOutput(
        "grep",
        { path: "." },
        "a:1: b.key:1: SECRET_COLON=1\na-1- b.pem-1- SECRET_DASH=1\n[secret].key:1: SECRET_KEY=1\nNo secrets.pem:1: SECRET_PEM=1\n[notes].txt:1: PUBLIC_BRACKET=1",
        temporaryWorkspace,
      ),
    ).toEqual({ text: "[notes].txt:1: PUBLIC_BRACKET=1", blocked: true });

    const tools = new Map(
      createWorkspaceTools(temporaryWorkspace).map((tool) => [tool.name, tool]),
    );
    const grepResult = await tools
      .get("grep")!
      .execute({ pattern: "SECRET_" }, {} as never, BACKGROUND_CONTEXT);
    expect(resultText(grepResult)).toBe("No matches found");

    const findResult = await tools
      .get("find")!
      .execute({ pattern: "*" }, {} as never, BACKGROUND_CONTEXT);
    const findLines = resultText(findResult).split("\n").sort();
    expect(findLines).toEqual(["No issues.md", "[notes].txt"]);

    const lsResult = await tools.get("ls")!.execute({}, {} as never, BACKGROUND_CONTEXT);
    const lsLines = resultText(lsResult).split("\n").sort();
    expect(lsLines).toEqual(["No issues.md", "[notes].txt"]);
  });

  test("wrapped grep and find exclude sensitive files before reading without emitting an oracle", async () => {
    const temporaryWorkspace = createTempDir("slack-agent-no-oracle-");
    const outsideDir = createTempDir("slack-agent-no-oracle-outside-");
    const envPath = join(temporaryWorkspace, ".env");
    const unreadableEnv = join(temporaryWorkspace, ".env.unreadable");
    const awsDir = join(temporaryWorkspace, ".aws");
    mkdirSync(awsDir);
    writeFileSync(envPath, "TOP_SECRET=alpha123\n");
    writeFileSync(unreadableEnv, "UNREADABLE_SECRET=1\n");
    chmodSync(unreadableEnv, 0o000);
    writeFileSync(join(awsDir, "credentials"), "aws_secret_access_key=abc\n");
    writeFileSync(join(outsideDir, "outside.txt"), "OUTSIDE_TOKEN=xyz\n");
    symlinkSync(join(outsideDir, "outside.txt"), join(temporaryWorkspace, "escape.txt"));
    symlinkSync(envPath, join(temporaryWorkspace, "env-alias.txt"));
    writeFileSync(join(temporaryWorkspace, "public.txt"), "hello world\n");

    try {
      const tools = new Map(
        createWorkspaceTools(temporaryWorkspace).map((tool) => [tool.name, tool]),
      );
      const grep = tools.get("grep")!;
      const find = tools.get("find")!;
      const ls = tools.get("ls")!;
      const api = {} as never;

      // Matching a sensitive file (even with glob: ".env") is indistinguishable from no match,
      // and .env.unreadable (0o000) is never opened so rg emits no permission error.
      const secretMatch = await grep.execute({ pattern: "TOP_SECRET" }, api, BACKGROUND_CONTEXT);
      const globProbe = await grep.execute(
        { pattern: "TOP_SECRET", glob: ".env" },
        api,
        BACKGROUND_CONTEXT,
      );
      const missMatch = await grep.execute({ pattern: "DOES_NOT_EXIST" }, api, BACKGROUND_CONTEXT);
      const awsMatch = await grep.execute(
        { path: ".aws", pattern: "aws_secret_access_key" },
        api,
        BACKGROUND_CONTEXT,
      );
      expect(resultText(secretMatch)).toBe("No matches found");
      expect(resultText(globProbe)).toBe("No matches found");
      expect(resultText(missMatch)).toBe("No matches found");
      expect(resultText(awsMatch)).toBe("No matches found");

      const findEnv = await find.execute({ pattern: ".env" }, api, BACKGROUND_CONTEXT);
      const findMiss = await find.execute({ pattern: "missing.xyz" }, api, BACKGROUND_CONTEXT);
      const findAws = await find.execute({ path: ".aws", pattern: "*" }, api, BACKGROUND_CONTEXT);
      const findAll = await find.execute({ pattern: "*" }, api, BACKGROUND_CONTEXT);
      expect(resultText(findEnv)).toBe("No files found matching pattern");
      expect(resultText(findMiss)).toBe("No files found matching pattern");
      expect(resultText(findAws)).toBe("No files found matching pattern");
      expect(resultText(findAll)).not.toContain(".env");
      expect(resultText(findAll)).not.toContain("escape.txt");
      expect(resultText(findAll)).not.toContain("env-alias.txt");
      expect(resultText(findAll)).toContain("public.txt");

      const lsRoot = await ls.execute({}, api, BACKGROUND_CONTEXT);
      expect(resultText(lsRoot)).not.toContain(".env");
      expect(resultText(lsRoot)).not.toContain("escape.txt");
      expect(resultText(lsRoot)).not.toContain("env-alias.txt");
      expect(resultText(lsRoot)).toContain("public.txt");
    } finally {
      chmodSync(unreadableEnv, 0o600);
    }
  });

  test("blocks macOS resolveReadPathAsync fallback variants for sensitive files and out-of-workspace symlinks", async () => {
    const temporaryWorkspace = createTempDir("slack-agent-macos-variants-");
    const outsideDir = createTempDir("slack-agent-macos-outside-");
    const secretFile = join(temporaryWorkspace, ".env");
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "SECRET=1\n");
    writeFileSync(outsideFile, "OUTSIDE=1\n");

    // 1. AM/PM narrow no-break space
    symlinkSync(outsideFile, join(temporaryWorkspace, "Screenshot 1\u202FAM.txt"));
    symlinkSync(secretFile, join(temporaryWorkspace, "Screenshot 1\u202FPM.txt"));
    // 2. Curly apostrophe
    symlinkSync(outsideFile, join(temporaryWorkspace, "d\u2019ecran.txt"));
    symlinkSync(secretFile, join(temporaryWorkspace, "o\u2019clock.txt"));
    // 3. NFD decomposed characters
    symlinkSync(outsideFile, join(temporaryWorkspace, "cafe\u0301.txt"));
    symlinkSync(secretFile, join(temporaryWorkspace, "re\u0301sume\u0301.txt"));
    // 4. Combined NFD + curly apostrophe
    symlinkSync(outsideFile, join(temporaryWorkspace, "d\u2019e\u0301cran.txt"));
    symlinkSync(secretFile, join(temporaryWorkspace, "l\u2019e\u0301tude.txt"));
    // Benign file reachable via fallback variant
    writeFileSync(join(temporaryWorkspace, "Screenshot 2\u202FAM.txt"), "safe screenshot\n");

    for (const outPath of [
      "Screenshot 1 AM.txt",
      "d'ecran.txt",
      "caf\u00E9.txt",
      "d'\u00E9cran.txt",
    ]) {
      expect(isPathInWorkspace(outPath, temporaryWorkspace), outPath).toBe(false);
    }
    for (const sensitivePath of [
      "Screenshot 1 PM.txt",
      "o'clock.txt",
      "r\u00E9sum\u00E9.txt",
      "l'\u00E9tude.txt",
    ]) {
      expect(isSensitiveWorkspacePath(sensitivePath, temporaryWorkspace), sensitivePath).toBe(true);
    }

    const readTool = createWorkspaceTools(temporaryWorkspace, ["read"])[0]!;
    const api = {} as never;

    for (const blockedPath of [
      "Screenshot 1 AM.txt",
      "Screenshot 1 PM.txt",
      "d'ecran.txt",
      "o'clock.txt",
      "caf\u00E9.txt",
      "r\u00E9sum\u00E9.txt",
      "d'\u00E9cran.txt",
      "l'\u00E9tude.txt",
    ]) {
      await expect(
        readTool.execute({ path: blockedPath }, api, BACKGROUND_CONTEXT),
      ).rejects.toThrow();
    }

    const allowed = await readTool.execute(
      { path: "Screenshot 2 AM.txt" },
      api,
      BACKGROUND_CONTEXT,
    );
    expect(resultText(allowed)).toBe("safe screenshot\n");
  });

  test("read-write edit and write tools enforce workspace and sensitive-path confinement", async () => {
    const temporaryWorkspace = createTempDir("slack-agent-rw-tools-");
    const outsideDir = createTempDir("slack-agent-rw-outside-");
    const tools = new Map(
      createWorkspaceTools(temporaryWorkspace, ["read", "edit", "write"]).map((tool) => [
        tool.name,
        tool,
      ]),
    );
    const writeTool = tools.get("write")!;
    const editTool = tools.get("edit")!;
    const readTool = tools.get("read")!;
    const api = {} as never;

    const written = await writeTool.execute(
      { path: "nested/hello.txt", content: "hello world\nsecond line\n" },
      api,
      BACKGROUND_CONTEXT,
    );
    expect(resultText(written)).toContain("Successfully wrote");

    const edited = await editTool.execute(
      {
        path: "nested/hello.txt",
        edits: [{ oldText: "hello world", newText: "hello durable" }],
      },
      api,
      BACKGROUND_CONTEXT,
    );
    expect(resultText(edited)).toContain("-hello world");
    expect(resultText(edited)).toContain("+hello durable");

    const readBack = await readTool.execute({ path: "nested/hello.txt" }, api, BACKGROUND_CONTEXT);
    expect(resultText(readBack)).toBe("hello durable\nsecond line\n");

    await expect(
      writeTool.execute({ path: ".env", content: "SECRET=1" }, api, BACKGROUND_CONTEXT),
    ).rejects.toThrow("sensitive");
    await expect(
      writeTool.execute(
        { path: join(outsideDir, "escape.txt"), content: "nope" },
        api,
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow("outside");
    await expect(
      editTool.execute(
        { path: ".env", edits: [{ oldText: "a", newText: "b" }] },
        api,
        BACKGROUND_CONTEXT,
      ),
    ).rejects.toThrow("sensitive");
  });

  test("workspacePolicy afterTool redacts structured secrets from read, grep, and edit output while preserving image blocks", async () => {
    const temporaryWorkspace = createTempDir("slack-agent-secret-redaction-");
    const secretFile = join(temporaryWorkspace, "notes.txt");
    const pemBlock = [
      ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
      "MIIEowIBAAKCAQEAtokenBodyLine1234567890",
      ["-----END", "RSA PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const secretsContent = [
      pemBlock,
      "slack_bot = xoxb-1234567890-abcdef123456",
      "slack_app = xapp-1-A1234567890-secretapp",
      "gh_classic = ghp_1234567890abcdefghijklmnop",
      "gh_pat = github_pat_11ABCDEFG0123456789abcdef",
      "anthropic = sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "openai = sk-proj-abcdefghijklmnopqrstuvwxyz1234",
      "linear = lin_api_1234567890abcdef1234",
      "aws = AKIAIOSFODNN7EXAMPLE",
      "url = https://deploy:s3cr3tp4ss@git.example.com/org/repo.git",
      "auth = Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "marker = keep-me",
    ].join("\n");
    writeFileSync(secretFile, `${secretsContent}\n`);

    const policy = workspacePolicy(temporaryWorkspace, ["read", "grep", "edit", "find", "ls"]);
    const afterTool = (
      policy.hooks![0]!.handlers as {
        afterTool: (
          call: { name: string; arguments: Record<string, unknown> },
          result: ToolExecutionResult,
        ) => ToolExecutionResult | undefined;
      }
    ).afterTool;
    const tools = new Map((policy.tools ?? []).map((tool) => [tool.name, tool]));
    const api = {} as never;

    const leakedTokens = [
      "MIIEowIBAAKCAQEAtokenBodyLine1234567890",
      "xoxb-1234567890",
      "xapp-1-A1234567890",
      "ghp_1234567890",
      "github_pat_11ABCDEFG",
      "sk-ant-api03-abcdefgh",
      "sk-proj-abcdefgh",
      "lin_api_1234567890abcdef",
      "AKIAIOSFODNN7EXAMPLE",
      "s3cr3tp4ss",
      "eyJhbGciOiJIUzI1NiJ9",
    ];

    // read
    const readRaw = (await tools
      .get("read")!
      .execute({ path: "notes.txt" }, api, BACKGROUND_CONTEXT)) as ToolExecutionResult;
    const readFiltered = afterTool({ name: "read", arguments: { path: "notes.txt" } }, readRaw);
    expect(readFiltered).toBeDefined();
    const readText = resultText(readFiltered);
    for (const secret of leakedTokens) {
      expect(readText).not.toContain(secret);
    }
    expect(readText).toContain("[REDACTED PRIVATE KEY]");
    expect(readText).toContain("https://deploy:[REDACTED]@git.example.com/org/repo.git");
    expect(readText).toContain("Bearer [REDACTED]");
    expect(readText).toContain("marker = keep-me");

    // grep (combines sensitive-path filtering and structured content redaction)
    const grepRaw = (await tools
      .get("grep")!
      .execute(
        { pattern: "slack_bot|aws|marker" },
        api,
        BACKGROUND_CONTEXT,
      )) as ToolExecutionResult;
    const grepFiltered = afterTool(
      { name: "grep", arguments: { pattern: "slack_bot|aws|marker" } },
      grepRaw,
    );
    expect(grepFiltered).toBeDefined();
    const grepText = resultText(grepFiltered);
    expect(grepText).not.toContain("xoxb-1234567890");
    expect(grepText).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(grepText).toContain("[REDACTED]");
    expect(grepText).toContain("marker = keep-me");

    const grepCombined = afterTool(
      { name: "grep", arguments: { path: "." } },
      {
        output: [
          {
            type: "text",
            text: ".env:1: SECRET=1\nnotes.txt:2: slack_bot = xoxb-1234567890-abcdef123456",
          },
        ],
      },
    );
    expect(resultText(grepCombined)).toBe("notes.txt:2: slack_bot = [REDACTED]");

    // edit (unified diff output)
    const editRaw = (await tools.get("edit")!.execute(
      {
        path: "notes.txt",
        edits: [
          {
            oldText: "marker = keep-me",
            newText: "marker = updated",
          },
        ],
      },
      api,
      BACKGROUND_CONTEXT,
    )) as ToolExecutionResult;
    const editFiltered = afterTool({ name: "edit", arguments: { path: "notes.txt" } }, editRaw);
    expect(editFiltered).toBeDefined();
    const editText = resultText(editFiltered);
    expect(editText).not.toContain("s3cr3tp4ss");
    expect(editText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(editText).toContain("https://deploy:[REDACTED]@git.example.com/org/repo.git");
    expect(editText).toContain("Bearer [REDACTED]");
    expect(editText).toContain("-marker = keep-me");
    expect(editText).toContain("+marker = updated");

    // image blocks are left untouched
    const imageBlock = {
      type: "image" as const,
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      mimeType: "image/png",
    };
    const imageResult: ToolExecutionResult = {
      output: [{ type: "text", text: "Read image file [image/png]" }, imageBlock],
    };
    expect(
      afterTool({ name: "read", arguments: { path: "diagram.png" } }, imageResult),
    ).toBeUndefined();

    const mixedResult: ToolExecutionResult = {
      output: [{ type: "text", text: "caption with xoxb-1234567890-abcdef123456" }, imageBlock],
    };
    const mixedFiltered = afterTool(
      { name: "read", arguments: { path: "diagram.png" } },
      mixedResult,
    );
    expect(mixedFiltered?.output?.[0]).toEqual({
      type: "text",
      text: "caption with [REDACTED]",
    });
    expect(mixedFiltered?.output?.[1]).toBe(imageBlock);

    // find/ls path filtering remains active without applying content redaction
    const findResult = afterTool(
      { name: "find", arguments: { path: "." } },
      { output: [{ type: "text", text: ".env\nnotes.txt" }] },
    );
    expect(resultText(findResult)).toBe("notes.txt");
    expect(
      afterTool(
        { name: "ls", arguments: { path: "." } },
        { output: [{ type: "text", text: "notes.txt" }] },
      ),
    ).toBeUndefined();
  });

  test("structured redaction preserves ordinary source code, JSON, and hashes while full redactSecrets redacts generic assignments", () => {
    const ordinarySource = [
      "const schema = Type.Object({",
      "  token: Type.String(),",
      "  password: config.dbPassword,",
      '  api_key: process.env.API_KEY ?? "fallback",',
      "  authHeader: `Bearer ${token}`,",
      '  docsUrl: "https://example.com:8443/docs?email=user@example.com",',
      '  commit: "1bf4d5a7c8e9f0123456789abcdef0123456789a",',
      '  sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",',
      '  prefixCheck: value.startsWith("xoxb-") || value.startsWith("xapp-"),',
      "});",
      '{"secret_key": "placeholderValue", "token": "not-a-prefixed-token"}',
    ].join("\n");

    expect(redactStructuredSecrets(ordinarySource)).toBe(ordinarySource);

    const policy = workspacePolicy(workspace, ["read"]);
    const afterTool = (
      policy.hooks![0]!.handlers as {
        afterTool: (
          call: { name: string; arguments: Record<string, unknown> },
          result: ToolExecutionResult,
        ) => ToolExecutionResult | undefined;
      }
    ).afterTool;
    expect(
      afterTool(
        { name: "read", arguments: { path: "src/config.ts" } },
        { output: [{ type: "text", text: ordinarySource }] },
      ),
    ).toBeUndefined();

    // Full log/escalation redaction still redacts generic key/value assignments
    const fakePassword = ["example", "secret", "value"].join("-");
    const fullRedacted = redactSecrets(`password: "${fakePassword}"\ntoken=abcdef1234567890`);
    expect(fullRedacted).not.toContain(fakePassword);
    expect(fullRedacted).not.toContain("abcdef1234567890");
    expect(fullRedacted).toContain("[REDACTED]");
  });
});
