/**
 * Codex quota provider (docs/specs/session-survival.md, "Usage meters stop using
 * login tokens"; docs/plans/agent-host-claude-sdk.md T12, C7). Every number comes
 * from the user's own `codex`; Agetor opens no login and calls no ChatGPT
 * endpoint. In this order:
 *
 *  1. `source: "app-server"`: `account/rateLimits/read` on `codex app-server`
 *     (the same JSON-RPC session model discovery uses for `model/list`).
 *  2. `source: "session-file"`: the `rate_limits` of the newest `token_count`
 *     event in Codex's own rollout files (`sessions/` then `archived_sessions/`),
 *     stamped with the event's OWN timestamp. A snapshot that old says so
 *     (`fetchedAtMs` is the event's time, so the panel shows its age and the
 *     failover treats it as stale after `HARNESS_QUOTA_STALE_MS`), and a window
 *     that has since reset is dropped. Per openai/codex#14728 exec-mode sessions
 *     can carry no `rate_limits`: that is "no data", not an error.
 *  3. "unavailable": a snapshot with no meters and a reason.
 *
 * `auth.json` is never opened. `usage-sources.test.ts` fails if a token reader or
 * a ChatGPT call returns. `fetchCodexQuota` always resolves.
 */

import { closeSync, fstatSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import type { Harness, HarnessQuota, QuotaMeter } from "../../shared/types.ts";
import { harnessEnv, resolveBin } from "../agents.ts";
import { runJsonLineSession } from "../discovery/spawn-probe.ts";
import { codexHomeFor } from "../harness-config-root.ts";
import { isPlainDirBelow, openReadNoFollow } from "../no-follow.ts";

/** Budget for one `codex app-server` session: it starts in ~0.2 s and the rate-limit read asks the backend (~6 s measured). */
const APP_SERVER_TIMEOUT_MS = 20_000;
let appServerTimeoutMs = APP_SERVER_TIMEOUT_MS;

/** Filename pattern for a codex session rollout log. */
const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl$/;

/** Bound on how deep we'll recurse under `sessions/`/`archived_sessions/`. */
const MAX_WALK_DEPTH = 6;

/** How much of the newest rollout's end we scan for its last `rate_limits`.
 *  codex writes a `token_count` event after every model turn, so the latest
 *  one sits near the end; reading only the tail keeps a long session's
 *  hundreds of MB off the main thread. */
const ROLLOUT_TAIL_BYTES = 8 * 1024 * 1024;

/**
 * The CODEX_HOME this harness's codex runs with: the shared resolver that
 * mirrors `harnessEnv` (harness-config-root.ts).
 */
export function codexHome(harness: Harness): string {
  return codexHomeFor(harness);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The first of the given spellings (`used_percent` in a rollout file, `usedPercent` from the app-server). */
function pick(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) if (o[key] !== undefined && o[key] !== null) return o[key];
  return undefined;
}

/** Infer a stable meter id + label from a rate-limit window's duration. */
function inferWindowRole(seconds: number): { id: string; label: string } {
  if (!Number.isFinite(seconds) || seconds <= 0) return { id: "window", label: "Usage" };
  if (seconds <= 6 * 3600) return { id: "session", label: "Session (5h)" };
  if (seconds >= 6 * 24 * 3600 && seconds <= 8 * 24 * 3600) return { id: "weekly", label: "Weekly" };
  const hours = Math.round(seconds / 3600);
  return { id: `window_${seconds}`, label: `${hours}h window` };
}

/** Add a "credits" meter (balance-in-label, no percent) when applicable. */
function pushCreditsMeter(meters: QuotaMeter[], credits: unknown): void {
  if (!isObject(credits)) return;
  const hasCredits = pick(credits, "has_credits", "hasCredits");
  const balanceRaw = credits.balance;
  if (hasCredits === true && credits.unlimited !== true && balanceRaw !== null && balanceRaw !== undefined) {
    const balance = typeof balanceRaw === "number" ? balanceRaw : typeof balanceRaw === "string" ? Number(balanceRaw) : NaN;
    meters.push({
      id: "credits",
      label: `Credits: ${String(balanceRaw)}`,
      // A zero (or negative) balance means no pay-as-you-go headroom is left.
      usedPercent: balanceRaw !== "" && Number.isFinite(balance) && balance <= 0 ? 100 : 0,
      resetsAtMs: null,
    });
  }
}

/** Which windows of a snapshot still describe the account now (rollout files only; the app-server answers live). */
interface Expiry {
  /** Now. A window whose reset time has passed, or that is shorter than the snapshot's age, no longer applies. */
  nowMs: number;
}

/**
 * Pure mapper: one codex rate-limit snapshot (`primary`, `secondary`, `credits`) to meters. Reads both
 * spellings: a rollout file's `rate_limits` (`used_percent`, `window_minutes`, `resets_at`, `resets_in_seconds`)
 * and the app-server's `rateLimits` (`usedPercent`, `windowDurationMins`, `resetsAt`). Never throws; unrecognized
 * input is `[]`. With `expiry`, a window that has already reset since `fetchedAtMs`, or whose whole length is
 * shorter than the snapshot's age, is left out: its percentage is about a window that is over.
 */
export function parseCodexRateLimits(rateLimits: unknown, fetchedAtMs: number, expiry?: Expiry): QuotaMeter[] {
  try {
    if (!isObject(rateLimits)) return [];
    const meters: QuotaMeter[] = [];

    const buildMeter = (window: unknown, fallbackId: string): QuotaMeter | null => {
      if (!isObject(window)) return null;
      const usedPercentRaw = pick(window, "used_percent", "usedPercent");
      if (typeof usedPercentRaw !== "number" || !Number.isFinite(usedPercentRaw)) return null;
      const minutesRaw = pick(window, "window_minutes", "windowDurationMins");
      const minutes = typeof minutesRaw === "number" ? minutesRaw : 0;
      const role = inferWindowRole(minutes * 60);
      let resetsAtMs: number | null = null;
      const resetsAt = pick(window, "resets_at", "resetsAt");
      const resetsIn = window.resets_in_seconds;
      if (typeof resetsAt === "number" && resetsAt > 0) {
        resetsAtMs = resetsAt * 1000;
      } else if (typeof resetsIn === "number" && resetsIn >= 0) {
        resetsAtMs = fetchedAtMs + resetsIn * 1000;
      }
      if (expiry) {
        if (resetsAtMs !== null && resetsAtMs <= expiry.nowMs) return null;
        if (minutes > 0 && expiry.nowMs - fetchedAtMs > minutes * 60_000) return null;
      }
      return {
        id: role.id === "window" ? fallbackId : role.id,
        label: role.label,
        usedPercent: Math.round(Math.min(100, Math.max(0, usedPercentRaw))),
        resetsAtMs,
      };
    };

    const primary = buildMeter(rateLimits.primary, "primary");
    if (primary) meters.push(primary);
    const secondary = buildMeter(rateLimits.secondary, "secondary");
    if (secondary) meters.push(secondary);
    pushCreditsMeter(meters, rateLimits.credits);
    return meters;
  } catch {
    return [];
  }
}

/** The plan name a snapshot carries (`plan_type` in a rollout file, `planType` from the app-server). */
function planTypeOf(rateLimits: unknown): string | null {
  if (!isObject(rateLimits)) return null;
  const plan = pick(rateLimits, "plan_type", "planType");
  return typeof plan === "string" && plan && plan !== "unknown" ? plan : null;
}

/**
 * Map the `account/rateLimits/read` result: the `codex` bucket (the plan's own windows and credits), then
 * every other bucket in `rateLimitsByLimitId` as model-scoped meters under its `limitName`. Falls back to the
 * single-bucket `rateLimits` an older server sends alone. `[]` for anything else.
 */
export function parseCodexRateLimitsRead(result: unknown, fetchedAtMs: number): { meters: QuotaMeter[]; planType: string | null } {
  if (!isObject(result)) return { meters: [], planType: null };
  const byId = isObject(result.rateLimitsByLimitId) ? result.rateLimitsByLimitId : null;
  const main = (byId && isObject(byId.codex) ? byId.codex : null) ?? result.rateLimits;
  const meters = parseCodexRateLimits(main, fetchedAtMs);
  if (byId) {
    for (const [limitId, bucket] of Object.entries(byId)) {
      if (limitId === "codex" || !isObject(bucket)) continue;
      const name = typeof bucket.limitName === "string" && bucket.limitName ? bucket.limitName : limitId;
      for (const m of parseCodexRateLimits(bucket, fetchedAtMs)) {
        if (m.id === "credits") continue;
        meters.push({ ...m, id: `${limitId}_${m.id}`, label: `${name} — ${m.label}`, scope: name });
      }
    }
  }
  return { meters, planType: planTypeOf(main) };
}

/** One candidate rollout file with its mtime, for newest-file selection. */
interface RolloutCandidate {
  filePath: string;
  mtimeMs: number;
}

/** Recursively collect `rollout-*.jsonl` files under `dir`, bounded by depth.
 *  Dirents carry the entry's own type, so a symlinked folder or file is never
 *  followed. */
function collectRolloutFiles(dir: string, depth: number, out: RolloutCandidate[]): void {
  if (depth > MAX_WALK_DEPTH) return;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRolloutFiles(entryPath, depth + 1, out);
    } else if (entry.isFile() && ROLLOUT_FILE_RE.test(entry.name)) {
      try {
        const stat = statSync(entryPath);
        out.push({ filePath: entryPath, mtimeMs: stat.mtimeMs });
      } catch {
        // Skip files that vanish between readdir and stat.
      }
    }
  }
}

