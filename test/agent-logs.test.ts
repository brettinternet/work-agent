import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { AGENT_LOGS_TOOL, MAX_LOG_OUTPUT_BYTES, readAgentLogs } from "../src/agent-logs.ts";
import { loadConfig } from "../src/config.ts";
import { workspaceCredentialOverlap } from "../src/doctor.ts";
import { DurableAgentBackend } from "../src/durable-backend.ts";
import { LOCAL_OPERATOR_ID } from "../src/local-protocol.ts";
import { redactSecrets } from "../src/secret-redaction.ts";
import { ENABLE_TOOLS_TOOL } from "../src/tool-groups.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFauxSetup(
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
) {
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const modelId = faux.provider.getModels()[0]!.id;
  return {
    faux,
    models,
    selection: {
      model: { provider: faux.provider.id, modelId },
      thinkingLevel: "off" as const,
    },
  };
}

describe("secret redaction", () => {
  test("redacts Slack, Bearer, Anthropic, OpenAI, and GitHub token patterns", () => {
    const sample = [
      "slack_bot=xoxb-1234567890-abcdef123456",
      "slack_user=xoxp-9999999999-secretvalue123",
      "slack_app=xapp-1-A1234567890-secretapp",
      "auth=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "openai=sk-proj-abcdefghijklmnopqrstuvwxyz1234",
      "anthropic=sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "gh_classic=ghp_1234567890abcdefghijklmnop",
      "gh_oauth=gho_1234567890abcdefghijklmnop",
      "gh_pat=github_pat_11ABCDEFG0123456789abcdef",
    ].join("\n");

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain("xoxb-1234567890");
    expect(redacted).not.toContain("xoxp-9999999999");
    expect(redacted).not.toContain("xapp-1-A1234567890");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("sk-proj-abcdefgh");
    expect(redacted).not.toContain("sk-ant-api03-abcdefgh");
    expect(redacted).not.toContain("ghp_1234567890");
    expect(redacted).not.toContain("gho_1234567890");
    expect(redacted).not.toContain("github_pat_11ABCDEFG");
    expect(redacted).toContain("Bearer [REDACTED]");
  });
});

