// Keep the computer awake while Agetor is working (the `keepAwake`
// preference, Settings → General → Power).
//
// The failure it prevents: an idle laptop suspends in the middle of an agent
// turn, and the harness comes back with "Your computer went to sleep
// mid-response". One spawned helper per core holds the OS's own sleep
// assertion; every helper is tied to this core's lifetime, so nothing can
// leave the machine awake after Agetor is gone:
//
//   macOS    /usr/bin/caffeinate -i -s -w <core pid>
//            (idle sleep + system sleep on AC; display sleep is still allowed)
//   Linux    systemd-inhibit --what=idle:sleep … sh -c 'read -r _'
//            (the `read` blocks until the core closes the child's stdin, which
//            the OS does when the core exits; the inhibitor then clears)
//   Windows  a hidden PowerShell that calls
//            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) and
//            exits once the core process is gone
//
// A helper that outlives a crashed core releases itself: caffeinate waits on
// the core's pid, the Linux `read` sees EOF when the core's stdin pipe closes,
// and the PowerShell loop checks for the core process. The screen may still
// turn off on every platform; only sleep is held.
//
// Scope (`src/shared/keep-awake.ts` owns the preference and its parser):
//   "app"   — the desktop app process holds from boot to quit. A headless
//             core still holds only while it has agent work: a login-item
//             core that sits idle all day must not pin a laptop awake.
//   "tasks" — every core holds only while agent work is active.
//   "off"   — never.
//
// "Agent work" comes from the orchestrator's `keepAwakeWorkActive()`:
// in-memory runs, launches and settling turn handlers, lingering OpenCode
// turns, and background agents still holding a task (a database read).
// Refreshed on the global event stream, on keep-awake-specific settle and
// discovery edges, and by a slow watchdog. A boot reattach registers in
// `active` before the boot gate opens, so a core that starts while a run is
// still live holds the assertion immediately.
//
// Failure is never fatal to boot: a platform with no usable tool, or a spawn
// that throws, logs once and degrades to nothing.

import { win32 as win32Path } from "node:path";
import { KEEP_AWAKE_PREF, parseKeepAwakePreference, type KeepAwakePreference } from "../shared/keep-awake.ts";
import { childEnv, coreSpawn } from "./core-spawn.ts";

/** Which core this is. "app" holds for as long as the process lives (the
 *  desktop app is closed by the user); "headless" only while agent work is
 *  active (a background core outlives a closed window). */
export type KeepAwakeRole = "app" | "headless";

/**
 * The subset of Bun's subprocess this module touches. `coreSpawn`'s declared
 * return type erases the literal `stdin: "pipe"` option, so the real
 * subprocess is adapted to this shape in `spawnKeepAwakeHelper` rather than
 * widening `coreSpawn`'s public type for one caller.
 */
export interface KeepAwakeHelper {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdin: {
    end(error?: Error): number | Promise<number>;
    unref(): void;
  } | null;
  kill(exitCode?: number | NodeJS.Signals): void;
  unref(): void;
}

export type KeepAwakeSpawn = (argv: string[]) => KeepAwakeHelper;

/** How often a live controller re-checks its state (a helper that died, a
 *  missed global event). `.unref()`'d: it never keeps a process alive. */
export const KEEP_AWAKE_WATCHDOG_MS = 30_000;

/**
 * The OS command that holds the assertion for `parentPid`, or null when this
 * platform has no usable tool. Pure, so the platform branches are testable
 * without spawning anything.
 */
export function buildKeepAwakeCommand(
  platform: NodeJS.Platform,
  which: (name: string) => string | null,
  parentPid: number,
): string[] | null {
  if (platform === "darwin") {
    // caffeinate is always present. -i stops idle system sleep even on
    // battery; -s adds the system-sleep assertion while on AC. -w makes it
    // exit with the core, so even a SIGKILL leaves nothing behind.
    return ["/usr/bin/caffeinate", "-i", "-s", "-w", String(parentPid)];
  }

  if (platform === "win32") {
    // In-box Windows PowerShell at its fixed path, independent of PATH (the
    // same resolution notifier.ts uses). The script travels as -EncodedCommand
    // like the notifier's: no .ps1 file touches disk (quarantined by security
    // filters) and no argv-quoting edge cases.
    const encoded = Buffer.from(windowsKeepAwakeScript(parentPid), "utf16le").toString("base64");
    return [
      windowsPowerShellPath(),
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
    ];
  }

  // Linux and the other unixes: logind's inhibitor is the portable answer on
  // systemd hosts. The command (read) never returns until stdin reaches EOF,
  // which happens when this core exits or stops the helper; systemd-inhibit
  // then drops the inhibitor.
  const systemdInhibit = which("systemd-inhibit");
  if (systemdInhibit) {
    return [
      systemdInhibit,
      "--what=idle:sleep",
      "--who=Agetor",
      "--why=Agetor is working",
      "--mode=block",
      "sh",
      "-c",
      "read -r _",
    ];
  }
  // BSDs (and a caffeinate port some systems ship): the same shape as macOS.
  const caffeinate = which("caffeinate");
  if (caffeinate) return [caffeinate, "-i", "-w", String(parentPid)];
  return null;
}

