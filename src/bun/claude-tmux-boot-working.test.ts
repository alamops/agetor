// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { setupBootDialogsHarness, until } from "./claude-tmux-boot-dialogs-test-util.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * The boot JSONL wait re-arms while the pane shows claude working
 * (`CLAUDE_BOOT_WORKING_MAX_MS` in claude-tmux.ts). Claude Code 2.1.337 writes
 * the session file only after its SessionStart hooks and the first prompt's
 * UserPromptSubmit hooks finish, so slow user-level hooks used to get a
 * healthy session killed at the 30 s boot timeout ("claude session JSONL
 * never appeared … running UserPromptSubmit hook").
 * ────────────────────────────────────────────────────────────────────────── */

const { boot, setBootTimeoutMs, __forTest } = await setupBootDialogsHarness();
const { setBootWorkingMaxMs } = await import("./claude-tmux.ts");

const RULE = "─".repeat(80);
const HEADER = [
  " ▐▛███▛█   Claude Code v2.1.337",
  "▝▜██████▀  Opus 5.5 with high effort · Claude Ultra",
  " ▝▝   ▝▝   ~/.agetor/worktrees/00000000-0000-0000-0000-000000000000",
  "",
].join("\n");

/** The pane of the failed launch (2.1.337), with a synthetic prompt and path. */
const USER_PROMPT_SUBMIT_PANE = [
  HEADER,
  "",
  "❯ Fix the failing build.",
  "",
  "✽ Unraveling… (running UserPromptSubmit hook · 3s)",
  "",
  RULE,
  "❯ ",
  RULE,
  "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
  "  tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and re…",
  "",
].join("\n");

/** Live probe 2026-12-04 (2.1.337, an 8 s SessionStart hook). */
const SESSION_START_PANE = [
  HEADER,
  "❯ say hi",
  "✽ Transfiguring… (running SessionStart hook · 0s)",
  RULE,
  "❯ ",
  RULE,
  "  ⏸ manual mode on · esc to interrupt · ← for agents                             ◉ xhigh · /effort",
  "",
].join("\n");

/** Live probe: the spinner before any hook starts (no parenthetical yet). */
const PLAIN_SPINNER_PANE = [
  HEADER,
  "❯ say hi",
  "✢ Transfiguring…",
  RULE,
  "❯ ",
  RULE,
  "  ⏸ manual mode on · ? for shortcuts · ← for agents                              ◉ xhigh · /effort",
  "",
].join("\n");

/** Live probe: the UserPromptSubmit hook blocked the prompt; claude is idle. */
const BLOCKED_PANE = [
  HEADER,
  "∷ UserPromptSubmit operation blocked by hook:",
  "  [sleep 15; echo 'probe blocked' >&2; exit 2]: probe blocked",
  "  Original prompt: say hi",
  RULE,
  "❯ say hi",
  RULE,
  "  ⏸ manual mode on",
  "",
].join("\n");

/** An idle composer whose transcript merely quotes a hook spinner line. */
const IDLE_PANE = [
  HEADER,
  "⏺ The pane read \"(running SessionStart hook · 2s)\" while it waited.",
  "",
  RULE,
  "❯ ",
  RULE,
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
  "",
].join("\n");

describe.skipIf(AGETOR_WINDOWS_SKIP)("bootPaneProgress", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a running hook is working and named", () => {
    expect(__forTest.bootPaneProgress(USER_PROMPT_SUBMIT_PANE)).toEqual({ working: true, hook: "UserPromptSubmit" });
    expect(__forTest.bootPaneProgress(SESSION_START_PANE)).toEqual({ working: true, hook: "SessionStart" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a bare spinner is working with no hook", () => {
    expect(__forTest.bootPaneProgress(PLAIN_SPINNER_PANE)).toEqual({ working: true, hook: null });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an idle pane is not working, even when its transcript quotes a hook spinner", () => {
    expect(__forTest.bootPaneProgress(BLOCKED_PANE)).toEqual({ working: false, hook: null });
    expect(__forTest.bootPaneProgress(IDLE_PANE)).toEqual({ working: false, hook: null });
    expect(__forTest.bootPaneProgress("")).toEqual({ working: false, hook: null });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot JSONL wait — claude working with no session file yet", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a UserPromptSubmit hook running past the boot window keeps the session, which attaches once the file appears", async () => {
    setBootTimeoutMs(1_000);
    const b = await boot({ dialogs: [{ kind: "raw", text: USER_PROMPT_SUBMIT_PANE }] });
    let settled = false;
    b.done.then(() => { settled = true; }, () => { settled = true; });
    try {
      const note = "claude is still running its UserPromptSubmit hook — waiting for its session file";
      await until(() => b.statuses().includes(note), 10_000, "the still-running status");
      // Two more windows go by with the hook still running: nothing is killed.
      await Bun.sleep(2_500);
      expect(settled).toBe(false);
      expect(b.tmux.state().killed).toBeFalsy();
      expect(b.stderr()).not.toContain("never appeared");
      // Announced once, not once per window.
      expect(b.statuses().filter((s) => s === note)).toHaveLength(1);
      // The hook finishes: claude draws its composer and writes the session file.
      b.tmux.patch({ i: 1, done: true });
      writeFileSync(b.jsonlPath, "");
      await until(() => b.statuses().some((s) => s.includes("ready (jsonl:")), 10_000, "ready status");
      expect(b.fileReady).toEqual([b.sessionId]);
      expect(settled).toBe(false);
    } finally {
      await b.stop();
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pane that stays busy fails at the working cap, with the pane in the error", async () => {
    setBootTimeoutMs(800);
    const prevCap = setBootWorkingMaxMs(1_500);
    const startedAt = Date.now();
    const b = await boot({ dialogs: [{ kind: "raw", text: USER_PROMPT_SUBMIT_PANE }] });
    try {
      await expect(b.done).rejects.toThrow("jsonl-discovery-timeout");
      // One window past the cap at most: 0.8 s re-arms, 1.6 s gives up.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_500);
      const err = b.stderr();
      expect(err).toMatch(/claude is still working but hasn't written its JSONL after \d+s/);
      expect(err).toContain("running UserPromptSubmit hook");
      expect(b.tmux.state().killed).toBe(true);
      expect(b.fileReady).toEqual([]);
    } finally {
      setBootWorkingMaxMs(prevCap);
      await b.stop();
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("an idle pane with no session file still fails at the first window", async () => {
    setBootTimeoutMs(1_000);
    const b = await boot({ dialogs: [{ kind: "raw", text: IDLE_PANE }] });
    try {
      await expect(b.done).rejects.toThrow("jsonl-discovery-timeout");
      expect(b.statuses().some((s) => s.startsWith("claude is still"))).toBe(false);
      expect(b.stderr()).toMatch(/claude is up but hasn't written its JSONL yet after \d+s/);
      expect(b.tmux.state().killed).toBe(true);
    } finally {
      await b.stop();
    }
  }, 30_000);
});
