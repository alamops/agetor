import { closeSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { coreSpawn, coreSpawnSync } from "./core-spawn.ts";
import { IS_WINDOWS } from "./platform.ts";
import {
  registerTmuxServerLiveHook,
  registerTmuxSourceChangeHook,
  resolveTmuxBin,
  tmuxEnv,
  tmuxSocketArgs,
  tmuxSocketName,
} from "./tmux-resolution.ts";

/**
 * Persistent `tmux -C` (control mode) client for Agetor's dedicated socket.
 *
 * Without control mode, every `capture-pane`, `has-session`, `list-sessions`,
 * `list-panes`, `send-keys`, `paste-buffer`, `delete-buffer`, and
 * `kill-session` spawns a fresh `tmux` subprocess (via `disclaim` + `dyld` +
 * socket connect/disconnect). With 10–30 concurrent tasks, those short-lived
 * forks dominate main-process CPU.
 *
 * One persistent `tmux -L <socket> -C` client turns all of those commands into
 * zero-fork pipe writes/reads (`%begin`/`%end`/`%error`), and receives real-time
 * `%sessions-changed` push notifications when any session on the server is
 * created or exits.
 *
 * Design invariants:
 *   1. Never starts a tmux server when none exists: connects lazily only after
 *      a live server is observed (`notifyTmuxServerLive()`), and clears that
 *      hint on disconnect so a dead server is never resurrected by a probe.
 *   2. Zero idle child processes: the internal `_agetor-ctl` session runs
 *      `sleep 0.5` with pane `remain-on-exit on`; once `sleep` exits after
 *      500 ms the control session stays attached with 0 child processes.
 *   3. Safe transparent fallback: any command that cannot safely ride the
 *      newline-delimited control pipe (`stdinText`, `new-session`, `load-buffer`,
 *      arguments with `\n`/`\r`/`\0`, >12 KB command lines), any fake/script
 *      `AGETOR_TMUX_BIN` in tests, or any disconnect returns `null` so the
 *      caller falls back to one-shot `coreSpawn` with identical semantics.
 *   4. Goes through `coreSpawn` (preserving `disclaim` + scrubbed `tmuxEnv`).
 */

export const CONTROL_SESSION_NAME = "_agetor-ctl";

/** Stay comfortably below tmux's ~16 KB client command limit. */
export const CONTROL_MAX_COMMAND_BYTES = 12_000;

/** Handshake timeout when establishing a control-mode pipe. */
const CONNECT_TIMEOUT_MS = 3_000;

/** Backoff after a failed connect before retrying control mode. */
const RECONNECT_BACKOFF_MS = 10_000;

/** How often the shared `window_activity` snapshot refreshes across all idle
 *  sessions (one zero-fork `list-panes -a` shared by every task). */
const WINDOW_ACTIVITY_TTL_MS = 1_500;

/** Commands that must stay on one-shot `coreSpawn` (lifecycle / stdin / huge argv /
 *  multi-block control commands like `if-shell`). */
const DISALLOWED_CONTROL_COMMANDS = new Set([
  "new-session",
  "new",
  "load-buffer",
  "loadb",
  "attach-session",
  "attach",
  "detach-client",
  "detach",
  "wait-for",
  "wait",
  "kill-server",
  "start-server",
  "start",
  "if-shell",
  "if",
]);

/** Read-only commands safe to automatically replay via one-shot `coreSpawn` if
 *  the control pipe disconnects or times out after the command was written.
 *  Mutations (e.g. `send-keys`, `paste-buffer`, `set-buffer`, `delete-buffer`,
 *  `kill-session`) MUST NOT be replayed on lost acknowledgement. */
const SAFE_RETRY_CONTROL_COMMANDS = new Set([
  "has-session",
  "has",
  "list-sessions",
  "ls",
  "list-panes",
  "lsp",
  "capture-pane",
  "capturep",
  "show-buffer",
  "showb",
  "display-message",
  "display",
  "list-buffers",
  "lsb",
]);

export interface TmuxControlResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** True when a non-read-only command was already written to the control pipe
   *  before the connection closed or timed out — outcome is unknown and callers
   *  must NOT blindly replay the mutation. */
  unacknowledged?: boolean;
  /** True when the control-mode attempt hit the caller's deadline/timeout. */
  timedOut?: boolean;
}

export interface TmuxControlRunOptions {
  stdinText?: string;
  timeoutMs?: number;
  /** Absolute epoch-ms deadline shared across connect + command execution. */
  deadlineMs?: number;
}

