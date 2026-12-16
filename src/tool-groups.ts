import {
  type ConversationId,
  defineExtension,
  defineTool,
  type Extension,
  section,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { AGENT_LOGS_TOOL } from "./agent-logs.ts";
import { AUTOMATION_TOOL } from "./automation-tool.ts";
import { CHANNEL_ADMIN_TOOL } from "./channel-admin-tool.ts";
import { DIRECT_MESSAGE_TOOL } from "./direct-message-tool.ts";
import { ESCALATE_TO_OPERATOR_TOOL } from "./escalation.ts";
import { GITHUB_PR_TOOL } from "./github-pr-tool.ts";
import { MEMORY_READ_TOOL_NAMES, MEMORY_WRITE_TOOL_NAMES } from "./memory-tools.ts";
import { SCHEDULE_TOOL } from "./schedule-tool.ts";
import { SLACK_UPLOAD_TOOL } from "./slack-upload-tool.ts";
import { THREAD_FILE_TOOL, THREAD_HISTORY_TOOL } from "./thread-history-tool.ts";
import { VISUAL_TOOL } from "./visuals.ts";
import { WEB_FETCH_TOOL } from "./web-fetch.ts";

export const ENABLE_TOOLS_TOOL = "enable_tools";

export interface ToolGroupSpec {
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
  readonly operatorOnly?: boolean;
}

export interface McpCatalogToolRef {
  readonly serverName: string;
  readonly localName: string;
  readonly remoteName?: string;
}

const CORE_TOOL_NAMES = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
  "git_inspect",
  THREAD_HISTORY_TOOL,
  THREAD_FILE_TOOL,
  ...MEMORY_READ_TOOL_NAMES,
  ENABLE_TOOLS_TOOL,
]);

const STATIC_GROUPS: ReadonlyArray<ToolGroupSpec> = [
  {
    id: "git_insights",
    summary: "Repository personality, birthday, activity sparklines, milestones, and Git trivia",
    tools: ["repo_fun"],
  },
  {
    id: "system",
    summary:
      "Read benign, redacted host or container-runtime facts (battery, battery health, power settings, thermal pressure, displays, uptime, OS, kernel, CPU, memory, disk/volumes, clock, runtime/dev tool versions, service health)",
    tools: ["system_info"],
  },
  {
    id: "github",
    summary:
      "Read-only GitHub pull request inspection (list, view, commits, files, diff, checks, comments, reviews, file)",
    tools: [GITHUB_PR_TOOL],
  },
  {
    id: "schedules",
    summary: "Create, list, replace, or cancel scheduled private Slack messages",
    tools: [SCHEDULE_TOOL],
  },
  {
    id: "automations",
    summary: "Create, list, pause, resume, or cancel private status watches (Linear/GitHub)",
    tools: [AUTOMATION_TOOL],
  },
  {
    id: "direct_message",
    summary: "Send a private Slack direct message from the bot to one workspace user",
    tools: [DIRECT_MESSAGE_TOOL],
  },
  {
    id: "visuals",
    summary:
      "Render and upload typed PNG charts (bar, line, timeline, stats), workspace images, SVG diagrams, and generated text files (Markdown, CSV, JSON, plain text) to the active Slack thread or DM",
    tools: [VISUAL_TOOL, SLACK_UPLOAD_TOOL],
  },
  {
    id: "escalation",
    summary: "Send a one-way urgent notification to the service operator outside Slack",
    tools: [ESCALATE_TO_OPERATOR_TOOL],
  },
  {
    id: "memory_write",
    summary:
      "Create, update, or delete durable team memory items and operator-curated Markdown files (restricted to configured operators)",
    tools: [...MEMORY_WRITE_TOOL_NAMES],
    operatorOnly: true,
  },
  {
    id: "ops",
    summary: "Read bounded, redacted service logs (restricted to configured operators)",
    tools: [AGENT_LOGS_TOOL],
    operatorOnly: true,
  },
  {
    id: "channel_admin",
    summary:
      "List members, invite or remove users, and set topic or purpose on configured dedicated Slack channels (restricted to configured operators)",
    tools: [CHANNEL_ADMIN_TOOL],
    operatorOnly: true,
  },
  {
    id: "web",
    summary:
      "Fetch readable text or supported images (PNG, JPEG, GIF, WebP) from public HTTP(S) URLs with SSRF protection (opt-in)",
    tools: [WEB_FETCH_TOOL],
  },
];

