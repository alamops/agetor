// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DIRS, REPO_E, REPO_F, setupBootDialogsHarness, until } from "./claude-tmux-boot-dialogs-test-util.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * TT3 — docs/plans/claude-enter-to-confirm-prompts.md (part 1: auto-confirm,
 * follow-up dialogs, enter/code/theme screens, session-file readiness).
 * Resume-window and deferred-paste suites live in sibling files so CI can
 * parallelize this ~98 s suite across workers.
 * ────────────────────────────────────────────────────────────────────────── */

const {
  boot,
  activeTmuxPromptsForTask,
  answerTmuxPrompt,
  markTmuxPromptAnswered,
  setBootTimeoutMs,
} = await setupBootDialogsHarness();

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — add-dir auto-confirm (preference on)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("two untrusted repositories: Down+Enter each, ≥500 ms after mount, ≥150 ms apart, a status line per repo, then ready", async () => {
    const b = await boot({ dialogs: [REPO_E, REPO_F] }, { autoTrustDirectories: DIRS });
    try {
      await until(() => b.statuses().some((s) => s.includes("ready (jsonl:")), 25_000, "ready status");
      // The last repository's line lands on the poller's next tick after the file appears.
      await until(() => b.statuses().filter((s) => s.startsWith("auto-confirmed Claude's")).length === 2, 5_000, "both status lines");
      const keys = b.tmux.keys();
      expect(keys.map((k) => k.k)).toEqual(["Down", "Enter", "Down", "Enter"]);
      expect(keys.every((k) => !k.literal)).toBe(true);
      // A clear gap before each Enter. (Keys inside the arm window would have been
      // refused by the stub and turned the footer held: the exact four keys
      // above are what proves none were sent there.)
      expect(keys[1]!.t - keys[0]!.t).toBeGreaterThanOrEqual(130);
      expect(keys[3]!.t - keys[2]!.t).toBeGreaterThanOrEqual(130);
      const lines = b.statuses().filter((s) => s.startsWith("auto-confirmed Claude's"));
      expect(lines).toEqual([
        `auto-confirmed Claude's "Adding a new directory" prompt for repo-e`,
        `auto-confirmed Claude's "Adding a new directory" prompt for repo-f`,
      ]);
      expect(activeTmuxPromptsForTask(b.taskId)).toEqual([]);
      expect(b.stderr()).not.toContain("never appeared");
      expect(b.fileReady).toEqual([b.sessionId]);
    } finally {
      await b.stop();
    }
  }, 40_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("claude ignoring the first Enter (held footer, cursor back on No): retried from the live cursor", async () => {
    const b = await boot({ dialogs: [REPO_E], refuseEnters: 1 }, { autoTrustDirectories: DIRS });
    try {
      await until(() => b.statuses().some((s) => s.includes("ready (jsonl:")), 30_000, "ready status");
      await until(() => b.statuses().some((s) => s.startsWith("auto-confirmed Claude's")), 5_000, "status line");
      const names = b.tmux.keys().map((k) => k.k);
      // 1st attempt: Down, Enter (refused → held, and claude puts the cursor back on
      // "No, exit": live spike 2026-11-17). The retry reads that cursor and walks
      // Down, Enter; it never repeats a bare Enter and never presses Down from Yes.
      expect(names).toEqual(["Down", "Enter", "Down", "Enter"]);
      expect(b.tmux.state().exited).toBeUndefined();
      expect(b.statuses().filter((s) => s.startsWith("auto-confirmed Claude's"))).toHaveLength(1);
    } finally {
      await b.stop();
    }
  }, 45_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a repository not in the spawn's list is carded, never auto-confirmed", async () => {
    const b = await boot({ dialogs: [REPO_E] }, { autoTrustDirectories: [{ name: "other", paths: ["/Users/me/other"] }], withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "a card");
      expect(b.tmux.keys()).toEqual([]);
      const [card] = activeTmuxPromptsForTask(b.taskId);
      expect(card!.choices.map((c) => c.label)).toEqual(["No, exit", "Yes, add it"]);
    } finally {
      await b.stop();
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("preference off (no directories): every dialog is a card, and the second one is NOT suppressed after the first is answered", async () => {
    const b = await boot({ dialogs: [REPO_E, REPO_F] }, { withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "first card");
      expect(b.tmux.keys()).toEqual([]);
      const first = activeTmuxPromptsForTask(b.taskId)[0]!;
      expect(first.paneText).toContain("repo-e");
      // The user answers it: the dialog advances, the fingerprint is stamped as just answered.
      b.tmux.patch({ i: 1, cursor: 0, held: false, mountedAt: Date.now() });
      markTmuxPromptAnswered(b.taskId, first.fingerprint);
      answerTmuxPrompt(first.id, { key: "2" });
      await until(() => activeTmuxPromptsForTask(b.taskId).some((r) => r.paneText.includes("repo-f")), 15_000, "second card");
      expect(b.statuses().filter((s) => s.includes("claude is asking a question on startup"))).toHaveLength(2);
    } finally {
      await b.stop();
    }
  }, 40_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — identical follow-up dialog (defect 2)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("two identical (same-fingerprint) dialogs: the second is carded once the 3 s TTL passes, and the boot window stays open", async () => {
    setBootTimeoutMs(3_000);
    const b = await boot({ dialogs: [{ kind: "chrome" }, { kind: "chrome" }] }, { withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "first card");
      const first = activeTmuxPromptsForTask(b.taskId)[0]!;
      b.tmux.patch({ i: 1, cursor: 0, mountedAt: Date.now() });
      markTmuxPromptAnswered(b.taskId, first.fingerprint);
      answerTmuxPrompt(first.id, { key: "2" });
      // Same fingerprint as the answered one: suppressed for ≤ 3 s, then carded.
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "second card");
      const second = activeTmuxPromptsForTask(b.taskId)[0]!;
      expect(second.fingerprint).toBe(first.fingerprint);
      expect(second.id).not.toBe(first.id);
      // The boot timeout (3 s) elapsed more than once while the user was being asked: the run was not killed.
      expect(b.stderr()).not.toContain("never appeared");
    } finally {
      await b.stop();
    }
  }, 40_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — Enter-only, code and theme screens", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the theme picker of a logged-out boot is a card after two sightings", async () => {
    const b = await boot({ dialogs: [{ kind: "theme" }] }, { withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "theme card");
      const [card] = activeTmuxPromptsForTask(b.taskId);
      expect(card!.choices.map((c) => c.label)).toEqual(["Auto (match terminal)", "Dark mode", "Light mode"]);
      expect(card!.answerKind).toBeUndefined();
    } finally {
      await b.stop();
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("'Press Enter to continue' becomes an enter card only after three stable sightings, with no keys sent", async () => {
    const b = await boot({ dialogs: [{ kind: "enter-only" }] }, { withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "enter card");
      const [card] = activeTmuxPromptsForTask(b.taskId);
      expect(card!.answerKind).toBe("enter");
      expect(card!.choices).toEqual([]);
      expect(card!.unparsable).toBeUndefined();
      expect(b.tmux.keys()).toEqual([]); // never pressed automatically
    } finally {
      await b.stop();
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("the OAuth code prompt becomes a code card", async () => {
    const b = await boot({ dialogs: [{ kind: "paste-code" }] }, { withRun: true });
    try {
      await until(() => activeTmuxPromptsForTask(b.taskId).length === 1, 15_000, "code card");
      const [card] = activeTmuxPromptsForTask(b.taskId);
      expect(card!.answerKind).toBe("code");
      expect(card!.choices).toEqual([]);
      expect(card!.paneText).toContain("Paste code here if prompted >");
      expect(b.tmux.keys()).toEqual([]);
    } finally {
      await b.stop();
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a boot-timeout pane dump masks a code typed after the OAuth prompt", async () => {
    setBootTimeoutMs(1_200);
    // Not a shape the driver cards (a `❯` row is on screen), so the boot is not
    // held open by a question and times out with the pane in the error. The
    // poller masks the pane before matching, and masking drops every row after
    // a typed code up to the next blank line: without the blank row the `❯`
    // row would go with it and the pane would read as a live code prompt, be
    // carded, and hold the boot open whenever the card lands inside the window.
    const text = " Paste code here if prompted > abc123-synthetic-code#xyz\n\n ❯ \n";
    const b = await boot({ dialogs: [{ kind: "raw", text }] }, { withRun: true });
    try {
      await expect(b.done).rejects.toThrow("jsonl-discovery-timeout");
      expect(b.statuses().some((l) => l.includes("asking a question on startup"))).toBe(false);
      expect(activeTmuxPromptsForTask(b.taskId)).toEqual([]);
      const dump = b.stderr();
      expect(dump).toContain("--- tmux pane ---");
      expect(dump).toContain("Paste code here if prompted > ••••");
      expect(dump).not.toContain("abc123-synthetic-code");
    } finally {
      await b.stop();
    }
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot poller — session file readiness (defect 4)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("onSessionFileReady fires once when the file appears, never on a boot timeout", async () => {
    setBootTimeoutMs(1_200);
    const never = await boot({ dialogs: [{ kind: "enter-only" }] });
    try {
      await expect(never.done).rejects.toThrow("jsonl-discovery-timeout");
      expect(never.fileReady).toEqual([]);
      expect(existsSync(never.jsonlPath)).toBe(false);
    } finally {
      await never.stop();
    }
    setBootTimeoutMs(null);
    const ok = await boot({ dialogs: [] });
    try {
      await until(() => ok.statuses().some((s) => s.includes("ready (jsonl:")), 15_000, "ready");
      expect(ok.fileReady).toEqual([ok.sessionId]);
    } finally {
      await ok.stop();
    }
  }, 40_000);
});