/**
 * Quote one argument for tmux's control-mode stdin parser.
 *
 * Returns `null` if the argument contains `\n`, `\r`, or `\0` (control-mode
 * commands are newline-delimited, so callers fall back to one-shot `coreSpawn`).
 *
 * Inside tmux single quotes (`'...'`), every character other than `'` is
 * completely literal (no `$var`, `~`, `#`, `;`, `\`, or whitespace splitting).
 * Literal single quotes are emitted outside single quotes as `\'`, and tmux
 * concatenates adjacent quoted/escaped tokens into one argument.
 */
export function quoteTmuxArg(arg: string): string | null {
  if (/[\n\r\0]/.test(arg)) return null;
  if (arg === "") return '""';
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  const parts = arg.split("'");
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) out += "\\'";
    const part = parts[i]!;
    if (part.length > 0) out += `'${part}'`;
  }
  return out;
}

/**
 * Format a tmux argv slice into a single control-mode command line, or `null`
 * if this command is not eligible for control mode (disallowed subcommand,
 * unsafe chars, or exceeds `CONTROL_MAX_COMMAND_BYTES`).
 */
export function formatTmuxControlCommand(args: readonly string[]): string | null {
  if (args.length === 0) return null;
  const cmd = args[0]!;
  if (DISALLOWED_CONTROL_COMMANDS.has(cmd)) return null;
  const isSendKeys = cmd === "send-keys" || cmd === "send";
  const quoted: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // Reject tmux command-chain separators (`;` or `\;` as standalone argv tokens):
    // a chained command emits multiple `%begin`/`%end` blocks and would desync
    // the 1-response-per-request FIFO queue.
    if (arg === ";" || arg === "\\;") return null;
    // `escapeTypedTrailingSemicolon` in claude-tmux escapes a trailing `;` as
    // `\;` for tmux's argv parser, which strips one `\` before trailing `;`.
    // Inside control-mode single quotes `\;` would be sent literally, breaking
    // typed answers ending in `;` — keep those rare calls on the one-shot path.
    if (isSendKeys && arg.endsWith("\\;")) return null;
    const q = quoteTmuxArg(arg);
    if (q === null) return null;
    quoted.push(q);
  }
  const line = quoted.join(" ");
  if (Buffer.byteLength(line, "utf8") > CONTROL_MAX_COMMAND_BYTES) return null;
  return line;
}

export type TmuxControlEvent =
  | { type: "response"; flags: number; ok: boolean; stdout: string; stderr: string }
  | { type: "sessions-changed" }
  | { type: "window-closed"; windowId: string }
  | { type: "exit"; reason: string };

/**
 * Incremental line-oriented parser for `tmux -C` stdout.
 *
 * Pure and stateful so it can be unit-tested directly against arbitrary chunk
 * splits, startup `flags === 0` blocks, `%error` responses, and pane captures
 * whose content includes literal `%end` / `%error` lines.
 */
export class TmuxControlParser {
  private buf = "";
  private activeBlock: { header: string; flags: number; lines: string[] } | null = null;
  private readonly onEvent: (ev: TmuxControlEvent) => void;

  constructor(onEvent: (ev: TmuxControlEvent) => void) {
    this.onEvent = onEvent;
  }

