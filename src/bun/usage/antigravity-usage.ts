/**
 * Antigravity quota reader (docs/architecture/harness-antigravity.md).
 *
 * The one source is the unmodified `agy` binary: `agy usage --json`. Agetor
 * never calls a Google endpoint and never reads an OAuth token. Unlike the
 * other providers this one spawns the CLI, which in turn asks Google, so it is
 * read only on demand: `pollAllUsage` skips the kind (`USAGE_ON_DEMAND_KINDS`)
 * and every trigger goes through `refreshOne` and its freshness floor.
 *
 * Fails soft like its siblings: `fetchAntigravityQuota` always resolves. Every
 * failure has a fixed reason and stderr is never read, so nothing the CLI
 * prints about the account can reach the UI.
 */

import type { Subprocess } from "bun";
import { cliVersionSatisfies } from "../../shared/cli-version.ts";
import { sanitizeCliLabel } from "../../shared/model-display.ts";
import type { Harness, HarnessQuota, QuotaMeter } from "../../shared/types.ts";
import { cachedCliVersion } from "../agent-status.ts";
import { harnessEnv, resolveBin } from "../agents.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";

/** The first `agy` with the `usage` subcommand. An older one is never asked. */
export const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

/** Budget for one `agy usage --json` (about 2.5 s on a healthy network). */
const DEFAULT_TIMEOUT_MS = 20_000;
let timeoutMs = DEFAULT_TIMEOUT_MS;

/** Far above a real reply (about 2 KB); past it the child is killed. */
const STDOUT_CAP_BYTES = 256 * 1024;

const UPDATE_REASON = `Update agy to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see usage.`;
const VERSION_UNKNOWN_REASON = "Couldn't read the agy version.";
const READ_FAILED_REASON = "`agy usage` failed. Check that agy is signed in.";
const BAD_REPLY_REASON = "`agy usage` returned a reply that couldn't be read.";
const NO_LIMITS_REASON = "agy reported no usage limits for this account.";

/** `window` values `agy` reports, named like the other providers' meters. */
const WINDOW_LABELS: Record<string, string> = { weekly: "Weekly", "5h": "Session (5h)" };

/**
 * Plan name per harness, as the ACP session reported it. `agy usage --json`
 * carries no plan or account field, so this is the only source. Memory only:
 * after a restart the plan is unknown until the harness's next turn.
 */
const tiers = new Map<string, string>();

/** Reads in progress, so turns that settle together share one child. */
const inFlight = new Map<string, Promise<HarnessQuota>>();

/** Remember the plan name (`_meta.antigravity.tier.name`) a session of this harness reported. */
export function noteAntigravityTier(harnessId: string, tier: string): void {
  const name = sanitizeCliLabel(tier);
  if (name) tiers.set(harnessId, name);
}

export function fetchAntigravityQuota(h: Harness): Promise<HarnessQuota> {
  const running = inFlight.get(h.id);
  if (running) return running;
  const read = readQuota(h).finally(() => inFlight.delete(h.id));
  inFlight.set(h.id, read);
  return read;
}

async function readQuota(h: Harness): Promise<HarnessQuota> {
  const snapshot = (
    status: HarnessQuota["status"],
    reason: string | null,
    meters: QuotaMeter[] = [],
  ): HarnessQuota => ({
    harnessId: h.id,
    kind: h.kind,
    // Read when the snapshot is built: a turn may report the plan mid-read.
    planType: tiers.get(h.id) ?? null,
    status,
    source: "api",
    fetchedAtMs: Date.now(),
    meters,
    reason,
  });

  let version: string | null = null;
  try {
    version = await cachedCliVersion(h);
  } catch {
    version = null;
  }
  // `usage` runs only on a version known to have it: what an older `agy` does
  // with the word is untested, so an unknown version is never guessed.
  const supported = cliVersionSatisfies(version, ANTIGRAVITY_USAGE_MIN_VERSION);
  if (supported === false) return snapshot("unavailable", UPDATE_REASON);
  if (supported === null) return snapshot("error", VERSION_UNKNOWN_REASON);

  const stdout = await runUsage(h);
  if (stdout === null) return snapshot("error", READ_FAILED_REASON);
  const meters = parseUsage(stdout);
  if (meters === null) return snapshot("error", BAD_REPLY_REASON);
  if (meters.length === 0) return snapshot("unavailable", NO_LIMITS_REASON);
  return snapshot("ok", null, meters);
}

