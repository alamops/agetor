// How a Claude task is launched through the Agent SDK (docs/plans/agent-host-claude-sdk.md §3.6, P11, P19,
// P21, §7.8). Two halves share this file because they share its numbers:
//
//   - `buildClaudeLaunch` is the CORE side. It turns what the orchestrator knows about a task (mode, model,
//     effort, session, repositories, pipeline MCP file, `AGETOR_CLAUDE_ARGS`, the installed `claude`) into the
//     serialisable `ClaudeLaunch` of `host/protocol.ts`, which travels in `<id>.launch`. It carries NO
//     environment: the agent's environment is `HostLaunch.env`, built separately.
//   - `claudeLimits` are the constants the HOST side (`host/claude-sdk-mode.ts`, which holds the SDK) reads.
//
// The module imports only types and `claude-modes.ts`, so the host bundle can take it without taking the core.

import type { LaunchHold } from "./claude-ext/types.ts";
import type { ClaudeLaunch } from "./host/protocol.ts";
import { toClaudeModeString } from "./claude-modes.ts";

/** The longest a timer can hold: 2^31 - 1 ms, 24.8 days. Claude's two command limits are set to it (P21). */
const LONGEST_TIMER_MS = 2147483647;

/** Every number the Claude SDK path decides. No clock here may end an agent, a command or a subagent that is
 *  working (plan §7.8). */
export const claudeLimits = {
  /** `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`: Claude's background-command limit, raised to the maximum. */
  commandLimitMs: LONGEST_TIMER_MS,
  /** The oldest `claude` that has an SDK background limit to raise (claude 2.1.285). Older ones are left alone. */
  commandLimitMinVersion: "2.1.285",
  /** A foreground command with no timeout leaves the turn after this long, as in the terminal (P21). The user's own
   *  `BASH_DEFAULT_TIMEOUT_MS` replaces it. */
  foregroundToBackgroundMs: 120_000,
  /** The `claude` that has `interrupt({cancelQueued: true})` (F13). */
  cancelQueuedMinVersion: "2.1.339",
  /** How many of the agent's last stderr lines go into an `exit` or `fail` record. */
  stderrTailLines: 40,
  /** A pasted image with more raw bytes than this is not attached (the path stays in the text). The API limit of
   *  5 MB applies to the base64 text, which is 4/3 of the raw size: 3.75 MB of file is 5 MB of base64. */
  maxImageBytes: 3_750_000,
  /** How long Stop waits for each control call to a wedged `claude` (`stopTask`, `interrupt`) before it goes on to
   *  close the session. A clock on a request the user made is allowed (§7.8). */
  stopCallDeadlineMs: 4_000,
  /** How long the core waits for the host to say whether claude took a command it acknowledged (a mode, model or effort
   *  change, a task stop): the answer comes as a record after the acknowledgement. Past it the result is "unconfirmed". It
   *  bounds a request the user made; it never ends work (§7.8). */
  commandResultMs: 10_000,
  /** After the last background task of a held card ended, how long the card waits for Claude's own answer to start (a
   *  turn that follows a finished task) before it is released. Not a limit on work: nothing is working in this window, and a
   *  turn that starts in it settles the card itself, with the one notification. */
  releaseGraceMs: 2_000,
  /** After Stop's interrupt, how long the host waits for the interrupted turn's `result` before it closes the session. */
  interruptSettleMs: 1_500,
} as const;

/** The two Claude settings that cap how long a command may run. */
export const COMMAND_LIMIT_ENV_KEYS = ["BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS"] as const;

/** Claude Code's own sentence for a refused tool (plan §8 item 6): the SDK needs a text, and this is the one
 *  the terminal sends. Used when the core gives none. */
export const CLAUDE_REJECT_MESSAGE =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

