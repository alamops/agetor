// The `dictate` prop of Textarea, Input and SearchInput (docs/plans/agetor-whisper.md §4.5,
// §10.2): `undefined` is the bare element it always was, `null` is the wrapper without the
// mic, a value is the wrapper with it, and hiding the mic never changes the tree around the
// field (a field that remounts loses its caret, its IME and its ref). Static markup.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  refreshStatus,
  type DictationApi,
} from "../../lib/dictation/store.ts";
import { Input } from "./input.tsx";
import { SearchInput } from "./search-input.tsx";
import { Textarea } from "./textarea.tsx";

const h = renderToStaticMarkup;
const noop = () => undefined;
const nav = globalThis.navigator as unknown as Record<string, unknown>;
let mediaDescriptor: PropertyDescriptor | undefined;

function setGetUserMedia(on: boolean): void {
  Object.defineProperty(nav, "mediaDevices", {
    value: on ? { getUserMedia: async () => ({}) } : undefined,
    configurable: true,
  });
}

beforeEach(() => {
  mediaDescriptor = Object.getOwnPropertyDescriptor(nav, "mediaDevices");
  __resetDictationStoreForTests();
  setGetUserMedia(true);
});
afterEach(() => {
  __setDictationApiForTests(null);
  __resetDictationStoreForTests();
  if (mediaDescriptor) Object.defineProperty(nav, "mediaDevices", mediaDescriptor);
  else delete nav["mediaDevices"];
});

const MIC = 'data-testid="dictation-mic"';
const KIND = "data-dictation-kind";

/** The opening tag of the first `<tag ...>` in the markup. */
function openingTag(html: string, tag: "textarea" | "input"): string {
  const m = new RegExp(`<${tag}\\b[^>]*>`).exec(html);
  if (!m) throw new Error(`no <${tag}> in ${html}`);
  return m[0];
}

/** What a dictated field adds to its element, taken away: the element must then be the bare one. */
function withoutDictationAdditions(tag: string): string {
  return tag.replace(/ data-dictation-kind="[^"]*"/, "").replace(/ pr-10(?=[" ])/, "");
}

async function turnDictationOff(): Promise<void> {
  __setDictationApiForTests({
    getDictation: async () => ({ helper: "ok", settings: { enabled: false, model: "turbo", language: "auto", words: [] }, models: [] }),
  } as unknown as DictationApi);
  await refreshStatus();
}

// ---------------------------------------------------------------- Textarea