describe("readAgentLogs", () => {
  test("rejects symlinks and path traversal outside the configured log directory", async () => {
    const root = createTempDir("work-agent-logs-sec-");
    const logDir = join(root, "logs");
    const outsideDir = join(root, "outside");
    mkdirSync(logDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const secretFile = join(outsideDir, "secret.log");
    writeFileSync(secretFile, "super-secret-content");
    symlinkSync(secretFile, join(logDir, "linked.log"));

    const symlinkedLogDir = join(root, "logs-link");
    symlinkSync(logDir, symlinkedLogDir);

    await expect(readAgentLogs({ logDir }, { file: "linked.log" })).rejects.toThrow(
      "Log file must not be a symlink",
    );
    await expect(readAgentLogs({ logDir }, { file: "../outside/secret.log" })).rejects.toThrow(
      "must stay inside the configured log directory",
    );
    await expect(readAgentLogs({ logDir }, { file: "/etc/passwd" })).rejects.toThrow(
      "must stay inside the configured log directory",
    );
    await expect(readAgentLogs({ logDir }, { file: ".." })).rejects.toThrow(
      "must stay inside the configured log directory",
    );
    await expect(readAgentLogs({ logDir: symlinkedLogDir })).rejects.toThrow(
      "must be a real directory, not a symlink",
    );
  });

  test("caps trailing output at 32 KiB and redacts tokens in log slices", async () => {
    const logDir = createTempDir("work-agent-logs-cap-");
    const prefix = "A".repeat(40_000);
    const tail = "\nERROR Bearer supersecrettoken12345 xoxb-1111111111-2222222222 tail-marker\n";
    writeFileSync(join(logDir, "launchd.err.log"), `${prefix}${tail}`);
    writeFileSync(join(logDir, "launchd.out.log"), "stdout line ghp_1234567890abcdefghijklmnop\n");

    const single = await readAgentLogs({ logDir }, { file: "launchd.err.log" });
    expect(single.available).toBe(true);
    expect(single.files).toHaveLength(1);
    expect(single.files[0]!.truncated).toBe(true);
    expect(Buffer.byteLength(single.files[0]!.content, "utf8")).toBeLessThanOrEqual(
      MAX_LOG_OUTPUT_BYTES,
    );
    expect(single.files[0]!.content).toContain("tail-marker");
    expect(single.files[0]!.content).toContain("Bearer [REDACTED]");
    expect(single.files[0]!.content).not.toContain("supersecrettoken12345");
    expect(single.files[0]!.content).not.toContain("xoxb-1111111111");

    const both = await readAgentLogs({ logDir });
    expect(both.available).toBe(true);
    expect(both.files.map((f) => f.file)).toEqual(["launchd.err.log", "launchd.out.log"]);
    const totalBytes = both.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0);
    expect(totalBytes).toBeLessThanOrEqual(MAX_LOG_OUTPUT_BYTES);
    expect(both.files[1]!.content).not.toContain("ghp_1234567890");
  });

  test("fails gracefully when log directory or files are absent", async () => {
    const root = createTempDir("work-agent-logs-missing-");
    const missing = await readAgentLogs({ logDir: join(root, "does-not-exist") });
    expect(missing.available).toBe(false);
    expect(missing.files).toEqual([]);
    expect(missing.message).toContain("does not exist");

    const emptyDir = join(root, "empty");
    mkdirSync(emptyDir);
    const empty = await readAgentLogs({ logDir: emptyDir });
    expect(empty.available).toBe(false);
    expect(empty.files).toEqual([]);
  });

  test("validates WORK_AGENT_LOG_DIR in config and doctor overlap checks", async () => {
    const workspace = createTempDir("work-agent-logs-ws-");
    const outsideLogs = createTempDir("work-agent-logs-outside-");
    const baseEnv = {
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_APP_TOKEN: "xapp-test",
      WORK_AGENT_CWD: workspace,
      SLACK_ALLOWED_USER_IDS: "U01234567",
    };

    expect(() => loadConfig({ ...baseEnv, WORK_AGENT_LOG_DIR: "relative/logs" })).toThrow(
      "WORK_AGENT_LOG_DIR must be an absolute path",
    );
    expect(() => loadConfig({ ...baseEnv, WORK_AGENT_LOG_DIR: join(workspace, "logs") })).toThrow(
      "WORK_AGENT_LOG_DIR must be outside WORK_AGENT_CWD",
    );

    const validConfig = loadConfig({ ...baseEnv, WORK_AGENT_LOG_DIR: outsideLogs });
    expect(validConfig.logDir).toBe(outsideLogs);
    expect(await workspaceCredentialOverlap(validConfig)).toBeUndefined();
  });
});

