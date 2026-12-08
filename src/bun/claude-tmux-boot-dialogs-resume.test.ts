// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { DIRS, REPO_E, REPO_F, setupBootDialogsHarness, until } from "./claude-tmux-boot-dialogs-test-util.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * TT3 — docs/plans/claude-enter-to-confirm-prompts.md (part 2: resume-window
 * consent handling, auto-confirm give-up, and respawn timeout race).
 * ────────────────────────────────────────────────────────────────────────── */

const {
  boot,
  settleLikeTheRoute,
  activeTmuxPromptsForTask,
  answerTmuxPromptInPane,
  setBootTimeoutMs,
  __forTest,
} = await setupBootDialogsHarness();

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — resume consent window", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a --resume launch (session file already there) still auto-confirms the re-asked add-dir dialogs, without carding them", async () => {
    const b = await boot({ dialogs: [REPO_E, REPO_F] }, { autoTrustDirectories: DIRS, resume: true, withRun: true });
    try {
      await until(() => b.tmux.state().done === true, 30_000, "both dialogs accepted");
      expect(b.tmux.keys().map((k) => k.k)).toEqual(["Down", "Enter", "Down", "Enter"]);
      expect(activeTmuxPromptsForTask(b.taskId)).toEqual([]);
      await until(
        () => b.statuses().filter((s) => s.startsWith("auto-confirmed Claude's")).length === 2,
        10_000,
        "two status lines",
      );
      // The session file existed at spawn, so the stamp fired at once.
      expect(b.fileReady).toEqual([b.sessionId]);
    } finally {
      await b.stop();
    }
  }, 50_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — resume window waits behind a pending card", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a card still awaiting the user past the boot timeout keeps the window open, so a later add-dir dialog is still auto-confirmed", async () => {
    // After a harness-stack account swap claude re-asks workspace trust on
    // resume; that dialog is carded and the user may take longer than the boot
    // timeout. The add-dir dialogs queued behind it must still be handled.
    setBootTimeoutMs(2_500);
    const trust = [
      " Quick safety check: Is this a project you created or one you trust?",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      " Enter to confirm · Esc to cancel",
    ].join("\n");
    const b = await boot({ dialogs: [{ kind: "raw", text: trust }] }, { autoTrustDirectories: DIRS, resume: true, withRun: true });
    try {
      // The runtime scraper cards the trust dialog; it stays pending well past
      // the 2.5 s window timeout while the user decides.
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "the trust card");
      await new Promise((r) => setTimeout(r, 4_000));
      expect(activeTmuxPromptsForTask(b.taskId)).toHaveLength(1);
      // The user answers; claude moves on to the re-asked add-dir dialog.
      b.tmux.patch({ cfg: { dialogs: [REPO_E] }, i: 0, cursor: 0, held: false, mountedAt: Date.now() });
      await until(() => b.tmux.state().done === true, 15_000, "the add-dir dialog accepted");
      expect(b.tmux.keys().map((k) => k.k)).toEqual(["Down", "Enter"]);
    } finally {
      await b.stop();
    }
  }, 40_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — resume window never acts on a quoted dialog", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a resumed pane whose transcript quotes the trust-folder and bypass dialogs above the idle composer gets no keys", async () => {
    // The old transcript of a resumed session can contain a pasted/quoted
    // consent dialog. The bypass / trust-folder matchers are not bottom
    // anchored, so without `addDirOnly` the tracker would type Down/Enter into
    // the live composer (Up+Enter can replay the previous prompt).
    const text = [
      " > what did the trust prompt say?",
      " Quick safety check: Is this a project you created or one you trust?",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      " Enter to confirm · Esc to cancel",
      " WARNING: Claude Code running in Bypass Permissions mode",
      " ❯ 1. No, exit",
      "   2. Yes, I accept",
      "",
      "────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");
    const b = await boot({ dialogs: [{ kind: "raw", text }] }, { resume: true, withRun: true, autoTrustDirectories: DIRS });
    try {
      // Several poll periods (350 ms each): the tracker needs two sightings and
      // 500 ms before it would first press a key.
      await new Promise((r) => setTimeout(r, 2_500));
      expect(b.tmux.keys()).toEqual([]);
      expect(b.statuses().filter((s) => s.startsWith("auto-confirmed"))).toEqual([]);
    } finally {
      await b.stop();
    }
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — auto-confirm gives up and hands the dialog to a card", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("claude refusing every confirm: 4 attempts, one 'answer it in the terminal' line, then a card the user answers and the boot proceeds", async () => {
    const b = await boot({ dialogs: [REPO_E], refuseEnters: 99 }, { autoTrustDirectories: DIRS, withRun: true });
    const enters = () => b.tmux.keys().filter((k) => k.k === "Enter").length;
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 40_000, "the give-up card");
      expect(enters()).toBe(4);
      expect(b.statuses().filter((s) => s.includes("could not be confirmed after 4 attempts"))).toEqual([
        "claude startup dialog could not be confirmed after 4 attempts (add-dir:repo-e) — answer it in the terminal",
      ]);
      expect(b.statuses().some((s) => s.startsWith("auto-confirmed Claude's"))).toBe(false);
      expect(b.tmux.state().exited).toBeUndefined();
      const card = activeTmuxPromptsForTask(b.taskId)[0]!;
      expect(card.choices.map((c) => c.label)).toEqual(["No, exit", "Yes, add it"]);

      // The poller stopped typing: the card is now the only way through, and the
      // boot (3 s timeout) stays open while it waits.
      await new Promise((r) => setTimeout(r, 4_000));
      expect(enters()).toBe(4);
      expect(b.stderr()).not.toContain("never appeared");
      expect(activeTmuxPromptsForTask(b.taskId).map((r) => r.id)).toEqual([card.id]);

      // claude takes the user's click.
      b.tmux.patch({ refuse: 0 });
      const driven = await answerTmuxPromptInPane(card, { kind: "choice", key: "2" });
      expect(driven.ok).toBe(true);
      settleLikeTheRoute(b.taskId, card, "2", driven.ok ? driven.recarded : undefined);
      await until(() => b.statuses().some((s) => s.includes("ready (jsonl:")), 15_000, "ready status");
      expect(b.tmux.state().done).toBe(true);
      expect(b.fileReady).toEqual([b.sessionId]);
      // The dialog the user confirmed is never reported as auto-confirmed.
      expect(b.statuses().some((s) => s.startsWith("auto-confirmed Claude's"))).toBe(false);
    } finally {
      await b.stop();
    }
  }, 70_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot timeout while a respawn is between its pre-kill and taking the session over", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the expired boot kills nothing by the shared tmux name and leaves the entry alone", async () => {
    setBootTimeoutMs(800);
    const b = await boot({ dialogs: [{ kind: "raw", text: " Starting up…\n" }] });
    const release = __forTest.holdSpawnInFlight(b.taskId);
    try {
      const spawnedAt = b.tmux.calls().find((c) => c.argv[0] === "new-session")!.t;
      await expect(b.done).rejects.toThrow("jsonl-discovery-timeout");
      expect(b.tmux.calls().filter((c) => c.argv[0] === "kill-session" && c.t >= spawnedAt)).toEqual([]);
      expect(b.stderr()).not.toContain("JSONL never appeared");
    } finally {
      release();
      await b.stop();
    }
  }, 30_000);
});
