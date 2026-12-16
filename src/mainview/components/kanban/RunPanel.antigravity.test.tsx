// RunPanel's Antigravity surfaces: the context chip's sentinel scan, the
// elicitation question card, the subagent tab and its log. Rendered to
// static markup, like SwitchAccountControl.test.tsx, since there is no DOM
// harness; the click-through lives in e2e.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fxUsageChipText } from "@/lib/fx-usage";
import type { PendingInteraction } from "@/lib/api";
import { FX_PROVIDER_STATUS_PREFIX, FX_USAGE_STATUS_PREFIX, type RunEvent, type Subagent } from "../../../shared/types.ts";
import {
  AskQuestionsCard,
  AskReviewAnswer,
  SubagentTab,
  TranscriptContent,
  askAnswerReview,
  askCardAnswerBody,
  askCardCanSubmit,
  askPickLabel,
  askRadioHandlers,
  askTakesText,
  runStatusSentinels,
} from "./RunPanel.tsx";

const status = (data: string, runId = "r1"): RunEvent => ({ runId, taskId: "t1", stream: "status", data, ts: 1 });
const usage = (body: object, runId = "r1") => status(`${FX_USAGE_STATUS_PREFIX}${JSON.stringify(body)}`, runId);

describe("runStatusSentinels for antigravity", () => {
  test("a usage row becomes the run's context chip", () => {
    const { usageByRunId } = runStatusSentinels([usage({ used: 14_000, size: 1_000_000 })], "antigravity");
    expect(fxUsageChipText(usageByRunId.get("r1")!)).toBe("14k/1M");
  });

  test("the `used: 0` sent right after session/new draws no chip, and a real reading still does", () => {
    const zero = usage({ used: 0, size: 1_000_000 });
    expect(runStatusSentinels([zero], "antigravity").usageByRunId.size).toBe(0);
    const { usageByRunId } = runStatusSentinels([zero, usage({ used: 10, size: 1000 })], "antigravity");
    expect(usageByRunId.get("r1")).toEqual({ used: 10, size: 1000 });
  });

  test("the zero rule is antigravity's alone", () => {
    expect(runStatusSentinels([usage({ used: 0, size: 1000 })], "fx").usageByRunId.size).toBe(1);
  });

  test("fx's other sentinels are not read for antigravity", () => {
    const events = [status(`${FX_PROVIDER_STATUS_PREFIX}gateway`)];
    expect(runStatusSentinels(events, "fx").providerByRunId.get("r1")).toBe("gateway");
    expect(runStatusSentinels(events, "antigravity").providerByRunId.size).toBe(0);
  });

  test("a kind that feeds no sentinel is not scanned", () => {
    expect(runStatusSentinels([usage({ used: 10, size: 1000 })], "gemini").usageByRunId.size).toBe(0);
  });
});

type Ask = Extract<PendingInteraction, { kind: "ask_questions" }>;

const ask = (over: Partial<Ask> = {}): Ask => ({
  kind: "ask_questions",
  id: "ask-1",
  taskId: "t1",
  runId: "r1",
  createdAt: 1,
  source: "antigravity",
  title: "The agent has 2 questions.",
  allowCustom: true,
  allowReason: false,
  questions: [
    {
      id: "q1",
      question: "Which color should I use?",
      multiSelect: false,
      allowCustom: true,
      options: [{ id: "1", label: "Red" }, { id: "2", label: "Blue" }],
    },
    {
      id: "q2",
      question: "Which sizes?",
      multiSelect: true,
      allowCustom: false,
      options: [{ id: "1", label: "Small" }, { id: "2", label: "Large" }],
    },
  ],
  ...over,
});

const card = (req: Ask) => renderToStaticMarkup(<AskQuestionsCard req={req} onResolved={() => {}} />);

