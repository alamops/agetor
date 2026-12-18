// The live transcript's region in the field (docs/architecture/dictation.md, "Live transcript"): where it opens, how it
// follows edits around it, when it is lost, what a write and a restore leave, and where a long recording is cut. No DOM in
// `bun test`, so the field is a small fake with the surface `live.ts` touches.
import { describe, expect, test } from "bun:test";
import {
  joinLiveText,
  openLiveRegion,
  quietestCut,
  reconcileLiveRegion,
  restoreLiveRegion,
  writeLivePreview,
} from "./live.ts";

class FakeField {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  maxLength = -1;
  isConnected = true;
  inputs = 0;
  readonly ownerDocument: { activeElement: unknown } = { activeElement: null };
  constructor(value = "", caret = value.length, end = caret) {
    this.value = value;
    this.selectionStart = caret;
    this.selectionEnd = end;
  }
  setSelectionRange(a: number, b: number): void {
    this.selectionStart = a;
    this.selectionEnd = b;
  }
  dispatchEvent(): boolean {
    this.inputs++;
    return true;
  }
}
type El = HTMLTextAreaElement;
const asEl = (f: FakeField): El => f as unknown as El;
function focused(value: string, caret = value.length, end = caret): FakeField {
  const f = new FakeField(value, caret, end);
  f.ownerDocument.activeElement = f;
  return f;
}

describe("openLiveRegion", () => {
  test("at the caret of a focused field, over its selection; at the end of one that isn't focused", () => {
    expect(openLiveRegion(asEl(focused("abc def", 3)))).toMatchObject({ start: 3, end: 3, replaced: "" });
    expect(openLiveRegion(asEl(focused("abc def", 4, 7)))).toMatchObject({ start: 4, end: 7, replaced: "def" });
    expect(openLiveRegion(asEl(new FakeField("abc def", 1)))).toMatchObject({ start: 7, end: 7, replaced: "" });
  });
});

describe("writeLivePreview and restoreLiveRegion", () => {
  test("the words are formatted like the final text, React hears an input event, the caret stays after them", () => {
    const f = focused("Fix the bug");
    const r = openLiveRegion(asEl(f));
    expect(writeLivePreview(r, "in login", "prose")).toBe(true);
    expect(f.value).toBe("Fix the bug in login");
    expect(f.inputs).toBe(1);
    expect(f.selectionStart).toBe(f.value.length);
    expect(writeLivePreview(r, "in the login page", "prose")).toBe(true);
    expect(f.value).toBe("Fix the bug in the login page");
    // The same words again write nothing.
    expect(writeLivePreview(r, "in the login page", "prose")).toBe(true);
    expect(f.inputs).toBe(2);
    expect(restoreLiveRegion(r)).toEqual({ start: 11, end: 11 });
    expect(f.value).toBe("Fix the bug");
  });

  test("a selection the words replace comes back on restore", () => {
    const f = focused("open src/app.ts", 5, 8);
    const r = openLiveRegion(asEl(f));
    writeLivePreview(r, "lib", "prose");
    expect(f.value).toBe("open lib/app.ts");
    expect(restoreLiveRegion(r)).toEqual({ start: 5, end: 8 });
    expect(f.value).toBe("open src/app.ts");
  });

  test("the field's length limit cuts the preview", () => {
    const f = focused("12345");
    f.maxLength = 9;
    const r = openLiveRegion(asEl(f));
    writeLivePreview(r, "abcdefgh", "prose");
    expect(f.value).toBe("12345 abc");
  });
});

describe("reconcileLiveRegion", () => {
  test("an edit before the region moves it, one after leaves it, one inside loses it", () => {
    const f = focused("ab");
    const r = openLiveRegion(asEl(f));
    writeLivePreview(r, "words", "prose");
    expect(f.value).toBe("ab words");
    f.value = "XXab words";
    expect(reconcileLiveRegion(r)).toBe(true);
    expect(f.value.slice(r.start, r.end)).toBe(" words");
    f.value = "XXab words!!";
    expect(reconcileLiveRegion(r)).toBe(true);
    expect(f.value.slice(r.start, r.end)).toBe(" words");
    expect(writeLivePreview(r, "more words", "prose")).toBe(true);
    expect(f.value).toBe("XXab more words!!");
    f.value = "XXab mXre words!!";
    expect(reconcileLiveRegion(r)).toBe(false);
    expect(writeLivePreview(r, "other", "prose")).toBe(false);
    expect(f.value).toBe("XXab mXre words!!");
  });

  test("a cleared box or a field off the page loses it", () => {
    const f = focused("");
    const r = openLiveRegion(asEl(f));
    writeLivePreview(r, "hello", "prose");
    f.value = "";
    expect(reconcileLiveRegion(r)).toBe(false);
    const g = focused("");
    const q = openLiveRegion(asEl(g));
    g.isConnected = false;
    expect(reconcileLiveRegion(q)).toBe(false);
    expect(restoreLiveRegion(q)).toBeNull();
  });
});

describe("joinLiveText", () => {
  test("pieces join with the space the formatting rules give them", () => {
    expect(joinLiveText("", "hello", "prose")).toBe("hello");
    expect(joinLiveText("hello.", "world", "prose")).toBe("hello. world");
    expect(joinLiveText("东京", "大阪", "prose")).toBe("东京大阪");
    expect(joinLiveText("hello", "  ", "prose")).toBe("hello");
  });
});

describe("quietestCut", () => {
  test("the middle of the quietest 100 ms between the bounds", () => {
    const pcm = new Int16Array(16000 * 3).fill(3000);
    pcm.fill(0, 16000 * 2, 16000 * 2 + 1600);
    expect(quietestCut(pcm, 16000, 16000 * 3 - 8000)).toBe(16000 * 2 + 800);
    // Outside the bounds the silence is not looked at.
    expect(quietestCut(pcm, 0, 16000)).toBeLessThanOrEqual(16000);
    expect(quietestCut(pcm, 100, 200)).toBe(200);
  });
});
