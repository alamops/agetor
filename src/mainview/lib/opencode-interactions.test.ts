// The OpenCode permission and question cards: request bodies (reason sent,
// omitted, trimmed; skip with and without a message), an option and its note
// riding together, and the client calls that carry them.
import { afterEach, describe, expect, test } from "bun:test";
import { api } from "./api.ts";
import {
  emptyOpencodeDrafts,
  opencodeAnswerBody,
  OPENCODE_REJECT_REASON_HELP,
  opencodePermissionBody,
  opencodePermissionOptionBlocked,
  opencodeSkipBody,
  type OpencodeQuestionShape,
} from "./opencode-interactions.ts";
import { askDraftAnswered, toggleAskPick } from "../../shared/ask-draft.ts";

const single: OpencodeQuestionShape = {
  multiSelect: false,
  allowCustom: true,
  options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
};
const multi: OpencodeQuestionShape = {
  multiSelect: true,
  allowCustom: true,
  options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
};
const noCustom: OpencodeQuestionShape = {
  multiSelect: false,
  options: [{ id: "a", label: "Alpha" }],
};

describe("OPENCODE_REJECT_REASON_HELP", () => {
  test("says an empty Reject skips the action and the agent continues, never that it stops", () => {
    expect(OPENCODE_REJECT_REASON_HELP).toContain("Leave empty to skip this action");
    expect(OPENCODE_REJECT_REASON_HELP).toContain("the agent continues without it");
    expect(OPENCODE_REJECT_REASON_HELP).toContain("passed to the agent");
    expect(OPENCODE_REJECT_REASON_HELP).toContain("other pending requests");
    expect(OPENCODE_REJECT_REASON_HELP.toLowerCase()).not.toContain("stop");
  });
});

describe("opencodePermissionBody", () => {
  test("reject with a typed reason sends it, trimmed", () => {
    expect(opencodePermissionBody("reject", "  too risky \n")).toEqual({ optionId: "reject", message: "too risky" });
  });
  test("reject with an empty or blank reason sends no message at all", () => {
    expect(opencodePermissionBody("reject", "")).toEqual({ optionId: "reject" });
    expect(opencodePermissionBody("reject", "  \n\t ")).toEqual({ optionId: "reject" });
    expect(Object.hasOwn(opencodePermissionBody("reject", ""), "message")).toBe(false);
  });
  test("a reason never rides with an allow option", () => {
    expect(opencodePermissionBody("once", "leftover")).toEqual({ optionId: "once" });
    expect(opencodePermissionBody("always", "leftover")).toEqual({ optionId: "always" });
  });
  test("the text is the user's own, byte for byte inside the trim", () => {
    expect(opencodePermissionBody("reject", "use  `ls`\n  instead")).toEqual({
      optionId: "reject",
      message: "use  `ls`\n  instead",
    });
  });
});

describe("opencodePermissionOptionBlocked", () => {
  test("a typed reason blocks both Allow options and never Reject", () => {
    expect(opencodePermissionOptionBlocked("once", "why")).toBe(true);
    expect(opencodePermissionOptionBlocked("always", " why ")).toBe(true);
    expect(opencodePermissionOptionBlocked("reject", "why")).toBe(false);
  });
  test("an empty or blank reason blocks nothing", () => {
    for (const id of ["once", "always", "reject"]) {
      expect(opencodePermissionOptionBlocked(id, "")).toBe(false);
      expect(opencodePermissionOptionBlocked(id, "  \n ")).toBe(false);
    }
  });
});

describe("opencodeSkipBody", () => {
  test("skip without a reason is just { skip: true }", () => {
    expect(opencodeSkipBody("")).toEqual({ skip: true });
    expect(opencodeSkipBody("   ")).toEqual({ skip: true });
    expect(opencodeSkipBody(undefined)).toEqual({ skip: true });
    expect(opencodeSkipBody(null)).toEqual({ skip: true });
  });
  test("skip with a reason carries it, trimmed", () => {
    expect(opencodeSkipBody("  not now ")).toEqual({ skip: true, message: "not now" });
  });
});

