// Putting a transcript into a field (docs/plans/agetor-whisper.md §4 T6, A7):
// caret, selection, spacing per kind, execCommand first (undoable), the
// setRangeText fallback, focus rules and maxLength. No DOM in `bun test`, so
// the field is a small fake with the same surface `insertTranscript` touches.
import { describe, expect, test } from "bun:test";
import type { DictationFieldKind } from "../../../shared/dictation.ts";
import { cutToLength, insertTranscript } from "./insert.ts";

interface FakeDoc {
  activeElement: unknown;
  body: object;
  documentElement: object;
  execCommand?: (cmd: string, ui: boolean, text: string) => boolean;
  /** The open modal dialogs in DOM order (the last is the topmost) and the run panel while it is open: the layers a field must be in the top of. */
  dialogs: Array<{ contains(el: unknown): boolean }>;
  runPanel: { contains(el: unknown): boolean } | null;
  querySelectorAll(sel: string): unknown[];
  querySelector(sel: string): unknown;
}

/** A document that answers the layer queries the way the real one does: by what the selector names. */
function layeredDoc(): Pick<FakeDoc, "dialogs" | "runPanel" | "querySelectorAll" | "querySelector"> {
  return {
    dialogs: [],
    runPanel: null,
    querySelectorAll(this: FakeDoc, sel: string): unknown[] {
      return sel.includes("aria-modal") ? this.dialogs : [];
    },
    querySelector(this: FakeDoc, sel: string): unknown {
      return sel.includes("data-run-panel-open") ? this.runPanel : null;
    },
  };
}

class FakeField {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  maxLength = -1;
  parentElement: { contains(x: unknown): boolean } | null = null;
  readonly doc: FakeDoc = { activeElement: null, body: {}, documentElement: {}, ...layeredDoc() } as FakeDoc;
  /** Everything the fake saw, in order. */
  readonly log: string[] = [];
  /** `input` events a listener (React's onChange) would have seen. */
  inputEvents = 0;
  /** How `execCommand("insertText")` behaves: works, is refused (false), throws, or reports success but leaves other text. */
  exec: "works" | "refused" | "throws" | "wrong" = "works";
  rangeTextThrows = false;

