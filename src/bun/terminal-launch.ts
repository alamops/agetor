// How a Terminal.app route (`POST /harnesses/:id/open-terminal`)
// waits on the osascript child they spawn.
//
// Pure of spawning: `server.ts` keeps the raw `/usr/bin/osascript` spawn (and
// its pinned `spawn-exempt(osascript)` marker); this module only decides what
// the HTTP response says, so the timing contract is unit-testable with a fake
// child (src/bun/terminal-launch.test.ts).
//
// The contract (issue #298 review, M1):
//   - exit 0 within the ceiling → the window is open: `ok`.
//   - non-zero within the ceiling → Automation denied or a broken script:
//     `failed`, with osascript's stderr, so the route can answer 502.
//   - still running at the ceiling → `pending`. The child is NEVER killed.
//     The usual reason osascript outlives a few seconds is macOS's one-time
//     "Agetor wants to control Terminal" consent prompt: the `do script`
//     Apple Event waits there (up to the ~2 min AppleEvent timeout) until the
//     user answers, and a cold Terminal.app launch on a loaded machine can be
//     slow too. Killing the child at the ceiling turned a slow success into a
//     window that never opens while the route still answered `ok`. A late
//     non-zero exit is logged instead, so a denial after the ceiling still
//     leaves a breadcrumb.

import { childEnv, coreSpawn } from "./core-spawn.ts";
import { IS_LINUX, IS_WINDOWS, quoteWindowsArg, windowsPauseOnErrorCommandLine } from "./platform.ts";

/** How long a route waits for osascript before answering `pending`. */
export const TERMINAL_LAUNCH_WAIT_MS = 5000;

/**
 * Open `command` in a new Windows terminal window. Prefers Windows Terminal
 * (`wt.exe`, installed by default on Windows 11); falls back to a new
 * `cmd.exe` console via `start`, which keeps the window open on an attach
 * failure so the user can read the error. Exported for the route and tests.
 * `opts.env` is the whole environment: merging the core's own under it would
 * bring back its `Path` next to a `PATH` the caller changed.
 */
export function spawnWindowsTerminal(
  command: readonly string[],
  opts: { env?: Record<string, string | undefined> } = {},
): ReturnType<typeof coreSpawn> {
  const env = childEnv(undefined, opts.env);
  const comspec = process.env.COMSPEC || "cmd.exe";
  const wt = Bun.which("wt.exe", { PATH: process.env.PATH }) ?? Bun.which("wt", { PATH: process.env.PATH });
  if (wt) {
    try {
      return coreSpawn([wt, "-w", "0", "new-tab", "--title", "Agetor", "--", ...command], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        env,
      });
    } catch {
      // The WindowsApps execution alias can exist on PATH without being
      // launchable (Store app not installed); fall through to conhost.
    }
  }
  const inner = windowsPauseOnErrorCommandLine(command);
  return coreSpawn(
    [comspec, "/d", "/s", "/c", `start "" ${quoteWindowsArg(comspec)} /d /k ${quoteWindowsArg(inner)}`],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe", env },
  );
}

/** True when the host opens terminal windows with {@link spawnWindowsTerminal} instead of osascript. */
export function usesWindowsTerminalLauncher(): boolean {
  return IS_WINDOWS;
}

/** True when the host opens terminal windows with {@link spawnLinuxTerminal} instead of osascript. */
export function usesLinuxTerminalLauncher(): boolean {
  return IS_LINUX;
}

/**
 * The terminal emulators tried on Linux, in order, each with the arguments
 * that make it run one command (`sh -c <script>`) in a new window. `$TERMINAL`
 * (the user's own choice, used by many window managers) comes first and is
 * given the near-universal `-e` convention; `x-terminal-emulator` is the
 * Debian/Ubuntu alternative that points at the desktop's default terminal.
 */
const LINUX_TERMINALS: ReadonlyArray<{ bin: string; args: readonly string[] }> = [
  { bin: "x-terminal-emulator", args: ["-e"] },
  { bin: "ptyxis", args: ["--new-window", "--"] },
  { bin: "gnome-terminal", args: ["--"] },
  { bin: "konsole", args: ["-e"] },
  { bin: "xfce4-terminal", args: ["-x"] },
  { bin: "mate-terminal", args: ["-x"] },
  { bin: "tilix", args: ["-e"] },
  { bin: "kitty", args: [] },
  { bin: "alacritty", args: ["-e"] },
  { bin: "wezterm", args: ["start", "--"] },
  { bin: "foot", args: [] },
  { bin: "xterm", args: ["-e"] },
];

/**
 * The script a Linux terminal window runs: `shellCmd`, then the user's own
 * interactive shell, so the window stays open at a prompt when the agent
 * exits (what Terminal.app's `do script` does on macOS).
 */