function cleanMcpServerId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export interface ToolGroupResolution {
  readonly tools: string[];
  readonly unknown: string[];
  readonly matchedGroups: string[];
}

export interface ToolCatalog {
  readonly allTools: readonly string[];
  readonly coreTools: readonly string[];
  readonly groups: readonly ToolGroupSpec[];
  readonly groupById: ReadonlyMap<string, ToolGroupSpec>;
  /** Resolves group IDs (or "all" / "core") into unique registered tool names. */
  resolveGroups(
    requested: readonly string[],
    options?: { exclude?: ReadonlySet<string>; isOperator?: boolean },
  ): ToolGroupResolution;
  /** Renders a compact system-prompt catalog of lazy tool groups. */
  renderCatalogPrompt(options?: { isOperator?: boolean }): string;
}

export function buildToolCatalog(
  registeredToolNames: readonly string[],
  mcpTools: readonly McpCatalogToolRef[] = [],
): ToolCatalog {
  const uniqueNames = [...new Set(registeredToolNames)];
  const registeredSet = new Set(uniqueNames);
  const assigned = new Set<string>();
  const groups: ToolGroupSpec[] = [];

  for (const name of uniqueNames) {
    if (CORE_TOOL_NAMES.has(name)) {
      assigned.add(name);
    }
  }

  for (const spec of STATIC_GROUPS) {
    const present = spec.tools.filter((name) => registeredSet.has(name));
    if (present.length === 0) continue;
    for (const name of present) assigned.add(name);
    groups.push({
      id: spec.id,
      summary: spec.summary,
      tools: present,
      ...(spec.operatorOnly ? { operatorOnly: true } : {}),
    });
  }

  // Group discovered MCP tools by their configured server name.
  const mcpByGroup = new Map<string, { serverLabel: string; tools: string[]; labels: string[] }>();
  for (const mcpTool of mcpTools) {
    if (!registeredSet.has(mcpTool.localName) || assigned.has(mcpTool.localName)) continue;
    const serverId = cleanMcpServerId(mcpTool.serverName);
    const groupId = serverId ? `mcp_${serverId}` : "mcp";
    assigned.add(mcpTool.localName);
    const entry = mcpByGroup.get(groupId) ?? {
      serverLabel: mcpTool.serverName,
      tools: [],
      labels: [],
    };
    entry.tools.push(mcpTool.localName);
    entry.labels.push(mcpTool.remoteName ?? mcpTool.localName);
    mcpByGroup.set(groupId, entry);
  }

  // Fallback for any remaining registered `mcp_*` tools passed without explicit metadata.
  for (const name of uniqueNames) {
    if (assigned.has(name) || !name.startsWith("mcp_")) continue;
    const rest = name.slice(4);
    const sep = rest.indexOf("_");
    const serverId = sep > 0 ? cleanMcpServerId(rest.slice(0, sep)) : "";
    const groupId = serverId ? `mcp_${serverId}` : "mcp";
    const suffix = sep > 0 ? rest.slice(sep + 1) : rest;
    assigned.add(name);
    const entry = mcpByGroup.get(groupId) ?? {
      serverLabel: serverId || "mcp",
      tools: [],
      labels: [],
    };
    entry.tools.push(name);
    entry.labels.push(suffix || name);
    mcpByGroup.set(groupId, entry);
  }

  for (const [groupId, entry] of mcpByGroup) {
    const preview =
      entry.labels.length <= 6
        ? entry.labels.join(", ")
        : `${entry.labels.slice(0, 6).join(", ")} (+${entry.labels.length - 6} more)`;
    groups.push({
      id: groupId,
      summary: `Read-only MCP server \`${entry.serverLabel}\` tools: ${preview}`,
      tools: entry.tools,
    });
  }

  // Any remaining custom/unknown tool stays in core so nothing is ever silently hidden.
  const coreTools = uniqueNames.filter((name) => CORE_TOOL_NAMES.has(name) || !assigned.has(name));
  const groupById = new Map(groups.map((group) => [group.id, group]));

  return {
    allTools: uniqueNames,
    coreTools,
    groups,
    groupById,
    resolveGroups(requested, options) {
      const exclude = options?.exclude;
      const allowOperatorOnly = options?.isOperator !== false;
      const operatorOnlyTools = new Set<string>();
      if (!allowOperatorOnly) {
        for (const group of groups) {
          if (group.operatorOnly) {
            for (const name of group.tools) operatorOnlyTools.add(name);
          }
        }
      }
      const resolved = new Set<string>();
      const unknown: string[] = [];
      const matchedGroups: string[] = [];

      for (const raw of requested) {
        const key = raw.trim().toLowerCase();
        if (!key) {
          unknown.push(raw);
          continue;
        }
        if (key === "all") {
          for (const name of uniqueNames) {
            if (!exclude?.has(name) && !operatorOnlyTools.has(name)) resolved.add(name);
          }
          for (const group of groups) {
            if (allowOperatorOnly || !group.operatorOnly) matchedGroups.push(group.id);
          }
          continue;
        }
        if (key === "core") {
          for (const name of coreTools) {
            if (!exclude?.has(name)) resolved.add(name);
          }
          matchedGroups.push("core");
          continue;
        }
        const group = groupById.get(key);
        if (group && (allowOperatorOnly || !group.operatorOnly)) {
          matchedGroups.push(group.id);
          for (const name of group.tools) {
            if (!exclude?.has(name)) resolved.add(name);
          }
          continue;
        }
        unknown.push(raw);
      }

      return {
        tools: [...resolved],
        unknown,
        matchedGroups: [...new Set(matchedGroups)],
      };
    },
    renderCatalogPrompt(options) {
      const allowOperatorOnly = options?.isOperator !== false;
      const visibleGroups = groups.filter((group) => allowOperatorOnly || !group.operatorOnly);
      if (visibleGroups.length === 0) return "";
      const lines = [
        `Optional tool groups are lazy-loaded to keep turns fast. Call \`${ENABLE_TOOLS_TOOL}\` with one or more group IDs below when a request might need them (they attach immediately on the next step)—do not assume a listed capability is unavailable without enabling its group first:`,
        ...visibleGroups.map((group) => `- \`${group.id}\`: ${group.summary}`),
      ];
      return lines.join("\n");
    },
  };
}

