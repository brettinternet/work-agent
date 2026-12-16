#!/usr/bin/env bun
import { createInterface } from "node:readline";
import type { AbuseSnapshot } from "./abuse-gate.ts";
import type { ConversationSummary, DirectMessageReceipt } from "./agent.ts";
import type { Automation } from "./automations.ts";
import {
  type ChannelInviteReceipt,
  type ChannelKickReceipt,
  type ChannelMembersResult,
  type ChannelPurposeReceipt,
  type ChannelTopicReceipt,
  type CreateChannelResult,
  MAX_CHANNEL_METADATA_CHARACTERS,
} from "./channel-admin-tool.ts";
import { CHANNEL_ID_PATTERN, defaultSocketPath, MEMBER_ID_PATTERN } from "./config.ts";
import type { ConversationEvent } from "./conversation-coordinator.ts";
import type { DmAuditConversationsPage, DmAuditMessage, DmAuditMessagesPage } from "./dm-audit.ts";
import { IDENTITY_USAGE, runIdentityCommand } from "./identity-cli.ts";
import { LocalClient } from "./local-client.ts";
import {
  MEMORY_KINDS,
  MEMORY_PROVENANCES,
  type MemoryItem,
  type MemoryKind,
  type MemoryProvenance,
} from "./memory-store.ts";
import type { Schedule, ScheduleInput } from "./schedules.ts";

const USAGE = "Usage: work-agent --help";
const HELP = `Usage: work-agent [--socket <path>] <command> [options]

Sessions
  sessions                         List active conversations
  attach <session-id>              Join a session and send prompts
    --history <0-100>              Show recent messages (default: 20)
    --no-history                   Skip recent messages

Channels
  channel create <name> [--public] [--topic <text>] [--purpose <text>] [--invite <U...>]
                                    Create a Slack channel (private by default)
  channel members <channel-id>     List members of a dedicated channel
  channel invite <channel-id> <user-id>
                                    Invite a user to a dedicated channel
  channel kick <channel-id> <user-id>
                                    Remove a user from a dedicated channel
  channel topic <channel-id> <text...>
                                    Set a dedicated channel's topic
  channel purpose <channel-id> <text...>
                                    Set a dedicated channel's purpose
  channel leave <channel-id>       Leave a public or private channel (C/G ID)

Messages
  dm <slack-user-id> <message...>  Send a DM as the bot
  dm audit                         Show the 100 most recent bot-authored DMs
    --since <date-or-ISO-offset>   Show all DMs since a UTC date or timestamp
    --to <slack-user-id>           Filter by recipient
    --json                         Output JSON Lines

Schedules
  schedule list                    List schedules
  schedule cancel <id>             Cancel a schedule
  schedule add <user-id> <when> <message...>
  schedule update <id> <user-id> <when> <message...>
    <when> is one of:
      --at <ISO-offset>            Send once at a date and time
      --daily <HH:mm> --tz <zone>  Repeat daily in an IANA time zone
      --weekly <0-6,...> --time <HH:mm> --tz <zone>
                                    Repeat on weekdays (0 = Sunday)

Automations
  automation list                  List watches/automations
  automation pause <id>            Pause an automation
  automation resume <id>           Resume a paused automation
  automation cancel <id>           Cancel an automation

Abuse controls
  abuse list                       Show blocks, grants, and recent abuse events
  abuse block <user-id> [--for <duration>]
                                    Block a user (permanent unless --for)
  abuse unblock <user-id>          Remove a block or cooldown
  abuse grant <user-id> [--for <duration>]
                                    Authorize elevated budgets (default 1h, max 24h)
  abuse revoke <user-id>           Remove an elevated-budget grant
    <duration> is <n>m, <n>h, or <n>d

Identities
  identities scan                  Match Git authors to Slack users
  identities list                  List explicit identity mappings
  identities link <slack-user-id> <git-email> [--global]
                                    Save an identity mapping

Memory
  memory list [--kind <kind>] [--provenance <prov>] [--scope <scope>] [--limit <1-100>]
                                    List durable team memories
  memory search <query...> [--kind <kind>] [--provenance <prov>] [--scope <scope>] [--limit <1-30>]
                                    Full-text search team memories
  memory add --title <title> [--kind <kind>] [--provenance <prov>] [--tags <a,b>] [--scope <scope>] [--id <id>] <body...>
                                    Save a team memory (default kind: note, provenance: operator_stated)
  memory rm <id>                   Remove a team memory by ID

Options
  --socket <path>                  Use a different local service socket
  -h, --help                       Show this help (no service needed)`;

function isHelpTokens(rawArgs: readonly string[], tokens: readonly string[]): boolean {
  if (tokens.length === 0) return rawArgs.length === 0;
  // Flag-like words after a DM recipient are message text.
  if (tokens[0] === "dm" && tokens[1] !== "audit" && tokens.length > 2) return false;
  return tokens.some((arg) => arg === "--help" || arg === "-h");
}

function terminalText(text: string): string {
  return (
    text
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences before terminal display
      .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|[@-_])/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII/C1 control characters before terminal display
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
  );
}

function terminalLine(text: string): string {
  return terminalText(text).replace(/\s+/g, " ").trim();
}

