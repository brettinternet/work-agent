import {
  type ConversationId,
  defineExtension,
  defineTool,
  type Extension,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Resvg } from "@resvg/resvg-js";
import { Type } from "typebox";
import type { VisualUpload, VisualUploadReceipt } from "./agent.ts";

export const VISUAL_TOOL = "slack_send_visual";

export const MAX_BAR_ITEMS = 14;
export const MAX_LINE_POINTS = 32;
export const MAX_TIMELINE_EVENTS = 16;
export const MAX_STATS_METRICS = 8;

export const MAX_SVG_WIDTH = 900;
export const MAX_SVG_HEIGHT = 1600;
export const MAX_RENDER_WIDTH = 1800;

const FONT_FAMILY = "Helvetica Neue, Helvetica, Arial, sans-serif";
const BG_COLOR = "#0f172a";
const CARD_COLOR = "#1e293b";
const BORDER_COLOR = "#334155";
const TEXT_PRIMARY = "#f8fafc";
const TEXT_MUTED = "#94a3b8";

const ACCENT_HEX = {
  blue: "#38bdf8",
  green: "#34d399",
  amber: "#fbbf24",
  rose: "#fb7185",
  violet: "#a78bfa",
} as const;

export type VisualAccent = keyof typeof ACCENT_HEX;

const DEFAULT_ACCENTS: readonly VisualAccent[] = ["blue", "green", "violet", "amber", "rose"];

export interface BarVisualInput {
  type: "bar";
  title: string;
  subtitle?: string;
  unit?: string;
  items: Array<{ label: string; value: number; accent?: VisualAccent }>;
}

export interface LineVisualInput {
  type: "line";
  title: string;
  subtitle?: string;
  unit?: string;
  accent?: VisualAccent;
  points: Array<{ label: string; value: number }>;
}

export interface TimelineVisualInput {
  type: "timeline";
  title: string;
  subtitle?: string;
  events: Array<{
    start: string;
    end: string;
    title: string;
    location?: string;
    accent?: VisualAccent;
  }>;
}

export interface StatsVisualInput {
  type: "stats";
  title: string;
  subtitle?: string;
  metrics: Array<{
    label: string;
    value: string | number;
    delta?: string;
    detail?: string;
    accent?: VisualAccent;
  }>;
}

export type VisualSpec = BarVisualInput | LineVisualInput | TimelineVisualInput | StatsVisualInput;

export type VisualSender = (
  visual: VisualUpload,
  signal?: AbortSignal,
  conversationId?: ConversationId,
) => Promise<VisualUploadReceipt>;

export function escapeXml(value: string): string {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip invalid XML control characters
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&apos;")
  );
}

