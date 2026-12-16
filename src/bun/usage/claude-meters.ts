/**
 * Claude usage meters: the pure mappers (docs/specs/session-survival.md,
 * "Usage meters stop using login tokens"). Three inputs, one output shape:
 *
 *  - the `rate_limits` object of the SDK's usage call (`host/claude-usage.ts`),
 *  - the `cachedUsageUtilization.utilization` object Claude Code keeps in its
 *    own `.claude.json` (same field names),
 *  - a `rate_limit_event` from a running turn (`usageFromRateLimitEvent`).
 *
 * Imports only `shared/types.ts`, so the agent-host bundle can use it without
 * pulling in anything from the core.
 */

import type { QuotaMeter } from "../../shared/types.ts";

/** Scalar meter fields shared by the SDK's `rate_limits` and the `.claude.json`
 *  cache. `utilization` is a 0..100 percentage (sdk.d.ts `SDKControlGetUsageResponse`;
 *  seen live as `51` for 51 %). */
const SCALAR_FIELDS: Array<{ key: string; id: string; label: string; scope?: string }> = [
  { key: "five_hour", id: "five_hour", label: "Session (5h)" },
  { key: "seven_day", id: "seven_day", label: "Weekly" },
  { key: "seven_day_opus", id: "seven_day_opus", label: "Weekly Opus", scope: "Opus" },
  { key: "seven_day_sonnet", id: "seven_day_sonnet", label: "Weekly Sonnet", scope: "Sonnet" },
  { key: "seven_day_routines", id: "seven_day_routines", label: "Daily routines" },
];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** A 0..100 percentage: clamp + round. */
function clampPercent(percent: unknown): number | null {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  return Math.round(Math.min(100, Math.max(0, percent)));
}

function parseResetsAtMs(resetsAt: unknown): number | null {
  if (typeof resetsAt !== "string" || !resetsAt) return null;
  const ms = Date.parse(resetsAt);
  return Number.isNaN(ms) ? null : ms;
}

/** One scalar field (`{utilization, resets_at}`) to a meter, or `null` when it is absent or malformed. */
function mapScalarField(raw: unknown, id: string, label: string, scope?: string): QuotaMeter | null {
  if (!isObject(raw)) return null;
  const usedPercent = clampPercent(raw.utilization);
  if (usedPercent === null) return null;
  const meter: QuotaMeter = { id, label, usedPercent, resetsAtMs: parseResetsAtMs(raw.resets_at) };
  if (scope) meter.scope = scope;
  return meter;
}

/** `extra_usage`: one object gated by `is_enabled`, read defensively in case a later shape is a list. */
function mapExtraUsage(raw: unknown): QuotaMeter[] {
  const entries = Array.isArray(raw) ? raw : isObject(raw) ? [raw] : [];
  const meters: QuotaMeter[] = [];
  for (const entry of entries) {
    if (!isObject(entry) || entry.is_enabled !== true) continue;
    const usedPercent = clampPercent(entry.utilization);
    if (usedPercent === null) continue;
    meters.push({ id: "extra_usage", label: "Extra usage", usedPercent, resetsAtMs: parseResetsAtMs(entry.resets_at) });
  }
  return meters;
}

/**
 * Human labels for the `limits[]` kinds/groups seen live: the CLI sends machine
 * names ("session", "weekly_all", "weekly_scoped"). Scoped weekly windows get
 * the model name appended ("Weekly (Fable)"). `null` for an unrecognized kind,
 * so the caller's generic fallback applies.
 */
function prettyLimitLabel(kind: string | null, group: string | null, scope: string | undefined): string | null {
  const key = kind ?? group;
  if (!key) return null;
  if (key === "session" || key === "five_hour") return "Session (5h)";
  if (key === "weekly" || key === "weekly_all") return "Weekly";
  if (key === "weekly_scoped" || key === "weekly_opus" || key === "weekly_sonnet") {
    return scope ? `Weekly (${scope})` : "Weekly (model)";
  }
  return null;
}

function mapLimitEntry(entry: unknown, index: number): QuotaMeter | null {
  if (!isObject(entry)) return null;
  const usedPercent = clampPercent(entry.percent);
  if (usedPercent === null) return null;
  const kind = typeof entry.kind === "string" && entry.kind ? entry.kind : null;
  const group = typeof entry.group === "string" && entry.group ? entry.group : null;
  const id = kind ?? group ?? `limit_${index}`;
  const modelName =
    isObject(entry.scope) && isObject(entry.scope.model) ? entry.scope.model.display_name : undefined;
  const scope = typeof modelName === "string" && modelName ? modelName : undefined;
  const known = SCALAR_FIELDS.find((f) => f.id === id);
  const label = known
    ? known.label
    : prettyLimitLabel(kind, group, scope) ?? (scope ? `${group ?? "Usage"} (${scope})` : (group ?? id));
  const meter: QuotaMeter = { id, label, usedPercent, resetsAtMs: parseResetsAtMs(entry.resets_at) };
  if (scope) meter.scope = scope;
  return meter;
}

