import { HARNESS_QUOTA_STALE_MS } from "../../shared/harness-limits.ts";
import type { AgentKind, Harness, HarnessQuota } from "../../shared/types.ts";
import { USAGE_MIN_REFRESH_MS, USAGE_ON_DEMAND_KINDS, USAGE_SUPPORTED_KINDS } from "../../shared/types.ts";
import { harnessUsage, harnesses } from "../db-async.ts";
import { broadcastAppEvent } from "../quit-guard.ts";
import { fetchAntigravityQuota } from "./antigravity-usage.ts";
import { usageFromRateLimitEvent } from "./claude-meters.ts";
import { fetchClaudeQuota } from "./claude-usage.ts";
import { fetchCodexQuota } from "./codex-usage.ts";

/**
 * Per-harness usage poller (docs/plans/harness-usage-tracker.md, §3 "Refresh:
 * SSE push + background poller", Wave B4). Mirrors the shape of the idle-
 * session reaper `reapIdleSessions()` (src/bun/orchestrator.ts) — a module-
 * level in-flight boolean guards overlapping sweeps, `await Bun.sleep(0)`
 * yields between candidates so a long sweep never blocks the event loop, and
 * every provider failure is swallowed so one bad harness can't abort the
 * sweep or crash the caller. Wave C wires `pollAllUsage` onto a
 * `USAGE_POLL_SWEEP_MS` timer (index.ts / headless.ts) and `refreshOne` onto
 * `POST /harnesses/:id/usage/refresh` (server.ts) — this module only
 * supplies the functions, it does not schedule itself.
 */

/**
 * Registry mapping `AgentKind` → provider fetcher. Deliberately a `Partial`
 * — gemini and grok have no usage provider yet (plan §1 "Non-goals": no
 * live gemini/grok data), so harnesses of those kinds are skipped by both
 * `refreshOne` (returns null, no snapshot stored) and `pollAllUsage` (filtered
 * out of the sweep). Adding a new provider later is one new module + one
 * line here + the kind added to `USAGE_SUPPORTED_KINDS` (shared/types.ts) —
 * the key type below is derived from that list so the webview's
 * supported-kind messaging can't drift from this registry. A kind that is
 * also in `USAGE_ON_DEMAND_KINDS` is read by `refreshOne` only, never by the
 * background sweep.
 */
export type UsageProvider = (h: Harness) => Promise<HarnessQuota>;

export const USAGE_PROVIDERS: Partial<Record<AgentKind, UsageProvider>> &
  Record<(typeof USAGE_SUPPORTED_KINDS)[number], UsageProvider> = {
  "claude-code": fetchClaudeQuota,
  codex: fetchCodexQuota,
  antigravity: fetchAntigravityQuota,
};

// ── Test seam ────────────────────────────────────────────────────────────
// Real providers start the agent's own CLI, so tests can't exercise this
// module's orchestration (freshness floor, force bypass, in-flight guard,
// upsert, broadcast) against them hermetically. `resolveProvider` is the
// single choke point `refreshOne`/`pollAllUsage` use to look up a kind's
// provider; tests substitute a fake via `__setUsageProviderForTest` without
// touching `USAGE_PROVIDERS` itself. With an empty override map (the default
// in production), `resolveProvider` is byte-for-byte equivalent to reading
// `USAGE_PROVIDERS[kind]` directly.
const providerOverrides = new Map<AgentKind, UsageProvider>();

function resolveProvider(kind: AgentKind): UsageProvider | undefined {
  return providerOverrides.get(kind) ?? USAGE_PROVIDERS[kind];
}

/** Test-only: override the provider for a kind (pass null to clear). Never use in production. */
export function __setUsageProviderForTest(
  kind: AgentKind,
  fn: UsageProvider | null,
): void {
  if (fn) providerOverrides.set(kind, fn);
  else providerOverrides.delete(kind);
}

/**
 * Refresh (or return the cached) `HarnessQuota` snapshot for one harness.
 *
 * - Unknown/disabled harness id → `null` (nothing to refresh, nothing to
 *   show).
 * - Kind has no registered provider (gemini, grok) → `null` — callers must
 *   not synthesize or store an empty snapshot; the UI falls back to just the
 *   availability dot for these kinds.
 * - Otherwise: unless `opts.force`, a cached snapshot fresher than
 *   `USAGE_MIN_REFRESH_MS` is returned as-is, without hitting the provider
 *   again — this is the per-provider floor from the plan (§3) that keeps a
 *   burst of force-refresh clicks or overlapping sweeps from hammering an
 *   undocumented endpoint. On an actual fetch, the provider is already
 *   fail-soft (never throws — resolves a `status:"error"|"unavailable"`
 *   quota instead), but the call is wrapped in try/catch anyway as a
 *   belt-and-braces backstop so a provider regression can never propagate
 *   into the poller/route caller. The fresh snapshot is persisted and
 *   broadcast to every webview before being returned.
 */
