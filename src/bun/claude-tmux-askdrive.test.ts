// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// claude-tmux.ts transitively opens the SQLite DB (db.ts) on module load —
// point AGETOR_DATA_DIR at a scratch dir before the import, mirroring
// claude-tmux-scraper.test.ts.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-askdrive-"));

// Each drive runs dozens of fake-tmux processes, which get slow under the machine load
// these suites run at.
setDefaultTimeout(30_000);

/** Every `Bun.sleep` the driver asked for since the last {@link quickWaits}, unshortened. */
const requestedWaits: number[] = [];
const realSleep = Bun.sleep;

/**
 * Shorten the driver's waits (a 100 ms poll, the 60 ms clear settle, the 160 ms option
 * move) to 5 ms; returns the restore. The fakes answer from state, not from time, so only
 * the NUMBER of reads matters, and a drive that fails on purpose would otherwise sit out
 * several full 2 s windows (the file took over two minutes, close to CI's 180 s limit for
 * one file). The 35 ms key gap stays real. Not for the startup-dialog tests, which
 * measure real time.
 */
function quickWaits(): () => void {
  requestedWaits.length = 0;
  const spy = spyOn(Bun, "sleep").mockImplementation((ms) => {
    if (typeof ms !== "number") return realSleep(ms);
    requestedWaits.push(ms);
    return realSleep(ms >= 60 ? 5 : ms);
  });
  return () => spy.mockRestore();
}

/** {@link quickWaits} around every test of the enclosing `describe`. */
function useQuickWaits(): void {
  let restore = (): void => {};
  if (!AGETOR_WINDOWS_SKIP) beforeEach(() => { restore = quickWaits(); });
  if (!AGETOR_WINDOWS_SKIP) afterEach(() => restore());
}

import { __forTest, dismissAskModalForMessage, driveAskAnswers, matchStartupConsentDialog } from "./claude-tmux.ts";
import { planAskAnswers, type AskModalKind, type DriveStep } from "./claude-questions.ts";

const {
  decideAskDriveStep,
  ASK_VERIFY_MAX_RESENDS,
  paneShowsTypedAnswer,
  paneFocusedRowIsEmptyType,
  escapeTypedTrailingSemicolon,
  confirmStartupDialog,
  STARTUP_CONFIRM_KEY_GAP_MS,
} = __forTest;

// ────────────────────────────────────────────────────────────────────────────
// decideAskDriveStep — pure per-poll decision table driving both phases of
// driveAskAnswers: the confirm-wait phase (confirmSent=false, waiting for the
// review screen to render before sending the confirm Enter) and the verify
// phase (confirmSent=true — or a singleFlat plan with no confirm phase at
// all — waiting for the modal to actually close). See claude-tmux.ts's
// doc comment on decideAskDriveStep for the full semantics this pins.
// ────────────────────────────────────────────────────────────────────────────