describe("AskQuestionsCard for antigravity", () => {
  test("renders each field under Antigravity's name, with typed text only where the field takes it", () => {
    const markup = card(ask());
    expect(markup).toContain("Antigravity is asking");
    expect(markup).toContain("The agent has 2 questions.");
    expect(markup).toContain("Which color should I use?");
    expect(markup).toContain("Which sizes?");
    expect(markup.match(/type="radio"/g)).toHaveLength(2);
    expect(markup.match(/type="checkbox"/g)).toHaveLength(2);
    expect(markup).toContain('data-testid="ask-questions-custom-0"');
    expect(markup).not.toContain('data-testid="ask-questions-custom-1"');
    expect(markup).toContain('data-testid="ask-questions-skip"');
  });

  test("offers no skip reason, which the route refuses for this source", () => {
    expect(card(ask({ allowReason: true }))).not.toContain('data-testid="ask-questions-skip-reason"');
    // Positive control: the same card from OpenCode does offer one.
    expect(card(ask({ source: "opencode", allowReason: true }))).toContain('data-testid="ask-questions-skip-reason"');
  });

  test("posts option ids and typed text, never labels", () => {
    expect(askCardAnswerBody(ask(), [{ selected: ["2"], custom: "" }, { selected: ["1", "2"], custom: "" }])).toEqual({
      answers: [{ selected: [], selectedOptionIds: ["2"] }, { selected: [], selectedOptionIds: ["1", "2"] }],
    });
    // A single choice sends its pick and its text together; a field that takes none drops the text.
    expect(askCardAnswerBody(ask(), [{ selected: ["2"], custom: " Green " }, { selected: ["1"], custom: "x" }])).toEqual({
      answers: [{ selected: [], selectedOptionIds: ["2"], custom: "Green" }, { selected: [], selectedOptionIds: ["1"] }],
    });
  });

  test("a claude card sends the pick and the note together", () => {
    expect(askCardAnswerBody(ask({ source: "claude-host" }), [{ selected: ["Red"], custom: "" }])).toEqual({
      answers: [{ selected: ["Red"], custom: undefined }],
    });
    expect(askCardAnswerBody(ask({ source: "claude-host" }), [{ selected: ["Red"], custom: " darker\nshade " }])).toEqual({
      answers: [{ selected: ["Red"], custom: "darker\nshade" }],
    });
  });

  test("a cursor card sends option ids with the text, for a single and a multiple choice", () => {
    const cursorAsk = ask({
      source: "cursor",
      questions: [
        { id: "q1", question: "Pick", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] },
        { id: "q2", question: "Pick many", multiSelect: true, options: [{ id: "c", label: "Gamma" }, { id: "d", label: "Delta" }] },
      ],
    });
    expect(
      askCardAnswerBody(cursorAsk, [{ selected: ["b"], custom: " a note " }, { selected: ["c", "d"], custom: "" }]),
    ).toEqual({
      answers: [
        { selected: ["Beta"], selectedOptionIds: ["b"], custom: "a note" },
        { selected: ["Gamma", "Delta"], selectedOptionIds: ["c", "d"], custom: undefined },
      ],
    });
    // Text alone is an answer now: no pick, no ids.
    expect(askCardAnswerBody(cursorAsk, [{ selected: [], custom: "mine" }, { selected: ["c"], custom: "" }]).answers[0]).toEqual({
      selected: [],
      custom: "mine",
    });
  });
});

describe("which questions take typed text", () => {
  test("a form field says so itself; claude and cursor always take it", () => {
    expect(askTakesText("antigravity", { allowCustom: true })).toBe(true);
    expect(askTakesText("antigravity", { allowCustom: false })).toBe(false);
    expect(askTakesText("opencode", {})).toBe(false);
    expect(askTakesText("claude-host", {})).toBe(true);
    expect(askTakesText("cursor", {})).toBe(true);
    expect(askTakesText(undefined, {})).toBe(true);
  });

  test("a question that takes no text shows no text box, and every other one shows its testid and an aria-label equal to its placeholder", () => {
    const form = card(ask());
    expect(form).not.toContain('data-testid="ask-questions-custom-1"');
    for (const source of ["claude-host", "cursor", "opencode", "antigravity"] as const) {
      const markup = card(ask({ source }));
      expect(markup).toContain('data-testid="ask-questions-custom-0"');
      expect(markup).toContain('aria-label="Type your own answer"');
      expect(markup).toContain('placeholder="Type your own answer"');
      expect(markup).not.toContain("Custom answer");
      expect(markup).not.toContain("replaces the selection");
    }
    // Claude's second question is multiple choice and takes text too.
    expect(card(ask({ source: "claude-host" }))).toContain('data-testid="ask-questions-custom-1"');
  });
});