  feed(chunk: string): void {
    this.buf += chunk;
    let nl = this.buf.indexOf("\n");
    while (nl !== -1) {
      let line = this.buf.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.buf = this.buf.slice(nl + 1);
      this.handleLine(line);
      nl = this.buf.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    if (this.activeBlock) {
      const { header, flags, lines } = this.activeBlock;
      if (line === `%end ${header}`) {
        this.activeBlock = null;
        this.onEvent({
          type: "response",
          flags,
          ok: true,
          stdout: lines.join("\n").trim(),
          stderr: "",
        });
        return;
      }
      if (line === `%error ${header}`) {
        this.activeBlock = null;
        this.onEvent({
          type: "response",
          flags,
          ok: false,
          stdout: "",
          stderr: lines.join("\n").trim(),
        });
        return;
      }
      lines.push(line);
      return;
    }

    if (line.startsWith("%begin ")) {
      const header = line.slice(7);
      const parts = header.split(" ");
      if (parts.length >= 3) {
        const flags = Number(parts[2]);
        if (Number.isFinite(flags)) {
          this.activeBlock = { header, flags, lines: [] };
          return;
        }
      }
    }

    if (line === "%sessions-changed") {
      this.onEvent({ type: "sessions-changed" });
      return;
    }

    if (line.startsWith("%unlinked-window-close ")) {
      this.onEvent({ type: "window-closed", windowId: line.slice(23).trim() });
      return;
    }

    if (line.startsWith("%window-close ")) {
      this.onEvent({ type: "window-closed", windowId: line.slice(14).trim() });
      return;
    }

    if (line === "%exit" || line.startsWith("%exit ")) {
      this.onEvent({ type: "exit", reason: line.slice(5).trim() });
    }
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Binary eligibility check (skips fake/script shims in tests cleanly).
 * ────────────────────────────────────────────────────────────────────────── */

const binEligibilityCache = new Map<string, { mtimeMs: number; size: number; ok: boolean }>();

/**
 * Parse `tmux -V` (e.g. `"tmux 3.6a"`, `"tmux next-3.7"`) to check whether the
 * installed binary supports `-N` (no-start server flag, added in tmux 3.2).
 * Only used for compiled `tmux` binaries so fake test scripts are never spawned.
 */
function supportsNoStartFlag(resolvedBin: string): boolean {
  try {
    const res = coreSpawnSync(resolvedBin, ["-V"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: tmuxEnv(resolvedBin),
      timeout: 5_000,
    });
    if (res.status !== 0) return false;
    const text = String(res.stdout ?? "").trim();
    const match = /(\d+)\.(\d+)/.exec(text);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > 3 || (major === 3 && minor >= 2);
  } catch {
    return false;
  }
}

/**
 * True when `bin` looks like a real compiled `tmux` binary (version >= 3.2,
 * supporting `-N` no-start) suitable for `-C` control mode. Skips fake
 * shell/bun scripts (`#!`) and non-tmux shims (like `/bin/echo`) used in unit
 * tests without spawning them, so test logs and fake stdout contracts remain
 * completely untouched.
 *
 * Override via `AGETOR_TMUX_CONTROL_MODE=0` (disable) or `=1` (force enable).
 */
export function isControlModeEligible(bin: string): boolean {
  const envFlag = process.env.AGETOR_TMUX_CONTROL_MODE;
  if (envFlag === "0" || envFlag === "false") return false;
  if (envFlag === "1" || envFlag === "true") return true;

  const resolved = path.isAbsolute(bin)
    ? bin
    : Bun.which(bin, { PATH: process.env.PATH }) ?? null;
  if (!resolved) return false;
  if (path.basename(resolved) !== "tmux") return false;

  try {
    const st = statSync(resolved);
    if (!st.isFile() || st.size < 4) return false;
    const cached = binEligibilityCache.get(resolved);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.ok;
    }
    const fd = openSync(resolved, "r");
    let isCompiled = false;
    try {
      const header = Buffer.alloc(2);
      const n = readSync(fd, header, 0, 2, 0);
      // Reject `#!` scripts (test fake scripts). Compiled Mach-O / ELF binaries
      // never start with `#!`.
      isCompiled = n === 2 && !(header[0] === 0x23 && header[1] === 0x21);
    } finally {
      closeSync(fd);
    }
    const ok = isCompiled && supportsNoStartFlag(resolved);
    binEligibilityCache.set(resolved, { mtimeMs: st.mtimeMs, size: st.size, ok });
    return ok;
  } catch {
    return false;
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Persistent single-client manager per (bin, socketName).
 * ────────────────────────────────────────────────────────────────────────── */

interface PendingCommand {
  resolve: (result: TmuxControlResult | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
  safeToRetry: boolean;
  sent: boolean;
  timedOut: boolean;
}

class TmuxControlConnection {
  readonly key: string;
  readonly bin: string;
  readonly socketArgs: string[];
  private proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private queue: PendingCommand[] = [];
  private closed = false;
  private ready = false;
  private connectPromise: Promise<boolean> | null = null;
  private liveSessions: Set<string> | null = null;
  private sessionRefreshInFlight = false;
  private sessionRefreshPending = false;
  private windowActivities: Map<string, number> | null = null;
  private windowActivitiesAt = 0;
  private windowActivitiesPromise: Promise<Map<string, number> | null> | null = null;

  constructor(
    key: string,
    bin: string,
    socketArgs: string[],
    private readonly onDisconnect: (conn: TmuxControlConnection) => void,
    private readonly onSessionsSnapshot: (prev: Set<string> | null, next: Set<string>) => void,
  ) {
    this.key = key;
    this.bin = bin;
    this.socketArgs = socketArgs;
  }

  isAlive(): boolean {
    return !this.closed && this.ready && this.proc !== null;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Known live-session status from push-synced `%sessions-changed` state,
   *  or `null` when control mode isn't ready / hasn't synced yet. */
  isSessionKnownAlive(sessionName: string): boolean | null {
    if (!this.isAlive() || this.liveSessions === null) return null;
    return this.liveSessions.has(sessionName);
  }

  /** Mark a session freshly spawned so `isSessionKnownAlive` doesn't briefly
   *  report false before tmux's `%sessions-changed` refresh completes. */
  noteSessionCreated(sessionName: string): void {
    if (this.liveSessions) this.liveSessions.add(sessionName);
  }

  /** Connect (single-flight). Returns true once the `-C` handshake succeeds.
   *  An optional `timeoutMs` bounds the caller's wait without truncating a
   *  shared handshake started by another caller with a larger budget. */
  connect(timeoutMs?: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.ready) return Promise.resolve(true);
    if (!this.connectPromise) {
      const handshakeTimeoutMs = timeoutMs !== undefined
        ? Math.max(1, Math.min(CONNECT_TIMEOUT_MS, timeoutMs))
        : CONNECT_TIMEOUT_MS;
      this.connectPromise = this.doConnect(handshakeTimeoutMs).finally(() => {
        this.connectPromise = null;
      });
    }
    if (timeoutMs === undefined) return this.connectPromise;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const t = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, Math.max(1, timeoutMs));
      t.unref?.();
      void this.connectPromise!.then((ok) => {
        if (!settled) {
          settled = true;
          clearTimeout(t);
          resolve(ok);
        }
      });
    });
  }

  private async doConnect(handshakeTimeoutMs: number): Promise<boolean> {
    try {
      // Spawn via coreSpawn so disclaim + scrubbed tmuxEnv apply.
      // `-N` (no-start, tmux >= 3.2) guarantees attaching the control client
      // can NEVER start a new tmux server if the server died meanwhile.
      // `sleep 0.5` exits cleanly after 500ms while `remain-on-exit on` keeps
      // `_agetor-ctl` alive with ZERO child processes.
      const proc = coreSpawn(
        [
          this.bin,
          "-N",
          ...this.socketArgs,
          "-C",
          "new-session", "-A", "-s", CONTROL_SESSION_NAME, "sleep 0.5",
          ";",
          "set-option", "-p", "remain-on-exit", "on",
        ],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: tmuxEnv(this.bin),
        },
      ) as Bun.Subprocess<"pipe", "pipe", "pipe">;
      this.proc = proc;
      // Never prevent clean process / test-runner exit.
      proc.unref?.();

      const parser = new TmuxControlParser((ev) => this.handleEvent(ev));
      this.pumpStdout(proc, parser);
      this.drainStderr(proc);
      void proc.exited.then(() => {
        this.teardown();
      });

      // Handshake: disable `%output` flood on the control session and wait for
      // tmux to echo the matching `flags === 1` `%end` response.
      const res = await this.sendRaw("refresh-client -f no-output", handshakeTimeoutMs, true, true);
      if (!res || !res.ok || this.closed) {
        this.teardown();
        return false;
      }

      this.ready = true;
      // Prime the live-sessions snapshot once so push death detection is armed
      // immediately without waiting for the next `%sessions-changed`.
      void this.refreshLiveSessions();
      return true;
    } catch {
      this.teardown();
      return false;
    }
  }

  private pumpStdout(proc: Bun.Subprocess<"pipe", "pipe", "pipe">, parser: TmuxControlParser): void {
    void (async () => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parser.feed(decoder.decode(value, { stream: true }));
        }
        const tail = decoder.decode();
        if (tail) parser.feed(tail);
      } catch {
        // Pipe closed — handled by teardown below.
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
        this.teardown();
      }
    })();
  }

  private drainStderr(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): void {
    // Drain stderr so the OS pipe buffer never fills and stalls tmux.
    void new Response(proc.stderr).text().catch(() => "");
  }

  private handleEvent(ev: TmuxControlEvent): void {
    if (ev.type === "response") {
      // Only responses with `(flags & 1) !== 0` belong to commands we wrote to
      // stdin (`CMDQ_CONTROL`); `flags === 0` responses are from the startup
      // `new-session` / `set-option` argv commands.
      if ((ev.flags & 1) === 0) return;
      const pending = this.queue.shift();
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ ok: ev.ok, stdout: ev.stdout, stderr: ev.stderr });
      return;
    }

    if (ev.type === "sessions-changed" || ev.type === "window-closed") {
      if (this.ready && !this.closed) {
        void this.refreshLiveSessions();
      }
      return;
    }

    if (ev.type === "exit") {
      this.teardown();
    }
  }

  private async refreshLiveSessions(): Promise<void> {
    if (this.closed || !this.ready) return;
    if (this.sessionRefreshInFlight) {
      this.sessionRefreshPending = true;
      return;
    }
    this.sessionRefreshInFlight = true;
    try {
      do {
        this.sessionRefreshPending = false;
        const res = await this.sendRaw("list-sessions -F '#{session_name}'", 2_000, false, true);
        if (!res || !res.ok || this.closed) break;
        const next = new Set<string>();
        for (const raw of res.stdout.split("\n")) {
          const name = raw.trim();
          if (name && name !== CONTROL_SESSION_NAME) next.add(name);
        }
        const prev = this.liveSessions;
        this.liveSessions = next;
        this.onSessionsSnapshot(prev, next);
      } while (this.sessionRefreshPending && !this.closed && this.ready);
    } finally {
      this.sessionRefreshInFlight = false;
    }
  }

  /**
   * Cached per-session `window_activity` (epoch seconds) across ALL sessions,
   * fetched in ONE zero-fork `list-panes -a` pipe command shared across every
   * idle scraper tick (`WINDOW_ACTIVITY_TTL_MS`).
   */
  async getWindowActivitySec(sessionName: string): Promise<number | null> {
    if (!this.isAlive()) return null;
    const now = Date.now();
    if (this.windowActivities && now - this.windowActivitiesAt < WINDOW_ACTIVITY_TTL_MS) {
      return this.windowActivities.get(sessionName) ?? null;
    }
    if (!this.windowActivitiesPromise) {
      this.windowActivitiesPromise = this.fetchWindowActivities().finally(() => {
        this.windowActivitiesPromise = null;
      });
    }
    const map = await this.windowActivitiesPromise;
    return map?.get(sessionName) ?? null;
  }

  private async fetchWindowActivities(): Promise<Map<string, number> | null> {
    if (!this.isAlive()) return null;
    const res = await this.sendRaw(
      "list-panes -a -F '#{session_name}\t#{window_activity}'",
      2_000,
      false,
      true,
    );
    if (!res || !res.ok) return null;
    const map = new Map<string, number>();
    for (const raw of res.stdout.split("\n")) {
      const tab = raw.indexOf("\t");
      if (tab <= 0) continue;
      const name = raw.slice(0, tab);
      if (name === CONTROL_SESSION_NAME) continue;
      const secStr = raw.slice(tab + 1).trim();
      if (!/^[0-9]+$/.test(secStr)) continue;
      const sec = Number(secStr);
      const prev = map.get(name);
      if (prev === undefined || sec > prev) map.set(name, sec);
    }
    this.windowActivities = map;
    this.windowActivitiesAt = Date.now();
    return map;
  }

  /** Run a pre-formatted control-mode command line over stdin. Returns `null`
   *  when the command was not sent or is read-only and the connection broke
   *  (safe for callers to fall back to one-shot `coreSpawn`), or an
   *  `{ ok: false, unacknowledged: true }` result when a mutating command was
   *  already written before the pipe broke so callers never replay it. */
  sendCommand(
    line: string,
    safeToRetry: boolean,
    timeoutMs?: number,
  ): Promise<TmuxControlResult | null> {
    if (!this.isAlive()) return Promise.resolve(null);
    return this.sendRaw(line, timeoutMs, false, safeToRetry);
  }

  private sendRaw(
    line: string,
    timeoutMs: number | undefined,
    allowBeforeReady: boolean,
    safeToRetry: boolean,
  ): Promise<TmuxControlResult | null> {
    if (this.closed || !this.proc || (!this.ready && !allowBeforeReady)) {
      return Promise.resolve(null);
    }
    return new Promise<TmuxControlResult | null>((resolve) => {
      const entry: PendingCommand = {
        resolve,
        timer: null,
        safeToRetry,
        sent: false,
        timedOut: false,
      };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          entry.timedOut = true;
          // A wedged command desyncs the FIFO queue if we leave the pipe open,
          // so tear down this connection and let the caller handle timeout/fallback.
          this.teardown();
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.queue.push(entry);
      try {
        void this.proc!.stdin.write(`${line}\n`);
        void this.proc!.stdin.flush();
        entry.sent = true;
      } catch {
        // Write failed synchronously before bytes left for tmux: `entry.sent`
        // remains `false`, so teardown resolves `null` (safe to fall back).
        this.teardown();
      }
    });
  }

  /** Gracefully close this control connection. If `killControlIfSole` is true
   *  and `_agetor-ctl` is the only session left on the server, kills it so
   *  tmux's `exit-empty` shuts the idle server down too. */
  async close(opts: { killControlIfSole?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    if (this.ready && this.proc) {
      try {
        let shouldKillCtl = false;
        if (opts.killControlIfSole) {
          const res = await this.sendRaw("list-sessions -F '#{session_name}'", 500, false, true);
          if (res && res.ok) {
            const others = res.stdout
              .split("\n")
              .map((s) => s.trim())
              .filter((s) => s.length > 0 && s !== CONTROL_SESSION_NAME);
            shouldKillCtl = others.length === 0;
          }
        }
        if (this.proc && !this.closed) {
          void this.proc.stdin.write(
            shouldKillCtl
              ? `kill-session -t =${CONTROL_SESSION_NAME}\n`
              : "detach-client\n",
          );
          void this.proc.stdin.flush();
          void this.proc.stdin.end();
          // Give tmux a brief window to execute kill-session / detach-client
          // cleanly before teardown sends SIGTERM.
          await Promise.race([
            this.proc.exited.catch(() => 0),
            new Promise<void>((r) => {
              const t = setTimeout(r, 250);
              t.unref?.();
            }),
          ]);
        }
      } catch {
        // Best effort — fall through to teardown.
      }
    }
    this.teardown();
  }

  private teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    const pending = this.queue;
    this.queue = [];
    for (const item of pending) {
      if (item.timer) clearTimeout(item.timer);
      if (item.sent && !item.safeToRetry) {
        // Mutation was already written to stdin before the pipe dropped or
        // timed out: outcome is unknown, so surface a non-null error instead
        // of `null` so callers do NOT replay `send-keys` / `paste-buffer`.
        item.resolve({
          ok: false,
          stdout: "",
          stderr: item.timedOut
            ? "tmux control command timed out before acknowledgement (it may already have run; not retried)"
            : "tmux control connection lost before command acknowledgement (it may already have run; not retried)",
          unacknowledged: true,
          ...(item.timedOut ? { timedOut: true } : {}),
        });
      } else {
        item.resolve(null);
      }
    }
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try { void proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill("SIGTERM"); } catch { /* already exited */ }
    }
    this.onDisconnect(this);
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Module-level singleton state + push listener registries.
 * ────────────────────────────────────────────────────────────────────────── */

