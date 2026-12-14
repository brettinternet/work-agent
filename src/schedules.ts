import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { DirectMessage } from "./agent.ts";
import { MAX_DIRECT_MESSAGE_CHARACTERS } from "./direct-message-tool.ts";
import { LOCAL_OPERATOR_ID } from "./local-protocol.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";
import { migrateAppDatabase } from "./storage/app-db.ts";

export const TERMINAL_SCHEDULE_RETENTION_MS = 7 * 86_400_000;
export const MAX_RETAINED_TERMINAL_SCHEDULES = 200;

export type Recurrence = { time: string; timezone: string; weekdays?: number[] };
export interface Schedule {
  id: string;
  creatorId: string;
  authorId: string;
  userId: string;
  text: string;
  nextAt: string;
  recurrence?: Recurrence;
  status: "active" | "completed" | "failed";
  finishedAt?: string;
  lastError?: string;
}
export interface ScheduleInput {
  userId: string;
  text: string;
  at?: string;
  recurrence?: Recurrence;
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function validateRecurrence(value: Recurrence): void {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time))
    throw new Error("time must be HH:mm (24-hour)");
  if (!validZone(value.timezone)) throw new Error("timezone must be a valid IANA timezone");
  if (
    value.weekdays !== undefined &&
    (value.weekdays.length === 0 ||
      value.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6))
  ) {
    throw new Error("weekdays must be days 0-6 (Sunday-Saturday)");
  }
}

interface LocalDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function readLocalDateTime(formatter: Intl.DateTimeFormat, timestamp: number): LocalDateTime {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatter.formatToParts(timestamp)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

function utcOffsetMs(formatter: Intl.DateTimeFormat, timestamp: number): number {
  const wholeSecond = Math.floor(timestamp / 1000) * 1000;
  const parts = readLocalDateTime(formatter, wholeSecond);
  return (
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    wholeSecond
  );
}

/** The first local wall-clock minute strictly after `after`. Nonexistent DST times are skipped. */
export function nextOccurrence(recurrence: Recurrence, after: number, skipDateAt?: number): string {
  validateRecurrence(recurrence);
  const [targetHour, targetMinute] = recurrence.time.split(":").map(Number) as [number, number];
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: recurrence.timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const start = readLocalDateTime(formatter, after);
  const anchorOffset =
    Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute, start.second) -
    Math.floor(after / 1000) * 1000;
  const skip = skipDateAt === undefined ? undefined : readLocalDateTime(formatter, skipDateAt);

  // Eight calendar days includes at least one occurrence for every weekly weekday, even across DST.
  for (let dayOffset = 0; dayOffset < 8; dayOffset++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + dayOffset));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (skip && year === skip.year && month === skip.month && day === skip.day) continue;
    if (recurrence.weekdays !== undefined && !recurrence.weekdays.includes(date.getUTCDay()))
      continue;

    const wallUtc = Date.UTC(year, month - 1, day, targetHour, targetMinute, 0);
    const guess = wallUtc - anchorOffset;
    const offBefore = utcOffsetMs(formatter, guess - 3 * 3_600_000);
    const offAfter = utcOffsetMs(formatter, guess + 3 * 3_600_000);
    const first = wallUtc - offBefore;
    const second = wallUtc - offAfter;
    const candidates =
      first === second ? [first] : first < second ? [first, second] : [second, first];

    for (const candidate of candidates) {
      if (candidate <= after) continue;
      const resolved = readLocalDateTime(formatter, candidate);
      if (
        resolved.year === year &&
        resolved.month === month &&
        resolved.day === day &&
        resolved.hour === targetHour &&
        resolved.minute === targetMinute
      ) {
        return new Date(candidate).toISOString();
      }
    }
  }
  throw new Error("No occurrence found in the next eight days");
}

interface ScheduleRow {
  id: string;
  creator_id: string;
  author_id: string;
  user_id: string;
  text: string;
  next_at: string;
  recurrence_json: string | null;
  status: "active" | "completed" | "failed";
  finished_at: string | null;
  last_error: string | null;
}

export class ScheduleService {
  private readonly items = new Map<string, Schedule>();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private retryNotBefore = 0;
  private stopped = true;
  constructor(
    private readonly db: Database,
    private readonly send: (message: DirectMessage, creatorId?: string) => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly canRun: (creatorId: string) => boolean | Promise<boolean> = () => true,
    private readonly log: LogWriter = writeStructuredLog,
  ) {
    migrateAppDatabase(this.db, this.now);
    const rows = this.db
      .prepare(
        `SELECT id, creator_id, author_id, user_id, text, next_at,
                recurrence_json, status, finished_at, last_error
         FROM schedules`,
      )
      .all() as ScheduleRow[];
    for (const row of rows) {
      const recurrence = row.recurrence_json
        ? (JSON.parse(row.recurrence_json) as Recurrence)
        : undefined;
      const item: Schedule = {
        id: row.id,
        creatorId: row.creator_id,
        authorId: row.author_id,
        userId: row.user_id,
        text: row.text,
        nextAt: row.next_at,
        ...(recurrence ? { recurrence } : {}),
        status: row.status,
        ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
        ...(row.last_error !== null ? { lastError: row.last_error } : {}),
      };
      this.items.set(item.id, item);
    }
    for (const id of this.prunedItems().prunedIds) this.items.delete(id);
  }