/**
 * Pure mapper: the SDK's `rate_limits` object OR `.claude.json`'s
 * `cachedUsageUtilization.utilization` object to `QuotaMeter[]`. Both carry the
 * same field names. Defensive throughout: unknown or missing fields are
 * skipped, never thrown on, and unrecognized input returns `[]`.
 *
 * `limits[]` is the newer, model-scoped shape and replaces the flat scalar
 * fields when present (preferred exclusively rather than merged by id, so a
 * `limits[]` id that differs from a scalar id cannot duplicate one window).
 * `extra_usage` (a credit meter, not a rate window) is added either way.
 */
export function parseClaudeUsage(json: unknown): QuotaMeter[] {
  if (!isObject(json)) return [];

  const meters = new Map<string, QuotaMeter>();
  const limitMeters: QuotaMeter[] = [];
  if (Array.isArray(json.limits)) {
    json.limits.forEach((entry, index) => {
      const meter = mapLimitEntry(entry, index);
      if (meter) limitMeters.push(meter);
    });
  }

  if (limitMeters.length > 0) {
    for (const meter of limitMeters) meters.set(meter.id, meter);
  } else {
    for (const field of SCALAR_FIELDS) {
      const meter = mapScalarField(json[field.key], field.id, field.label, field.scope);
      if (meter) meters.set(meter.id, meter);
    }
  }
  for (const meter of mapExtraUsage(json.extra_usage)) meters.set(meter.id, meter);
  return Array.from(meters.values());
}

/** What a `rate_limit_event` says about one window. */
export interface RateLimitUpdate {
  /** The window the event is about, ready to merge into a snapshot by `meter.id`. */
  meter: QuotaMeter;
  /** The event's own verdict: `rejected` means the window is full. */
  status: "allowed" | "allowed_warning" | "rejected";
}

const RATE_LIMIT_WINDOWS: Record<string, { id: string; label: string; scope?: string }> = {
  five_hour: { id: "five_hour", label: "Session (5h)" },
  seven_day: { id: "seven_day", label: "Weekly" },
  seven_day_opus: { id: "seven_day_opus", label: "Weekly Opus", scope: "Opus" },
  seven_day_sonnet: { id: "seven_day_sonnet", label: "Weekly Sonnet", scope: "Sonnet" },
  overage: { id: "extra_usage", label: "Extra usage" },
};

/**
 * The numbers a `rate_limit_event` carries during a turn
 * (`{type:"rate_limit_event", rate_limit_info:{status, resetsAt, rateLimitType,
 * utilization}}`, sdk.d.ts `SDKRateLimitInfo`), as one meter. Also accepts the
 * bare `rate_limit_info`. `utilization` is a FRACTION of the window, always: the
 * CLI documents it as "the fraction of the window used (usually 0-1 ... values
 * above 1 occur when usage legitimately runs past a window's cap)", read from the
 * `anthropic-ratelimit-unified-*` headers (unlike the usage call's 0..100
 * percentage). So 0.01 is 1 %, 1.2 is 120 % (shown as 100 %); a value is never
 * guessed to be a percentage. With none, a `rejected` event still means 100 %.
 * `resetsAt` is epoch seconds. `null` for any other message, a window with no
 * meter here (`seven_day_overage_included`) or an event with no number.
 */
export function usageFromRateLimitEvent(ev: unknown): RateLimitUpdate | null {
  if (!isObject(ev)) return null;
  const info = ev.type === "rate_limit_event" ? ev.rate_limit_info : ev.rate_limit_info === undefined ? ev : undefined;
  if (!isObject(info)) return null;
  const status = info.status;
  if (status !== "allowed" && status !== "allowed_warning" && status !== "rejected") return null;
  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
  const window = RATE_LIMIT_WINDOWS[type];
  if (!window) return null;

  let usedPercent: number | null = null;
  if (typeof info.utilization === "number" && Number.isFinite(info.utilization)) {
    usedPercent = clampPercent(info.utilization * 100); // always a fraction, even past 1 (see the doc above)
  } else if (status === "rejected") {
    usedPercent = 100;
  }
  if (usedPercent === null) return null;

  let resetsAtMs: number | null = null;
  if (typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) && info.resetsAt > 0) {
    resetsAtMs = info.resetsAt > 1e12 ? info.resetsAt : info.resetsAt * 1000;
  }
  const meter: QuotaMeter = { id: window.id, label: window.label, usedPercent, resetsAtMs };
  if (window.scope) meter.scope = window.scope;
  return { meter, status };
}
