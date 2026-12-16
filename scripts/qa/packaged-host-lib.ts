// The pure parts of scripts/qa/packaged-host.ts (docs/plans/agent-host-claude-sdk.md T32, docs/qa/agent-host-qa.md):
// argument parsing, the reasons a step cannot run here, the expectations a case compares against, artifact names, the
// update-server path rule and the force-quit target set. No file, process, network or clock is touched here (the callers
// pass what they read), so scripts/qa/packaged-host.test.ts can break each rule and watch it fail.

import path from "node:path";
import { ARTIFACTS_DIR } from "../artifacts-dir.ts";

// -- exit codes ----------------------------------------------------------------------------------------------------

/** What the process exits with. SKIPPED is its own code so a report can list the gap: a skipped step is neither a pass nor a failure. */
export const EXIT = { PASS: 0, FAIL: 1, USAGE: 2, SKIPPED: 3 } as const;

export type Verdict = "PASS" | "FAIL" | "SKIPPED";

/** The exit code of a set of results: any FAIL wins, then any SKIPPED (a partly skipped case is not a clean pass), else 0. An empty set is a usage error: nothing ran. */
export function exitCodeFor(results: ReadonlyArray<{ verdict: Verdict }>): number {
  if (results.length === 0) return EXIT.USAGE;
  if (results.some((r) => r.verdict === "FAIL")) return EXIT.FAIL;
  if (results.some((r) => r.verdict === "SKIPPED")) return EXIT.SKIPPED;
  return EXIT.PASS;
}

// -- the commands and their arguments -------------------------------------------------------------------------------

export const CASES = ["k6", "k7", "k8", "k9", "k12", "terminal"] as const;
export type CaseName = (typeof CASES)[number];
export type Command = CaseName | "all" | "build";
export type Target = "packaged" | "source";
export type Toggle = "on" | "off" | "both";
export type QuitMode = "quit" | "force" | "both";

export const DEFAULT_TASKS = 10;
/** How long the stub's turn takes when `--turn-ms` is not given: a packaged app needs a minute or more to quit and open again. */
export const DEFAULT_TURN_MS_PACKAGED = 90_000;
export const DEFAULT_TURN_MS_SOURCE = 30_000;
export const DEFAULT_CLOSE_LIMIT_MS = 20_000;
export const DEFAULT_UPDATE_PORT = 4399;
/** The port and folder a canary build uses unless told otherwise (src/bun/channel-defaults.ts, src/bun/dev-defaults.ts). */
export const CANARY_API_PORT = 4318;
export const CANARY_DATA_DIR_NAME = ".agetor-dev";

export interface ParsedArgs {
  command: Command;
  target: Target;
  /** macOS: a canary `.app`. Windows: `Agetor-Setup.zip` or the installed `launcher.exe`. */
  app: string | null;
  updateDir: string | null;
  updatePort: number;
  dataDir: string | null;
  port: number | null;
  artifactsDir: string | null;
  background: Toggle;
  quit: QuitMode;
  tasks: number;
  /** null: the default of the target (see `resolveTurnMs`). */
  turnMs: number | null;
  closeLimitMs: number;
  codexTask: boolean;
  /** null: the platform's default (on for K9 on Windows, plan T86). */
  unrelatedBun: boolean | null;
  /** `build`: where the two canary builds are put. */
  out: string | null;
  /** `build`: a second checkout for build B. */
  repoB: string | null;
  dryRun: boolean;
  keep: boolean;
  help: boolean;
}

export type ParseResult = { ok: true; args: ParsedArgs } | { ok: false; error: string };

const VALUE_FLAGS = [
  "target", "app", "update-dir", "update-port", "data-dir", "port", "artifacts", "background", "quit", "tasks", "turn-ms",
  "close-limit-ms", "unrelated-bun", "out", "repo-b",
] as const;
const BOOL_FLAGS = ["dry-run", "keep", "help", "codex-task"] as const;

function defaults(command: Command): ParsedArgs {
  return {
    command,
    target: "packaged",
    app: null,
    updateDir: null,
    updatePort: DEFAULT_UPDATE_PORT,
    dataDir: null,
    port: null,
    artifactsDir: null,
    background: "both",
    quit: "both",
    tasks: DEFAULT_TASKS,
    turnMs: null,
    closeLimitMs: DEFAULT_CLOSE_LIMIT_MS,
    codexTask: false,
    unrelatedBun: null,
    out: null,
    repoB: null,
    dryRun: false,
    keep: false,
    help: false,
  };
}

function positiveInt(name: string, raw: string, max: number): number | string {
  if (!/^\d+$/.test(raw)) return `--${name} must be a whole number, got ${JSON.stringify(raw)}`;
  const n = Number(raw);
  if (n < 1 || n > max) return `--${name} must be between 1 and ${max}, got ${n}`;
  return n;
}