function formatAge(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export function formatSessions(sessions: ConversationSummary[], now = Date.now()): string[] {
  const labels = sessions.map((session) =>
    terminalLine(session.details?.label ?? session.conversationId),
  );
  const conversationWidth = Math.max("CONVERSATION".length, ...labels.map((label) => label.length));
  const participantLabels = sessions.map(
    (session) =>
      session.details?.participants.map(({ name }) => terminalLine(name)).join(", ") || "-",
  );
  const participantWidth = Math.max(
    "PARTICIPANTS".length,
    ...participantLabels.map((label) => label.length),
  );
  return [
    `SESSION   ${"CONVERSATION".padEnd(conversationWidth)} ${"PARTICIPANTS".padEnd(participantWidth)} STATE      LAST ACTIVE`,
    ...sessions.map(
      (session, index) =>
        `${session.sessionId.slice(0, 8).padEnd(9)} ${labels[index]!.padEnd(conversationWidth)} ${participantLabels[index]!.padEnd(participantWidth)} ${session.state.padEnd(10)} ${formatAge(session.lastActiveAt, now)}`,
    ),
  ];
}

export function formatHistory(session: ConversationSummary): string[] {
  const details = session.details;
  if (!details) return [];
  const lines = [terminalLine(details.label)];
  const participants = details.participants.map((participant) =>
    participant.handle
      ? `${terminalLine(participant.name)} (@${terminalLine(participant.handle)}, ${terminalLine(participant.id)})`
      : `${terminalLine(participant.name)} (${terminalLine(participant.id)})`,
  );
  if (participants.length > 0) lines.push(`Participants: ${participants.join(", ")}`);
  if (details.permalink) lines.push(`Slack: ${terminalLine(details.permalink)}`);
  if (details.historyUnavailable) lines.push(terminalLine(details.historyUnavailable));
  if (details.history.length > 0) {
    lines.push("── recent history ──");
    for (const entry of details.history) {
      const time = Number.isFinite(entry.timestamp)
        ? new Date(entry.timestamp).toISOString().replace("T", " ").slice(0, 19)
        : "unknown time";
      lines.push(`[${time}] ${terminalLine(entry.authorName)}> ${terminalText(entry.text)}`);
      for (const attachment of entry.attachments ?? []) {
        lines.push(`  attachment: ${terminalLine(attachment.name)}`);
      }
    }
    lines.push("── live events ──");
  }
  return lines;
}

export class ConversationEventFormatter {
  private readonly queuedPrompts = new Map<string, number>();

  format(event: ConversationEvent): string[] {
    if (event.type === "response") return [`agent> ${terminalText(event.response ?? "")}`];
    if (event.type === "failure") {
      return [`agent error> ${terminalText(event.error ?? "request failed")}`];
    }
    if (event.type === "warning") {
      return [`warning> ${terminalText(event.error ?? "warning")}`];
    }
    if (event.type !== "queued" && event.type !== "started") return [];

    const prompt = this.promptLine(event);
    if (!prompt) return event.type === "started" ? ["agent> Working…"] : [];
    const key = `${event.requesterKind}\0${event.promptExcerpt}`;
    if (event.type === "queued") {
      this.queuedPrompts.set(key, (this.queuedPrompts.get(key) ?? 0) + 1);
      return [prompt];
    }

    const queued = this.queuedPrompts.get(key) ?? 0;
    if (queued <= 1) this.queuedPrompts.delete(key);
    else this.queuedPrompts.set(key, queued - 1);
    return queued > 0 ? ["agent> Working…"] : [prompt, "agent> Working…"];
  }

  private promptLine(event: ConversationEvent): string | undefined {
    if (!event.requesterKind || event.promptExcerpt === undefined) return undefined;
    const label = event.requesterKind === "operator" ? "operator" : "user";
    return `${label}> ${terminalLine(event.promptExcerpt)}`;
  }
}

function printSessions(sessions: ConversationSummary[]): void {
  for (const line of formatSessions(sessions)) console.log(line);
}

async function attach(
  client: LocalClient,
  sessionId: string,
  historyLimit?: number,
): Promise<void> {
  const session = (await client.request("attach", {
    sessionId,
    historyLimit,
  })) as ConversationSummary;
  console.log(`Attached to ${session.conversationId}`);
  for (const line of formatHistory(session)) console.log(line);
  console.log("Enter a prompt, /status, /cancel, or /quit.");
  const formatter = new ConversationEventFormatter();
  client.onEvent = (event) => {
    for (const line of formatter.format(event)) {
      if (event.type === "failure" || event.type === "warning") console.error(line);
      else console.log(line);
    }
  };

  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "operator> ",
  });
  input.prompt();
  input.on("line", async (line) => {
    const value = line.trim();
    try {
      if (value === "/quit") {
        input.close();
        return;
      }
      if (value === "/status") {
        const result = (await client.request("status")) as { status: string };
        console.log(result.status);
      } else if (value === "/cancel") {
        const result = (await client.request("cancel")) as { cancelled: boolean };
        console.log(result.cancelled ? "Cancellation requested." : "No active request.");
      } else if (value) {
        await client.request("run", { prompt: value });
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Request failed");
    }
    input.prompt();
  });
  await new Promise<void>((resolve) => input.once("close", resolve));
}

export interface DmAuditOptions {
  oldest: string;
  recentOnly: boolean;
  userId?: string;
  json: boolean;
}

