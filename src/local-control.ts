import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, stat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { AbuseGate } from "./abuse-gate.ts";
import type {
  ConversationInspector,
  ConversationSummary,
  DirectMessage,
  DirectMessageReceipt,
} from "./agent.ts";
import type { AutomationService } from "./automations.ts";
import type { LocalChannelAdminService } from "./channel-admin-tool.ts";
import type { ConversationCoordinator, ConversationEvent } from "./conversation-coordinator.ts";
import type { DmAuditConversationsPage, DmAuditMessagesPage, DmAuditQuery } from "./dm-audit.ts";
import {
  isLocalRequest,
  LOCAL_OPERATOR_ID,
  LOCAL_PROTOCOL_VERSION,
  type LocalRequest,
  localPayloads,
  MAX_LOCAL_FRAME_BYTES,
  MAX_LOCAL_RESPONSE_BYTES,
  parseLocalPayload,
} from "./local-protocol.ts";
import type { MemoryStore } from "./memory-store.ts";
import type { PersonMatch } from "./people-lookup.ts";
import type { ScheduleInput, ScheduleService } from "./schedules.ts";

export { LOCAL_PROTOCOL_VERSION, MAX_LOCAL_FRAME_BYTES, MAX_LOCAL_RESPONSE_BYTES };

const MAX_LOCAL_CLIENTS = 8;
const MAX_PENDING_REQUESTS = 4;
const MAX_BUFFERED_BYTES = MAX_LOCAL_RESPONSE_BYTES;

interface LocalControlOptions {
  socketPath: string;
  coordinator: ConversationCoordinator;
  inspector?: ConversationInspector;
  sendDirectMessage?: (message: DirectMessage) => Promise<DirectMessageReceipt>;
  leaveChannel?: (channel: string) => Promise<void>;
  channelAdmin?: LocalChannelAdminService;
  listDmAuditConversations?: (cursor?: string) => Promise<DmAuditConversationsPage>;
  auditDmMessages?: (query: DmAuditQuery) => Promise<DmAuditMessagesPage>;
  findPeople?: (query: string) => Promise<PersonMatch[]>;
  schedules?: ScheduleService;
  automations?: AutomationService;
  abuse?: AbuseGate;
  memory?: MemoryStore;
  /**
   * Test seam for simulating a rejected peer. Neither Node nor Bun exposes
   * `SO_PEERCRED`/`getpeereid`, so the real boundary is the owner-only `0700`
   * parent directory and `0600` socket enforced in `prepareSocketPath`.
   */
  acceptPeer?: (socket: Socket) => boolean;
}

interface ClientState {
  socket: Socket;
  chunks: Buffer[];
  bufferedBytes: number;
  pending: number;
  detach?: () => void;
  conversationId?: string;
}

export class LocalControlServer {
  private server?: Server;
  private readonly clients = new Set<ClientState>();

  constructor(private readonly options: LocalControlOptions) {}