let activeConn: TmuxControlConnection | null = null;
let liveServerKey: string | null = null;
let backoffKey: string | null = null;
let backoffUntil = 0;

/** Listeners keyed by session name, invoked immediately when `%sessions-changed`
 *  observes that session disappear OR when the control client disconnects. */
const sessionGoneListeners = new Map<string, Set<() => void>>();

/** Listeners invoked whenever the control connection drops (e.g., server died),
 *  so event-driven death watches immediately revert to fast polling. */
const disconnectListeners = new Set<() => void>();

function currentTarget(): { key: string; bin: string; socketArgs: string[] } {
  const bin = resolveTmuxBin();
  const socket = tmuxSocketName();
  const socketArgs = tmuxSocketArgs();
  return { key: `${bin}\0${socket ?? "__default__"}`, bin, socketArgs };
}

function handleConnectionDisconnect(conn: TmuxControlConnection): void {
  if (activeConn === conn) {
    activeConn = null;
    // Clear live-server hint so a dead tmux server isn't resurrected by the
    // next `has-session` probe.
    if (liveServerKey === conn.key) liveServerKey = null;
  }
  for (const fn of disconnectListeners) {
    try { fn(); } catch { /* isolate listener */ }
  }
}

function handleSessionsSnapshot(prev: Set<string> | null, next: Set<string>): void {
  // Notify any listener whose session disappeared (either present in `prev`
  // and absent in `next`, OR registered while already absent on first sync).
  for (const [sessionName, listeners] of sessionGoneListeners) {
    if (!next.has(sessionName) && (prev === null || prev.has(sessionName))) {
      for (const fn of listeners) {
        try { fn(); } catch { /* isolate listener */ }
      }
    }
  }
}

