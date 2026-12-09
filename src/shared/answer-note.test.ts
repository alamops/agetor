import { describe, expect, test } from "bun:test";
import { joinAnswerNote } from "./answer-note.ts";

describe("joinAnswerNote", () => {
  test("adds a period after a plain label", () => {
    expect(joinAnswerNote("Red", "x")).toBe("Red. Notes: x");
  });
  test("adds no period after a label that ends in punctuation", () => {
    expect(joinAnswerNote("Use Redis?", "x")).toBe("Use Redis? Notes: x");
    expect(joinAnswerNote("Do it!", "x")).toBe("Do it! Notes: x");
    expect(joinAnswerNote("Done.", "x")).toBe("Done. Notes: x");
  });
  test("a trailing parenthesis still gets a period", () => {
    expect(joinAnswerNote("Red (Recommended)", "x")).toBe("Red (Recommended). Notes: x");
  });
  test("keeps the lines of a multi-line note and trims the ends", () => {
    expect(joinAnswerNote("  Red ", "  one\ntwo\n\nthree \n")).toBe("Red. Notes: one\ntwo\n\nthree");
  });
});
