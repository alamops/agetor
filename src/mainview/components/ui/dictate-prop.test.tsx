// The `dictate` prop of Textarea, Input and SearchInput (docs/plans/agetor-whisper.md §4.5,
// §10.2): `undefined` is the bare element it always was, `null` is the wrapper without the
// mic, a value is the wrapper with it, and hiding the mic never changes the tree around the
// field (a field that remounts loses its caret, its IME and its ref). Static markup.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
// react-reconciler is ink's own dependency (hoisted) and ships no types here.
// @ts-expect-error TS7016: no declaration file for react-reconciler
import createReconciler from "react-reconciler";
// @ts-expect-error TS7016: no declaration file for react-reconciler/constants.js
import { DefaultEventPriority, LegacyRoot, NoEventPriority } from "react-reconciler/constants.js";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  refreshStatus,
  resetRecordingState,
  setRecordingState,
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
  return tag
    .replace(/ data-dictation-kind="[^"]*"/, "")
    .replace(/ data-dictation-task="[^"]*"/, "")
    .replace(/ pr-10(?=[" ])/, "")
    // The Space hint the placeholder gains (`dictationPlaceholder`): appended to the caller's text, or the whole placeholder when it had none.
    .replace(/ placeholder="Press Space to talk"/, "")
    .replace(/ · Space to talk"/, '"');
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
    for (const part of ['id="msg"', 'name="m"', 'placeholder="Say it · Space to talk"', 'maxLength="50"', 'data-testid="composer"', 'aria-label="Message"']) {
      expect(tag).toContain(part);
    }
  });

  // Rule pinned (R-N1): the room for the mic (`pr-10`) belongs to the field being dictatable, not to its being enabled.
  // This replaces the old test that expected no padding while disabled: a box that loses its padding on every send
  // (it is disabled while the send is in flight) re-wraps its text twice per send.
  test("no mic while disabled or read-only (and no session), but the room for it stays, so the box never re-wraps; the wrapper stays", () => {
    for (const p of [{ disabled: true }, { readOnly: true }]) {
      const html = h(<Textarea dictate="prose" {...p} />);
      expect(html.startsWith('<div class="relative"><textarea ')).toBe(true);
      expect(html).not.toContain(MIC);
      expect(html).toContain("pr-10");
      expect(openingTag(html, "textarea").match(/class="([^"]*)"/)![1]).toBe(
        openingTag(h(<Textarea dictate="prose" />), "textarea").match(/class="([^"]*)"/)![1],
      );
    }
  });

  test("a task composer says which task it shows, so a late transcript can tell", () => {
    expect(openingTag(h(<Textarea dictate={{ kind: "prose", taskId: "t7" }} />), "textarea")).toContain('data-dictation-task="t7"');
    expect(openingTag(h(<Textarea dictate="prose" />), "textarea")).not.toContain("data-dictation-task");
    expect(openingTag(h(<Textarea dictate={null} />), "textarea")).not.toContain("data-dictation-task");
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

  test("no mic while disabled or read-only (the padding for it stays), or where the window cannot record", () => {
    for (const p of [{ disabled: true }, { readOnly: true }]) {
      const html = h(<Input dictate="title" {...p} />);
      expect(html).not.toContain(MIC);
      expect(html).toContain("pr-10");
    }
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

// ---------------------------------------------------------------- the mic follows the field's own session (R-M1)

// No DOM in `bun test`, and a static render never runs a ref callback, so the primitives are mounted through a
// minimal in-memory reconciler: host nodes are plain objects, and the ref callback hands us the real field node, which
// is what the controller would put in the store as the session's target. (ink's reconciler cannot host the pill: it
// refuses raw text outside its own <Text>.)
interface HostNode {
  type: string;
  props: Record<string, unknown>;
  children: HostNode[];
  parent: HostNode | null;
  text?: string;
}
const attach = (parent: HostNode, child: HostNode): void => {
  child.parent = parent;
  parent.children.push(child);
};
const insertBefore = (parent: HostNode, child: HostNode, before: HostNode): void => {
  child.parent = parent;
  parent.children.splice(parent.children.indexOf(before), 0, child);
};
const detach = (parent: HostNode, child: HostNode): void => {
  parent.children = parent.children.filter((c) => c !== child);
  child.parent = null;
};
let hostPriority: unknown = NoEventPriority;
const reconciler = createReconciler({
  getRootHostContext: () => ({}),
  getChildHostContext: (p: unknown) => p,
  prepareForCommit: () => null,
  resetAfterCommit() {},
  preparePortalMount() {},
  clearContainer: () => false,
  shouldSetTextContent: () => false,
  createInstance: (type: string, props: Record<string, unknown>): HostNode => ({ type, props, children: [], parent: null }),
  createTextInstance: (text: string): HostNode => ({ type: "#text", props: {}, children: [], parent: null, text }),
  appendInitialChild: attach,
  appendChild: attach,
  appendChildToContainer: attach,
  insertBefore,
  insertInContainerBefore: insertBefore,
  removeChild: detach,
  removeChildFromContainer: detach,
  finalizeInitialChildren: () => false,
  commitUpdate(node: HostNode, _type: string, _old: unknown, next: Record<string, unknown>) {
    node.props = next;
  },
  commitTextUpdate(node: HostNode, _old: string, next: string) {
    node.text = next;
  },
  resetTextContent() {},
  hideInstance() {},
  unhideInstance() {},
  hideTextInstance() {},
  unhideTextInstance() {},
  getPublicInstance: (i: unknown) => i,
  isPrimaryRenderer: true,
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1,
  now: Date.now,
  beforeActiveInstanceBlur() {},
  afterActiveInstanceBlur() {},
  detachDeletedInstance() {},
  getInstanceFromNode: () => null,
  prepareScopeUpdate() {},
  getInstanceFromScope: () => null,
  setCurrentUpdatePriority(p: unknown) {
    hostPriority = p;
  },
  getCurrentUpdatePriority: () => hostPriority,
  resolveUpdatePriority: () => (hostPriority !== NoEventPriority ? hostPriority : DefaultEventPriority),
  maySuspendCommit: () => false,
  NotPendingTransition: undefined,
  HostTransitionContext: React.createContext(null),
  resetFormInstance() {},
  requestPostPaintCallback() {},
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent() {},
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  preloadInstance: () => true,
  startSuspendingCommit() {},
  suspendInstance() {},
  waitForCommitToBeReady: () => null,
});

interface Mounted {
  root: HostNode;
  unmount(): void;
}
function mount(element: React.ReactElement): Mounted {
  const root: HostNode = { type: "root", props: {}, children: [], parent: null };
  const container = reconciler.createContainer(root, LegacyRoot, null, false, null, "t", () => {}, () => {}, () => {}, () => {});
  reconciler.updateContainerSync(element, container, null, () => {});
  reconciler.flushSyncWork();
  return {
    root,
    unmount() {
      reconciler.updateContainerSync(null, container, null, () => {});
      reconciler.flushSyncWork();
    },
  };
}
/** Run `fn` (a store write) and let the reconciler apply the re-render it caused. */
function act(fn: () => void): void {
  fn();
  reconciler.flushSyncWork();
}

const findNode = (n: HostNode, pred: (n: HostNode) => boolean): HostNode | null => {
  if (pred(n)) return n;
  for (const c of n.children) {
    const hit = findNode(c, pred);
    if (hit) return hit;
  }
  return null;
};
const hasMic = (m: Mounted): boolean => findNode(m.root, (n) => n.props["data-testid"] === "dictation-mic") !== null;
const hasPill = (m: Mounted): boolean => findNode(m.root, (n) => n.props["data-testid"] === "dictation-recording") !== null;
const fieldIn = (m: Mounted, tag: "textarea" | "input"): HostNode => {
  const n = findNode(m.root, (x) => x.type === tag);
  if (!n) throw new Error(`no <${tag}> mounted`);
  return n;
};

type Case = { name: string; tag: "textarea" | "input"; node: (extra: Record<string, unknown>) => React.ReactElement };
const CASES: Case[] = [
  { name: "Textarea", tag: "textarea", node: (extra) => <Textarea dictate="prose" {...extra} /> },
  { name: "Input", tag: "input", node: (extra) => <Input dictate="title" {...extra} /> },
  { name: "SearchInput", tag: "input", node: (extra) => <SearchInput dictate="search" value="" onValueChange={noop} {...extra} /> },
];

describe("the mic stays mounted while the field's own session runs, even when the field is disabled or read-only", () => {
  for (const c of CASES) {
    for (const lock of [{ disabled: true }, { readOnly: true }]) {
      const how = Object.keys(lock)[0];
      test(`${c.name} ${how}: no mic with no session; the mic and its pill while its own session runs; gone again after`, () => {
        const m = mount(c.node(lock));
        const el = fieldIn(m, c.tag);
        expect(hasMic(m)).toBe(false);

        act(() => setRecordingState({ phase: "recording", kind: "prose", targetEl: el as never }));
        expect(hasMic(m)).toBe(true);
        expect(hasPill(m)).toBe(true);

        // Transcribing keeps it too: the pill says so.
        act(() => setRecordingState({ phase: "transcribing" }));
        expect(hasMic(m)).toBe(true);

        act(() => resetRecordingState());
        expect(hasMic(m)).toBe(false);
        m.unmount();
      });
    }

    test(`${c.name}: a session on ANOTHER field does not mount a mic on a disabled one`, () => {
      const m = mount(c.node({ disabled: true }));
      act(() => setRecordingState({ phase: "recording", kind: "prose", targetEl: {} as never }));
      expect(hasMic(m)).toBe(false);
      act(() => resetRecordingState());
      m.unmount();
    });

    test(`${c.name}: an enabled field shows its mic with or without a session (positive control)`, () => {
      const m = mount(c.node({}));
      expect(hasMic(m)).toBe(true);
      act(() => setRecordingState({ phase: "recording", kind: "prose", targetEl: fieldIn(m, c.tag) as never }));
      expect(hasMic(m)).toBe(true);
      expect(hasPill(m)).toBe(true);
      m.unmount();
    });
  }

  test("the session of a field with dictation switched off in Settings mounts nothing (the controller cancels it)", async () => {
    await turnDictationOff();
    const m = mount(<Textarea dictate="prose" disabled />);
    act(() => setRecordingState({ phase: "recording", kind: "prose", targetEl: fieldIn(m, "textarea") as never }));
    expect(hasMic(m)).toBe(false);
    act(() => resetRecordingState());
    m.unmount();
  });

  test("a disabled Textarea has exactly the classes an enabled one has (R-N1: no re-wrap on a send)", () => {
    const cls = (m: Mounted): string => String(fieldIn(m, "textarea").props["className"]);
    const on = mount(<Textarea dictate="prose" />);
    const off = mount(<Textarea dictate="prose" disabled />);
    expect(cls(on)).toContain("pr-10");
    expect(cls(off)).toBe(cls(on)); // disabled adds no class and removes none: the box does not re-wrap
    on.unmount();
    off.unmount();
  });
});