const ABUSE_TYPES = {
  list: "abuse-list",
  block: "abuse-block",
  unblock: "abuse-unblock",
  grant: "abuse-grant",
  revoke: "abuse-revoke",
} as const;

const AUTOMATION_TYPES = {
  list: "automation-list",
  pause: "automation-pause",
  resume: "automation-resume",
  cancel: "automation-cancel",
} as const;

export type ParsedCliCommand =
  | { command: "help"; socketPath?: string }
  | { command: "sessions"; socketPath?: string }
  | { command: "attach"; sessionId: string; historyLimit?: number; socketPath?: string }
  | { command: "leave"; channelId: string; socketPath?: string }
  | {
      command: "channel";
      type:
        | "channel-create"
        | "channel-members"
        | "channel-invite"
        | "channel-kick"
        | "channel-topic"
        | "channel-purpose";
      channelId?: string;
      userId?: string;
      text?: string;
      name?: string;
      isPrivate?: boolean;
      topic?: string;
      purpose?: string;
      inviteUserIds?: string[];
      socketPath?: string;
    }
  | { command: "dm"; userId: string; text: string; socketPath?: string }
  | ({ command: "dm-audit"; socketPath?: string } & DmAuditOptions)
  | {
      command: "schedule";
      type: "schedule-list" | "schedule-create" | "schedule-update" | "schedule-cancel";
      id?: string;
      input?: ScheduleInput;
      socketPath?: string;
    }
  | {
      command: "automation";
      type: (typeof AUTOMATION_TYPES)[keyof typeof AUTOMATION_TYPES];
      id?: string;
      socketPath?: string;
    }
  | {
      command: "abuse";
      type: (typeof ABUSE_TYPES)[keyof typeof ABUSE_TYPES];
      userId?: string;
      durationMs?: number;
      socketPath?: string;
    }
  | {
      command: "memory";
      type: "memory-list" | "memory-search" | "memory-add" | "memory-rm";
      id?: string;
      query?: string;
      kind?: MemoryKind;
      provenance?: MemoryProvenance;
      title?: string;
      body?: string;
      tags?: string[];
      scope?: string;
      limit?: number;
      socketPath?: string;
    }
  | { command: "identities"; args: string[]; socketPath?: string };

function extractLeadingSocket(args: readonly string[]): {
  socketPath?: string;
  tokens: string[];
} {
  const tokens = [...args];
  let socketPath: string | undefined;
  if (tokens[0] === "--socket") {
    socketPath = tokens[1];
    tokens.splice(0, 2);
    if (!socketPath) throw new Error("--socket requires a path");
  } else if (tokens[0]?.startsWith("--socket=")) {
    socketPath = tokens.shift()!.slice("--socket=".length);
    if (!socketPath) throw new Error("--socket requires a path");
  }
  return { socketPath, tokens };
}

function parseHistoryLimit(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) throw new Error("--history requires 0-100");
  const limit = Number(raw);
  if (limit > 100) throw new Error("--history requires 0-100");
  return limit;
}

function parseScheduleSubcommand(
  tokens: string[],
  socketPath?: string,
): Extract<ParsedCliCommand, { command: "schedule" }> {
  const verb = tokens.shift();
  if (verb === "list" && tokens.length === 0)
    return { command: "schedule", socketPath, type: "schedule-list" };
  if (verb === "cancel" && tokens.length === 1)
    return { command: "schedule", socketPath, type: "schedule-cancel", id: tokens[0] };
  if (verb !== "add" && verb !== "update") throw new Error(USAGE);
  const id = verb === "update" ? tokens.shift() : undefined;
  const userId = tokens.shift();
  if (!userId || (verb === "update" && !id)) throw new Error(USAGE);
  let at: string | undefined;
  let time: string | undefined;
  let timezone: string | undefined;
  let weekdays: number[] | undefined;
  let scheduleKind: "daily" | "weekly" | undefined;
  while (tokens[0]?.startsWith("--")) {
    const flag = tokens.shift();
    const value = tokens.shift();
    if (!value) throw new Error(`${flag} requires a value`);
    if (flag === "--at") at = value;
    else if (flag === "--daily") {
      scheduleKind = "daily";
      time = value;
    } else if (flag === "--weekly") {
      scheduleKind = "weekly";
      weekdays = value.split(",").map(Number);
    } else if (flag === "--time") time = value;
    else if (flag === "--tz") timezone = value;
    else throw new Error(USAGE);
  }
  const text = tokens.join(" ").trim();
  if (
    !text ||
    (at
      ? Boolean(scheduleKind || time || timezone || weekdays)
      : !scheduleKind || !time || !timezone) ||
    (scheduleKind === "weekly" && !weekdays)
  )
    throw new Error(USAGE);
  const input: ScheduleInput = {
    userId,
    text,
    ...(at
      ? { at }
      : { recurrence: { time: time!, timezone: timezone!, ...(weekdays ? { weekdays } : {}) } }),
  };
  return {
    command: "schedule",
    socketPath,
    type: verb === "add" ? "schedule-create" : "schedule-update",
    id,
    input,
  };
}

function parseAutomationSubcommand(
  tokens: string[],
  socketPath?: string,
): Extract<ParsedCliCommand, { command: "automation" }> {
  const verb = tokens.shift();
  if (!verb || !(verb in AUTOMATION_TYPES)) throw new Error(USAGE);
  const type = AUTOMATION_TYPES[verb as keyof typeof AUTOMATION_TYPES];
  if (type === "automation-list") {
    if (tokens.length > 0) throw new Error(USAGE);
    return { command: "automation", socketPath, type };
  }
  const id = tokens.shift();
  if (!id || id.startsWith("--") || tokens.length > 0) throw new Error(USAGE);
  return { command: "automation", socketPath, type, id };
}