function truncate(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function requireNonEmptyText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number`);
  }
  return value;
}

function resolveAccent(accent: unknown, fallbackIndex: number): string {
  if (accent === undefined) {
    return ACCENT_HEX[DEFAULT_ACCENTS[fallbackIndex % DEFAULT_ACCENTS.length] ?? "blue"];
  }
  if (typeof accent !== "string" || !(accent in ACCENT_HEX)) {
    throw new Error(`Unsupported visual accent: "${String(accent)}"`);
  }
  return ACCENT_HEX[accent as VisualAccent];
}

function formatNum(value: number, unit?: string): string {
  const formatted = Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/\.?0+$/, "");
  const cleanUnit = unit?.trim();
  return cleanUnit
    ? `${formatted}${cleanUnit.startsWith("%") ? "" : " "}${truncate(cleanUnit, 24)}`
    : formatted;
}

function parseClockMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) throw new Error(`Invalid HH:MM time: "${hhmm}"`);
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (hours < 0 || hours > 24 || mins < 0 || mins > 59 || (hours === 24 && mins > 0)) {
    throw new Error(`Out-of-range time: "${hhmm}"`);
  }
  return hours * 60 + mins;
}

function formatHourLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return "12a";
  if (h < 12) return `${h}a`;
  if (h === 12) return "12p";
  return `${h - 12}p`;
}

function assertDimensions(width: number, height: number): void {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_SVG_WIDTH ||
    height > MAX_SVG_HEIGHT
  ) {
    throw new Error(
      `Visual dimensions ${width}x${height} exceed limits (${MAX_SVG_WIDTH}x${MAX_SVG_HEIGHT})`,
    );
  }
}

function renderCardShell(
  width: number,
  height: number,
  title: string,
  subtitle?: string,
  body = "",
): string {
  assertDimensions(width, height);
  const cleanTitle = requireNonEmptyText(title, "title");
  const cleanSubtitle = subtitle?.trim();
  const sub = cleanSubtitle
    ? `<text x="36" y="72" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="14">${escapeXml(truncate(cleanSubtitle, 90))}</text>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" rx="20" fill="${BG_COLOR}"/>
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="19" fill="none" stroke="${BORDER_COLOR}" stroke-width="1.5"/>
  <text x="36" y="48" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="22" font-weight="700">${escapeXml(truncate(cleanTitle, 64))}</text>
  ${sub}
  ${body}
</svg>`;
}

export function renderBarSvg(spec: BarVisualInput): { svg: string; width: number; height: number } {
  requireNonEmptyText(spec.title, "title");
  if (!Array.isArray(spec.items) || spec.items.length === 0) {
    throw new Error("bar visual requires at least 1 item");
  }
  if (spec.items.length > MAX_BAR_ITEMS) {
    throw new Error(`bar visual supports at most ${MAX_BAR_ITEMS} items`);
  }

  const items = spec.items.map((item, idx) => ({
    label: requireNonEmptyText(item.label, `items[${idx}].label`),
    value: requireFiniteNumber(item.value, `items[${idx}].value`),
    color: resolveAccent(item.accent, idx),
  }));

  const width = 760;
  const top = spec.subtitle?.trim() ? 98 : 76;
  const rowH = 44;
  const height = top + items.length * rowH + 28;
  const maxVal = Math.max(...items.map((item) => Math.max(0, item.value)), 1e-6);
  const labelW = 190;
  const barX = 36 + labelW;
  const valueW = 96;
  const barMaxW = width - barX - valueW - 36;

  const rows = items
    .map((item, idx) => {
      const y = top + idx * rowH;
      const ratio = Math.max(0, item.value) / maxVal;
      const barW = Math.max(6, Math.round(ratio * barMaxW));
      return `<text x="36" y="${y + 21}" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="14" font-weight="500">${escapeXml(truncate(item.label, 24))}</text>
  <rect x="${barX}" y="${y + 6}" width="${barMaxW}" height="20" rx="6" fill="${CARD_COLOR}"/>
  <rect x="${barX}" y="${y + 6}" width="${barW}" height="20" rx="6" fill="${item.color}"/>
  <text x="${width - 36}" y="${y + 21}" text-anchor="end" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="13" font-weight="600">${escapeXml(formatNum(item.value, spec.unit))}</text>`;
    })
    .join("\n  ");

  return { svg: renderCardShell(width, height, spec.title, spec.subtitle, rows), width, height };
}

export function renderLineSvg(spec: LineVisualInput): {
  svg: string;
  width: number;
  height: number;
} {
  requireNonEmptyText(spec.title, "title");
  if (!Array.isArray(spec.points) || spec.points.length < 2) {
    throw new Error("line visual requires at least 2 points");
  }
  if (spec.points.length > MAX_LINE_POINTS) {
    throw new Error(`line visual supports at most ${MAX_LINE_POINTS} points`);
  }

  const points = spec.points.map((point, idx) => ({
    label: requireNonEmptyText(point.label, `points[${idx}].label`),
    value: requireFiniteNumber(point.value, `points[${idx}].value`),
  }));

  const width = 760;
  const height = 420;
  const top = spec.subtitle?.trim() ? 104 : 84;
  const left = 72;
  const right = width - 40;
  const bottom = height - 62;
  const plotW = right - left;
  const plotH = bottom - top;

  const vals = points.map((p) => p.value);
  const minVal = Math.min(...vals);
  const maxVal = Math.max(...vals);
  const span = maxVal - minVal || 1;
  const padMin = minVal - span * 0.1;
  const padMax = maxVal + span * 0.1;
  const padSpan = padMax - padMin || 1;

  const color = resolveAccent(spec.accent, 0);
  const coords = points.map((p, idx) => {
    const x = left + (idx / (points.length - 1)) * plotW;
    const y = bottom - ((p.value - padMin) / padSpan) * plotH;
    return { x, y, ...p };
  });

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const y = bottom - t * plotH;
      const val = padMin + t * padSpan;
      return `<line x1="${left}" y1="${y.toFixed(1)}" x2="${right}" y2="${y.toFixed(1)}" stroke="${BORDER_COLOR}" stroke-width="1" stroke-dasharray="4 4"/>
  <text x="${left - 12}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${escapeXml(formatNum(val, spec.unit))}</text>`;
    })
    .join("\n  ");

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${right.toFixed(1)},${bottom.toFixed(1)} L${left.toFixed(1)},${bottom.toFixed(1)} Z`;

  const step = Math.max(1, Math.ceil(coords.length / 8));
  const xLabels = coords
    .filter((_, idx) => idx % step === 0 || idx === coords.length - 1)
    .map(
      (c) =>
        `<text x="${c.x.toFixed(1)}" y="${bottom + 26}" text-anchor="middle" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${escapeXml(truncate(c.label, 12))}</text>`,
    )
    .join("\n  ");

  const dots = coords
    .map(
      (c) =>
        `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4" fill="${color}" stroke="${BG_COLOR}" stroke-width="2"/>`,
    )
    .join("\n  ");

  const body = `
  <defs>
    <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${color}" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="${color}" stop-opacity="0.02"/>
    </linearGradient>
  </defs>
  ${gridLines}
  <path d="${areaPath}" fill="url(#areaGrad)"/>
  <path d="${linePath}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  ${dots}
  ${xLabels}`;

  return { svg: renderCardShell(width, height, spec.title, spec.subtitle, body), width, height };
}

