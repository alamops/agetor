// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { DIRS, REPO_E, setupBootDialogsHarness, until } from "./claude-tmux-boot-dialogs-test-util.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * TT3 — docs/plans/claude-enter-to-confirm-prompts.md (part 3: deferred
 * prompt paste guards and stale-card settlement).
 * ────────────────────────────────────────────────────────────────────────── */

const {
  boot,
  settleLikeTheRoute,
  activeTmuxPromptsForTask,
  answerTmuxPromptInPane,
  setBootTimeoutMs,
  setDeferredPromptTimeoutMs,
} = await setupBootDialogsHarness();

describe.skipIf(AGETOR_WINDOWS_SKIP)("deferred prompt paste (defect 3)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("never pastes, and never says 'delivering prompt anyway', while a startup dialog is on the pane", async () => {
    setDeferredPromptTimeoutMs(700);
    const b = await boot({ dialogs: [REPO_E] }, { autoTrustDirectories: [], deferredPrompt: "a very large prompt", withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "card");
      // Several readiness windows elapse with the dialog still up.
      await new Promise((r) => setTimeout(r, 2_500));
      expect(b.statuses().some((s) => s.includes("delivering prompt anyway"))).toBe(false);
      expect(b.stderr()).not.toContain("paste failed");
      expect(b.tmux.calls().some((c) => c.argv[0] === "paste-buffer" || c.argv[0] === "load-buffer")).toBe(false);
    } finally {
      await b.stop();
    }
  }, 40_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("deferred prompt paste during an auto-confirm (no card ever exists)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the paste waits while the dialog is on the pane being auto-confirmed, then lands exactly once after it", async () => {
    // Short readiness windows, and a dialog that refuses two confirms: the
    // tracker retries for several seconds with NO card registered, so only the
    // "a dialog is on the pane" guard keeps the paste out of it.
    setDeferredPromptTimeoutMs(300);
    setBootTimeoutMs(15_000);
    const b = await boot({ dialogs: [REPO_E], refuseEnters: 2 }, { autoTrustDirectories: DIRS, deferredPrompt: "a very large prompt", withRun: true });
    const pastes = () => b.tmux.calls().filter((c) => c.argv[0] === "paste-buffer");
    try {
      await until(() => b.tmux.state().done, 30_000, "the dialog auto-confirmed");
      expect(activeTmuxPromptsForTask(b.taskId)).toHaveLength(0);
      // The consent confirm is the THIRD bare Enter (after the two refused
      // ones), not the last: the deferred paste's own submit Enter may already
      // have landed by the time this samples the log.
      const confirmedAt = b.tmux.keys().filter((k) => k.k === "Enter" && !k.literal)[2]!.t;
      await until(() => pastes().length === 1, 15_000, "the deferred paste");
      expect(pastes()[0]!.t).toBeGreaterThan(confirmedAt);
      expect(b.statuses().some((s) => s.includes("delivering prompt anyway"))).toBe(false);
    } finally {
      await b.stop();
    }
  }, 60_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("deferred prompt paste lands once the startup card is answered (defect 3)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the prompt waits behind the card through several readiness windows, then is pasted exactly once after the user answers it", async () => {
    setDeferredPromptTimeoutMs(700);
    const b = await boot({ dialogs: [REPO_E] }, { autoTrustDirectories: [], deferredPrompt: "a very large prompt", withRun: true });
    const pastes = () => b.tmux.calls().filter((c) => c.argv[0] === "paste-buffer");
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "card");
      // Three readiness windows pass with the card unanswered: nothing is typed.
      await new Promise((r) => setTimeout(r, 2_200));
      expect(pastes()).toHaveLength(0);
      expect(b.statuses().some((s) => s.includes("delivering prompt anyway"))).toBe(false);

      // The user clicks "Yes, add it" on the card (the route's drive).
      const card = activeTmuxPromptsForTask(b.taskId)[0]!;
      const driven = await answerTmuxPromptInPane(card, { kind: "choice", key: "2" });
      expect(driven.ok).toBe(true);
      settleLikeTheRoute(b.taskId, card, "2", driven.ok ? driven.recarded : undefined);
      expect(b.tmux.state().done).toBe(true);

      // claude's composer is up: the deferred prompt is pasted, after the dialog's Enter.
      await until(() => pastes().length === 1, 15_000, "the deferred paste");
      const dialogEnter = b.tmux.keys().find((k) => k.k === "Enter" && !k.literal)!;
      expect(pastes()[0]!.t).toBeGreaterThan(dialogEnter.t);
      await until(() => b.statuses().some((s) => s.includes("ready (jsonl:")), 15_000, "ready status");
      // Exactly once: no second paste lands while the run settles.
      await new Promise((r) => setTimeout(r, 1_000));
      expect(pastes()).toHaveLength(1);
      expect(b.statuses().some((s) => s.includes("delivering prompt anyway"))).toBe(false);
      expect(b.stderr()).not.toContain("paste failed");
      expect(b.stderr()).not.toContain("never appeared");
      expect(b.fileReady).toEqual([b.sessionId]);
    } finally {
      await b.stop();
    }
  }, 50_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — a card whose dialog went away with nothing in its place", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("is settled once the pane has shown no modal on two polls; a card whose dialog is still there stays", async () => {
    setBootTimeoutMs(15_000);
    const b = await boot({ dialogs: [{ kind: "enter-only" }] }, { autoTrustDirectories: [], withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "card");
      // Still on screen: the card stays across many polls.
      await new Promise((r) => setTimeout(r, 1_200));
      expect(activeTmuxPromptsForTask(b.taskId)).toHaveLength(1);
      // Answered in the terminal: claude moves on to a plain (non-modal) frame,
      // and has not written its session file yet.
      b.tmux.patch({ cfg: { dialogs: [{ kind: "raw", text: " Starting up…\n" }] } });
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 0, 5_000, "the stale card settled");
    } finally {
      await b.stop();
    }
  }, 40_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("deferred prompt paste — a blocking dialog nothing carded or sighted", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the paste keeps waiting while the live pane shows it, then lands once it is gone", async () => {
    // A resumed boot: its consent window ignores a non-consent dialog, and with
    // no run the scraper cards nothing, so only the live guard sees it.
    setDeferredPromptTimeoutMs(300);
    setBootTimeoutMs(15_000);
    const modal = " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n";
    const b = await boot({ dialogs: [{ kind: "raw", text: modal }] }, { deferredPrompt: "a very large prompt", resume: true });
    const pastes = () => b.tmux.calls().filter((c) => c.argv[0] === "paste-buffer");
    try {
      // Several readiness windows elapse with the dialog up.
      await new Promise((r) => setTimeout(r, 2_000));
      expect(b.statuses().some((s) => s.includes("delivering prompt anyway"))).toBe(false);
      expect(b.stderr()).not.toContain("paste failed");
      expect(pastes()).toHaveLength(0);
      b.tmux.patch({ i: 1, done: true }); // the dialog is answered: claude's composer is up
      await until(() => pastes().length === 1, 15_000, "the deferred paste");
    } finally {
      await b.stop();
    }
  }, 40_000);
});
