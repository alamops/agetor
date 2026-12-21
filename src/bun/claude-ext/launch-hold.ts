/**
 * What a Claude session may start at launch (docs/plans/claude-mcp-plugins-parity.md §3.6): project servers nobody approved are
 * held back, connectors that would push out a plugin's server are hidden, and a session Agetor cannot judge starts with no MCP
 * server at all. The one place that decides it, for a task's launch and for a manager child alike.
 */

import { EXT_MIN_CLAUDE, type CapabilitiesResult, type StrictReason } from "../../shared/claude-ext.ts";
import { cliVersionSatisfies, parseCliVersion } from "../../shared/cli-version.ts";
import type { Harness } from "../../shared/types.ts";
import { heldNames, pendingServers, unjudged } from "./approvals.ts";
import { stillDuplicate } from "./census.ts";
import type { Approvals, AskedRepo, Census, ConfigRead, LaunchHold } from "./types.ts";

/** How long a first launch waits for the duplicate-connector check. */
const CENSUS_WAIT_MS = 8_000;
/** How long a launch waits for the version of the `claude` it starts, asked only when something would be held. */
const VERSION_WAIT_MS = 5_000;

const OFF_VALUES = new Set(["0", "false", "off", "no"]);

/** The kill switch: with `AGETOR_CLAUDE_EXT_HOLD` off, nothing is held, hidden or started strict. */
export function holdSwitchedOff(env: Record<string, string | undefined> = process.env): boolean {
  return OFF_VALUES.has((env.AGETOR_CLAUDE_EXT_HOLD ?? "").trim().toLowerCase());
}

/**
 * Why a session runs with no MCP server, as Agetor explains it: the one place that says so for the overview, the servers list
 * and a refused reload. Null when the session is not strict, and when the account's own arguments (`--strict-mcp-config` in
 * them) asked for it: Agetor did nothing there, and a restart would start it the same way. The kill switch never makes a
 * launch strict, so a strict session that names it got there by those arguments too.
 */
export function strictReasonOf(launch: Pick<CapabilitiesResult["launch"], "strict" | "reason">): StrictReason | null {
  return launch.strict && launch.reason !== undefined && launch.reason !== "switched-off" ? launch.reason : null;
}

export interface LaunchHoldInput {
  harness: Harness;
  cwd: string;
  /**
   * The version the caller saw last, from a cache that does not look at the binary. Never what decides: the `claude` about to
   * run may have been upgraded or downgraded since, so `askVersion` is asked.
   */
  claudeVersion?: string | null;
  taskId?: string;
  /** `run` for a task's launch, `stored` for a manager child, `none` for the census child itself. */
  census: "run" | "stored" | "none";
}

export interface LaunchHoldDeps {
  approvals: Pick<Approvals, "chainFor">;
  census: Pick<Census, "stored" | "run">;
  config: Pick<ConfigRead, "readPluginServersOnDisk">;
  /**
   * The version of the account's `claude` asked of it now (`cachedCliVersionOfThisBinary`, which runs `claude --version` each
   * time and falls back only to what the same file said before when that fails); null when it does not say.
   */
  askVersion(harness: Harness): Promise<string | null>;
  censusWaitMs?: number;
  versionWaitMs?: number;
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
  let offLogged = false;

  /**
   * Holding by name is measured from `EXT_MIN_CLAUDE` on; on anything older it could silently hold nothing. The version is the
   * one of the binary about to run: a remembered one from before a downgrade would hold by name on a `claude` that ignores it.
   * One that does not come in time, or says nothing, starts the session strict too, but as a check that could not be made: a
   * slow `claude --version` under load says nothing about how old it is. A pre-release of `EXT_MIN_CLAUDE` comes before it.
   */
  async function canHold(harness: Harness): Promise<"yes" | "too-old" | "unknown"> {
    const asked = await within(deps.askVersion(harness), deps.versionWaitMs ?? VERSION_WAIT_MS);
    if (asked === "late" || parseCliVersion(asked) === null) return "unknown";
    return cliVersionSatisfies(asked, EXT_MIN_CLAUDE) === true ? "yes" : "too-old";
  }

  /** The connectors to hide. Missing one costs a duplicate, so a check that fails or is late never holds a launch up. */
  async function deniedConnectors(a: LaunchHoldInput): Promise<string[]> {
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
    const here = await deps.config.readPluginServersOnDisk(a.harness, a.cwd, a.taskId);
    return [...new Set(record.hidden.filter((h) => here.some((p) => stillDuplicate(h, p))).map((h) => h.connector))];
  }

  async function decide(a: LaunchHoldInput): Promise<LaunchHold> {
    if (holdSwitchedOff()) {
      if (!offLogged) log("[claude-ext] AGETOR_CLAUDE_EXT_HOLD is off: project MCP servers start without being approved");
      offLogged = true;
      return { settings: {}, strict: false, pending: [], reason: "switched-off" };
    }
    let holds: "yes" | "too-old" | "unknown" | undefined;
    let denied: string[] | undefined = a.census === "none" ? [] : undefined;
    // What is returned comes from files read after the last wait, however short that was: a server added to one meanwhile would
    // start unapproved. Each round that starts over has settled one of the two questions above, so there are three at most.
    const asked: AskedRepo = {};
    for (;;) {
      const chain = await deps.approvals.chainFor(a.cwd, a.harness, { taskId: a.taskId, asked });
      let waited = false;
      if (chain === "unknown") return { settings: {}, strict: true, pending: [], reason: "unreadable" };
      // git could not say whose servers these are, and nothing Agetor keeps says it. Held by name, the ones the user approved
      // would be off with nobody told; `error` is the reason the task shows, and a restart from the app asks again.
      if (unjudged(chain)) return { settings: {}, strict: true, pending: [], reason: "error" };
      const held = heldNames(chain);
      if (held.length > 0) {
        if (holds === undefined) {
          holds = await canHold(a.harness);
          waited = true;
        }
        if (holds !== "yes") {
          // `error` is the reason of a check that could not be made: Agetor could not tell which servers may start.
          return { settings: {}, strict: true, pending: pendingServers(chain), reason: holds === "too-old" ? "claude-too-old" : "error" };
        }
      }
      if (denied === undefined) {
        denied = await deniedConnectors(a);
        waited = true;
      }
      if (waited) continue;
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
