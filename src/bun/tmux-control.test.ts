// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  CONTROL_MAX_COMMAND_BYTES,
  CONTROL_SESSION_NAME,
  TmuxControlParser,
  __tmuxControlDebugState,
  closeTmuxControlClient,
  formatTmuxControlCommand,
  getControlSessionWindowActivitySec,
  isControlModeEligible,
  isControlSessionAlive,
  notifyTmuxServerLive,
  quoteTmuxArg,
  runViaTmuxControlClient,
  subscribeSessionGone,
  type TmuxControlEvent,
} from "./tmux-control.ts";
import { parseAllSessionActivities } from "./claude-tmux.ts";

describe.skipIf(AGETOR_WINDOWS_SKIP)("quoteTmuxArg & formatTmuxControlCommand", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("quotes tricky characters safely and rejects newlines / NUL", () => {
    expect(quoteTmuxArg("has-session")).toBe("has-session");
    expect(quoteTmuxArg("=agetor-1234")).toBe("=agetor-1234");
    expect(quoteTmuxArg("")).toBe('""');
    expect(quoteTmuxArg("a b")).toBe("'a b'");
    expect(quoteTmuxArg("#{session_name}\t#{pane_pid}")).toBe("'#{session_name}\t#{pane_pid}'");
    expect(quoteTmuxArg("'")).toBe("\\'");
    expect(quoteTmuxArg("''")).toBe("\\'\\'");
    expect(quoteTmuxArg("it's")).toBe("'it'\\''s'");
    expect(quoteTmuxArg("'abc")).toBe("\\''abc'");
    expect(quoteTmuxArg("abc'")).toBe("'abc'\\'");
    expect(quoteTmuxArg("line1\nline2")).toBeNull();
    expect(quoteTmuxArg("line1\rline2")).toBeNull();
    expect(quoteTmuxArg("has\0nul")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("rejects disallowed subcommands, command-chain separators, trailing escaped semicolons, and oversized lines", () => {
    expect(formatTmuxControlCommand([])).toBeNull();
    expect(formatTmuxControlCommand(["new-session", "-d", "-s", "x"])).toBeNull();
    expect(formatTmuxControlCommand(["load-buffer", "-b", "b1", "-"])).toBeNull();
    expect(formatTmuxControlCommand(["attach-session", "-t", "x"])).toBeNull();
    expect(formatTmuxControlCommand(["kill-server"])).toBeNull();
    expect(formatTmuxControlCommand(["if-shell", "-F", "#{==:1,1}", "kill-session"])).toBeNull();
    expect(formatTmuxControlCommand(["has-session", "-t", "=a", ";", "list-sessions"])).toBeNull();
    expect(formatTmuxControlCommand(["has-session", "-t", "=a", "\\;", "list-sessions"])).toBeNull();
    // `escapeTypedTrailingSemicolon` produces `foo\;` for argv parser; must stay on one-shot path.
    expect(formatTmuxControlCommand(["send-keys", "-t", "s", "-l", "--", "foo\\;"])).toBeNull();
    expect(formatTmuxControlCommand(["send-keys", "-t", "s", "-l", "--", "foo;bar"])).toBe("send-keys -t s -l -- 'foo;bar'");
    expect(formatTmuxControlCommand(["has-session", "-t", "=agetor-1"])).toBe("has-session -t =agetor-1");
    expect(formatTmuxControlCommand(["send-keys", "-t", "x", "a".repeat(CONTROL_MAX_COMMAND_BYTES + 1)])).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TmuxControlParser", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("parses chunked %begin/%end/%error, preserves flags, ignores fake %end inside body, and emits push events", () => {
    const events: TmuxControlEvent[] = [];
    const parser = new TmuxControlParser((ev) => events.push(ev));

    const wire = [
      // Startup command (flags === 0)
      "%begin 1700000000 1 0",
      "%end 1700000000 1 0",
      "%window-add @0",
      "%sessions-changed",
      // Control command (flags === 1) whose pane body contains literal `%end` / `%error`
      "%begin 1700000001 2 1",
      "line one",
      "%end 9999999999 999 1",
      "%error fake",
      "line two",
      "%end 1700000001 2 1",
      // Control command error
      "%begin 1700000002 3 1",
      "can't find session: nope",
      "%error 1700000002 3 1",
      "%unlinked-window-close @1",
      "%sessions-changed",
      "%exit server exited",
      "",
    ].join("\n");

    // Feed in tiny arbitrary chunks to verify cross-chunk buffering
    for (let i = 0; i < wire.length; i += 7) {
      parser.feed(wire.slice(i, i + 7));
    }

    expect(events).toEqual([
      { type: "response", flags: 0, ok: true, stdout: "", stderr: "" },
      { type: "sessions-changed" },
      {
        type: "response",
        flags: 1,
        ok: true,
        stdout: "line one\n%end 9999999999 999 1\n%error fake\nline two",
        stderr: "",
      },
      {
        type: "response",
        flags: 1,
        ok: false,
        stdout: "",
        stderr: "can't find session: nope",
      },
      { type: "window-closed", windowId: "@1" },
      { type: "sessions-changed" },
      { type: "exit", reason: "server exited" },
    ]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("isControlModeEligible", () => {
  const prevFlag = process.env.AGETOR_TMUX_CONTROL_MODE;
  const tmpDirs: string[] = [];

  afterEach(() => {
    if (prevFlag === undefined) delete process.env.AGETOR_TMUX_CONTROL_MODE;
    else process.env.AGETOR_TMUX_CONTROL_MODE = prevFlag;
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("rejects fake shebang scripts and non-tmux binaries, and honors env override", () => {
    delete process.env.AGETOR_TMUX_CONTROL_MODE;
    expect(isControlModeEligible("/bin/echo")).toBe(false);

    const dir = mkdtempSync(path.join(tmpdir(), "agetor-tmux-ctl-"));
    tmpDirs.push(dir);
    const fakeTmux = path.join(dir, "tmux");
    writeFileSync(fakeTmux, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeTmux, 0o755);
    expect(isControlModeEligible(fakeTmux)).toBe(false);

    process.env.AGETOR_TMUX_CONTROL_MODE = "1";
    expect(isControlModeEligible(fakeTmux)).toBe(true);

    process.env.AGETOR_TMUX_CONTROL_MODE = "0";
    expect(isControlModeEligible(fakeTmux)).toBe(false);
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("records backoff on failed handshake even after teardown clears activeConn, and notifyTmuxServerLive does not reset backoff", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-tmux-backoff-"));
    tmpDirs.push(dir);
    const badTmux = path.join(dir, "tmux");
    writeFileSync(badTmux, "#!/bin/sh\nexit 1\n");
    chmodSync(badTmux, 0o755);

    const prevBin = process.env.AGETOR_TMUX_BIN;
    const prevSock = process.env.AGETOR_TMUX_SOCKET;
    try {
      process.env.AGETOR_TMUX_BIN = badTmux;
      process.env.AGETOR_TMUX_SOCKET = `agetor-backoff-${randomUUID().slice(0, 8)}`;
      process.env.AGETOR_TMUX_CONTROL_MODE = "1";
      await closeTmuxControlClient({ killControlIfSole: false });

      notifyTmuxServerLive();
      const backoffDeadline = Date.now() + 2_000;
      while (!__tmuxControlDebugState().backoffKey && Date.now() < backoffDeadline) {
        await Bun.sleep(20);
      }
      const afterFail = __tmuxControlDebugState();
      expect(afterFail.connected).toBe(false);
      expect(afterFail.backoffKey).toContain(badTmux);
      expect(afterFail.backoffUntil).toBeGreaterThan(Date.now());

      const prevUntil = afterFail.backoffUntil;
      notifyTmuxServerLive();
      const afterNotify = __tmuxControlDebugState();
      expect(afterNotify.backoffKey).toBe(afterFail.backoffKey);
      expect(afterNotify.backoffUntil).toBe(prevUntil);
    } finally {
      await closeTmuxControlClient({ killControlIfSole: false });
      if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
      else process.env.AGETOR_TMUX_BIN = prevBin;
      if (prevSock === undefined) delete process.env.AGETOR_TMUX_SOCKET;
      else process.env.AGETOR_TMUX_SOCKET = prevSock;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseAllSessionActivities filters internal control session", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("excludes _agetor-ctl from activity map", () => {
    const out = `${CONTROL_SESSION_NAME}\t1:1700000100\nagetor-abc\t0:1700000200\n`;
    const map = parseAllSessionActivities(out);
    expect(map.has(CONTROL_SESSION_NAME)).toBe(false);
    expect(map.get("agetor-abc")).toEqual({ attached: false, activityAt: 1700000200 * 1000 });
  });
});

// Real-tmux integration test on an isolated private socket (skipped if tmux is absent).
const REAL_TMUX = Bun.which("tmux");

describe.skipIf(AGETOR_WINDOWS_SKIP)("real tmux -C integration", () => {
  const prevSock = process.env.AGETOR_TMUX_SOCKET;
  const prevBin = process.env.AGETOR_TMUX_BIN;
  const prevFlag = process.env.AGETOR_TMUX_CONTROL_MODE;
  const prevLcAll = process.env.LC_ALL;
  let privateSocket: string | null = null;

  afterEach(async () => {
    await closeTmuxControlClient({ killControlIfSole: true });
    if (REAL_TMUX && privateSocket) {
      Bun.spawnSync([REAL_TMUX, "-L", privateSocket, "kill-server"], { stdout: "ignore", stderr: "ignore" });
    }
    privateSocket = null;
    if (prevLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prevLcAll;
    if (prevSock === undefined) delete process.env.AGETOR_TMUX_SOCKET;
    else process.env.AGETOR_TMUX_SOCKET = prevSock;
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
    if (prevFlag === undefined) delete process.env.AGETOR_TMUX_CONTROL_MODE;
    else process.env.AGETOR_TMUX_CONTROL_MODE = prevFlag;
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("executes commands over a single persistent -C pipe, tracks window_activity, pushes session-gone, and cleans up _agetor-ctl", async () => {
    if (!REAL_TMUX) return;
    // Verify we can actually connect to a tmux socket in this environment
    // (the macOS sandbox denies unix socket connect under /tmp/tmux-<uid>).
    privateSocket = `agetor-ctl-test-${randomUUID().slice(0, 8)}`;
    const probe = Bun.spawnSync([REAL_TMUX, "-L", privateSocket, "new-session", "-d", "-s", "agetor-smoke", "/bin/sh", "-c", "printf '\\033[32mhello-ctl\\033[0m\\n'; sleep 30"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (probe.exitCode !== 0) {
      const stderr = probe.stderr.toString("utf8").trim();
      // Sandboxed test run without unix-socket access — skip live integration cleanly;
      // any other setup failure must fail the test rather than silently passing.
      if (/operation not permitted|permission denied/i.test(stderr)) {
        return;
      }
      throw new Error(`tmux setup probe failed (exit ${probe.exitCode}): ${stderr}`);
    }

    process.env.AGETOR_TMUX_SOCKET = privateSocket;
    process.env.AGETOR_TMUX_BIN = REAL_TMUX;
    delete process.env.AGETOR_TMUX_CONTROL_MODE;
    // With no UTF-8 locale (a shell without LANG) tmux's `show-buffer` prints a tab as `_`;
    // `capture-pane`, which the drivers read, is the same either way.
    process.env.LC_ALL = "en_US.UTF-8";

    // Without live server hint, runViaTmuxControlClient does not auto-start a server.
    expect(await runViaTmuxControlClient(["has-session", "-t", "=agetor-smoke"])).toBeNull();

    // Inform control manager the server is live and run commands over the pipe.
    notifyTmuxServerLive("agetor-smoke");
    const hasAlive = await runViaTmuxControlClient(["has-session", "-t", "=agetor-smoke"]);
    expect(hasAlive).toEqual({ ok: true, stdout: "", stderr: "" });
    expect(__tmuxControlDebugState().connected).toBe(true);

    // Nonexistent session maps `%error` to `{ ok: false, stderr }`.
    const hasMissing = await runViaTmuxControlClient(["has-session", "-t", "=agetor-nope"]);
    expect(hasMissing?.ok).toBe(false);
    expect(hasMissing?.stderr.toLowerCase()).toContain("find session");

    // `capture-pane -p` and `-p -e` preserve plain & ANSI output identically.
    await Bun.sleep(150);
    const plain = await runViaTmuxControlClient(["capture-pane", "-p", "-t", "agetor-smoke"]);
    expect(plain?.ok).toBe(true);
    expect(plain?.stdout).toContain("hello-ctl");

    const styled = await runViaTmuxControlClient(["capture-pane", "-p", "-e", "-t", "agetor-smoke"]);
    expect(styled?.ok).toBe(true);
    expect(styled?.stdout).toContain("\x1b[32mhello-ctl");

    // Round-trip tricky quoting over control mode via set-buffer / show-buffer.
    const tricky = "it's a \"test\" $HOME #{session_name} ; \\\\ \t end";
    const setBuf = await runViaTmuxControlClient(["set-buffer", "-b", "ctl-q", "--", tricky]);
    expect(setBuf?.ok).toBe(true);
    const showBuf = await runViaTmuxControlClient(["show-buffer", "-b", "ctl-q"]);
    expect(showBuf).toEqual({ ok: true, stdout: tricky, stderr: "" });
    await runViaTmuxControlClient(["delete-buffer", "-b", "ctl-q"]);

    // `window_activity` snapshot works over control mode.
    const act = await getControlSessionWindowActivitySec("agetor-smoke");
    expect(typeof act).toBe("number");
    expect(act!).toBeGreaterThan(1_000_000_000);

    // Push-driven `subscribeSessionGone` fires immediately when session is killed.
    let goneCount = 0;
    const unsub = subscribeSessionGone("agetor-smoke", () => { goneCount++; });
    // Wait briefly so initial liveSessions snapshot has populated.
    await Bun.sleep(100);
    expect(isControlSessionAlive("agetor-smoke")).toBe(true);

    const killed = await runViaTmuxControlClient(["kill-session", "-t", "=agetor-smoke"]);
    expect(killed?.ok).toBe(true);

    const deadline = Date.now() + 2_000;
    while (goneCount === 0 && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    unsub();
    expect(goneCount).toBeGreaterThanOrEqual(1);
    expect(isControlSessionAlive("agetor-smoke")).toBe(false);

    // Closing control client when `_agetor-ctl` is the sole session kills it so
    // tmux's `exit-empty` shuts down the idle server cleanly.
    await closeTmuxControlClient({ killControlIfSole: true });
    await Bun.sleep(100);
    const afterClose = Bun.spawnSync([REAL_TMUX, "-L", privateSocket, "list-sessions"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(afterClose.exitCode).not.toBe(0);
  });
});