export function renderTimelineSvg(spec: TimelineVisualInput): {
  svg: string;
  width: number;
  height: number;
} {
  requireNonEmptyText(spec.title, "title");
  if (!Array.isArray(spec.events) || spec.events.length === 0) {
    throw new Error("timeline visual requires at least 1 event");
  }
  if (spec.events.length > MAX_TIMELINE_EVENTS) {
    throw new Error(`timeline visual supports at most ${MAX_TIMELINE_EVENTS} events`);
  }

  const parsed = spec.events.map((ev, idx) => {
    const title = requireNonEmptyText(ev.title, `events[${idx}].title`);
    const startMin = parseClockMinutes(ev.start);
    const rawEndMin = parseClockMinutes(ev.end);
    if (rawEndMin < startMin) {
      throw new Error(`events[${idx}] end time "${ev.end}" precedes start time "${ev.start}"`);
    }
    const endMin = Math.max(startMin + 15, rawEndMin);
    return {
      start: ev.start.trim(),
      end: ev.end.trim(),
      title,
      location: ev.location?.trim(),
      startMin,
      endMin,
      color: resolveAccent(ev.accent, idx),
    };
  });

  const minHour = Math.max(0, Math.floor(Math.min(...parsed.map((e) => e.startMin)) / 60));
  const maxHour = Math.min(
    24,
    Math.max(minHour + 4, Math.ceil(Math.max(...parsed.map((e) => e.endMin)) / 60)),
  );

  const width = 760;
  const top = spec.subtitle?.trim() ? 102 : 82;
  const hourSpan = Math.max(1, maxHour - minHour);
  const hourH = Math.min(56, Math.max(32, Math.floor((MAX_SVG_HEIGHT - top - 34) / hourSpan)));
  const left = 84;
  const right = width - 36;
  const height = top + hourSpan * hourH + 34;

  const hourGrid: string[] = [];
  for (let h = minHour; h <= maxHour; h++) {
    const y = top + (h - minHour) * hourH;
    hourGrid.push(
      `<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="${BORDER_COLOR}" stroke-width="1"/>
  <text x="${left - 14}" y="${y + 4}" text-anchor="end" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${formatHourLabel(h)}</text>`,
    );
  }

  const eventBlocks = parsed
    .map((ev) => {
      const y = top + ((ev.startMin - minHour * 60) / 60) * hourH + 2;
      const h = Math.max(26, ((ev.endMin - ev.startMin) / 60) * hourH - 4);
      const timeRange = `${ev.start}–${ev.end}`;
      const sub = ev.location ? `${timeRange} · ${ev.location}` : timeRange;
      const showSub = h >= 44;
      return `<rect x="${left + 8}" y="${y.toFixed(1)}" width="${right - left - 8}" height="${h.toFixed(1)}" rx="10" fill="${CARD_COLOR}" stroke="${ev.color}" stroke-width="1.5"/>
  <rect x="${left + 8}" y="${y.toFixed(1)}" width="6" height="${h.toFixed(1)}" rx="3" fill="${ev.color}"/>
  <text x="${left + 26}" y="${(y + (showSub ? 20 : 18)).toFixed(1)}" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="14" font-weight="600">${escapeXml(truncate(ev.title, 54))}</text>
  ${showSub ? `<text x="${left + 26}" y="${(y + 38).toFixed(1)}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${escapeXml(truncate(sub, 64))}</text>` : ""}`;
    })
    .join("\n  ");

  return {
    svg: renderCardShell(
      width,
      height,
      spec.title,
      spec.subtitle,
      `${hourGrid.join("\n  ")}\n  ${eventBlocks}`,
    ),
    width,
    height,
  };
}