export function linuxTerminalScript(shellCmd: string): string {
  return `${shellCmd}; exec "\${SHELL:-/bin/sh}" -i`;
}

/**
 * The argv that opens `shellCmd` (a POSIX shell command line) in a new
 * terminal window, or `null` when no known terminal emulator is installed.
 * Pure: `which` and `env` are injectable for tests.
 */
export function linuxTerminalArgv(
  shellCmd: string,
  opts: { which?: (bin: string) => string | null; env?: Record<string, string | undefined> } = {},
): string[] | null {
  const env = opts.env ?? process.env;
  const which = opts.which ?? ((bin: string) => Bun.which(bin, { PATH: env.PATH ?? "" }));
  const run = ["/bin/sh", "-c", linuxTerminalScript(shellCmd)];
  const preferred = env.TERMINAL?.trim();
  if (preferred) {
    const bin = which(preferred);
    if (bin) {
      const known = LINUX_TERMINALS.find((t) => t.bin === preferred.split("/").pop());
      return [bin, ...(known ? known.args : ["-e"]), ...run];
    }
  }
  for (const t of LINUX_TERMINALS) {
    const bin = which(t.bin);
    if (bin) return [bin, ...t.args, ...run];
  }
  return null;
}

/** No terminal emulator was found on a Linux host. */
export class NoLinuxTerminalError extends Error {
  constructor() {
    super(
      "Couldn't find a terminal app to open. Install one (for example GNOME Terminal, Konsole or xterm), " +
        "or set the TERMINAL environment variable to the one you use.",
    );
    this.name = "NoLinuxTerminalError";
  }
}

/**
 * Open `shellCmd` in a new terminal window on Linux. Throws
 * {@link NoLinuxTerminalError} when no terminal emulator is installed. Many
 * terminals hand the window to an already-running server and exit at once;
 * others (xterm) stay until the window closes, which `awaitTerminalLaunch`
 * reports as `pending`.
 */
export function spawnLinuxTerminal(
  shellCmd: string,
  opts: { env?: Record<string, string | undefined> } = {},
): ReturnType<typeof coreSpawn> {
  const argv = linuxTerminalArgv(shellCmd);
  if (!argv) throw new NoLinuxTerminalError();
  return coreSpawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: childEnv(opts.env) });
}

/** The subset of a `Bun.spawn` child this module reads. */
export interface TerminalLaunchChild {
  exited: Promise<number>;
  /** `stderr: "pipe"` on the spawn; read only after the child exits. Bun's
   *  subprocess type also admits an fd number / undefined, so those are
   *  accepted and read as "no detail". */
  stderr?: ReadableStream<Uint8Array> | number | null;
}

export type TerminalLaunchOutcome =
  | { kind: "ok" }
  | { kind: "pending" }
  | { kind: "failed"; code: number; detail: string };

async function readDetail(child: TerminalLaunchChild): Promise<string> {
  if (!child.stderr || typeof child.stderr === "number") return "";
  try {
    return (await new Response(child.stderr).text()).trim();
  } catch {
    return "";
  }
}

/**
 * Wait up to `waitMs` for `child` to exit and classify the result. On
 * `pending` a background watcher logs a later non-zero exit through `warn`
 * (prefixed with `label`); it never rejects and never kills the child.
 */
export async function awaitTerminalLaunch(
  child: TerminalLaunchChild,
  opts: { label: string; waitMs?: number; warn?: (message: string) => void },
): Promise<TerminalLaunchOutcome> {
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const waitMs = opts.waitMs ?? TERMINAL_LAUNCH_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exit = await Promise.race([
    child.exited,
    new Promise<"pending">((resolve) => {
      timer = setTimeout(() => resolve("pending"), waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (exit === "pending") {
    void child.exited
      .then(async (code) => {
        if (code === 0) return;
        const detail = await readDetail(child);
        warn(`[agetor] osascript exited ${code} after ${waitMs}ms while ${opts.label}${detail ? `: ${detail}` : ""}`);
      })
      .catch(() => { /* a child that never reports an exit has nothing to log */ });
    return { kind: "pending" };
  }
  if (exit !== 0) {
    const detail = await readDetail(child);
    warn(`[agetor] osascript exited ${exit} while ${opts.label}${detail ? `: ${detail}` : ""}`);
    return { kind: "failed", code: exit, detail };
  }
  return { kind: "ok" };
}

/** The 502 body text both routes send for a `failed` launch. */
export function terminalLaunchErrorMessage(
  outcome: { code: number; detail: string },
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "darwin") {
    return `Couldn't open a terminal window (the terminal exited ${outcome.code}).` + (outcome.detail ? ` ${outcome.detail}` : "");
  }
  return (
    `Couldn't open Terminal (osascript exited ${outcome.code}).` +
    (outcome.detail ? ` ${outcome.detail}` : "") +
    " Check System Settings → Privacy & Security → Automation."
  );
}