  constructor(value = "", caret = value.length, end = caret) {
    this.value = value;
    this.selectionStart = caret;
    this.selectionEnd = end;
    this.doc.execCommand = (cmd, _ui, text) => {
      this.log.push(`exec:${cmd}:${text}`);
      if (this.exec === "throws") throw new Error("execCommand unavailable");
      if (this.exec === "refused") return false;
      if (this.exec === "wrong") {
        this.value = "SOMETHING ELSE";
        return true;
      }
      this.value = this.value.slice(0, this.selectionStart) + text + this.value.slice(this.selectionEnd);
      this.selectionStart = this.selectionEnd = this.selectionStart + text.length;
      this.inputEvents++;
      return true;
    };
  }
  get ownerDocument(): FakeDoc {
    return this.doc;
  }
  focusIt(): this {
    this.doc.activeElement = this;
    return this;
  }
  setSelectionRange(a: number, b: number): void {
    this.log.push("select");
    this.selectionStart = a;
    this.selectionEnd = b;
  }
  focus(): void {
    this.log.push("focus");
    this.doc.activeElement = this;
  }
  setRangeText(text: string, start: number, end: number, _mode: string): void {
    this.log.push("setRangeText");
    if (this.rangeTextThrows) throw new Error("not for this input type");
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
  dispatchEvent(_e: Event): boolean {
    this.log.push("input-event");
    this.inputEvents++;
    return true;
  }
  asEl(): HTMLTextAreaElement {
    return this as unknown as HTMLTextAreaElement;
  }
}

function insert(f: FakeField, kind: DictationFieldKind, text: string, opts?: Parameters<typeof insertTranscript>[3]) {
  return insertTranscript(f.asEl(), kind, text, opts);
}

describe("into an empty field", () => {
  for (const kind of ["prose", "title", "search"] as const) {
    test(`${kind}: no leading space`, () => {
      const f = new FakeField("").focusIt();
      expect(insert(f, kind, "  hello there  ")).toEqual({ inserted: "hello there", truncated: false });
      expect(f.value).toBe("hello there");
    });
  }
});

describe("at the caret", () => {
  test("mid-text: spaced from the word before, and the rest of the text follows", () => {
    const f = new FakeField("hello world", 5).focusIt();
    expect(insert(f, "prose", "big")).toEqual({ inserted: " big", truncated: false });
    expect(f.value).toBe("hello big world");
    expect(f.selectionStart).toBe(9);
  });

  test("after whitespace, a line break or an opening bracket: no extra space", () => {
    for (const before of ["hello ", "hello\n", "hello\t", "(", "[", "{"]) {
      const f = new FakeField(before).focusIt();
      insert(f, "prose", "x");
      expect(f.value).toBe(`${before}x`);
    }
  });

  test("after a word or a closing bracket or punctuation: one space", () => {
    for (const before of ["hello", "done.", "a)", "ok,"]) {
      const f = new FakeField(before).focusIt();
      insert(f, "prose", "x");
      expect(f.value).toBe(`${before} x`);
    }
  });

  // R4-S3: the spacing looks at both sides of the caret.
  test("words dictated in front of a word get a space after them, and the caret ends after it", () => {
    const f = new FakeField("fix the login bug", 8).focusIt();
    expect(insert(f, "title", "broken")).toEqual({ inserted: "broken ", truncated: false });
    expect(f.value).toBe("fix the broken login bug");
    expect(f.selectionStart).toBe(15);
    const g = new FakeField("fix the login bug", 8).focusIt();
    insert(g, "prose", "Broken.");
    expect(g.value).toBe("fix the Broken. login bug");
    const h = new FakeField("ab cd", 3).focusIt();
    insert(h, "prose", "X");
    expect(h.value).toBe("ab X cd");
  });

  test("no space is added in front of whitespace, punctuation or the end of the text", () => {
    for (const [value, caret, expected] of [
      ["hello world", 5, "hello big world"], // the space is already there
      ["hello.", 5, "hello big."],
      ["hello, world", 5, "hello big, world"],
      ["see (this)", 9, "see (this big)"],
      ["a\nb", 1, "a big\nb"],
      ["hello", 5, "hello big"],
    ] as const) {
      const f = new FakeField(value, caret).focusIt();
      insert(f, "prose", "big");
      expect([value, f.value]).toEqual([value, expected]);
    }
  });

  test("over a selection: the joins of the selection stay (R6-S2 rule 1); the space after follows the text behind a caret", () => {
    const f = new FakeField("fix the old bug", 8, 11).focusIt();
    insert(f, "prose", "new");
    expect(f.value).toBe("fix the new bug"); // the space after the selection is already there
    const g = new FakeField("fix the old-bug", 8, 11).focusIt();
    insert(g, "prose", "new");
    expect(g.value).toBe("fix the new-bug"); // a hyphen takes none
    const h = new FakeField("fix the oldbug", 8, 11).focusIt();
    insert(h, "prose", "new");
    expect(h.value).toBe("fix the newbug"); // the selection ended against a word: a join the selection had stays one (R6-S2)
    const c = new FakeField("fix the oldbug", 11).focusIt(); // a caret there is not a replaced word: the words go between two words
    insert(c, "prose", "new");
    expect(c.value).toBe("fix the old new bug");
  });

  test("R6-S2: a path or a possessive keeps its join when its middle part is replaced", () => {
    const a = new FakeField("open src/app.ts", 5, 8).focusIt();
    insert(a, "prose", "lib");
    expect(a.value).toBe("open lib/app.ts");
    const b = new FakeField("ask Bob's team", 4, 7).focusIt();
    insert(b, "prose", "Anna");
    expect(b.value).toBe("ask Anna's team");
    const c = new FakeField("app/old/x.ts", 4, 7).focusIt();
    insert(c, "prose", "lib");
    expect(c.value).toBe("app/lib/x.ts");
  });

  test("an unfocused field takes the words at the end: nothing follows them", () => {
    const f = new FakeField("fix the login bug", 8);
    insert(f, "prose", "again");
    expect(f.value).toBe("fix the login bug again");
  });
});

describe("over a selection (A7: dictating over a selection acts like typing)", () => {
  test("replaces the selected text", () => {
    const f = new FakeField("hello world", 6, 11).focusIt();
    insert(f, "prose", "there");
    expect(f.value).toBe("hello there");
  });

  test("spacing follows the text before the selection, not the selected text", () => {
    const f = new FakeField("hello world", 5, 11).focusIt();
    insert(f, "prose", "there");
    expect(f.value).toBe("hello there");
    const g = new FakeField("hello world", 0, 11).focusIt();
    insert(g, "prose", "bye");
    expect(g.value).toBe("bye");
  });

  test("replaceSelection:false inserts at the end of the selection instead", () => {
    const f = new FakeField("hello world", 0, 5).focusIt();
    insert(f, "prose", "big", { replaceSelection: false });
    expect(f.value).toBe("hello big world");
  });
});

describe("per kind", () => {
  test("title: line breaks become spaces and one final full stop goes", () => {
    const f = new FakeField("").focusIt();
    expect(insert(f, "title", "Fix the bug.\nin login.\n").inserted).toBe("Fix the bug. in login");
    const g = new FakeField("").focusIt();
    expect(insert(g, "title", "日本語。").inserted).toBe("日本語");
  });

  test("search: same one-line treatment, and a space from the text before", () => {
    const f = new FakeField("auth").focusIt();
    expect(insert(f, "search", "login.\nflow").inserted).toBe(" login. flow");
  });

  test("prose keeps its line breaks and its final full stop", () => {
    const f = new FakeField("").focusIt();
    expect(insert(f, "prose", "One.\nTwo.").inserted).toBe("One.\nTwo.");
  });

  test("control characters are dropped, and an empty result inserts nothing", () => {
    const f = new FakeField("keep").focusIt();
    expect(insert(f, "prose", "a\u0007b\u0000c").inserted).toBe(" abc");
    const g = new FakeField("keep").focusIt();
    expect(insert(g, "prose", "   \n ")).toEqual({ inserted: "", truncated: false });
    expect(g.value).toBe("keep");
    expect(g.log).toEqual([]);
  });
});

describe("execCommand first: the insert joins the undo stack", () => {
  test("a focused field takes execCommand insertText once, with no fallback and one input event", () => {
    const f = new FakeField("hello", 5).focusIt();
    insert(f, "prose", "world");
    expect(f.log).toContain("exec:insertText: world");
    expect(f.log.filter((l) => l.startsWith("exec")).length).toBe(1);
    expect(f.log).not.toContain("setRangeText");
    expect(f.inputEvents).toBe(1);
    expect(f.value).toBe("hello world");
  });

  test("the caret is placed before the exec, over the selection to replace", () => {
    const f = new FakeField("hello world", 6, 11).focusIt();
    insert(f, "prose", "there");
    expect(f.log.indexOf("select")).toBeLessThan(f.log.findIndex((l) => l.startsWith("exec")));
  });

  test("a refused execCommand falls back to setRangeText plus one input event", () => {
    const f = new FakeField("one", 3).focusIt();
    f.exec = "refused";
    expect(insert(f, "prose", "two")).toEqual({ inserted: " two", truncated: false });
    expect(f.value).toBe("one two");
    expect(f.log.filter((l) => l === "setRangeText").length).toBe(1);
    expect(f.inputEvents).toBe(1);
  });

  test("a throwing execCommand falls back too", () => {
    const f = new FakeField("one", 3).focusIt();
    f.exec = "throws";
    insert(f, "prose", "two");
    expect(f.value).toBe("one two");
    expect(f.inputEvents).toBe(1);
  });

  test("an execCommand that reports success but leaves other text is undone and redone by the fallback", () => {
    const f = new FakeField("one", 3).focusIt();
    f.exec = "wrong";
    insert(f, "prose", "two");
    expect(f.value).toBe("one two");
    expect(f.log).toContain("setRangeText");
  });

  test("a document without execCommand uses the fallback", () => {
    const f = new FakeField("one", 3).focusIt();
    delete f.doc.execCommand;
    insert(f, "prose", "two");
    expect(f.value).toBe("one two");
    expect(f.inputEvents).toBe(1);
  });

  test("the fallback leaves the caret after the new text", () => {
    const f = new FakeField("one", 3).focusIt();
    f.exec = "refused";
    insert(f, "prose", "two");
    expect(f.selectionStart).toBe(7);
    expect(f.selectionEnd).toBe(7);
  });
});

describe("the fallback reaches React's onChange", () => {
  test("when setRangeText is unavailable it assigns through the prototype's setter, not the patched instance one", () => {
    // React keeps a value tracker; the instance setter it patches refreshes it, so an `input`
    // event that finds the tracker already holding the new value is swallowed.
    class NativeInput {
      _v = "hello";
      selectionStart = 5;
      selectionEnd = 5;
      maxLength = -1;
      parentElement = null;
      ownerDocument = { activeElement: null as unknown, body: {}, documentElement: {}, execCommand: () => false, ...layeredDoc() };
      get value(): string {
        return this._v;
      }
      set value(v: string) {
        this._v = v;
      }
      setSelectionRange() {}
      focus() {}
      setRangeText(): void {
        throw new Error("not for this input type");
      }
      dispatchEvent(): boolean {
        if (this._v !== tracked) delivered++;
        tracked = this._v;
        return true;
      }
    }
    let tracked = "hello";
    let delivered = 0;
    const f = new NativeInput();
    // The instance-level patch React installs: writes through it update the tracker.
    Object.defineProperty(f, "value", {
      configurable: true,
      get: () => f._v,
      set: (v: string) => {
        tracked = v;
        f._v = v;
      },
    });
    const r = insertTranscript(f as unknown as HTMLInputElement, "prose", "world");
    expect(r.inserted).toBe(" world");
    expect(f.value).toBe("hello world");
    expect(delivered).toBe(1);
  });
});

describe("focus", () => {
  test("a field focused elsewhere is not focused again: the text goes at its end, with no exec", () => {
    const f = new FakeField("abc", 1);
    f.doc.activeElement = { someOtherField: true };
    expect(insert(f, "prose", "xyz")).toEqual({ inserted: " xyz", truncated: false });
    expect(f.value).toBe("abc xyz");
    expect(f.log).not.toContain("focus");
    expect(f.log.some((l) => l.startsWith("exec"))).toBe(false);
    expect(f.inputEvents).toBe(1);
  });

  test("with nothing focused it takes focus, placing the caret BEFORE focus() so a slash menu reads the right caret", () => {
    for (const pick of [() => null, (d: FakeDoc) => d.body, (d: FakeDoc) => d.documentElement]) {
      const f = new FakeField("abc", 1);
      f.doc.activeElement = pick(f.doc);
      insert(f, "prose", "xyz");
      expect(f.log.indexOf("select")).toBeLessThan(f.log.indexOf("focus"));
      expect(f.value).toBe("abc xyz");
      expect(f.log.some((l) => l.startsWith("exec"))).toBe(true);
    }
  });

  test("an unfocused field with a stale selection gets the text at the end, not at the old caret", () => {
    const f = new FakeField("abc def", 1, 3);
    f.doc.activeElement = f.doc.body;
    insert(f, "prose", "x");
    expect(f.value).toBe("abc def x");
  });

  // R5-S6: clicking or selecting text in the run panel leaves focus on `body`, which is "nowhere" only for a field the user can see.
  test("R5-S6: focus on body with a modal dialog over a field that is not in it: the text lands, the field does not take the keyboard", () => {
    const f = new FakeField("abc", 1);
    f.doc.activeElement = f.doc.body;
    f.doc.dialogs.push({ contains: () => false });
    expect(insert(f, "prose", "xyz")).toEqual({ inserted: " xyz", truncated: false });
    expect(f.value).toBe("abc xyz");
    expect(f.log).not.toContain("focus");
    expect(f.doc.activeElement).toBe(f.doc.body);
    expect(f.inputEvents).toBe(1); // React still hears the change
  });

  test("R5-S6: focus on body with the run panel open over a field that is not in it (New Task under a task): same", () => {
    const f = new FakeField("abc", 3);
    f.doc.activeElement = f.doc.body;
    f.doc.runPanel = { contains: () => false };
    insert(f, "prose", "xyz");
    expect(f.value).toBe("abc xyz");
    expect(f.log).not.toContain("focus");
  });

  test("R5-S6: the layer that holds the field takes it back as before: its own dialog, its own run panel, the topmost of two dialogs", () => {
    for (const arrange of [
      (f: FakeField) => f.doc.dialogs.push({ contains: (el) => el === f }),
      (f: FakeField) => void (f.doc.runPanel = { contains: (el) => el === f }),
      (f: FakeField) => f.doc.dialogs.push({ contains: () => false }, { contains: (el) => el === f }),
      // A dialog over the run panel decides first.
      (f: FakeField) => {
        f.doc.dialogs.push({ contains: (el) => el === f });
        f.doc.runPanel = { contains: () => false };
      },
    ]) {
      const f = new FakeField("abc", 1);
      f.doc.activeElement = f.doc.body;
      arrange(f);
      insert(f, "prose", "xyz");
      expect(f.log).toContain("focus");
      expect(f.value).toBe("abc xyz");
    }
  });

  test("R5-S6: the field's dialog is under another one: the field is not in the top layer, so it does not take focus", () => {
    const f = new FakeField("abc", 1);
    f.doc.activeElement = f.doc.body;
    f.doc.dialogs.push({ contains: (el) => el === f }, { contains: () => false });
    insert(f, "prose", "xyz");
    expect(f.log).not.toContain("focus");
    expect(f.value).toBe("abc xyz");
  });

  test("R5-S6: when the layers cannot be read the field is not given the keyboard, and the text still lands", () => {
    const f = new FakeField("abc", 1);
    f.doc.activeElement = f.doc.body;
    f.doc.querySelectorAll = () => {
      throw new Error("no layout");
    };
    expect(insert(f, "prose", "xyz")).toEqual({ inserted: " xyz", truncated: false });
    expect(f.value).toBe("abc xyz");
    expect(f.log).not.toContain("focus");
  });

  test("focus on the field's own mic (inside its wrapper) may be taken back", () => {
    const mic = {};
    const f = new FakeField("abc", 3);
    f.parentElement = { contains: (x) => x === mic };
    f.doc.activeElement = mic;
    insert(f, "prose", "xyz");
    expect(f.log).toContain("focus");
    expect(f.value).toBe("abc xyz");
  });
});

describe("maxLength", () => {
  test("cuts the text to what fits and says so", () => {
    const f = new FakeField("aaaa").focusIt();
    f.maxLength = 8;
    const r = insert(f, "prose", "bbbbbbbb");
    expect(r).toEqual({ inserted: " bbb", truncated: true });
    expect(f.value).toBe("aaaa bbb");
    expect(f.value.length).toBe(8);
  });

  test("no room at all inserts nothing and still says truncated", () => {
    const f = new FakeField("aaaa").focusIt();
    f.maxLength = 4;
    expect(insert(f, "prose", "x")).toEqual({ inserted: "", truncated: true });
    expect(f.value).toBe("aaaa");
    expect(f.log).toEqual([]);
  });

  test("the space after the words counts against the limit, and a cut-off space is not a truncation (R4-S3)", () => {
    // room for the words but not for the space after them
    const f = new FakeField("ab cd", 3).focusIt();
    f.maxLength = 7;
    expect(insert(f, "prose", "XY")).toEqual({ inserted: "XY", truncated: false });
    expect(f.value).toBe("ab XYcd");
    // room for both
    const g = new FakeField("ab cd", 3).focusIt();
    g.maxLength = 8;
    expect(insert(g, "prose", "XY")).toEqual({ inserted: "XY ", truncated: false });
    expect(g.value).toBe("ab XY cd");
    // the words themselves do not fit: truncated, and the value never passes the limit
    const h = new FakeField("ab cd", 3).focusIt();
    h.maxLength = 6;
    const r = insert(h, "prose", "XYZ");
    expect(r.truncated).toBe(true);
    expect(h.value.length).toBeLessThanOrEqual(6);
  });

  test("a selection being replaced frees its room", () => {
    const f = new FakeField("aaaa", 0, 4).focusIt();
    f.maxLength = 4;
    expect(insert(f, "prose", "bbbbbb")).toEqual({ inserted: "bbbb", truncated: true });
    expect(f.value).toBe("bbbb");
  });

  test("text that fits is not flagged, and -1 (no limit) never cuts", () => {
    const f = new FakeField("aa").focusIt();
    f.maxLength = 5;
    expect(insert(f, "prose", "bb")).toEqual({ inserted: " bb", truncated: false });
    const g = new FakeField("aa").focusIt();
    expect(g.maxLength).toBe(-1);
    expect(insert(g, "prose", "b".repeat(5000)).truncated).toBe(false);
  });

  test("a cut never splits a surrogate pair", () => {
    expect(cutToLength("ab😀", 3)).toBe("ab");
    expect(cutToLength("ab😀", 4)).toBe("ab😀");
    expect(cutToLength("abc", 0)).toBe("");
    expect(cutToLength("abc", -2)).toBe("");
    expect(cutToLength("abc", 10)).toBe("abc");
    const f = new FakeField("a").focusIt();
    f.maxLength = 3;
    // " 😀" would need 3 units after "a": the space leaves room for one, so the pair is dropped whole.
    const r = insert(f, "prose", "😀");
    expect(r.truncated).toBe(true);
    expect(f.value).toBe("a ");
  });
});