  start(): void {
    this.stopped = false;
    this.arm();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  list(actor: string, admin = false): Schedule[] {
    return [...this.items.values()]
      .filter((item) => admin || item.creatorId === actor)
      .sort((a, b) => a.nextAt.localeCompare(b.nextAt))
      .map((item) => structuredClone(item));
  }

  create(input: ScheduleInput, actor: string): Schedule {
    if (this.list(actor).filter((item) => item.status === "active").length >= 100)
      throw new Error("Maximum 100 active schedules per creator");
    const item = this.build(input, actor);
    this.items.set(item.id, item);
    try {
      this.save();
    } catch (error) {
      this.items.delete(item.id);
      throw error;
    }
    this.arm();
    return structuredClone(item);
  }

  update(id: string, input: ScheduleInput, actor: string, admin = false): Schedule {
    const previous = this.require(id, actor, admin);
    const item = this.build(
      { ...input, userId: input.userId || previous.userId },
      previous.creatorId,
      id,
      actor,
    );
    this.items.set(id, item);
    try {
      this.save();
    } catch (error) {
      this.items.set(id, previous);
      throw error;
    }
    this.arm();
    return structuredClone(item);
  }

  cancel(id: string, actor: string, admin = false): void {
    const previous = this.require(id, actor, admin);
    this.items.delete(id);
    try {
      this.save();
    } catch (error) {
      this.items.set(id, previous);
      throw error;
    }
    this.arm();
  }

  private require(id: string, actor: string, admin: boolean): Schedule {
    const item = this.items.get(id);
    if (!item || (!admin && item.creatorId !== actor)) throw new Error("Schedule not found");
    return item;
  }

  private build(
    input: ScheduleInput,
    creatorId: string,
    id: string = randomUUID(),
    authorId = creatorId,
  ): Schedule {
    const userId = input.userId.trim().replace(/^<@([A-Z0-9]+)>$/, "$1");
    if (!/^[UW][A-Z0-9]{2,}$/.test(userId)) throw new Error("Recipient must be a Slack member ID");
    const text = input.text.trim();
    if (!text || text.length > MAX_DIRECT_MESSAGE_CHARACTERS)
      throw new Error(`Text must be 1-${MAX_DIRECT_MESSAGE_CHARACTERS} characters`);
    if (Boolean(input.at) === Boolean(input.recurrence))
      throw new Error("Specify exactly one of at or recurrence");
    let nextAt: string;
    if (input.at) {
      const match =
        /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::(\d\d)(?:\.\d{1,3})?)?(Z|([+-])(\d\d):(\d\d))$/.exec(
          input.at,
        );
      if (!match) throw new Error("at must be an ISO timestamp with timezone");
      const timestamp = Date.parse(input.at);
      const offsetMinutes =
        match[3] === "Z"
          ? 0
          : (match[4] === "+" ? 1 : -1) * (Number(match[5]) * 60 + Number(match[6]));
      if (
        Math.abs(offsetMinutes) > 23 * 60 + 59 ||
        !Number.isFinite(timestamp) ||
        new Date(timestamp + offsetMinutes * 60_000).toISOString().slice(0, 19) !==
          `${match[1]}:${match[2] ?? "00"}`
      )
        throw new Error("at must be a valid ISO timestamp with timezone");
      if (timestamp <= this.now()) throw new Error("at must be a future timestamp");
      nextAt = new Date(timestamp).toISOString();
    } else {
      nextAt = nextOccurrence(input.recurrence!, this.now());
    }
    return {
      id,
      creatorId,
      authorId,
      userId,
      text,
      nextAt,
      ...(input.recurrence ? { recurrence: input.recurrence } : {}),
      status: "active",
    };
  }

