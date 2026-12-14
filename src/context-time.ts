import { type ContextView, UserEntry, type UserInput } from "@earendil-works/pi-durable";

export const DEFAULT_TIME_GAP_MS = 15 * 60 * 1000;

export function formatCompactDuration(ms: number): string {
  const diff = Math.max(0, ms);
  if (diff < 60_000) return "<1m";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

function localDateKey(timestampMs: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestampMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function formatLocalTimestamp(timestampMs: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(new Date(timestampMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const tz = get("timeZoneName");
  const core = `${get("weekday")} ${get("month")} ${get("day")}, ${get("hour")}:${get("minute")}`;
  return tz ? `${core} ${tz}` : core;
}

/**
 * Formats a compact local-time header for a user turn when the conversation is fresh,
 * the local calendar day rolled over, or at least `gapMs` elapsed since the last turn.
 * Returns null during active back-and-forth exchanges to avoid token noise.
 */
export function formatTimeHeader(
  nowMs: number,
  lastUserMs: number | null,
  options?: { timeZone?: string; gapMs?: number },
): string | null {
  const gapMs = options?.gapMs ?? DEFAULT_TIME_GAP_MS;
  const elapsed = lastUserMs === null ? null : Math.max(0, nowMs - lastUserMs);
  const dayChanged =
    lastUserMs !== null &&
    localDateKey(nowMs, options?.timeZone) !== localDateKey(lastUserMs, options?.timeZone);

  if (lastUserMs !== null && !dayChanged && (elapsed ?? 0) < gapMs) {
    return null;
  }

  const stamp = formatLocalTimestamp(nowMs, options?.timeZone);
  if (elapsed !== null && elapsed >= gapMs) {
    return `[${stamp} — ${formatCompactDuration(elapsed)} since last message]`;
  }
  return `[${stamp}]`;
}

/** Extracts the timestamp of the most recent user turn from a Pi Durable ContextView. */
export function lastUserTimestamp(view: ContextView): number | null {
  let latest: number | null = null;
  for (const entry of view.entries) {
    if (!UserEntry.is(entry)) continue;
    const ts = entry.model?.[0]?.timestamp;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      latest = latest === null ? ts : Math.max(latest, ts);
    }
  }
  return latest;
}

/** Prepends a time header line to a text or multimodal Pi Durable UserInput. */
export function prependTimeHeader(input: UserInput, header: string): UserInput {
  if (typeof input === "string") {
    return input ? `${header}\n${input}` : header;
  }
  if (input.length === 0) {
    return [{ type: "text", text: header }];
  }
  const [first, ...rest] = input;
  if (first && first.type === "text") {
    return [{ ...first, text: first.text ? `${header}\n${first.text}` : header }, ...rest];
  }
  return [{ type: "text", text: header }, ...input];
}