/**
 * Descend the lexically-greatest subdirectory at each level to reach the
 * newest `YYYY/MM/DD` day directory that actually holds rollout files. The
 * codex `sessions/YYYY/MM/DD/` layout sorts lexically by date, so this avoids
 * `stat`-ing the entire (potentially thousands-of-files) tree on every poll
 * sweep — we only walk one day's worth of files. Returns the directory that
 * directly contains `rollout-*.jsonl`, or `null` if none is found within a
 * few levels. Never throws.
 */
function newestRolloutDir(root: string): string | null {
  let dir = root;
  for (let level = 0; level <= MAX_WALK_DEPTH; level++) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    if (entries.some((e) => e.isFile() && ROLLOUT_FILE_RE.test(e.name))) return dir;
    const subdirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    const next = subdirs[subdirs.length - 1];
    if (!next) return null;
    dir = path.join(dir, next);
  }
  return null;
}

/**
 * The trailing `ROLLOUT_TAIL_BYTES` of a rollout file as text, starting at a
 * line boundary. Opened no-follow and regular-file-only: codex writes these
 * files itself, so a symlink or FIFO in their place is an agent's plant
 * (no-follow.ts). Throws on an unreadable file.
 */
function readRolloutTail(filePath: string): string {
  const fd = openReadNoFollow(filePath);
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - ROLLOUT_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    let text = buf.subarray(0, read).toString("utf8");
    // Drop the partial first line of a cut tail.
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

/**
 * Find the newest `rollout-*.jsonl` under `<codexHome>/sessions/` (falling
 * back to `<codexHome>/archived_sessions/` when `sessions/` has nothing),
 * and pull the last `token_count` event's `rate_limits` blob out of its
 * tail, with the event's own `timestamp` (`timestampMs`, null when the line
 * carries none or an unreadable one). Both folders are agent-writable, so each
 * is listed only while it is a real directory below CODEX_HOME
 * (`isPlainDirBelow`: a `sessions` linked into a protected folder is skipped).
 * Never throws: `null` on any I/O or parse failure, or when no rollout file
 * carries a `rate_limits` blob at all.
 */
export function readNewestCodexRateLimits(
  harness: Harness,
): { rateLimits: unknown; mtimeMs: number; timestampMs: number | null } | null {
  try {
    const home = codexHome(harness);
    const candidates: RolloutCandidate[] = [];
    // Fast path: only scan the newest day directory (cheap, one day's files).
    const roots = ["sessions", "archived_sessions"]
      .map((sub) => path.join(home, sub))
      .filter((root) => isPlainDirBelow(home, root));
    for (const root of roots) {
      const dayDir = newestRolloutDir(root);
      if (dayDir) collectRolloutFiles(dayDir, MAX_WALK_DEPTH, candidates);
      if (candidates.length > 0) break;
    }
    // Safety net: if the lexical-newest-day heuristic found nothing (empty or
    // unexpected layout), fall back to the bounded full walk so real data
    // in an oddly-structured tree isn't missed.
    if (candidates.length === 0) {
      for (const root of roots) collectRolloutFiles(root, 0, candidates);
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const newest = candidates[0];
    if (!newest) return null;
    const text = readRolloutTail(newest.filePath);
    const lines = text.split("\n");

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObject(obj)) continue;
      const payload = isObject(obj.payload) ? obj.payload : null;
      const limits = obj.type === "event_msg" && payload?.type === "token_count" && payload.rate_limits
        ? payload.rate_limits
        : obj.rate_limits;
      if (!limits) continue;
      const stamp = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
      return { rateLimits: limits, mtimeMs: newest.mtimeMs, timestampMs: Number.isNaN(stamp) ? null : stamp };
    }
    return null;
  } catch {
    return null;
  }
}