function parseAbuseSubcommand(
  tokens: string[],
  socketPath?: string,
): Extract<ParsedCliCommand, { command: "abuse" }> {
  const verb = tokens.shift();
  if (!verb || !(verb in ABUSE_TYPES)) throw new Error(USAGE);
  const type = ABUSE_TYPES[verb as keyof typeof ABUSE_TYPES];
  if (type === "abuse-list") {
    if (tokens.length > 0) throw new Error(USAGE);
    return { command: "abuse", socketPath, type };
  }
  const userId = tokens.shift();
  if (!userId || userId.startsWith("--")) throw new Error(USAGE);
  let durationMs: number | undefined;
  if (tokens[0] === "--for" && (type === "abuse-block" || type === "abuse-grant")) {
    const match = /^(\d+)([mhd])$/.exec(tokens[1] ?? "");
    if (!match) throw new Error("--for requires a duration such as 30m, 2h, or 1d");
    durationMs = Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m"];
    tokens.splice(0, 2);
  }
  if (tokens.length > 0) throw new Error(USAGE);
  if (type === "abuse-grant") durationMs ??= 3_600_000;
  return {
    command: "abuse",
    socketPath,
    type,
    userId,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function parseDmAuditSubcommand(
  tokens: string[],
  socketPath?: string,
): Extract<ParsedCliCommand, { command: "dm-audit" }> {
  let since: string | undefined;
  let userId: string | undefined;
  let json = false;
  while (tokens.length > 0) {
    const flag = tokens.shift();
    if (flag === "--json" && !json) json = true;
    else if (flag === "--since" && !since) {
      since = tokens.shift();
      if (!since) throw new Error(USAGE);
    } else if (flag === "--to" && !userId) {
      userId = tokens.shift();
      if (!userId) throw new Error(USAGE);
    } else throw new Error(USAGE);
  }
  if (
    (since !== undefined &&
      (!(
        /^\d{4}-\d{2}-\d{2}$/.test(since) ||
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(since)
      ) ||
        !Number.isFinite(Date.parse(since)))) ||
    (userId !== undefined && !/^[UW][A-Z0-9]+$/.test(userId))
  )
    throw new Error(USAGE);
  if (
    since &&
    /^\d{4}-\d{2}-\d{2}$/.test(since) &&
    new Date(Date.parse(since)).toISOString().slice(0, 10) !== since
  )
    throw new Error(USAGE);
  const sinceMs = since ? Date.parse(since) : undefined;
  if (sinceMs !== undefined && sinceMs > Date.now())
    throw new Error("--since must not be in the future");
  return {
    command: "dm-audit",
    socketPath,
    oldest: sinceMs === undefined ? "0" : String(sinceMs / 1_000 - 0.000001),
    recentOnly: sinceMs === undefined,
    userId,
    json,
  };
}

function parseMemoryLimit(raw: string | undefined, max: number): number {
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`--limit requires 1-${max}`);
  const limit = Number(raw);
  if (limit < 1 || limit > max) throw new Error(`--limit requires 1-${max}`);
  return limit;
}

function parseMemoryKind(raw: string | undefined): MemoryKind {
  if (!raw || !MEMORY_KINDS.includes(raw as MemoryKind)) {
    throw new Error(`--kind must be one of: ${MEMORY_KINDS.join(", ")}`);
  }
  return raw as MemoryKind;
}

function parseMemoryProvenance(raw: string | undefined): MemoryProvenance {
  if (!raw || !MEMORY_PROVENANCES.includes(raw as MemoryProvenance)) {
    throw new Error(`--provenance must be one of: ${MEMORY_PROVENANCES.join(", ")}`);
  }
  return raw as MemoryProvenance;
}

function parseMemorySubcommand(
  tokens: string[],
  socketPath?: string,
): Extract<ParsedCliCommand, { command: "memory" }> {
  const verb = tokens.shift();
  if (verb === "rm") {
    const id = tokens.shift();
    if (!id || id.startsWith("--") || tokens.length > 0) throw new Error(USAGE);
    return { command: "memory", socketPath, type: "memory-rm", id };
  }
  if (verb === "list") {
    let kind: MemoryKind | undefined;
    let provenance: MemoryProvenance | undefined;
    let scope: string | undefined;
    let limit: number | undefined;
    while (tokens.length > 0) {
      const flag = tokens.shift();
      const value = tokens.shift();
      if (flag === "--kind") kind = parseMemoryKind(value);
      else if (flag === "--provenance") provenance = parseMemoryProvenance(value);
      else if (flag === "--scope" && value) scope = value;
      else if (flag === "--limit") limit = parseMemoryLimit(value, 100);
      else throw new Error(USAGE);
    }
    return { command: "memory", socketPath, type: "memory-list", kind, provenance, scope, limit };
  }
  if (verb === "search") {
    let kind: MemoryKind | undefined;
    let provenance: MemoryProvenance | undefined;
    let scope: string | undefined;
    let limit: number | undefined;
    const queryParts: string[] = [];
    while (tokens.length > 0) {
      const token = tokens.shift()!;
      if (token === "--kind") kind = parseMemoryKind(tokens.shift());
      else if (token === "--provenance") provenance = parseMemoryProvenance(tokens.shift());
      else if (token === "--scope") {
        const value = tokens.shift();
        if (!value) throw new Error("--scope requires a value");
        scope = value;
      } else if (token === "--limit") limit = parseMemoryLimit(tokens.shift(), 30);
      else if (token.startsWith("--")) throw new Error(USAGE);
      else queryParts.push(token);
    }
    const query = queryParts.join(" ").trim();
    if (!query) throw new Error(USAGE);
    return {
      command: "memory",
      socketPath,
      type: "memory-search",
      query,
      kind,
      provenance,
      scope,
      limit,
    };
  }
  if (verb === "add") {
    let id: string | undefined;
    let kind: MemoryKind = "note";
    let provenance: MemoryProvenance = "operator_stated";
    let title: string | undefined;
    let tags: string[] | undefined;
    let scope: string | undefined;
    while (tokens[0]?.startsWith("--")) {
      const flag = tokens.shift();
      const value = tokens.shift();
      if (!value) throw new Error(`${flag} requires a value`);
      if (flag === "--id") id = value;
      else if (flag === "--kind") kind = parseMemoryKind(value);
      else if (flag === "--provenance") provenance = parseMemoryProvenance(value);
      else if (flag === "--title") title = value;
      else if (flag === "--tags") {
        tags = value
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean);
      } else if (flag === "--scope") scope = value;
      else throw new Error(USAGE);
    }
    const body = tokens.join(" ").trim();
    if (!title?.trim() || !body) throw new Error(USAGE);
    return {
      command: "memory",
      socketPath,
      type: "memory-add",
      ...(id ? { id } : {}),
      kind,
      provenance,
      title: title.trim(),
      body,
      ...(tags?.length ? { tags } : {}),
      ...(scope ? { scope } : {}),
    };
  }
  throw new Error(USAGE);
}

