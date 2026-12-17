/**
 * What a Claude session may start at launch (docs/plans/claude-mcp-plugins-parity.md §3.6): project servers nobody approved are
 * held back, connectors that would push out a plugin's server are hidden, and a session Agetor cannot judge starts with no MCP
 * server at all. The one place that decides it, for a task's launch and for a manager child alike.
 */

import { EXT_MIN_CLAUDE } from "../../shared/claude-ext.ts";
import { cliVersionSatisfies, parseCliVersion } from "../../shared/cli-version.ts";
import type { Harness } from "../../shared/types.ts";
import { heldNames, pendingServers } from "./approvals.ts";
import { stillDuplicate } from "./census.ts";
import type { Approvals, Census, ConfigRead, LaunchHold } from "./types.ts";

/** How long a first launch waits for the duplicate-connector check. */
const CENSUS_WAIT_MS = 8_000;
/** How long a launch waits for `claude --version`, asked only when nothing is cached and something would be held. */
const VERSION_WAIT_MS = 5_000;
/** A wait longer than this makes the files read before it old. */
const OLD_AFTER_MS = 100;

const OFF_VALUES = new Set(["0", "false", "off", "no"]);

/** The kill switch: with `AGETOR_CLAUDE_EXT_HOLD` off, nothing is held, hidden or started strict. */
export function holdSwitchedOff(env: Record<string, string | undefined> = process.env): boolean {
  return OFF_VALUES.has((env.AGETOR_CLAUDE_EXT_HOLD ?? "").trim().toLowerCase());
}

export interface LaunchHoldInput {
  harness: Harness;
  cwd: string;
  /** The cached version; null when nothing has asked yet. */
  claudeVersion: string | null;
  taskId?: string;
  /** `run` for a task's launch, `stored` for a manager child, `none` for the census child itself. */
  census: "run" | "stored" | "none";
}

export interface LaunchHoldDeps {
  approvals: Pick<Approvals, "chainFor">;
  census: Pick<Census, "stored" | "run">;
  config: Pick<ConfigRead, "readPluginServersOnDisk">;
  /** Asks the account's `claude` for its version (`cachedCliVersion`); null when it does not say. */
  askVersion(harness: Harness): Promise<string | null>;
  censusWaitMs?: number;
  versionWaitMs?: number;
  /** Milliseconds that only go forward. */
  clock?: () => number;
  log?: (line: string) => void;
}

/** What `work` gives within `ms`, else `late`. The work goes on, and a failure after that is nobody's to handle. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Where an error came from, without its message: that can quote a server's definition. */
function whereFrom(err: unknown): string {
  if (!(err instanceof Error)) return "an unknown error";
  const frame = err.stack?.split("\n").find((l) => /^\s*at /.test(l))?.trim();
  return frame ? `${err.name} ${frame}` : err.name;
}

export function makeLaunchHold(deps: LaunchHoldDeps): (a: LaunchHoldInput) => Promise<LaunchHold> {
  const log = deps.log ?? ((line) => console.warn(line));
  const clock = deps.clock ?? (() => performance.now());
  let offLogged = false;

  /** Holding by name is measured from `EXT_MIN_CLAUDE` on; on anything older it could silently hold nothing. */
  async function canHold(harness: Harness, cached: string | null): Promise<boolean> {
    if (parseCliVersion(cached)) return cliVersionSatisfies(cached, EXT_MIN_CLAUDE) === true;
    // Right after a boot nothing is cached, and the day's first task would start with no servers for no reason.
    const asked = await within(deps.askVersion(harness), deps.versionWaitMs ?? VERSION_WAIT_MS);
    return asked !== "late" && cliVersionSatisfies(asked, EXT_MIN_CLAUDE) === true;
  }

  /** The connectors to hide. Missing one costs a duplicate, so a check that fails or is late never holds a launch up. */
  async function deniedConnectors(a: LaunchHoldInput): Promise<string[]> {
    if (a.census === "none") return [];
    let record = await deps.census.stored(a.harness.id);
    // `checkedAt` 0: found on a live session, and no check has run yet.
    if (a.census === "run" && !record?.checkedAt) {
      // Nothing is stored for a check that failed, so the next launch tries again. One that is only late still stores what it
      // finds, or an account with a slow start would wait at every launch.
      const ran = await within(deps.census.run(a.harness.id).catch(() => null), deps.censusWaitMs ?? CENSUS_WAIT_MS);
      if (ran !== null && ran !== "late") record = ran;
    }
    if (!record || record.hidden.length === 0) return [];
    // Only for a plugin this session loads: one enabled in another repository, or removed from a terminal since the check,
    // would leave the session with neither copy. Nor for a plugin whose server has moved to another address since.
    const here = await deps.config.readPluginServersOnDisk(a.harness, a.cwd);
    return [...new Set(record.hidden.filter((h) => here.some((p) => stillDuplicate(h, p))).map((h) => h.connector))];
  }

  async function decide(a: LaunchHoldInput): Promise<LaunchHold> {
    if (holdSwitchedOff()) {
      if (!offLogged) log("[claude-ext] AGETOR_CLAUDE_EXT_HOLD is off: project MCP servers start without being approved");
      offLogged = true;
      return { settings: {}, strict: false, pending: [], reason: "switched-off" };
    }
    let holds: boolean | undefined;
    let denied: string[] | undefined;
    // What is returned comes from files read after the last wait: a server added to one meanwhile would start unapproved.
    // Each round that starts over has settled one of the two questions above, so there are three at most.
    for (;;) {
      const chain = await deps.approvals.chainFor(a.cwd, a.harness);
      const readAt = clock();
      if (chain === "unknown") return { settings: {}, strict: true, pending: [], reason: "unreadable" };
      const held = heldNames(chain);
      if (held.length > 0) {
        if (holds === undefined) {
          holds = await canHold(a.harness, a.claudeVersion);
          if (clock() - readAt > OLD_AFTER_MS) continue;
        }
        if (!holds) return { settings: {}, strict: true, pending: pendingServers(chain), reason: "claude-too-old" };
      }
      if (denied === undefined) {
        denied = await deniedConnectors(a);
        if (clock() - readAt > OLD_AFTER_MS) continue;
      }
      const settings: LaunchHold["settings"] = {};
      if (held.length > 0) settings.disabledMcpjsonServers = held;
      if (denied.length > 0) settings.deniedMcpServers = denied.map((serverName) => ({ serverName }));
      return { settings, strict: false, pending: pendingServers(chain) };
    }
  }

  /** Never throws: what cannot be judged starts no MCP server, and the launch goes on. */
  return async (a) => {
    try {
      return await decide(a);
    } catch (err) {
      log(`[claude-ext] could not work out which MCP servers may start: ${whereFrom(err)}`);
      return { settings: {}, strict: true, pending: [], reason: "error" };
    }
  };
}