describe("Review is gated on every question having an answer", () => {
  const two = ask({ source: "claude-host" });
  test("a pick or non-blank text answers; nothing or blank text does not", () => {
    expect(askCardCanSubmit(two, [{ selected: [], custom: "" }, { selected: [], custom: "" }])).toBe(false);
    expect(askCardCanSubmit(two, [{ selected: ["Red"], custom: "" }, { selected: [], custom: "  \n" }])).toBe(false);
    expect(askCardCanSubmit(two, [{ selected: ["Red"], custom: "" }, { selected: [], custom: "mine" }])).toBe(true);
    expect(askCardCanSubmit(two, [{ selected: ["Red"], custom: "" }, { selected: ["Small"], custom: "" }])).toBe(true);
  });
  test("a note without a pick is a custom answer, and un-picking leaves the question unanswered when the text is blank", () => {
    expect(askCardCanSubmit(two, [{ selected: [], custom: "note" }, { selected: ["Small"], custom: "" }])).toBe(true);
    expect(askCardCanSubmit(two, [{ selected: [], custom: "" }, { selected: ["Small"], custom: "" }])).toBe(false);
  });
  test("typed text on a form field that takes none is no answer", () => {
    const form = ask();
    expect(askCardCanSubmit(form, [{ selected: ["1"], custom: "" }, { selected: [], custom: "typed" }])).toBe(false);
    expect(askCardCanSubmit(form, [{ selected: ["1"], custom: "" }, { selected: ["2"], custom: "" }])).toBe(true);
  });
  test("cursor accepts text alone, which it refused before", () => {
    const cursorAsk = ask({ source: "cursor", questions: [{ id: "q", question: "Pick", options: [{ id: "a", label: "Alpha" }] }] });
    expect(askCardCanSubmit(cursorAsk, [{ selected: [], custom: "typed only" }])).toBe(true);
    expect(askCardCanSubmit(cursorAsk, [{ selected: [], custom: "" }])).toBe(false);
  });
});

describe("the review step", () => {
  const label = (v: string) => v;
  const single = { multiSelect: false };
  test("a pick shows alone; a pick with text shows the text as a note", () => {
    expect(askAnswerReview(single, "claude-host", { selected: ["Red"], custom: "" }, label)).toEqual({ lead: "Red" });
    expect(askAnswerReview(single, "claude-host", { selected: ["Red"], custom: " darker " }, label)).toEqual({ lead: "Red", note: "darker" });
  });
  test("text alone is the answer, nothing is no answer", () => {
    expect(askAnswerReview(single, "claude-host", { selected: [], custom: " mine " }, label)).toEqual({ lead: "mine" });
    expect(askAnswerReview(single, "claude-host", { selected: [], custom: "  " }, label)).toEqual({ lead: "(no answer)" });
  });
  test("multiple choice is one line, the text one more item", () => {
    expect(askAnswerReview({ multiSelect: true }, "claude-host", { selected: ["Ham", "Egg"], custom: "x" }, label)).toEqual({ lead: "Ham, Egg, x" });
    expect(askAnswerReview({ multiSelect: true }, "claude-host", { selected: [], custom: "" }, label)).toEqual({ lead: "(no answer)" });
  });
  test("picks are shown through the source's label mapping", () => {
    expect(askAnswerReview(single, "cursor", { selected: ["b"], custom: "n" }, (v) => (v === "b" ? "Beta" : v))).toEqual({ lead: "Beta", note: "n" });
  });
  test("a form pick whose value differs from its label shows the label, not the value", () => {
    const yesNo = [{ id: "true", label: "Yes" }, { id: "false", label: "No" }];
    expect(askPickLabel("antigravity", yesNo, "true")).toBe("Yes");
    expect(askPickLabel("opencode", [{ id: "opt_1", label: "Blue" }], "opt_1")).toBe("Blue");
    // An option with no id answers with its label.
    expect(askPickLabel("opencode", [{ label: "Blue" }], "Blue")).toBe("Blue");
    expect(askPickLabel("claude-host", [{ label: "Red" }], "Red")).toBe("Red");
    expect(askPickLabel("cursor", [{ id: "a", label: "Alpha" }], "a")).toBe("Alpha");
    // An unknown value is shown as it is.
    expect(askPickLabel("antigravity", yesNo, "maybe")).toBe("maybe");
  });
  test("text a form field doesn't take is not shown, as it isn't sent", () => {
    expect(askAnswerReview({ allowCustom: false }, "antigravity", { selected: ["Red"], custom: "x" }, label)).toEqual({ lead: "Red" });
  });

  const html = (review: { lead: string; note?: string }) => renderToStaticMarkup(<AskReviewAnswer review={review} qi={0} />);
  test("renders `→ Red`, then a `Note:` line below it that keeps line breaks", () => {
    const markup = html({ lead: "Red", note: "line one\nline two" });
    expect(markup).toContain("→ Red");
    expect(markup).toContain("Note: line one\nline two");
    expect(markup.indexOf("→ Red")).toBeLessThan(markup.indexOf("Note:"));
    const noteTag = markup.match(/<div[^>]*ask-questions-review-note-0[^>]*>/)![0];
    expect(noteTag).toContain("whitespace-pre-wrap");
  });
  test("text alone renders as `→ text` with no note line", () => {
    const markup = html({ lead: "mine" });
    expect(markup).toContain("→ mine");
    expect(markup).not.toContain("Note:");
    expect(markup).not.toContain("ask-questions-review-note-0");
  });
});

