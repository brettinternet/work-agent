import { StringEnum } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  type Extension,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { GIT_ACTIONS, type GitInspectInput, runGitInspection } from "./brokered-git.ts";
import { REPO_FUN_ACTIONS, type RepoFunInput, runRepoFun } from "./brokered-repo-fun.ts";
import {
  type BrokeredCommandExecutor,
  type BrokeredCommandResult,
  type BrokeredCommandSpec,
  executeBrokeredCommand,
  type HardenedGitOptions,
  runHardenedGit,
} from "./brokered-runner.ts";
import { runSystemInfo, SYSTEM_ACTIONS, type SystemInfoInput } from "./brokered-system.ts";
import type { GitSlackIdentityResolver } from "./git-slack-identities.ts";

export {
  type BrokeredCommandExecutor,
  type BrokeredCommandResult,
  type BrokeredCommandSpec,
  executeBrokeredCommand,
  type GitInspectInput,
  type HardenedGitOptions,
  type RepoFunInput,
  runGitInspection,
  runHardenedGit,
  runRepoFun,
  runSystemInfo,
  type SystemInfoInput,
};

// StringEnum emits provider-friendly `{ type: "string", enum }`; TUnsafe lets TypeBox infer the literal union.
function actionEnum<const T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>(StringEnum(values, { description }));
}

export interface BrokeredToolsOptions {
  execute?: BrokeredCommandExecutor;
  platform?: NodeJS.Platform;
  identityResolver?: GitSlackIdentityResolver;
  enableRepoFun?: boolean;
}

/** Service-owned, non-shell tools whose actions map to fixed executables and validated argv. */
export function brokeredTools(
  workspace: string,
  options: BrokeredToolsOptions = {},
): Extension<ToolRegistration<any, any>> {
  const execute = options.execute ?? executeBrokeredCommand;
  const tools: ToolRegistration<any, any>[] = [
    defineTool({
      name: "git_inspect",
      description:
        "Safely inspect repository state, history, contributor-to-Slack identities, ownership, activity, age, branch divergence, release notes, file size, coupling, streaks, health, and trivia without a shell. repository selects a Git root within the workspace and defaults to the workspace itself. Path actions require a repository-relative literal path. Ref actions accept only simple local commit IDs or ref names. Output is bounded to 50KB/2000 lines and sensitive paths are blocked.",
      parameters: Type.Object({
        action: actionEnum(GIT_ACTIONS, "Safe Git inspection operation"),
        repository: Type.Optional(
          Type.String({
            description:
              "Workspace-relative Git repository root; defaults to the configured workspace",
          }),
        ),
        path: Type.Optional(
          Type.String({
            description: "Repository-relative literal file path for path-based actions",
          }),
        ),
        revision: Type.Optional(
          Type.String({ description: "Simple commit ID or ref; defaults to HEAD" }),
        ),
        baseRevision: Type.Optional(
          Type.String({ description: "Simple base commit ID or ref for comparison actions" }),
        ),
        headRevision: Type.Optional(
          Type.String({ description: "Simple head commit ID or ref; defaults to HEAD" }),
        ),
        query: Type.Optional(
          Type.String({
            description: "Literal text for commit search; never interpreted as a regex",
          }),
        ),
        startLine: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 1_000_000, description: "First blame line" }),
        ),
        endLine: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 1_000_000, description: "Last blame line" }),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 100,
            description: "Maximum log or ranking entries",
          }),
        ),
        days: Type.Optional(
          Type.Integer({ minimum: 1, maximum: 3650, description: "Analysis lookback window" }),
        ),
        staged: Type.Optional(Type.Boolean({ description: "Inspect the staged diff" })),
      }),
      replay: "safe",
      async execute(params, _api, context) {
        return {
          output: [
            {
              type: "text",
              text: await runGitInspection(
                params,
                workspace,
                context.abortSignal,
                execute,
                options.identityResolver,
              ),
            },
          ],
          details: { action: params.action },
        };
      },
    }),
  ];

  if (options.enableRepoFun) {
    tools.push(
      defineTool({
        name: "repo_fun",
        description:
          "Generate safe, deterministic repository personality, birthday, ancient-artifact, hot-zone, team-constellation, commit-weather, fortune, activity-sparkline, milestone, and trivia reports from local Git metadata. No network or mutation operations are used.",
        parameters: Type.Object({
          action: actionEnum(REPO_FUN_ACTIONS, "Playful repository insight to generate"),
          repository: Type.Optional(
            Type.String({
              description:
                "Workspace-relative Git repository root; defaults to the configured workspace",
            }),
          ),
          days: Type.Optional(
            Type.Integer({ minimum: 7, maximum: 3650, description: "Analysis lookback window" }),
          ),
          limit: Type.Optional(
            Type.Integer({ minimum: 1, maximum: 50, description: "Maximum ranked results" }),
          ),
        }),
        replay: "safe",
        async execute(params, _api, context) {
          return {
            output: [
              {
                type: "text",
                text: await runRepoFun(params, workspace, context.abortSignal, execute),
              },
            ],
            details: { action: params.action },
          };
        },
      }),
    );
  }

  tools.push(
    defineTool({
      name: "system_info",
      description:
        "Read benign, redacted macOS host or Linux container-runtime facts through in-process APIs and fixed commands without a shell. Reports supported battery, uptime/load, OS/kernel/CPU/runtime/tool versions, disk/volume/memory/thermal pressure, power, display, clock, and process-health facts. Linux results describe the container runtime, never the Docker host; unavailable hardware actions fail explicitly. No arbitrary command or arguments are accepted; hardware serial numbers and private activity are omitted.",
      parameters: Type.Object({
        action: actionEnum(SYSTEM_ACTIONS, "Benign host information to retrieve"),
      }),
      replay: "safe",
      async execute(params, _api, context) {
        return {
          output: [
            {
              type: "text",
              text: await runSystemInfo(
                params,
                workspace,
                context.abortSignal,
                execute,
                options.platform,
              ),
            },
          ],
          details: { action: params.action },
        };
      },
    }),
  );

  const guidelines = [
    "Use git_inspect instead of guessing about repository history, authorship, or current Git state.",
    "When the workspace contains multiple projects, set repository to the workspace-relative Git root named by the user or file path.",
    "Use git_inspect only for inspection; it cannot mutate the repository, contact remotes, or run hooks.",
    ...(options.enableRepoFun
      ? [
          "Use repo_fun for playful team questions and lightweight repository celebrations; label its personality, weather, fortune, and bus-factor-style conclusions as approximate.",
        ]
      : []),
    "Use system_info for supported host or runtime facts (including macOS battery, power, thermal, display, uptime, OS, CPU, memory, disk, clock, and tool versions); Linux results describe the container, not the Docker host.",
  ];

  return defineExtension({
    name: "slack-brokered-tools",
    sections: [section("brokered_tools", () => guidelines.join("\n"))],
    tools,
  });
}
