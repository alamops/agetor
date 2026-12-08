/**
 * Claude Code usage meters (docs/specs/session-survival.md, "Usage meters stop
 * using login tokens"; docs/plans/agent-host-claude-sdk.md T12, C7). Every number
 * comes from the user's own `claude`; Agetor opens no login. In this order:
 *
 *  1. `source: "sdk"`: a short `agent-host usage` child (`host/claude-usage.ts`)
 *     asks the installed `claude` for the data behind `/usage`, with no prompt,
 *     no saved session, no hooks and no MCP servers. The core never loads the SDK.
 *  2. `source: "cache"`: the `cachedUsageUtilization` block Claude Code writes to
 *     its own `.claude.json`, with the timestamp it wrote beside it, so a stale
 *     snapshot says how old it is. Read no-follow; no other field of the file is used.
 *  3. "unavailable": a snapshot with no meters and a reason.
 *
 * A missing, renamed or rejected SDK call is step 2, never an error. There is no
 * step that reads a token, a keychain item or `.credentials.json`, and
 * `usage-sources.test.ts` fails if one comes back.
 *
 * `fetchClaudeQuota` always resolves. A `rate_limit_event` during a turn is
 * folded in by `usage/poller.ts` `noteRateLimitEvent` (`usageFromRateLimitEvent`).
 */

import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Harness, HarnessQuota, QuotaMeter } from "../../shared/types.ts";
import { harnessEnv, resolveBin } from "../agents.ts";
import { dataDir } from "../db-path.ts";
import { runCapture } from "../discovery/spawn-probe.ts";
import { claudeJsonDirFor } from "../harness-config-root.ts";
import { resolveHostCommand } from "../host/entry.ts";
import { readAccountFileText } from "../no-follow.ts";
import { parseClaudeUsage, usageFromRateLimitEvent } from "./claude-meters.ts";

export { parseClaudeUsage, usageFromRateLimitEvent };

/** Upper bound on the `.claude.json` blob we parse: its per-project history keeps it at a few MB. */
const DOT_JSON_MAX_BYTES = 64 * 1024 * 1024;

/** The host child gives up after 20 s (`CLAUDE_USAGE_TIMEOUT_MS`); the core waits a little longer. */
const HOST_CHILD_TIMEOUT_MS = 25_000;
let hostChildTimeoutMs = HOST_CHILD_TIMEOUT_MS;

const UNAVAILABLE_REASON =
  "No usage data for this account yet. Run a task on this harness once and Claude Code will record its usage.";

/**
 * Path to the `.claude.json` claude reads and writes for this harness: `~/.claude.json` for the main account
 * (`<HOME>/.claude.json` when the env map sets HOME), and `<dir>/.claude.json` under any pinned config dir
 * (`CLAUDE_CONFIG_DIR` is the `.claude/` equivalent, and `.claude.json` sits directly under it).
 */
export function claudeDotJsonPath(harness: Harness): string {
  return path.join(claudeJsonDirFor(harness), ".claude.json");
}

/** Test seams: the command that stands in for the host bundle, and in-flight reads. */
let hostCommandOverride: readonly string[] | null = null;
const inFlight = new Map<string, Promise<HarnessQuota>>();

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function snapshot(
  harness: Harness,
  fields: Pick<HarnessQuota, "status" | "source" | "fetchedAtMs" | "meters" | "reason"> & { planType?: string | null },
): HarnessQuota {
  return { harnessId: harness.id, kind: harness.kind, planType: fields.planType ?? null, ...fields };
}

