import { describe, expect, test } from "bun:test";
import { askDraftAnswered, askTextPlaceholder, toggleAskPick, type AskDraft } from "./ask-draft.ts";

const d = (selected: string[], custom = ""): AskDraft => ({ selected, custom });

describe("toggleAskPick (single choice)", () => {
  test("picking with text typed keeps the text, which becomes a note", () => {
    expect(toggleAskPick(d([], "x"), "Red", false)).toEqual(d(["Red"], "x"));
  });
  test("clicking the picked option unselects it and keeps the text", () => {
    expect(toggleAskPick(d(["Red"], "x"), "Red", false)).toEqual(d([], "x"));
  });
  test("clicking another option replaces the pick and keeps the text", () => {
    expect(toggleAskPick(d(["Red"], "x"), "Blue", false)).toEqual(d(["Blue"], "x"));
  });
  test("unselecting with no text leaves an empty draft", () => {
    expect(toggleAskPick(d(["Red"]), "Red", false)).toEqual(d([]));
  });
  test("two clicks on an unpicked option leave it unpicked", () => {
    const once = toggleAskPick(d([]), "Red", false);
    expect(toggleAskPick(once, "Red", false)).toEqual(d([]));
  });
  test("does not mutate its input", () => {
    const before = d(["Red"], "x");
    toggleAskPick(before, "Red", false);
    expect(before).toEqual(d(["Red"], "x"));
  });
});

describe("toggleAskPick (multiple choice)", () => {
  test("ticks and unticks, keeping the text", () => {
    const a = toggleAskPick(d([], "x"), "Ham", true);
    expect(a).toEqual(d(["Ham"], "x"));
    const b = toggleAskPick(a, "Egg", true);
    expect(b).toEqual(d(["Ham", "Egg"], "x"));
    expect(toggleAskPick(b, "Ham", true)).toEqual(d(["Egg"], "x"));
  });
  test("unticking the last box leaves the text as a custom answer", () => {
    expect(toggleAskPick(d(["Ham"], "x"), "Ham", true)).toEqual(d([], "x"));
  });
});

describe("askDraftAnswered", () => {
  test("a pick answers", () => expect(askDraftAnswered(d(["Red"]), false)).toBe(true));
  test("text answers where the question takes text", () => {
    expect(askDraftAnswered(d([], "x"), true)).toBe(true);
  });
  test("blank text does not answer", () => expect(askDraftAnswered(d([], "  \n"), true)).toBe(false));
  test("text does not answer where the question takes none", () => {
    expect(askDraftAnswered(d([], "x"), false)).toBe(false);
  });
  test("nothing does not answer", () => expect(askDraftAnswered(d([]), true)).toBe(false));
});

describe("askTextPlaceholder", () => {
  test("is a note placeholder next to a pick", () => {
    expect(askTextPlaceholder(d(["Red"]))).toBe("Add a note (optional)");
  });
  test("is a custom-answer placeholder otherwise", () => {
    expect(askTextPlaceholder(d([]))).toBe("Type your own answer");
  });
});