/** `argv` is everything after the script name. Flags take `--flag value` or `--flag=value`; an unknown flag, a missing value or a bad number is an error. `--help` needs no command. */
export function parseArgs(argv: readonly string[]): ParseResult {
  let command: Command | null = null;
  const raw = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      if (command !== null) return { ok: false, error: `unexpected argument ${JSON.stringify(a)}: one command only (already have ${command})` };
      if (a !== "all" && a !== "build" && !(CASES as readonly string[]).includes(a)) {
        return { ok: false, error: `unknown command ${JSON.stringify(a)}; use one of ${[...CASES, "all", "build"].join(", ")}` };
      }
      command = a as Command;
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if ((BOOL_FLAGS as readonly string[]).includes(name)) {
      if (eq >= 0) return { ok: false, error: `--${name} takes no value` };
      bools.add(name);
      continue;
    }
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) return { ok: false, error: `unknown option --${name}` };
    let value: string | undefined;
    if (eq >= 0) value = a.slice(eq + 1);
    else {
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { ok: false, error: `--${name} needs a value` };
      i += 1;
    }
    if (value === "") return { ok: false, error: `--${name} needs a value` };
    raw.set(name, value);
  }
  if (bools.has("help")) return { ok: true, args: { ...defaults(command ?? "all"), help: true } };
  if (command === null) return { ok: false, error: `no command; use one of ${[...CASES, "all", "build"].join(", ")}` };

  const args = defaults(command);
  const target = raw.get("target");
  if (target !== undefined) {
    if (target !== "packaged" && target !== "source") return { ok: false, error: `--target must be packaged or source, got ${JSON.stringify(target)}` };
    args.target = target;
  }
  for (const [flag, key] of [["background", "background"], ["unrelated-bun", "unrelatedBun"]] as const) {
    const v = raw.get(flag);
    if (v === undefined) continue;
    if (v !== "on" && v !== "off" && !(flag === "background" && v === "both")) {
      return { ok: false, error: `--${flag} must be ${flag === "background" ? "on, off or both" : "on or off"}, got ${JSON.stringify(v)}` };
    }
    if (key === "background") args.background = v as Toggle;
    else args.unrelatedBun = v === "on";
  }
  const quit = raw.get("quit");
  if (quit !== undefined) {
    if (quit !== "quit" && quit !== "force" && quit !== "both") return { ok: false, error: `--quit must be quit, force or both, got ${JSON.stringify(quit)}` };
    args.quit = quit;
  }
  for (const [flag, key, max] of [
    ["update-port", "updatePort", 65535],
    ["port", "port", 65535],
    ["tasks", "tasks", 50],
    ["turn-ms", "turnMs", 3_600_000],
    ["close-limit-ms", "closeLimitMs", 600_000],
  ] as const) {
    const v = raw.get(flag);
    if (v === undefined) continue;
    const n = positiveInt(flag, v, max);
    if (typeof n === "string") return { ok: false, error: n };
    (args as unknown as Record<string, unknown>)[key] = n;
  }
  const strings: Array<[string, "app" | "updateDir" | "dataDir" | "artifactsDir" | "out" | "repoB"]> = [
    ["app", "app"], ["update-dir", "updateDir"], ["data-dir", "dataDir"], ["artifacts", "artifactsDir"], ["out", "out"], ["repo-b", "repoB"],
  ];
  for (const [flag, key] of strings) {
    const v = raw.get(flag);
    if (v !== undefined) args[key] = v;
  }
  args.dryRun = bools.has("dry-run");
  args.keep = bools.has("keep");
  args.codexTask = bools.has("codex-task");
  return { ok: true, args };
}

export function resolveTurnMs(args: Pick<ParsedArgs, "turnMs" | "target">): number {
  return args.turnMs ?? (args.target === "source" ? DEFAULT_TURN_MS_SOURCE : DEFAULT_TURN_MS_PACKAGED);
}