describe("Textarea", () => {
  test("undefined: the bare element, with no wrapper, mic or mark, and wrapperClassName ignored", () => {
    const html = h(<Textarea className="font-mono" wrapperClassName="flex-1" rows={3} />);
    expect(html.startsWith("<textarea ")).toBe(true);
    expect(html).not.toContain("wrapper");
    expect(html).not.toContain("flex-1");
    expect(html).not.toContain(KIND);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain("<div");
    expect(html).toContain("font-mono");
    expect(html).toContain('rows="3"');
    expect(html).toBe(h(<Textarea className="font-mono" rows={3} />));
  });

  test("null: the wrapper stays (so toggling never remounts), the mic and the mark go", () => {
    const html = h(<Textarea dictate={null} wrapperClassName="flex-1" />);
    expect(html.startsWith('<div class="relative flex-1"><textarea ')).toBe(true);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
    expect(html).not.toContain("pr-10");
  });

  test("null and a value give the same wrapper and the same element, so switching between them keeps the field", () => {
    const nul = h(<Textarea dictate={null} wrapperClassName="flex-1 col-span-2" className="font-mono" id="x" />);
    const val = h(<Textarea dictate="prose" wrapperClassName="flex-1 col-span-2" className="font-mono" id="x" />);
    expect(nul.startsWith('<div class="relative flex-1 col-span-2"><textarea ')).toBe(true);
    expect(val.startsWith('<div class="relative flex-1 col-span-2"><textarea ')).toBe(true);
    expect(withoutDictationAdditions(openingTag(val, "textarea"))).toBe(openingTag(nul, "textarea"));
  });

  test("a kind: wrapper, the mark, room on the right for the mic, and the mic bottom-right above the resize grip", () => {
    const html = h(<Textarea dictate="prose" wrapperClassName="flex-1" />);
    expect(html.startsWith('<div class="relative flex-1"><textarea ')).toBe(true);
    expect(html).toContain(`${KIND}="prose"`);
    expect(html).toContain("pr-10");
    expect(html).toContain(MIC);
    expect(html).toContain('aria-label="Dictate"');
    expect(html).toContain("bottom-4 right-1.5");
    expect(html.indexOf("<textarea")).toBeLessThan(html.indexOf(MIC));
  });

  test("a box that cannot be resized puts the mic in the corner", () => {
    const html = h(<Textarea dictate="prose" className="resize-none" />);
    expect(html).toContain("absolute bottom-1.5 right-1.5");
    expect(html).not.toContain("bottom-4");
  });

  test("the options form carries the kind through", () => {
    const html = h(<Textarea dictate={{ kind: "title", taskId: "t1", sinkId: "s", projectWords: ["a"], taskTitle: () => "T" }} />);
    expect(html).toContain(`${KIND}="title"`);
    expect(html).toContain(MIC);
  });

  test("the element keeps every prop the caller gave it", () => {
    const html = h(<Textarea dictate="prose" id="msg" name="m" placeholder="Say it" maxLength={50} data-testid="composer" aria-label="Message" />);
    const tag = openingTag(html, "textarea");
    for (const part of ['id="msg"', 'name="m"', 'placeholder="Say it"', 'maxLength="50"', 'data-testid="composer"', 'aria-label="Message"']) {
      expect(tag).toContain(part);
    }
  });

  test("no mic while disabled or read-only, and no room reserved for one; the wrapper stays", () => {
    for (const p of [{ disabled: true }, { readOnly: true }]) {
      const html = h(<Textarea dictate="prose" {...p} />);
      expect(html.startsWith('<div class="relative"><textarea ')).toBe(true);
      expect(html).not.toContain(MIC);
      expect(html).not.toContain("pr-10");
    }
  });

  test("no mic and no mark where the window cannot record", () => {
    setGetUserMedia(false);
    const html = h(<Textarea dictate="prose" />);
    expect(html.startsWith('<div class="relative"><textarea ')).toBe(true);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
    expect(html).not.toContain("pr-10");
  });

  test("no mic and no mark once dictation is switched off in Settings", async () => {
    await turnDictationOff();
    const html = h(<Textarea dictate="prose" />);
    expect(html.startsWith('<div class="relative"><textarea ')).toBe(true);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
  });

  test("hiding the mic changes nothing around the field", async () => {
    const shown = h(<Textarea dictate="prose" wrapperClassName="flex-1" className="font-mono" />);
    setGetUserMedia(false);
    const hidden = h(<Textarea dictate="prose" wrapperClassName="flex-1" className="font-mono" />);
    expect(hidden.startsWith('<div class="relative flex-1"><textarea ')).toBe(true);
    expect(withoutDictationAdditions(openingTag(shown, "textarea"))).toBe(openingTag(hidden, "textarea"));
  });
});

// ---------------------------------------------------------------- Input

describe("Input", () => {
  test("undefined: the bare element", () => {
    const html = h(<Input type="text" wrapperClassName="w-72" className="h-8" />);
    expect(html.startsWith("<input ")).toBe(true);
    expect(html).not.toContain("<div");
    expect(html).not.toContain("w-72");
    expect(html).not.toContain(KIND);
    expect(html).not.toContain(MIC);
  });

  test("null: the wrapper without the mic or the mark", () => {
    const html = h(<Input dictate={null} wrapperClassName="w-72" />);
    expect(html.startsWith('<div class="relative w-72"><input ')).toBe(true);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
    expect(html).not.toContain("pr-10");
  });

  test("a kind: wrapper, mark, padding for the mic, and the mic centred inside the right edge", () => {
    const html = h(<Input dictate={{ kind: "title", taskId: "t1" }} wrapperClassName="w-72" />);
    expect(html.startsWith('<div class="relative w-72"><input ')).toBe(true);
    expect(html).toContain(`${KIND}="title"`);
    expect(html).toContain("pr-10");
    expect(html).toContain(MIC);
    expect(html).toContain("absolute right-1.5 top-1/2 -translate-y-1/2");
  });

  test("null and a value share the wrapper and the element", () => {
    const nul = h(<Input dictate={null} wrapperClassName="w-72" id="t" />);
    const val = h(<Input dictate="title" wrapperClassName="w-72" id="t" />);
    expect(withoutDictationAdditions(openingTag(val, "input"))).toBe(openingTag(nul, "input"));
  });

  test("only a plain text or search input gets a mic; a secret, a number or an address never does, whatever was asked", () => {
    for (const type of ["password", "number", "email", "hidden", "url", "tel", "date", "file", "checkbox"]) {
      const html = h(<Input type={type} dictate="title" />);
      expect(html).not.toContain(MIC);
      expect(html).not.toContain(KIND);
      expect(html).not.toContain("pr-10");
      // The wrapper stays, so the markup shape is the same as for a text field.
      expect(html.startsWith('<div class="relative"><input ')).toBe(true);
    }
    for (const type of [undefined, "text", "search"]) {
      const html = h(<Input type={type} dictate="title" />);
      expect(html).toContain(MIC);
      expect(html).toContain(`${KIND}="title"`);
    }
  });

  test("a password field asked for the options form is still not dictated", () => {
    const html = h(<Input type="password" dictate={{ kind: "prose", taskId: "t" }} />);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
  });

  test("no mic while disabled or read-only, or where the window cannot record", () => {
    for (const p of [{ disabled: true }, { readOnly: true }]) expect(h(<Input dictate="title" {...p} />)).not.toContain(MIC);
    setGetUserMedia(false);
    const html = h(<Input dictate="title" />);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
  });

  test("no mic once dictation is switched off in Settings", async () => {
    await turnDictationOff();
    expect(h(<Input dictate="title" />)).not.toContain(MIC);
  });
});

