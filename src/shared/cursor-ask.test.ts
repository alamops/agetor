import { describe, expect, test } from "bun:test";
import {
  cursorAskAnswersFromLabels,
  cursorAskCardHeading,
  cursorAskFromToolUse,
  cursorAskOptionChoiceLabel,
  cursorAskPicksFromValues,
  cursorAskPlainLines,
  cursorAskReply,
  cursorAskToolBanner,
  cursorAskToolFooter,
  formatCursorAskFollowup,
  questionText,
} from "./cursor-ask.ts";

const questions = [
  {
    id: "q1",
    multiSelect: false,
    options: [
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta" },
      { id: "a2", label: "Alpha" },
    ],
  },
  {
    id: "q2",
    multiSelect: true,
    options: [
      { id: "c", label: "Gamma" },
      { id: "d", label: "Delta" },
    ],
  },
];

describe("questionText", () => {
  test("prompt wins over promptMarkdown", () => {
    expect(questionText("plain", "# md")).toBe("plain");
  });

  test("empty prompt falls through to promptMarkdown", () => {
    expect(questionText("", "# md")).toBe("# md");
    expect(questionText(undefined, "only md")).toBe("only md");
  });

  test("both empty is an empty string", () => {
    expect(questionText("", "")).toBe("");
    expect(questionText(null, null)).toBe("");
  });
});

describe("cursorAskFromToolUse", () => {
  test("reads the pinned envelope", () => {
    const view = cursorAskFromToolUse({
      id: "call-1",
      name: "askQuestionToolCall",
      input: {
        askQuestionToolCall: {
          args: {
            title: "Pick",
            questions: [{
              id: "q1",
              prompt: "",
              promptMarkdown: "Which?",
              allowMultiple: false,
              options: [{ id: "a", label: "Alpha" }],
            }],
          },
        },
        toolCallId: "call-1",
      },
    });
    expect(view).toEqual({
      title: "Pick",
      toolCallId: "call-1",
      questions: [{
        id: "q1",
        prompt: "",
        promptMarkdown: "Which?",
        text: "Which?",
        allowMultiple: false,
        options: [{ id: "a", label: "Alpha" }],
      }],
    });
  });

  test("rejects a different tool", () => {
    expect(cursorAskFromToolUse({ name: "Bash", input: {} })).toBeNull();
  });
});

describe("cursorAskAnswersFromLabels", () => {
  test("a pick that names no current option is an error, even with text beside it; text alone and a repeated pick are fine", () => {
    const questions = [{ id: "q1", options: [{ id: "a", label: "Alpha" }] }];
    for (const pick of [{ selected: ["Gone"] }, { selected: [], selectedOptionIds: ["gone"] }, { selected: ["Alpha"], selectedOptionIds: ["a", "gone"] }]) {
      expect(cursorAskAnswersFromLabels(questions, [{ ...pick, custom: "note" }]).ok).toBe(false);
      expect(cursorAskAnswersFromLabels(questions, [pick]).ok).toBe(false);
    }
    expect(cursorAskAnswersFromLabels(questions, [{ selected: [], selectedOptionIds: [], custom: "note" }]))
      .toEqual({ ok: true, answers: [{ questionId: "q1", selectedOptionIds: [], text: "note" }] });
    for (const pick of [{ selected: ["Alpha", "Alpha"] }, { selected: [], selectedOptionIds: ["a", "a"] }]) {
      expect(cursorAskAnswersFromLabels(questions, [pick])).toEqual({ ok: true, answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] });
    }
  });

  test("duplicate labels bind in order", () => {
    const mapped = cursorAskAnswersFromLabels(
      questions,
      [{ selected: ["Alpha", "Alpha"] }, { selected: ["Gamma"] }],
    );
    expect(mapped.ok).toBe(true);
    if (!mapped.ok) return;
    expect(mapped.answers[0]).toEqual({ questionId: "q1", selectedOptionIds: ["a", "a2"] });
    expect(mapped.answers[1]).toEqual({ questionId: "q2", selectedOptionIds: ["c"] });
  });

  test("an explicit id selects the second option that shares a label", () => {
    const mapped = cursorAskAnswersFromLabels(
      questions,
      [{ selected: ["Alpha"], selectedOptionIds: ["a2"] }, { selected: [] }],
    );
    expect(mapped).toEqual({
      ok: true,
      answers: [
        { questionId: "q1", selectedOptionIds: ["a2"] },
        { questionId: "q2", selectedOptionIds: [] },
      ],
    });
  });

  test("text rides along as `text` and keeps the picked ids, single or multiple", () => {
    const mapped = cursorAskAnswersFromLabels(
      questions,
      [{ selected: ["Beta"], custom: " typed " }, { selected: ["Gamma"], custom: "also" }],
    );
    expect(mapped).toEqual({
      ok: true,
      answers: [
        { questionId: "q1", selectedOptionIds: ["b"], text: "typed" },
        { questionId: "q2", selectedOptionIds: ["c"], text: "also" },
      ],
    });
  });

  test("a custom answer with no pick is accepted, and blank text is dropped", () => {
    const mapped = cursorAskAnswersFromLabels(
      questions,
      [{ selected: [], custom: "only" }, { selected: ["Delta"], custom: "   " }],
    );
    expect(mapped).toEqual({
      ok: true,
      answers: [
        { questionId: "q1", selectedOptionIds: [], text: "only" },
        { questionId: "q2", selectedOptionIds: ["d"] },
      ],
    });
  });
});