const UNAVAILABLE_REASON = "No Codex rate-limit data yet. Run a task on this harness once (exec-mode sessions record none).";

function snapshot(
  harness: Harness,
  fields: Pick<HarnessQuota, "status" | "source" | "fetchedAtMs" | "meters" | "reason"> & { planType?: string | null },
): HarnessQuota {
  return { harnessId: harness.id, kind: harness.kind, planType: fields.planType ?? null, ...fields };
}

/**
 * Step 1: `account/rateLimits/read` over `codex app-server` stdio (JSON-RPC, one object per line), run as the
 * harness's own account (its binary and `CODEX_HOME`). `null` for a spawn failure, a timeout, a JSON-RPC error
 * (a signed-out or API-key account) or an answer with no meters. Codex asks its backend itself; Agetor holds no token.
 */
async function readViaAppServer(harness: Harness): Promise<HarnessQuota | null> {
  const INIT_ID = 1;
  const READ_ID = 2;
  let result: unknown;
  await runJsonLineSession({
    cmd: [resolveBin(harness), "app-server"],
    env: harnessEnv(harness),
    timeoutMs: appServerTimeoutMs,
    start: (write) =>
      write({ jsonrpc: "2.0", id: INIT_ID, method: "initialize", params: { clientInfo: { name: "agetor", title: "Agetor", version: pkg.version } } }),
    onMessage: (msg, write) => {
      // A request or notification from the server carries a `method`; only a reply to ours does not.
      if (!isObject(msg) || typeof msg.id !== "number" || typeof msg.method === "string") return;
      if (msg.id === INIT_ID) {
        if (msg.error) return "done";
        write({ jsonrpc: "2.0", method: "initialized", params: {} });
        write({ jsonrpc: "2.0", id: READ_ID, method: "account/rateLimits/read" });
        return;
      }
      if (msg.id === READ_ID) {
        if (!msg.error) result = msg.result;
        return "done";
      }
    },
  });
  const fetchedAtMs = Date.now();
  const { meters, planType } = parseCodexRateLimitsRead(result, fetchedAtMs);
  if (meters.length === 0) return null;
  return snapshot(harness, { planType, status: "ok", source: "app-server", fetchedAtMs, meters, reason: null });
}