export function renderStatsSvg(spec: StatsVisualInput): {
  svg: string;
  width: number;
  height: number;
} {
  requireNonEmptyText(spec.title, "title");
  if (!Array.isArray(spec.metrics) || spec.metrics.length === 0) {
    throw new Error("stats visual requires at least 1 metric");
  }
  if (spec.metrics.length > MAX_STATS_METRICS) {
    throw new Error(`stats visual supports at most ${MAX_STATS_METRICS} metrics`);
  }

  const metrics = spec.metrics.map((metric, idx) => {
    const label = requireNonEmptyText(metric.label, `metrics[${idx}].label`);
    const value =
      typeof metric.value === "number"
        ? formatNum(requireFiniteNumber(metric.value, `metrics[${idx}].value`))
        : requireNonEmptyText(metric.value, `metrics[${idx}].value`);
    return {
      label,
      value,
      delta: metric.delta?.trim(),
      detail: metric.detail?.trim(),
      color: resolveAccent(metric.accent, idx),
    };
  });

  const width = 760;
  const padX = 36;
  const gap = 16;
  const top = spec.subtitle?.trim() ? 98 : 76;
  const cols =
    metrics.length === 1
      ? 1
      : metrics.length === 3 || metrics.length === 5 || metrics.length === 6
        ? 3
        : 2;
  const rows = Math.ceil(metrics.length / cols);
  const cardW = Math.floor((width - padX * 2 - gap * (cols - 1)) / cols);
  const cardH = 114;
  const height = top + rows * cardH + (rows - 1) * gap + 32;
  const maxLabelChars = cols === 3 ? 22 : 34;
  const maxValueChars = cols === 3 ? 14 : 22;
  const maxDetailChars = cols === 3 ? 26 : 42;

  const cards = metrics
    .map((metric, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const x = padX + col * (cardW + gap);
      const y = top + row * (cardH + gap);
      const deltaSvg = metric.delta
        ? `<text x="${x + cardW - 18}" y="${y + 30}" text-anchor="end" fill="${metric.color}" font-family="${FONT_FAMILY}" font-size="12" font-weight="600">${escapeXml(truncate(metric.delta, 14))}</text>`
        : "";
      const detailSvg = metric.detail
        ? `<text x="${x + 18}" y="${y + 96}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12">${escapeXml(truncate(metric.detail, maxDetailChars))}</text>`
        : "";
      return `<rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="14" fill="${CARD_COLOR}" stroke="${BORDER_COLOR}" stroke-width="1"/>
  <rect x="${x}" y="${y}" width="${cardW}" height="4" rx="2" fill="${metric.color}"/>
  <text x="${x + 18}" y="${y + 30}" fill="${TEXT_MUTED}" font-family="${FONT_FAMILY}" font-size="12" font-weight="600">${escapeXml(truncate(metric.label, maxLabelChars))}</text>
  ${deltaSvg}
  <text x="${x + 18}" y="${y + 70}" fill="${TEXT_PRIMARY}" font-family="${FONT_FAMILY}" font-size="28" font-weight="700">${escapeXml(truncate(metric.value, maxValueChars))}</text>
  ${detailSvg}`;
    })
    .join("\n  ");

  return { svg: renderCardShell(width, height, spec.title, spec.subtitle, cards), width, height };
}

