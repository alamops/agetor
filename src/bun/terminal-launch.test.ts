import { describe, test, expect } from "bun:test";
import {
  awaitTerminalLaunch,
  linuxTerminalArgv,
  linuxTerminalScript,
  terminalLaunchErrorMessage,
  TERMINAL_LAUNCH_WAIT_MS,
  type TerminalLaunchChild,
} from "./terminal-launch.ts";

// The wait contract of the Terminal.app launch (the harness
// open-terminal route). The headline case is the slow launch: osascript
// blocked on macOS's one-time Automation consent prompt must be left running
// (the window opens once the user allows it), never killed at the ceiling.

/** A fake osascript child whose exit the test controls. Any attempt to kill
 *  it fails the test: the module must never signal the child. */
function fakeChild(stderrText = "") {
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { finish = resolve; });
  const child: TerminalLaunchChild & { kill: () => never } = {
    exited,
    stderr: new Response(stderrText).body!,
    kill: () => { throw new Error("the launch child must never be killed"); },
  };
  return { child, finish };
}

test("awaitTerminalLaunch — exit 0 within the ceiling is ok and logs nothing", async () => {
  const { child, finish } = fakeChild();
  const warnings: string[] = [];
  finish(0);
  const out = await awaitTerminalLaunch(child, { label: "testing", waitMs: 1000, warn: (m) => warnings.push(m) });
  expect(out).toEqual({ kind: "ok" });
  expect(warnings).toEqual([]);
});

test("awaitTerminalLaunch — a non-zero exit within the ceiling fails with osascript's stderr (Automation denied)", async () => {
  const { child, finish } = fakeChild("execution error: Not authorized to send Apple events to Terminal. (-1743)\n");
  const warnings: string[] = [];
  finish(1);
  const out = await awaitTerminalLaunch(child, { label: "opening a terminal", waitMs: 1000, warn: (m) => warnings.push(m) });
  expect(out).toEqual({
    kind: "failed",
    code: 1,
    detail: "execution error: Not authorized to send Apple events to Terminal. (-1743)",
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("osascript exited 1 while opening a terminal");
  expect(terminalLaunchErrorMessage(out as { code: number; detail: string }, "darwin")).toBe(
    "Couldn't open Terminal (osascript exited 1). execution error: Not authorized to send Apple events to Terminal. (-1743) Check System Settings → Privacy & Security → Automation.",
  );
});

test("awaitTerminalLaunch — still running at the ceiling is pending and the child is NOT killed (first-use consent prompt)", async () => {
  const { child, finish } = fakeChild();
  const warnings: string[] = [];
  // The fake's kill() throws, so any kill attempt would reject this await.
  const out = await awaitTerminalLaunch(child, { label: "attaching", waitMs: 20, warn: (m) => warnings.push(m) });
  expect(out).toEqual({ kind: "pending" });
  // The user answers the consent prompt after the route already replied: the
  // launch completes normally and nothing is logged.
  finish(0);
  await Bun.sleep(10);
  expect(warnings).toEqual([]);
});

test("awaitTerminalLaunch — a late non-zero exit after the ceiling is logged, with stderr", async () => {
  const { child, finish } = fakeChild("not authorized (-1743)");
  const warnings: string[] = [];
  const out = await awaitTerminalLaunch(child, { label: "opening a terminal for \"agetor-x\"", waitMs: 20, warn: (m) => warnings.push(m) });
  expect(out).toEqual({ kind: "pending" });
  expect(warnings).toEqual([]);
  finish(1);
  await Bun.sleep(10);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("osascript exited 1 after 20ms while opening a terminal for \"agetor-x\": not authorized (-1743)");
});

test("TERMINAL_LAUNCH_WAIT_MS keeps the 5 s ceiling the routes have always used", () => {
  expect(TERMINAL_LAUNCH_WAIT_MS).toBe(5000);
});

// Linux: which terminal opens the harness shell, and with which arguments (docs/architecture/linux.md).
describe("linuxTerminalArgv", () => {
  const only = (...names: string[]) => (bin: string) => (names.includes(bin) ? `/usr/bin/${bin}` : null);
  const script = linuxTerminalScript("CLAUDE_CONFIG_DIR='/x' claude");

  test("the script runs the command, then leaves the user's shell at a prompt", () => {
    expect(script).toBe(`CLAUDE_CONFIG_DIR='/x' claude; exec "\${SHELL:-/bin/sh}" -i`);
  });

  test("prefers the desktop's default terminal (x-terminal-emulator)", () => {
    expect(linuxTerminalArgv("claude", { which: only("xterm", "x-terminal-emulator"), env: {} })).toEqual([
      "/usr/bin/x-terminal-emulator", "-e", "/bin/sh", "-c", linuxTerminalScript("claude"),
    ]);
  });

  test("each known terminal gets its own way to run a command", () => {
    expect(linuxTerminalArgv("claude", { which: only("gnome-terminal"), env: {} })?.slice(0, 3)).toEqual([
      "/usr/bin/gnome-terminal", "--", "/bin/sh",
    ]);
    expect(linuxTerminalArgv("claude", { which: only("xfce4-terminal"), env: {} })?.slice(0, 3)).toEqual([
      "/usr/bin/xfce4-terminal", "-x", "/bin/sh",
    ]);
    expect(linuxTerminalArgv("claude", { which: only("kitty"), env: {} })?.slice(0, 2)).toEqual(["/usr/bin/kitty", "/bin/sh"]);
    expect(linuxTerminalArgv("claude", { which: only("wezterm"), env: {} })?.slice(0, 4)).toEqual([
      "/usr/bin/wezterm", "start", "--", "/bin/sh",
    ]);
  });

  test("$TERMINAL wins, with its known arguments or the -e convention", () => {
    expect(linuxTerminalArgv("claude", { which: only("x-terminal-emulator", "kitty"), env: { TERMINAL: "kitty" } })?.slice(0, 2))
      .toEqual(["/usr/bin/kitty", "/bin/sh"]);
    expect(linuxTerminalArgv("claude", { which: only("x-terminal-emulator", "st"), env: { TERMINAL: "st" } })?.slice(0, 3))
      .toEqual(["/usr/bin/st", "-e", "/bin/sh"]);
  });

  test("a $TERMINAL that is not installed falls back to the list", () => {
    expect(linuxTerminalArgv("claude", { which: only("xterm"), env: { TERMINAL: "nope" } })?.[0]).toBe("/usr/bin/xterm");
  });

  test("no terminal installed is null", () => {
    expect(linuxTerminalArgv("claude", { which: () => null, env: {} })).toBeNull();
  });

  test("the error text off macOS names no osascript or Automation setting", () => {
    expect(terminalLaunchErrorMessage({ code: 1, detail: "boom" }, "linux")).toBe(
      "Couldn't open a terminal window (the terminal exited 1). boom",
    );
  });
});
