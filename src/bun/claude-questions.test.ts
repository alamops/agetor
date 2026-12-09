// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ASK_TYPED_ANSWER_MAX_CHARS,
  detectAskModal,
  extractFocusedPreview,
  formatAnswersMessage,
  isLossyAskPane,
  isTabbedAskModal,
  paneWrapRisk,
  parseAskModal,
  parseModalPane,
  planAskAnswers,
  readNotesField,
  readQuestionNotesField,
  stripPreviewColumn,
  type AskAnswer,
  type AskQuestionSpec,
} from "./claude-questions.ts";

/** Real tmux pane captures of claude-code 2.1.161's AskUserQuestion modal,
 *  recorded live (see the module header). These are the ground truth the
 *  detector/parser must keep handling across refactors. */
const fx = (name: string): string =>
  readFileSync(path.join(import.meta.dir, "fixtures", "askuserquestion", `${name}.txt`), "utf8");

describe.skipIf(AGETOR_WINDOWS_SKIP)("detectAskModal", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("flat single-select question screen → 'question'", () => {
    expect(detectAskModal(fx("single_select"))).toBe("question");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("single-select-with-Other question screen → 'question'", () => {
    expect(detectAskModal(fx("single_with_other"))).toBe("question");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("multi-question multiSelect screen → 'question'", () => {
    expect(detectAskModal(fx("multi_initial_toppings"))).toBe("question");
    expect(detectAskModal(fx("multi_toppings_toggled"))).toBe("question");
    expect(detectAskModal(fx("multi_size_tab"))).toBe("question");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("review/submit screen → 'review'", () => {
    expect(detectAskModal(fx("review_submit"))).toBe("review");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2.1.284: footer wrapped across two rows (`Esc to` / `cancel`) still detects", () => {
    expect(detectAskModal(fx("v284_footer_wrapped"))).toBe("question");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2.1.284: review screen → 'review'", () => {
    expect(detectAskModal(fx("v284_review"))).toBe("review");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2.1.284: post-decline screen (typed `purple` in the composer) is not a modal", () => {
    expect(detectAskModal(fx("v284_typed_single"))).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("ordinary REPL output is not a modal", () => {
    expect(detectAskModal("just some normal assistant text\n❯ \n? for shortcuts")).toBeNull();
    // A plain numbered list (no 'Chat about this' escape hatch) must not match.
    expect(detectAskModal("Steps:\n  1. do a thing\n  2. do another\n")).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("isTabbedAskModal", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("flat single-select is not tabbed", () => {
    expect(isTabbedAskModal(fx("single_select"))).toBe(false);
    expect(isTabbedAskModal(fx("single_with_other"))).toBe(false);
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("multiSelect / multi-question is tabbed (checkbox + Submit tab)", () => {
    expect(isTabbedAskModal(fx("multi_initial_toppings"))).toBe(true);
    expect(isTabbedAskModal(fx("multi_size_tab"))).toBe(true); // single-select tab but Submit tab present
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseAskModal", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("returns kind + tabbed + a non-empty paneText + stable fingerprint", () => {
    const p = parseAskModal(fx("multi_initial_toppings"));
    expect(p).not.toBeNull();
    expect(p!.kind).toBe("question");
    expect(p!.tabbed).toBe(true);
    expect(p!.paneText).toContain("Pick toppings");
    expect(p!.fingerprint).toMatch(/^[0-9a-f]{40}$/);
    // Deterministic for the same pane.
    expect(parseAskModal(fx("multi_initial_toppings"))!.fingerprint).toBe(p!.fingerprint);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("review screen parses as tabbed review", () => {
    const p = parseAskModal(fx("review_submit"));
    expect(p!.kind).toBe("review");
    expect(p!.tabbed).toBe(true);
    expect(p!.paneText).toContain("Submit answers");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("distinct panes get distinct fingerprints", () => {
    expect(parseAskModal(fx("multi_initial_toppings"))!.fingerprint)
      .not.toBe(parseAskModal(fx("multi_toppings_toggled"))!.fingerprint);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("stripPreviewColumn — removes the side-by-side preview box from a row", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("cuts the box off an option row at the gutter", () => {
    expect(stripPreviewColumn("❯ 1. One combined line            ┌──────────────┐"))
      .toBe("❯ 1. One combined line");
    expect(stripPreviewColumn("  2. Separate name + flag         │ Cancelled by: X │"))
      .toBe("  2. Separate name + flag");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("blanks an indented box continuation row entirely", () => {
    expect(stripPreviewColumn("                                  │ — or — │")).toBe("");
    expect(stripPreviewColumn("                                  ├─── ✂ ─── 2 lines hidden ───┤")).toBe("");
    expect(stripPreviewColumn("                                  └──────────────┘")).toBe("");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("preserves a full-width separator row (horizontals at column 0)", () => {
    const sep = "─".repeat(60);
    expect(stripPreviewColumn(sep)).toBe(sep);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("leaves a label that merely contains a lone box char after a gap (≥2 box-char guard)", () => {
    // A real panel row has both borders; a label with a single stray `│` does not.
    expect(stripPreviewColumn("  1. Use A  │ B layout")).toBe("  1. Use A  │ B layout");
    // …but two box chars after the gutter still strip (defends the real case).
    expect(stripPreviewColumn("  1. Use A  │ B │")).toBe("  1. Use A");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("rows with no preview box are returned unchanged", () => {
    expect(stripPreviewColumn("❯ 1. Red")).toBe("❯ 1. Red");
    expect(stripPreviewColumn("  One main model with others as failover/cost backups.")).toBe(
      "  One main model with others as failover/cost backups.",
    );
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — reads the visible question off the pane", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("flat single-select (Color): question + options, no tab bar, not multiSelect", () => {
    const p = parseModalPane(fx("single_select"))!;
    expect(p.tabbed).toBe(false);
    expect(p.tabHeaders).toEqual([]);
    expect(p.questionText).toBe("Which color do you prefer?");
    expect(p.multiSelect).toBe(false);
    expect(p.options.map((o) => o.label)).toEqual(["Red", "Green", "Blue"]);
    expect(p.options.every((o) => !o.checked)).toBe(true);
    expect(p.cursorIndex).toBe(0);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("flat single-select with Other (Name): excludes 'Type something' + 'Chat about this'", () => {
    const p = parseModalPane(fx("single_with_other"))!;
    expect(p.questionText).toBe("What is your name?");
    expect(p.options.map((o) => o.label)).toEqual(["Alice", "Bob"]);
    expect(p.multiSelect).toBe(false);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a bare unnumbered `Chat about this` row under the last option is never folded into its description", () => {
    const pane = [
      " Which color do you prefer?",
      "",
      " ❯ 1. Red",
      "      A warm color",
      "   2. Green",
      "      A cool color",
      "  Chat about this",
      "",
      " Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n");
    const p = parseModalPane(pane)!;
    expect(p).not.toBeNull();
    expect(p.questionText).toBe("Which color do you prefer?");
    expect(p.options.map((o) => o.label)).toEqual(["Red", "Green"]);
    expect(p.options[0]!.description).toBe("A warm color");
    expect(p.options[1]!.description).toBe("A cool color");
    const bare = parseModalPane(pane.replace("      A cool color\n", ""))!;
    expect(bare.options[1]!.description).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("wrapped question + wrapped description: gathers every hard-wrapped row, not just the tail", () => {
    const p = parseModalPane(fx("single_wrapped_question"))!;
    // The full question spans two pane rows; the old parser kept only the tail
    // ("OpenAI). How are they used?").
    expect(p.questionText).toBe(
      "There are 5+ AI providers wired up (Vision, Translate, Gemini, Mistral, Groq, OpenAI). How are they used?",
    );
    expect(p.options.map((o) => o.label)).toEqual([
      "Primary + fallbacks", "Task-specialized", "Experimental",
    ]);
    expect(p.options[0]!.description).toBe("One main model with others as failover/cost backups.");
    // option 2's description hard-wraps across two rows → joined into one.
    expect(p.options[1]!.description).toBe(
      "Each provider handles a specific job (OCR vs translate vs explain vs chat).",
    );
    expect(p.multiSelect).toBe(false);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("truncated top: header/question/option-1 scrolled off-screen → complete: false", () => {
    // Same underlying modal as single_wrapped_question, but the capture starts
    // mid-option-1's wrapped description (the header, question, and "1. Primary
    // + fallbacks" row are off the top of a short pane). This is the exact shape
    // that used to mis-drive an answer: option 1 disappears from the card and
    // its leftover description line gets scooped up as the "question".
    const p = parseModalPane(fx("truncated_top"))!;
    expect(p.complete).toBe(false);
    // Document the corruption this guards against, so a future refactor that
    // "fixes" the symptom without fixing the underlying completeness check
    // gets caught here too.
    expect(p.options.map((o) => o.label)).toEqual(["Task-specialized", "Experimental"]);
    expect(p.questionText).not.toBe(
      "There are 5+ AI providers wired up (Vision, Translate, Gemini, Mistral, Groq, OpenAI). How are they used?",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("pane fallback: TUI collapse markers ('✂ N lines hidden') + 'Notes:' rows never leak into descriptions", () => {
    const pane = [
      " ☐ Scope",
      "",
      "How far should this go?",
      "",
      "❯ 1. Plugins + curated built-ins",
      "  Enumerate plugins and a curated list.",
      "  ✂ 5 lines hidden",
      "  2. Plugins only",
      "  Enumerate enabled-plugin items only.",
      "Notes: press n to add notes",
      "  3. Type something.",
      "──────────────────────────────────────",
      "  4. Chat about this",
      "",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n");
    const p = parseModalPane(pane)!;
    expect(p.options.map((o) => o.label)).toEqual(["Plugins + curated built-ins", "Plugins only"]);
    expect(p.options[0]!.description).toBe("Enumerate plugins and a curated list.");
    expect(p.options[1]!.description).toBe("Enumerate enabled-plugin items only.");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("side-by-side `preview` panel: the example box never bleeds into option labels/descriptions", () => {
    // capture-pane flattens claude's side-by-side preview layout so the
    // box-drawn example panel lands on the SAME rows as the options (to the
    // right). Before the fix, option 2 rendered as
    // "Full-width row below shift  │ Supervisor block (240px), 2 stacked lines: │".
    const p = parseModalPane(fx("multi_preview_panel"))!;
    expect(p.tabbed).toBe(true);
    expect(p.tabHeaders).toEqual(["Layout", "Display", "Extras"]);
    expect(p.questionText).toBe("Where should the new cancellation detail row go?");
    expect(p.multiSelect).toBe(false);
    expect(p.options.map((o) => o.label)).toEqual([
      "Inside the merged cell", "Full-width row below shift",
    ]);
    // No preview text, box-drawing chars, or collapse markers anywhere.
    for (const o of p.options) {
      expect(o.description ?? "").not.toContain("Supervisor block");
      expect(`${o.label} ${o.description ?? ""}`).not.toMatch(/[┌┐└┘├┤┬┴┼│✂]/);
      expect(`${o.label} ${o.description ?? ""}`).not.toContain("lines hidden");
    }
    expect(p.options.every((o) => o.description === undefined)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("tabbed multiSelect (Toppings): tab headers, checkbox options, multiSelect=true", () => {
    const p = parseModalPane(fx("multi_initial_toppings"))!;
    expect(p.tabbed).toBe(true);
    expect(p.tabHeaders).toEqual(["Toppings", "Size"]);
    expect(p.questionText).toBe("Pick toppings");
    expect(p.multiSelect).toBe(true);
    expect(p.options.map((o) => o.label)).toEqual(["Cheese", "Ham", "Mushroom"]);
    expect(p.options.every((o) => !o.checked)).toBe(true);
    expect(p.cursorIndex).toBe(0);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("tabbed single-select tab (Size): same tab bar, no checkboxes", () => {
    const p = parseModalPane(fx("multi_size_tab"))!;
    expect(p.tabbed).toBe(true);
    expect(p.tabHeaders).toEqual(["Toppings", "Size"]);
    expect(p.questionText).toBe("Pick a size");
    expect(p.multiSelect).toBe(false);
    expect(p.options.map((o) => o.label)).toEqual(["Small", "Large"]);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("toggled checkboxes: cursor on option 3 doesn't affect completeness (based on option 1, not the cursor)", () => {
    const p = parseModalPane(fx("multi_toppings_toggled"))!;
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("toggled checkboxes are reflected in `checked`", () => {
    const p = parseModalPane(fx("multi_toppings_toggled"))!;
    const byLabel = Object.fromEntries(p.options.map((o) => [o.label, o.checked]));
    expect(byLabel).toEqual({ Cheese: false, Ham: true, Mushroom: true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns null on the review screen and on ordinary output", () => {
    expect(parseModalPane(fx("review_submit"))).toBeNull();
    expect(parseModalPane("just some text\n1. not a real modal\n")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("side-by-side preview panel: clean labels (no bleed) + focused option's full preview", () => {
    // Real 2.1.170 capture, pane grown so the 12-line preview is not collapsed.
    const p = parseModalPane(fx("single_preview_full"))!;
    expect(p.options.map((o) => o.label)).toEqual(["Single-select only (v1)", "Both layouts"]);
    expect(p.cursorIndex).toBe(0);
    // The box never bled into the label.
    expect(p.options[0]!.label).not.toContain("│");
    expect(p.options[0]!.label).not.toContain("┌");
    // Focused (cursor) option carries its full preview; the other does not (its
    // panel isn't on this frame — the caller navigates to capture it).
    expect(p.options[0]!.preview).toBe(
      Array.from({ length: 12 }, (_, i) => `preview probe line ${String(i + 1).padStart(2, "0")}`).join("\n"),
    );
    expect(p.options[0]!.previewTruncated).toBe(false);
    expect(p.options[1]!.preview).toBeUndefined();
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("collapsed preview panel: marker flips previewTruncated, partial text kept, labels clean", () => {
    const p = parseModalPane(fx("single_preview_truncated"))!;
    expect(p.options.map((o) => o.label)).toEqual(["Cap ~40 rows", "Cap ~80 rows", "Fit to tallest preview"]);
    expect(p.options[0]!.preview).toBe("line 1 of 3");
    expect(p.options[0]!.previewTruncated).toBe(true);
    // The "├── ✂ N lines hidden ──┤" divider never leaked into a label.
    expect(p.options.every((o) => !o.label.includes("✂"))).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("extractFocusedPreview", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("pulls the full preview from the side panel of a grown capture", () => {
    const got = extractFocusedPreview(fx("single_preview_full").split("\n"));
    expect(got?.truncated).toBe(false);
    expect(got?.text.split("\n").length).toBe(12);
    expect(got?.text.startsWith("preview probe line 01")).toBe(true);
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("flags truncation when the TUI collapsed the panel", () => {
    const got = extractFocusedPreview(fx("single_preview_truncated").split("\n"));
    expect(got).toEqual({ text: "line 1 of 3", truncated: true });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("preserves interior blank lines and ASCII-art leading indent", () => {
    const pane = [
      "❯ 1. Logo                ┌────────────────────┐",
      "  2. Other               │  ███ wide          │",
      "                         │                    │",
      "                         │ narrow             │",
      "                         └────────────────────┘",
      "  3. Chat about this",
      "Enter to select · Esc to cancel",
    ];
    expect(extractFocusedPreview(pane)).toEqual({ text: " ███ wide\n\nnarrow", truncated: false });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("returns null when no panel is present", () => {
    expect(extractFocusedPreview(["❯ 1. Red", "  2. Green", "Esc to cancel"])).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planAskAnswers — drive sequences", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("single single-select question submits on the option Enter (no review)", () => {
    const specs: AskQuestionSpec[] = [
      { question: "Which color?", multiSelect: false, options: ["Red", "Green", "Blue"] },
    ];
    const answers: AskAnswer[] = [{ selected: ["Green"] }];
    const plan = planAskAnswers(specs, answers);
    expect(plan.mode).toBe("drive");
    // Green = index 1 → Down once, Enter. Flat single-select ⇒ NO trailing submit Enter.
    expect(plan).toEqual({ mode: "drive", steps: ["Down", "Enter"], confirmsReview: false });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("first option of a flat single-select needs no arrow", () => {
    const plan = planAskAnswers(
      [{ question: "q", multiSelect: false, options: ["Red", "Green"] }],
      [{ selected: ["Red"] }],
    );
    expect(plan).toEqual({ mode: "drive", steps: ["Enter"], confirmsReview: false });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("captured multi example: Toppings[Ham,Mushroom] + Size[Large]", () => {
    // This is the exact scenario the live capture walked through.
    const specs: AskQuestionSpec[] = [
      { question: "Pick toppings", multiSelect: true, options: ["Cheese", "Ham", "Mushroom"] },
      { question: "Pick a size", multiSelect: false, options: ["Small", "Large"] },
    ];
    const answers: AskAnswer[] = [
      { selected: ["Ham", "Mushroom"] },
      { selected: ["Large"] },
    ];
    const plan = planAskAnswers(specs, answers);
    // Toppings: cursor 0→1 (Ham) Down,Enter ; 1→2 (Mushroom) Down,Enter ; Right.
    // Size: 0→1 (Large) Down,Enter (auto-advances to Submit). Trailing Enter submits.
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Enter", "Down", "Enter", "Right", "Down", "Enter", "Enter"],
      confirmsReview: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("single multiSelect question: toggles, advance to Submit, confirm", () => {
    const specs: AskQuestionSpec[] = [
      { question: "Pick toppings", multiSelect: true, options: ["Cheese", "Ham", "Mushroom"] },
    ];
    const plan = planAskAnswers(specs, [{ selected: ["Cheese", "Mushroom"] }]);
    // Cheese idx0 (no arrow) Enter ; 0→2 Down,Down,Enter ; Right (to Submit) ; Enter (submit).
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Enter", "Down", "Down", "Enter", "Right", "Enter"],
      confirmsReview: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("multiSelect picks are toggled in option order regardless of click order", () => {
    const specs: AskQuestionSpec[] = [
      { question: "q", multiSelect: true, options: ["A", "B", "C", "D"] },
    ];
    const planAsc = planAskAnswers(specs, [{ selected: ["B", "D"] }]);
    const planDesc = planAskAnswers(specs, [{ selected: ["D", "B"] }]);
    expect(planAsc).toEqual(planDesc);
    // B idx1 Down,Enter ; 1→3 Down,Down,Enter ; Right ; Enter.
    expect(planAsc).toEqual({
      mode: "drive",
      steps: ["Down", "Enter", "Down", "Down", "Enter", "Right", "Enter"],
      confirmsReview: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two single-select questions each auto-advance, then submit", () => {
    const specs: AskQuestionSpec[] = [
      { question: "q1", multiSelect: false, options: ["A", "B"] },
      { question: "q2", multiSelect: false, options: ["X", "Y", "Z"] },
    ];
    const plan = planAskAnswers(specs, [{ selected: ["B"] }, { selected: ["Z"] }]);
    // q1: Down,Enter(auto-advance) ; q2: Down,Down,Enter(auto-advance to Submit) ; Enter(submit).
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Enter", "Down", "Down", "Enter", "Enter"],
      confirmsReview: true,
    });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planAskAnswers — message fallbacks", () => {
  const specs: AskQuestionSpec[] = [
    { question: "Which color?", multiSelect: false, options: ["Red", "Green", "Blue"] },
  ];

  // A typed custom answer is DRIVEN through the native "Type something" row
  // (2.1.284), line breaks included (2.1.337 notes work). What still falls back
  // for custom text is the untypeable cases (control characters / over-long).
  test.skipIf(AGETOR_WINDOWS_SKIP)("multi-line custom answer is driven: line breaks are allowed", () => {
    const plan = planAskAnswers(specs, [{ selected: [], custom: "Magenta\nor pink" }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Down", "Down", { type: "text", text: "Magenta\nor pink" }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("custom text alongside a pick is a note: one answer, `Red. Notes: …`", () => {
    const plan = planAskAnswers(specs, [{ selected: ["Red"], custom: "or maybe pink" }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Down", "Down", { type: "text", text: "Red. Notes: or maybe pink" }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("empty answer → message mode (native requires an answer)", () => {
    const plan = planAskAnswers(specs, [{ selected: [] }]);
    expect(plan.mode).toBe("message");
    if (plan.mode === "message") expect(plan.reason).toBe("empty-answer");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("unknown option label → message mode (never drive a blind keypress)", () => {
    const plan = planAskAnswers(specs, [{ selected: ["Chartreuse"] }]);
    expect(plan.mode).toBe("message");
    if (plan.mode === "message") expect(plan.reason).toBe("unknown-option");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("arity mismatch (answers vs questions) → message mode", () => {
    const plan = planAskAnswers(specs, []);
    expect(plan.mode).toBe("message");
    if (plan.mode === "message") expect(plan.reason).toBe("arity-mismatch");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("formatAnswersMessage", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("joins multi-select picks and includes custom text", () => {
    const specs: AskQuestionSpec[] = [
      { question: "Pick toppings", multiSelect: true, options: ["Cheese", "Ham"] },
      { question: "Anything else?", multiSelect: false, options: ["No"] },
    ];
    const msg = formatAnswersMessage(specs, [
      { selected: ["Cheese", "Ham"] },
      { selected: [], custom: "extra napkins" },
    ]);
    expect(msg).toBe(
      'Here are my answers: "Pick toppings"="Cheese, Ham", "Anything else?"="extra napkins".',
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────── *
 * Claude Code 2.1.284 — real captures (fixtures `v284_*`) + synthetic panes
 * ────────────────────────────────────────────────────────────────────────── */

const RULE = "─".repeat(80);

/** Build a synthetic 2.1.284-shaped modal pane. `body` rows are placed verbatim
 *  between the header and the bottom rule; `header` defaults to a flat ` ☐ Q`. */
function synthPane(opts: {
  header?: string;
  question: string[];
  options: string[];
  footer?: string;
}): string {
  return [
    RULE,
    opts.header ?? " ☐ Q",
    "",
    ...opts.question,
    "",
    ...opts.options,
    RULE,
    "  9. Chat about this",
    "",
    opts.footer ?? "Enter to select · ↑/↓ to navigate · Esc to cancel",
    "",
  ].join("\n");
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — 2.1.284 real captures", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_flat: flat header, gutter-stripped 3-row question, 3 options with descriptions", () => {
    const p = parseModalPane(fx("v284_flat"))!;
    expect(p).not.toBeNull();
    expect(p.tabbed).toBe(false);
    expect(p.tabHeaders).toEqual([]);
    expect(p.flatHeader).toBe("Color");
    expect(p.multiSelect).toBe(false);
    expect(p.questionText).toBe(
      "Considering everything about the brand refresh we discussed, including the warm palette, the accessibility contrast requirements, and the printed packaging, which primary accent color should we adopt for the new logo?",
    );
    expect(p.questionText).not.toContain("│");
    expect(p.options.map((o) => o.label)).toEqual(["Red", "Blue", "Green"]);
    expect(p.options.map((o) => o.description)).toEqual([
      "Bold and energetic",
      "Calm and trustworthy",
      "Fresh and natural",
    ]);
    expect(p.cursorIndex).toBe(0);
    expect(p.complete).toBe(true);
    expect(p.windowed).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_multi_tab1: tabbed multiSelect, 4 checkbox options with `Add …` descriptions", () => {
    const p = parseModalPane(fx("v284_multi_tab1"))!;
    expect(p.tabbed).toBe(true);
    expect(p.tabHeaders).toEqual(["Toppings", "Size", "Delivery"]);
    expect(p.flatHeader).toBeUndefined();
    expect(p.multiSelect).toBe(true);
    expect(p.questionText).toBe(
      "Which toppings do you want on your pizza? Pick as many as you like, keeping in mind that each additional topping adds a small charge to the final price of the order.",
    );
    expect(p.options.map((o) => o.label)).toEqual(["Cheese", "Ham", "Mushrooms", "Olives"]);
    expect(p.options.map((o) => o.description)).toEqual([
      "Add cheese",
      "Add ham",
      "Add mushrooms",
      "Add olives",
    ]);
    expect(p.options.every((o) => o.checked === false)).toBe(true);
    expect(p.cursorIndex).toBe(0);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_multi_tab2: single-select tab, cursor on Medium (index 1), not multiSelect", () => {
    const p = parseModalPane(fx("v284_multi_tab2"))!;
    expect(p.tabbed).toBe(true);
    expect(p.tabHeaders).toEqual(["Toppings", "Size", "Delivery"]);
    expect(p.multiSelect).toBe(false);
    expect(p.questionText).toBe("What size pizza do you want?");
    expect(p.options.map((o) => o.label)).toEqual(["Small", "Medium", "Large"]);
    expect(p.options.map((o) => o.description)).toEqual(["8 inch", "12 inch", "16 inch"]);
    expect(p.cursorIndex).toBe(1);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_multi_tab3: labels are cut at the 80-col wrap (continuation lands as a fake description) and paneWrapRisk flags it", () => {
    const t = fx("v284_multi_tab3");
    const p = parseModalPane(t)!;
    expect(p.tabbed).toBe(true);
    expect(p.multiSelect).toBe(false);
    expect(p.questionText).toBe("How should we deliver the order?");
    expect(p.options).toHaveLength(2);
    // Exactly what the parser yields today: the wrapped tail of each label is
    // read as its description — the reason the collector grows the pane.
    expect(p.options[0]!.label).toBe(
      "Deliver to my home address by courier, leaving it at the front door without",
    );
    expect(p.options[0]!.description).toBe("signature");
    expect(p.options[1]!.label).toBe(
      "Hold at the restaurant counter for pickup, I will collect it myself later",
    );
    expect(p.options[1]!.description).toBe("this evening");
    expect(p.complete).toBe(true);
    expect(paneWrapRisk(t)).toBe(true);
    expect(isLossyAskPane(t)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_longopts: flat header Plan, 4 options, wrap risk + lossy", () => {
    const t = fx("v284_longopts");
    const p = parseModalPane(t)!;
    expect(p.flatHeader).toBe("Plan");
    expect(p.questionText).toBe("Which rollout plan should we follow for the migration?");
    expect(p.options).toHaveLength(4);
    expect(p.options[0]!.label).toStartWith("Option A:");
    expect(p.options[3]!.label).toStartWith("Option D:");
    expect(paneWrapRisk(t)).toBe(true);
    expect(isLossyAskPane(t)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_preview: clean labels, focused option's preview set + truncated, lossy because of the ✂ marker", () => {
    const t = fx("v284_preview");
    const p = parseModalPane(t)!;
    expect(p.flatHeader).toBe("Layout");
    expect(p.options.map((o) => o.label)).toEqual(["Sidebar", "Topbar", "Tabs"]);
    expect(p.cursorIndex).toBe(0);
    expect(p.options[0]!.preview).toBeTruthy();
    expect(p.options[0]!.previewTruncated).toBe(true);
    expect(p.options[1]!.preview).toBeUndefined();
    expect(p.options[2]!.preview).toBeUndefined();
    expect(p.complete).toBe(true);
    // Not a wrap problem — the collapse marker alone makes it lossy.
    expect(paneWrapRisk(t)).toBe(false);
    expect(isLossyAskPane(t)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_tabbar_scrolled_off: parses 4 options but is incomplete (no ☐/tab bar) and lossy", () => {
    const t = fx("v284_tabbar_scrolled_off");
    const p = parseModalPane(t)!;
    expect(p).not.toBeNull();
    expect(p.options).toHaveLength(4);
    expect(p.multiSelect).toBe(true);
    expect(p.complete).toBe(false);
    expect(isLossyAskPane(t)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_footer_wrapped: parses (wrapped footer) with the cursor parked on the Type row", () => {
    const p = parseModalPane(fx("v284_footer_wrapped"))!;
    expect(p).not.toBeNull();
    expect(p.tabHeaders).toEqual(["Toppings", "Size", "Delivery"]);
    expect(p.options.map((o) => o.label)).toEqual(["Cheese", "Ham", "Mushrooms", "Olives"]);
    expect(p.options.map((o) => o.checked)).toEqual([true, true, false, false]);
    expect(p.cursorIndex).toBe(-1);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_typed_single_modal: the typed `purple` row is the Type row, NOT an option (cursor -1)", () => {
    const p = parseModalPane(fx("v284_typed_single_modal"))!;
    expect(p.options.map((o) => o.label)).toEqual(["Red", "Blue", "Green"]);
    expect(p.cursorIndex).toBe(-1);
    expect(p.hasTypeRow).toBe(true);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_typed_multi: the typed, auto-checked `Peppers` row is the Type row, NOT an option", () => {
    const p = parseModalPane(fx("v284_typed_multi"))!;
    expect(p.multiSelect).toBe(true);
    expect(p.options.map((o) => o.label)).toEqual(["Cheese", "Ham", "Mushrooms", "Olives"]);
    expect(p.cursorIndex).toBe(-1);
    expect(p.hasTypeRow).toBe(true);
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("hasTypeRow per fixture: true for flat / multi tabs / footer_wrapped, false for the preview layout", () => {
    expect(parseModalPane(fx("v284_flat"))!.hasTypeRow).toBe(true);
    expect(parseModalPane(fx("v284_multi_tab1"))!.hasTypeRow).toBe(true);
    expect(parseModalPane(fx("v284_footer_wrapped"))!.hasTypeRow).toBe(true);
    expect(parseModalPane(fx("v284_preview"))!.hasTypeRow).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("structural Type row: a numbered row right above the numbered `Chat about this` is excluded whatever its label", () => {
    const t = synthPane({
      question: ["Pick one?"],
      options: ["❯ 1. Alpha", "  2. Beta", "  3. Type something.", "  4. my own words"].slice(0, 3),
    }).replace("  9. Chat about this", "  4. Chat about this");
    const typed = t.replace("  3. Type something.", "  3. my own words");
    const p = parseModalPane(typed)!;
    expect(p.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    expect(p.hasTypeRow).toBe(true);
    // Label fallback (no numbered Chat row): `Type something` alone still counts.
    const noChat = t.replace("  4. Chat about this", "  Chat about this");
    const q = parseModalPane(noChat)!;
    expect(q.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    expect(q.hasTypeRow).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("structural Type row: picks the NEAREST `chatNum - 1` row above `Chat about this`, never scrollback above the modal", () => {
    const modal = synthPane({
      question: ["Pick one?"],
      options: ["❯ 1. Alpha", "  2. Beta", "  3. my own words"],
    }).replace("  9. Chat about this", "  4. Chat about this");
    const p = parseModalPane(["  3. old item", "some earlier output", modal].join("\n"))!;
    expect(p).not.toBeNull();
    // The modal's own Type row (also numbered 3) is excluded ...
    expect(p.options.map((o) => o.label)).not.toContain("my own words");
    expect(p.hasTypeRow).toBe(true);
    // ... and the nearest-above rule never reaches the scrollback row to
    // exclude it in the Type row's place (the pre-fix `raw.find` did).
    expect(p.options.map((o) => o.label)).toEqual(expect.arrayContaining(["Alpha", "Beta"]));
    const withoutScrollback = parseModalPane(modal)!;
    expect(withoutScrollback.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_typed_single (post-decline screen) and v284_review do not parse as a question", () => {
    expect(parseModalPane(fx("v284_typed_single"))).toBeNull();
    expect(parseModalPane(fx("v284_review"))).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — the cursor's own option number (review M3)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("option rows scrolled off the top: cursorIndex counts visible rows, cursorOptionIndex the rendered number", () => {
    const pane = [
      "  3. Third", "", "  Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n");
    const visibleOnly = parseModalPane(pane);
    expect(visibleOnly?.cursorOptionIndex).toBe(-1);
    const onTwo = parseModalPane(["❯ 2. Second", "  3. Third", "", "  Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
    expect(onTwo?.cursorIndex).toBe(0);
    expect(onTwo?.cursorOptionIndex).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a full pane agrees with cursorIndex", () => {
    const p = parseModalPane([" ☐ Pick", "", "Which?", "", "  1. A", "❯ 2. B", "  3. C", "  Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
    expect(p?.cursorIndex).toBe(1);
    expect(p?.cursorOptionIndex).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cursor on the Type row is not an option", () => {
    const p = parseModalPane([" ☐ Pick", "", "Which?", "", "  1. A", "  2. B", "❯ 3. Type something.", "  4. Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
    expect(p?.cursorOptionIndex).toBe(-1);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — question gutter + paragraphs", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a 3-row gutter question joins with single spaces and drops every `│`", () => {
    const p = parseModalPane(
      synthPane({
        question: ["│ first row of the", "│ second row of the", "│ third row"],
        options: ["❯ 1. A", "  2. B"],
      }),
    )!;
    expect(p.questionText).toBe("first row of the second row of the third row");
    expect(p.questionText).not.toContain("│");
    expect(p.complete).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a bare `│` row is a paragraph break → \\n between paragraphs", () => {
    const p = parseModalPane(
      synthPane({
        question: ["│ para one", "│", "│ para two"],
        options: ["❯ 1. A", "  2. B"],
      }),
    )!;
    expect(p.questionText).toBe("para one\npara two");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a one-row question without a gutter is unchanged", () => {
    const p = parseModalPane(
      synthPane({ question: ["Just one row?"], options: ["❯ 1. A", "  2. B"] }),
    )!;
    expect(p.questionText).toBe("Just one row?");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — OPTION_RE anchoring, edge markers, answered suffix", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a 5-space-indented `2. …` description row is NOT an option", () => {
    const p = parseModalPane(
      synthPane({
        question: ["Pick one?"],
        options: ["❯ 1. first", "     2. second thing", "  2. Type something."],
      }),
    )!;
    expect(p.options).toHaveLength(1);
    expect(p.options[0]!.label).toBe("first");
    expect(p.options[0]!.description).toBe("2. second thing");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a `↓ 5. Fifth` edge-marker row parses as an option, marks windowed, and is incomplete", () => {
    const p = parseModalPane(
      synthPane({
        question: ["Pick one?"],
        options: ["❯ 1. A", "  2. B", "  3. C", "  4. D", "↓ 5. Fifth"],
      }),
    )!;
    expect(p.options.map((o) => o.label)).toEqual(["A", "B", "C", "D", "Fifth"]);
    expect(p.windowed).toBe(true);
    expect(p.complete).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a trailing ` ✔` answered-suffix is stripped from the label", () => {
    const p = parseModalPane(
      synthPane({
        question: ["Pick one?"],
        options: ["  1. A", "  2. B", "  3. Chosen ✔"],
      }),
    )!;
    expect(p.options.map((o) => o.label)).toEqual(["A", "B", "Chosen"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — Next/Submit rows are never descriptions", () => {
  const tabBar = "←  ☐ Type  ✔ Submit  →";

  test.skipIf(AGETOR_WINDOWS_SKIP)("a `Submit` row under the Type row gives no option a description", () => {
    const p = parseModalPane(
      synthPane({
        header: tabBar,
        question: ["Pick some?"],
        options: [
          "❯ 1. [ ] A",
          "         desc a",
          "  2. [ ] B",
          "         desc b",
          "  3. [ ] Type something",
          "     Submit",
        ],
      }),
    )!;
    expect(p.multiSelect).toBe(true);
    expect(p.options.map((o) => o.label)).toEqual(["A", "B"]);
    expect(p.options.map((o) => o.description)).toEqual(["desc a", "desc b"]);
    for (const o of p.options) expect(o.description ?? "").not.toContain("Submit");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a `Next`/`Submit` row directly under a real option is noise, not its description", () => {
    for (const row of ["     Next", "     Submit"]) {
      const p = parseModalPane(
        synthPane({
          header: tabBar,
          question: ["Pick some?"],
          options: ["❯ 1. [ ] A", "  2. [ ] B", row],
        }),
      )!;
      expect(p.options[1]!.label).toBe("B");
      expect(p.options[1]!.description).toBeUndefined();
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseModalPane — `complete` verdict over every pre-2.1.284 fixture", () => {
  const table: Array<[string, boolean]> = [
    ["single_select", true],
    ["single_with_other", true],
    ["single_wrapped_question", true],
    ["multi_initial_toppings", true],
    ["multi_size_tab", true],
    ["multi_toppings_toggled", true],
    ["multi_preview_panel", true],
    ["single_preview_full", true],
    ["single_preview_truncated", true],
    ["truncated_top", false],
  ];
  for (const [name, expected] of table) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`${name} → complete: ${expected}`, () => {
      expect(parseModalPane(fx(name))!.complete).toBe(expected);
    });
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("paneWrapRisk", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("false for v284_flat — near-edge gutter question rows are excluded", () => {
    expect(paneWrapRisk(fx("v284_flat"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("true for v284_longopts", () => {
    expect(paneWrapRisk(fx("v284_longopts"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("false when the pane has no full-width `─` rule (no width to measure)", () => {
    const long = "x".repeat(70);
    const pane = [
      " ☐ Q",
      "",
      "Pick one?",
      "",
      `❯ 1. ${long}`,
      "  2. B",
      "  3. Chat about this",
      "",
      "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n");
    expect(paneWrapRisk(pane)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("paneWrapRisk — long-token wrap and scrollback", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a label well short of the edge whose continuation starts with a long path wraps early (Ink wraps at the word)", () => {
    // 52-col row + 1 + 49-char path > 80: the path could not fit, so Ink wrapped
    // it onto the next line even though the row is far from the right edge.
    const pane = synthPane({
      question: ["Which file should the helper live in?"],
      options: [
        "❯ 1. Edit the shared prompt helper that lives at",
        "     src/mainview/components/kanban/PromptComposer.tsx",
        "  2. Create a new file",
      ],
    });
    expect("❯ 1. Edit the shared prompt helper that lives at".length).toBeLessThan(68);
    expect(paneWrapRisk(pane)).toBe(true);
    expect(isLossyAskPane(pane)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the same continuation is NOT a wrap when the row + word would have fit on one line", () => {
    const pane = synthPane({
      question: ["Which file?"],
      options: ["❯ 1. Edit the helper at", "     src/mainview/components/kanban/PromptComposer.tsx", "  2. Other"],
    });
    expect(paneWrapRisk(pane)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a short label with a normal short description is not a wrap risk", () => {
    const pane = synthPane({
      question: ["Which one?"],
      options: ["❯ 1. Red", "     Bold and energetic", "  2. Blue", "     Calm"],
    });
    expect(paneWrapRisk(pane)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("v284_flat stays false", () => {
    expect(paneWrapRisk(fx("v284_flat"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a full-width numbered list in the scrollback above the modal's rule is ignored", () => {
    const scrollback = [
      "  1. " + "word ".repeat(16).trim(),
      "  2. " + "word ".repeat(16).trim(),
      "",
    ].join("\n");
    const pane = scrollback + "\n" + synthPane({
      question: ["Pick?"],
      options: ["❯ 1. Red", "  2. Blue"],
    });
    expect(scrollback.split("\n")[0]!.length).toBeGreaterThan(68);
    expect(paneWrapRisk(pane)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("formatAnswersMessage — single-select pick + text", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("single-select: the option plus its note; multi-select keeps picks + custom", () => {
    const specs: AskQuestionSpec[] = [
      { question: "Color?", multiSelect: false, options: ["Red", "Blue"] },
      { question: "Toppings?", multiSelect: true, options: ["Ham", "Olives"] },
    ];
    const msg = formatAnswersMessage(specs, [
      { selected: ["Red"], custom: "purple" },
      { selected: ["Ham"], custom: "peppers" },
    ]);
    expect(msg).toBe('Here are my answers: "Color?"="Red. Notes: purple", "Toppings?"="Ham, peppers".');
    // Text alone is still the custom answer; the join keeps a note's own line breaks.
    expect(formatAnswersMessage(specs.slice(0, 1), [{ selected: [], custom: "purple" }]))
      .toBe('Here are my answers: "Color?"="purple".');
    expect(formatAnswersMessage(specs.slice(0, 1), [{ selected: ["Blue"], custom: "a\r\nb" }]))
      .toBe('Here are my answers: "Color?"="Blue. Notes: a\nb".');
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planAskAnswers — hasTypeRow and unsafe custom text", () => {
  const spec = (hasTypeRow?: boolean, multiSelect = false): AskQuestionSpec => ({
    question: "q", multiSelect, options: ["A", "B"], ...(hasTypeRow !== undefined ? { hasTypeRow } : {}),
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("custom answer for a question with no Type row → message mode `no-type-row` (single and multi)", () => {
    for (const multi of [false, true]) {
      const plan = planAskAnswers([spec(false, multi)], [{ selected: [], custom: "purple" }]);
      expect(plan.mode).toBe("message");
      if (plan.mode === "message") {
        expect(plan.reason).toBe("no-type-row");
        expect(plan.text).toContain("purple");
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no Type row but a pick only → still driven (with a notes-field check); hasTypeRow true/undefined → typed", () => {
    expect(planAskAnswers([spec(false)], [{ selected: ["B"] }])).toEqual({
      mode: "drive", steps: [{ type: "notes-settle" }, "Down", { type: "note", text: null, index: 1 }, "Enter"], confirmsReview: false,
    });
    for (const h of [true, undefined]) {
      const plan = planAskAnswers([spec(h)], [{ selected: [], custom: "purple" }]);
      expect(plan.mode).toBe("drive");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("control characters in custom text → `unsafe-custom` (tab, ESC, DEL, C1)", () => {
    for (const bad of ["a\tb", "a\u001bb", "a\u007fb", "a\u0085b", "a\u0000b"]) {
      const plan = planAskAnswers([spec()], [{ selected: [], custom: bad }]);
      expect(plan.mode).toBe("message");
      if (plan.mode === "message") expect(plan.reason).toBe("unsafe-custom");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a line break is fine, but a tab beside it is still `unsafe-custom`", () => {
    const plan = planAskAnswers([spec()], [{ selected: [], custom: "a\nb\tc" }]);
    expect(plan.mode).toBe("message");
    if (plan.mode === "message") expect(plan.reason).toBe("unsafe-custom");
    expect(planAskAnswers([spec()], [{ selected: [], custom: "a\nb" }]).mode).toBe("drive");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planAskAnswers — 2.1.284 typed custom answers", () => {
  const single = (options: string[]): AskQuestionSpec => ({ question: "q", multiSelect: false, options });
  const multi = (options: string[]): AskQuestionSpec => ({ question: "q", multiSelect: true, options });

  test.skipIf(AGETOR_WINDOWS_SKIP)("single flat question with a custom answer: Down × options, type, Enter (no review)", () => {
    const plan = planAskAnswers(
      [single(["Red", "Blue", "Green"])],
      [{ selected: [], custom: "purple" }],
    );
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Down", "Down", { type: "text", text: "purple" }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("single flat question with a pick AND text: the option and its note in one typed answer", () => {
    const withPick = planAskAnswers(
      [single(["Red", "Blue", "Green"])],
      [{ selected: ["Blue"], custom: "purple" }],
    );
    expect(withPick).toEqual({
      mode: "drive",
      steps: ["Down", "Down", "Down", { type: "text", text: "Blue. Notes: purple" }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("three-question mix: single pick, multi picks + custom, single custom → one review Enter", () => {
    const specs: AskQuestionSpec[] = [
      single(["A", "B", "C"]),
      multi(["P", "Q", "R", "S"]),
      single(["X", "Y"]),
    ];
    const plan = planAskAnswers(specs, [
      { selected: ["B"] },
      { selected: ["P", "R"], custom: "custom two" },
      { selected: [], custom: "custom three" },
    ]);
    expect(plan).toEqual({
      mode: "drive",
      steps: [
        // Q1: idx 1
        "Down", "Enter",
        // Q2: toggle idx 0, toggle idx 2 (cursor now 2), Down × (4 − 2) onto the Type row, type, Down to Next, Enter
        "Enter", "Down", "Down", "Enter",
        "Down", "Down", { type: "text", text: "custom two" }, "Down", "Enter",
        // Q3: Down × 2 options, type, Enter (auto-advance to review)
        "Down", "Down", { type: "text", text: "custom three" }, "Enter",
        // review
        "Enter",
      ],
      confirmsReview: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("single multiSelect question with picks only ends Right, Enter and confirms the review", () => {
    const plan = planAskAnswers([multi(["A", "B", "C"])], [{ selected: ["B"] }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Enter", "Right", "Enter"],
      confirmsReview: true,
    });
    if (plan.mode === "drive") expect(plan.steps.slice(-2)).toEqual(["Right", "Enter"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("single multiSelect question with a custom answer only: Down × options, type, Down, Enter, review Enter", () => {
    const plan = planAskAnswers([multi(["A", "B", "C"])], [{ selected: [], custom: "extra" }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Down", "Down", { type: "text", text: "extra" }, "Down", "Enter", "Enter"],
      confirmsReview: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("custom text containing a newline is driven as one multi-line text step", () => {
    const plan = planAskAnswers([single(["A", "B"])], [{ selected: [], custom: "line one\nline two" }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", "Down", { type: "text", text: "line one\nline two" }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("custom text over ASK_TYPED_ANSWER_MAX_CHARS → custom-too-long; exactly the max is driven", () => {
    expect(ASK_TYPED_ANSWER_MAX_CHARS).toBe(400);
    const over = planAskAnswers(
      [single(["A", "B"])],
      [{ selected: [], custom: "x".repeat(ASK_TYPED_ANSWER_MAX_CHARS + 1) }],
    );
    expect(over.mode).toBe("message");
    if (over.mode === "message") expect(over.reason).toBe("custom-too-long");

    const exact = "x".repeat(ASK_TYPED_ANSWER_MAX_CHARS);
    const ok = planAskAnswers([single(["A", "B"])], [{ selected: [], custom: exact }]);
    expect(ok).toEqual({
      mode: "drive",
      steps: ["Down", "Down", { type: "text", text: exact }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("whitespace-only custom with no pick → empty-answer", () => {
    const plan = planAskAnswers([single(["A", "B"])], [{ selected: [], custom: "   " }]);
    expect(plan.mode).toBe("message");
    if (plan.mode === "message") expect(plan.reason).toBe("empty-answer");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("whitespace-only custom alongside a pick is treated as absent: normal pick drive", () => {
    const plan = planAskAnswers([single(["A", "B"])], [{ selected: ["B"], custom: "  \t " }]);
    expect(plan).toEqual({ mode: "drive", steps: ["Down", "Enter"], confirmsReview: false });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("custom text is trimmed before it is typed", () => {
    const plan = planAskAnswers([single(["A"])], [{ selected: [], custom: "  padded  " }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Down", { type: "text", text: "padded" }, "Enter"],
      confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("multiSelect question with a custom answer but an unknown selected label → unknown-option", () => {
    const plan = planAskAnswers(
      [multi(["A", "B"])],
      [{ selected: ["Nope"], custom: "extra" }],
    );
    expect(plan.mode).toBe("message");
    if (plan.mode === "message") expect(plan.reason).toBe("unknown-option");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("Claude 2.1.337 screens (v337_* captures)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the review screen without 'Ready to submit your answers?' is 'review'", () => {
    expect(detectAskModal(fx("v337_review"))).toBe("review");
    expect(detectAskModal(fx("v337_review_scrolled"))).toBe("review");
    expect(parseAskModal(fx("v337_review"))!.kind).toBe("review");
    expect(parseModalPane(fx("v337_review"))).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the review choices only count as the LAST two rows, so a question quoting them is not a review", () => {
    expect(detectAskModal("❯ 1. Submit answers\n  2. Cancel\nmore text below")).toBeNull();
    expect(detectAskModal("1. Submit answers\n3. Cancel")).toBeNull();
    // Trailing blank rows after the choices are fine.
    expect(detectAskModal("Review\n❯ 1. Submit answers\n  2. Cancel\n\n\n")).toBe("review");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the preview layout's notes row in all three states keeps the question detectable", () => {
    for (const name of ["v337_notes_empty", "v337_notes_closed", "v337_notes_text"]) {
      expect(detectAskModal(fx(name))).toBe("question");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a footer wrapped as `Esc` / `to cancel` (notes field focused) still detects", () => {
    const wrapped = fx("v337_notes_text");
    expect(wrapped).toContain("Esc\nto cancel");
    expect(detectAskModal(wrapped)).toBe("question");
    expect(parseModalPane(wrapped)).not.toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a typed answer that scrolled its own row off screen is still a question", () => {
    expect(detectAskModal(fx("v337_type_scrolled"))).toBe("question");
    expect(detectAskModal(fx("v337_type_multi"))).toBe("question");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the notes states parse as options without the notes text or footer leaking into a description", () => {
    for (const name of ["v337_notes_empty", "v337_notes_closed", "v337_notes_text"]) {
      const p = parseModalPane(fx(name))!;
      expect(p.options.map((o) => o.label)).toEqual(["Sidebar", "Topbar", "Tabs"]);
      for (const o of p.options) expect(o.description ?? "").not.toMatch(/Notes|Enter to|Esc/);
      expect(p.cursorIndex).toBe(0);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the rules above leave every older fixture where it was", () => {
    const expected: Record<string, "question" | "review" | null> = {
      single_select: "question", single_with_other: "question", multi_initial_toppings: "question",
      multi_toppings_toggled: "question", multi_size_tab: "question", review_submit: "review",
      v284_footer_wrapped: "question", v284_review: "review", v284_typed_single: null,
    };
    for (const [name, kind] of Object.entries(expected)) expect(detectAskModal(fx(name))).toBe(kind);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("readNotesField", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the three states of the preview layout's notes row", () => {
    expect(readNotesField(fx("v337_notes_closed"))).toEqual({ state: "closed" });
    expect(readNotesField(fx("v337_notes_empty"))).toEqual({ state: "empty" });
    expect(readNotesField(fx("v337_notes_text"))).toEqual({
      state: "text",
      text: "line one\nline two\n\nafter a blank line",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an ordinary layout (no notes row) and older panes read as null", () => {
    expect(readNotesField(fx("single_select"))).toBeNull();
    expect(readNotesField(fx("v284_footer_wrapped"))).toBeNull();
    expect(readNotesField("")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("text typed in the field is read from the column after the label, ignoring the options at its left", () => {
    const pane = [
      "❯ 1. Sidebar                      ┌────────┐",
      "  2. Topbar                       └────────┘",
      "",
      "                                  Notes: use a darker",
      "  4. Fourth option                       shade please",
      "",
      "─".repeat(80),
      "  Chat about this",
    ].join("\n");
    expect(readNotesField(pane)).toEqual({ state: "text", text: "use a darker\nshade please" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a note that is literally the placeholder words still reads as that state (the field cannot tell)", () => {
    const pane = "                                  Notes: Add notes on this design…\n" + "─".repeat(80);
    expect(readNotesField(pane)).toEqual({ state: "empty" });
  });

  /** The preview layout with `note` in the field; `box: false` = the preview box is off screen. */
  const withNote = (note: string[], box = true): string => [
    ...(box ? ["❯ 1. 日本語                       ┌────────┐", "  2. Topbar                       └────────┘", ""] : []),
    ...note.map((l, i) => (" ".repeat(34) + (i === 0 ? "Notes: " : "       ") + l).trimEnd()),
    "",
    "─".repeat(80),
    "  Chat about this",
  ].join("\n");

  test.skipIf(AGETOR_WINDOWS_SKIP)("a note line that itself reads `Notes: …` is note text, never the field", () => {
    for (const second of ["Notes: press n to add notes", "Notes: Add notes on this design…", "Notes:", "Notes: more"]) {
      for (const box of [true, false]) {
        expect(readNotesField(withNote(["first", second], box))).toEqual({ state: "text", text: `first\n${second}` });
      }
    }
    // Indented or mid-line: not one label to the right, so only the preview box tells.
    for (const second of ["  Notes: press n to add notes", "see  Notes: press n to add notes"]) {
      expect(readNotesField(withNote(["first", second]))).toEqual({ state: "text", text: `first\n${second}` });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an older `Notes:` row above the modal, one label to the left, is not the field", () => {
    const scrollback = " ".repeat(27) + "Notes: old\n" + "─".repeat(80) + "\n ☐ Layout\n\n";
    for (const box of [true, false]) {
      expect(readNotesField(scrollback + withNote(["press n to add notes"], box))).toEqual({ state: "closed" });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("option text one label to the left, above the preview box's end, is not the field", () => {
    const option = "  1. Tabs".padEnd(27) + "Notes: x\n";
    expect(readNotesField(option + withNote(["press n to add notes"]))).toEqual({ state: "closed" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a box drawn in the note above a `Notes:` line is note text", () => {
    const note = ["┌──┐", "└──┘", "Notes: press n to add notes"];
    expect(readNotesField(withNote(note))).toEqual({ state: "text", text: note.join("\n") });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("wide characters left of the field do not cut the start of a note row", () => {
    for (const left of ["  3. 日本語の選択肢", "  3. 👨‍👩‍👧 family", "  3. cafe\u0301"]) {
      const beside = left + " ".repeat(41 - Bun.stringWidth(left)) + "second";
      const pane = withNote(["first", "x"]).replace(" ".repeat(41) + "x", beside);
      expect(readNotesField(pane)).toEqual({ state: "text", text: "first\nsecond" });
      // The label's own row can hold wide characters too.
      const label = left + " ".repeat(34 - Bun.stringWidth(left)) + "Notes: first";
      expect(readNotesField(pane.replace(" ".repeat(34) + "Notes: first", label))).toEqual({ state: "text", text: "first\nsecond" });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a rule typed inside the note does not end it, whatever its length", () => {
    for (const rule of ["───", "─".repeat(30)]) {
      expect(readNotesField(withNote(["above", rule, "below"]))).toEqual({ state: "text", text: `above\n${rule}\nbelow` });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the lowest Notes row wins and the continuation stops at the next rule", () => {
    const pane = [
      "          Notes: older scrollback",
      "                                  Notes: the real one",
      "─".repeat(80),
      "                                  not part of it",
    ].join("\n");
    expect(readNotesField(pane)).toEqual({ state: "text", text: "the real one" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("readQuestionNotesField (review S1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("reads the field of every 2.1.337 question screen, wrapped footer included", () => {
    expect(readQuestionNotesField(fx("v337_notes_closed"))).toEqual({ state: "closed" });
    expect(readQuestionNotesField(fx("v337_notes_empty"))).toEqual({ state: "empty" });
    expect(readQuestionNotesField(fx("v337_notes_text"))).toEqual(readNotesField(fx("v337_notes_text")));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an indented `Notes:` row in ordinary output, or on a screen that is not a question, reads as null", () => {
    const output = ["Here is the summary:", "", "    Notes: remember to rotate the keys", "", "❯ "].join("\n");
    expect(readNotesField(output)).not.toBeNull(); // the pure reader cannot tell
    expect(readQuestionNotesField(output)).toBeNull();
    // A review screen has no field either.
    const review = fx("v337_review").replace("❯ 1. Submit answers", "                                  Notes: leftover\n\n❯ 1. Submit answers");
    expect(detectAskModal(review)).toBe("review");
    expect(readNotesField(review)).not.toBeNull();
    expect(readQuestionNotesField(review)).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planAskAnswers — a note that is one of the field's own placeholders", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("goes out as a message in the preview layout only", () => {
    for (const custom of ["Add notes on this design…", "Add notes on this design", "press n to add notes"]) {
      const spec = { question: "Which layout?", multiSelect: false, options: ["A", "B"], hasTypeRow: false };
      const plan = planAskAnswers([spec], [{ selected: ["A"], custom }]);
      expect(plan).toMatchObject({ mode: "message", reason: "placeholder-note" });
      expect(plan.mode === "message" && plan.text).toContain(`A. Notes: ${custom}`);
      expect(planAskAnswers([{ ...spec, hasTypeRow: true }], [{ selected: ["A"], custom }]).mode).toBe("drive");
    }
    const longer = { question: "Which layout?", multiSelect: false, options: ["A", "B"], hasTypeRow: false };
    expect(planAskAnswers([longer], [{ selected: ["A"], custom: "press n to add notes, then Enter" }]).mode).toBe("drive");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planAskAnswers — notes with a pick (plan §3.2 planner table)", () => {
  const ordinary = (options: string[] = ["Red", "Green", "Blue"], hasTypeRow?: boolean): AskQuestionSpec => ({
    question: "Which color?", multiSelect: false, options, ...(hasTypeRow !== undefined ? { hasTypeRow } : {}),
  });
  const preview = (options: string[] = ["Red", "Green", "Blue"]): AskQuestionSpec => ({
    question: "Which layout?", multiSelect: false, options, hasTypeRow: false,
  });
  const reasonOf = (plan: ReturnType<typeof planAskAnswers>): string | null => (plan.mode === "message" ? plan.reason : null);

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 1: an unknown label, or more than one pick, falls back before any text is typed", () => {
    expect(reasonOf(planAskAnswers([ordinary()], [{ selected: ["Pink"], custom: "x" }]))).toBe("unknown-option");
    expect(reasonOf(planAskAnswers([ordinary()], [{ selected: ["Red", "Blue"], custom: "x" }]))).toBe("unknown-option");
    expect(reasonOf(planAskAnswers([preview()], [{ selected: ["Pink"], custom: "x" }]))).toBe("unknown-option");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 2: no pick and no text → empty-answer (blank text counts as none)", () => {
    expect(reasonOf(planAskAnswers([ordinary()], [{ selected: [] }]))).toBe("empty-answer");
    expect(reasonOf(planAskAnswers([ordinary()], [{ selected: [], custom: " \n " }]))).toBe("empty-answer");
    expect(reasonOf(planAskAnswers([preview()], [{ selected: [] }]))).toBe("empty-answer");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 3: control characters other than a line break → unsafe-custom, in the note and in the option label", () => {
    expect(reasonOf(planAskAnswers([ordinary()], [{ selected: ["Red"], custom: "a\tb" }]))).toBe("unsafe-custom");
    expect(reasonOf(planAskAnswers([preview()], [{ selected: ["Red"], custom: "a\u001bb" }]))).toBe("unsafe-custom");
    // The label is part of the typed text in the ordinary layout…
    expect(reasonOf(planAskAnswers([ordinary(["Re\td", "Blue"])], [{ selected: ["Re\td"], custom: "x" }]))).toBe("unsafe-custom");
    // …but not in the preview layout, where only the note is typed.
    expect(planAskAnswers([preview(["Re\td", "Blue"])], [{ selected: ["Re\td"], custom: "x" }]).mode).toBe("drive");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 4: text alone for a question with no Type row → no-type-row", () => {
    expect(reasonOf(planAskAnswers([preview()], [{ selected: [], custom: "x" }]))).toBe("no-type-row");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 5: pick + note in the preview layout → notes-settle, moves, {note, index}, Enter; option 1 needs Down, Up first", () => {
    expect(planAskAnswers([preview()], [{ selected: ["Blue"], custom: "darker" }])).toEqual({
      mode: "drive", steps: [{ type: "notes-settle" }, "Down", "Down", { type: "note", text: "darker", index: 2 }, "Enter"], confirmsReview: false,
    });
    expect(planAskAnswers([preview()], [{ selected: ["Red"], custom: "darker" }])).toEqual({
      mode: "drive", steps: [{ type: "notes-settle" }, "Down", "Up", { type: "note", text: "darker", index: 0 }, "Enter"], confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 5: the note alone is limited to 400 characters in the preview layout", () => {
    const fits = planAskAnswers([preview(["A", "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"])], [{ selected: ["B".repeat(56)], custom: "x".repeat(400) }]);
    expect(fits.mode).toBe("drive");
    expect(reasonOf(planAskAnswers([preview()], [{ selected: ["Red"], custom: "x".repeat(401) }]))).toBe("custom-too-long");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 5: a multi-line note keeps its line breaks (CRLF and CR become LF) and is trimmed", () => {
    const plan = planAskAnswers([preview()], [{ selected: ["Green"], custom: "  one\r\ntwo\rthree \n" }]);
    expect(plan).toEqual({
      mode: "drive", steps: [{ type: "notes-settle" }, "Down", { type: "note", text: "one\ntwo\nthree", index: 1 }, "Enter"], confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 6: a plain pick in the preview layout still emits {note: null, index} so leftover text is caught, and settles the field before moving", () => {
    expect(planAskAnswers([preview()], [{ selected: ["Green"] }])).toEqual({
      mode: "drive", steps: [{ type: "notes-settle" }, "Down", { type: "note", text: null, index: 1 }, "Enter"], confirmsReview: false,
    });
    expect(planAskAnswers([preview()], [{ selected: ["Red"] }])).toEqual({
      mode: "drive", steps: [{ type: "notes-settle" }, { type: "note", text: null, index: 0 }, "Enter"], confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 7: pick + note in the ordinary layout is ONE typed answer, `Option. Notes: note`", () => {
    expect(planAskAnswers([ordinary()], [{ selected: ["Green"], custom: "darker" }])).toEqual({
      mode: "drive",
      steps: ["Down", "Down", "Down", { type: "text", text: "Green. Notes: darker" }, "Enter"],
      confirmsReview: false,
    });
    // hasTypeRow true and undefined are the same layout.
    expect(planAskAnswers([ordinary(undefined, true)], [{ selected: ["Green"], custom: "darker" }])).toEqual(
      planAskAnswers([ordinary()], [{ selected: ["Green"], custom: "darker" }]),
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 7: the 400-character limit covers the option, `. Notes: ` and the note together", () => {
    const label = "Red";
    const room = ASK_TYPED_ANSWER_MAX_CHARS - `${label}. Notes: `.length;
    expect(planAskAnswers([ordinary()], [{ selected: [label], custom: "x".repeat(room) }]).mode).toBe("drive");
    const over = planAskAnswers([ordinary()], [{ selected: [label], custom: "x".repeat(room + 1) }]);
    expect(reasonOf(over)).toBe("custom-too-long");
    if (over.mode === "message") expect(over.text).toContain("Red. Notes: " + "x".repeat(room + 1)); // the fallback carries option AND note
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 7: a label that ends in punctuation gets no extra period", () => {
    const plan = planAskAnswers([ordinary(["Use Redis?", "No"])], [{ selected: ["Use Redis?"], custom: "x" }]);
    expect(plan.mode === "drive" && plan.steps.find((st) => typeof st === "object")).toEqual({ type: "text", text: "Use Redis? Notes: x" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 8: text alone in the ordinary layout is a custom answer, line breaks allowed", () => {
    expect(planAskAnswers([ordinary()], [{ selected: [], custom: "a\nb" }])).toEqual({
      mode: "drive", steps: ["Down", "Down", "Down", { type: "text", text: "a\nb" }, "Enter"], confirmsReview: false,
    });
    expect(reasonOf(planAskAnswers([ordinary()], [{ selected: [], custom: "x".repeat(401) }]))).toBe("custom-too-long");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("row 9: a plain pick in the ordinary layout is unchanged", () => {
    expect(planAskAnswers([ordinary()], [{ selected: ["Blue"] }])).toEqual({
      mode: "drive", steps: ["Down", "Down", "Enter"], confirmsReview: false,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("multiple choice: the text is one more item, never prefixed with `Notes:`, line breaks allowed", () => {
    const multi: AskQuestionSpec = { question: "Toppings?", multiSelect: true, options: ["Ham", "Egg"] };
    const plan = planAskAnswers([multi], [{ selected: ["Ham", "Egg"], custom: "no\nonions" }]);
    expect(plan).toEqual({
      mode: "drive",
      steps: ["Enter", "Down", "Enter", "Down", { type: "text", text: "no\nonions" }, "Down", "Enter", "Enter"],
      confirmsReview: true,
    });
    expect(JSON.stringify(plan)).not.toContain("Notes:");
    expect(formatAnswersMessage([multi], [{ selected: ["Ham"], custom: "no\nonions" }])).toBe(
      'Here are my answers: "Toppings?"="Ham, no\nonions".',
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two questions: a preview note then an ordinary note end on exactly one review Enter", () => {
    const plan = planAskAnswers(
      [preview(), ordinary(["A", "B"])],
      [{ selected: ["Green"], custom: "n1" }, { selected: ["B"], custom: "n2" }],
    );
    expect(plan).toEqual({
      mode: "drive",
      steps: [
        { type: "notes-settle" }, "Down", { type: "note", text: "n1", index: 1 }, "Enter",
        "Down", "Down", { type: "text", text: "B. Notes: n2" }, "Enter",
        "Enter",
      ],
      confirmsReview: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the message fallback names the option and the note (formatAnswersMessage)", () => {
    const plan = planAskAnswers([preview()], [{ selected: [], custom: "x" }]);
    expect(plan.mode === "message" && plan.text).toBe('Here are my answers: "Which layout?"="x".');
    expect(formatAnswersMessage([preview()], [{ selected: ["Red"], custom: "darker" }])).toBe(
      'Here are my answers: "Which layout?"="Red. Notes: darker".',
    );
  });
});