type EnableToolsDetails =
  | {
      error: string;
      message: string;
      unknown_groups: string[];
      available_groups: string[];
    }
  | {
      enabled_groups: string[];
      added_tools: string[];
    };

export interface EnableToolsOptions {
  isOperator?: (conversationId: ConversationId | undefined) => boolean;
}

export function createEnableToolsTool(
  catalog: ToolCatalog,
  options?: EnableToolsOptions,
): ToolRegistration<any, any> {
  return defineTool({
    name: ENABLE_TOOLS_TOOL,
    description:
      "Lazy-load one or more configured optional tool groups into this conversation for immediate use on the next step. Pass group IDs from the tool_groups catalog (e.g. ['github', 'schedules', 'mcp_linear']) or ['all'].",
    parameters: Type.Object(
      {
        groups: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          minItems: 1,
          maxItems: 12,
          description: "Tool group IDs to enable in this conversation.",
        }),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args, api): Promise<ToolExecutionResult<EnableToolsDetails>> {
      const isOperator = options?.isOperator ? options.isOperator(api.conversationId) : true;
      const { tools, unknown, matchedGroups } = catalog.resolveGroups(args.groups, { isOperator });
      const availableGroups = catalog.groups
        .filter((group) => isOperator || !group.operatorOnly)
        .map((group) => group.id);
      if (unknown.length > 0 || tools.length === 0) {
        const payload = {
          error: "unknown_or_disabled_tool_groups",
          message:
            unknown.length > 0
              ? `Unknown or disabled tool group(s): ${unknown.join(", ")}. Available groups: ${availableGroups.join(", ") || "none"}.`
              : `No matching tool groups found. Available groups: ${availableGroups.join(", ") || "none"}.`,
          unknown_groups: unknown,
          available_groups: availableGroups,
        };
        return {
          isError: true,
          output: [{ type: "text", text: JSON.stringify(payload) }],
          details: payload,
        };
      }
      const payload = {
        enabled_groups: matchedGroups,
        added_tools: tools,
      };
      return {
        output: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
        control: {
          addTools: tools,
        },
      };
    },
  });
}

export function toolGroupsExtension(
  catalog: ToolCatalog,
  options?: EnableToolsOptions,
): Extension<ToolRegistration<any, any>> {
  return defineExtension({
    name: "slack-tool-groups",
    sections:
      catalog.groups.length > 0
        ? [
            section("tool_groups", (input) => {
              const isOperator = options?.isOperator
                ? options.isOperator(input.conversationId)
                : true;
              return catalog.renderCatalogPrompt({ isOperator }) || undefined;
            }),
          ]
        : [],
    tools: [createEnableToolsTool(catalog, options)],
  });
}