/**
 * Step 2: the newest `token_count` rate limits in Codex's own session files, stamped with the event's own time.
 * A file with no timestamp on that line is not used (its age would be a guess).
 */
function readViaSessionFiles(harness: Harness): HarnessQuota | null {
  const found = readNewestCodexRateLimits(harness);
  if (!found || found.timestampMs === null) return null;
  const meters = parseCodexRateLimits(found.rateLimits, found.timestampMs, { nowMs: Date.now() });
  if (meters.length === 0) return null;
  return snapshot(harness, {
    planType: planTypeOf(found.rateLimits),
    status: "ok",
    source: "session-file",
    fetchedAtMs: found.timestampMs,
    meters,
    reason: null,
  });
}

/**
 * Resolve a codex harness's quota: `account/rateLimits/read` first, then the session files' last snapshot with
 * its own timestamp, then "unavailable". Always resolves; safe to call from the background poller.
 */
export async function fetchCodexQuota(harness: Harness): Promise<HarnessQuota> {
  try {
    const live = await readViaAppServer(harness);
    if (live) return live;
  } catch {
    // fall through to the session files
  }
  try {
    const stored = readViaSessionFiles(harness);
    if (stored) return stored;
  } catch {
    // fall through to unavailable
  }
  return snapshot(harness, { status: "unavailable", source: "session-file", fetchedAtMs: Date.now(), meters: [], reason: UNAVAILABLE_REASON });
}

export const __testing = {
  /** `null` restores the default budget. */
  setAppServerTimeoutMs(ms: number | null): void {
    appServerTimeoutMs = ms ?? APP_SERVER_TIMEOUT_MS;
  },
};
