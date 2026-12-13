import { randomUUID } from "node:crypto";
import { z } from "zod";
import { JsonStateStore } from "./json-file.ts";
import { type LogWriter, writeStructuredLog } from "./log.ts";

export interface Observation {
  fields: Record<string, string>;
  url: string;
}
export interface AutomationSource {
  read(id: string, signal?: AbortSignal): Promise<Observation>;
  fields: readonly string[];
  validId(id: string): boolean;
  validCondition?(field: string, equals: string): boolean;
}
export interface Automation {
  id: string;
  creatorId: string;
  source: { kind: string; id: string };
  condition: { field: string; equals: string };
  recipientId: string;
  lastValue: string;
  nextAt: string;
  expiresAt: string;
  status: "active" | "paused" | "completed";
  completedAt?: string;
  failures: number;
  errorNotified: boolean;
}
export interface AutomationInput {
  source: { kind: string; id: string };
  condition: { field: string; equals: string };
}

const INTERVAL_MS = 15 * 60_000;
const LIFETIME_MS = 30 * 86_400_000;
export const COMPLETED_AUTOMATION_RETENTION_MS = 7 * 86_400_000;
export const MAX_RETAINED_COMPLETED_AUTOMATIONS = 200;

const isoDateString = z.string().refine((value) => Number.isFinite(Date.parse(value)));

const storedAutomationSchema = z.object({
  id: z.string(),
  creatorId: z.string(),
  source: z.object({ kind: z.string(), id: z.string() }),
  condition: z.object({ field: z.string(), equals: z.string() }),
  recipientId: z.string(),
  lastValue: z.string(),
  nextAt: isoDateString,
  expiresAt: isoDateString,
  status: z.enum(["active", "paused", "completed"]),
  completedAt: isoDateString.optional(),
  failures: z.number().int().nonnegative(),
  errorNotified: z.boolean(),
});

const storedAutomationStoreSchema = z.object({
  version: z.literal(1),
  automations: z.array(storedAutomationSchema),
});

/** A bounded, deterministic poller. Sources and actions are supplied by trusted service code. */
export class AutomationService {
  private readonly items = new Map<string, Automation>();
  private readonly store: JsonStateStore<{ version: 1; automations: Automation[] }>;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private abortController?: AbortController;
  private stopped = true;
  private retryNotBefore = 0;

  constructor(
    path: string,
    private readonly sources: Record<string, AutomationSource>,
    private readonly send: (
      recipientId: string,
      text: string,
      creatorId: string,
    ) => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly canRun: (creatorId: string) => boolean = () => true,
    private readonly log: LogWriter = writeStructuredLog,
  ) {
    this.store = new JsonStateStore<{ version: 1; automations: Automation[] }>({
      path,
      onCorrupt: "quarantine",
      component: "automations",
      errorType: "CorruptAutomationStore",
      corruptMessage: "Automation store unreadable; moved aside",
      log: this.log,
      parse: (raw) => {
        const parsed = storedAutomationStoreSchema.safeParse(raw);
        if (!parsed.success) throw new Error("Invalid automation store");
        return parsed.data;
      },
    });
    const stored = this.store.load();
    if (stored) {
      for (const item of stored.automations) this.items.set(item.id, item);
      for (const id of this.prunedItems().prunedIds) this.items.delete(id);
    }
  }