const CHANNEL_NAME_PATTERN = /^[a-z0-9_-]{1,80}$/;

function parseChannelSubcommand(
  tokens: string[],
  socketPath?: string,
): Extract<ParsedCliCommand, { command: "leave" | "channel" }> {
  const verb = tokens.shift();
  if (verb === "leave") {
    if (tokens.length !== 1 || !CHANNEL_ID_PATTERN.test(tokens[0]!)) throw new Error(USAGE);
    return { command: "leave", channelId: tokens[0]!, socketPath };
  }
  if (verb === "create") {
    const name = tokens.shift();
    if (!name || name.startsWith("--") || !CHANNEL_NAME_PATTERN.test(name)) {
      throw new Error(USAGE);
    }
    let isPrivate = true;
    let topic: string | undefined;
    let purpose: string | undefined;
    const inviteUserIds: string[] = [];
    while (tokens.length > 0) {
      const flag = tokens.shift();
      if (flag === "--public") {
        isPrivate = false;
      } else if (flag === "--topic") {
        const value = tokens.shift()?.trim();
        if (!value || value.length > MAX_CHANNEL_METADATA_CHARACTERS) throw new Error(USAGE);
        topic = value;
      } else if (flag === "--purpose") {
        const value = tokens.shift()?.trim();
        if (!value || value.length > MAX_CHANNEL_METADATA_CHARACTERS) throw new Error(USAGE);
        purpose = value;
      } else if (flag === "--invite") {
        const raw = tokens.shift();
        if (!raw) throw new Error(USAGE);
        const ids = raw
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        if (ids.length === 0 || ids.some((id) => !MEMBER_ID_PATTERN.test(id))) {
          throw new Error(USAGE);
        }
        inviteUserIds.push(...ids);
      } else {
        throw new Error(USAGE);
      }
    }
    return {
      command: "channel",
      type: "channel-create",
      name,
      isPrivate,
      ...(topic ? { topic } : {}),
      ...(purpose ? { purpose } : {}),
      ...(inviteUserIds.length > 0 ? { inviteUserIds: [...new Set(inviteUserIds)] } : {}),
      socketPath,
    };
  }
  if (verb === "members") {
    if (tokens.length !== 1 || !CHANNEL_ID_PATTERN.test(tokens[0]!)) throw new Error(USAGE);
    return { command: "channel", type: "channel-members", channelId: tokens[0]!, socketPath };
  }
  if (verb === "invite" || verb === "kick") {
    if (
      tokens.length !== 2 ||
      !CHANNEL_ID_PATTERN.test(tokens[0]!) ||
      !MEMBER_ID_PATTERN.test(tokens[1]!)
    ) {
      throw new Error(USAGE);
    }
    return {
      command: "channel",
      type: verb === "invite" ? "channel-invite" : "channel-kick",
      channelId: tokens[0]!,
      userId: tokens[1]!,
      socketPath,
    };
  }
  if (verb === "topic" || verb === "purpose") {
    const channelId = tokens.shift();
    const text = tokens.join(" ").trim();
    if (
      !channelId ||
      !CHANNEL_ID_PATTERN.test(channelId) ||
      !text ||
      text.length > MAX_CHANNEL_METADATA_CHARACTERS
    ) {
      throw new Error(USAGE);
    }
    return {
      command: "channel",
      type: verb === "topic" ? "channel-topic" : "channel-purpose",
      channelId,
      text,
      socketPath,
    };
  }
  throw new Error(USAGE);
}