  async start(): Promise<void> {
    if (this.server) return;
    await prepareSocketPath(this.options.socketPath);
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    // Bind under a restrictive umask so the socket is never briefly
    // group/world-accessible between listen() and a follow-up chmod.
    const previousUmask = process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.options.socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.server = undefined;
      throw error;
    } finally {
      process.umask(previousUmask);
    }
    await chmod(this.options.socketPath, 0o600);
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    for (const client of this.clients) {
      client.detach?.();
      client.socket.destroy();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      const metadata = await lstat(this.options.socketPath);
      if (metadata.isSocket() && metadata.uid === process.getuid?.()) {
        await unlink(this.options.socketPath);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }

  private accept(socket: Socket): void {
    if (this.clients.size >= MAX_LOCAL_CLIENTS || this.options.acceptPeer?.(socket) === false) {
      socket.destroy();
      return;
    }
    const client: ClientState = { socket, chunks: [], bufferedBytes: 0, pending: 0 };
    this.clients.add(client);
    socket.on("data", (chunk) =>
      this.receive(client, typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    socket.on("close", () => this.disconnect(client));
    socket.on("error", () => this.disconnect(client));
  }

  private receive(client: ClientState, chunk: Buffer): void {
    if (chunk.length === 0) return;

    const firstNewline = chunk.indexOf(10);
    if (firstNewline < 0) {
      if (client.bufferedBytes + chunk.length > MAX_LOCAL_FRAME_BYTES) {
        client.chunks = [];
        client.bufferedBytes = 0;
        this.sendError(client, undefined, "Frame exceeds maximum size");
        client.socket.destroy();
        return;
      }
      client.chunks.push(chunk);
      client.bufferedBytes += chunk.length;
      return;
    }

    const firstFrameLength = client.bufferedBytes + firstNewline;
    if (firstFrameLength > MAX_LOCAL_FRAME_BYTES) {
      client.chunks = [];
      client.bufferedBytes = 0;
      this.sendError(client, undefined, "Frame exceeds maximum size");
      client.socket.destroy();
      return;
    }

    const firstFrame =
      client.chunks.length === 0
        ? chunk.subarray(0, firstNewline)
        : firstNewline === 0
          ? Buffer.concat(client.chunks, client.bufferedBytes)
          : Buffer.concat([...client.chunks, chunk.subarray(0, firstNewline)], firstFrameLength);
    client.chunks = [];
    client.bufferedBytes = 0;
    if (firstFrame.length > 0) void this.handleFrame(client, firstFrame);

    let offset = firstNewline + 1;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      if (newline < 0) {
        const trailing = chunk.subarray(offset);
        if (trailing.length > MAX_LOCAL_FRAME_BYTES) {
          this.sendError(client, undefined, "Frame exceeds maximum size");
          client.socket.destroy();
          return;
        }
        client.chunks.push(trailing);
        client.bufferedBytes = trailing.length;
        return;
      }
      const frame = chunk.subarray(offset, newline);
      offset = newline + 1;
      if (frame.length > MAX_LOCAL_FRAME_BYTES) {
        this.sendError(client, undefined, "Frame exceeds maximum size");
        client.socket.destroy();
        return;
      }
      if (frame.length === 0) continue;
      void this.handleFrame(client, frame);
    }
  }

  private async handleFrame(client: ClientState, frame: Buffer): Promise<void> {
    let request: LocalRequest;
    try {
      const value: unknown = JSON.parse(frame.toString("utf8"));
      if (!isLocalRequest(value)) throw new Error("Invalid protocol request");
      request = value;
    } catch (error) {
      this.sendError(
        client,
        undefined,
        error instanceof Error ? error.message : "Malformed JSON request",
      );
      return;
    }

    if (client.pending >= MAX_PENDING_REQUESTS) {
      this.sendError(client, request.requestId, "Too many pending requests");
      return;
    }
    client.pending++;
    try {
      const result = await this.dispatch(client, request);
      this.send(client, {
        v: LOCAL_PROTOCOL_VERSION,
        type: "response",
        requestId: request.requestId,
        ok: true,
        result,
      });
    } catch (error) {
      this.sendError(
        client,
        request.requestId,
        error instanceof Error ? error.message : "Request failed",
      );
    } finally {
      client.pending--;
    }
  }

  private async dispatch(client: ClientState, request: LocalRequest): Promise<unknown> {
    if (request.type === "list") {
      const summaries = await this.options.coordinator.listConversations();
      const detailed: ConversationSummary[] = [];
      for (let index = 0; index < summaries.length; index += 4) {
        detailed.push(
          ...(await Promise.all(
            summaries.slice(index, index + 4).map((summary) => this.withDetails(summary, 0)),
          )),
        );
      }
      return detailed;
    }
    if (request.type === "attach") {
      if (!request.sessionId) throw new Error("sessionId is required");
      const summaries = await this.options.coordinator.listConversations();
      const matches = summaries.filter(
        ({ sessionId }) =>
          sessionId === request.sessionId || sessionId.startsWith(request.sessionId!),
      );
      if (matches.length === 0) throw new Error("Session not found");
      if (matches.length > 1) throw new Error("Session ID is ambiguous");
      client.detach?.();
      client.conversationId = matches[0]!.conversationId;
      client.detach = this.options.coordinator.subscribe(client.conversationId, (event) =>
        this.sendEvent(client, event),
      );
      const historyLimit = Number.isInteger(request.historyLimit)
        ? Math.max(0, Math.min(100, request.historyLimit!))
        : 20;
      return this.withDetails(matches[0]!, historyLimit);
    }
    if (request.type === "find-people") {
      if (!this.options.findPeople) throw new Error("People lookup is unavailable");
      const { query } = parseLocalPayload(localPayloads.findPeople, request, "query is required");
      return this.options.findPeople(query);
    }
    if (request.type === "dm") {
      if (!this.options.sendDirectMessage) throw new Error("Direct messages are unavailable");
      const { userId, text } = parseLocalPayload(
        localPayloads.dm,
        request,
        "userId and text are required",
      );
      return this.options.sendDirectMessage({ userId, text });
    }
    if (request.type === "channel-leave") {
      const { channel } = parseLocalPayload(
        localPayloads.channelLeave,
        request,
        "A public or private channel ID (C/G) is required",
      );
      if (!this.options.leaveChannel) throw new Error("Channel leave is unavailable");
      await this.options.leaveChannel(channel);
      return { channel };
    }
    if (request.type.startsWith("channel-")) {
      const channelAdmin = this.options.channelAdmin;
      if (!channelAdmin) throw new Error("Channel administration is unavailable");
      if (request.type === "channel-create") {
        const input = parseLocalPayload(
          localPayloads.channelCreate,
          request,
          "Invalid channel creation parameters",
        );
        return channelAdmin.createChannel(input);
      }
      if (request.type === "channel-members") {
        const { channel } = parseLocalPayload(
          localPayloads.channelMembers,
          request,
          "A public or private channel ID (C/G) is required",
        );
        return channelAdmin.members(channel);
      }
      if (request.type === "channel-invite") {
        const { channel, userId } = parseLocalPayload(
          localPayloads.channelMemberMutation,
          request,
          "A channel ID (C/G) and Slack member ID (U/W) are required",
        );
        return channelAdmin.invite(channel, userId);
      }
      if (request.type === "channel-kick") {
        const { channel, userId } = parseLocalPayload(
          localPayloads.channelMemberMutation,
          request,
          "A channel ID (C/G) and Slack member ID (U/W) are required",
        );
        return channelAdmin.kick(channel, userId);
      }
      if (request.type === "channel-topic") {
        const { channel, text } = parseLocalPayload(
          localPayloads.channelMetadata,
          request,
          "A channel ID (C/G) and topic text (1-250 characters) are required",
        );
        return channelAdmin.setTopic(channel, text);
      }
      if (request.type === "channel-purpose") {
        const { channel, text } = parseLocalPayload(
          localPayloads.channelMetadata,
          request,
          "A channel ID (C/G) and purpose text (1-250 characters) are required",
        );
        return channelAdmin.setPurpose(channel, text);
      }
    }
    if (request.type === "dm-audit-conversations") {
      if (!this.options.listDmAuditConversations) throw new Error("DM audit is unavailable");
      const { cursor } = parseLocalPayload(
        localPayloads.dmAuditConversations,
        request,
        "Invalid cursor",
      );
      return this.options.listDmAuditConversations(cursor);
    }
    if (request.type === "dm-audit-messages") {
      if (!this.options.auditDmMessages) throw new Error("DM audit is unavailable");
      const query = parseLocalPayload(
        localPayloads.dmAuditMessages,
        request,
        "Invalid DM audit query",
      );
      return this.options.auditDmMessages({
        channel: query.channel,
        recipientId: query.userId,
        oldest: query.oldest,
        ...(query.latest ? { latest: query.latest } : {}),
        ...(query.threadTs ? { threadTs: query.threadTs } : {}),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      });
    }
    if (request.type.startsWith("abuse-")) {
      const abuse = this.options.abuse;
      if (!abuse) throw new Error("Abuse controls are unavailable");
      if (request.type === "abuse-list") return abuse.snapshot();
      if (typeof request.userId !== "string") throw new Error("userId is required");
      if (request.durationMs !== undefined && typeof request.durationMs !== "number")
        throw new Error("durationMs must be a number");
      if (request.type === "abuse-block") return abuse.block(request.userId, request.durationMs);
      if (request.type === "abuse-unblock") return { removed: abuse.unblock(request.userId) };
      if (request.type === "abuse-grant") {
        if (request.durationMs === undefined) throw new Error("durationMs is required");
        return abuse.grant(request.userId, request.durationMs);
      }
      return { removed: abuse.revoke(request.userId) };
    }
    if (request.type.startsWith("schedule-")) {
      const schedules = this.options.schedules;
      if (!schedules) throw new Error("Schedules are unavailable");
      if (request.type === "schedule-list") return schedules.list(LOCAL_OPERATOR_ID, true);
      if (request.type === "schedule-cancel") {
        if (typeof request.id !== "string") throw new Error("id is required");
        schedules.cancel(request.id, LOCAL_OPERATOR_ID, true);
        return { cancelled: request.id };
      }
      const { userId, text } = parseLocalPayload(
        localPayloads.dm,
        request,
        "userId and text are required",
      );
      const input: ScheduleInput = { userId, text };
      if (request.at !== undefined) {
        if (typeof request.at !== "string") throw new Error("at must be a string");
        input.at = request.at;
      }
      if (request.recurrence !== undefined) {
        input.recurrence = parseLocalPayload(
          localPayloads.scheduleRecurrence,
          request.recurrence,
          "Invalid recurrence",
        );
      }
      if (request.type === "schedule-create") return schedules.create(input, LOCAL_OPERATOR_ID);
      if (typeof request.id !== "string") throw new Error("id is required");
      return schedules.update(request.id, input, LOCAL_OPERATOR_ID, true);
    }
    if (request.type.startsWith("automation-")) {
      const automations = this.options.automations;
      if (!automations) throw new Error("Automations are unavailable");
      if (request.type === "automation-list") return automations.list(LOCAL_OPERATOR_ID, true);
      const { id } = parseLocalPayload(localPayloads.nonEmptyId, request, "id is required");
      if (request.type === "automation-pause")
        return automations.pause(id, LOCAL_OPERATOR_ID, true);
      if (request.type === "automation-resume")
        return automations.resume(id, LOCAL_OPERATOR_ID, true);
      automations.cancel(id, LOCAL_OPERATOR_ID, true);
      return { cancelled: id };
    }
    if (request.type.startsWith("memory-")) {
      const memory = this.options.memory;
      if (!memory) throw new Error("Memory is unavailable");
      if (request.type === "memory-list") {
        const query = parseLocalPayload(
          localPayloads.memoryList,
          request,
          "Invalid memory list query",
        );
        return memory.list(query);
      }
      if (request.type === "memory-search") {
        const query = parseLocalPayload(localPayloads.memorySearch, request, "query is required");
        return memory.search(query.query, {
          kind: query.kind,
          provenance: query.provenance,
          scope: query.scope,
          limit: query.limit,
        });
      }
      if (request.type === "memory-add") {
        const input = parseLocalPayload(localPayloads.memoryAdd, request, "Invalid memory input");
        return memory.save({
          id: input.id,
          kind: input.kind,
          provenance: input.provenance ?? "operator_stated",
          title: input.title,
          body: input.body,
          tags: input.tags,
          scope: input.scope,
          createdBy: LOCAL_OPERATOR_ID,
        });
      }
      const { id } = parseLocalPayload(localPayloads.nonEmptyId, request, "id is required");
      return { id, deleted: memory.forget(id) };
    }
    if (!client.conversationId) throw new Error("Attach to a session first");
    if (request.type === "run") {
      const { prompt } = parseLocalPayload(localPayloads.runPrompt, request, "prompt is required");
      return {
        response: boundedProtocolText(
          await this.options.coordinator.runOperator(client.conversationId, prompt),
        ),
      };
    }
    if (request.type === "status") {
      return {
        status: boundedProtocolText(
          await this.options.coordinator.handleCommand(
            client.conversationId,
            LOCAL_OPERATOR_ID,
            "status",
          ),
        ),
      };
    }
    if (request.type === "cancel") {
      return { cancelled: this.options.coordinator.cancelOperator(client.conversationId) };
    }
    throw new Error("Unsupported request type");
  }

  private async withDetails(
    summary: ConversationSummary,
    historyLimit: number,
  ): Promise<ConversationSummary> {
    if (!this.options.inspector) return summary;
    try {
      return {
        ...summary,
        details: await this.options.inspector.inspectConversation(
          summary.conversationId,
          historyLimit,
        ),
      };
    } catch {
      return summary;
    }
  }

  private sendEvent(client: ClientState, event: ConversationEvent): void {
    this.send(client, { v: LOCAL_PROTOCOL_VERSION, type: "event", event });
  }

  private sendError(client: ClientState, requestId: string | undefined, message: string): void {
    this.send(client, {
      v: LOCAL_PROTOCOL_VERSION,
      type: "response",
      requestId: requestId ?? randomUUID(),
      ok: false,
      error: message,
    });
  }

  private send(client: ClientState, message: unknown): void {
    if (client.socket.destroyed) return;
    const frame = `${JSON.stringify(message)}\n`;
    if (client.socket.writableLength + Buffer.byteLength(frame) > MAX_BUFFERED_BYTES) {
      client.socket.destroy();
      return;
    }
    client.socket.write(frame);
  }

  private disconnect(client: ClientState): void {
    client.detach?.();
    this.clients.delete(client);
  }
}

function boundedProtocolText(text: string): string {
  const maxCharacters = 16_000;
  return text.length <= maxCharacters
    ? text
    : `${text.slice(0, maxCharacters)}\n\n[Local response truncated]`;
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  const parent = dirname(socketPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentMetadata = await stat(parent);
  const uid = process.getuid?.();
  if (!parentMetadata.isDirectory() || (uid !== undefined && parentMetadata.uid !== uid)) {
    throw new Error("Local control socket parent must be an owner-controlled directory");
  }
  await chmod(parent, 0o700);

  let socketMetadata: Stats;
  try {
    socketMetadata = await lstat(socketPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (!socketMetadata.isSocket() || (uid !== undefined && socketMetadata.uid !== uid)) {
    throw new Error("Local control socket path is occupied by an unsafe file");
  }
  if (await socketAcceptsConnections(socketPath)) {
    throw new Error("Another Work Agent process owns the local control socket");
  }
  await unlink(socketPath);
}

async function socketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    });
  });
}