export function usageText(): string {
  return `Packaged-app checks of the agent host (docs/qa/agent-host-qa.md, plan T32).

usage: bun scripts/qa/packaged-host.ts <command> [options]

commands (one per case of docs/specs/session-survival.md, "Kill tests"):
  k6        Quit and Force Quit the app with background mode on and off; the turn continues
  k7        Stop the background core through launchd (macOS only); the turn continues
  k8        Open the app while the background core has a running turn; the turn continues through the handover
  k9        Update the app from canary build A to canary build B mid-turn, through a local web server; the new core reads the old host
  k12       Stop all tasks and quit with ten tasks running; the app closes promptly and no agent process is left behind
  terminal  Open an in-app terminal tab beside a running turn, use it, quit with the tab open, reopen
  all       every case above, one after the other
  build     make the two canary builds K9 needs (signs with this machine's identity, never notarises, never publishes)

options:
  --target packaged|source   packaged (default): drive a canary app. source: drive a core started from this checkout
                             (emulates quit/handover/stop-all without a window; not packaged evidence)
  --app <path>               macOS: the canary Agetor-canary.app. Windows: Agetor-Setup.zip or the installed launcher.exe
  --update-dir <dir>         k9: the folder holding build B's update artifacts (canary-<os>-<arch>-update.json and the .tar.zst)
  --update-port <n>          k9: the local update server's port; build A must have been built for it (default ${DEFAULT_UPDATE_PORT})
  --data-dir <dir>           the data folder of the core (default: ~/.agetor-dev for a packaged canary, a temp folder for source)
  --port <n>                 the API port (default ${CANARY_API_PORT} for a packaged canary, a free one for source)
  --artifacts <dir>          where logs, timings and screenshots go (default ${ARTIFACTS_DIR}/qa/packaged-host)
  --background on|off|both   k6 and k9: background mode (default both for k6; for k9 off on macOS, on on Windows)
  --quit quit|force|both     k6: how the app ends (default both)
  --tasks <n>                k12: how many tasks (default ${DEFAULT_TASKS})
  --turn-ms <n>              how long the stub's turn takes (default ${DEFAULT_TURN_MS_PACKAGED} packaged, ${DEFAULT_TURN_MS_SOURCE} source); a case waits for it
  --close-limit-ms <n>       k12: what "closes promptly" means (default ${DEFAULT_CLOSE_LIMIT_MS})
  --codex-task               k9: also run a Codex stub task on a host (needs the switch-over, plan T60)
  --unrelated-bun on|off     k9: run an unrelated bun process during the update (default: on for Windows)
  --out <dir>                build: where build A's app and build B's update artifacts go
  --repo-b <dir>             build: a second checkout for build B (default: this checkout)
  --dry-run                  print what would run and why a step would be skipped; start nothing
  --keep                     keep the temporary work folder
  --help

exit codes: ${EXIT.PASS} every check passed   ${EXIT.FAIL} a check failed   ${EXIT.USAGE} bad usage   ${EXIT.SKIPPED} a step could not run here (the line "SKIPPED: <case>: <reason>" says why)
`;
}

// -- the reasons a step cannot run -----------------------------------------------------------------------------------

export const LOGIN_ITEM_LABELS = {
  stable: "sh.alamops.agetor.daemon",
  canary: "sh.alamops.agetor.canary.daemon",
} as const;

export interface AppFacts {
  exists: boolean;
  /** The channel in `<app>/Contents/Resources/version.json`; null when unreadable. */
  channel: string | null;
  /** `baseUrl` of that file: where this build looks for updates. */
  baseUrl: string | null;
  /** The bundle hash of that file. */
  hash: string | null;
  /** The file to start (macOS: Contents/MacOS/launcher; Windows: launcher.exe), null when there is none. */
  executable: string | null;
  /** macOS: the app sits in /Applications or ~/Applications, the only places a login item registers from. */
  inApplications: boolean;
  /** macOS: `codesign --verify` passed. null on Windows or when it could not be asked. */
  signed: boolean | null;
  /** Windows: `--app` is the installer zip, which is installed when the case starts; what only an installed app can say (update address, hash, launcher) is not known yet. */
  pendingInstall?: boolean;
}

export interface UpdateFacts {
  exists: boolean;
  /** `hash` of the update json; null when the folder holds none or it is unreadable. */
  hash: string | null;
}

export interface SkipFacts {
  platform: NodeJS.Platform;
  args: Pick<ParsedArgs, "target" | "app" | "updateDir" | "updatePort" | "dataDir" | "port" | "background">;
  app: AppFacts | null;
  update: UpdateFacts | null;
  tools: { launchctl: boolean };
  /** Something already answers on the API port. */
  portBusy: boolean;
}

export interface Variant {
  /** Background mode is part of this variant (k6 on/off, k7 and k8 always, k9 per option). */
  background: boolean;
}

/** `http://127.0.0.1:<port>` and `http://localhost:<port>` are the update server this script runs. */
export function updateBaseUrlMatches(baseUrl: string | null, port: number): boolean {
  if (baseUrl === null) return false;
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return false;
  }
  const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  return u.protocol === "http:" && local && Number(u.port) === port && (u.pathname === "/" || u.pathname === "");
}

/**
 * The exact reason a case (or one variant of it) cannot run on this machine with these arguments, or null when it can.
 * First match wins. A step that cannot run says why; nothing is faked as passing.
 */