/** `major.minor.patch` of a `claude --version` text such as `2.1.339 (Claude Code)`; null when it has none. */
export function parseClaudeVersion(text: string | null | undefined): [number, number, number] | null {
  if (!text) return null;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only when `version` is known and at least `min`. An unknown version is not at least anything. */
export function claudeVersionAtLeast(version: string | null | undefined, min: string): boolean {
  const have = parseClaudeVersion(version);
  const want = parseClaudeVersion(min);
  if (!have || !want) return false;
  for (let i = 0; i < 3; i += 1) {
    if (have[i]! !== want[i]!) return have[i]! > want[i]!;
  }
  return true;
}

/** True only when `version` is known and below `min`. An unknown version is not older than anything. */
export function claudeVersionOlderThan(version: string | null | undefined, min: string): boolean {
  return parseClaudeVersion(version) !== null && !claudeVersionAtLeast(version, min);
}

export class ClaudeLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeLaunchError";
  }
}

function nonBlank(v: string | null | undefined): v is string {
  return typeof v === "string" && v.trim() !== "";
}

/**
 * The `CLAUDE_CONFIG_DIR` pin (the rules of `pinClaudeConfigDir` in `claude-launch-env.ts`), as the value the agent's
 * environment holds, or null when the key must be absent: the harness's own pin wins; else the harness's env
 * map; else this process's; else none, so `claude` falls back to `<HOME>/.claude` (setting it to that path
 * explicitly is not the same: it moves `.claude.json` and changes the keychain service, review R-M1). The
 * environment builder sets the key when this returns a value, and `buildClaudeLaunch` lists it in
 * `unsetEnv` when it returns null.
 */
export function resolveClaudeConfigDir(a: {
  /** `claudeConfigDirOverrideFor(harness)`: the harness's env-map value, else its `home`. */
  pin: string | null;
  /** The harness env map's own `CLAUDE_CONFIG_DIR`. */
  envMapValue?: string | null;
  /** The core process's `CLAUDE_CONFIG_DIR`. */
  processValue?: string | null;
}): string | null {
  if (nonBlank(a.pin)) return a.pin;
  if (nonBlank(a.envMapValue)) return a.envMapValue;
  if (nonBlank(a.processValue)) return a.processValue;
  return null;
}

/** Flags the host sets itself or that would change how the SDK talks to `claude`. `AGETOR_CLAUDE_ARGS` may not name them. */
const RESERVED_FLAGS = new Set([
  "bare",
  "print",
  "output-format",
  "input-format",
  "permission-prompt-tool",
  // each of these is an SDK option the launch sets itself (a second copy would fight it or change the safety mode)
  "dangerously-skip-permissions",
  "allow-dangerously-skip-permissions",
  "permission-mode",
  "settings",
  "resume",
  "session-id",
  "add-dir",
]);

/** Whether an `AGETOR_CLAUDE_ARGS` word is a flag the launch owns. */
export function isReservedClaudeFlag(word: string): boolean {
  if (!word.startsWith("--")) return false;
  const eq = word.indexOf("=");
  return RESERVED_FLAGS.has(eq < 0 ? word.slice(2) : word.slice(2, eq));
}
/** Flags whose value is a list that may be written as several words. */
const LIST_FLAGS = new Set(["allowedTools", "disallowedTools", "tools"]);

/**
 * `AGETOR_CLAUDE_ARGS` as the SDK's `extraArgs`: `--flag value`, `--flag=value` and a bare `--flag` (null).
 * The text is split on whitespace like the terminal driver did. Anything that cannot be an `extraArgs` entry
 * (a short flag, a stray word, a flag the host owns) is returned in `rejected`, never dropped quietly.
 */
export function parseClaudeExtraArgs(raw: string | null | undefined): { args: Record<string, string | null>; rejected: string[] } {
  const args: Record<string, string | null> = {};
  const rejected: string[] = [];
  const tokens = (raw ?? "").split(/\s+/).filter(Boolean);
  let list: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok.startsWith("--") || tok === "--") {
      if (list !== null && !tok.startsWith("-")) {
        args[list] = `${args[list] ?? ""} ${tok}`.trim();
        continue;
      }
      rejected.push(tok);
      list = null;
      continue;
    }
    const eq = tok.indexOf("=");
    const name = eq < 0 ? tok.slice(2) : tok.slice(2, eq);
    if (name === "" || RESERVED_FLAGS.has(name)) {
      rejected.push(tok);
      list = null;
      continue;
    }
    if (eq >= 0) {
      args[name] = tok.slice(eq + 1);
    } else if (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("-")) {
      args[name] = tokens[i + 1]!;
      i += 1;
    } else {
      args[name] = null;
    }
    list = LIST_FLAGS.has(name) && args[name] !== null ? name : null;
  }
  return { args, rejected };
}