  start(): void {
    this.stopped = false;
    this.abortController = new AbortController();
    this.arm();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.abortController?.abort();
    await this.running;
  }
  list(actor: string, admin = false): Automation[] {
    return [...this.items.values()]
      .filter((a) => admin || a.creatorId === actor)
      .map((a) => structuredClone(a));
  }
  async create(
    input: AutomationInput,
    actor: string,
    signal?: AbortSignal,
  ): Promise<{ automation?: Automation; alreadyMet: boolean }> {
    if (this.list(actor).filter((a) => a.status !== "completed").length >= 100)
      throw new Error("Maximum 100 active automations per creator");
    const source = this.sources[input.source.kind];
    if (!source || input.source.id.length > 160 || !source.validId(input.source.id))
      throw new Error("Unknown source or invalid source identifier");
    const equals = input.condition.equals.trim();
    if (
      !source.fields.includes(input.condition.field) ||
      !equals ||
      equals.length > 100 ||
      (source.validCondition && !source.validCondition(input.condition.field, equals))
    )
      throw new Error("Unsupported condition");
    const observation = await source.read(input.source.id, signal);
    const current = observation.fields[input.condition.field];
    if (typeof current !== "string") throw new Error("Condition field unavailable");
    if (current === equals) return { alreadyMet: true };
    const now = this.now();
    const item: Automation = {
      id: randomUUID(),
      creatorId: actor,
      source: { ...input.source },
      condition: { field: input.condition.field, equals },
      recipientId: actor,
      lastValue: current,
      nextAt: new Date(now + INTERVAL_MS).toISOString(),
      expiresAt: new Date(now + LIFETIME_MS).toISOString(),
      status: "active",
      failures: 0,
      errorNotified: false,
    };
    this.items.set(item.id, item);
    try {
      this.save();
    } catch (error) {
      this.items.delete(item.id);
      throw error;
    }
    this.arm();
    return { automation: structuredClone(item), alreadyMet: false };
  }
  pause(id: string, actor: string, admin = false): Automation {
    return this.setStatus(id, actor, "paused", admin);
  }
  resume(id: string, actor: string, admin = false): Automation {
    return this.setStatus(id, actor, "active", admin);
  }
  cancel(id: string, actor: string, admin = false): void {
    const item = this.require(id, actor, admin);
    this.items.delete(id);
    try {
      this.save();
    } catch (error) {
      this.items.set(id, item);
      throw error;
    }
    this.arm();
  }
  private setStatus(
    id: string,
    actor: string,
    status: "active" | "paused",
    admin: boolean,
  ): Automation {
    const item = this.require(id, actor, admin);
    if (item.status === "completed") throw new Error("Automation already completed");
    if (
      status === "active" &&
      item.status !== "active" &&
      this.list(item.creatorId).filter((a) => a.status === "active").length >= 100
    )
      throw new Error("Maximum 100 active automations per creator");
    const previous = structuredClone(item);
    item.status = status;
    if (status === "active") item.nextAt = new Date(this.now()).toISOString();
    try {
      this.save();
    } catch (error) {
      this.items.set(id, previous);
      throw error;
    }
    this.arm();
    return structuredClone(item);
  }
  private require(id: string, actor: string, admin: boolean): Automation {
    const item = this.items.get(id);
    if (!item || (!admin && item.creatorId !== actor)) throw new Error("Automation not found");
    return item;
  }
  private prunedItems(): { kept: Automation[]; prunedIds: string[] } {
    const cutoff = this.now() - COMPLETED_AUTOMATION_RETENTION_MS;
    const active: Automation[] = [];
    const recentCompleted: Array<{ item: Automation; completedAt: number }> = [];
    const prunedIds: string[] = [];
    for (const item of this.items.values()) {
      if (item.status !== "completed") {
        active.push(item);
        continue;
      }
      const fallback = Math.min(Date.parse(item.nextAt), Date.parse(item.expiresAt));
      const completedAt = item.completedAt ? Date.parse(item.completedAt) : fallback;
      const timestamp = Number.isFinite(completedAt) ? completedAt : 0;
      if (timestamp < cutoff) prunedIds.push(item.id);
      else recentCompleted.push({ item, completedAt: timestamp });
    }
    if (recentCompleted.length > MAX_RETAINED_COMPLETED_AUTOMATIONS) {
      recentCompleted.sort((a, b) => b.completedAt - a.completedAt);
      for (const entry of recentCompleted.splice(MAX_RETAINED_COMPLETED_AUTOMATIONS)) {
        prunedIds.push(entry.item.id);
      }
    }
    return {
      kept: [...active, ...recentCompleted.map((entry) => entry.item)],
      prunedIds,
    };
  }
  private save(): void {
    const { kept, prunedIds } = this.prunedItems();
    this.store.save({ version: 1, automations: kept });
    for (const id of prunedIds) this.items.delete(id);
    this.retryNotBefore = 0;
  }
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.stopped || this.running) return;
    const due = Math.min(
      ...[...this.items.values()]
        .filter((a) => a.status === "active" && this.sources[a.source.kind])
        .map((a) => Date.parse(a.nextAt)),
    );
    if (Number.isFinite(due))
      this.timer = setTimeout(
        () => {
          this.running = this.dispatch()
            .catch((error) => {
              this.retryNotBefore = this.now() + 60_000;
              this.log({
                event: "operator_error",
                component: "automations",
                message: "Automation dispatcher failed",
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
  private async dispatch(): Promise<void> {
    const signal = this.abortController?.signal;
    let dirty = false;
    const flush = () => {
      if (!dirty) return;
      this.save();
      dirty = false;
    };

    for (const item of this.items.values()) {
      if (
        this.stopped ||
        signal?.aborted ||
        item.status !== "active" ||
        !this.sources[item.source.kind] ||
        Date.parse(item.nextAt) > this.now()
      )
        continue;
      if (!this.canRun(item.creatorId)) {
        item.status = "paused";
        dirty = true;
        continue;
      }
      const now = this.now();
      if (now >= Date.parse(item.expiresAt)) {
        item.status = "completed";
        item.completedAt = new Date(now).toISOString();
        dirty = true;
        continue;
      }
      const previousNextAt = item.nextAt;
      const claimedNextAt = new Date(now + INTERVAL_MS).toISOString();
      item.nextAt = claimedNextAt;

      let observation: Observation;
      let value: string;
      try {
        observation = await this.sources[item.source.kind]!.read(item.source.id, signal);
        if (this.stopped || signal?.aborted) {
          if (this.items.get(item.id) === item && item.nextAt === claimedNextAt) {
            item.nextAt = previousNextAt;
          }
          flush();
          return;
        }
        if (
          this.items.get(item.id) !== item ||
          item.status !== "active" ||
          item.nextAt !== claimedNextAt
        )
          continue;
        const fieldValue = observation.fields[item.condition.field];
        if (typeof fieldValue !== "string") throw new Error("Condition field unavailable");
        value = fieldValue;
      } catch {
        if (this.stopped || signal?.aborted) {
          if (this.items.get(item.id) === item && item.nextAt === claimedNextAt) {
            item.nextAt = previousNextAt;
          }
          flush();
          return;
        }
        if (
          this.items.get(item.id) !== item ||
          item.status !== "active" ||
          item.nextAt !== claimedNextAt
        )
          continue;
        item.failures++;
        if (item.failures >= 3 && !item.errorNotified) {
          item.errorNotified = true;
          try {
            this.save();
            dirty = false;
          } catch (saveError) {
            item.errorNotified = false;
            item.failures--;
            item.nextAt = previousNextAt;
            throw saveError;
          }
          try {
            await this.send(
              item.recipientId,
              `Automation for ${item.source.id} could not check its source after repeated attempts. Check the service configuration.`,
              item.creatorId,
            );
          } catch {
            /* Do not retry a possibly delivered DM. */
          }
        } else {
          dirty = true;
        }
        continue;
      }

      const previousLastValue = item.lastValue;
      const previousFailures = item.failures;
      const previousErrorNotified = item.errorNotified;
      item.lastValue = value;
      item.failures = 0;
      item.errorNotified = false;
      if (value === item.condition.equals) {
        const previousStatus = item.status;
        const previousCompletedAt = item.completedAt;
        item.status = "completed";
        item.completedAt = new Date(this.now()).toISOString();
        try {
          this.save(); // Claim the notification before sending, like scheduled DMs.
          dirty = false;
        } catch (saveError) {
          item.status = previousStatus;
          item.completedAt = previousCompletedAt;
          item.lastValue = previousLastValue;
          item.failures = previousFailures;
          item.errorNotified = previousErrorNotified;
          item.nextAt = previousNextAt;
          throw saveError;
        }
        try {
          await this.send(
            item.recipientId,
            `${item.source.id} reached ${item.condition.equals}. ${observation.url}`,
            item.creatorId,
          );
        } catch (sendError) {
          this.log({
            event: "operator_error",
            component: "automations",
            message: "Automation delivery failed",
            error_type: sendError instanceof Error ? sendError.name : "UnknownError",
          });
        }
      } else {
        dirty = true;
      }
    }
    flush();
  }
}
