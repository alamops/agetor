// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import — mirrors
// orchestrator.test.ts's own preamble. Must run before any dynamic import of
// db.ts/orchestrator.ts/claude-tmux.ts below.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-paste-withheld-"));
// Drive claude's INITIAL spawn through the in-process fake (agents.ts) so
// `startTask` doesn't need a real tmux server / claude binary to get a task
// into "running" with an active run — mirrors orchestrator.test.ts. This does
// NOT affect `sendTurn`/`pasteFollowUp`/`sendSlashCommand`/`cycleToMode`
// (claude-tmux.ts's own follow-up/mirror paths), which always run for real
// against whatever SessionState is installed — that's the surface this file
// actually exercises.
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_TMUX_BIN = "/bin/echo"; // has-session / send-keys probes all exit 0
process.env.AGETOR_CLAUDE_ARGS = "";
// Dedicated port for the one test in this file that starts a real HTTP
// server (nav end-to-end) — distinct from every other server*.test.ts file's
// port so a full `bun test` run never fights over a bind.
process.env.AGETOR_API_PORT = "4427";

/** Poll `check` until it returns true or `timeoutMs` elapses. Used instead of
 *  fixed sleeps for every async settle in this file (paste-withhold chains,
 *  run-status transitions) so re-runs under CI load don't flake on a sleep
 *  that was tuned for a quiet machine. */
