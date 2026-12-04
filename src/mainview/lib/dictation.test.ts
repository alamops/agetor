import { describe, expect, test } from "bun:test";
import { appendDictation, dictationErrorMessage, recognitionCtor } from "./dictation.ts";

describe("appendDictation", () => {
  test("adds one space between typed and dictated text", () => {
    expect(appendDictation("Create a task", "to fix login")).toBe("Create a task to fix login");
  });

  test("no extra space into an empty box or after whitespace", () => {
    expect(appendDictation("", "  hello ")).toBe("hello");
    expect(appendDictation("line one\n", "line two")).toBe("line one\nline two");
    expect(appendDictation("trailing ", "word")).toBe("trailing word");
  });

  test("blank dictation leaves the text alone", () => {
    expect(appendDictation("keep", "   ")).toBe("keep");
  });
});

describe("dictationErrorMessage", () => {
  test("silence and a user stop are not errors", () => {
    expect(dictationErrorMessage("no-speech")).toBeNull();
    expect(dictationErrorMessage("aborted")).toBeNull();
  });

  test("a permission refusal points at System Settings", () => {
    expect(dictationErrorMessage("not-allowed")).toContain("System Settings");
    expect(dictationErrorMessage("service-not-allowed")).toContain("System Settings");
  });

  test("an unknown code still says something", () => {
    expect(dictationErrorMessage("bad-grammar")).toContain("bad-grammar");
  });
});

describe("recognitionCtor", () => {
  class Fake {}
  test("prefers the standard name, falls back to the WebKit one, else null", () => {
    expect(recognitionCtor({ SpeechRecognition: Fake })).toBe(Fake as never);
    expect(recognitionCtor({ webkitSpeechRecognition: Fake })).toBe(Fake as never);
    expect(recognitionCtor({})).toBeNull();
    expect(recognitionCtor(null)).toBeNull();
  });
});