export function parseArguments(args: readonly string[]): ParsedCliCommand {
  const { socketPath, tokens } = extractLeadingSocket(args);
  if (isHelpTokens(args, tokens)) return { command: "help", socketPath };
  const [command, ...rest] = tokens;
  if (!command) throw new Error(USAGE);

  if (command === "identities") return { command: "identities", args: rest, socketPath };
  if (command === "schedule") return parseScheduleSubcommand(rest, socketPath);
  if (command === "automation") return parseAutomationSubcommand(rest, socketPath);
  if (command === "abuse") return parseAbuseSubcommand(rest, socketPath);
  if (command === "memory") return parseMemorySubcommand(rest, socketPath);
  if (command === "sessions") {
    if (rest.length > 0) throw new Error(USAGE);
    return { command: "sessions", socketPath };
  }
  if (command === "attach") {
    let sessionId: string | undefined;
    let historyLimit: number | undefined;
    for (let index = 0; index < rest.length; index++) {
      const value = rest[index]!;
      if (value === "--no-history") {
        historyLimit = 0;
      } else if (value === "--history") {
        historyLimit = parseHistoryLimit(rest[++index]);
      } else if (value.startsWith("--history=")) {
        historyLimit = parseHistoryLimit(value.slice("--history=".length));
      } else if (value.startsWith("--") || sessionId !== undefined) {
        throw new Error(USAGE);
      } else {
        sessionId = value;
      }
    }
    if (!sessionId) throw new Error(USAGE);
    return { command: "attach", sessionId, socketPath, historyLimit };
  }
  if (command === "channel") return parseChannelSubcommand(rest, socketPath);
  if (command === "dm") {
    if (rest[0] === "audit") return parseDmAuditSubcommand(rest.slice(1), socketPath);
    const userId = rest[0];
    const text = rest.slice(1).join(" ").trim();
    if (!userId || !text) throw new Error(USAGE);
    return { command: "dm", userId, text, socketPath };
  }
  throw new Error(USAGE);
}

function printAbuse(snapshot: AbuseSnapshot): void {
  const time = (at?: number) => (at === undefined ? "permanent" : new Date(at).toISOString());
  for (const block of snapshot.blocks)
    console.log(`${block.kind} ${block.userId} until ${time(block.until)}`);
  for (const grant of snapshot.grants)
    console.log(`elevated ${grant.userId} until ${time(grant.until)}`);
  for (const event of snapshot.events)
    console.log(
      `[${time(event.lastAt)}] ${event.reason} ${event.user} ${terminalLine(event.conversation)}${event.count > 1 ? ` x${event.count}` : ""}`,
    );
  if (snapshot.blocks.length + snapshot.grants.length + snapshot.events.length === 0)
    console.log("No blocks, grants, or abuse events.");
}

function printAutomations(automations: Automation[]): void {
  if (automations.length === 0) {
    console.log("No automations.");
    return;
  }
  for (const item of automations) {
    console.log(
      `${item.id} ${item.status} ${item.source.kind}:${terminalLine(item.source.id)} ${terminalLine(item.condition.field)}=${terminalLine(item.condition.equals)} ${item.recipientId} next=${item.nextAt} expires=${item.expiresAt}${item.failures > 0 ? ` failures=${item.failures}` : ""}`,
    );
  }
}

function printMemories(items: MemoryItem[]): void {
  if (items.length === 0) {
    console.log("No memories.");
    return;
  }
  for (const item of items) {
    const meta = [
      item.kind,
      item.provenance,
      ...(item.scope ? [`scope=${terminalLine(item.scope)}`] : []),
      ...(item.tags.length > 0 ? [`tags=${item.tags.map(terminalLine).join(",")}`] : []),
    ].join(" ");
    console.log(`${item.id} [${meta}] ${terminalLine(item.title)}`);
    console.log(`  ${terminalLine(item.body)}`);
  }
}

const MAX_RECENT_DM_AUDIT_MESSAGES = 100;