describe.skipIf(AGETOR_WINDOWS_SKIP)("decideAskDriveStep — kind=null (modal left the pane)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("→ 'done' regardless of confirmSent/resends — the only success case", () => {
    for (const confirmSent of [false, true]) {
      for (const resends of [0, 1, ASK_VERIFY_MAX_RESENDS, ASK_VERIFY_MAX_RESENDS + 1]) {
        expect(decideAskDriveStep(null, confirmSent, resends)).toBe("done");
      }
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("decideAskDriveStep — kind='review'", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("confirmSent=false → 'send-enter' (first confirm, not bounded by resends)", () => {
    // This is the initial confirm sent as soon as the review screen renders
    // during the confirm-wait phase — not a resend, so the resend cap does
    // not apply even if `resends` happens to already be at/above the cap.
    expect(decideAskDriveStep("review", false, 0)).toBe("send-enter");
    expect(decideAskDriveStep("review", false, ASK_VERIFY_MAX_RESENDS)).toBe("send-enter");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("confirmSent=true, resends below the cap → 'send-enter' (resend the swallowed confirm)", () => {
    for (let resends = 0; resends < ASK_VERIFY_MAX_RESENDS; resends++) {
      expect(decideAskDriveStep("review", true, resends)).toBe("send-enter");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("confirmSent=true, resends === ASK_VERIFY_MAX_RESENDS → 'fail' (cap reached)", () => {
    expect(decideAskDriveStep("review", true, ASK_VERIFY_MAX_RESENDS)).toBe("fail");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("confirmSent=true, resends beyond the cap → 'fail' (stays failed, not re-armed)", () => {
    expect(decideAskDriveStep("review", true, ASK_VERIFY_MAX_RESENDS + 1)).toBe("fail");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("decideAskDriveStep — kind='question'", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("confirmSent=false (mid-drive, still navigating the tab bar) → 'wait'", () => {
    expect(decideAskDriveStep("question", false, 0)).toBe("wait");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("confirmSent=true (verify phase — treated as a teardown transient) → 'wait', even past the resend cap", () => {
    // A "question" sighting never fails on its own, unlike "review" — the
    // caller's own attempt budget is what eventually times a genuine
    // mis-drive out, not this function.
    expect(decideAskDriveStep("question", true, 0)).toBe("wait");
    expect(decideAskDriveStep("question", true, ASK_VERIFY_MAX_RESENDS)).toBe("wait");
    expect(decideAskDriveStep("question", true, ASK_VERIFY_MAX_RESENDS + 1)).toBe("wait");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("decideAskDriveStep — confirmRequired (the plan ends on a review screen)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the modal gone before any confirm Enter was sent is NOT done: wait, so the caller times out to false", () => {
    for (const resends of [0, 1, ASK_VERIFY_MAX_RESENDS]) {
      expect(decideAskDriveStep(null, false, resends, true)).toBe("wait");
    }
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("the modal gone after the confirm Enter was sent is done", () => {
    expect(decideAskDriveStep(null, true, 0, true)).toBe("done");
    expect(decideAskDriveStep(null, true, ASK_VERIFY_MAX_RESENDS, true)).toBe("done");
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("review and question rows decide exactly as without it", () => {
    for (const confirmSent of [false, true]) {
      for (const resends of [0, ASK_VERIFY_MAX_RESENDS]) {
        expect(decideAskDriveStep("review", confirmSent, resends, true)).toBe(decideAskDriveStep("review", confirmSent, resends));
        expect(decideAskDriveStep("question", confirmSent, resends, true)).toBe("wait");
      }
    }
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("a plan with no review screen (confirmRequired false) still ends when the modal closes", () => {
    expect(decideAskDriveStep(null, false, 0, false)).toBe("done");
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("decideAskDriveStep — a review whose cursor is not on Submit waits, for the first send and every resend", () => {
  for (const confirmSent of [false, true]) {
    for (const resends of [0, ASK_VERIFY_MAX_RESENDS]) {
      expect(decideAskDriveStep("review", confirmSent, resends, true, false)).toBe("wait");
    }
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("decideAskDriveStep — exhaustive table over kind × confirmSent × resends", () => {
  // Belt-and-suspenders: walk the full grid so a regression in any single
  // combination names itself instead of hiding behind the grouped cases
  // above. Mirrors the table in the plan doc (docs/plans/fix-ask-submit-
  // answers-stranded.md §5) rather than any hardcoded resend count.
  const kinds: Array<AskModalKind | null> = [null, "review", "question"];
  const resendsToTry = [0, 1, ASK_VERIFY_MAX_RESENDS, ASK_VERIFY_MAX_RESENDS + 1];

  for (const kind of kinds) {
    for (const confirmSent of [false, true]) {
      for (const resends of resendsToTry) {
        const step = decideAskDriveStep(kind, confirmSent, resends);
        if (kind === null) {
          expect(step).toBe("done");
        } else if (kind === "question") {
          expect(step).toBe("wait");
        } else {
          // kind === "review"
          expect(step).toBe(
            !confirmSent ? "send-enter" : resends < ASK_VERIFY_MAX_RESENDS ? "send-enter" : "fail",
          );
        }
      }
    }
  }
});

// ────────────────────────────────────────────────────────────────────────────
// paneShowsTypedAnswer — pure echo check for a typed custom answer.
// ────────────────────────────────────────────────────────────────────────────

describe.skipIf(AGETOR_WINDOWS_SKIP)("paneShowsTypedAnswer", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("true for a single-select echo on the cursor row", () => {
    expect(paneShowsTypedAnswer("Question?\n  1. red\n❯ 4. purple\n", "purple")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("true for a multi-select echo (auto-checked row)", () => {
    expect(paneShowsTypedAnswer("  4. Other\n❯ 5. [✔] extra topping\n", "extra topping")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("true when only the first 40 chars of a long answer are on the cursor row (soft wrap)", () => {
    const text = "abcdefghij".repeat(12); // 120 chars
    expect(text.length).toBe(120);
    const pane = `❯ 4. ${text.slice(0, 40)}\n     ${text.slice(40, 80)}\n`;
    expect(paneShowsTypedAnswer(pane, text)).toBe(true);
    // ...but not when even the first 40 chars aren't all there.
    expect(paneShowsTypedAnswer(`❯ 4. ${text.slice(0, 30)}\n`, text)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("false when the row is not the cursor row", () => {
    expect(paneShowsTypedAnswer("  4. purple\n", "purple")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the untouched placeholder row never echoes a prefix of `Type something` (T / Type / Types)", () => {
    const untouched = "  3. green\n❯ 4. Type something.\n  5. Chat about this\n";
    for (const text of ["T", "Ty", "Type", "Types", "Type something", "Type something."]) {
      expect(paneShowsTypedAnswer(untouched, text)).toBe(false);
    }
    // Multi-select placeholder, and the unpunctuated spelling.
    expect(paneShowsTypedAnswer("❯ 5. [ ] Type something\n     Next\n", "Type")).toBe(false);
    // ...whereas the same text really typed into the row (row now reads `Type`) does echo.
    expect(paneShowsTypedAnswer("  3. green\n❯ 4. Type\n  5. Chat about this\n", "Type")).toBe(true);
    expect(paneShowsTypedAnswer("  3. green\n❯ 4. Types\n  5. Chat about this\n", "Types")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("false for an unrelated pane", () => {
    expect(paneShowsTypedAnswer("❯ 4. Type something.\n  5. Chat about this\n", "purple")).toBe(false);
    expect(paneShowsTypedAnswer("", "purple")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("false for empty text", () => {
    expect(paneShowsTypedAnswer("❯ 4. \n", "")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("joins the ❯ row with its indented continuation rows (a wrap inside the first 40 chars)", () => {
    const text = "the quick brown fox jumps over the lazy dog again and again";
    // Wrapped mid-phrase at ~20 chars: the first row alone is NOT a 40-char prefix.
    const pane = `  3. other\n❯ 4. the quick brown fox\n     jumps over the lazy dog again\n     and again\n  5. Chat about this\n`;
    expect(paneShowsTypedAnswer(pane, text)).toBe(true);
    // A wrap that swallowed the space at the break still matches (whitespace-insensitive).
    expect(paneShowsTypedAnswer("❯ 4. the quick brown fox\n     jumps over the lazy dog again and again\n", text)).toBe(true);
    // CJK: no spaces in the text, the wrap adds none but the join inserts one.
    const cjk = "今日は天気がいいので散歩に行きましょう。それから買い物もします";
    expect(paneShowsTypedAnswer(`❯ 4. ${cjk.slice(0, 12)}\n     ${cjk.slice(12)}\n`, cjk)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("continuation stops at an option row, Next, a rule or a blank line", () => {
    // The text continues on the NEXT option row's label only by coincidence — must not join.
    expect(paneShowsTypedAnswer("❯ 4. hello\n  5. world\n", "hello world")).toBe(false);
    expect(paneShowsTypedAnswer("❯ 4. hello\n     Next\n", "hello Next")).toBe(false);
    expect(paneShowsTypedAnswer("❯ 4. hello\n─────\n     world\n", "hello world")).toBe(false);
    expect(paneShowsTypedAnswer("❯ 4. hello\n\n     world\n", "hello world")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("collapses whitespace runs in the text and the row", () => {
    expect(paneShowsTypedAnswer("❯ 4. a b   c\n", "a  b c")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("regex metacharacters in the text match literally, not as a pattern", () => {
    const text = "a (b) [c] $d ^e .*";
    expect(paneShowsTypedAnswer(`❯ 4. ${text}\n`, text)).toBe(true);
    // If `.*` were live regex, this pane (different literal text) would match.
    expect(paneShowsTypedAnswer("❯ 4. a (b) [c] $d ^e zzz\n", text)).toBe(false);
    expect(paneShowsTypedAnswer("❯ 4. a b c d e\n", text)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("paneShowsTypedAnswer — tall and multi-line answers (2.1.337)", () => {
  const ROWS = Array.from({ length: 22 }, (_, i) => `row ${i + 1} has text;`);
  const TALL = ROWS.join("\n");

  test.skipIf(AGETOR_WINDOWS_SKIP)("an answer so tall its own `❯` row scrolled off still lands (the visible tail is the end of the answer)", () => {
    const pane = readFileSync(path.join(import.meta.dir, "fixtures/askuserquestion/v337_type_scrolled.txt"), "utf8");
    const answer = ROWS.slice(0, 22).join("\n") + "\nrow 2\nEND";
    expect(paneShowsTypedAnswer(pane, answer)).toBe(true);
    // ...but not an unrelated answer.
    expect(paneShowsTypedAnswer(pane, "something else entirely")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a multiple-choice answer with the typed text above the `Submit` row lands", () => {
    const pane = readFileSync(path.join(import.meta.dir, "fixtures/askuserquestion/v337_type_multi.txt"), "utf8");
    const answer = "extra thin w00-abcdef w01-abcdef w02-abcdef w03-abcdef w04-abcdef w05-abcdef w06-abcdef w07-abcdef";
    expect(paneShowsTypedAnswer(pane, answer)).toBe(true);
    expect(paneShowsTypedAnswer(pane, "unrelated words that never appear")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a multi-line answer echoed across continuation rows lands; an empty focused Type row never does", () => {
    const pane = "Pick\n  3. green\n❯ 4. first line\n     second line\n  5. Chat about this\n\nEnter to select · Esc to cancel\n";
    expect(paneShowsTypedAnswer(pane, "first line\nsecond line")).toBe(true);
    expect(paneShowsTypedAnswer(TALL, TALL)).toBe(false); // no Chat row, no echo
    expect(paneShowsTypedAnswer("❯ 4. Type something.\n  5. Chat about this\n", "Type something.")).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("paneFocusedRowIsEmptyType", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("true for an empty Type row focused (single-select, multi-select, either cursor glyph)", () => {
    expect(paneFocusedRowIsEmptyType("  3. green\n❯ 4. Type something.\n  5. Chat about this\n")).toBe(true);
    expect(paneFocusedRowIsEmptyType("  3. [ ] green\n❯ 4. [ ] Type something\n     Next\n")).toBe(true);
    expect(paneFocusedRowIsEmptyType(" › 4. Type something.  \n")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("false for a row already holding text, a checked row, a cursor elsewhere, or no Type row at all", () => {
    expect(paneFocusedRowIsEmptyType("❯ 4. half typed\n  5. Chat about this\n")).toBe(false);
    expect(paneFocusedRowIsEmptyType("❯ 4. [✔] Type something and more\n")).toBe(false);
    expect(paneFocusedRowIsEmptyType("❯ 1. red\n  4. Type something.\n")).toBe(false);
    // Preview layout: bare Chat row, cursor on an option, no Type row.
    expect(paneFocusedRowIsEmptyType("❯ 3. Gamma\n  Chat about this\n")).toBe(false);
    expect(paneFocusedRowIsEmptyType("")).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("escapeTypedTrailingSemicolon", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("escapes only a trailing `;` as `\\;`", () => {
    expect(escapeTypedTrailingSemicolon("done;")).toBe("done\\;");
    expect(escapeTypedTrailingSemicolon(";")).toBe("\\;");
    expect(escapeTypedTrailingSemicolon("a;b")).toBe("a;b");
    expect(escapeTypedTrailingSemicolon("plain")).toBe("plain");
    expect(escapeTypedTrailingSemicolon("")).toBe("");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a text already ending in backslashes gets exactly ONE more before the `;` (tmux 3.6a eats one)", () => {
    // Verified on tmux 3.6a via `send-keys -l --` into a `cat` pane: N backslashes
    // + `;` arrive as max(N - 1, 0) backslashes + `;`; N = 0 truncates.
    const BS = String.fromCharCode(92);
    expect(escapeTypedTrailingSemicolon("A" + BS + ";")).toBe("A" + BS + BS + ";");
    expect(escapeTypedTrailingSemicolon("A" + BS + BS + ";")).toBe("A" + BS + BS + BS + ";");
    expect(escapeTypedTrailingSemicolon(BS + ";")).toBe(BS + BS + ";");
    // A trailing backslash WITHOUT a `;` is left alone.
    expect(escapeTypedTrailingSemicolon("A" + BS)).toBe("A" + BS);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// driveAskAnswers against a recording fake tmux. The fake binary appends one
// JSON argv line per call and answers `capture-pane` with the contents of a
// pane file the test controls. `flipOnEnter` empties the pane file when the
// final `Enter` key arrives (modal closes), which is how the verify phase
// sees "done".
// ────────────────────────────────────────────────────────────────────────────

const scratchDirs: string[] = [];
if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  // These dirs hold only the recorder script / log / pane file — never
  // agetor.sqlite — so a plain rm is safe.
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

interface FakeTmux {
  logPath: string;
  panePath: string;
  setPane(text: string): void;
  /** Argv of every call with the leading `-L <socket>` args stripped. */
  calls(): string[][];
  /** `{ k: last argv element, t: epoch ms }` per call, in order. */
  times(): Array<{ k: string; t: number }>;
}

function makeFakeTmux(opts: { emptyPaneOnEnter: boolean; paneAfterText?: string }): FakeTmux {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-askdrive-tmux-"));
  scratchDirs.push(dir);
  const binPath = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  const panePath = path.join(dir, "pane.txt");
  writeFileSync(panePath, "");
  writeFileSync(
    binPath,
    `#!${process.execPath}\n` +
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";\n` +
      `const argv = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + "\\n");\n` +
      `const i = argv.indexOf("capture-pane");\n` +
      `if (i >= 0) { process.stdout.write(readFileSync(${JSON.stringify(panePath)}, "utf8")); }\n` +
      // The text step (`send-keys -l`) repaints the pane with the typed echo.
      (opts.paneAfterText !== undefined
        ? `if (argv.includes("send-keys") && argv.includes("-l")) writeFileSync(${JSON.stringify(panePath)}, ${JSON.stringify(opts.paneAfterText)});\n`
        : ``) +
      `appendFileSync(${JSON.stringify(path.join(dir, "times.jsonl"))}, JSON.stringify({ k: argv[argv.length - 1], t: Date.now() }) + "\\n");\n` +
      (opts.emptyPaneOnEnter
        ? `if (argv.includes("send-keys") && argv[argv.length - 1] === "Enter") writeFileSync(${JSON.stringify(panePath)}, "");\n`
        : ``),
  );
  chmodSync(binPath, 0o755);
  return {
    logPath,
    panePath,
    setPane: (t) => writeFileSync(panePath, t),
    times: () => {
      const f = path.join(dir, "times.jsonl");
      if (!existsSync(f)) return [];
      return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { k: string; t: number });
    },
    calls: () => {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const argv = JSON.parse(l) as string[];
          return argv[0] === "-L" ? argv.slice(2) : argv;
        });
    },
  };
}

async function withDrive<T>(
  fake: FakeTmux,
  fn: (ctx: { taskId: string; sessionName: string; chunks: Array<{ stream: string; data: string }>; state: ReturnType<typeof __forTest.installSession> }) => Promise<T>,
): Promise<T> {
  const prevBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = path.join(path.dirname(fake.logPath), "tmux");
  const taskId = `askdrive-${Math.random().toString(36).slice(2, 10)}`;
  const state = __forTest.installSession(taskId, path.join(path.dirname(fake.logPath), "s.jsonl"));
  const chunks: Array<{ stream: string; data: string }> = [];
  state.lastChunk = (stream, data) => { chunks.push({ stream, data }); };
  try {
    return await fn({ taskId, sessionName: state.sessionName, chunks, state });
  } finally {
    __forTest.uninstallSession(taskId);
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  }
}

const TEXT = 'a -leading-dash "quoted" ; text';
const TYPED_STEPS: DriveStep[] = ["Down", "Down", "Down", { type: "text", text: TEXT }, "Enter"];

const TYPE_ROW_PANE = "Pick a colour\n  1. red\n  2. blue\n  3. green\n❯ 4. Type something.\n  5. Chat about this\n\nEnter to select · Esc to cancel\n";

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — typed text step over a recorded fake tmux", () => {
  useQuickWaits();
  test.skipIf(AGETOR_WINDOWS_SKIP)("sends the text as ONE `send-keys -l -- <text>` argv, in order, and returns true", async () => {
    const fake = makeFakeTmux({
      emptyPaneOnEnter: true,
      paneAfterText: `Pick a colour\n  1. red\n  2. blue\n  3. green\n❯ 4. ${TEXT}\n  5. Chat about this\n\nEnter to select · Esc to cancel\n`,
    });
    fake.setPane(TYPE_ROW_PANE);
    await withDrive(fake, async ({ taskId, sessionName }) => {
      const ok = await driveAskAnswers(taskId, { steps: TYPED_STEPS, confirmsReview: false });
      expect(ok).toBe(true);

      const sends = fake.calls().filter((a) => a[0] === "send-keys");
      // The exact recorded line for the text step (also reported by the task).
      const textIdx = sends.findIndex((a) => a.includes("-l"));
      expect(sends[textIdx]).toEqual(["send-keys", "-t", sessionName, "-l", "--", TEXT]);
      expect(sends[textIdx]![5]).toBe(TEXT); // verbatim, one argv element
      // Three Downs precede it, Enter follows only after it.
      expect(sends.slice(0, textIdx)).toEqual([
        ["send-keys", "-t", sessionName, "Down"],
        ["send-keys", "-t", sessionName, "Down"],
        ["send-keys", "-t", sessionName, "Down"],
      ]);
      expect(sends.slice(textIdx + 1)).toEqual([["send-keys", "-t", sessionName, "Enter"]]);
      // The pane was read BEFORE the text (empty-Type-row guard) and between the
      // text and the Enter (echo verification).
      const all = fake.calls();
      const textAt = all.findIndex((a) => a.includes("-l"));
      const enterAt = all.findIndex((a) => a[0] === "send-keys" && a[a.length - 1] === "Enter");
      expect(all.slice(0, textAt).some((a) => a[0] === "capture-pane")).toBe(true);
      expect(all.slice(textAt + 1, enterAt).some((a) => a[0] === "capture-pane")).toBe(true);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a trailing `;` is sent as `\\;` (tmux 3.6a swallows a bare trailing `;`); the echo check still uses the original text", async () => {
    const fake = makeFakeTmux({
      emptyPaneOnEnter: true,
      paneAfterText: "Pick a colour\n  3. green\n❯ 4. all done;\n  5. Chat about this\n\nEnter to select · Esc to cancel\n",
    });
    fake.setPane(TYPE_ROW_PANE);
    await withDrive(fake, async ({ taskId, sessionName }) => {
      const ok = await driveAskAnswers(taskId, {
        steps: ["Down", "Down", "Down", { type: "text", text: "all done;" }, "Enter"],
        confirmsReview: false,
      });
      expect(ok).toBe(true);
      const text = fake.calls().find((a) => a.includes("-l"));
      expect(text).toEqual(["send-keys", "-t", sessionName, "-l", "--", "all done\\;"]);
      expect(text![5]!.length).toBe("all done;".length + 1);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("echo never appears → 'typed-abort', sends NO Enter or further key, emits a status chunk", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane(TYPE_ROW_PANE);
    await withDrive(fake, async ({ taskId, chunks }) => {
      const ok = await driveAskAnswers(taskId, { steps: TYPED_STEPS, confirmsReview: false });
      expect(ok).toBe("typed-abort");

      const sends = fake.calls().filter((a) => a[0] === "send-keys");
      const textIdx = sends.findIndex((a) => a.includes("-l"));
      expect(textIdx).toBe(3);
      // Nothing at all was sent after the text step.
      expect(sends.length).toBe(textIdx + 1);
      expect(sends.some((a) => a[a.length - 1] === "Enter")).toBe(false);

      expect(
        chunks.some((c) => c.stream === "status" && c.data.includes("typed answer did not land in the modal")),
      ).toBe(true);
    });
  });

  const REFUSED: Array<[string, string]> = [
    [
      "a preview-layout question with no Type row (bare Chat row, cursor on an option)",
      "Pick one\n❯ 1. Alpha\n  2. Beta\n  3. Gamma\n  Chat about this\n\nEnter to select · Esc to cancel\n",
    ],
    [
      "a Type row already holding text",
      "Pick a colour\n  3. green\n❯ 4. half typed answer\n  5. Chat about this\n\nEnter to select · Esc to cancel\n",
    ],
    [
      "the cursor on another row while an empty Type row is visible",
      "Pick a colour\n❯ 1. red\n  2. blue\n  4. Type something.\n  5. Chat about this\n\nEnter to select · Esc to cancel\n",
    ],
  ];
  for (const [name, pane] of REFUSED) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`typed-step guard refuses (${name}) → 'typed-abort' and types NOTHING`, async () => {
      const fake = makeFakeTmux({ emptyPaneOnEnter: true });
      fake.setPane(pane);
      await withDrive(fake, async ({ taskId, chunks }) => {
        const ok = await driveAskAnswers(taskId, { steps: TYPED_STEPS, confirmsReview: false });
        expect(ok).toBe("typed-abort");
        const sends = fake.calls().filter((a) => a[0] === "send-keys");
        // Only the three navigation Downs went out — no text, no Enter.
        expect(sends).toHaveLength(3);
        expect(fake.calls().some((a) => a.includes("-l"))).toBe(false);
        expect(chunks.some((c) => c.stream === "status" && c.data.includes("not an empty 'Type something' row"))).toBe(true);
      });
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a plan with no text steps sends keys only and returns true once the modal closes", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane("Pick a colour\n❯ 1. red\n  2. blue\n\nEnter to select · Esc to cancel\n");
    await withDrive(fake, async ({ taskId, sessionName }) => {
      const ok = await driveAskAnswers(taskId, { steps: ["Down", "Enter"], confirmsReview: false });
      expect(ok).toBe(true);
      expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([
        ["send-keys", "-t", sessionName, "Down"],
        ["send-keys", "-t", sessionName, "Enter"],
      ]);
      expect(fake.calls().some((a) => a.includes("-l"))).toBe(false);
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// confirmStartupDialog — 150 ms gap between the arrow(s) and Enter (live-smoke
// finding: a 30 ms Down+Enter pair was accepted by tmux but ignored by claude).
// ────────────────────────────────────────────────────────────────────────────

describe.skipIf(AGETOR_WINDOWS_SKIP)("confirmStartupDialog — live-read key drive over a recorded fake tmux", () => {
  // The unnumbered 2.1.284+ workspace-trust dialog: cursor starts on "No, exit".
  const trustPane = (cursorOnYes: boolean) =>
    "Quick safety check: Is this a project you created or one you trust?\n\n"
    + (cursorOnYes ? "  No, exit\n❯ Yes, I trust this folder\n" : "❯ No, exit\n  Yes, I trust this folder\n")
    + "\nEnter to confirm · Esc to cancel\n";
  const live = { stillCurrent: () => true, firstSeenAt: 0, rematch: (pane: string) => matchStartupConsentDialog(pane) };
  const dialog = (cursorIndex: number | null, acceptIndex: number) => ({
    name: "trust-folder",
    choices: [{ key: "1", label: "No, exit" }, { key: "2", label: "Yes, I trust this folder" }],
    cursorIndex,
    acceptIndex,
    fingerprint: `fp-${cursorIndex}`,
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a boot whose session was replaced (a respawn reuses the tmux name) sends no key", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(false));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...live, state, stillCurrent: () => false })).toBe(false);
      expect(fake.times().filter((c) => c.k === "Down" || c.k === "Enter")).toEqual([]);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Down then Enter, at least STARTUP_CONFIRM_KEY_GAP_MS apart", async () => {
    expect(STARTUP_CONFIRM_KEY_GAP_MS).toBe(150);
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(false));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...live, state })).toBe(true);
      const keys = fake.times().filter((c) => c.k === "Down" || c.k === "Enter");
      expect(keys.map((c) => c.k)).toEqual(["Down", "Enter"]);
      // Wall-clock gap (process-spawn latency only ever adds to it).
      expect(keys[1]!.t - keys[0]!.t).toBeGreaterThanOrEqual(STARTUP_CONFIRM_KEY_GAP_MS - 20);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cursor already on the accept row → Enter alone (the retry case where only Enter was lost)", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(true));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      expect(await confirmStartupDialog(taskId, sessionName, dialog(1, 1), { ...live, state })).toBe(true);
      expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([["send-keys", "-t", sessionName, "Enter"]]);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cursor is read LIVE: a stale registered cursor on 0 with the pane already on Yes sends no Down", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(true));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...live, state })).toBe(true);
      expect(fake.calls().filter((a) => a[0] === "send-keys").map((a) => a[a.length - 1])).toEqual(["Enter"]);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the dialog is gone from the pane → no key at all", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane("❯ \n");
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...live, state })).toBe(false);
      expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([]);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a DIFFERENT dialog on the pane → no key at all", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane("Quick safety check: Is this a project you created or one you trust?\n❯ No, exit\n  Yes, I trust this folder\n  Something else\n\nEnter to confirm · Esc to cancel\n");
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...live, state })).toBe(false);
      expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([]);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unreadable cursor never sends a Down (the select wraps onto No, exit)", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(false));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      const noCursor = { stillCurrent: () => true, firstSeenAt: 0, rematch: (pane: string) => ({ ...matchStartupConsentDialog(pane)!, cursorIndex: null }) };
      expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...noCursor, state })).toBe(false);
      expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([]);
    });


  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a dialog a card already owns (the user is answering it) is left to the card: no key", async () => {
    const { registerTmuxPrompt } = await import("./interactions.ts");
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(false));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      const match = __forTest.pickScrapeMatch(trustPane(false), { paneWorking: false, paneIdle: false, watchdogArmed: false, boot: true })!;
      const reg = registerTmuxPrompt({
        taskId, runId: "run-askdrive", paneText: match.paneText, choices: match.choices, cursorIndex: match.cursorIndex,
        nav: match.nav, fingerprint: match.fingerprint, identity: __forTest.identityOf(match),
      });
      try {
        expect(await confirmStartupDialog(taskId, sessionName, dialog(0, 1), { ...live, state })).toBe(false);
        expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([]);
      } finally {
        const { answerTmuxPrompt } = await import("./interactions.ts");
        answerTmuxPrompt(reg.req.id, { key: "__external__" });
      }
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("waits out the 500 ms arm window after the dialog first appeared", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(trustPane(true));
    await withDrive(fake, async ({ taskId, sessionName, state }) => {
      const t0 = Date.now();
      await confirmStartupDialog(taskId, sessionName, dialog(1, 1), { ...live, state, firstSeenAt: t0 });
      const enter = fake.times().find((c) => c.k === "Enter")!;
      expect(enter.t - t0).toBeGreaterThanOrEqual(480);
    });
  });
});


// ────────────────────────────────────────────────────────────────────────────
// dismissAskModalForMessage (F-D N1) — over a scripted fake tmux whose pane
// depends on how many `Escape` keys have been sent so far (each element of a
// `COMPOSER_CLEAR_KEYS` send counts).
// ────────────────────────────────────────────────────────────────────────────

interface ScriptedTmux {
  binPath: string;
  logPath: string;
  sendKeys(): string[][];
}

/** `frames`: the pane is the LAST frame whose `minEsc` <= the cumulative number
 *  of `Escape` arguments sent to `send-keys` so far. */
function makeScriptedTmux(frames: Array<{ minEsc: number; pane: string }>): ScriptedTmux {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-dismiss-tmux-"));
  scratchDirs.push(dir);
  const binPath = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  writeFileSync(
    binPath,
    `#!${process.execPath}\n` +
      `import { appendFileSync, readFileSync, existsSync } from "node:fs";\n` +
      `const argv = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(argv) + "\\n");\n` +
      `if (argv.includes("capture-pane")) {\n` +
      `  const frames = ${JSON.stringify(frames)};\n` +
      `  const lines = readFileSync(${JSON.stringify(logPath)}, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));\n` +
      `  const esc = lines.filter((a) => a.includes("send-keys")).flat().filter((k) => k === "Escape").length;\n` +
      `  let pane = frames[0].pane;\n` +
      `  for (const f of frames) if (f.minEsc <= esc) pane = f.pane;\n` +
      `  process.stdout.write(pane);\n` +
      `}\n`,
  );
  chmodSync(binPath, 0o755);
  return {
    binPath,
    logPath,
    sendKeys: () => {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[])
        .map((a) => (a[0] === "-L" ? a.slice(2) : a))
        .filter((a) => a.includes("send-keys"))
        .map((a) => a.slice(a.indexOf("send-keys") + 3)); // drop `send-keys -t <session>`
    },
  };
}

async function withScripted<T>(fake: ScriptedTmux, fn: (taskId: string) => Promise<T>): Promise<T> {
  const prevBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = fake.binPath;
  const taskId = `dismiss-${Math.random().toString(36).slice(2, 10)}`;
  __forTest.installSession(taskId, path.join(path.dirname(fake.logPath), "s.jsonl"));
  try {
    return await fn(taskId);
  } finally {
    __forTest.uninstallSession(taskId);
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  }
}

const IDLE_STATUS_BAR = "  ⏵⏵ bypass permissions on (shift+tab to cycle)";
const RULE = "─".repeat(80);
const CLEAN_REPL = `\n${RULE}\n❯ \n${RULE}\n${IDLE_STATUS_BAR}\n`;
const DIRTY_REPL = readFileSync(path.join(import.meta.dir, "fixtures/askuserquestion/v284_typed_single.txt"), "utf8");
const MODAL_PANE = TYPE_ROW_PANE;

describe.skipIf(AGETOR_WINDOWS_SKIP)("dismissAskModalForMessage — over a scripted fake tmux", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("fixture sanity: the recorded declined-modal pane has draft text in the composer; the clean one does not", () => {
    expect(__forTest.paneShowsComposerText(DIRTY_REPL)).toBe(true);
    expect(__forTest.paneShowsComposerText(CLEAN_REPL)).toBe(false);
    expect(__forTest.paneShowsIdleInputBox(CLEAN_REPL)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("modal gone after one Escape + clean composer → true, exactly one Escape", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: MODAL_PANE }, { minEsc: 1, pane: CLEAN_REPL }]);
    const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
    expect(res).toBe(true);
    expect(fake.sendKeys()).toEqual([["Escape"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("modal persisting through the first window → ONE more Escape, then true", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: MODAL_PANE }, { minEsc: 2, pane: CLEAN_REPL }]);
    const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
    expect(res).toBe(true);
    expect(fake.sendKeys()).toEqual([["Escape"], ["Escape"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("leftover draft text in the composer → COMPOSER_CLEAR_KEYS sent (one send-keys) and re-verified", async () => {
    // 1 Escape closes the modal but leaves `❯ purple`; the clear pair (esc count 3) empties it.
    const fake = makeScriptedTmux([
      { minEsc: 0, pane: MODAL_PANE },
      { minEsc: 1, pane: DIRTY_REPL },
      { minEsc: 3, pane: CLEAN_REPL },
    ]);
    const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
    expect(res).toBe(true);
    expect(fake.sendKeys()).toEqual([["Escape"], [...__forTest.COMPOSER_CLEAR_KEYS]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a composer that will not clear → false (after the clear keys were tried once)", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: MODAL_PANE }, { minEsc: 1, pane: DIRTY_REPL }]);
    const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
    expect(res).toBe(false);
    expect(fake.sendKeys()).toEqual([["Escape"], [...__forTest.COMPOSER_CLEAR_KEYS]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a bare composer never gets the clear keys (a double Escape there opens the rewind picker)", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: MODAL_PANE }, { minEsc: 1, pane: CLEAN_REPL }]);
    await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
    expect(fake.sendKeys().some((k) => k.length === 2)).toBe(false);
  });

  // The fake tmux answers `capture-pane -e` with the plain pane, so the styled
  // path is driven through the `setCaptureStyledTail` seam instead. The plain and
  // styled twins share their row text so `isPlaceholderRow` sees the same row it
  // would in production (the SGR-stripped styled row must equal the plain row).
  // `tmux()` trims its stdout, so the plain tail has no surrounding blank lines;
  // the styled twin is trimmed the same way to keep raw row indices aligned.
  const composerPane = (row: string) => `\n${RULE}\n${row}\n${RULE}\n${IDLE_STATUS_BAR}\n`;
  const PLACEHOLDER_PLAIN = composerPane('\u276F\u00A0Try "fix lint errors"');
  const PLACEHOLDER_STYLED = composerPane('\x1b[39m\u276F\u00A0\x1b[2mTry "fix lint errors"\x1b[0m').trim();

  test.skipIf(AGETOR_WINDOWS_SKIP)("a dim placeholder row after the modal closes reads as an EMPTY composer → no clear keys, true", async () => {
    // Plain capture alone reads `❯ Try "…"` as a typed draft and would send the
    // double Escape (which on an empty box opens claude's rewind picker).
    const fake = makeScriptedTmux([{ minEsc: 0, pane: MODAL_PANE }, { minEsc: 1, pane: PLACEHOLDER_PLAIN }]);
    expect(__forTest.paneShowsComposerText(PLACEHOLDER_PLAIN)).toBe(true); // plain-only reading: looks like text
    let styledReads = 0;
    const prevStyled = __forTest.setCaptureStyledTail(async () => {
      styledReads++;
      return PLACEHOLDER_STYLED;
    });
    try {
      const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
      expect(res).toBe(true);
      expect(styledReads).toBeGreaterThan(0);
      expect(fake.sendKeys()).toEqual([["Escape"]]);
    } finally {
      __forTest.setCaptureStyledTail(prevStyled);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a real typed draft (styled twin carries no dim) still gets COMPOSER_CLEAR_KEYS", async () => {
    const fake = makeScriptedTmux([
      { minEsc: 0, pane: MODAL_PANE },
      { minEsc: 1, pane: composerPane("\u276F\u00A0purple") },
      { minEsc: 3, pane: CLEAN_REPL },
    ]);
    const prevStyled = __forTest.setCaptureStyledTail(async () => composerPane("\x1b[39m\u276F\u00A0purple\x1b[0m").trim());
    try {
      const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
      expect(res).toBe(true);
      expect(fake.sendKeys()).toEqual([["Escape"], [...__forTest.COMPOSER_CLEAR_KEYS]]);
    } finally {
      __forTest.setCaptureStyledTail(prevStyled);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("modal never goes away → false after exactly ASK_DISMISS_MAX_ESCAPES Escapes", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: MODAL_PANE }]);
    const res = await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId));
    expect(res).toBe(false);
    expect(__forTest.ASK_DISMISS_MAX_ESCAPES).toBe(2);
    expect(fake.sendKeys()).toEqual([["Escape"], ["Escape"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unknown task → false without touching tmux", async () => {
    expect(await dismissAskModalForMessage("no-such-task-" + Math.random())).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// driveAskAnswers over a review screen (plan S6, I6): success needs the confirm
// Enter to have been sent. Claude 2.1.333+ renders the review screen without
// "Ready to submit your answers?" (fixture v337_review).
// ────────────────────────────────────────────────────────────────────────────

const askFx = (name: string): string => readFileSync(path.join(import.meta.dir, "fixtures/askuserquestion", `${name}.txt`), "utf8");
const enterCount = (fake: FakeTmux): number =>
  fake.calls().filter((a) => a[0] === "send-keys" && a[a.length - 1] === "Enter").length;

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — confirmsReview (the review screen gate)", () => {
  useQuickWaits();
  const PLAN = { steps: ["Right", "Enter"] as DriveStep[], confirmsReview: true };

  test.skipIf(AGETOR_WINDOWS_SKIP)("the 2.1.337 review screen: exactly one confirm Enter, and true once the modal closes", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane(askFx("v337_review"));
    await withDrive(fake, async ({ taskId, sessionName }) => {
      expect(await driveAskAnswers(taskId, PLAN)).toBe(true);
      expect(fake.calls().filter((a) => a[0] === "send-keys")).toEqual([
        ["send-keys", "-t", sessionName, "Right"],
        ["send-keys", "-t", sessionName, "Enter"],
      ]);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the older review screen ('Ready to submit your answers?') still confirms once", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane(askFx("v284_review"));
    await withDrive(fake, async ({ taskId }) => {
      expect(await driveAskAnswers(taskId, PLAN)).toBe(true);
      expect(enterCount(fake)).toBe(1);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the modal gone before any review screen: false, and NO Enter was sent", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane("❯ \n");
    await withDrive(fake, async ({ taskId }) => {
      expect(await driveAskAnswers(taskId, PLAN)).toBe(false);
      expect(enterCount(fake)).toBe(0);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a confirm Enter that is swallowed is resent at most ASK_VERIFY_MAX_RESENDS times, then false", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: false });
    fake.setPane(askFx("v337_review"));
    await withDrive(fake, async ({ taskId }) => {
      expect(await driveAskAnswers(taskId, PLAN)).toBe(false);
      expect(enterCount(fake)).toBe(1 + ASK_VERIFY_MAX_RESENDS);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the review cursor on `2. Cancel`, or not shown: no Enter at all, and false", async () => {
    for (const [submit, cancel] of [["  ", "❯ "], ["  ", "  "]] as const) {
      const fake = makeFakeTmux({ emptyPaneOnEnter: true });
      fake.setPane(askFx("v337_review").replace("❯ 1. Submit answers\n  2.", `${submit}1. Submit answers\n${cancel}2.`));
      await withDrive(fake, async ({ taskId }) => {
        expect(await driveAskAnswers(taskId, PLAN)).toBe(false);
        expect(enterCount(fake)).toBe(0);
      });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a flat single-question plan (confirmsReview false) still succeeds when the modal closes", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane("Pick a colour\n❯ 1. red\n  2. blue\n\nEnter to select · Esc to cancel\n");
    await withDrive(fake, async ({ taskId }) => {
      expect(await driveAskAnswers(taskId, { steps: ["Enter"], confirmsReview: false })).toBe(true);
    });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("dismissAskModalForMessage — screens that are still a modal on 2.1.337", () => {
  const CLEAN = `\n${"─".repeat(80)}\n❯ \n${"─".repeat(80)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n`;

  test.skipIf(AGETOR_WINDOWS_SKIP)("the review screen is not 'gone': a second Escape is needed", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: askFx("v337_review") }, { minEsc: 2, pane: CLEAN }]);
    expect(await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId))).toBe(true);
    expect(fake.sendKeys()).toEqual([["Escape"], ["Escape"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a focused notes field (footer wrapped `Esc` / `to cancel`) is not 'gone' either", async () => {
    const fake = makeScriptedTmux([{ minEsc: 0, pane: askFx("v337_notes_text") }, { minEsc: 2, pane: CLEAN }]);
    expect(await withScripted(fake, (taskId) => dismissAskModalForMessage(taskId))).toBe(true);
    expect(fake.sendKeys()).toEqual([["Escape"], ["Escape"]]);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// driveAskAnswers — notes (2.1.337). A small stateful fake of claude's preview
// layout: the notes row is closed / open-empty / holding text, `n` opens it,
// typed text and pastes land in it only while it is open, `Ctrl+U` clears it,
// `Escape` leaves it (and, pressed with the field closed, DECLINES the whole
// question), `Enter` advances. Every key the driver sends is logged, along with
// the field's state when an `Escape` arrived.
// ────────────────────────────────────────────────────────────────────────────

interface NotesSimOpts {
  /** Text already sitting in the notes field (left over from the terminal). */
  leftover?: string;
  /** No notes row at all (an ordinary layout / an older claude). */
  noNotesRow?: boolean;
  /** Typed and pasted text never reaches the field. */
  dropText?: boolean;
  /** `Enter` is swallowed: the modal never moves on. */
  swallowEnter?: boolean;
  /** After an `Escape` the pane keeps showing the empty placeholder (a slow repaint). */
  staleEscape?: boolean;
  /** Number of options (cursor rows). */
  options?: number;
  /** From the Nth `Enter` on, the pane is the review screen; one more Enter closes. */
  reviewAt?: number;
  /** After the first `Enter`, the next question is an ordinary one with a Type row. */
  q2Type?: boolean;
  /** No modal at all: ordinary REPL output that happens to contain an indented `Notes:` row. */
  plainOutput?: boolean;
  /** Note text reaching the field ends the question: from then on the pane is that ordinary output. */
  plainAfterText?: boolean;
  /** With `cursorOnText`: the `❯` is hidden from the third capture after the note text arrived. */
  hideCursorLater?: boolean;
  /** No option row is drawn until the first `Enter`, so the first question can't be read. */
  hideFirstQuestion?: boolean;
  /** Each capture takes this long, in ms. */
  slowCapture?: number;
  /** The focused option's preview box holds a `☐` row (a task list). */
  previewGlyph?: boolean;
  /** The pane is only this many rows tall: the top of the modal scrolls off. */
  paneRows?: number;
  /** After each advancing `Enter`, the next N captures still show the previous question. */
  staleFrames?: number;
  /** The cursor moves to this option the moment note text arrives in the field. */
  cursorOnText?: number;
  /** `n` is swallowed: the notes field never opens. */
  deadN?: boolean;
  /** `Ctrl+U` is swallowed: text in the field can't be cleared. */
  deadClear?: boolean;
  /** `paste-buffer` exits 1 and pastes nothing. */
  failPaste?: boolean;
  /** `load-buffer` takes this long, in ms. */
  slowLoad?: number;
  /** After each advancing `Enter`, the next N captures show only the bottom of the question left (its last option down). */
  partialFrames?: number;
  /** After the first `Enter` every `send-keys` fails, and the second question's notes field holds this text. */
  deadAfterEnter?: string;
  /** After an `Enter` every `capture-pane` fails. */
  failCaptureAfterEnter?: boolean;
}

interface NotesSim {
  dir: string;
  calls(): string[][];
  state(): { focused: boolean; text: string; gone: boolean; enters: number; esc: number; cursor: number; typed: string; enterCursors: number[] };
  escapes(): Array<{ focused: boolean; text: string }>;
  /** Every `send-keys` argv after `-t <session>`, flattened to the key list. */
  keys(): string[];
}

function makeNotesSim(opts: NotesSimOpts = {}): NotesSim {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-notes-sim-"));
  scratchDirs.push(dir);
  const logPath = path.join(dir, "log.jsonl");
  const statePath = path.join(dir, "state.json");
  const escPath = path.join(dir, "esc.jsonl");
  writeFileSync(statePath, JSON.stringify({ focused: false, text: opts.leftover ?? "", gone: false, enters: 0, esc: 0, buf: "", cursor: 0, typed: "", enterCursors: [], stale: 0, prev: null }));
  const script = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const cfg = ${JSON.stringify(opts)};
const raw = process.argv.slice(2);
const a = raw[0] === "-L" ? raw.slice(2) : raw;
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(a) + "\\n");
const st = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
const nOpts = cfg.options ?? 3;
const cmd = a[0];
const q2 = cfg.q2Type && st.enters >= 1 && !st.gone;
if (cfg.failCaptureAfterEnter && cmd === "capture-pane" && st.sentEnter) process.exit(1);
if (cfg.deadAfterEnter !== undefined && cmd === "send-keys" && st.enters >= 1 && a[3] === "Down") process.exit(1);
if (cmd === "send-keys" && a[a.length - 1] === "Enter") st.sentEnter = true;
if (cmd === "load-buffer") {
  st.buf = readFileSync(0, "utf8");
  if (cfg.slowLoad) Bun.sleepSync(cfg.slowLoad);
}
else if (cmd === "paste-buffer") {
  if (cfg.failPaste) process.exit(1);
  if (q2) st.typed += st.buf;
  else if (st.focused && !cfg.dropText) st.text += st.buf;
} else if (cmd === "send-keys") {
  const rest = a.slice(3);
  const last = rest[rest.length - 1];
  if (rest.includes("-l")) {
    const t = last.replace(/\\\\;$/, ";");
    if (q2) st.typed += t;
    else if (st.focused && !cfg.dropText) {
      st.text += t;
      st.sinceText = 0;
      if (cfg.cursorOnText !== undefined) st.cursor = cfg.cursorOnText;
    }
  } else if (rest.includes("C-u")) { if (st.focused && !cfg.deadClear) st.text = ""; }
  else if (last === "n") { if (cfg.deadN) { /* swallowed */ } else if (!st.focused) st.focused = true; else st.text += "n"; }
  else if (last === "Down") { if (!st.focused) st.cursor = (st.cursor + 1) % (nOpts + 1); }
  else if (last === "Up") { if (!st.focused) st.cursor = (st.cursor + nOpts) % (nOpts + 1); }
  else if (last === "Escape") {
    appendFileSync(${JSON.stringify(escPath)}, JSON.stringify({ focused: st.focused, text: st.text }) + "\\n");
    st.esc++;
    if (st.focused) st.focused = false; else st.gone = true;
  } else if (last === "Enter" && !cfg.swallowEnter) {
    st.enterCursors.push(st.cursor);
    st.prev = { cursor: st.cursor, focused: st.focused, text: st.text, qn: st.enters + 1 };
    st.stale = cfg.staleFrames ?? cfg.partialFrames ?? 0;
    st.enters++;
    if (cfg.reviewAt === undefined || st.enters > cfg.reviewAt) st.gone = true;
    else { st.focused = false; st.text = cfg.deadAfterEnter ?? ""; st.cursor = 0; }
  }
}
let view = { cursor: st.cursor, focused: st.focused, text: st.text, qn: st.enters + 1 };
if (cmd === "capture-pane" && st.sinceText !== undefined) st.sinceText++;
if (cmd === "capture-pane" && cfg.slowCapture) Bun.sleepSync(cfg.slowCapture);
const hideCursor = cfg.hideCursorLater && st.text !== "" && st.sinceText > 2;
let partial = false;
if (cmd === "capture-pane" && st.stale > 0 && st.prev) {
  view = st.prev;
  st.stale--;
  // The last old frame is a complete one again.
  partial = !!cfg.partialFrames && st.stale > 0;
}
writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(st));
if (cmd === "capture-pane") {
  const rule = "─".repeat(80);
  let pane = "";
  if (cfg.plainOutput || (cfg.plainAfterText && st.sinceText !== undefined)) pane = ["Here is the summary:", "", "    Notes: remember to rotate the keys", "", "❯ "].join("\\n");
  else if (st.gone) pane = "❯ \\n";
  else if (cfg.reviewAt !== undefined && st.enters >= cfg.reviewAt) {
    pane = [rule, "Review your answers", "", " ● Q?", "   → A", "", "❯ 1. Submit answers", "  2. Cancel"].join("\\n");
  } else if (q2) {
    const echo = st.typed === "" ? "Type something." : st.typed.split("\\n").join("\\n     ");
    pane = [rule, " ☐ Pick", "", "Pick one", "", "  1. A", "  2. B", "❯ 3. " + echo, "  4. Chat about this", rule, "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\\n");
  } else {
    const rows = [rule, " ☐ Layout", "", "Which layout do you prefer? (" + view.qn + ")", ""];
    if (!(cfg.hideFirstQuestion && st.enters === 0)) for (let i = 0; i < nOpts; i++) rows.push((view.cursor === i && !hideCursor ? "❯ " : "  ") + (i + 1) + ". Option" + (i + 1) + "                      ┌────────────────────┐");
    if (cfg.previewGlyph) rows.push("                                  │ ☐ buy milk         │", "                                  │ ☒ walk the dog     │");
    rows.push("                                  └────────────────────┘", "");
    if (!cfg.noNotesRow) {
      const state = cfg.staleEscape && st.esc >= 1 ? "empty" : view.text !== "" ? "text" : view.focused ? "empty" : "closed";
      if (state === "closed") rows.push("                                  Notes: press n to add notes");
      else if (state === "empty") rows.push("                                  Notes: Add notes on this design…");
      else {
        const lines = view.text.split("\\n");
        rows.push("                                  Notes: " + lines[0]);
        for (const l of lines.slice(1)) rows.push("                                         " + l);
      }
    }
    rows.push("", rule, "  Chat about this", "");
    rows.push(cfg.noNotesRow ? "Enter to select · ↑/↓ to navigate · Esc to cancel" : "Enter to select · ↑/↓ to navigate · n to add notes · ctrl+g to edit in Vim · Esc");
    if (!cfg.noNotesRow) rows.push("to cancel");
    pane = rows.join("\\n");
    if (cfg.paneRows) pane = pane.split("\\n").slice(-cfg.paneRows).join("\\n");
    if (partial) pane = pane.slice(pane.indexOf("  " + nOpts + ". Option"));
  }
  process.stdout.write(pane);
}
`;
  const binPath = path.join(dir, "tmux");
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  const calls = (): string[][] => {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  };
  return {
    dir,
    calls,
    state: () => JSON.parse(readFileSync(statePath, "utf8")),
    escapes: () => (existsSync(escPath) ? readFileSync(escPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    keys: () =>
      calls()
        .filter((c) => c[0] === "send-keys")
        .map((c) => c.slice(3))
        .map((r) => (r.includes("-l") ? "-l:" + r[r.length - 1] : r.includes("C-u") ? "C-u" : r[r.length - 1]!)),
  };
}

/** The `status` chunks the last `withSim` drive emitted. */
const simStatuses: string[] = [];

async function withSim<T>(sim: NotesSim, fn: (taskId: string) => Promise<T>): Promise<T> {
  const prevBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = path.join(sim.dir, "tmux");
  const taskId = `notes-${Math.random().toString(36).slice(2, 10)}`;
  const state = __forTest.installSession(taskId, path.join(sim.dir, "s.jsonl"));
  simStatuses.length = 0;
  state.lastChunk = (kind: string, text: string) => { if (kind === "status") simStatuses.push(text); };
  const restoreWaits = quickWaits();
  try {
    return await fn(taskId);
  } finally {
    restoreWaits();
    __forTest.uninstallSession(taskId);
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  }
}

const noteStep = (text: string | null, index: number): DriveStep => ({ type: "note", text, index });
const SETTLE: DriveStep = { type: "notes-settle" };
const FLAT = (...steps: DriveStep[]) => ({ steps, confirmsReview: false });

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the notes step (driver cells)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("closed field + text: n, wait for the open field, type, wait for the text, Enter", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep("use a darker shade", 1), "Enter"))).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "n", "-l:use a darker shade", "Enter"]);
    expect(sim.escapes()).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("open empty field + text: no `n`, the text goes straight in", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      // `n` first by hand (the field is open when the step starts).
      expect(await driveAskAnswers(id, FLAT("Down", noteStep("a", 1), "Enter"))).toBe(true);
    });
    // Starting closed, the first `n` is the driver's; now start open instead.
    const open = makeNotesSim();
    writeFileSync(path.join(open.dir, "state.json"), JSON.stringify({ ...open.state(), focused: true }));
    await withSim(open, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep("hello", 0), "Enter"))).toBe(true);
    });
    expect(open.keys()).toEqual(["-l:hello", "Enter"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("closed field + no note: continue, no key besides the plan's own", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep(null, 1), "Enter"))).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "Enter"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("open empty field + no note: one Escape (sent only while the empty placeholder shows), then continue", async () => {
    const sim = makeNotesSim();
    writeFileSync(path.join(sim.dir, "state.json"), JSON.stringify({ ...sim.state(), focused: true }));
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep(null, 0), "Enter"))).toBe(true);
    });
    expect(sim.keys()).toEqual(["Escape", "Enter"]);
    expect(sim.escapes()).toEqual([{ focused: true, text: "" }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("leftover text + no note: n, clear, Escape, then the pick — the leftover is gone before Enter", async () => {
    const sim = makeNotesSim({ leftover: "left over\nfrom the terminal" });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep(null, 1), "Enter"))).toBe(true);
    });
    const keys = sim.keys();
    expect(keys.slice(0, 2)).toEqual(["Down", "n"]);
    expect(keys.slice(2, -2).every((k) => k === "C-u")).toBe(true);
    expect(keys.slice(-2)).toEqual(["Escape", "Enter"]);
    expect(sim.escapes()).toEqual([{ focused: true, text: "" }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pane that still reads empty after the Escape never earns a second Escape (it would decline the question)", async () => {
    const sim = makeNotesSim({ leftover: "old", staleEscape: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep(null, 1), "Enter"))).toBe("notes-abort");
    });
    expect(sim.state().esc).toBe(1);
    expect(sim.state().gone).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("leftover text + a note: n, clear, type the note (not appended to the leftover), Enter", async () => {
    const sim = makeNotesSim({ leftover: "old" });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep("fresh", 0), "Enter"))).toBe(true);
    });
    const keys = sim.keys();
    expect(keys[0]).toBe("n");
    expect(keys.slice(-2)).toEqual(["-l:fresh", "Enter"]);
    expect(keys.includes("C-u")).toBe(true);
    expect(sim.state().text).toBe("fresh");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no notes row + a note: notes-abort; no n, text or Enter, and the first question's cursor goes back to option 1", async () => {
    const sim = makeNotesSim({ noNotesRow: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep("x", 1), "Enter"))).toBe("notes-abort");
    });
    const keys = sim.keys();
    expect(keys).not.toContain("n");
    expect(keys).not.toContain("Enter");
    expect(keys).not.toContain("Escape");
    expect(keys.some((k) => k.startsWith("-l"))).toBe(false);
    expect(keys[0]).toBe("Down");
    // Only navigation after that: the collector registers a card from option 1.
    expect(keys.slice(1).every((k) => k === "Up" || k === "Down")).toBe(true);
    expect(sim.state().gone).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no notes row + no note (an older claude): continue as before", async () => {
    const sim = makeNotesSim({ noNotesRow: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep(null, 1), "Enter"))).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "Enter"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a note that never lands: cleaned up, notes-abort, no Enter; first question → the cursor ends on option 1", async () => {
    const sim = makeNotesSim({ dropText: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", "Down", noteStep("lost", 2), "Enter"))).toBe("notes-abort");
    });
    const keys = sim.keys();
    expect(keys.includes("Enter")).toBe(false);
    // n opened it, the text was sent, then cleanup: one Escape at the empty placeholder, then Up × 2.
    expect(keys.slice(0, 4)).toEqual(["Down", "Down", "n", "-l:lost"]);
    expect(keys.filter((k) => k === "Escape")).toHaveLength(1);
    expect(keys.slice(-2)).toEqual(["Up", "Up"]);
    expect(sim.state()).toMatchObject({ focused: false, text: "", cursor: 0, gone: false });
    for (const e of sim.escapes()) expect(e).toEqual({ focused: true, text: "" });
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a note that never lands on the SECOND question: cleaned up, but no Up or Left is sent", async () => {
    const sim = makeNotesSim({ dropText: true, reviewAt: 2 });
    await withSim(sim, async (id) => {
      const plan = { steps: ["Enter", "Down", noteStep("lost", 1), "Enter", "Enter"] as DriveStep[], confirmsReview: true };
      expect(await driveAskAnswers(id, plan)).toBe("notes-abort");
    });
    const keys = sim.keys();
    expect(keys.includes("Up") || keys.includes("Left")).toBe(false);
    expect(keys.filter((k) => k === "Escape")).toHaveLength(1);
    expect(keys.filter((k) => k === "Enter")).toHaveLength(1); // only the first question's Enter
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a swallowed final Enter after a note: false, and the field was cleaned up afterwards", async () => {
    const sim = makeNotesSim({ swallowEnter: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", noteStep("typed", 1), "Enter"))).toBe(false);
    });
    const keys = sim.keys();
    expect(keys.slice(0, 3)).toEqual(["Down", "n", "-l:typed"]);
    expect(keys.includes("C-u")).toBe(true);
    expect(keys.filter((k) => k === "Escape")).toHaveLength(1);
    expect(sim.state()).toMatchObject({ focused: false, text: "" });
    for (const e of sim.escapes()) expect(e).toEqual({ focused: true, text: "" });
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("an Escape is never recorded while the field holds text or is closed (it would decline the question)", async () => {
    for (const opts of [{ leftover: "x" }, { dropText: true }, {}]) {
      const sim = makeNotesSim(opts);
      await withSim(sim, (id) => driveAskAnswers(id, FLAT(noteStep(opts.dropText ? "t" : null, 0), "Enter")));
      for (const e of sim.escapes()) expect(e).toEqual({ focused: true, text: "" });
      expect(sim.state().gone === true && sim.state().esc > 0 && sim.escapes().length === 0).toBe(false);
    }
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a single-line note ending in `;` survives (sent as `\;`)", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep("all done;", 0), "Enter"))).toBe(true);
    });
    expect(sim.keys()).toEqual(["n", "-l:all done\\;", "Enter"]);
    expect(sim.state().text).toBe("all done;");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a multi-line note is one bracketed paste (load-buffer on stdin, paste-buffer -p -r -d), never C-j keystrokes", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep("line one\nline two;\n\nafter a blank line", 0), "Enter"))).toBe(true);
    });
    const calls = sim.calls();
    const load = calls.find((c) => c[0] === "load-buffer")!;
    expect(load.slice(0, 3)).toEqual(["load-buffer", "-b", expect.stringContaining("agetor-ask-")]);
    expect(load[load.length - 1]).toBe("-");
    const paste = calls.find((c) => c[0] === "paste-buffer")!;
    expect(paste.slice(0, 4)).toEqual(["paste-buffer", "-p", "-r", "-d"]);
    expect(sim.keys().includes("-l:line one")).toBe(false);
    expect(sim.keys().some((k) => k === "C-j")).toBe(false);
    expect(sim.state().text).toBe("line one\nline two;\n\nafter a blank line");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — typed text with line breaks and the two-question order", () => {
  useQuickWaits();
  test.skipIf(AGETOR_WINDOWS_SKIP)("a multi-line typed answer is pasted into the Type row and the echo check accepts it", async () => {
    const fake = makeFakeTmux({ emptyPaneOnEnter: true });
    fake.setPane(TYPE_ROW_PANE);
    // The fake never repaints on a paste; script the echo with a pane that already shows both rows.
    const fakeBin = path.join(path.dirname(fake.logPath), "tmux");
    const original = readFileSync(fakeBin, "utf8");
    const echoed = "Pick a colour\n  3. green\n❯ 4. first line\n     second line\n  5. Chat about this\n\nEnter to select · Esc to cancel\n";
    writeFileSync(fakeBin, original.replace('appendFileSync(', `if (argv.includes("paste-buffer")) writeFileSync(${JSON.stringify(fake.panePath)}, ${JSON.stringify(echoed)});\nappendFileSync(`));
    await withDrive(fake, async ({ taskId }) => {
      const ok = await driveAskAnswers(taskId, FLAT("Down", "Down", "Down", { type: "text", text: "first line\nsecond line" }, "Enter"));
      expect(ok).toBe(true);
      expect(fake.calls().some((a) => a[0] === "paste-buffer" && a.includes("-p") && a.includes("-r") && a.includes("-d"))).toBe(true);
      expect(fake.calls().some((a) => a[0] === "send-keys" && a.includes("-l"))).toBe(false);
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a preview question with a note, then an ordinary one with a note: exact key order, one review Enter", async () => {
    const sim = makeNotesSim({ q2Type: true, reviewAt: 2 });
    await withSim(sim, async (id) => {
      // Q2's Type row sits after two options; the sim's Q2 pane shows it focused.
      const plan = {
        steps: ["Down", noteStep("n1", 1), "Enter", "Down", "Down", { type: "text", text: "B. Notes: n2" }, "Enter", "Enter"] as DriveStep[],
        confirmsReview: true,
      };
      expect(await driveAskAnswers(id, plan)).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "n", "-l:n1", "Enter", "Down", "Down", "-l:B. Notes: n2", "Enter", "Enter"]);
    expect(sim.state().enters).toBe(3);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Review M1 / S1. Claude ignores Up/Down while its notes field has focus, so a
// plan whose moves run with the field open lands on the option that was already
// focused. These drive the REAL `planAskAnswers` output into the stateful sim
// (which ignores arrows while the field is focused) and assert on the cursor
// the Enter that submits actually found.
// ────────────────────────────────────────────────────────────────────────────

const PREVIEW_SPECS = [{ question: "Which layout do you prefer?", multiSelect: false, options: ["Option1", "Option2", "Option3"], hasTypeRow: false }];

function previewPlan(pick: string, custom: string): { steps: DriveStep[]; confirmsReview: boolean } {
  const plan = planAskAnswers(PREVIEW_SPECS, [{ selected: [pick], custom }]);
  if (plan.mode !== "drive") throw new Error("expected a drive plan");
  return plan;
}

function openField(sim: NotesSim, text = ""): void {
  writeFileSync(path.join(sim.dir, "state.json"), JSON.stringify({ ...sim.state(), focused: true, text }));
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the notes field is settled before the moves, and the cursor is checked (review M1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("option 2 + a note, the field already open and empty: Enter finds the cursor on option 2", async () => {
    const sim = makeNotesSim();
    openField(sim);
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "darker"))).toBe(true);
    });
    expect(sim.state().enterCursors).toEqual([1]);
    expect(sim.state().text).toBe("darker");
    expect(sim.escapes().every((e) => e.focused && e.text === "")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("option 2 + a note, the field open and holding text: the old text is cleared, Enter finds option 2", async () => {
    const sim = makeNotesSim();
    openField(sim, "stale note");
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "fresh"))).toBe(true);
    });
    expect(sim.state().enterCursors).toEqual([1]);
    expect(sim.state().text).toBe("fresh");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("option 3, no note, the field open and holding text: cleared and closed, Enter finds option 3", async () => {
    const sim = makeNotesSim();
    openField(sim, "left from a killed core");
    await withSim(sim, async (id) => {
      const plan = planAskAnswers(PREVIEW_SPECS, [{ selected: ["Option3"] }]);
      if (plan.mode !== "drive") throw new Error("expected a drive plan");
      expect(await driveAskAnswers(id, plan)).toBe(true);
    });
    expect(sim.state().enterCursors).toEqual([2]);
    expect(sim.state().text).toBe("");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("option 1 + a note, the field open: still option 1 (the Down, Up pair runs after the field is closed)", async () => {
    const sim = makeNotesSim();
    openField(sim);
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option1", "n"))).toBe(true);
    });
    expect(sim.state().enterCursors).toEqual([0]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("closed field, option 3 + a note (the ordinary case) keeps working", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option3", "x"))).toBe(true);
    });
    expect(sim.state().enterCursors).toEqual([2]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a cursor that is not on the picked option aborts before any text or Enter: notes-abort, nothing submitted", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      // The plan says option 2, but no move was sent: the cursor is still on option 1.
      expect(await driveAskAnswers(id, FLAT(noteStep("x", 1), "Enter"))).toBe("notes-abort");
    });
    const keys = sim.keys();
    expect(keys).not.toContain("Enter");
    expect(keys.some((k) => k.startsWith("-l"))).toBe(false);
    expect(sim.state().gone).toBe(false);
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cursor check also guards a pick with no note", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep(null, 2), "Enter"))).toBe("notes-abort");
    });
    expect(sim.keys()).not.toContain("Enter");
    expect(sim.state().gone).toBe(false);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the notes field is read only while a question is on screen (review S1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("ordinary output with an indented `Notes:` row: nothing is typed, cleared or escaped, with or without a note", async () => {
    for (const note of ["a note", null]) {
      const sim = makeNotesSim({ plainOutput: true });
      await withSim(sim, async (id) => {
        // No question is on screen: the cursor cannot be confirmed, so neither shape is sent on.
        expect(await driveAskAnswers(id, FLAT(SETTLE, noteStep(note, 0), "Enter"))).toBe("notes-abort");
      });
      const keys = sim.keys();
      for (const bad of ["n", "Escape", "C-u"]) expect(keys).not.toContain(bad);
      expect(keys.some((k) => k.startsWith("-l"))).toBe(false);
      expect(sim.escapes()).toEqual([]);
    }
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a note that was typed and then a question gone from the screen: the cleanup sends no Escape or Ctrl+U into ordinary output", async () => {
    const sim = makeNotesSim({ plainAfterText: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(noteStep("x", 0), "Enter"))).toBe("notes-abort");
    });
    // The note was typed, and nothing at all followed it.
    expect(sim.keys()).toEqual(["n", "-l:x"]);
  }, 60_000);
});

// ────────────────────────────────────────────────────────────────────────────
// Review round 2 (M2, M3, S4, S5, S6): the cursor check must not turn a correct
// answer into a `notes-abort`, and the settle step must not act on an old frame.
// ────────────────────────────────────────────────────────────────────────────

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — a `☐` inside the focused preview (review M2)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the pick lands: the region still starts at the modal's own header, so the cursor is readable", async () => {
    for (const note of ["keep it narrow", null]) {
      const sim = makeNotesSim({ previewGlyph: true });
      await withSim(sim, async (id) => {
        expect(await driveAskAnswers(id, previewPlan("Option2", note ?? ""))).toBe(true);
      });
      expect(sim.state().enterCursors).toEqual([1]);
      expect(sim.state().text).toBe(note ?? "");
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — option rows scrolled off by a long note (review M3)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a five-line note on a 14-row pane is kept and sent: an unreadable cursor is not a wrong option", async () => {
    const sim = makeNotesSim({ paneRows: 14 });
    const note = "one\ntwo\nthree\nfour\nfive";
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", note))).toBe(true);
    });
    expect(sim.state().enterCursors).toEqual([1]);
    expect(sim.state().text).toBe(note);
    expect(sim.keys()).not.toContain("C-u");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cursor on a DIFFERENT option after the note landed is still an abort, nothing submitted", async () => {
    // The cursor is on option 2 while the note is typed, and on option 3 once it landed.
    const sim = makeNotesSim({ cursorOnText: 2 });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "x"))).toBe("notes-abort");
    });
    const keys = sim.keys();
    // The note really was typed, so this is the check after it, not the one before.
    expect(keys.slice(0, 3)).toEqual(["Down", "n", "-l:x"]);
    expect(keys).not.toContain("Enter");
    // The note is taken back out, and the cursor ends on option 1 for the next card.
    expect(sim.state()).toMatchObject({ focused: false, text: "", cursor: 0, gone: false });
    expect(sim.escapes()).toEqual([{ focused: true, text: "" }]);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — what the pane can't show is never taken as a yes", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a wrong option seen after the note landed stays wrong when the next frames hide the cursor", async () => {
    const sim = makeNotesSim({ cursorOnText: 2, hideCursorLater: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "x"))).toBe("notes-abort");
    });
    expect(sim.keys().slice(0, 3)).toEqual(["Down", "n", "-l:x"]);
    expect(sim.keys()).not.toContain("Enter");
  }, 30_000);

  const twoNotes = (first: string) => ({
    steps: [SETTLE, "Down", noteStep(first, 1), "Enter", SETTLE, "Down", noteStep("n2", 1), "Enter", "Enter"] as DriveStep[],
    confirmsReview: true,
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a note that hides every option at its Enter: the settle still waits out the old question's frames", async () => {
    const sim = makeNotesSim({ reviewAt: 2, staleFrames: 4, paneRows: 14 });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, twoNotes("one\ntwo\nthree\nfour\nfive\nsix"))).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "n", "Enter", "Down", "n", "-l:n2", "Enter", "Enter"]);
    expect(sim.state().enterCursors).toEqual([1, 1, 0]);
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a first question that was never readable: the next settle is a notes-abort, with no key after the Enter", async () => {
    const sim = makeNotesSim({ reviewAt: 2, hideFirstQuestion: true });
    await withSim(sim, async (id) => {
      const plan = { steps: ["Enter", SETTLE, "Down", noteStep("n2", 1), "Enter", "Enter"] as DriveStep[], confirmsReview: true };
      expect(await driveAskAnswers(id, plan)).toBe("notes-abort");
    });
    expect(sim.keys()).toEqual(["Enter"]);
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a session replaced while the question is read before an Enter: the Enter is not sent", async () => {
    const sim = makeNotesSim({ reviewAt: 2, slowCapture: 400 });
    await withSim(sim, async (id) => {
      const plan = { steps: ["Enter", SETTLE, noteStep(null, 0), "Enter", "Enter"] as DriveStep[], confirmsReview: true };
      const drive = driveAskAnswers(id, plan);
      const deadline = Date.now() + 20_000;
      while (!sim.calls().some((c) => c[0] === "capture-pane")) {
        if (Date.now() > deadline) throw new Error("the pane was never read");
        await realSleep(5);
      }
      __forTest.installSession(id, path.join(sim.dir, "respawned.jsonl"));
      expect(await drive).toBe(false);
    });
    expect(sim.keys()).toEqual([]);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — a notes field that does not obey (plan I4, I5)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("`n` is swallowed and the field never opens: no text, Ctrl+U, Escape or Enter is sent", async () => {
    const sim = makeNotesSim({ deadN: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "never typed"))).toBe("notes-abort");
    });
    const keys = sim.keys();
    expect(keys.slice(0, 2)).toEqual(["Down", "n"]);
    // With the field closed, letters are hotkeys and an Escape declines the question.
    // Only the cursor's way back to option 1 may follow.
    expect(keys.slice(2)).toEqual(["Up"]);
    // A slow machine gets the full 2 s for the field to show before the drive gives up.
    expect(requestedWaits.filter((ms) => ms === 100).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2_000);
    expect(sim.state()).toMatchObject({ text: "", cursor: 0, gone: false });
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("leftover text that can't be cleared: the Ctrl+U rounds are bounded, and no Escape, note or Enter follows", async () => {
    const sim = makeNotesSim({ leftover: "old words", deadClear: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "new note"))).toBe("notes-abort");
    });
    const keys = sim.keys();
    expect(keys[0]).toBe("n");
    // 25 rounds in the settle step, then 25 in the cleanup. Nothing else is ever sent:
    // the pick would have carried "old words" under the user's name.
    expect(keys.slice(1)).toEqual(Array(50).fill("C-u"));
    expect(sim.escapes()).toEqual([]);
    expect(sim.state()).toMatchObject({ enters: 0, gone: false });
  }, 120_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a paste tmux refuses: the buffer holding the note is deleted, notes-abort, nothing submitted", async () => {
    const sim = makeNotesSim({ failPaste: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, previewPlan("Option2", "line one\nline two"))).toBe("notes-abort");
    });
    const calls = sim.calls();
    const load = calls.find((c) => c[0] === "load-buffer")!;
    const buffer = load[load.indexOf("-b") + 1]!;
    // `paste-buffer -d` only drops the buffer when the paste works.
    expect(calls.filter((c) => c[0] === "delete-buffer")).toEqual([["delete-buffer", "-b", buffer]]);
    expect(sim.keys()).not.toContain("Enter");
    expect(sim.state()).toMatchObject({ focused: false, text: "", cursor: 0, gone: false });
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the session is replaced while a note is being confirmed", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a respawn reuses the tmux name, so no cleanup key may follow: false, not notes-abort", async () => {
    // The text never shows, so the drive is inside its 2 s wait when the session is swapped.
    const sim = makeNotesSim({ dropText: true });
    await withSim(sim, async (id) => {
      const drive = driveAskAnswers(id, previewPlan("Option2", "typed"));
      const deadline = Date.now() + 20_000;
      while (!sim.keys().includes("-l:typed")) {
        if (Date.now() > deadline) throw new Error("the note was never typed");
        await Bun.sleep(10);
      }
      __forTest.installSession(id, path.join(sim.dir, "respawned.jsonl"));
      expect(await drive).toBe(false);
    });
    // No Ctrl+U, Escape, Up or Enter: those would reach the new session's screen.
    expect(sim.keys()).toEqual(["Down", "n", "-l:typed"]);
    expect(simStatuses).toEqual([]);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — a paste, a cleanup and a verify that must not trust the screen they started on", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a session replaced while the buffer loads: the note or typed answer is not pasted, the buffer is deleted, false", async () => {
    const cases: Array<[NotesSimOpts, DriveStep[]]> = [
      [{}, [noteStep("one\ntwo", 0), "Enter"]],
      [{ q2Type: true, reviewAt: 2 }, ["Enter", "Down", "Down", { type: "text", text: "one\ntwo" }, "Enter"]],
    ];
    for (const [opts, steps] of cases) {
      const sim = makeNotesSim({ ...opts, slowLoad: 500 });
      await withSim(sim, async (id) => {
        const drive = driveAskAnswers(id, FLAT(...steps));
        const deadline = Date.now() + 20_000;
        while (!sim.calls().some((c) => c[0] === "load-buffer")) {
          if (Date.now() > deadline) throw new Error("the buffer was never loaded");
          await realSleep(5);
        }
        __forTest.installSession(id, path.join(sim.dir, "respawned.jsonl"));
        // Not "typed-abort": that would send the old answer to the new session as a message.
        expect(await drive).toBe(false);
      });
      expect(sim.calls().some((c) => c[0] === "paste-buffer")).toBe(false);
      expect(sim.calls().filter((c) => c[0] === "delete-buffer")).toHaveLength(1);
    }
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a drive that fails after question 1's note was sent does not touch the notes field of question 2", async () => {
    const sim = makeNotesSim({ reviewAt: 2, deadAfterEnter: "typed by hand" });
    await withSim(sim, async (id) => {
      const plan = { steps: [SETTLE, "Down", noteStep("n1", 1), "Enter", "Down", "Enter", "Enter"] as DriveStep[], confirmsReview: true };
      expect(await driveAskAnswers(id, plan)).toBe(false);
    });
    expect(sim.keys()).toEqual(["Down", "n", "-l:n1", "Enter", "Down"]);
    expect(sim.state().text).toBe("typed by hand");
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("captures that fail after the last Enter are not a closed modal: false", async () => {
    const sim = makeNotesSim({ failCaptureAfterEnter: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT("Down", "Enter"))).toBe(false);
    });
    expect(sim.keys()).toEqual(["Down", "Enter"]);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the planner's own multi-question plans", () => {
  function plan(specs: Parameters<typeof planAskAnswers>[0], answers: Parameters<typeof planAskAnswers>[1]) {
    const p = planAskAnswers(specs, answers);
    if (p.mode !== "drive") throw new Error(`expected a drive plan, got ${JSON.stringify(p)}`);
    return p;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a preview question with a note, then an ordinary one with a note: each answer lands and the review is confirmed once", async () => {
    const sim = makeNotesSim({ q2Type: true, reviewAt: 2 });
    const ordinary = { question: "Pick one", multiSelect: false, options: ["A", "B"], hasTypeRow: true };
    await withSim(sim, async (id) => {
      const p = plan([...PREVIEW_SPECS, ordinary], [{ selected: ["Option3"], custom: "n1" }, { selected: ["B"], custom: "two\nlines" }]);
      expect(await driveAskAnswers(id, p)).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "Down", "n", "-l:n1", "Enter", "Down", "Down", "Enter", "Enter"]);
    expect(sim.state().enterCursors[0]).toBe(2);
    expect(sim.state().typed).toBe("B. Notes: two\nlines");
    expect(sim.state()).toMatchObject({ enters: 3, gone: true });
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("two preview questions with the same option labels: a plain pick, then option 1 with a note", async () => {
    const sim = makeNotesSim({ reviewAt: 2 });
    const second = { ...PREVIEW_SPECS[0]!, question: "And on mobile?" };
    await withSim(sim, async (id) => {
      const p = plan([...PREVIEW_SPECS, second], [{ selected: ["Option3"] }, { selected: ["Option1"], custom: "n2" }]);
      expect(await driveAskAnswers(id, p)).toBe(true);
    });
    // Option 1 needs its Down, Up before `n`, or claude records "(no option selected)".
    expect(sim.keys()).toEqual(["Down", "Down", "Enter", "Down", "Up", "n", "-l:n2", "Enter", "Enter"]);
    expect(sim.state().enterCursors.slice(0, 2)).toEqual([2, 0]);
    expect(sim.state().gone).toBe(true);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the settle step waits for the next question (review S4)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a stale frame of question 1 after its Enter is not acted on: no n, Ctrl+U or Escape reaches question 2", async () => {
    const sim = makeNotesSim({ reviewAt: 2, staleFrames: 4 });
    await withSim(sim, async (id) => {
      const plan = {
        steps: [SETTLE, "Down", noteStep("n1", 1), "Enter", SETTLE, "Down", noteStep("n2", 1), "Enter", "Enter"] as DriveStep[],
        confirmsReview: true,
      };
      expect(await driveAskAnswers(id, plan)).toBe(true);
    });
    expect(sim.keys()).toEqual(["Down", "n", "-l:n1", "Enter", "Down", "n", "-l:n2", "Enter", "Enter"]);
    expect(sim.state().enterCursors).toEqual([1, 1, 0]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a partial frame of question 1 (its bottom option rows only), then a complete one, is not question 2", async () => {
    for (const partialFrames of [4, 1000]) {
      const sim = makeNotesSim({ reviewAt: 2, partialFrames });
      const plan = { steps: [SETTLE, "Down", noteStep("n1", 1), "Enter", SETTLE, "Down", noteStep("n2", 1), "Enter", "Enter"] as DriveStep[], confirmsReview: true };
      await withSim(sim, async (id) => {
        expect(await driveAskAnswers(id, plan)).toBe(partialFrames === 4 ? true : "notes-abort");
      });
      const first = ["Down", "n", "-l:n1", "Enter"];
      expect(sim.keys()).toEqual(partialFrames === 4 ? [...first, "Down", "n", "-l:n2", "Enter", "Enter"] : first);
    }
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a second question that never appears is a notes-abort, not a settle of the old screen", async () => {
    const sim = makeNotesSim({ reviewAt: 2, staleFrames: 1000 });
    let result: unknown;
    await withSim(sim, async (id) => {
      const plan = { steps: [SETTLE, "Down", noteStep("n1", 1), "Enter", SETTLE, "Down", noteStep("n2", 1), "Enter", "Enter"] as DriveStep[], confirmsReview: true };
      result = await driveAskAnswers(id, plan);
    });
    expect(result).toBe("notes-abort");
    expect(sim.keys()).toEqual(["Down", "n", "-l:n1", "Enter"]);
  }, 60_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — a failed note after the settle step closed an open field (review S5)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the cleanup closes the field the note step re-opened: a second Escape is allowed once the field was seen closed", async () => {
    const sim = makeNotesSim({ dropText: true });
    openField(sim);
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(SETTLE, "Down", noteStep("x", 1), "Enter"))).toBe("notes-abort");
    });
    expect(sim.state().focused).toBe(false);
    expect(sim.escapes()).toEqual([{ focused: true, text: "" }, { focused: true, text: "" }]);
    expect(sim.keys()).not.toContain("Enter");
  }, 60_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("driveAskAnswers — the abort status says what was not delivered (review S6)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a note that could not be confirmed says `note not delivered`", async () => {
    const sim = makeNotesSim({ dropText: true });
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(SETTLE, "Down", noteStep("x", 1), "Enter"))).toBe("notes-abort");
    });
    expect(simStatuses.some((t) => t.startsWith("note not delivered"))).toBe(true);
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a plain pick that could not be confirmed does not mention a note", async () => {
    const sim = makeNotesSim();
    await withSim(sim, async (id) => {
      expect(await driveAskAnswers(id, FLAT(SETTLE, noteStep(null, 2), "Enter"))).toBe("notes-abort");
    });
    expect(simStatuses.length).toBe(1);
    expect(simStatuses[0]).toStartWith("answer not sent");
    expect(simStatuses[0]).not.toContain("note not delivered");
  }, 60_000);
});