function recordConnectFailure(key: string): void {
  backoffKey = key;
  backoffUntil = Date.now() + RECONNECT_BACKOFF_MS;
}

function isBackedOff(key: string): boolean {
  return backoffKey === key && Date.now() < backoffUntil;
}

/**
 * Inform the control-mode manager that a tmux server is currently alive on the
 * active `(bin, socket)` (e.g. after `new-session` or a successful one-shot
 * command). Optionally passes `createdSession` so `isSessionKnownAlive` knows
 * about it immediately before `%sessions-changed` round-trips.
 *
 * Deliberately preserves any active connect-failure backoff for `key` so a
 * broken control handshake doesn't get re-attempted on every one-shot query.
 */
export function notifyTmuxServerLive(createdSession?: string): void {
  const { key, bin, socketArgs } = currentTarget();
  if (activeConn && activeConn.key !== key) {
    const stale = activeConn;
    activeConn = null;
    void stale.close({ killControlIfSole: true });
  }
  liveServerKey = key;
  if (createdSession && activeConn?.key === key) {
    activeConn.noteSessionCreated(createdSession);
  }
  // Eagerly warm up the control client in the background once we know a server
  // exists (unless currently backed off after a handshake failure), so even the
  // first death-watch / scraper tick avoids forking.
  if (!activeConn && !isBackedOff(key) && isControlModeEligible(bin)) {
    const conn = new TmuxControlConnection(
      key,
      bin,
      socketArgs,
      handleConnectionDisconnect,
      handleSessionsSnapshot,
    );
    activeConn = conn;
    void conn.connect().then((ok) => {
      if (!ok) {
        if (activeConn === conn) activeConn = null;
        // Always record backoff against the attempted target even when
        // `teardown()` already cleared `activeConn` before this `.then` ran.
        recordConnectFailure(key);
      } else if (createdSession && activeConn === conn) {
        conn.noteSessionCreated(createdSession);
      }
    });
  }
}