  private prunedItems(): { kept: Schedule[]; prunedIds: string[] } {
    const cutoff = this.now() - TERMINAL_SCHEDULE_RETENTION_MS;
    const active: Schedule[] = [];
    const recentTerminal: Array<{ item: Schedule; finishedAt: number }> = [];
    const prunedIds: string[] = [];
    for (const item of this.items.values()) {
      if (item.status === "active") {
        active.push(item);
        continue;
      }
      const finishedAt = Date.parse(item.finishedAt ?? item.nextAt);
      const timestamp = Number.isFinite(finishedAt) ? finishedAt : 0;
      if (timestamp < cutoff) prunedIds.push(item.id);
      else recentTerminal.push({ item, finishedAt: timestamp });
    }
    if (recentTerminal.length > MAX_RETAINED_TERMINAL_SCHEDULES) {
      recentTerminal.sort((a, b) => b.finishedAt - a.finishedAt);
      for (const entry of recentTerminal.splice(MAX_RETAINED_TERMINAL_SCHEDULES)) {
        prunedIds.push(entry.item.id);
      }
    }
    return {
      kept: [...active, ...recentTerminal.map((entry) => entry.item)],
      prunedIds,
    };
  }

  private save(): void {
    const { kept, prunedIds } = this.prunedItems();
    const clear = this.db.prepare("DELETE FROM schedules");
    const insert = this.db.prepare(
      `INSERT INTO schedules (
        id, creator_id, author_id, user_id, text, next_at,
        recurrence_json, status, finished_at, last_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      clear.run();
      for (const item of kept) {
        insert.run(
          item.id,
          item.creatorId,
          item.authorId,
          item.userId,
          item.text,
          item.nextAt,
          item.recurrence ? JSON.stringify(item.recurrence) : null,
          item.status,
          item.finishedAt ?? null,
          item.lastError ?? null,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
    for (const id of prunedIds) this.items.delete(id);
    this.retryNotBefore = 0;
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped || this.running) return;
    const due = Math.min(
      ...[...this.items.values()]
        .filter((item) => item.status === "active")
        .map((item) => Date.parse(item.nextAt)),
    );
    if (Number.isFinite(due)) {
      this.timer = setTimeout(
        () => {
          this.running = this.dispatch()
            .catch((error) => {
              // Never spin on a due slot that could not be committed to disk.
              this.retryNotBefore = this.now() + 60_000;
              this.log({
                event: "operator_error",
                component: "schedules",
                message: "Schedule dispatcher retrying after error",
                error_type: error instanceof Error ? error.name : "UnknownError",
              });
            })
            .finally(() => {
              this.running = undefined;
              this.arm();
            });
        },
        Math.min(Math.max(0, due - this.now(), this.retryNotBefore - this.now()), 2_147_483_647),
      );
    }
  }

  private async dispatch(): Promise<void> {
    for (const item of this.items.values()) {
      if (this.stopped || item.status !== "active" || Date.parse(item.nextAt) > this.now())
        continue;
      if (item.creatorId !== LOCAL_OPERATOR_ID && !(await this.canRun(item.creatorId))) {
        const previousStatus = item.status;
        const previousNextAt = item.nextAt;
        const previousFinishedAt = item.finishedAt;
        const previousError = item.lastError;
        if (item.recurrence)
          item.nextAt = nextOccurrence(item.recurrence, this.now(), Date.parse(item.nextAt));
        else {
          item.status = "failed";
          item.finishedAt = new Date(this.now()).toISOString();
        }
        item.lastError = "Schedule creator is not allowed";
        try {
          this.save();
        } catch (error) {
          item.status = previousStatus;
          item.nextAt = previousNextAt;
          item.finishedAt = previousFinishedAt;
          item.lastError = previousError;
          throw error;
        }
        continue;
      }
      // Commit the claimed slot before calling Slack: restart cannot send the same slot twice.
      const claimedAt = Date.parse(item.nextAt);
      const previousStatus = item.status;
      const previousNextAt = item.nextAt;
      const previousFinishedAt = item.finishedAt;
      if (item.recurrence) item.nextAt = nextOccurrence(item.recurrence, this.now(), claimedAt);
      else {
        item.status = "completed";
        item.finishedAt = new Date(this.now()).toISOString();
      }
      try {
        this.save();
      } catch (error) {
        item.status = previousStatus;
        item.nextAt = previousNextAt;
        item.finishedAt = previousFinishedAt;
        throw error;
      }
      try {
        await this.send(
          { userId: item.userId, text: item.text },
          item.authorId === LOCAL_OPERATOR_ID ? undefined : item.authorId,
        );
        delete item.lastError;
      } catch (error) {
        item.lastError = error instanceof Error ? error.message : "Delivery failed";
        if (!item.recurrence) {
          item.status = "failed";
          item.finishedAt = new Date(this.now()).toISOString();
        }
        this.log({
          event: "operator_error",
          component: "schedules",
          message: "Scheduled DM delivery failed",
          error_type: error instanceof Error ? error.name : "UnknownError",
        });
      }
      this.save();
    }
  }
}