describe("formatCursorAskFollowup", () => {
  test("names the mapped option, and a pick plus text reads `Option. Notes: text` on a single choice", () => {
    expect(formatCursorAskFollowup(
      [{ question: "Which?", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] }],
      [{ questionId: "q1", selectedOptionIds: ["b"] }],
    )).toBe('Here are my answers: "Which?"="Beta".');
    expect(formatCursorAskFollowup(
      [{ question: "Which?", options: [{ id: "b", label: "Beta" }] }],
      [{ questionId: "q1", selectedOptionIds: [], text: "typed" }],
    )).toBe('Here are my answers: "Which?"="typed".');
    expect(formatCursorAskFollowup(
      [{ question: "Which?", options: [{ id: "b", label: "Beta" }] }],
      [{ questionId: "q1", selectedOptionIds: ["b"], text: "typed" }],
    )).toBe('Here are my answers: "Which?"="Beta. Notes: typed".');
    expect(formatCursorAskFollowup(
      [{ question: "Use Redis?", options: [{ id: "b", label: "Use Redis?" }] }],
      [{ questionId: "q1", selectedOptionIds: ["b"], text: "typed" }],
    )).toBe('Here are my answers: "Use Redis?"="Use Redis? Notes: typed".');
  });

  test("a multiple-choice question lists the picks then the text, with no Notes:", () => {
    expect(formatCursorAskFollowup(
      [{ question: "Which?", multiSelect: true, options: [{ id: "c", label: "Gamma" }, { id: "d", label: "Delta" }] }],
      [{ questionId: "q1", selectedOptionIds: ["c", "d"], text: "also" }],
    )).toBe('Here are my answers: "Which?"="Gamma, Delta, also".');
  });

  test("a shared label keeps the option id the card selected", () => {
    const options = [
      { id: "a", label: "Alpha" },
      { id: "a2", label: "Alpha" },
    ];
    expect(formatCursorAskFollowup(
      [{ question: "Which?", options }],
      [{ questionId: "q1", selectedOptionIds: ["a2"] }],
    )).toBe('Here are my answers: "Which?"="Alpha (a2)".');
    expect(formatCursorAskFollowup(
      [{ question: "Which?", options }],
      [{ questionId: "q1", selectedOptionIds: ["a", "a2"] }],
    )).toBe('Here are my answers: "Which?"="Alpha (a), Alpha (a2)".');
  });
});

describe("cursorAskPlainLines", () => {
  test("title and two questions", () => {
    expect(cursorAskPlainLines({
      title: "Ship it?",
      questions: [
        { text: "Which branch?", options: [{ label: "main" }, { label: "dev" }] },
        { prompt: "", promptMarkdown: "Who reviews?", options: [{ label: "Ada" }] },
      ],
    })).toEqual([
      "Ship it?",
      "Which branch?",
      "  main",
      "  dev",
      "Who reviews?",
      "  Ada",
    ]);
  });

  test("a duplicated option label keeps its id", () => {
    expect(cursorAskPlainLines({
      questions: [{
        text: "Which Alpha?",
        options: [
          { id: "a", label: "Alpha" },
          { id: "a2", label: "Alpha" },
          { id: "b", label: "Beta" },
        ],
      }],
    })).toEqual([
      "Which Alpha?",
      "  Alpha (a)",
      "  Alpha (a2)",
      "  Beta",
    ]);
  });
});