/** An empty folder for the child to run in, so nothing of a project can be read. */
function probeCwd(): string {
  const dir = path.join(dataDir, "discovery", "probe-cwd");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** One meter from the child's JSON, rebuilt field by field: the child is a process we start, not data we trust. */
function cleanMeter(raw: unknown): QuotaMeter | null {
  if (!isObject(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id || typeof raw.label !== "string") return null;
  const used = raw.usedPercent;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const reset = raw.resetsAtMs;
  const meter: QuotaMeter = {
    id: raw.id,
    label: raw.label,
    usedPercent: Math.round(Math.min(100, Math.max(0, used))),
    resetsAtMs: typeof reset === "number" && Number.isFinite(reset) && reset > 0 ? reset : null,
  };
  if (typeof raw.scope === "string" && raw.scope) meter.scope = raw.scope;
  return meter;
}

/** Step 1: the host's `usage` child. `null` for anything but a clean answer with meters. */
async function readViaSdk(harness: Harness): Promise<HarnessQuota | null> {
  let argv: string[];
  try {
    const command = resolveHostCommand({
      dataDir,
      id: "usage",
      override: hostCommandOverride,
      args: ["usage", "--bin", resolveBin(harness), "--cwd", probeCwd()],
    });
    argv = command.argv;
  } catch {
    return null;
  }
  const run = await runCapture(argv, { env: harnessEnv(harness), cwd: dataDir, timeoutMs: hostChildTimeoutMs });
  if (!run.ok) return null;
  const line = run.stdout.trim().split("\n").pop() ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(parsed) || parsed.ok !== true || !Array.isArray(parsed.windows)) return null;
  const meters = parsed.windows.map(cleanMeter).filter((m): m is QuotaMeter => m !== null);
  if (meters.length === 0) return null;
  const fetchedAtMs = typeof parsed.fetchedAtMs === "number" && Number.isFinite(parsed.fetchedAtMs) ? parsed.fetchedAtMs : Date.now();
  return snapshot(harness, {
    planType: typeof parsed.planType === "string" && parsed.planType ? parsed.planType : null,
    status: "ok",
    source: "sdk",
    fetchedAtMs,
    meters,
    reason: null,
  });
}

/**
 * Step 2: Claude Code's own usage cache. The snapshot carries the time Claude Code wrote it (`fetchedAtMs`), so
 * the panel shows its age and the failover treats an old one as stale. A cache with no timestamp is not used:
 * its age would be a guess. Only `cachedUsageUtilization` is read from the file.
 */
function readViaCache(harness: Harness): HarnessQuota | null {
  try {
    const parsed: unknown = JSON.parse(readAccountFileText(claudeDotJsonPath(harness), DOT_JSON_MAX_BYTES));
    const cached = isObject(parsed) ? parsed.cachedUsageUtilization : null;
    if (!isObject(cached)) return null;
    const fetchedAtMs = cached.fetchedAtMs;
    if (typeof fetchedAtMs !== "number" || !Number.isFinite(fetchedAtMs) || fetchedAtMs <= 0) return null;
    const meters = parseClaudeUsage(cached.utilization);
    if (meters.length === 0) return null;
    return snapshot(harness, { status: "ok", source: "cache", fetchedAtMs, meters, reason: null });
  } catch {
    return null;
  }
}

async function resolveQuota(harness: Harness): Promise<HarnessQuota> {
  try {
    const sdk = await readViaSdk(harness);
    if (sdk) return sdk;
  } catch {
    // fall through to the cache
  }
  const cache = readViaCache(harness);
  if (cache) return cache;
  return snapshot(harness, {
    status: "unavailable",
    source: "cache",
    fetchedAtMs: Date.now(),
    meters: [],
    reason: UNAVAILABLE_REASON,
  });
}

/**
 * The usage snapshot for a claude-code harness: SDK, then the file cache, then "unavailable". Always resolves.
 * Reads of one harness that overlap share one child.
 */
export function fetchClaudeQuota(harness: Harness): Promise<HarnessQuota> {
  const running = inFlight.get(harness.id);
  if (running) return running;
  const read = resolveQuota(harness).finally(() => inFlight.delete(harness.id));
  inFlight.set(harness.id, read);
  return read;
}

export const __testing = {
  /** Replace the host command (`[bun, fake-host.ts]`, without the `usage` arguments); `null` restores discovery. */
  setHostCommand(argv: readonly string[] | null): void {
    hostCommandOverride = argv;
  },
  /** `null` restores the default budget. */
  setHostTimeoutMs(ms: number | null): void {
    hostChildTimeoutMs = ms ?? HOST_CHILD_TIMEOUT_MS;
  },
  reset(): void {
    hostCommandOverride = null;
    hostChildTimeoutMs = HOST_CHILD_TIMEOUT_MS;
    inFlight.clear();
  },
};