export function skipReasonFor(name: CaseName, f: SkipFacts, variant: Variant = { background: false }): string | null {
  const { args, platform } = f;
  const needsBackground = variant.background || name === "k7" || name === "k8";
  if (name === "k7" && platform !== "darwin") return `K7 stops the background core through launchd, which exists on macOS only (this is ${platform})`;
  if (args.target === "source") {
    if (platform === "win32") return "the source target starts the stub through its shebang, which Windows does not run; use --target packaged there";
    if (name === "k7") return "K7 needs launchd and a packaged app: run it with --target packaged on macOS";
    if (name === "k9") return "K9 needs two packaged canary builds and an update served from a local web server: run it with --target packaged";
    if (needsBackground && name !== "k8") return "background mode is a login item of a packaged app: run it with --target packaged";
    return null;
  }
  // packaged
  if (args.app === null) {
    return "no packaged build: pass --app <canary app> (macOS: the .app; Windows: Agetor-Setup.zip or launcher.exe); `bun scripts/qa/packaged-host.ts build` makes canary builds";
  }
  const app = f.app;
  if (app === null || !app.exists) return `${args.app} does not exist`;
  if (app.channel === null) return `${args.app} has no readable Contents/Resources/version.json (or resources/version.json): it is not a packaged Agetor`;
  if (app.channel !== "canary") {
    return `${args.app} is a "${app.channel}" build; only canary builds run here (they use ~/${CANARY_DATA_DIR_NAME}, port ${CANARY_API_PORT} and their own launchd label)`;
  }
  if (app.executable === null && app.pendingInstall !== true) return `no launcher found in ${args.app}`;
  if (f.portBusy) {
    return `port ${args.port ?? CANARY_API_PORT} already answers on 127.0.0.1: a canary app or core is already open; close it first (nothing here signals a process it did not start)`;
  }
  if (needsBackground) {
    if (args.dataDir !== null || (args.port !== null && args.port !== CANARY_API_PORT)) {
      return `background mode runs the login item against the channel's own data folder and port (~/${CANARY_DATA_DIR_NAME}, ${CANARY_API_PORT}); drop --data-dir and --port`;
    }
    if (platform === "darwin") {
      if (app.signed !== true) return `${args.app} is not signed (codesign --verify failed or could not run): the login item needs a signed build`;
      if (!app.inApplications) {
        return `${args.app} is outside /Applications and ~/Applications: a login item registers from the install path only; copy the canary app to ~/Applications first`;
      }
      if (name === "k7" && !f.tools.launchctl) return "launchctl was not found on PATH";
    }
  }
  if (name === "k9") {
    if (args.dataDir !== null || (args.port !== null && args.port !== CANARY_API_PORT)) {
      return `the updated app starts again by itself, on the channel's own data folder and port (~/${CANARY_DATA_DIR_NAME}, ${CANARY_API_PORT}); drop --data-dir and --port`;
    }
    if (args.updateDir === null) return "no update artifacts: pass --update-dir <the folder with build B's canary-<os>-<arch>-update.json and .tar.zst>";
    const u = f.update;
    if (u === null || !u.exists) return `${args.updateDir} does not exist`;
    if (u.hash === null) return `${args.updateDir} holds no readable canary update json (canary-<os>-<arch>-update.json with a hash)`;
    if (app.pendingInstall !== true && !updateBaseUrlMatches(app.baseUrl, args.updatePort)) {
      return `build A looks for updates at ${app.baseUrl ?? "(nothing)"}, not at the local server http://127.0.0.1:${args.updatePort}; rebuild A with AGETOR_UPDATE_BASE_URL=http://127.0.0.1:${args.updatePort}`;
    }
    if (app.pendingInstall !== true && app.hash !== null && app.hash === u.hash) return `build B has the same bundle hash (${u.hash}) as build A, so there is nothing to update to; build B from a checkout that differs from A`;
  }
  return null;
}

/** `SKIPPED: k7: <reason>`: the line a report greps for. */
export function formatSkip(name: string, reason: string, variant?: string): string {
  return `SKIPPED: ${name}${variant ? ` [${variant}]` : ""}: ${reason}`;
}

// -- screenshots -------------------------------------------------------------------------------------------------------

export interface ScreenshotPlan {
  /** The tool to run, or null when there is none. */
  tool: "screencapture" | "powershell" | null;
  /** Always set when `tool` is null. */
  reason: string | null;
}

export function screenshotPlan(platform: NodeJS.Platform, target: Target, tools: { screencapture: boolean; powershell: boolean }): ScreenshotPlan {
  if (target === "source") return { tool: null, reason: "the source target starts a headless core: there is no window to capture" };
  if (platform === "darwin") {
    return tools.screencapture ? { tool: "screencapture", reason: null } : { tool: null, reason: "screencapture was not found on PATH" };
  }
  if (platform === "win32") {
    return tools.powershell ? { tool: "powershell", reason: null } : { tool: null, reason: "powershell.exe was not found on PATH" };
  }
  return { tool: null, reason: `no screenshot tool for ${platform}` };
}

export function formatScreenshotLine(reason: string | null, file?: string): string {
  return reason === null ? `screenshot: ${file ?? ""}` : `screenshot not available: ${reason}`;
}