describe("DurableAgentBackend agent_logs authorization & lazy group integration", () => {
  test("hides ops group from non-operators, allows operators, and blocks non-operators on shared threads", async () => {
    const workspace = createTempDir("work-agent-logs-backend-ws-");
    const logDir = createTempDir("work-agent-logs-backend-dir-");
    writeFileSync(
      join(logDir, "launchd.err.log"),
      "service started token=sk-ant-api03-abcdefghijklmnopqrst\n",
    );

    const observedContexts: Context[] = [];
    const setup = createFauxSetup([
      // Turn 1 (non-operator U_COWORKER): tries to enable ops -> rejected, ops not listed.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["ops"] }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Coworker cannot enable ops.");
      },
      // Turn 2 (operator U_OPERATOR in same thread): enables ops and calls agent_logs -> succeeds.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["ops"] }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(AGENT_LOGS_TOOL, { file: "launchd.err.log" }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Operator read logs.");
      },
      // Turn 3 (non-operator U_COWORKER in same thread where agent_logs is now attached): rejected!
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(AGENT_LOGS_TOOL, { file: "launchd.err.log" }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Coworker log call refused.");
      },
      // Turn 4 (LOCAL_OPERATOR_ID in DM): enables ops and reads logs -> succeeds.
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(ENABLE_TOOLS_TOOL, { groups: ["ops"] }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxToolCall(AGENT_LOGS_TOOL, {}), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage("Local operator read logs.");
      },
    ]);

    const backend = await DurableAgentBackend.fromStorage(
      workspace,
      new MemoryStorage(),
      setup.models,
      {
        mode: "read-only",
        logDir,
        operatorUserIds: new Set(["U_OPERATOR"]),
        modelSelection: setup.selection,
      },
    );

    try {
      // Turn 1: non-operator cannot enable ops.
      expect(
        await backend.run({
          conversationId: "C1:shared",
          requesterId: "U_COWORKER",
          prompt: "Show logs",
        }),
      ).toBe("Coworker cannot enable ops.");
      const coworkerEnableResult = observedContexts[1]!.messages.find(
        (m) => m.role === "toolResult" && m.toolName === ENABLE_TOOLS_TOOL,
      );
      expect(coworkerEnableResult?.role === "toolResult" && coworkerEnableResult.isError).toBe(
        true,
      );
      const coworkerEnableText =
        coworkerEnableResult?.role === "toolResult" &&
        coworkerEnableResult.content[0]?.type === "text"
          ? coworkerEnableResult.content[0].text
          : "";
      const parsedEnableErr = JSON.parse(coworkerEnableText) as { available_groups: string[] };
      expect(parsedEnableErr.available_groups).not.toContain("ops");
      expect(getCurrentTools(observedContexts[1]!.messages).map((t) => t.name)).not.toContain(
        AGENT_LOGS_TOOL,
      );

      // Turn 2: operator enables ops and reads redacted logs.
      expect(
        await backend.run({
          conversationId: "C1:shared",
          requesterId: "U_OPERATOR",
          prompt: "Show logs",
        }),
      ).toBe("Operator read logs.");
      const operatorLogResult = observedContexts[4]!.messages
        .filter((m) => m.role === "toolResult" && m.toolName === AGENT_LOGS_TOOL)
        .at(-1);
      expect(operatorLogResult?.role === "toolResult" && operatorLogResult.isError).toBe(false);
      const operatorLogText =
        operatorLogResult?.role === "toolResult" && operatorLogResult.content[0]?.type === "text"
          ? operatorLogResult.content[0].text
          : "";
      expect(operatorLogText).toContain("service started");
      expect(operatorLogText).not.toContain("sk-ant-api03-abcdefghijklmnopqrst");

      // Turn 3: non-operator in the same thread is refused even though agent_logs is attached.
      expect(
        await backend.run({
          conversationId: "C1:shared",
          requesterId: "U_COWORKER",
          prompt: "Try again",
        }),
      ).toBe("Coworker log call refused.");
      const refusedResult = observedContexts[6]!.messages
        .filter((m) => m.role === "toolResult" && m.toolName === AGENT_LOGS_TOOL)
        .at(-1);
      expect(refusedResult?.role === "toolResult" && refusedResult.isError).toBe(true);
      const refusedText =
        refusedResult?.role === "toolResult" && refusedResult.content[0]?.type === "text"
          ? refusedResult.content[0].text
          : "";
      expect(refusedText).toContain("Unauthorized");

      // Turn 4: LOCAL_OPERATOR_ID succeeds.
      expect(
        await backend.run({
          conversationId: "dm:local",
          requesterId: LOCAL_OPERATOR_ID,
          prompt: "Local logs",
        }),
      ).toBe("Local operator read logs.");
    } finally {
      await backend.close();
    }
  });
});
