import { z } from "zod";
import { MAX_CHANNEL_METADATA_CHARACTERS } from "./channel-admin-tool.ts";
import { CHANNEL_ID_PATTERN, MEMBER_ID_PATTERN } from "./config.ts";
import type { ConversationEvent } from "./conversation-coordinator.ts";
import { MEMORY_KINDS, MEMORY_PROVENANCES } from "./memory-store.ts";

export const LOCAL_PROTOCOL_VERSION = 1;
export const MAX_LOCAL_FRAME_BYTES = 64 * 1024;
export const MAX_LOCAL_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Requester ID for local terminal turns. Slack user IDs are uppercase and
 * start with `U`/`W`, so this value cannot collide with one.
 */
export const LOCAL_OPERATOR_ID = "local-operator";

const REQUEST_TYPES = [
  "list",
  "attach",
  "run",
  "status",
  "cancel",
  "dm",
  "channel-leave",
  "channel-create",
  "channel-members",
  "channel-invite",
  "channel-kick",
  "channel-topic",
  "channel-purpose",
  "dm-audit-conversations",
  "dm-audit-messages",
  "find-people",
  "schedule-list",
  "schedule-create",
  "schedule-update",
  "schedule-cancel",
  "automation-list",
  "automation-pause",
  "automation-resume",
  "automation-cancel",
  "abuse-list",
  "abuse-block",
  "abuse-unblock",
  "abuse-grant",
  "abuse-revoke",
  "memory-list",
  "memory-search",
  "memory-add",
  "memory-rm",
] as const;

export type LocalRequestType = (typeof REQUEST_TYPES)[number];

export interface LocalRequest {
  v: typeof LOCAL_PROTOCOL_VERSION;
  type: LocalRequestType;
  requestId: string;
  sessionId?: string;
  prompt?: string;
  historyLimit?: number;
  userId?: string;
  channel?: string;
  name?: string;
  isPrivate?: boolean;
  topic?: string;
  purpose?: string;
  inviteUserIds?: string[];
  oldest?: string;
  latest?: string;
  threadTs?: string;
  cursor?: string;
  query?: string;
  text?: string;
  id?: string;
  at?: string;
  durationMs?: number;
  recurrence?: { time: string; timezone: string; weekdays?: number[] };
  kind?: string;
  provenance?: string;
  title?: string;
  body?: string;
  tags?: string[];
  scope?: string;
  limit?: number;
}

export interface LocalResponse {
  v: typeof LOCAL_PROTOCOL_VERSION;
  type: "response";
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface LocalEventMessage {
  v: typeof LOCAL_PROTOCOL_VERSION;
  type: "event";
  event: ConversationEvent;
}

export type LocalServerMessage = LocalResponse | LocalEventMessage;

const localRequestEnvelopeSchema = z.object({
  v: z.literal(LOCAL_PROTOCOL_VERSION),
  type: z.enum(REQUEST_TYPES),
  requestId: z.string().min(1),
});

const localServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    v: z.literal(LOCAL_PROTOCOL_VERSION),
    type: z.literal("response"),
    requestId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.object({
    v: z.literal(LOCAL_PROTOCOL_VERSION),
    type: z.literal("event"),
    event: z.looseObject({}),
  }),
]);

const finiteNumericString = z.string().refine((value) => Number.isFinite(Number(value)));

export const localPayloads = {
  findPeople: z.object({ query: z.string() }),
  dm: z.object({ userId: z.string(), text: z.string() }),
  channelLeave: z.object({ channel: z.string().regex(CHANNEL_ID_PATTERN) }),
  channelCreate: z.object({
    name: z.string().regex(/^[a-z0-9_-]{1,80}$/),
    isPrivate: z.boolean().optional(),
    topic: z.string().trim().min(1).max(MAX_CHANNEL_METADATA_CHARACTERS).optional(),
    purpose: z.string().trim().min(1).max(MAX_CHANNEL_METADATA_CHARACTERS).optional(),
    inviteUserIds: z.array(z.string().regex(MEMBER_ID_PATTERN)).max(50).optional(),
  }),
  channelMembers: z.object({ channel: z.string().regex(CHANNEL_ID_PATTERN) }),
  channelMemberMutation: z.object({
    channel: z.string().regex(CHANNEL_ID_PATTERN),
    userId: z.string().regex(MEMBER_ID_PATTERN),
  }),
  channelMetadata: z.object({
    channel: z.string().regex(CHANNEL_ID_PATTERN),
    text: z.string().trim().min(1).max(MAX_CHANNEL_METADATA_CHARACTERS),
  }),
  dmAuditConversations: z.object({ cursor: z.string().optional() }),
  dmAuditMessages: z
    .object({
      channel: z.string().regex(/^D[A-Z0-9]+$/),
      userId: z.string().regex(/^[UW][A-Z0-9]+$/),
      oldest: finiteNumericString,
      latest: finiteNumericString.optional(),
      threadTs: z
        .string()
        .regex(/^\d+\.\d+$/)
        .optional(),
      cursor: z.string().optional(),
    })
    .refine((value) => value.cursor === undefined || value.threadTs !== undefined),
  scheduleRecurrence: z.object({
    time: z.string(),
    timezone: z.string(),
    weekdays: z.array(z.number()).optional(),
  }),
  nonEmptyId: z.object({ id: z.string().min(1) }),
  runPrompt: z.object({ prompt: z.string().refine((value) => value.trim().length > 0) }),
  memoryList: z.object({
    kind: z.enum(MEMORY_KINDS).optional(),
    provenance: z.enum(MEMORY_PROVENANCES).optional(),
    scope: z.string().min(1).max(120).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  memorySearch: z.object({
    query: z.string().min(1).max(200),
    kind: z.enum(MEMORY_KINDS).optional(),
    provenance: z.enum(MEMORY_PROVENANCES).optional(),
    scope: z.string().min(1).max(120).optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  memoryAdd: z.object({
    id: z.string().min(3).max(64).optional(),
    kind: z.enum(MEMORY_KINDS),
    provenance: z.enum(MEMORY_PROVENANCES).optional(),
    title: z.string().min(1).max(200),
    body: z.string().min(1).max(8_000),
    tags: z.array(z.string().min(1).max(40)).max(16).optional(),
    scope: z.string().min(1).max(120).optional(),
  }),
};

export function parseLocalPayload<T>(
  schema: z.ZodType<T>,
  value: unknown,
  errorMessage: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(errorMessage);
  return parsed.data;
}

export function isLocalRequest(value: unknown): value is LocalRequest {
  return localRequestEnvelopeSchema.safeParse(value).success;
}

export function isLocalServerMessage(value: unknown): value is LocalServerMessage {
  return localServerMessageSchema.safeParse(value).success;
}