/** The PowerShell that saves the primary screen as a PNG at `file` (single quotes in the path are doubled). */
export function powershellScreenshotScript(file: string): string {
  const f = file.replace(/'/g, "''");
  return [
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing;",
    "$b = [System.Windows.Forms.SystemInformation]::VirtualScreen;",
    "$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height;",
    "$g = [System.Drawing.Graphics]::FromImage($bmp);",
    "$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size);",
    `$bmp.Save('${f}', [System.Drawing.Imaging.ImageFormat]::Png);`,
    "$g.Dispose(); $bmp.Dispose()",
  ].join(" ");
}

// -- artifact names -------------------------------------------------------------------------------------------------

/** `20261208T101500Z` */
export function timestampForPath(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export function sanitizeSegment(s: string): string {
  const out = s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return out === "" ? "x" : out;
}

/** `<base>/<stamp>-<platform>-<case>[-<variant>]`: the folder of one case's evidence. */
export function artifactRunDir(base: string, name: string, platform: NodeJS.Platform, now: Date, variant?: string): string {
  const parts = [timestampForPath(now), platform, sanitizeSegment(name)];
  if (variant) parts.push(sanitizeSegment(variant));
  return path.join(base, parts.join("-"));
}

/** `scripts/artifacts-dir.ts` names the build output folder (`artifacts` / `artifacts-win`); QA evidence goes in a subfolder of it unless `--artifacts` says otherwise. */
export function artifactsBase(repo: string, override: string | null): string {
  return override !== null ? path.resolve(override) : path.join(repo, ARTIFACTS_DIR, "qa", "packaged-host");
}

export function variantLabel(v: { background?: boolean; quit?: string }): string {
  const parts: string[] = [];
  if (v.background !== undefined) parts.push(v.background ? "bg-on" : "bg-off");
  if (v.quit) parts.push(v.quit);
  return parts.join("-");
}

// -- what a case compares against ---------------------------------------------------------------------------------------

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** One named comparison and what was seen. */
export const check = (name: string, ok: boolean, detail: string): Check => ({ name, ok, detail });

export interface TaskSnapshot {
  taskId: string;
  runs: Array<{ id: string; status: string }>;
  hostId: string | null;
  hostPid: number | null;
  agentPid: number | null;
  hostAlive: boolean;
  agentAlive: boolean;
  /** `exit:` status events saved on the task: one per settled run. */
  exitEvents: number;
  /** How many times the stub was started as a task's agent. */
  agentLaunches: number;
  /** How many times the stub was handed this task's message; null when it was not asked. */
  messageReceipts: number | null;
  /** Posts the notifier stub saw for this task; null when no stub could see them (the settling core was not ours). */
  notifications: number | null;
}

export const RUN_FAILED_STATUSES: readonly string[] = ["failed", "orphaned", "cancelled", "canceled"];

export interface ContinuityInput {
  label: string;
  before: TaskSnapshot;
  /** Taken while the app (or core) was gone: the host and agent must be running by themselves. */
  closed: Pick<TaskSnapshot, "hostAlive" | "agentAlive" | "hostPid" | "agentPid"> | null;
  /** Taken right after the new core was up. */
  after: TaskSnapshot;
  /** Taken once the turn settled; null for a task that has no end (a hang). */
  final: TaskSnapshot | null;
  expect: "settles" | "keeps-running";
}

/** "Turn continues": the same run, on the same host, never started again, never lost, and (when it ends) ended once with one notification. */
export function evaluateContinuity(i: ContinuityInput): Check[] {
  const p = i.label;
  const out: Check[] = [];
  const b = i.before;
  const a = i.after;
  const last = i.final ?? a;
  if (i.closed !== null) {
    out.push(check(`${p}: host and agent run while nothing is attached`, i.closed.hostAlive && i.closed.agentAlive,
      `host pid ${i.closed.hostPid} alive=${i.closed.hostAlive}, agent pid ${i.closed.agentPid} alive=${i.closed.agentAlive}`));
  }
  const beforeIds = b.runs.map((r) => r.id).sort();
  const afterIds = last.runs.map((r) => r.id).sort();
  out.push(check(`${p}: still the same single run`, beforeIds.length === 1 && beforeIds.join() === afterIds.join(), `before ${JSON.stringify(beforeIds)}, after ${JSON.stringify(afterIds)}`));
  const status = last.runs[0]?.status ?? "(no run)";
  const okStatus = i.expect === "keeps-running" ? status === "running" : status === "running" || status === "succeeded";
  out.push(check(`${p}: the run is ${i.expect === "keeps-running" ? "running" : "running or succeeded"}, never failed or orphaned`, okStatus && !RUN_FAILED_STATUSES.includes(status), `status ${status}`));
  out.push(check(`${p}: same host id`, b.hostId !== null && last.hostId === b.hostId, `before ${b.hostId}, after ${last.hostId}`));
  out.push(check(`${p}: same host process`, b.hostPid !== null && last.hostPid === b.hostPid, `before pid ${b.hostPid}, after pid ${last.hostPid}`));
  out.push(check(`${p}: the agent was not started again`, last.agentLaunches === b.agentLaunches && b.agentLaunches >= 1, `launches before ${b.agentLaunches}, after ${last.agentLaunches}`));
  if (i.expect === "settles" && i.final !== null) {
    out.push(check(`${p}: settled exactly once`, i.final.exitEvents === 1 && i.final.runs[0]?.status === "succeeded", `${i.final.exitEvents} exit event(s), status ${i.final.runs[0]?.status ?? "(no run)"}`));
    if (i.final.messageReceipts !== null) {
      out.push(check(`${p}: the message reached the agent once`, i.final.messageReceipts === 1, `${i.final.messageReceipts} receipt(s)`));
    }
    if (i.final.notifications !== null) {
      out.push(check(`${p}: one notification`, i.final.notifications === 1, `${i.final.notifications} post(s)`));
    }
  } else if (i.expect === "keeps-running") {
    out.push(check(`${p}: host and agent still run`, last.hostAlive && last.agentAlive, `host alive=${last.hostAlive}, agent alive=${last.agentAlive}`));
  }
  return out;
}

export interface Leftover {
  role: "host" | "agent" | "other";
  pid: number;
}

/** The clocks a Claude host's `stop` runs on (src/bun/host/host-config.ts, `claudeLimits` in src/bun/claude-sdk-options.ts). */
export interface HostStopClocks {
  /** Each control call to `claude` during Stop (the interrupt) is given this long. */
  stopCallDeadlineMs: number;
  /** Then the interrupted turn's `result` is waited for this long. */
  interruptSettleMs: number;
  /** After the session is closed, the agent gets this long to leave on its own (a real `claude` lingers 20 to 60 s, the stub too). */
  stdinCloseGraceMs: number;
  /** `endVerified`: SIGTERM, this long, SIGKILL (twice: the host's own end of the agent, then its forced pass). */
  termWaitMs: number;
  /** The agent's pipes drain, then the host flushes its last records, before the host exits. */
  pipeDrainMs: number;
  exitFlushMs: number;
}

/** Slack on top of the host's own clocks: process start-up of the forced pass, `ps` snapshots, a loaded runner. */
export const HOST_STOP_MARGIN_MS = 3_000;

/**
 * How long a host that took `stop` may still be running. "Stop all and quit" sends `stop` to every host and leaves without
 * waiting for them to exit (`stopAllOnQuit`: an answer within 2 s, else a verified forced end); each host then interrupts the
 * turn, closes the session, gives the agent `stdinCloseGraceMs` to leave and ends it, verified. A host or agent still there
 * after this long was left behind; one there before it is still carrying out the stop.
 */
export function hostStopBudgetMs(c: HostStopClocks): number {
  return c.stopCallDeadlineMs + c.interruptSettleMs + c.stdinCloseGraceMs + 2 * c.termWaitMs + c.pipeDrainMs + c.exitFlushMs + HOST_STOP_MARGIN_MS;
}

/** "No agent process left behind", "no leaked host": what the recorded processes still doing after the step. */
export function evaluateNoLeftovers(label: string, leftovers: readonly Leftover[]): Check[] {
  return [
    check(`${label}: no host or agent process left`, leftovers.length === 0, leftovers.length === 0 ? "none" : leftovers.map((l) => `${l.role} pid ${l.pid}`).join(", ")),
  ];
}

export function evaluateCloseTime(label: string, elapsedMs: number, limitMs: number): Check[] {
  return [check(`${label}: closes promptly`, elapsedMs <= limitMs, `${elapsedMs} ms (limit ${limitMs} ms)`)];
}

export interface UpdateInput {
  hashBefore: string | null;
  hashAfter: string | null;
  hashExpected: string;
  corePidBefore: number | null;
  corePidAfter: number | null;
}

/** The update really happened: the bundle on disk is build B, and a different core process serves now. */
export function evaluateUpdate(i: UpdateInput): Check[] {
  return [
    check("update: the app bundle is now build B", i.hashAfter === i.hashExpected && i.hashBefore !== i.hashAfter, `before ${i.hashBefore}, after ${i.hashAfter}, expected ${i.hashExpected}`),
    check("update: a new core process serves", i.corePidBefore !== null && i.corePidAfter !== null && i.corePidBefore !== i.corePidAfter, `before pid ${i.corePidBefore}, after pid ${i.corePidAfter}`),
  ];
}

export function verdictOf(checks: readonly Check[]): Verdict {
  return checks.length > 0 && checks.every((c) => c.ok) ? "PASS" : "FAIL";
}

export interface ResultLine {
  name: string;
  variant?: string;
  verdict: Verdict;
  detail?: string;
}

export function formatResultLine(r: ResultLine): string {
  const v = r.variant ? ` [${r.variant}]` : "";
  if (r.verdict === "SKIPPED") return formatSkip(r.name, r.detail ?? "no reason given", r.variant);
  return `${r.verdict}: ${r.name}${v}${r.detail ? `: ${r.detail}` : ""}`;
}

// -- the stub, its log and the prompts ----------------------------------------------------------------------------------

export function sleepMarker(ms: number): string {
  return `__stub_sleep_${Math.max(1, Math.trunc(ms))}__`;
}

/** The stub's log entries as `readStubLog` returns them, narrowed to what is counted here. */
export interface StubLogLine {
  dir: string;
  argv?: string[];
  line?: string;
}

/**
 * A task's agent is the stub run with the SDK's stream flags and a session. The core's model-discovery probe is not one: it is run with `-p`
 * or with `--no-session-persistence` (hooks off, no session) once per boot, and `--version` and `auth status` carry no stream flags.
 */
export function countAgentLaunches(log: readonly StubLogLine[]): number {
  return log.filter(
    (e) => e.dir === "argv" && Array.isArray(e.argv) && e.argv.includes("--input-format") && !e.argv.includes("-p") && !e.argv.includes("--no-session-persistence"),
  ).length;
}

/** How many times the stub was handed a user message that carries `token` (the unique text of the task's prompt). */
export function countMessageReceipts(log: readonly StubLogLine[], token: string): number {
  let n = 0;
  for (const e of log) {
    if (e.dir !== "in" || typeof e.line !== "string") continue;
    try {
      const m = JSON.parse(e.line) as { type?: unknown };
      if (m.type === "user" && e.line.includes(token)) n += 1;
    } catch {
      /* not JSON: not a message */
    }
  }
  return n;
}

/**
 * The count of `post` calls of the recording notifier stub (`e2e/notification-stub.ts`) that announce the END of one task's turn.
 * A "waiting on you" post (the folder-trust card every new folder raises before Claude starts) is a different notification and is not counted.
 */
export function countNotifierPosts(logText: string, taskId: string): number {
  let n = 0;
  for (const l of logText.split("\n")) {
    if (l.trim() === "") continue;
    try {
      const e = JSON.parse(l) as { op?: string; id?: string; kind?: string };
      if (e.op === "post" && e.id === `agetor.task.${taskId}` && e.kind !== "waiting") n += 1;
    } catch {
      /* a torn line */
    }
  }
  return n;
}

/** A `.cmd` that runs a script with bun: what `AGETOR_CLAUDE_BIN` is on Windows, which has no shebangs. */
export function windowsCmdShim(bun: string, script: string): string {
  return `@echo off\r\n"${bun}" "${script}" %*\r\n`;
}

// -- processes ---------------------------------------------------------------------------------------------------------

export interface ProcRow {
  pid: number;
  ppid: number;
}

/** A row of the live process table with the start time that, with the pid, is what identifies a process. */
export interface ProcIdRow extends ProcRow {
  start: string;
}

/** Every descendant of `root`, nearest first. */
export function descendants(root: number, table: readonly ProcRow[]): number[] {
  const byParent = new Map<number, number[]>();
  for (const p of table) {
    const list = byParent.get(p.ppid);
    if (list) list.push(p.pid);
    else byParent.set(p.ppid, [p.pid]);
  }
  const out: number[] = [];
  const seen = new Set<number>([root]);
  let frontier = [root];
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const child of byParent.get(parent) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        out.push(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * Force Quit: the launcher and everything it started, except the hosts and their agents. A host is detached on purpose and must
 * survive the app (it is still a child of the core until the core dies), so it, its agent and everything below them are left alone.
 *
 * Only processes that are in the live table are returned, each with the start time that table showed. The launcher is returned only when
 * the live table still has its pid AND the start time recorded when this run spawned it: a launcher that exited earlier, its pid reused
 * by something else, yields nothing (not that process, and not what runs below it). A launcher whose start time was never recorded
 * yields nothing too. Whoever signals a target reads it again right before and compares the start time (`mayEndRecorded`).
 */
export function forceQuitTargets(
  launcher: { pid: number; start: string | null },
  table: readonly ProcIdRow[],
  protectedPids: ReadonlySet<number>,
): Array<{ pid: number; start: string }> {
  if (launcher.start === null || launcher.start === "") return [];
  const row = table.find((r) => r.pid === launcher.pid);
  if (row === undefined || row.start !== launcher.start) return [];
  const protectedTree = new Set<number>();
  for (const pid of protectedPids) {
    protectedTree.add(pid);
    for (const d of descendants(pid, table)) protectedTree.add(d);
  }
  const byPid = new Map(table.map((r) => [r.pid, r] as const));
  const pids = [launcher.pid, ...descendants(launcher.pid, table)].filter((pid) => !protectedTree.has(pid));
  return pids.flatMap((pid) => {
    const r = byPid.get(pid);
    return r === undefined ? [] : [{ pid, start: r.start }];
  });
}

/**
 * May this recorded process be signalled? Only when its identity was recorded (a pid and a non-empty start time) and the process table
 * shows that same pid with that same start time right now. A missing record, a missing process, a failed lookup and a reused pid all
 * answer no: a pid read from a file is never signalled on its number alone.
 */
export function mayEndRecorded(
  recorded: { pid: number; start: string | null },
  now: { pid: number; start: string } | null | "lookup-failed",
): boolean {
  if (recorded.start === null || recorded.start === "") return false;
  if (now === null || now === "lookup-failed") return false;
  return sameProcessAlive({ pid: recorded.pid, start: recorded.start }, now);
}

/** Whether a recorded process is still the one that was recorded: the same pid started at the same time (a reused pid is a different process). */
export function sameProcessAlive(recorded: { pid: number; start: string }, now: { pid: number; start: string } | null): boolean {
  return now !== null && now.pid === recorded.pid && now.start === recorded.start;
}

// -- the update server ---------------------------------------------------------------------------------------------------

/** The file a GET path names inside the update folder, or null: only a plain file name of safe characters is served, never a path. */
export function resolveUpdatePath(dir: string, urlPath: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (!p.startsWith("/")) return null;
  const name = p.slice(1);
  if (name === "" || !/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") return null;
  return path.join(dir, name);
}

/** Of the files in an update folder, the canary update json of this platform (`canary-macos-arm64-update.json`, `canary-win-x64-update.json`). */
export function findUpdateJson(files: readonly string[]): string | null {
  const hits = files.filter((f) => /^canary-[a-z]+-[a-z0-9]+-update\.json$/.test(f)).sort();
  return hits[0] ?? null;
}

// -- the terminal tab ---------------------------------------------------------------------------------------------------

export interface TerminalProbe {
  /** Typed into the shell (with its line ending). */
  input: string;
  /** Appears in the output only when the shell ran the line: the typed text differs from it. */
  expect: string;
}

/** A command whose output is not in its own text, so the tty echo of what was typed can't pass for the result. */
export function terminalProbe(platform: NodeJS.Platform): TerminalProbe {
  if (platform === "win32") return { input: "echo AGETOR_QA_%OS%\r\n", expect: "AGETOR_QA_Windows_NT" };
  return { input: "echo AGETOR_QA_$((40+2))\n", expect: "AGETOR_QA_42" };
}

/** After `{t:"resize", cols, rows}` a POSIX shell reports `rows cols` for `stty size`; Windows has no equivalent probe here. */
export function resizeProbe(platform: NodeJS.Platform, cols: number, rows: number): TerminalProbe | null {
  if (platform === "win32") return null;
  return { input: "stty size\n", expect: `${rows} ${cols}` };
}

/** The output frames of a terminal socket, joined and stripped of escape sequences, searched for `needle`. */
export function terminalOutputHas(chunks: readonly string[], needle: string): boolean {
  // eslint-disable-next-line no-control-regex
  const clean = chunks.join("").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
  return clean.includes(needle);
}

// -- the build step ------------------------------------------------------------------------------------------------------

/**
 * `electrobun.config.ts` sets `notarize: true` for every mac build, and Electrobun exits 1 when it notarises without Apple credentials.
 * A QA canary is signed and never notarised, so a build that cannot skip it is blocked. Pure: the config text and the environment.
 */
export function notarizeBlocksBuild(configText: string, env: Record<string, string | undefined>): string | null {
  const hardOn = /\bnotarize:\s*true\b/.test(configText);
  if (!hardOn) return null;
  const hasCreds =
    Boolean(env.ELECTROBUN_APPLEAPIISSUER && env.ELECTROBUN_APPLEAPIKEY && env.ELECTROBUN_APPLEAPIKEYPATH) ||
    Boolean(env.ELECTROBUN_APPLEID && env.ELECTROBUN_APPLEIDPASS && env.ELECTROBUN_TEAMID);
  if (hasCreds) return "electrobun.config.ts notarizes every mac build (`notarize: true`) and Apple credentials are set: this run must never notarise";
  return "electrobun.config.ts notarizes every mac build (`notarize: true`) and Electrobun exits 1 without Apple credentials; a QA canary needs the config to let a canary build skip notarization (remainder for the owner of electrobun.config.ts)";
}

/** The environment of a QA build: no Apple or publishing credentials, the update address of the local server, and the identity this machine signs with (if any). */
export function buildEnv(base: Record<string, string | undefined>, updatePort: number): Record<string, string> {
  const drop = /^(ELECTROBUN_APPLE|ELECTROBUN_TEAMID|GITHUB_TOKEN$|GH_TOKEN$|AGETOR_KEYHELPER_PROFILE$)/;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || drop.test(k)) continue;
    out[k] = v;
  }
  out.AGETOR_UPDATE_BASE_URL = `http://127.0.0.1:${updatePort}`;
  return out;
}

/** The signing identity to build with: the first `Developer ID Application` line of `security find-identity -v -p codesigning`. Null when this machine has none. */
export function pickSigningIdentity(findIdentityOutput: string): string | null {
  for (const line of findIdentityOutput.split("\n")) {
    const m = /"(Developer ID Application: [^"]+)"/.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

// -- the variants of a case ----------------------------------------------------------------------------------------------

export interface CaseVariant {
  label: string;
  background: boolean;
  /** k6 only. */
  quit?: "quit" | "force";
}

/**
 * What one subcommand runs. K6 is the cross product of background mode and how the app ends; the source target has no login item,
 * so by default it runs background off only (asking for `--background on` there is reported as skipped, not ignored).
 * K9's default follows the plan: background mode on for Windows, off for macOS.
 */
export function variantsFor(name: CaseName, args: Pick<ParsedArgs, "target" | "background" | "quit">, platform: NodeJS.Platform): CaseVariant[] {
  const bgChoices = (def: boolean[]): boolean[] => (args.background === "both" ? def : [args.background === "on"]);
  switch (name) {
    case "k6": {
      const bgs = bgChoices(args.target === "source" ? [false] : [false, true]);
      const quits: Array<"quit" | "force"> = args.quit === "both" ? ["quit", "force"] : [args.quit];
      return bgs.flatMap((background) => quits.map((quit) => ({ label: variantLabel({ background, quit }), background, quit })));
    }
    case "k7":
      return [{ label: variantLabel({ background: true }), background: true }];
    case "k8":
      return [{ label: args.target === "source" ? "emulated-handoff" : variantLabel({ background: true }), background: args.target !== "source" }];
    case "k9": {
      const bgs = bgChoices([platform === "win32"]);
      return bgs.map((background) => ({ label: variantLabel({ background }), background }));
    }
    case "k12":
    case "terminal":
      return [{ label: "", background: false }];
  }
}