export async function refreshOne(
  harnessId: string,
  opts?: { force?: boolean },
): Promise<HarnessQuota | null> {
  const harness = await harnesses.getByIdOrKind(harnessId);
  if (!harness || !harness.enabled) return null;

  const provider = resolveProvider(harness.kind);
  if (!provider) return null;

  if (!opts?.force) {
    const cached = await harnessUsage.get(harness.id);
    // A snapshot `noteRateLimitEvent` built holds one window under a fresh stamp: it is not a complete read, so it
    // never counts for the floor.
    if (cached && !isPartialSnapshot(cached) && Date.now() - cached.fetchedAtMs < USAGE_MIN_REFRESH_MS) {
      return cached;
    }
  }

  let quota: HarnessQuota;
  try {
    quota = await provider(harness);
  } catch (err) {
    // Belt-and-braces: providers are documented to always resolve, never
    // throw. If one regresses, synthesize a snapshot rather than letting
    // the throw escape into the sweep/route caller. A throw on a call that
    // was not allowed to touch the IDE database is stored as `unavailable`,
    // not `error`, matching what the provider's own skip path reports.
    quota = {
      harnessId: harness.id,
      kind: harness.kind,
      planType: null,
      status: "error",
      source: "cache",
      fetchedAtMs: Date.now(),
      meters: [],
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  partialStamps.delete(harness.id);
  await harnessUsage.upsert(quota);
  broadcastAppEvent({ type: "harness_usage", quota, ts: Date.now() });
  return quota;
}

/**
 * The `fetchedAtMs` of the snapshot `noteRateLimitEvent` last stored for each harness. The stored row has no
 * "partial" column, so a snapshot is partial exactly when its stamp is the one recorded here: anything else that
 * replaces the row (a full provider read, a restart) carries another stamp, or no entry, and counts as complete.
 * One entry per Claude harness at most.
 */
const partialStamps = new Map<string, number>();

function isPartialSnapshot(quota: HarnessQuota): boolean {
  return partialStamps.get(quota.harnessId) === quota.fetchedAtMs;
}

/**
 * Fold a Claude `rate_limit_event` (seen during a turn) into the harness's snapshot, so the meters move while a
 * task runs and no extra read is needed. `usageFromRateLimitEvent` gives the one window the event is about; it
 * replaces that window in a snapshot that is still fresh, and otherwise starts a snapshot of its own (the older
 * windows are not vouched for by a newer timestamp). The result is recorded as partial, so a later `refreshOne` does
 * not take it for a complete read inside the 60 s floor. Saves and broadcasts like `refreshOne`. Resolves `null`
 * for an unknown or non-Claude harness, a message that is no rate-limit event, or an event with no number.
 * Called by the SDK driver (T42); never throws into it.
 */
export async function noteRateLimitEvent(harnessId: string, ev: unknown, now: number = Date.now()): Promise<HarnessQuota | null> {
  const update = usageFromRateLimitEvent(ev);
  if (!update) return null;
  const harness = await harnesses.getByIdOrKind(harnessId);
  if (!harness || harness.kind !== "claude-code") return null;
  const prior = await harnessUsage.get(harness.id);
  const fresh = prior !== null && prior.status === "ok" && now - prior.fetchedAtMs < HARNESS_QUOTA_STALE_MS;
  const kept = fresh ? prior.meters.filter((m) => m.id !== update.meter.id) : [];
  const quota: HarnessQuota = {
    harnessId: harness.id,
    kind: harness.kind,
    planType: fresh ? prior.planType : null,
    status: "ok",
    source: "sdk",
    fetchedAtMs: now,
    meters: [...kept, update.meter],
    reason: null,
  };
  // Recorded as partial: it holds the one window the event named (plus whatever the prior snapshot held), so
  // `refreshOne` must still run the full read when the 60 s floor matters.
  partialStamps.set(harness.id, now);
  await harnessUsage.upsert(quota);
  broadcastAppEvent({ type: "harness_usage", quota, ts: now });
  return quota;
}

// Guards `pollAllUsage` against overlapping sweeps — same pattern as
// orchestrator.ts's `reapInFlight`.
let pollInFlight = false;

/**
 * Sweep every enabled harness that has a usage provider, except the on-demand
 * kinds (`USAGE_ON_DEMAND_KINDS`), and refresh its quota snapshot (respecting
 * `refreshOne`'s freshness floor — a harness whose snapshot is still fresh is
 * a no-op read, not a refetch). A per-harness failure is logged and skipped so
 * one bad provider can't abort the sweep for the rest; only a failed read of
 * the harness list itself (the database worker restarting) rejects, and both
 * timer callers catch it. Overlapping calls (e.g. a slow sweep
 * still running when the next timer tick fires) are no-ops via the
 * module-level `pollInFlight` guard, mirroring `reapIdleSessions`.
 */
export async function pollAllUsage(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const candidates = (await harnesses.list()).filter(
      (h) => h.enabled && USAGE_PROVIDERS[h.kind] && !USAGE_ON_DEMAND_KINDS.has(h.kind),
    );
    for (const h of candidates) {
      // Yield between harnesses — mirrors reapIdleSessions's per-candidate
      // `Bun.sleep(0)` so a large harness list never blocks the event loop.
      await Bun.sleep(0);
      try {
        await refreshOne(h.id);
      } catch (err) {
        // refreshOne already fail-softs internally; this is a final
        // backstop so a single harness's failure never aborts the sweep.
        console.error("[agetor] usage poll failed for", h.id, err);
      }
    }
  } finally {
    pollInFlight = false;
  }
}