export async function auditDms(
  client: LocalClient,
  options: DmAuditOptions,
  print: (line: string) => void = console.log,
): Promise<void> {
  let cursor: string | undefined;
  let count = 0;
  const recent: DmAuditMessage[] = [];
  let recentWatermark: string | undefined;
  const until = String(Date.now() / 1_000);
  const effectiveOldest = (): string =>
    recentWatermark !== undefined && Number(recentWatermark) > Number(options.oldest)
      ? recentWatermark
      : options.oldest;
  do {
    const page = (await client.request("dm-audit-conversations", {
      cursor,
    })) as DmAuditConversationsPage;
    for (const conversation of page.conversations) {
      if (options.userId && options.userId !== conversation.recipientId) continue;
      let latest: string | undefined = until;
      let heading = false;
      const emitMessage = (message: DmAuditMessage): void => {
        if (options.recentOnly) {
          if (recentWatermark !== undefined && Number(message.ts) <= Number(recentWatermark)) {
            return;
          }
          recent.push(message);
          if (recent.length >= MAX_RECENT_DM_AUDIT_MESSAGES) {
            recent.sort((a, b) => Number(b.ts) - Number(a.ts));
            if (recent.length > MAX_RECENT_DM_AUDIT_MESSAGES) recent.pop();
            recentWatermark = recent[MAX_RECENT_DM_AUDIT_MESSAGES - 1]?.ts;
          }
          return;
        }
        count++;
        if (options.json) print(JSON.stringify(message));
        else {
          if (!heading) {
            print(`── ${terminalLine(message.recipientId)} ──`);
            heading = true;
          }
          print(
            `[${new Date(Number(message.ts) * 1_000).toISOString()}] ${terminalText(message.text).replace(/\n/g, "\n    ")}`,
          );
          print(`  ${terminalLine(message.permalink)}`);
        }
      };
      do {
        const history = (await client.request("dm-audit-messages", {
          channel: conversation.channel,
          userId: conversation.recipientId,
          oldest: effectiveOldest(),
          latest,
        })) as DmAuditMessagesPage;
        if (!Array.isArray(history.threads))
          throw new Error("DM audit requires a newer running Work Agent; restart the service");
        for (const message of history.messages) emitMessage(message);
        for (const threadTs of history.threads) {
          let threadOldest = effectiveOldest();
          if (Number(threadOldest) >= Number(until)) continue;
          let threadCursor: string | undefined;
          for (;;) {
            const replies = (await client.request("dm-audit-messages", {
              channel: conversation.channel,
              userId: conversation.recipientId,
              oldest: threadOldest,
              latest: until,
              threadTs,
              cursor: threadCursor,
            })) as DmAuditMessagesPage;
            for (const message of replies.messages) emitMessage(message);
            const floor = effectiveOldest();
            if (replies.nextOldest) {
              threadOldest =
                Number(floor) > Number(replies.nextOldest) ? floor : replies.nextOldest;
            } else if (Number(floor) > Number(threadOldest)) {
              threadOldest = floor;
            }
            threadCursor = replies.nextCursor;
            if (!threadCursor && !replies.nextOldest) break;
            if (
              replies.nextLatest &&
              recentWatermark !== undefined &&
              Number(replies.nextLatest) <= Number(recentWatermark)
            ) {
              break;
            }
            if (!threadCursor && Number(threadOldest) >= Number(until)) break;
          }
        }
        latest = history.nextLatest;
      } while (
        latest &&
        (recentWatermark === undefined || Number(latest) > Number(recentWatermark))
      );
    }
    cursor = page.nextCursor;
  } while (cursor);
  if (options.recentOnly) {
    recent.sort((a, b) => Number(b.ts) - Number(a.ts));
    for (const message of recent) {
      if (options.json) print(JSON.stringify(message));
      else {
        print(
          `[${new Date(Number(message.ts) * 1_000).toISOString()}] ${terminalLine(message.recipientId)}: ${terminalText(message.text).replace(/\n/g, "\n    ")}`,
        );
        print(`  ${terminalLine(message.permalink)}`);
      }
    }
    count = recent.length;
  }
  if (!count && !options.json) print("No bot-authored DMs found.");
}