// ---------------------------------------------------------------- SearchInput

describe("SearchInput", () => {
  const view = (extra: Record<string, unknown> = {}, value = "") =>
    h(<SearchInput value={value} onValueChange={noop} {...(extra as object)} />);

  test("undefined: the bordered box it always was, with no mic and no mark", () => {
    const html = view({ wrapperClassName: "w-64", testId: "s" });
    expect(html.startsWith('<div class="flex h-9 items-center gap-2')).toBe(true);
    expect(html).toContain("w-64");
    expect(html).toContain('data-testid="s"');
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
  });

  test("a kind: the mark on the input and the mic as the last item of the bordered box, inline", () => {
    const html = view({ dictate: "search" });
    expect(html).toContain(`${KIND}="search"`);
    expect(html).toContain(MIC);
    expect(html.indexOf("<input")).toBeLessThan(html.indexOf(MIC));
    expect(html.endsWith("</button></div></div>")).toBe(true);
    expect(html).toContain("-mr-1.5 shrink-0");
    expect(html).not.toContain("absolute");
  });

  test("null: the same tree without the mic or the mark", () => {
    const html = view({ dictate: null });
    expect(html.startsWith('<div class="flex h-9 items-center gap-2')).toBe(true);
    expect(html).not.toContain(MIC);
    expect(html).not.toContain(KIND);
    expect(openingTag(html, "input")).toBe(openingTag(view(), "input"));
  });

  test("the mic comes after the clear button, which stops pulling toward the edge the mic now holds", () => {
    const withMic = view({ dictate: "search" }, "abc");
    expect(withMic.indexOf('aria-label="Clear search"')).toBeLessThan(withMic.indexOf(MIC));
    expect(withMic).not.toContain('class="-mr-1.5 flex size-6');
    const withoutMic = view({}, "abc");
    expect(withoutMic).toContain('class="-mr-1.5 flex size-6');
  });

  test("wrapperClassName reaches the bordered box in every case", () => {
    for (const dictate of [undefined, null, "search"] as const) {
      const html = view({ ...(dictate === undefined ? {} : { dictate }), wrapperClassName: "w-64" });
      expect(html.startsWith('<div class="flex h-9 items-center gap-2')).toBe(true);
      expect(html).toContain("w-64");
    }
  });

  test("no mic while disabled or read-only, where the window cannot record, or with dictation off", async () => {
    for (const p of [{ disabled: true }, { readOnly: true }]) expect(view({ dictate: "search", ...p })).not.toContain(MIC);
    setGetUserMedia(false);
    const noRecord = view({ dictate: "search" });
    expect(noRecord).not.toContain(MIC);
    expect(noRecord).not.toContain(KIND);
    setGetUserMedia(true);
    await turnDictationOff();
    expect(view({ dictate: "search" })).not.toContain(MIC);
  });

  test("the identifier-input props stay on the box (no autocorrect on a search field)", () => {
    const html = view({ dictate: "search" });
    expect(html).toContain('autoCorrect="off"');
    expect(html).toContain('spellCheck="false"');
  });
});