export function renderVisualSvg(spec: VisualSpec): { svg: string; width: number; height: number } {
  switch (spec.type) {
    case "bar":
      return renderBarSvg(spec);
    case "line":
      return renderLineSvg(spec);
    case "timeline":
      return renderTimelineSvg(spec);
    case "stats":
      return renderStatsSvg(spec);
    default:
      throw new Error("Unsupported visual type; expected bar, line, timeline, or stats");
  }
}

export function renderVisualToPng(spec: VisualSpec): Uint8Array {
  const { svg, width } = renderVisualSvg(spec);
  const targetWidth = Math.min(Math.max(width * 2, 800), MAX_RENDER_WIDTH);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: targetWidth },
    font: {
      loadSystemFonts: true,
      defaultFontFamily: "Helvetica",
    },
  });
  return resvg.render().asPng();
}

function visualFilename(type: VisualSpec["type"], title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${type}${slug ? `-${slug}` : ""}.png`;
}

const AccentSchema = Type.Union([
  Type.Literal("blue"),
  Type.Literal("green"),
  Type.Literal("amber"),
  Type.Literal("rose"),
  Type.Literal("violet"),
]);

/** Renders typed chart specs to PNG and uploads them to the active Slack conversation. */
export function slackVisualTool(send: VisualSender): Extension<ToolRegistration<any, any>> {
  return defineExtension({
    name: "slack-visual-tool",
    sections: [
      section("slack_visuals", () =>
        [
          `Use ${VISUAL_TOOL} when a chart or summary card (bar, line, timeline, or stats) makes repository metrics, contributor activity, trends, or schedules clearer than a dense text table.`,
          "Only pass structured data for bar, line, timeline, or stats visuals; never attempt raw SVG or HTML.",
          "If a visual upload fails, continue with a concise text reply containing the key numbers.",
        ].join("\n"),
      ),
    ],
    tools: [
      defineTool({
        name: VISUAL_TOOL,
        description:
          "Render a dark-mode PNG visual (bar chart, line chart, day timeline, or KPI stats card) and upload it directly to the active Slack thread or DM with an optional caption.",
        parameters: Type.Object(
          {
            type: Type.Union([
              Type.Literal("bar"),
              Type.Literal("line"),
              Type.Literal("timeline"),
              Type.Literal("stats"),
            ]),
            title: Type.String({ minLength: 1, maxLength: 120 }),
            subtitle: Type.Optional(Type.String({ maxLength: 140 })),
            caption: Type.Optional(Type.String({ maxLength: 900 })),
            unit: Type.Optional(Type.String({ maxLength: 24 })),
            accent: Type.Optional(AccentSchema),
            items: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    label: Type.String({ minLength: 1, maxLength: 60 }),
                    value: Type.Number(),
                    accent: Type.Optional(AccentSchema),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 1, maxItems: MAX_BAR_ITEMS },
              ),
            ),
            points: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    label: Type.String({ minLength: 1, maxLength: 24 }),
                    value: Type.Number(),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 2, maxItems: MAX_LINE_POINTS },
              ),
            ),
            events: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    start: Type.String({ pattern: "^\\d{1,2}:\\d{2}$" }),
                    end: Type.String({ pattern: "^\\d{1,2}:\\d{2}$" }),
                    title: Type.String({ minLength: 1, maxLength: 80 }),
                    location: Type.Optional(Type.String({ maxLength: 60 })),
                    accent: Type.Optional(AccentSchema),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 1, maxItems: MAX_TIMELINE_EVENTS },
              ),
            ),
            metrics: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    label: Type.String({ minLength: 1, maxLength: 48 }),
                    value: Type.String({ minLength: 1, maxLength: 32 }),
                    delta: Type.Optional(Type.String({ maxLength: 20 })),
                    detail: Type.Optional(Type.String({ maxLength: 60 })),
                    accent: Type.Optional(AccentSchema),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 1, maxItems: MAX_STATS_METRICS },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(params, api, context) {
          const args = params as {
            type: VisualSpec["type"];
            title: string;
            subtitle?: string;
            caption?: string;
            unit?: string;
            accent?: VisualAccent;
            items?: BarVisualInput["items"];
            points?: LineVisualInput["points"];
            events?: TimelineVisualInput["events"];
            metrics?: StatsVisualInput["metrics"];
          };

          let spec: VisualSpec;
          switch (args.type) {
            case "bar":
              if (!args.items?.length) throw new Error("bar visual requires items");
              spec = {
                type: "bar",
                title: args.title,
                subtitle: args.subtitle,
                unit: args.unit,
                items: args.items,
              };
              break;
            case "line":
              if (!args.points || args.points.length < 2) {
                throw new Error("line visual requires at least 2 points");
              }
              spec = {
                type: "line",
                title: args.title,
                subtitle: args.subtitle,
                unit: args.unit,
                accent: args.accent,
                points: args.points,
              };
              break;
            case "timeline":
              if (!args.events?.length) throw new Error("timeline visual requires events");
              spec = {
                type: "timeline",
                title: args.title,
                subtitle: args.subtitle,
                events: args.events,
              };
              break;
            case "stats":
              if (!args.metrics?.length) throw new Error("stats visual requires metrics");
              spec = {
                type: "stats",
                title: args.title,
                subtitle: args.subtitle,
                metrics: args.metrics,
              };
              break;
            default:
              throw new Error("Unsupported visual type; expected bar, line, timeline, or stats");
          }

          const png = renderVisualToPng(spec);
          const receipt = await send(
            {
              png,
              filename: visualFilename(spec.type, spec.title),
              title: truncate(spec.title, 120),
              ...(args.caption?.trim() ? { caption: args.caption.trim() } : {}),
            },
            context.abortSignal,
            api.conversationId,
          );

          if (!receipt.uploaded) {
            return {
              output: [
                {
                  type: "text",
                  text: JSON.stringify({
                    sent: false,
                    type: spec.type,
                    bytes: png.byteLength,
                    error: receipt.error ?? "UploadError",
                    fallback: "Visual upload failed; include the key numbers in your text reply.",
                  }),
                },
              ],
              details: {
                sent: false,
                type: spec.type,
                bytes: png.byteLength,
                error: receipt.error,
              },
            };
          }

          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  sent: true,
                  type: spec.type,
                  bytes: png.byteLength,
                }),
              },
            ],
            details: { sent: true, type: spec.type, bytes: png.byteLength },
          };
        },
      }),
    ],
  });
}