/**
 * Execute a tmux command through the persistent control-mode client if
 * available and eligible. Returns `null` whenever the caller should fall back
 * to one-shot `coreSpawn` (ineligible command/binary, no live server yet,
 * backoff, or pipe disconnect on a read-only/unsent command). Returns a
 * non-null `{ ok: false, unacknowledged: true }` result if a mutating command
 * was already sent when the pipe broke, preventing duplicate replay.
 */
export async function runViaTmuxControlClient(
  args: readonly string[],
  opts: TmuxControlRunOptions = {},
): Promise<TmuxControlResult | null> {
  // psmux has no tmux control mode (`-C`), so every Windows tmux call stays on
  // the one-shot coreSpawn path. The persistent client is an optimization, not
  // a correctness requirement.
  if (IS_WINDOWS) return null;
  if (opts.stdinText !== undefined) return null;
  const line = formatTmuxControlCommand(args);
  if (line === null) return null;

  const { key, bin, socketArgs } = currentTarget();
  if (!isControlModeEligible(bin)) return null;

  const deadline = opts.deadlineMs !== undefined
    ? opts.deadlineMs
    : opts.timeoutMs !== undefined
      ? Date.now() + opts.timeoutMs
      : undefined;
  const remainingMs = () => (deadline === undefined ? undefined : deadline - Date.now());
  const safeToRetry = SAFE_RETRY_CONTROL_COMMANDS.has(args[0]!);

  // Binary or socket changed (e.g. user toggled bundled/system tmux, or a
  // test changed AGETOR_TMUX_SOCKET) — close the stale client cleanly.
  if (activeConn && activeConn.key !== key) {
    const stale = activeConn;
    activeConn = null;
    void stale.close({ killControlIfSole: true });
  }

  // Fast path: already connected.
  if (activeConn && activeConn.isAlive()) {
    const rem = remainingMs();
    if (rem !== undefined && rem <= 0) {
      return { ok: false, stdout: "", stderr: "tmux control command timed out", timedOut: true };
    }
    return activeConn.sendCommand(line, safeToRetry, rem);
  }

  // Never auto-start a tmux server if we have no evidence one is running.
  if (liveServerKey !== key) return null;
  if (isBackedOff(key)) return null;

  const connectRem = remainingMs();
  if (connectRem !== undefined && connectRem <= 0) {
    return { ok: false, stdout: "", stderr: "tmux control connect timed out", timedOut: true };
  }

  let conn = activeConn;
  if (!conn) {
    conn = new TmuxControlConnection(
      key,
      bin,
      socketArgs,
      handleConnectionDisconnect,
      handleSessionsSnapshot,
    );
    activeConn = conn;
  }

  const ok = await conn.connect(connectRem);
  if (!ok) {
    if (conn.isClosed()) {
      if (activeConn === conn) activeConn = null;
      recordConnectFailure(key);
    }
    const afterConnectRem = remainingMs();
    if (afterConnectRem !== undefined && afterConnectRem <= 0) {
      return { ok: false, stdout: "", stderr: "tmux control connect timed out", timedOut: true };
    }
    return null;
  }

  const sendRem = remainingMs();
  if (sendRem !== undefined && sendRem <= 0) {
    return { ok: false, stdout: "", stderr: "tmux control command timed out", timedOut: true };
  }
  return conn.sendCommand(line, safeToRetry, sendRem);
}