describe("single choice: an option and typed text travel together", () => {
  test("a pick with a note carries both, for the server to join", () => {
    const { answers } = opencodeAnswerBody([single], [{ selected: ["a"], custom: " use a darker shade " }]);
    expect(answers).toEqual([{ selected: [], selectedOptionIds: ["a"], custom: "use a darker shade" }]);
  });
  test("text alone carries no option", () => {
    const { answers } = opencodeAnswerBody([single], [{ selected: [], custom: "typed" }]);
    expect(answers).toEqual([{ selected: [], custom: "typed" }]);
    expect(Object.hasOwn(answers[0]!, "selectedOptionIds")).toBe(false);
  });
  test("an option answer carries ids and no custom key", () => {
    const { answers } = opencodeAnswerBody([single], [{ selected: ["b"], custom: "" }]);
    expect(answers).toEqual([{ selected: [], selectedOptionIds: ["b"] }]);
    expect(Object.hasOwn(answers[0]!, "custom")).toBe(false);
  });
  test("a note's line breaks survive the trim", () => {
    const { answers } = opencodeAnswerBody([single], [{ selected: ["a"], custom: "\none\n\ntwo\n" }]);
    expect(answers[0]!.custom).toBe("one\n\ntwo");
  });
});

describe("multiple choice sends picks and typed text together", () => {
  test("toggling through the shared draft rule, then typing, keeps both", () => {
    let d = emptyOpencodeDrafts([multi])[0]!;
    d = toggleAskPick(d, "a", true);
    d = toggleAskPick(d, "b", true);
    d = { ...d, custom: "and more" };
    expect(d).toEqual({ selected: ["a", "b"], custom: "and more" });
    d = toggleAskPick(d, "a", true);
    expect(opencodeAnswerBody([multi], [d]).answers).toEqual([{ selected: [], selectedOptionIds: ["b"], custom: "and more" }]);
  });
});

describe("fields that do not take typed text", () => {
  test("typed text is dropped from the body and is no answer", () => {
    expect(askDraftAnswered({ selected: [], custom: "typed" }, noCustom.allowCustom === true)).toBe(false);
    expect(opencodeAnswerBody([noCustom], [{ selected: ["a"], custom: "typed" }]).answers).toEqual([
      { selected: [], selectedOptionIds: ["a"] },
    ]);
    expect(opencodeAnswerBody([noCustom], [{ selected: [], custom: "typed" }]).answers).toEqual([{ selected: [] }]);
  });
});

describe("the client calls put the bodies on the wire", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  function capture(): Array<{ url: string; body: unknown }> {
    const calls: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return calls;
  }

  test("reject with a reason and reject without one", async () => {
    const calls = capture();
    await api.answerFxPermission("p1", opencodePermissionBody("reject", " nope "));
    await api.answerFxPermission("p1", opencodePermissionBody("reject", ""));
    expect(calls.map((c) => c.body)).toEqual([{ optionId: "reject", message: "nope" }, { optionId: "reject" }]);
    expect(calls[0]!.url).toContain("/fx-permissions/p1/answer");
  });

  test("an fx answer is still just { optionId }", async () => {
    const calls = capture();
    await api.answerFxPermission("p2", { optionId: "allow_once" });
    expect(calls[0]!.body).toEqual({ optionId: "allow_once" });
  });

  test("skip with and without a reason", async () => {
    const calls = capture();
    await api.skipAskQuestions("q1", " later ");
    await api.skipAskQuestions("q1", "  ");
    await api.skipAskQuestions("q1");
    expect(calls.map((c) => c.body)).toEqual([{ skip: true, message: "later" }, { skip: true }, { skip: true }]);
    expect(calls[0]!.url).toContain("/ask-questions/q1/answer");
  });

  test("a pick with a note reaches the answer route as both", async () => {
    const calls = capture();
    await api.answerAskQuestions("q2", opencodeAnswerBody([single], [{ selected: ["a"], custom: " typed " }]));
    expect(calls[0]!.body).toEqual({ answers: [{ selected: [], selectedOptionIds: ["a"], custom: "typed" }] });
  });
});