export async function main(args: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseArguments(args);
  if (parsed.command === "help") {
    console.log(HELP);
    return;
  }
  if (parsed.command === "identities") {
    await runIdentityCommand(parsed.args, { botToken: process.env.SLACK_BOT_TOKEN });
    return;
  }
  const socketPath =
    parsed.socketPath ?? (process.env.WORK_AGENT_SOCKET_PATH?.trim() || defaultSocketPath());
  let client: LocalClient;
  try {
    client = await LocalClient.connect(socketPath);
  } catch {
    throw new Error(`Cannot connect to Work Agent at ${socketPath}`);
  }
  try {
    if (parsed.command === "dm-audit") {
      await auditDms(client, parsed);
    } else if (parsed.command === "schedule") {
      const result = await client.request(parsed.type, {
        ...(parsed.id ? { id: parsed.id } : {}),
        ...parsed.input,
      });
      if (parsed.type === "schedule-list") {
        for (const item of result as Schedule[])
          console.log(
            `${item.id} ${item.status} ${item.nextAt} ${item.userId} ${item.recurrence ? `${item.recurrence.time} ${item.recurrence.timezone} ${item.recurrence.weekdays?.join(",") ?? "daily"}` : "once"} ${terminalLine(item.text)}${item.lastError ? ` [last error: ${terminalLine(item.lastError)}]` : ""}`,
          );
      } else if (parsed.type === "schedule-cancel") console.log(`Cancelled ${parsed.id}`);
      else {
        const item = result as Schedule;
        console.log(`Scheduled ${item.id} for ${item.nextAt}`);
      }
    } else if (parsed.command === "automation") {
      const result = await client.request(parsed.type, parsed.id ? { id: parsed.id } : {});
      if (parsed.type === "automation-list") printAutomations(result as Automation[]);
      else if (parsed.type === "automation-cancel") console.log(`Cancelled ${parsed.id}`);
      else {
        const item = result as Automation;
        console.log(`${parsed.type === "automation-pause" ? "Paused" : "Resumed"} ${item.id}`);
      }
    } else if (parsed.command === "abuse") {
      const result = await client.request(parsed.type, {
        ...(parsed.userId ? { userId: parsed.userId } : {}),
        ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
      });
      if (parsed.type === "abuse-list") printAbuse(result as AbuseSnapshot);
      else if (parsed.type === "abuse-unblock" || parsed.type === "abuse-revoke")
        console.log(
          (result as { removed: boolean }).removed ? `Updated ${parsed.userId}` : "No change",
        );
      else {
        const until = (result as { until?: number }).until;
        console.log(
          `${parsed.type === "abuse-block" ? "Blocked" : "Elevated"} ${parsed.userId} until ${until === undefined ? "removed" : new Date(until).toISOString()}`,
        );
      }
    } else if (parsed.command === "memory") {
      const result = await client.request(parsed.type, {
        ...(parsed.id ? { id: parsed.id } : {}),
        ...(parsed.query ? { query: parsed.query } : {}),
        ...(parsed.kind ? { kind: parsed.kind } : {}),
        ...(parsed.provenance ? { provenance: parsed.provenance } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.body ? { body: parsed.body } : {}),
        ...(parsed.tags ? { tags: parsed.tags } : {}),
        ...(parsed.scope ? { scope: parsed.scope } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      });
      if (parsed.type === "memory-list" || parsed.type === "memory-search") {
        printMemories(result as MemoryItem[]);
      } else if (parsed.type === "memory-add") {
        const item = result as MemoryItem;
        console.log(
          `Saved ${item.id} [${item.kind} ${item.provenance}] ${terminalLine(item.title)}`,
        );
      } else {
        const { id, deleted } = result as { id: string; deleted: boolean };
        console.log(deleted ? `Removed ${id}` : `Memory not found: ${id}`);
      }
    } else if (parsed.command === "sessions") {
      printSessions((await client.request("list")) as ConversationSummary[]);
    } else if (parsed.command === "leave") {
      await client.request("channel-leave", { channel: parsed.channelId });
      console.log(`Left channel ${parsed.channelId}`);
    } else if (parsed.command === "channel") {
      if (parsed.type === "channel-create") {
        const result = (await client.request("channel-create", {
          name: parsed.name,
          isPrivate: parsed.isPrivate,
          ...(parsed.topic ? { topic: parsed.topic } : {}),
          ...(parsed.purpose ? { purpose: parsed.purpose } : {}),
          ...(parsed.inviteUserIds ? { inviteUserIds: parsed.inviteUserIds } : {}),
        })) as CreateChannelResult;
        console.log(
          `Created ${result.isPrivate ? "private" : "public"} channel #${terminalLine(result.name)} (${result.channelId})`,
        );
        for (const warning of result.warnings) {
          console.log(`Warning: ${terminalLine(warning)}`);
        }
        console.log(
          `Add ${result.channelId} to SLACK_DEDICATED_CHANNEL_IDS and restart Work Agent to enable dedicated channel mode and channel administration.`,
        );
      } else if (parsed.type === "channel-members") {
        const result = (await client.request("channel-members", {
          channel: parsed.channelId,
        })) as ChannelMembersResult;
        if (result.members.length === 0) {
          console.log(`No members in ${result.channel}.`);
        } else {
          for (const member of result.members) {
            const handle = member.handle ? ` (@${terminalLine(member.handle)})` : "";
            const flags = [
              ...(member.operator ? ["operator"] : []),
              ...(member.allowed ? ["allowed"] : ["not-allowed"]),
              ...(member.isBot ? ["bot"] : []),
            ].join(", ");
            console.log(`${member.id} ${terminalLine(member.name)}${handle} [${flags}]`);
          }
          if (result.truncated) {
            console.log("Member list was truncated at the pagination limit.");
          }
        }
      } else if (parsed.type === "channel-invite") {
        const receipt = (await client.request("channel-invite", {
          channel: parsed.channelId,
          userId: parsed.userId,
        })) as ChannelInviteReceipt;
        console.log(
          `Invited ${terminalLine(receipt.userName)} (${receipt.userId}) to ${receipt.channel}`,
        );
        if (receipt.warning) console.log(`Warning: ${terminalLine(receipt.warning)}`);
      } else if (parsed.type === "channel-kick") {
        const receipt = (await client.request("channel-kick", {
          channel: parsed.channelId,
          userId: parsed.userId,
        })) as ChannelKickReceipt;
        const label = receipt.userName
          ? `${terminalLine(receipt.userName)} (${receipt.userId})`
          : receipt.userId;
        console.log(`Removed ${label} from ${receipt.channel}`);
      } else if (parsed.type === "channel-topic") {
        const receipt = (await client.request("channel-topic", {
          channel: parsed.channelId,
          text: parsed.text,
        })) as ChannelTopicReceipt;
        console.log(`Updated topic for ${receipt.channel}: ${terminalLine(receipt.topic)}`);
      } else {
        const receipt = (await client.request("channel-purpose", {
          channel: parsed.channelId,
          text: parsed.text,
        })) as ChannelPurposeReceipt;
        console.log(`Updated purpose for ${receipt.channel}: ${terminalLine(receipt.purpose)}`);
      }
    } else if (parsed.command === "dm") {
      const receipt = (await client.request("dm", {
        userId: parsed.userId,
        text: parsed.text,
      })) as DirectMessageReceipt;
      console.log(`Sent to ${terminalLine(receipt.recipientName)} (${receipt.recipientId})`);
    } else {
      await attach(client, parsed.sessionId, parsed.historyLimit);
    }
  } finally {
    client.close();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "work-agent failed";
    console.error(
      message === USAGE || message === IDENTITY_USAGE ? `Invalid arguments. ${USAGE}` : message,
    );
    process.exitCode = 1;
  });
}