const SDK_PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"] as const;
export type SdkPermissionMode = (typeof SDK_PERMISSION_MODES)[number];

/** An Agetor mode id (`ask`, `bypass`, ...) or a Claude one as the SDK's permission mode; null for an unknown id. */
export function toSdkPermissionMode(mode: string): SdkPermissionMode | null {
  const m = toClaudeModeString(mode);
  return (SDK_PERMISSION_MODES as readonly string[]).includes(m) ? (m as SdkPermissionMode) : null;
}

export interface BuildClaudeLaunchInput {
  /** The task's Agetor mode id; null is `auto`, as for every other launch. An unknown id is refused. */
  mode: string | null;
  /** What `--model` takes (`toClaudeModelArg`). */
  model: string;
  /** An effort that passed the spawn check, or null for a model that takes none. Never `CLAUDE_CODE_EFFORT_LEVEL` (§3.6). */
  effort: string | null;
  /** `resolveClaudeResume`'s answer: the conversation id, and whether it is resumed (`resume`) or new (`sessionId`). */
  session: { id: string; resume: boolean };
  /** One per repository (`--add-dir`). */
  extraDirectories?: readonly string[];
  /** The pipeline step's MCP file and the tool names to pre-approve; absent for other tasks. */
  pipelineMcp?: { configPath: string; allowedTools: readonly string[] } | null;
  /** The orchestrator of a project: these built-in tools and no others, and no MCP server but its own. */
  tools?: readonly string[];
  /** Fast mode was asked for and the model supports it (the caller's check, as for the terminal). */
  fast?: boolean;
  /** `process.env.AGETOR_CLAUDE_ARGS`. */
  claudeArgs?: string | null;
  /** `resolveClaudeConfigDir`'s answer for this launch (the same call the environment builder makes). */
  configDir: string | null;
  /** Absolute path of the `claude` to start. */
  claudeBin: string | null;
  /** `claude --version`, when known. */
  claudeVersion: string | null;
  /** The user's own `BASH_DEFAULT_TIMEOUT_MS` in milliseconds, when their environment or settings set one. */
  userBashDefaultTimeoutMs?: number | null;
  /** `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` is on: nothing can be moved to the background. */
  backgroundTasksDisabled?: boolean;
  /** Pasted image paths of the first prompt. */
  firstImages?: readonly string[];
  /** Connect Claude in Chrome (the driver's `connectsChrome`: the user's "Enabled by default", for a task a person may be
   *  following). The terminal honours that default; an SDK session ignores it and connects only with `--chrome`. */
  chrome?: boolean;
  /** What may start at launch (`claudeExtLaunchHold`): project servers held back, connectors hidden, or a strict launch. */
  extHold?: LaunchHold;
}

/** The built-in tools of a project's orchestrator (docs/architecture/crew-lead.md). None of them writes, runs a command
 *  or reaches the network. `ToolSearch` finds the tools of the user's own MCP servers, so that they don't fill the session. */
export const CREW_LEAD_CLAUDE_TOOLS: readonly string[] = ["Read", "Grep", "Glob", "ToolSearch"];

/** Every environment key `buildClaudeLaunch` asks the host to delete from `HostLaunch.env`. */
const EFFORT_ENV_KEY = "CLAUDE_CODE_EFFORT_LEVEL";
/** The variable the SDK sets itself to `sdk-ts`; never Agetor. */
export const ENTRYPOINT_ENV_KEY = "CLAUDE_CODE_ENTRYPOINT";

/**
 * The `ClaudeLaunch` of a task (plan §3.6, row by row). It throws `ClaudeLaunchError` for an input that cannot
 * be honoured: an unknown mode, an `AGETOR_CLAUDE_ARGS` word that is not an SDK flag, or a pipeline step whose
 * `--mcp-config` the user's arguments also set.
 */