/**
 * Push-synced liveness hint from `%sessions-changed`:
 *   - `true`  — control client is live and tmux's session list contains `name`
 *   - `false` — control client is live and tmux's session list does NOT contain `name`
 *   - `null`  — control client is not connected / not synced (use normal probe)
 */
export function isControlSessionAlive(sessionName: string): boolean | null {
  const { key } = currentTarget();
  if (!activeConn || activeConn.key !== key) return null;
  return activeConn.isSessionKnownAlive(sessionName);
}

/**
 * Cached `window_activity` (epoch seconds) for `sessionName` from the shared
 * zero-fork control-mode `list-panes -a` snapshot, or `null` when control mode
 * is inactive or the session isn't listed.
 */
export async function getControlSessionWindowActivitySec(sessionName: string): Promise<number | null> {
  const { key } = currentTarget();
  if (!activeConn || activeConn.key !== key || !activeConn.isAlive()) return null;
  return activeConn.getWindowActivitySec(sessionName);
}

/**
 * Subscribe to push notifications when `sessionName` disappears from tmux
 * (`%sessions-changed`) or when the control connection disconnects (server
 * death). Returns an unsubscribe function.
 */
export function subscribeSessionGone(sessionName: string, onGoneOrDisconnect: () => void): () => void {
  // Unique wrapper per subscription so two subscriptions sharing a callback
  // function reference never collide on `disconnectListeners.delete`.
  const wrapped = () => onGoneOrDisconnect();
  let set = sessionGoneListeners.get(sessionName);
  if (!set) {
    set = new Set();
    sessionGoneListeners.set(sessionName, set);
  }
  set.add(wrapped);
  disconnectListeners.add(wrapped);
  return () => {
    const cur = sessionGoneListeners.get(sessionName);
    if (cur) {
      cur.delete(wrapped);
      if (cur.size === 0) sessionGoneListeners.delete(sessionName);
    }
    disconnectListeners.delete(wrapped);
  };
}