/** The in-box Windows PowerShell path (`%SystemRoot%`), independent of PATH. */
export function windowsPowerShellPath(): string {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return win32Path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * ES_CONTINUOUS (0x80000000) keeps the state in effect until this thread
 * changes it; ES_SYSTEM_REQUIRED (0x00000001) resets the system idle timer.
 * Re-asserted every 30 s so a build that clears the request on resume is
 * re-armed; the loop also ends when the core process disappears. PowerShell
 * is a stock Windows component, and Add-Type compiles the P/Invoke once per
 * helper.
 */
function windowsKeepAwakeScript(parentPid: number): string {
  return [
    "$sig='[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
    "Add-Type -Namespace Agetor -Name KeepAwake -MemberDefinition $sig",
    "$f=[uint32]2147483649",
    "[Agetor.KeepAwake]::SetThreadExecutionState($f)|Out-Null",
    `while(Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue){Start-Sleep -Seconds 30;[Agetor.KeepAwake]::SetThreadExecutionState($f)|Out-Null}`,
  ].join("; ");
}

const spawnKeepAwakeHelper: KeepAwakeSpawn = (argv) =>
  coreSpawn(argv, {
    // Pass the scrubbed live env explicitly (coreSpawn scrubs its env option
    // too): the helper can never see the master API token.
    env: childEnv(),
    // Linux's command reads stdin until EOF. Every other helper simply
    // ignores the pipe, which costs nothing and gives the core one uniform
    // spawn shape.
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  }) as unknown as KeepAwakeHelper;

export interface KeepAwakeControllerOptions {
  role: KeepAwakeRole;
  /** Raw stored `keepAwake` value; null/undefined means the default. */
  pref?: string | null;
  /** Whether agent work is active. Re-read on every reconcile, so a missed
   *  lifecycle event self-heals on the watchdog. May return a promise when
   *  the answer needs a database read; the controller caches the latest
   *  answer and coalesces probes. */
  isActive?: () => boolean | Promise<boolean>;
  log?: (message: string) => void;
  // Test/diagnostic seams. Production uses the defaults below.
  platform?: NodeJS.Platform;
  which?: (name: string) => string | null;
  spawn?: KeepAwakeSpawn;
  parentPid?: number;
  /** 0 disables the watchdog (tests). */
  watchdogMs?: number;
}

/**
 * Holds (or releases) one OS sleep assertion for this process. The controller
 * never throws: a spawn failure is logged once and retried by the watchdog.
 */
export class KeepAwakeController {
  private readonly role: KeepAwakeRole;
  private readonly log: (message: string) => void;
  private readonly platform: NodeJS.Platform;
  private readonly which: (name: string) => string | null;
  private readonly spawn: KeepAwakeSpawn;
  private readonly parentPid: number;
  private readonly watchdogMs: number;
  private readonly isActive: (() => boolean | Promise<boolean>) | null;

  private pref: KeepAwakePreference;
  private active = false;
  private started = false;
  private helper: KeepAwakeHelper | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unavailableReason: string | null = null;
  private loggedHold = false;
  private loggedImmediateExit = false;
  private loggedActivityError = false;
  private activityInFlight = false;
  private activityDirty = false;
  private helperStartedAt = 0;
  /** A helper that exits immediately (e.g. logind present but unreachable)
   *  must not be respawned by every watchdog tick: back off for five minutes. */
  private retryAfter = 0;

  constructor(opts: KeepAwakeControllerOptions) {
    this.role = opts.role;
    this.pref = parseKeepAwakePreference(opts.pref);
    this.log = opts.log ?? (() => {});
    this.platform = opts.platform ?? process.platform;
    this.which = opts.which ?? ((name) => Bun.which(name));
    this.spawn = opts.spawn ?? spawnKeepAwakeHelper;
    this.parentPid = opts.parentPid ?? process.pid;
    this.watchdogMs = opts.watchdogMs ?? KEEP_AWAKE_WATCHDOG_MS;
    this.isActive = opts.isActive ?? null;
  }

  /** Begin holding if the current state calls for it, and arm the watchdog. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.reconcile();
    if (this.watchdogMs > 0) {
      this.timer = setInterval(() => this.reconcile(), this.watchdogMs);
      this.timer.unref();
    }
  }

  /** Apply a stored/`PUT /preferences` value at runtime. */
  setPreference(value: string | null | undefined): void {
    this.pref = parseKeepAwakePreference(value);
    if (!this.started) return;
    // "off" releases at once and the app's "while Agetor is open" mode holds
    // at once; "while tasks are running" waits for a fresh activity probe
    // instead of applying a possibly stale cached answer.
    if (this.pref === "off" || (this.pref === "app" && this.role === "app")) {
      this.applyHold();
      return;
    }
    this.reconcile();
  }

  /** Test/manual seam: whether agent work is active right now. */
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (this.started) this.reconcile();
  }

  /** Re-evaluate now (a lifecycle event, or the watchdog). Re-reads
   *  `isActive` when supplied, so a missed event cannot leave a stale state. */
  refresh(): void {
    this.reconcile();
  }

  /** True while an OS assertion is held (for tests and diagnostics). */
  isHolding(): boolean {
    return this.helper !== null;
  }

  /** Release the assertion and stop the watchdog. Idempotent. */
  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.releaseHelper();
    this.active = false;
    this.activityInFlight = false;
    this.activityDirty = false;
  }

  private shouldHold(): boolean {
    if (this.pref === "off") return false;
    // The app is the user's own process: "while Agetor is open" means its
    // whole lifetime. A headless core can be a login item that runs for days,
    // so "app" degrades to "while agent work is active" there.
    if (this.pref === "app" && this.role === "app") return true;
    return this.active;
  }

  private reconcile(): void {
    if (!this.started) return;
    // Neither "off" nor the app's "while Agetor is open" mode depends on the
    // activity probe, so don't read the database for them.
    if (this.pref === "off" || (this.pref === "app" && this.role === "app") || this.isActive === null) {
      this.applyHold();
      return;
    }
    if (this.activityInFlight) {
      // Coalesce a burst of lifecycle events into the probe already running
      // and re-read once it settles; an in-flight answer may already be stale.
      this.activityDirty = true;
      return;
    }
    this.probeActivity();
  }

  /** Start an activity read. A boolean answer applies at once; a promise is
   *  cached and re-probed on the next event/watchdog edge. */
  private probeActivity(): void {
    const probe = this.isActive;
    if (probe === null) {
      this.applyHold();
      return;
    }
    let result: boolean | Promise<boolean>;
    try {
      result = probe();
    } catch (err) {
      this.noteActivityError(err);
      return;
    }
    if (typeof result === "boolean") {
      this.active = result;
      this.applyHold();
      return;
    }
    this.activityInFlight = true;
    void Promise.resolve(result).then(
      (value) => this.finishActivityProbe(value, null),
      (err) => this.finishActivityProbe(false, err),
    );
  }

  private finishActivityProbe(value: boolean, err: unknown): void {
    this.activityInFlight = false;
    if (!this.started) return;
    if (err !== null) {
      // A failed read must neither pin the machine awake nor release an
      // assertion that was already wanted: keep the last answer and let the
      // watchdog retry.
      this.noteActivityError(err);
      this.applyHold();
    } else if (this.activityDirty) {
      // The answer may predate the event that marked it dirty; a stale false
      // could release under a just-started run. Discard it and re-probe.
      this.activityDirty = false;
      this.reconcile();
      return;
    } else {
      this.loggedActivityError = false;
      this.active = value;
      this.applyHold();
    }
    if (this.activityDirty) {
      this.activityDirty = false;
      this.reconcile();
    }
  }

  private applyHold(): void {
    if (this.shouldHold()) {
      if (this.helper === null) this.startHelper();
    } else {
      this.releaseHelper();
    }
  }

  private noteActivityError(err: unknown): void {
    if (this.loggedActivityError) return;
    this.loggedActivityError = true;
    this.log(`[agetor] could not check keep-awake activity: ${errMessage(err)}`);
  }

  private startHelper(): void {
    if (Date.now() < this.retryAfter) return;
    const argv = buildKeepAwakeCommand(this.platform, this.which, this.parentPid);
    if (argv === null) {
      this.logUnavailable(
        `no sleep inhibitor found for ${this.platform} (caffeinate, systemd-inhibit or PowerShell)`,
      );
      return;
    }
    let helper: KeepAwakeHelper;
    try {
      helper = this.spawn(argv);
    } catch (err) {
      this.logUnavailable(`could not start ${argv[0]}: ${errMessage(err)}`);
      return;
    }
    this.unavailableReason = null;
    this.helper = helper;
    this.helperStartedAt = Date.now();
    // The child and its stdin pipe must never be what keeps this process
    // alive (the headless daemon's idle exit calls process.exit, but tests and
    // a clean quit rely on this too).
    try {
      helper.unref();
      helper.stdin?.unref();
    } catch {
      /* an already-gone helper is harmless */
    }
    if (!this.loggedHold) {
      this.loggedHold = true;
      this.log(`[agetor] keeping this computer awake while Agetor works (${argv[0]})`);
    }
    // If the helper exits on its own, forget it; the watchdog re-arms. A
    // `stop()` already dropped it, so that exit is ignored by the handler.
    void helper.exited.then(
      () => this.helperExited(helper),
      () => this.helperExited(helper),
    );
  }

  private helperExited(helper: KeepAwakeHelper): void {
    if (this.helper !== helper) return;
    this.helper = null;
    const livedMs = Date.now() - this.helperStartedAt;
    // An immediate exit we did not ask for means the tool exists but cannot
    // hold the assertion (no logind seat, a broken install). Report once and
    // let the watchdog retry after a pause instead of relaunching every tick.
    // A helper that lived a while (the OS killed it, a device wake reset it)
    // is simply re-armed by the next reconcile.
    if (livedMs < 10_000 && this.started && this.shouldHold()) {
      this.retryAfter = Date.now() + 5 * 60_000;
      if (!this.loggedImmediateExit) {
        this.loggedImmediateExit = true;
        this.log("[agetor] the sleep inhibitor exited right after it started; retrying in five minutes");
      }
    }
  }

  private releaseHelper(): void {
    const helper = this.helper;
    this.helper = null;
    if (helper === null) return;
    // End stdin first: on Linux that is what makes `read` (and then
    // systemd-inhibit) exit, so killing the inhibitor never leaves the shell
    // behind. On the other platforms the child ignores stdin; kill is what
    // stops it.
    try {
      const ending = helper.stdin?.end();
      if (ending instanceof Promise) void ending.catch(() => undefined);
    } catch {
      /* the helper may already be gone */
    }
    try {
      helper.kill();
    } catch {
      /* the helper may already be gone */
    }
  }

  private logUnavailable(reason: string): void {
    if (this.unavailableReason === reason) return;
    this.unavailableReason = reason;
    this.log(`[agetor] can't keep this computer awake: ${reason}`);
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface KeepAwakeSingleton {
  controller: KeepAwakeController;
  unsubscribe: (() => void) | null;
}

let singleton: KeepAwakeSingleton | null = null;

export interface InitKeepAwakeOptions extends KeepAwakeControllerOptions {
  /** headless only: call `onChange` whenever global lifecycle events fire. */
  subscribe?: (onChange: () => void) => () => void;
}

/**
 * Start (or replace) this process's controller. Boot calls this once, after
 * the database can answer the preference. Never throws: a failed OS spawn is
 * logged by the controller and retried by its watchdog.
 */
export function initKeepAwake(opts: InitKeepAwakeOptions): KeepAwakeController {
  stopKeepAwake();
  const controller = new KeepAwakeController(opts);
  let unsubscribe: (() => void) | null = null;
  if (opts.subscribe) {
    unsubscribe = opts.subscribe(() => controller.refresh());
  }
  controller.start();
  singleton = { controller, unsubscribe };
  return controller;
}

/**
 * Apply a `PUT /preferences/keepAwake` after the route stored it, so a change
 * takes effect without a relaunch. A core that never initialized the
 * controller just stores the value for its next boot.
 */
export function applyKeepAwakePreferenceWrite(value: string | null | undefined, log?: (message: string) => void): void {
  if (singleton === null) {
    if (value !== null && value !== undefined) {
      log?.(`[agetor] ${KEEP_AWAKE_PREF} stored; it applies when the core starts keep-awake`);
    }
    return;
  }
  singleton.controller.setPreference(value);
}

/** Release the assertion and drop the controller (process shutdown). */
export function stopKeepAwake(): void {
  if (singleton === null) return;
  singleton.unsubscribe?.();
  singleton.controller.stop();
  singleton = null;
}