describe("cursor ask copy and duplicate labels", () => {
  test("a dead agent does not reuse the restart heading or the waiting line", () => {
    expect(cursorAskCardHeading("live")).toBe("Cursor is waiting");
    expect(cursorAskCardHeading("restart-followup", "child-exit")).toBe("Cursor's wait ended when the agent exited");
    expect(cursorAskCardHeading("restart-followup", "restart")).toBe("Cursor's wait ended when Agetor restarted");
    expect(cursorAskCardHeading("restart-followup")).toBe("Cursor's wait ended when Agetor restarted");
    expect(cursorAskToolBanner("live")).toBe("Cursor is waiting — answer it in the card above.");
    expect(cursorAskToolBanner("restart-followup", "child-exit")).toBe(
      "Cursor's wait ended when the agent exited — answer it in the card above.",
    );
    expect(cursorAskToolBanner(undefined)).toBe("Cursor is waiting — answer it in the card above.");
    expect(cursorAskToolFooter(undefined)).toBeNull();
    expect(cursorAskToolFooter({ delivery: "live" })).toBe("Cursor is waiting — answer it in the card above.");
    expect(cursorAskToolFooter({ delivery: "restart-followup", followupCause: "child-exit" })).toBe(
      "Cursor's wait ended when the agent exited — answer it in the card above.",
    );
    expect(cursorAskToolFooter({ delivery: "restart-followup" })).toBe(
      "Cursor's wait ended when Agetor restarted — answer it in the card above.",
    );
  });

  test("picker values keep the second shared label", () => {
    const options = [
      { id: "a", label: "Alpha" },
      { id: "a2", label: "Alpha" },
    ];
    expect(cursorAskOptionChoiceLabel(options[1]!, options)).toBe("Alpha (a2)");
    expect(cursorAskPicksFromValues(options, ["a2"])).toEqual({
      selected: ["Alpha"],
      selectedOptionIds: ["a2"],
    });
    expect(cursorAskPicksFromValues([{ label: "Alpha" }], ["Alpha"])).toEqual({ selected: ["Alpha"] });
  });

});

describe("cursorAskReply", () => {
  const asks = [
    { question: "Pick one", multiSelect: false, options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] },
    { question: "Pick some", multiSelect: true, options: [{ id: "c", label: "Gamma" }, { id: "d", label: "Delta" }] },
  ];

  test("no text anywhere is the plain answered reply with option ids only", () => {
    expect(cursorAskReply(asks, [
      { questionId: "q1", selectedOptionIds: ["b"] },
      { questionId: "q2", selectedOptionIds: ["c", "d"] },
    ])).toEqual({
      outcome: "answered",
      answers: [
        { questionId: "q1", selectedOptionIds: ["b"] },
        { questionId: "q2", selectedOptionIds: ["c", "d"] },
      ],
    });
    // Blank text counts as none.
    const blank = cursorAskReply(asks, [
      { questionId: "q1", selectedOptionIds: ["b"], text: "  " },
      { questionId: "q2", selectedOptionIds: ["c"] },
    ]);
    expect(blank.outcome).toBe("answered");
  });

  test("a note on one question skips with a reason that names every question and answer", () => {
    const reply = cursorAskReply(asks, [
      { questionId: "q1", selectedOptionIds: ["b"], text: "darker" },
      { questionId: "q2", selectedOptionIds: ["c"] },
    ]);
    expect(reply).toEqual({
      outcome: "skipped",
      reason: 'Here are my answers: "Pick one"="Beta. Notes: darker", "Pick some"="Gamma".',
    });
  });

  test("a custom answer on one of two questions still names the other question", () => {
    const reply = cursorAskReply(asks, [
      { questionId: "q1", selectedOptionIds: ["a"] },
      { questionId: "q2", selectedOptionIds: [], text: "my own" },
    ]);
    expect(reply).toEqual({
      outcome: "skipped",
      reason: 'Here are my answers: "Pick one"="Alpha", "Pick some"="my own".',
    });
  });
});