// Wire into tmux-resolution.ts without creating a module cycle: toggling
// system <-> bundled tmux immediately closes the stale control client, and
// any driver's `spawnTmuxNewSession` warms the control client for that server.
registerTmuxSourceChangeHook(() => {
  void closeTmuxControlClient({ killControlIfSole: true });
});
registerTmuxServerLiveHook((sessionName) => {
  notifyTmuxServerLive(sessionName);
});

// Expose a lazy teardown hook for `src/test-preload.ts` without forcing the
// preload to import `tmux-control.ts` (which transitively loads `db.ts`).
(globalThis as Record<symbol, (() => Promise<void>) | undefined>)[
  Symbol.for("agetor.closeTmuxControlClient")
] = () => closeTmuxControlClient({ killControlIfSole: true });

/**
 * Close the active control-mode connection (e.g. on shutdown or when switching
 * between system and bundled tmux). Leaves all running user/task sessions
 * intact; when `killControlIfSole` is true (default), removes `_agetor-ctl` if
 * no other sessions remain so tmux's `exit-empty` shuts the idle server down.
 */
export async function closeTmuxControlClient(
  opts: { killControlIfSole?: boolean } = { killControlIfSole: true },
): Promise<void> {
  const conn = activeConn;
  activeConn = null;
  liveServerKey = null;
  backoffKey = null;
  backoffUntil = 0;
  if (conn) {
    await conn.close(opts);
  }
}

/** Synchronous best-effort teardown for `process.on("exit")` handlers — closes
 *  the `-C` client subprocess without touching any running task sessions. */
export function terminateTmuxControlClientSync(): void {
  const conn = activeConn;
  activeConn = null;
  liveServerKey = null;
  if (conn) {
    void conn.close({ killControlIfSole: false });
  }
}

/** Test/diagnostic inspection helper. */
export function __tmuxControlDebugState(): {
  connected: boolean;
  key: string | null;
  liveServerKey: string | null;
  backoffKey: string | null;
  backoffUntil: number;
} {
  return {
    connected: activeConn?.isAlive() ?? false,
    key: activeConn?.key ?? null,
    liveServerKey,
    backoffKey,
    backoffUntil,
  };
}