async function waitFor(check: () => boolean, timeoutMs = 5000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("waitFor: timed out waiting for condition");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

function freshJsonl(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-paste-withheld-session-"));
  const jsonlPath = path.join(dir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");
  return jsonlPath;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * 5 — nav end-to-end: POST /tmux-prompts/:id/answer drives the recorded
 * arrow-key sequence exactly the way the route calls dismissTmuxPrompt.
 * ────────────────────────────────────────────────────────────────────────── */

/** Recording variant of a fake tmux bin — same recipe as
 *  claude-tmux-local-command.test.ts's own helper (duplicated here per this
 *  task's "no cross-test-file imports" convention). Appends one
 *  `{ ms, argv, stdin }` JSON line per invocation. `stdin` is captured
 *  best-effort (empty string on any read failure) — `load-buffer -` reads the
 *  pasted text from stdin, so recording it lets a test assert on the EXACT
 *  text that went into the buffer (e.g. a bare `/model` vs. `/model
 *  claude-opus-5`), not just the argv shape. Reading fd 0 synchronously is
 *  safe even for calls where the real caller passed `stdin: "ignore"`
 *  (`Bun.spawnSync` maps that to `/dev/null`, which reads as immediate EOF). */
function withRecordingTmuxBin<T>(fn: (logPath: string) => Promise<T>, pane = ""): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-tmux-rec-"));
  const binPath = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  writeFileSync(
    binPath,
    `#!${process.execPath}\n` +
      `import { appendFileSync, readFileSync } from "node:fs";\n` +
      `let stdin = ""; try { stdin = readFileSync(0, "utf8"); } catch {}\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ ms: Date.now(), argv: process.argv.slice(2), stdin }) + "\\n");\n` +
      // The card drive re-reads the pane before every key: serve one.
      `if (process.argv.includes("capture-pane")) process.stdout.write(${JSON.stringify(pane)});\n`,
  );
  chmodSync(binPath, 0o755);
  const prevBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = binPath;
  return fn(logPath).finally(() => {
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  });
}

function readTmuxLog(logPath: string): Array<{ ms: number; argv: string[]; stdin: string }> {
  let raw: string;
  try {
    raw = readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((entry) => {
    // Every tmux spawn leads with tmuxSocketArgs() (["-L", <name>]) under
    // `bun test` — strip that pair so send-keys assertions don't have to
    // know about socket isolation.
    const [a, , ...rest] = entry.argv;
    return a === "-L" ? { ...entry, argv: rest } : entry;
  });
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("nav end-to-end via POST /tmux-prompts/:id/answer", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("nav:'horizontal' choices send Right,Right,Enter", async () => {
    // The real slider pane: the drive re-reads it, so the card must be the one
    // the matcher produces for it (cursor on `xhigh`, two stops left of `ultracode`).
    const SLIDER = [
      "   Effort",
      "",
      "                             Faster                                                 Smarter",
      "                             ──────────────────────────────▲────────────┆──────────────────",
      "                             low     medium     high     xhigh      max       ultracode",
      "                                                                          xhigh + workflows",
      "",
      "   ←/→ to adjust · Enter to confirm · Esc to cancel",
    ].join("\n");
    await withRecordingTmuxBin(async (logPath) => {
      const { startApiServer, API_TOKEN } = await import("./server.ts");
      const claudeTmux = await import("./claude-tmux.ts");
      const { registerTmuxPrompt } = await import("./interactions.ts");

      const server = startApiServer() as unknown as { stop: () => void };
      const taskId = randomUUID();
      claudeTmux.__forTest.installSession(taskId, freshJsonl());

      try {
        const slider = claudeTmux.__forTest.matchSliderModal(SLIDER)!;
        expect(slider.nav).toBe("horizontal");
        const { req } = registerTmuxPrompt({
          taskId,
          runId: "r-nav-h",
          paneText: slider.paneText,
          choices: slider.choices,
          cursorIndex: slider.cursorIndex,
          nav: "horizontal",
          fingerprint: slider.fingerprint,
          identity: claudeTmux.__forTest.identityOf(slider),
        });
        // Two stops to the right of the cursor → two Right presses before Enter.
        const target = slider.choices[slider.cursorIndex! + 2]!;

        const res = await fetch(`http://127.0.0.1:4427/tmux-prompts/${req.id}/answer`, {
          method: "POST",
          headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ key: target.key }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);

        const keys = readTmuxLog(logPath)
          .filter((e) => e.argv[0] === "send-keys")
          .map((e) => e.argv[e.argv.length - 1]);
        expect(keys).toEqual(["Right", "Right", "Enter"]);
      } finally {
        claudeTmux.__forTest.uninstallSession(taskId);
        server.stop();
      }
    }, SLIDER);
  }, 10_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("no nav (vertical default) sends Down,Down,Enter", async () => {
    const NUMBERED = "Choose an option:\n❯ 1. choice 1\n  2. choice 2\n  3. choice 3\n  4. choice 4";
    await withRecordingTmuxBin(async (logPath) => {
      const { startApiServer, API_TOKEN } = await import("./server.ts");
      const claudeTmux = await import("./claude-tmux.ts");
      const { registerTmuxPrompt } = await import("./interactions.ts");

      const server = startApiServer() as unknown as { stop: () => void };
      const taskId = randomUUID();
      claudeTmux.__forTest.installSession(taskId, freshJsonl());

      try {
        const numbered = claudeTmux.__forTest.matchNumberedModal(NUMBERED)!;
        const { req } = registerTmuxPrompt({
          taskId,
          runId: "r-nav-v",
          paneText: numbered.paneText,
          choices: numbered.choices,
          cursorIndex: numbered.cursorIndex,
          // nav omitted — dismissal path treats this as vertical.
          fingerprint: numbered.fingerprint,
          identity: claudeTmux.__forTest.identityOf(numbered),
        });

        const res = await fetch(`http://127.0.0.1:4427/tmux-prompts/${req.id}/answer`, {
          method: "POST",
          headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ key: "3" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);

        const keys = readTmuxLog(logPath)
          .filter((e) => e.argv[0] === "send-keys")
          .map((e) => e.argv[e.argv.length - 1]);
        expect(keys).toEqual(["Down", "Down", "Enter"]);
      } finally {
        claudeTmux.__forTest.uninstallSession(taskId);
        server.stop();
      }
    }, NUMBERED);
  }, 10_000);
});

/* ────────────────────────────────────────────────────────────────────────── *
 * 6 — Late-rendering confirm: sendSlashCommand's auto-confirm poll keeps
 * polling through a couple of non-idle, non-blocking (still-working) frames
 * before the real confirm renders, fires exactly one auto-confirm Enter, and
 * resolves a tmux_prompt already registered under the confirm's own
 * fingerprint.
 * ────────────────────────────────────────────────────────────────────────── */

// claude actively working — not blocking, not idle. Used for the first two
// confirm-pane polls to prove the loop keeps polling instead of giving up
// (it would ONLY give up early on two CONSECUTIVE *idle* sightings — see
// SLASH_CONFIRM_IDLE_BREAK_TICKS — which a genuinely idle pane would trigger
// after just 2 ticks and never reach the confirm at all).
const STILL_WORKING_PANE = "\u2733 Working\u2026 (esc to interrupt \u00b7 3s \u00b7 240 tokens)";

// Verbatim claude 2.1.245 mid-conversation "Change effort level?" confirm,
// cursor on option 1 ("Yes, switch to ...").
const EFFORT_CONFIRM_PANE = [
  "Change effort level?",
  "Your next response will be slower and use more tokens",
  "",
  "This conversation is cached for the current effort level. Switching to low means the full history gets re-read on your next message.",
  "",
  "\u276F 1. Yes, switch to low",
  "  2. No, go back",
].join("\n");

test.skipIf(AGETOR_WINDOWS_SKIP)("sendSlashCommand({autoConfirm}): a confirm that only renders after two still-working polls auto-accepts exactly once and resolves a pre-registered tmux_prompt sharing its fingerprint", async () => {
  const claudeTmux = await import("./claude-tmux.ts");
  const { registerTmuxPrompt, listPendingForTask } = await import("./interactions.ts");
  const { __forTest, sendSlashCommand } = claudeTmux;

  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  const taskId = randomUUID();
  __forTest.installSession(taskId, freshJsonl());

  let confirmCalls = 0;
  const prevConfirmPane = __forTest.setCaptureConfirmPane(async () => {
    confirmCalls++;
    return confirmCalls <= 2 ? STILL_WORKING_PANE : EFFORT_CONFIRM_PANE;
  });
  // Keep the paste's OWN modal guard from ever seeing a blocking pane — this
  // test is about the auto-confirm poll, not the paste guard.
  const prevPastePane = __forTest.setCapturePastePane(async () => "");

  const match = __forTest.matchSlashConfirmModal(EFFORT_CONFIRM_PANE, "effort");
  expect(match).not.toBeNull();

  const { id: promptId, answer } = registerTmuxPrompt({
    taskId,
    runId: "r-confirm",
    paneText: EFFORT_CONFIRM_PANE,
    choices: [{ key: "1", label: "Yes, switch to low" }, { key: "2", label: "No, go back" }],
    cursorIndex: 0,
    fingerprint: match!.fingerprint,
  });
  expect(listPendingForTask(taskId)).toHaveLength(1);

  try {
    const ok = await sendSlashCommand(taskId, "/effort low", { autoConfirm: "effort" });
    expect(ok).toBe(true);

    await __forTest.pasteChains.get(taskId);

    // At least the 2 still-working polls plus the one that finally matched.
    expect(confirmCalls).toBeGreaterThanOrEqual(3);

    expect(listPendingForTask(taskId)).toHaveLength(0);
    await expect(answer).resolves.toEqual({ key: "__external__" });
  } finally {
    __forTest.setCaptureConfirmPane(prevConfirmPane);
    __forTest.setCapturePastePane(prevPastePane);
    __forTest.setSlashCommandSettleMs(prevSettle);
    __forTest.uninstallSession(taskId);
    void promptId;
  }
}, 10_000);

/* ────────────────────────────────────────────────────────────────────────── *
 * 8 — Model mirror success: the full 2.1.246 `/model` picker walk — open the
 * bare picker, arrow from the in-effect row to the target family, confirm
 * session-only ("s"), and auto-accept the resulting "Switch model?" confirm.
 * Never a typed `/model <id>` (that rewrites claude's GLOBAL default).
 * ────────────────────────────────────────────────────────────────────────── */

/** Verbatim-shaped claude 2.1.246 bare `/model` picker (5 rows, `✔` marks the
 *  row currently in effect, a run of ≥2 spaces gaps the name from its
 *  description) — copied from `mirrorModelViaPicker`'s own doc comment. The
 *  row DESCRIPTIONS have since been refreshed to the current releases claude
 *  2.1.284 names (Opus 5.5, Sonnet 5.5) — only the row NAMES matter to the
 *  matcher, and the shape is still the 2.1.246 one. Cursor starts on the Sonnet row (index 3), matching `before.model:
 *  "sonnet-5"` below. */
const MODEL_PICKER_PANE_CURSOR_ON_SONNET = [
  "  1. Default (recommended)  Opus 5.5 with 1M context, best for complex work",
  "  2. Opus (1M context)      Opus 5.5 with 1M context, cheaper for simple tasks",
  "  3. Fable                  Fable 5 — balanced speed and capability",
  "❯ 4. Sonnet ✔               Sonnet 5.5 — fast and cost-effective",
  "  5. Haiku                  Haiku 4.5 — fastest, most economical",
  "Enter to set as default · s to use this session only · Esc to cancel",
].join("\n");

/** Verbatim-shaped mid-conversation "Switch model?" confirm that follows
 *  pressing `s` on a row other than the one currently in effect. */
const SWITCH_MODEL_CONFIRM_PANE = [
  "Switch model?",
  "",
  "❯ 1. Yes, switch to Opus 5.5 (1M context)",
  "  2. No, go back",
].join("\n");

/** The same confirm for a Fable target. Only the "Switch model?" header and
 *  the first choice's `Yes, switch to ` prefix matter to
 *  `matchSlashConfirmModal`. */
const SWITCH_MODEL_CONFIRM_FABLE_PANE = [
  "Switch model?",
  "",
  "❯ 1. Yes, switch to Fable 5.2 (1M context)",
  "  2. No, go back",
].join("\n");

/* ────────────────────────────────────────────────────────────────────────── *
 * 11 — Model mirror: the picker is up but doesn't offer the target family
 * (claude renamed/dropped its row) → Escape closes it, "target not offered".
 * ────────────────────────────────────────────────────────────────────────── */

/** Same picker shape as `MODEL_PICKER_PANE_CURSOR_ON_SONNET` (its row
 *  descriptions likewise refreshed to current releases; only the row names
 *  matter to the matcher) but WITHOUT the Fable row — used to drive `mirrorModelViaPicker`'s "target not offered"
 *  branch for `targetFamily: "Fable"`. */
const MODEL_PICKER_PANE_NO_FABLE = [
  "  1. Default (recommended)  Opus 5 with 1M context, best for complex work",
  "  2. Opus (1M context)      Opus 5 with 1M context, cheaper for simple tasks",
  "❯ 3. Sonnet ✔               Sonnet 5.5 — fast and cost-effective",
  "  4. Haiku                  Haiku 4.5 — fastest, most economical",
  "Enter to set as default · s to use this session only · Esc to cancel",
].join("\n");