/** `agy usage --json` with the harness's own env and `HOME`; `null` on a spawn
 *  failure, a non-zero exit, the time budget or the size cap. */
async function runUsage(h: Harness): Promise<string | null> {
  let proc: Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = coreSpawn([resolveBin(h), "usage", "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      cwd: dataDir,
      env: childEnv(harnessEnv(h)),
      // Its own process group, so the budget takes down whatever `agy` started.
      detached: true,
    }) as Subprocess<"ignore", "pipe", "ignore">;
  } catch {
    return null;
  }
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let aborted = false;
  const abort = (): void => {
    aborted = true;
    // The group first: a grandchild outlives a direct child that already
    // exited. `proc.kill` covers a group that is gone or was never made.
    try { process.kill(-proc.pid, "SIGKILL"); } catch { /* no such group */ }
    try { proc.kill("SIGKILL"); } catch { /* already exited */ }
    // A grandchild that left the group would otherwise hold the read open.
    void reader.cancel().catch(() => {});
  };
  const timer = setTimeout(abort, timeoutMs);
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > STDOUT_CAP_BYTES) {
        abort();
        break;
      }
      chunks.push(value);
    }
    // Still under the timer: a child can close stdout and linger.
    const code = await proc.exited;
    return !aborted && code === 0 ? Buffer.concat(chunks).toString("utf8") : null;
  } catch {
    abort();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * One meter per `command.data.groups[].buckets[]`, scoped to its group. `null`
 * for a reply of another shape; `[]` for a well-formed one with no buckets.
 * A bucket with no `remaining_fraction` is left out rather than guessed: how
 * `agy` writes an exhausted window has not been observed.
 */
function parseUsage(stdout: string): QuotaMeter[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const root = record(parsed);
  if (!root || (root.status !== undefined && root.status !== "SUCCESS")) return null;
  const groups = record(record(root.command)?.data)?.groups;
  if (!Array.isArray(groups)) return null;

  const meters: QuotaMeter[] = [];
  const seen = new Set<string>();
  let buckets = 0;
  for (const rawGroup of groups) {
    const group = record(rawGroup);
    if (!group || !Array.isArray(group.buckets)) continue;
    const scope = typeof group.name === "string" ? sanitizeCliLabel(group.name) : "";
    for (const rawBucket of group.buckets) {
      buckets++;
      const bucket = record(rawBucket);
      if (!bucket) continue;
      const id = typeof bucket.id === "string" ? sanitizeCliLabel(bucket.id) : "";
      const remaining = bucket.remaining_fraction;
      if (!id || seen.has(id) || typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      seen.add(id);

      const window = typeof bucket.window === "string" ? bucket.window : "";
      // `agy` names a bucket for what is left ("Weekly Limit Remaining");
      // the meter shows what is used.
      const named = typeof bucket.name === "string"
        ? sanitizeCliLabel(bucket.name).replace(/\s+Remaining$/i, "")
        : "";
      // An untouched window reports the epoch as its reset: there is none.
      const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      meters.push({
        id,
        label: WINDOW_LABELS[window] ?? (named || id),
        usedPercent: Math.round((1 - Math.min(1, Math.max(0, remaining))) * 100),
        resetsAtMs: reset > 0 ? reset : null,
        ...(scope ? { scope } : {}),
      });
    }
  }
  return buckets > 0 && meters.length === 0 ? null : meters;
}

export const __testing = {
  /** `null` restores the 20 s budget. */
  setTimeoutMs(ms: number | null): void {
    timeoutMs = ms ?? DEFAULT_TIMEOUT_MS;
  },
  reset(): void {
    timeoutMs = DEFAULT_TIMEOUT_MS;
    tiers.clear();
    inFlight.clear();
  },
};