export function buildClaudeLaunch(input: BuildClaudeLaunchInput): ClaudeLaunch {
  const modeId = input.mode ?? "auto";
  const permissionMode = toSdkPermissionMode(modeId);
  if (permissionMode === null) throw new ClaudeLaunchError(`unknown permission mode "${modeId}" for claude`);
  const bypass = permissionMode === "bypassPermissions";

  const parsed = parseClaudeExtraArgs(input.claudeArgs);
  if (parsed.rejected.length > 0) {
    const owned = parsed.rejected.filter(isReservedClaudeFlag);
    throw new ClaudeLaunchError(
      `AGETOR_CLAUDE_ARGS has words the SDK launch cannot pass: ${parsed.rejected.join(" ")}` +
        (owned.length > 0 ? ` (${owned.join(" ")}: Agetor sets that itself from the task's own settings)` : ""),
    );
  }
  const extraArgs: Record<string, string | null> = { ...parsed.args };
  // Claude in Chrome as in the terminal, unless the user's own arguments decide.
  if (input.chrome && !("chrome" in extraArgs) && !("no-chrome" in extraArgs)) extraArgs.chrome = null;
  if (input.tools) {
    delete extraArgs.tools;
    delete extraArgs.allowedTools;
  }
  if (input.pipelineMcp) {
    if ("mcp-config" in extraArgs) throw new ClaudeLaunchError("AGETOR_CLAUDE_ARGS sets --mcp-config, which this launch sets itself");
    extraArgs["mcp-config"] = input.pipelineMcp.configPath;
  }

  // Strict: no MCP server but the ones given with --mcp-config (a pipeline step's own). The user's own flag stays as written.
  if (input.extHold?.strict && !("strict-mcp-config" in extraArgs)) extraArgs["strict-mcp-config"] = null;

  // P21: no limit on background commands, unless this `claude` has none to raise or cannot background at all.
  const limitsApply = !input.backgroundTasksDisabled && !claudeVersionOlderThan(input.claudeVersion, claudeLimits.commandLimitMinVersion);
  const settings: ClaudeLaunch["settings"] = {};
  if (input.fast) settings.fastMode = true;
  if (limitsApply) {
    settings.env = Object.fromEntries(COMMAND_LIMIT_ENV_KEYS.map((k) => [k, String(claudeLimits.commandLimitMs)]));
  }
  const held = input.extHold?.settings;
  if (held?.disabledMcpjsonServers) settings.disabledMcpjsonServers = [...held.disabledMcpjsonServers];
  if (held?.deniedMcpServers) settings.deniedMcpServers = held.deniedMcpServers.map((s) => ({ serverName: s.serverName }));

  const user = input.userBashDefaultTimeoutMs;
  const foregroundToBackgroundMs = !limitsApply
    ? null
    : typeof user === "number" && Number.isFinite(user) && user > 0
      ? Math.min(user, claudeLimits.commandLimitMs)
      : claudeLimits.foregroundToBackgroundMs;

  // Agetor never sets CLAUDE_CODE_ENTRYPOINT, and the SDK sets "sdk-ts" only when the key is absent, so a value this
  // process inherited would reach `claude` as it is: it is always deleted.
  const unsetEnv: string[] = [ENTRYPOINT_ENV_KEY];
  if (input.configDir === null) unsetEnv.push("CLAUDE_CONFIG_DIR");
  // The effort is the SDK's `effort` option, so `applyFlagSettings` can change it live; an environment variable would pin it.
  if (input.effort) unsetEnv.push(EFFORT_ENV_KEY);

  const launch: ClaudeLaunch = {
    v: 1,
    permissionMode,
    allowDangerouslySkipPermissions: bypass,
    additionalDirectories: [...(input.extraDirectories ?? [])],
    extraArgs,
    allowedTools: [...(input.pipelineMcp?.allowedTools ?? [])],
    settings,
    settingSources: ["user", "project", "local"],
    claudeBin: input.claudeBin,
    claudeVersion: input.claudeVersion,
    foregroundToBackgroundMs,
    unsetEnv,
  };
  if (input.session.resume) launch.resume = input.session.id;
  else launch.sessionId = input.session.id;
  if (input.model) launch.model = input.model;
  if (input.effort) launch.effort = input.effort;
  if (input.firstImages && input.firstImages.length > 0) launch.firstImages = [...input.firstImages];
  if (input.tools) launch.tools = [...input.tools];
  if (input.extHold?.reason) launch.extHoldReason = input.extHold.reason;
  return launch;
}