describe("a single-choice radio's picked option unselects", () => {
  const key = (k: string) => {
    const e = { key: k, prevented: false, preventDefault() { e.prevented = true; } };
    return e;
  };
  test("a click on a picked radio unselects; on an unpicked one it does nothing (onChange picks)", () => {
    let unselected = 0;
    askRadioHandlers(true, () => unselected++).onClick();
    expect(unselected).toBe(1);
    askRadioHandlers(false, () => unselected++).onClick();
    expect(unselected).toBe(1);
  });
  test("Space on a picked radio prevents the default and unselects; other keys and unpicked radios do nothing", () => {
    let unselected = 0;
    const picked = askRadioHandlers(true, () => unselected++);
    const space = key(" ");
    picked.onKeyDown(space);
    expect(space.prevented).toBe(true);
    expect(unselected).toBe(1);
    for (const k of ["Enter", "ArrowDown", "a"]) {
      const e = key(k);
      picked.onKeyDown(e);
      expect(e.prevented).toBe(false);
    }
    const unpicked = key(" ");
    askRadioHandlers(false, () => unselected++).onKeyDown(unpicked);
    expect(unpicked.prevented).toBe(false);
    expect(unselected).toBe(1);
  });
});

const sub = (over: Partial<Subagent> = {}): Subagent => ({
  id: "ag-r1-call",
  taskId: "t1",
  runId: "r1",
  parentKind: "antigravity_subagent",
  // The orchestrator stores the launch's title as both.
  agentType: "File Reader",
  description: "File Reader",
  spawnDepth: 1,
  sourcePath: "",
  status: "running",
  startedAt: 1,
  endedAt: null,
  ...over,
});

const tabText = (s: Subagent) =>
  renderToStaticMarkup(<SubagentTab s={s} selected={false} onSelect={() => {}} />)
    .replace(/<[^>]+>/g, "");

describe("an antigravity subagent tab", () => {
  test("is labelled with the subagent's title, once", () => {
    expect(tabText(sub())).toBe("File Reader");
  });

  test("keeps a type and a different description side by side", () => {
    expect(tabText(sub({ parentKind: "subagent", agentType: "research" }))).toBe("research· File Reader");
    expect(tabText(sub({ parentKind: "subagent", agentType: null }))).toBe("agent· File Reader");
  });
});

describe("TranscriptContent", () => {
  const NOTE = "Antigravity reports no output for a subagent.";
  const log = (subagent: Subagent | undefined, empty: boolean) =>
    renderToStaticMarkup(
      <TranscriptContent subagent={subagent} empty={empty}>
        <p>the prompt it was given</p>
      </TranscriptContent>,
    );

  test("an antigravity subagent's log says, once and under its prompt, that no output comes", () => {
    const markup = log(sub(), false);
    expect(markup.split(NOTE)).toHaveLength(2);
    expect(markup.indexOf("the prompt it was given")).toBeGreaterThanOrEqual(0);
    expect(markup.indexOf(NOTE)).toBeGreaterThan(markup.indexOf("the prompt it was given"));
  });

  test("with no prompt it says the same instead of waiting", () => {
    const markup = log(sub(), true);
    expect(markup.split(NOTE)).toHaveLength(2);
    expect(markup).not.toContain("Waiting for the first event");
    expect(markup).not.toContain("the prompt it was given");
  });

  test("other streams show their content, or wait for it, with no note", () => {
    for (const subagent of [undefined, sub({ parentKind: "subagent" }), sub({ parentKind: "copilot_subagent" })]) {
      const full = log(subagent, false);
      expect(full).toContain("the prompt it was given");
      expect(full).not.toContain(NOTE);
      const none = log(subagent, true);
      expect(none).toContain("Waiting for the first event…");
      expect(none).not.toContain(NOTE);
      expect(none).not.toContain("the prompt it was given");
    }
  });
});
