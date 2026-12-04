/**
 * The Home page's weekly token heat map (docs/architecture/home-page.md,
 * "Token heat map"): `GET /usage/heatmap` returns hourly totals keyed by UTC
 * hour; this lays them out as the viewer's local days × 24 hours. Pure.
 */

export interface UsageHourRow {
  hour: string; // UTC YYYY-MM-DDTHH
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  messageCount: number;
}

/** Which tokens a cell counts. Cache reads dwarf everything else on Claude
 *  (often 10-50×), so they are opt-in. */
export type HeatmapMetric = "io" | "all";

export interface HeatCell {
  /** Local start of the hour, epoch ms. */
  start: number;
  tokens: number;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  messages: number;
  /** 0 = nothing, 1..4 = intensity relative to the week's busiest hour. */
  level: number;
}

export interface HeatDay {
  /** Local midnight, epoch ms. */
  start: number;
  label: string;
  isToday: boolean;
  total: number;
  cells: HeatCell[]; // 24, hour 0..23 local
}

export interface Heatmap {
  days: HeatDay[]; // oldest first, today last
  total: number;
  messages: number;
  peak: HeatCell | null;
}

export function cellTokens(c: Pick<UsageHourRow, "inputTokens" | "outputTokens" | "cacheWriteTokens" | "cacheReadTokens">, metric: HeatmapMetric): number {
  const io = c.inputTokens + c.outputTokens + c.cacheWriteTokens;
  return metric === "all" ? io + c.cacheReadTokens : io;
}

/** Intensity 1..4 for a non-zero value; square-root scaled so a few heavy
 *  hours don't flatten every other hour to level 1. */
export function heatLevel(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.max(1, Math.min(4, Math.ceil(4 * Math.sqrt(value / max))));
}

export function buildHeatmap(rows: readonly UsageHourRow[], now: number, metric: HeatmapMetric = "io", dayCount = 7): Heatmap {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days: HeatDay[] = [];
  for (let i = dayCount - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const cells: HeatCell[] = [];
    for (let h = 0; h < 24; h++) {
      const c = new Date(d);
      c.setHours(h);
      cells.push({ start: c.getTime(), tokens: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0, level: 0 });
    }
    days.push({
      start: d.getTime(),
      label: d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" }),
      isToday: i === 0,
      total: 0,
      cells,
    });
  }
  const first = days[0]!.start;
  for (const r of rows) {
    const t = Date.parse(`${r.hour}:00:00Z`);
    if (!Number.isFinite(t) || t < first || t > now) continue;
    const local = new Date(t);
    const dayStart = new Date(local);
    dayStart.setHours(0, 0, 0, 0);
    const day = days.find((d) => d.start === dayStart.getTime());
    if (!day) continue;
    const cell = day.cells[local.getHours()]!;
    cell.input += r.inputTokens;
    cell.output += r.outputTokens;
    cell.cacheWrite += r.cacheWriteTokens;
    cell.cacheRead += r.cacheReadTokens;
    cell.messages += r.messageCount;
  }
  let max = 0;
  let total = 0;
  let messages = 0;
  let peak: HeatCell | null = null;
  for (const d of days) {
    for (const c of d.cells) {
      c.tokens = cellTokens({ inputTokens: c.input, outputTokens: c.output, cacheWriteTokens: c.cacheWrite, cacheReadTokens: c.cacheRead }, metric);
      d.total += c.tokens;
      messages += c.messages;
      if (c.tokens > max) {
        max = c.tokens;
        peak = c;
      }
    }
    total += d.total;
  }
  for (const d of days) for (const c of d.cells) c.level = heatLevel(c.tokens, max);
  return { days, total, messages, peak };
}

/** 1234 → "1.2k", 4_500_000 → "4.5M". */
export function compactNumber(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
  return `${(n / 1_000_000_000).toFixed(1)}B`;
}
