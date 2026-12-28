// The Cmd+D chord and the Escape that cancels a recording (docs/plans/agetor-whisper.md
// D6, §2.2, §7.2): the pure predicate, and the document-level listener driving the
// real controller with a fake clock and a fake capture.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DictationFieldKind, DictationStatus } from "../../../shared/dictation.ts";
import { setCaptureFactory, type Capture, type LevelSource } from "./capture.ts";
import {
  __resetControllerForTests,
  __setControllerDepsForTests,
  getDictationPhase,
  isDictationActive,
  registerTaskSink,
  trackDraftWrite,
  type DictationTarget,
} from "./controller.ts";
import {
  dictationKindOf,
  dictationShortcutAction,
  installDictationShortcut,
  isDictationShortcutTarget,
  type DictationShortcutEvent,
} from "./shortcut.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  ensureStatus,
  getDictationSnapshot,
  type DictationApi,
} from "./store.ts";

// ---------------------------------------------------------------- the predicate

const mac = { platform: "MacIntel" };
const win = { platform: "Win32" };
const key = (o: Partial<DictationShortcutEvent> = {}): DictationShortcutEvent => ({
  type: "keydown",
  key: "d",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  ...o,
});

describe("dictationShortcutAction", () => {
  test("Cmd+D on a Mac is a press, D in either case", () => {
    expect(dictationShortcutAction(key(), mac)).toBe("down");
    expect(dictationShortcutAction(key({ key: "D" }), mac)).toBe("down");
  });

  test("a held key's auto-repeat is not a press", () => {
    expect(dictationShortcutAction(key({ repeat: true }), mac)).toBeNull();
  });

  test("Shift, Alt or Ctrl with it make it another shortcut", () => {
    expect(dictationShortcutAction(key({ shiftKey: true }), mac)).toBeNull();
    expect(dictationShortcutAction(key({ altKey: true }), mac)).toBeNull();
    expect(dictationShortcutAction(key({ ctrlKey: true }), mac)).toBeNull();
    expect(dictationShortcutAction(key({ metaKey: false }), mac)).toBeNull();
  });

  test("another letter is not the chord", () => {
    expect(dictationShortcutAction(key({ key: "e" }), mac)).toBeNull();
    expect(dictationShortcutAction(key({ key: "Meta" }), mac)).toBeNull();
  });

  test("off macOS the chord is Ctrl+D, and Cmd+D is nothing", () => {
    expect(dictationShortcutAction(key({ metaKey: false, ctrlKey: true }), win)).toBe("down");
    expect(dictationShortcutAction(key({ metaKey: true }), win)).toBeNull();
    expect(dictationShortcutAction(key({ metaKey: true, ctrlKey: true }), win)).toBeNull();
    expect(dictationShortcutAction(key({ metaKey: true, ctrlKey: true }), mac)).toBeNull();
  });

  test("a non-Latin layout reports its own letter, so the key position decides", () => {
    expect(dictationShortcutAction(key({ key: "в", code: "KeyD" }), mac)).toBe("down");
    expect(dictationShortcutAction(key({ key: "в", code: "KeyF" }), mac)).toBeNull();
    // A Latin letter wins over the position (Dvorak: the D key position types another letter).
    expect(dictationShortcutAction(key({ key: "e", code: "KeyD" }), mac)).toBeNull();
  });

  test("the hold ends on the keyup of D or of the primary modifier", () => {
    expect(dictationShortcutAction(key({ type: "keyup" }), mac)).toBe("up");
    expect(dictationShortcutAction(key({ type: "keyup", key: "Meta", metaKey: false }), mac)).toBe("up");
    expect(dictationShortcutAction(key({ type: "keyup", key: "Control", metaKey: false }), mac)).toBeNull();
    expect(dictationShortcutAction(key({ type: "keyup", key: "Control", metaKey: false }), win)).toBe("up");
    expect(dictationShortcutAction(key({ type: "keyup", key: "Meta", metaKey: false }), win)).toBeNull();
    expect(dictationShortcutAction(key({ type: "keyup", key: "x" }), mac)).toBeNull();
    expect(dictationShortcutAction(key({ type: "keyup", key: "Shift", metaKey: false }), mac)).toBeNull();
  });

  test("any other event type is nothing", () => {
    expect(dictationShortcutAction(key({ type: "keypress" }), mac)).toBeNull();
  });
});

// ---------------------------------------------------------------- the marked fields

interface MarkedField {
  tagName: string;
  dataset: Record<string, string | undefined>;
  disabled: boolean;
  readOnly: boolean;
}

describe("which element is a dictation field", () => {
  const marked = (kind: string | undefined, tagName = "TEXTAREA"): MarkedField => ({ tagName, dataset: kind ? { dictationKind: kind } : {}, disabled: false, readOnly: false });
  const asEl = (f: MarkedField) => f as unknown as Element;

  test("a textarea or input marked prose, title or search", () => {
    for (const kind of ["prose", "title", "search"] as const) {
      expect(dictationKindOf(asEl(marked(kind)))).toBe(kind);
      expect(dictationKindOf(asEl(marked(kind, "INPUT")))).toBe(kind);
      expect(isDictationShortcutTarget(asEl(marked(kind)))).toBe(true);
    }
  });

  test("an unmarked field, a wrong mark, another tag, nothing: not a target", () => {
    expect(dictationKindOf(asEl(marked(undefined)))).toBeNull();
    expect(dictationKindOf(asEl(marked("password")))).toBeNull();
    expect(dictationKindOf(asEl(marked("prose", "DIV")))).toBeNull();
    expect(dictationKindOf(asEl(marked("prose", "BUTTON")))).toBeNull();
    expect(dictationKindOf(null)).toBeNull();
    expect(dictationKindOf(undefined)).toBeNull();
    expect(isDictationShortcutTarget(null)).toBe(false);
  });

  test("a disabled or read-only field is not a target even when marked", () => {
    const f = marked("search");
    f.disabled = true;
    expect(isDictationShortcutTarget(asEl(f))).toBe(false);
    f.disabled = false;
    f.readOnly = true;
    expect(isDictationShortcutTarget(asEl(f))).toBe(false);
  });
});

// ---------------------------------------------------------------- the listener

type Handler = (e: unknown) => void;

interface Listener {
  fn: Handler;
  capture: boolean;
}

interface FiredEvent {
  type: string;
  prevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  [k: string]: unknown;
}

/** A window with capture and bubble phases, like the real one: stopPropagation in the capture phase skips the bubble listeners. */
class FakeWin {
  readonly listeners: Record<string, Listener[]> = {};
  /** Timers the Enter replay schedules: `runTimers()` runs them. */
  readonly timers: Array<() => void> = [];
  setTimeout(fn: () => void): number {
    this.timers.push(fn);
    return this.timers.length;
  }
  runTimers(): void {
    for (const fn of this.timers.splice(0)) fn();
  }
  /** What the replay constructs: a plain record of its init. */
  KeyboardEvent = class {
    defaultPrevented = false;
    constructor(
      readonly type: string,
      readonly init: Record<string, unknown>,
    ) {}
  };
  addEventListener(type: string, fn: Handler, capture?: boolean | AddEventListenerOptions): void {
    (this.listeners[type] ??= []).push({ fn, capture: capture === true });
  }
  removeEventListener(type: string, fn: Handler): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l.fn !== fn);
  }
  count(): number {
    return Object.values(this.listeners).reduce((n, l) => n + l.length, 0);
  }
  fire(type: string, e: Record<string, unknown> = {}): FiredEvent {
    const ev: FiredEvent = {
      type,
      prevented: false,
      stopped: false,
      preventDefault() {
        ev.prevented = true;
      },
      stopPropagation() {
        ev.stopped = true;
      },
      ...e,
    };
    const hs = this.listeners[type] ?? [];
    for (const l of hs.filter((x) => x.capture)) l.fn(ev);
    if (!ev.stopped) for (const l of hs.filter((x) => !x.capture)) l.fn(ev);
    return ev;
  }
}

const keyEv = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: "d",
  metaKey: true,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
  ...o,
});

// ---- the engine fakes (kept small: the controller has its own suite)

class Clock {
  t = 1000;
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  now = (): number => this.t;
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (h: unknown): void => {
    this.timers = this.timers.filter((x) => x.id !== h);
  };
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

class FakeCapture implements Capture {
  released = false;
  stopCalls = 0;
  private first = new Set<() => void>();
  level: LevelSource = { get: () => 0, subscribe: () => () => undefined };
  stop(): Int16Array {
    this.stopCalls++;
    this.released = true;
    return new Int16Array(16000).fill(50);
  }
  cancel(): void {
    this.released = true;
  }
  seconds(): number {
    return 1;
  }
  snapshot(): Int16Array {
    return new Int16Array(0);
  }
  hasAudio(): boolean {
    return false;
  }
  onFirstAudio(fn: () => void): () => void {
    this.first.add(fn);
    return () => this.first.delete(fn);
  }
  onEnded(): () => void {
    return () => undefined;
  }
  onLimit(): () => void {
    return () => undefined;
  }
  hear(): void {
    for (const f of [...this.first]) f();
  }
}

class Field {
  tagName = "TEXTAREA";
  /** Events dispatched on the field (the Enter replay). */
  dispatched: Array<{ type: string; init: Record<string, unknown> }> = [];
  dispatchEvent(ev: { type: string; init: Record<string, unknown> }): boolean {
    this.dispatched.push(ev);
    return true;
  }
  dataset: Record<string, string | undefined>;
  disabled = false;
  readOnly = false;
  isConnected = true;
  value = "";
  constructor(kind: DictationFieldKind | undefined = "prose") {
    this.dataset = kind ? { dictationKind: kind } : {};
  }
}

const READY: DictationStatus = {
  helper: "ok",
  settings: { enabled: true, model: "turbo", language: "auto", words: [] },
  models: [
    { id: "turbo", state: "ready", receivedBytes: 1 },
    { id: "small", state: "absent", receivedBytes: 0 },
  ],
};

let clock: Clock;
let caps: FakeCapture[];
let status: DictationStatus;
let transcribeCalls: number;
let navDescriptor: PropertyDescriptor | undefined;
let nav: Record<string, unknown>;

beforeEach(async () => {
  clock = new Clock();
  caps = [];
  transcribeCalls = 0;
  status = READY;
  __resetControllerForTests();
  __resetDictationStoreForTests();
  __setControllerDepsForTests({ now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, randomId: () => "req" });
  const api = {
    getDictation: async () => status,
    warmDictation: async () => undefined,
    detectDictationLanguage: async () => ({ language: null }),
    transcribeDictation: (_b: Uint8Array, signal?: AbortSignal) => {
      transcribeCalls++;
      return new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    },
    cancelDictationTranscribe: async () => undefined,
    openMicrophoneSettings: async () => undefined,
    appendTaskDraft: async () => ({}),
  };
  __setDictationApiForTests(api as unknown as DictationApi);
  setCaptureFactory(async () => {
    const cap = new FakeCapture();
    caps.push(cap);
    return cap;
  });
  nav = globalThis.navigator as unknown as Record<string, unknown>;
  navDescriptor = Object.getOwnPropertyDescriptor(nav, "platform");
  Object.defineProperty(nav, "platform", { value: "MacIntel", configurable: true });
  await ensureStatus();
});

afterEach(() => {
  __resetControllerForTests();
  __resetDictationStoreForTests();
  __setDictationApiForTests(null);
  setCaptureFactory(null);
  if (navDescriptor) Object.defineProperty(nav, "platform", navDescriptor);
  else delete nav["platform"];
});

interface Rig {
  win: FakeWin;
  doc: FakeDoc;
  targets: Array<[unknown, DictationFieldKind]>;
  off: () => void;
}

/** An Escape owner (the search bar, the editor, a page): `contains(el)` is the only thing asked of it. */
interface FakeOwner {
  contains(el: unknown): boolean;
}

/** What the layer lookups hold: a dialog or the run panel is asked `contains(el)` and, for the Escape owners inside it, `querySelectorAll`. */
interface FakeLayer {
  contains(el: unknown): boolean;
  /** The Escape owners rendered inside this layer (R7-M1): a dialog or the run panel answers the lookups for its own subtree. */
  querySelectorAll(sel: string): unknown[];
}

/**
 * A dialog or the run panel in the fake document. `el` is the field it holds (null: holds nothing). `inside` lists the Escape owners
 * rendered inside it, answered by what the selector names, the way a real element answers its own subtree (R7-M1).
 */
function holds(el: unknown, inside: { regions?: FakeOwner[]; pages?: FakeOwner[] } = {}): FakeLayer {
  return {
    contains: (x) => el !== null && x === el,
    querySelectorAll: (sel: string) => {
      if (sel.includes("data-escape-region")) return inside.regions ?? [];
      if (sel.includes("data-escape-page")) return inside.pages ?? [];
      return [];
    },
  };
}

/** The recording pill's element: the attributes the layer code strips and restores around a yielded Escape. */
class FakePill {
  isConnected = true;
  attrs = new Map<string, string>([["data-dictation-pill", ""], ["data-popover-open", ""], ["data-popover-keys", "escape-only"]]);
  hasAttribute(a: string): boolean {
    return this.attrs.has(a);
  }
  getAttribute(a: string): string | null {
    return this.attrs.get(a) ?? null;
  }
  removeAttribute(a: string): void {
    this.attrs.delete(a);
  }
  setAttribute(a: string, v: string): void {
    this.attrs.set(a, v);
  }
}

/**
 * The document the Escape rule reads (R5-M1): the open modal dialogs in DOM order (the last one is the topmost), the run panel
 * while it is open, any other popover, the floating quote pill, a board drag, the focused element, and the recording pill. It
 * answers the exact queries `escape-layer.ts` makes, the way the real document would: by what the selector names.
 */
class FakeDoc {
  activeElement: unknown;
  dialogs: FakeLayer[] = [];
  runPanel: FakeLayer | null = null;
  popovers: unknown[] = [];
  quote = false;
  drag = false;
  /** Elements that act on Escape whatever has focus while they are rendered: the message search bar, the pipeline editor with a step selected (R6-M1). */
  regions: FakeOwner[] = [];
  /** The Pipelines page and a pipeline run: they act on Escape unless the key's target is a text field (R6-M1). */
  pages: FakeOwner[] = [];
  pills: FakePill[] = [];
  /** A lookup that throws, as a detached or foreign document might. */
  throwOnQuery = false;
  constructor(active: unknown) {
    this.activeElement = active;
  }
  querySelectorAll(sel: string): unknown[] {
    if (this.throwOnQuery) throw new Error("no layout");
    if (sel.includes("aria-modal")) return this.dialogs;
    if (sel === "[data-dictation-pill]") return this.pills;
    if (sel.includes("data-escape-region")) return this.regions;
    if (sel.includes("data-escape-page")) return this.pages;
    return [];
  }
  querySelector(sel: string): unknown {
    if (this.throwOnQuery) throw new Error("no layout");
    if (sel.includes("data-run-panel-open")) return this.runPanel;
    if (sel.includes(":not([data-dictation-pill])")) return this.popovers[0] ?? (this.quote && sel.includes("[data-quote-open]") ? {} : null) ?? (this.drag ? {} : null);
    return null;
  }
}

function install(active: unknown, getTarget?: (el: Field, kind: DictationFieldKind) => DictationTarget | null): Rig {
  const win = new FakeWin();
  const doc = new FakeDoc(active);
  const targets: Array<[unknown, DictationFieldKind]> = [];
  const off = installDictationShortcut(
    ((el: Field, kind: DictationFieldKind) => {
      targets.push([el, kind]);
      return getTarget ? getTarget(el, kind) : ({ el, kind } as unknown as DictationTarget);
    }) as unknown as Parameters<typeof installDictationShortcut>[0],
    doc as unknown as Document,
    win as unknown as Window,
  );
  return { win, doc, targets, off };
}

const phase = () => getDictationSnapshot().recording.phase;

describe("installDictationShortcut", () => {
  test("registers keydown and keyup in the capture phase and blur, and the disposer removes all three", () => {
    const rig = install(new Field());
    expect(rig.win.listeners["keydown"]!.map((l) => l.capture)).toEqual([true]);
    expect(rig.win.listeners["keyup"]!.map((l) => l.capture)).toEqual([true]);
    expect(rig.win.listeners["blur"]!.map((l) => l.capture)).toEqual([false]);
    rig.off();
    expect(rig.win.count()).toBe(0);
  });

  test("Cmd+D does nothing outside a dictation field, and is not prevented", async () => {
    const rig = install({ tagName: "TEXTAREA", dataset: {}, disabled: false, readOnly: false });
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    rig.doc.activeElement = { tagName: "DIV", dataset: {} };
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    rig.doc.activeElement = null;
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    await flush();
    expect(phase()).toBe("idle");
    expect(caps.length).toBe(0);
    expect(rig.targets.length).toBe(0);
    rig.off();
  });

  test("in a disabled or read-only marked field it does nothing", async () => {
    const f = new Field();
    f.disabled = true;
    const rig = install(f);
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    f.disabled = false;
    f.readOnly = true;
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("in a marked field it starts, is prevented, and hands getTarget the element and its kind", async () => {
    const f = new Field("title");
    const rig = install(f);
    const ev = rig.win.fire("keydown", keyEv());
    expect(ev.prevented).toBe(true);
    expect(rig.targets).toEqual([[f, "title"]]);
    expect(phase()).toBe("starting");
    await flush();
    expect(caps.length).toBe(1);
    rig.off();
  });

  test("a getTarget that answers null (field never registered) means no chord and no preventDefault", () => {
    const rig = install(new Field(), () => null);
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("Shift, Alt and Ctrl variants are nothing", () => {
    const rig = install(new Field());
    for (const o of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }]) {
      expect(rig.win.fire("keydown", keyEv(o)).prevented).toBe(false);
    }
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("an IME composition is left alone", () => {
    const rig = install(new Field());
    expect(rig.win.fire("keydown", keyEv({ isComposing: true })).prevented).toBe(false);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("dictation switched off in Settings: the chord is not even prevented", async () => {
    status = { ...READY, settings: { ...READY.settings, enabled: false } };
    __resetDictationStoreForTests();
    await ensureStatus();
    const rig = install(new Field());
    expect(rig.win.fire("keydown", keyEv()).prevented).toBe(false);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("the hold ends on the Meta keyup, because WebKit sends no keyup for D under Cmd", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    expect(phase()).toBe("recording");
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("transcribing");
    expect(caps[0]!.stopCalls).toBe(1);
    rig.off();
  });

  test("the keyup of D ends the hold too, and only the first release counts", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keyup", keyEv());
    expect(phase()).toBe("transcribing");
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(transcribeCalls).toBe(1);
    rig.off();
  });

  test("a hold under 0.5 s is a tap: it keeps recording, and the next chord press, even from another focus, stops it", async () => {
    const f = new Field();
    const rig = install(f);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(200);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    await clock.advance(3000);
    expect(phase()).toBe("recording");
    rig.doc.activeElement = { tagName: "DIV", dataset: {} }; // focus moved to something unmarked
    const ev = rig.win.fire("keydown", keyEv());
    expect(ev.prevented).toBe(true);
    expect(phase()).toBe("transcribing");
    rig.off();
  });

  test("a keyup nobody started (a plain D release in the page) is ignored", async () => {
    const rig = install(new Field());
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    rig.win.fire("keyup", keyEv());
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("a keyup of some other key during a hold does not end it", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keyup", keyEv({ key: "x" }));
    rig.win.fire("keyup", keyEv({ key: "Shift", metaKey: false }));
    expect(phase()).toBe("recording");
    rig.off();
  });

  test("the chord while a recording of ANOTHER field runs does not start a second one", async () => {
    const a = new Field();
    const b = new Field();
    const rig = install(a);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(200);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    rig.doc.activeElement = b;
    rig.win.fire("keydown", keyEv());
    // It is the running recording's stop button, from wherever focus is.
    expect(phase()).toBe("transcribing");
    expect(caps.length).toBe(1);
    rig.off();
  });
});

describe("key repeats of the chord", () => {
  test("a repeat during a hold in the field is swallowed and does not tap the recording", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    const repeat = rig.win.fire("keydown", keyEv({ repeat: true }));
    expect(repeat.prevented).toBe(true);
    expect(phase()).toBe("recording");
    expect(rig.targets.length).toBe(1);
    rig.off();
  });

  test("a repeat while a recording runs is swallowed from any focus", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    rig.doc.activeElement = { tagName: "DIV", dataset: {} };
    expect(rig.win.fire("keydown", keyEv({ repeat: true })).prevented).toBe(true);
    expect(phase()).toBe("starting");
    rig.off();
  });

  test("a repeat in a dictation field with nothing recording is swallowed (no bookmark) but starts nothing", () => {
    const rig = install(new Field());
    expect(rig.win.fire("keydown", keyEv({ repeat: true })).prevented).toBe(true);
    expect(phase()).toBe("idle");
    expect(rig.targets.length).toBe(0);
    rig.off();
  });

  test("a repeat outside a dictation field with nothing recording is left alone; so is a repeat of another key", () => {
    const rig = install({ tagName: "DIV", dataset: {} });
    expect(rig.win.fire("keydown", keyEv({ repeat: true })).prevented).toBe(false);
    rig.doc.activeElement = new Field();
    expect(rig.win.fire("keydown", keyEv({ repeat: true, key: "x" })).prevented).toBe(false);
    rig.off();
  });

  test("a repeat with dictation off in Settings is left alone", async () => {
    status = { ...READY, settings: { ...READY.settings, enabled: false } };
    __resetDictationStoreForTests();
    await ensureStatus();
    const rig = install(new Field());
    expect(rig.win.fire("keydown", keyEv({ repeat: true })).prevented).toBe(false);
    rig.off();
  });
});

describe("Escape", () => {
  test("is taken in the capture phase while a recording runs: prevented, stopped, and it cancels", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.prevented).toBe(true);
    expect(ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    expect(caps[0]!.released).toBe(true);
    expect(caps[0]!.stopCalls).toBe(0);
    rig.off();
  });

  test("inside a dialog it cancels only the recording: the dialog's own Escape handler never runs; with nothing recording the dialog gets it", async () => {
    const f = new Field();
    const rig = install(f);
    let dialogClosed = 0;
    rig.win.addEventListener("keydown", (e) => {
      if ((e as { key: string }).key === "Escape") dialogClosed++;
    });
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(phase()).toBe("idle");
    expect(dialogClosed).toBe(0);
    // Idle again: the next Escape belongs to the dialog.
    const idleEsc = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(idleEsc.prevented).toBe(false);
    expect(idleEsc.stopped).toBe(false);
    expect(dialogClosed).toBe(1);
    rig.off();
  });

  test("while transcribing it also cancels, and is still swallowed", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("transcribing");
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    expect(isDictationActive()).toBe(false);
    rig.off();
  });

  test("while starting (permission prompt up) it cancels too", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    expect(getDictationPhase()).toBe("starting");
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    await flush();
    expect(caps[0]!.released).toBe(true);
    rig.off();
  });

  test("with nothing running it is untouched, even composing", () => {
    const rig = install(new Field());
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.prevented).toBe(false);
    expect(ev.stopped).toBe(false);
    rig.off();
  });
});

describe("window blur", () => {
  test("is forwarded: a hold in progress stops and transcribes", async () => {
    const rig = install(new Field("title"));
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("blur");
    expect(phase()).toBe("transcribing");
    rig.off();
  });

  test("in tap mode it changes nothing, and the late keyup of the old press is then ignored", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(200);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    rig.win.fire("blur");
    await clock.advance(2000);
    expect(phase()).toBe("recording");
    rig.off();
  });

  test("after a blur a later keyup does not act twice", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("blur");
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(transcribeCalls).toBe(1);
    expect(phase()).toBe("transcribing");
    rig.off();
  });

  test("blur with nothing running does nothing", () => {
    const rig = install(new Field());
    rig.win.fire("blur");
    expect(phase()).toBe("idle");
    rig.off();
  });
});

describe("a disposed listener", () => {
  test("hears nothing any more, and forgets a half-finished press", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    rig.off();
    expect(rig.win.count()).toBe(0);
    // A new install must not inherit the old press: its keyup is ignored.
    const second = install(new Field());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    second.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("recording");
    second.off();
  });
});

// ---------------------------------------------------------------- bug-fix round

describe("R-S4 an Escape that dismisses an IME candidate is the IME's, not the dictation's", () => {
  test("a composing Escape (isComposing, or Safari's keyCode 229 after compositionend) leaves the recording alone and is not swallowed", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    expect(phase()).toBe("recording");
    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false, ...extra }));
      expect(ev.prevented).toBe(false);
      expect(ev.stopped).toBe(false);
      expect(phase()).toBe("recording");
      expect(caps[0]!.released).toBe(false);
    }
    // Positive control: the same key, not composing, cancels.
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    rig.off();
  });
});

describe("R-S3 Escape does not throw away a transcript that is on its way to a draft", () => {
  async function detachedTranscription(): Promise<{ rig: Rig; off: () => void }> {
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const f = new Field();
    const rig = install(f, (el, kind) => ({ el, kind, taskId: "t1" }) as unknown as DictationTarget);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("transcribing");
    off(); // the run panel closed: the task's sink is gone
    await clock.advance(300);
    expect(phase()).toBe("transcribing");
    return { rig, off };
  }

  test("after the run panel closed, an Escape for a dialog is the dialog's: the transcription runs on", async () => {
    const { rig } = await detachedTranscription();
    let dialogClosed = 0;
    rig.win.addEventListener("keydown", (e) => {
      if ((e as { key: string }).key === "Escape") dialogClosed++;
    });
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.prevented).toBe(false);
    expect(ev.stopped).toBe(false);
    expect(dialogClosed).toBe(1);
    expect(phase()).toBe("transcribing");
    expect(isDictationActive()).toBe(true);
    rig.off();
  });

  test("a transcription whose field is still there is still cancelled by Escape (positive control)", async () => {
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const rig = install(new Field(), (el, kind) => ({ el, kind, taskId: "t1" }) as unknown as DictationTarget);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    const ev = rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false }));
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    off();
    rig.off();
  });
});

describe("R-S7 the chord's press and release carry the events' own time stamps", () => {
  test("a main thread that stalled 2 s between keydown and keyup does not turn a 100 ms tap into a hold", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv({ timeStamp: 10_000 }));
    await flush();
    caps[0]!.hear();
    await clock.advance(2000);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false, timeStamp: 10_100 }));
    expect(phase()).toBe("recording");
    expect(caps[0]!.stopCalls).toBe(0);
    rig.off();
  });

  test("a real hold by stamps is a hold even when the clock barely moved", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv({ timeStamp: 10_000 }));
    await flush();
    caps[0]!.hear();
    await clock.advance(50);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false, timeStamp: 10_700 }));
    expect(phase()).toBe("transcribing");
    rig.off();
  });
});

describe("R-M1 dictation switched off while the chord's session runs", () => {
  test("the session ends with a notice and the mic is released: nothing is left running for a dead chord to miss", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(200);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("recording");
    // Dictation is switched off: the controller ends the session itself, with a notice.
    status = { ...READY, settings: { ...READY.settings, enabled: false } };
    await (await import("./store.ts")).refreshStatus();
    expect(phase()).toBe("idle");
    expect(caps[0]!.released).toBe(true);
    expect(getDictationSnapshot().notices.some((n) => n.text.includes("switched off"))).toBe(true);
    rig.off();
  });
});

// ---------------------------------------------------------------- review 5

/** A real macrotask: the pill's marker comes back on the next one. */
const macrotask = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** The pill (marker and all) as the mic renders it while this session's Escape cancels it. */
function withPill(rig: Rig): FakePill {
  const pill = new FakePill();
  rig.doc.pills.push(pill);
  return pill;
}

/** Start a tap-mode recording on `f` and let audio arrive, so Escape has something to cancel. */
async function recordingOn(f: Field): Promise<Rig> {
  const rig = install(f);
  rig.win.fire("keydown", keyEv());
  await flush();
  caps[0]!.hear();
  await clock.advance(200);
  rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
  await clock.advance(300);
  expect(phase()).toBe("recording");
  return rig;
}

const esc = (rig: Rig, extra: Record<string, unknown> = {}): FiredEvent => rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false, ...extra }));

describe("R5-M1 Escape belongs to the topmost layer: dictation takes it only when its field is in that layer", () => {
  /** An Escape that dictation yielded: not prevented, not stopped, the recording still runs. */
  function expectYielded(rig: Rig, ev: FiredEvent): void {
    expect(ev.prevented).toBe(false);
    expect(ev.stopped).toBe(false);
    expect(phase()).toBe("recording");
    expect(caps[0]!.released).toBe(false);
    expect(rig.win.count()).toBeGreaterThan(0);
  }

  test("a modal dialog that does not contain the field (Settings over New Task) gets the Escape; the recording goes on", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push(holds(null));
    let dialogGot = 0;
    rig.win.addEventListener("keydown", (e) => {
      if ((e as { key: string }).key === "Escape") dialogGot++;
    });
    expectYielded(rig, esc(rig));
    expect(dialogGot).toBe(1);
    // The dialog closes; the next Escape is the recording's again (positive control).
    rig.doc.dialogs.length = 0;
    const next = esc(rig);
    expect(next.prevented && next.stopped).toBe(true);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("a modal dialog that contains the field leaves Escape to the recording (unchanged)", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push(holds(f));
    const ev = esc(rig);
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("nested dialogs: the LAST one in the document is the topmost", async () => {
    const f = new Field();
    // The field's dialog is under another one: the other one gets the Escape.
    const under = await recordingOn(f);
    under.doc.dialogs.push(holds(f), holds(null));
    expectYielded(under, esc(under));
    under.off();
    __resetControllerForTests();
    // The field's dialog is the top one: the recording takes it.
    const g = new Field();
    const top = install(g);
    top.win.fire("keydown", keyEv());
    await flush();
    caps[1]!.hear();
    await clock.advance(200);
    top.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    await clock.advance(300);
    top.doc.dialogs.push(holds(null), holds(g));
    const ev = esc(top);
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    top.off();
  });

  test("the run panel open over a field that is not inside it (New Task under a task) gets the Escape", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.runPanel = holds(null);
    expectYielded(rig, esc(rig));
    rig.off();
  });

  test("the run panel open and holding the field (its send box) leaves Escape to the recording", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.runPanel = holds(f);
    const ev = esc(rig);
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("a dialog that holds the field, opened over the run panel, decides first: the recording takes it", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push(holds(f));
    rig.doc.runPanel = holds(null);
    const ev = esc(rig);
    expect(ev.prevented && ev.stopped).toBe(true);
    rig.off();
  });

  test("a dialog over the run panel that does not hold the field gets it", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push(holds(null));
    rig.doc.runPanel = holds(f);
    expectYielded(rig, esc(rig));
    rig.off();
  });

  test("any other open popover (a picker, the `/` or `@` menu, a context menu, an InfoTip) gets the Escape", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.popovers.push({});
    expectYielded(rig, esc(rig));
    rig.doc.popovers.length = 0;
    expect(esc(rig).stopped).toBe(true);
    rig.off();
  });

  test("a field of the reply box is in a layer of its own: over the open run panel, its recording gets the Escape; a menu or a dialog on top still wins", async () => {
    const f = new Field() as Field & { closest?: (sel: string) => unknown };
    const box = { querySelectorAll: () => [], querySelector: () => null };
    f.closest = (sel) => (sel === "[data-quote-open]" ? box : null);
    const rig = await recordingOn(f);
    rig.doc.quote = true;
    rig.doc.runPanel = { contains: () => false } as unknown as FakeLayer;
    // The panel's message search is open under the box: it stands down while the box is up.
    rig.doc.regions.push({ contains: () => false });
    rig.doc.popovers.push({});
    expectYielded(rig, esc(rig));
    rig.doc.popovers.length = 0;
    rig.doc.dialogs.push({ contains: () => false } as unknown as FakeLayer);
    expectYielded(rig, esc(rig));
    rig.doc.dialogs.length = 0;
    expect(esc(rig).stopped).toBe(true);
    rig.off();
  });

  test("the floating quote pill and a board drag in progress get the Escape", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.quote = true;
    expectYielded(rig, esc(rig));
    rig.doc.quote = false;
    rig.doc.drag = true;
    expectYielded(rig, esc(rig));
    rig.doc.drag = false;
    expect(esc(rig).stopped).toBe(true);
    rig.off();
  });

  test("focus in a terminal (xterm) keeps its Escape: vim needs it", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.activeElement = { tagName: "TEXTAREA", dataset: {}, closest: (s: string) => (s === ".xterm" ? {} : null) };
    expectYielded(rig, esc(rig));
    // Focus back in a plain element: the recording takes it again.
    rig.doc.activeElement = { tagName: "DIV", dataset: {}, closest: () => null };
    expect(esc(rig).stopped).toBe(true);
    rig.off();
  });

  test("a transcription that is still on its way is held to the same rule", async () => {
    const f = new Field();
    const rig = install(f);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("transcribing");
    rig.doc.dialogs.push(holds(null));
    const ev = esc(rig);
    expect(ev.prevented).toBe(false);
    expect(ev.stopped).toBe(false);
    expect(phase()).toBe("transcribing");
    rig.doc.dialogs.length = 0;
    expect(esc(rig).stopped).toBe(true);
    expect(phase()).toBe("idle");
    rig.off();
  });

  test("when the layer cannot be determined Escape goes through: a throwing lookup, a document with no queries, a field that left the page", async () => {
    for (const breakIt of [
      (rig: Rig) => void (rig.doc.throwOnQuery = true),
      (rig: Rig) => void ((rig.doc as unknown as Record<string, unknown>)["querySelectorAll"] = undefined),
      (_rig: Rig, f?: Field) => void (f!.isConnected = false),
    ]) {
      const f = new Field();
      __resetControllerForTests();
      const rig = install(f);
      rig.win.fire("keydown", keyEv());
      await flush();
      caps[caps.length - 1]!.hear();
      await clock.advance(200);
      rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
      await clock.advance(300);
      expect(phase()).toBe("recording");
      breakIt(rig, f);
      const ev = esc(rig);
      expect(ev.prevented).toBe(false);
      expect(ev.stopped).toBe(false);
      expect(phase()).toBe("recording");
      rig.off();
    }
  });

  test("while it yields, the pill's marker is off for the rest of the event, and comes back on the next macrotask", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    const pill = withPill(rig);
    rig.doc.dialogs.push(holds(null));
    const seen: boolean[] = [];
    rig.win.addEventListener("keydown", (e) => {
      if ((e as { key: string }).key === "Escape") seen.push(pill.hasAttribute("data-popover-open"));
    });
    expectYielded(rig, esc(rig));
    expect(seen).toEqual([false]);
    expect(pill.hasAttribute("data-popover-open")).toBe(false);
    // The pill is still the pill: only its popover marker is held back.
    expect(pill.hasAttribute("data-dictation-pill")).toBe(true);
    await macrotask();
    expect(pill.getAttribute("data-popover-open")).toBe("");
    expect(pill.getAttribute("data-popover-keys")).toBe("escape-only");
    rig.off();
  });

  test("the marker is not put back on a pill that stopped being one meanwhile (React removed it with the session)", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    const pill = withPill(rig);
    rig.doc.popovers.push({});
    esc(rig);
    pill.removeAttribute("data-dictation-pill");
    await macrotask();
    expect(pill.hasAttribute("data-popover-open")).toBe(false);
    rig.off();
  });

  test("an Escape the recording takes leaves the marker alone", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    const pill = withPill(rig);
    const ev = esc(rig);
    expect(ev.stopped).toBe(true);
    expect(pill.hasAttribute("data-popover-open")).toBe(true);
    rig.off();
  });
});

describe("R6-M1 an Escape meant for a search box or a full page is not the recording's", () => {
  /** An element that answers `closest` the way the real one does for the selectors the layer code asks. */
  const targetIn = (owners: { self?: FakeOwner; textEntry?: boolean }): unknown => ({
    tagName: "DIV",
    dataset: {},
    closest: (sel: string) => {
      if (sel.includes("data-escape-self")) return owners.self ?? null;
      // keepsNativeContextMenu's selector: input, textarea, contenteditable, .xterm
      if (sel.includes("textarea")) return owners.textEntry ? {} : null;
      return null;
    },
  });
  const textField = targetIn({ textEntry: true });
  const elsewhere = targetIn({});

  function expectYielded(rig: Rig, ev: FiredEvent): void {
    expect(ev.prevented).toBe(false);
    expect(ev.stopped).toBe(false);
    expect(phase()).toBe("recording");
    expect(caps[0]!.released).toBe(false);
  }
  function expectCancelled(ev: FiredEvent): void {
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
  }

  test("row a: the message search bar is open and does not hold the field (the send box records): the search gets the Escape", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    const pill = withPill(rig);
    rig.doc.regions.push({ contains: () => false });
    expectYielded(rig, esc(rig, { target: f }));
    expect(pill.hasAttribute("data-popover-open")).toBe(false); // held back for the event, so the search's own guard does not see a popover
    await macrotask();
    expect(pill.getAttribute("data-popover-open")).toBe("");
    // The search closes: the next Escape is the recording's again (positive control).
    rig.doc.regions.length = 0;
    expectCancelled(esc(rig, { target: f }));
    rig.off();
  });

  test("row d: the pipeline editor with a step selected and no field inside it (New Task records): the editor gets the Escape", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.regions.push({ contains: () => false });
    expectYielded(rig, esc(rig, { target: f }));
    rig.doc.regions.length = 0;
    expectCancelled(esc(rig, { target: f }));
    rig.off();
  });

  test("a recording in the search bar or the editor itself keeps its Escape (the field is inside the owner)", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.regions.push({ contains: (el) => el === f });
    expectCancelled(esc(rig, { target: f }));
    rig.off();
  });

  test("row b: the focused board search box (a target inside `data-escape-self`) gets the Escape while New Task records", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    const pill = withPill(rig);
    expectYielded(rig, esc(rig, { target: targetIn({ self: { contains: () => false } }) }));
    expect(pill.hasAttribute("data-popover-open")).toBe(false);
    await macrotask();
    expect(pill.getAttribute("data-popover-open")).toBe("");
    // The box is blurred, focus is back in the field: cancels (positive control).
    expectCancelled(esc(rig, { target: f }));
    rig.off();
  });

  test("a recording in that box itself, and a Title box that has no Escape of its own, still cancel", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    expectCancelled(esc(rig, { target: targetIn({ self: { contains: (el) => el === f } }) }));
    rig.off();
    __resetControllerForTests();
    const g = new Field("title");
    const rig2 = install(g);
    rig2.win.fire("keydown", keyEv());
    await flush();
    caps[caps.length - 1]!.hear();
    await clock.advance(200);
    rig2.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    await clock.advance(300);
    expect(phase()).toBe("recording");
    expectCancelled(esc(rig2, { target: elsewhere }));
    rig2.off();
  });

  test("row c: the Pipelines page or a run view is up, the key's target is not a text field: the page gets the Escape", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    const pill = withPill(rig);
    rig.doc.pages.push({ contains: () => false });
    expectYielded(rig, esc(rig, { target: elsewhere }));
    expect(pill.hasAttribute("data-popover-open")).toBe(false);
    await macrotask();
    expect(pill.getAttribute("data-popover-open")).toBe("");
    // The page is gone (the board is back): cancels.
    rig.doc.pages.length = 0;
    expectCancelled(esc(rig, { target: elsewhere }));
    rig.off();
  });

  test("the same page with focus in a text field: the page's own handler ignores that Escape, so the recording takes it", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.pages.push({ contains: () => false });
    expectCancelled(esc(rig, { target: textField }));
    rig.off();
  });

  test("a recording inside the page keeps its Escape too, whatever has focus", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.pages.push({ contains: (el) => el === f });
    expectCancelled(esc(rig, { target: elsewhere }));
    rig.off();
  });

  test("an Escape with no target is read by what has focus (unknown is not 'no')", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.pages.push({ contains: () => false });
    rig.doc.activeElement = elsewhere;
    expectYielded(rig, esc(rig));
    rig.off();
  });
});

describe("R7-M1 an Escape owner counts only if it is in the field's own layer", () => {
  const elsewhere = { tagName: "DIV", dataset: {}, closest: () => null };
  function expectCancelled(ev: FiredEvent): void {
    expect(ev.prevented && ev.stopped).toBe(true);
    expect(phase()).toBe("idle");
  }
  function expectYielded(ev: FiredEvent): void {
    expect(ev.prevented).toBe(false);
    expect(ev.stopped).toBe(false);
    expect(phase()).toBe("recording");
  }

  test("a dialog holds the field and the message search is open in the run panel under it: Escape cancels the recording", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push(holds(f)); // the dialog's own subtree has no owner
    rig.doc.runPanel = holds(null); // the panel under it is not the field's layer
    rig.doc.regions.push({ contains: () => false }); // the search bar, in the document but outside the dialog
    expectCancelled(esc(rig, { target: f }));
    rig.off();
  });

  test("a dialog holds the field and the pipeline editor (a step selected) or the Pipelines page is open under it: Escape cancels the recording", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push(holds(f));
    rig.doc.regions.push({ contains: () => false });
    rig.doc.pages.push({ contains: () => false });
    expectCancelled(esc(rig, { target: elsewhere }));
    rig.off();
  });

  test("the run panel holds the field and a pipeline run view or the editor is open under it: Escape cancels the recording", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.runPanel = holds(f);
    rig.doc.pages.push({ contains: () => false });
    rig.doc.regions.push({ contains: () => false });
    expectCancelled(esc(rig, { target: elsewhere }));
    rig.off();
  });

  test("an owner inside the field's own layer that does not hold the field still gets the Escape (positive control)", async () => {
    const f = new Field();
    // A dialog holding the field and its own owner: the owner acts.
    const inDialog = await recordingOn(f);
    inDialog.doc.dialogs.push(holds(f, { regions: [{ contains: () => false }] }));
    expectYielded(esc(inDialog, { target: f }));
    inDialog.off();
    __resetControllerForTests();
    // The run panel holding the field and its message search bar: the search acts (R6-M1 row a).
    const g = new Field();
    const inPanel = install(g);
    inPanel.win.fire("keydown", keyEv());
    await flush();
    caps[1]!.hear();
    await clock.advance(200);
    inPanel.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    await clock.advance(300);
    inPanel.doc.runPanel = holds(g, { regions: [{ contains: () => false }] });
    expectYielded(esc(inPanel, { target: g }));
    inPanel.doc.runPanel = holds(g, { pages: [{ contains: () => false }] });
    expectYielded(esc(inPanel, { target: elsewhere }));
    inPanel.off();
  });

  test("a layer that cannot answer the lookup is unknown: the recording is left alone", async () => {
    const f = new Field();
    const rig = await recordingOn(f);
    rig.doc.dialogs.push({ contains: (el) => el === f, querySelectorAll: () => { throw new Error("detached"); } });
    expectYielded(esc(rig, { target: f }));
    rig.off();
  });
});

describe("R5-M2 a Cmd+D hold: no repeat of D reaches the field after the Cmd was lifted first", () => {
  /** A hold in the field with its D still repeating: Cmd is lifted, D is not. */
  async function holdThenLiftCmd(): Promise<Rig> {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv({ timeStamp: 10_000 }));
    await flush();
    caps[0]!.hear();
    await clock.advance(800);
    // The repeats while Cmd is still down are the existing rule.
    expect(rig.win.fire("keydown", keyEv({ repeat: true })).prevented).toBe(true);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false, timeStamp: 10_800 }));
    expect(phase()).toBe("transcribing");
    return rig;
  }

  test("a repeat of D with Cmd already up is swallowed (a plain 'd' would replace the selection)", async () => {
    const rig = await holdThenLiftCmd();
    for (const o of [{ metaKey: false }, { metaKey: false, key: "D", shiftKey: true }]) {
      const ev = rig.win.fire("keydown", keyEv({ repeat: true, ...o }));
      expect([o, ev.prevented]).toEqual([o, true]);
    }
    rig.off();
  });

  test("it ends with the keyup of D: a later 'repeat' of D is the page's", async () => {
    const rig = await holdThenLiftCmd();
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(true);
    rig.win.fire("keyup", keyEv({ metaKey: false }));
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(false);
    rig.off();
  });

  test("it ends with any other non-repeat keydown (WebKit sends no keyup for D under Cmd)", async () => {
    const rig = await holdThenLiftCmd();
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(true); // armed
    rig.win.fire("keydown", keyEv({ key: "x", metaKey: false }));
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(false);
    rig.off();
  });

  test("it ends with a window blur", async () => {
    const rig = await holdThenLiftCmd();
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(true); // armed
    rig.win.fire("blur");
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(false);
    rig.off();
  });

  test("it ends with the listener's disposal, and a new listener does not inherit it", async () => {
    const rig = await holdThenLiftCmd();
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(true); // armed
    rig.off();
    const second = install(new Field());
    expect(second.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(false);
    second.off();
  });

  test("a D the chord never acted on does not arm it: a plain repeat of D in the page is left alone", () => {
    const rig = install({ tagName: "DIV", dataset: {} });
    rig.win.fire("keydown", keyEv()); // Cmd+D outside a field: nothing started
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(false);
    rig.off();
  });

  test("the chord that STOPS a running recording arms it too (it is a press the listener acted on)", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(200);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    rig.win.fire("keydown", keyEv()); // the second press: stop
    expect(phase()).toBe("transcribing");
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(true);
    rig.off();
  });

  test("a tap leaves nothing armed: D's own keyup clears it before any repeat", async () => {
    const rig = install(new Field());
    rig.win.fire("keydown", keyEv());
    rig.win.fire("keyup", keyEv({ metaKey: false }));
    expect(rig.win.fire("keydown", keyEv({ repeat: true, metaKey: false })).prevented).toBe(false);
    rig.off();
  });
});

describe("Enter while dictating", () => {
  const enter = (target: unknown, o: Record<string, unknown> = {}): Record<string, unknown> =>
    keyEv({ key: "Enter", code: "Enter", metaKey: false, target, ...o });

  test("in the session's field it is held back until the words are in, then pressed again", async () => {
    const f = new Field();
    const rig = install(f);
    rig.win.fire("keydown", keyEv());
    expect(phase()).toBe("starting");
    const ev = rig.win.fire("keydown", enter(f));
    expect(ev.prevented).toBe(true);
    expect(ev.stopped).toBe(true);
    await flush();
    // Still starting: nothing to transcribe, so the session ends quietly and the Enter goes on.
    expect(phase()).toBe("idle");
    expect(getDictationSnapshot().notices).toEqual([]);
    expect(f.dispatched).toEqual([]);
    rig.win.runTimers();
    expect(f.dispatched.map((e) => [e.type, e.init["key"], e.init["bubbles"]])).toEqual([["keydown", "Enter", true]]);
    rig.off();
  });

  test("a recording is stopped and transcribed first; an Escape meanwhile means the Enter never happens", async () => {
    const f = new Field();
    const rig = install(f);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(100);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("recording");
    expect(rig.win.fire("keydown", enter(f)).prevented).toBe(true);
    expect(phase()).toBe("transcribing");
    rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false, target: f }));
    await flush();
    rig.win.runTimers();
    expect(f.dispatched).toEqual([]);
    rig.off();
  });

  test("Shift+Enter, an IME's Enter, another field and no session are left alone", async () => {
    const f = new Field();
    const rig = install(f);
    expect(rig.win.fire("keydown", enter(f)).prevented).toBe(false);
    rig.win.fire("keydown", keyEv());
    expect(phase()).toBe("starting");
    expect(rig.win.fire("keydown", enter(f, { shiftKey: true })).prevented).toBe(false);
    expect(rig.win.fire("keydown", enter(f, { keyCode: 229 })).prevented).toBe(false);
    expect(rig.win.fire("keydown", enter(new Field())).prevented).toBe(false);
    expect(phase()).toBe("starting");
    rig.off();
  });
});

describe("a click on Send while dictating", () => {
  /** A Send button whose nearest scope holds `fields`. */
  class SendButton {
    isConnected = true;
    clicks = 0;
    /** The marked buttons on the page in this one's scope. */
    readonly shown: SendButton[] = [this];
    readonly scope = { isConnected: true, contains: (x: unknown) => this.fields.includes(x as Field), querySelectorAll: () => this.shown };
    constructor(
      private readonly fields: Field[],
      private readonly marked = true,
      private readonly name = "send",
    ) {}
    closest(sel: string): unknown {
      if (sel === "[data-dictation-submit]") return this.marked ? this : null;
      if (sel === "[data-dictation-scope]") return this.scope;
      return null;
    }
    getAttribute(name: string): string | null {
      return name === "data-dictation-submit" && this.marked ? this.name : null;
    }
    click(): void {
      this.clicks++;
    }
  }

  async function record(f: Field): Promise<Rig> {
    const rig = install(f);
    rig.win.fire("keydown", keyEv());
    await flush();
    caps[0]!.hear();
    await clock.advance(100);
    rig.win.fire("keyup", keyEv({ key: "Meta", metaKey: false }));
    expect(phase()).toBe("recording");
    return rig;
  }

  const answerNoSpeech = (): void => {
    __setDictationApiForTests({
      getDictation: async () => status,
      warmDictation: async () => undefined,
      detectDictationLanguage: async () => ({ language: null }),
      transcribeDictation: async () => ({ text: "", language: null, noSpeech: true }),
      cancelDictationTranscribe: async () => undefined,
    } as unknown as DictationApi);
  };

  test("the recording stops, and the button is pressed once when the words are in, however often it was clicked", async () => {
    const f = new Field();
    const rig = await record(f);
    answerNoSpeech();
    const send = new SendButton([f]);
    const ev = rig.win.fire("click", { target: send });
    expect([ev.prevented, ev.stopped]).toEqual([true, true]);
    expect(phase()).toBe("transcribing");
    expect(caps[0]!.released).toBe(true);
    expect(rig.win.fire("click", { target: send }).prevented).toBe(true);
    await flush();
    expect(phase()).toBe("idle");
    expect(send.clicks).toBe(0);
    rig.win.runTimers();
    expect(send.clicks).toBe(1);
    // With no session left the click is the button's own.
    expect(rig.win.fire("click", { target: send }).prevented).toBe(false);
    rig.off();
  });

  test("the button was replaced while the words went in: the new one of the same name is pressed, once", async () => {
    const f = new Field();
    const rig = await record(f);
    answerNoSpeech();
    const send = new SendButton([f]);
    const save = new SendButton([f], true, "save");
    const again = new SendButton([f]);
    rig.win.fire("click", { target: send });
    send.isConnected = false;
    send.shown.splice(0, 1, save, again);
    await flush();
    rig.win.runTimers();
    expect([send.clicks, save.clicks, again.clicks]).toEqual([0, 0, 1]);
    rig.off();
  });

  test("the button is gone and only another one is left, or its box is gone: nothing is pressed", async () => {
    for (const boxGone of [false, true]) {
      caps.length = 0;
      const f = new Field();
      const rig = await record(f);
      answerNoSpeech();
      const send = new SendButton([f]);
      const left = new SendButton([f], true, boxGone ? "send" : "save");
      rig.win.fire("click", { target: send });
      send.isConnected = false;
      send.scope.isConnected = !boxGone;
      send.shown.splice(0, 1, left);
      await flush();
      rig.win.runTimers();
      expect([send.clicks, left.clicks]).toEqual([0, 0]);
      rig.off();
    }
  });

  test("an Escape while the words are on their way means nothing is sent, and the next click works", async () => {
    const f = new Field();
    const rig = await record(f);
    const send = new SendButton([f]);
    rig.win.fire("click", { target: send });
    rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false, target: f }));
    await flush();
    rig.win.runTimers();
    expect(send.clicks).toBe(0);
    expect(rig.win.fire("click", { target: send }).prevented).toBe(false);
    rig.off();
  });

  test("the composer moved to another task during the wait: its Send is not pressed", async () => {
    const f = new Field();
    f.dataset["dictationTask"] = "a";
    const rig = await record(f);
    answerNoSpeech();
    const send = new SendButton([f]);
    rig.win.fire("click", { target: send });
    f.dataset["dictationTask"] = "b";
    await flush();
    rig.win.runTimers();
    expect(send.clicks).toBe(0);
    rig.off();
  });

  test("a click while the words wait for a draft write is still held: one press, after they are placed", async () => {
    const f = new Field();
    const rig = await record(f);
    let release = (): void => undefined;
    trackDraftWrite(f as unknown as Element, new Promise<void>((r) => (release = r)));
    __setDictationApiForTests({
      getDictation: async () => status,
      warmDictation: async () => undefined,
      detectDictationLanguage: async () => ({ language: null }),
      transcribeDictation: async () => ({ text: "hello", language: null, noSpeech: false }),
      cancelDictationTranscribe: async () => undefined,
    } as unknown as DictationApi);
    const send = new SendButton([f]);
    rig.win.fire("click", { target: send });
    await flush();
    expect(phase()).toBe("idle"); // the words are not in the field yet
    expect(rig.win.fire("click", { target: send }).prevented).toBe(true);
    rig.win.runTimers();
    expect(send.clicks).toBe(0);
    release();
    await flush();
    rig.win.runTimers();
    expect(send.clicks).toBe(1);
    // Settled: the next click is the button's own.
    expect(rig.win.fire("click", { target: send }).prevented).toBe(false);
    rig.off();
  });

  test("an earlier recording that ends without its words does not drop a later recording's submit", async () => {
    const f = new Field();
    const rig = await record(f);
    const send = new SendButton([f]);
    rig.win.fire("click", { target: send });
    rig.win.fire("keydown", keyEv({ key: "Escape", metaKey: false, target: f }));
    // Before the first submit has settled: a new recording, and its own Send.
    rig.win.fire("keydown", keyEv());
    expect(phase()).toBe("starting");
    rig.win.fire("click", { target: send });
    await flush();
    rig.win.runTimers();
    expect(send.clicks).toBe(1);
    rig.off();
  });

  test("a button that is not marked, and one beside another box, leave the recording running", async () => {
    const f = new Field();
    const rig = await record(f);
    expect(rig.win.fire("click", { target: new SendButton([f], false) }).prevented).toBe(false);
    expect(rig.win.fire("click", { target: new SendButton([new Field()]) }).prevented).toBe(false);
    expect(phase()).toBe("recording");
    rig.off();
  });
});

describe("Space toggles voice mode in an empty dictation field", () => {
  const space = (o: Record<string, unknown> = {}) => keyEv({ key: " ", code: "Space", metaKey: false, ...o });

  test("Space in an empty field starts in tap mode, is prevented, and a second Space stops and transcribes", async () => {
    const f = new Field("search");
    const rig = install(f);
    const ev = rig.win.fire("keydown", space());
    expect(ev.prevented).toBe(true);
    expect(rig.targets).toEqual([[f, "search"]]);
    expect(phase()).toBe("starting");
    await flush();
    caps[0]!.hear();
    // A toggle, not a hold: a long time between press and release does not stop it.
    await clock.advance(2000);
    rig.win.fire("keyup", space());
    expect(phase()).toBe("recording");
    // The preview's words are in the field by now: the second Space still stops it.
    f.value = "hello world";
    const again = rig.win.fire("keydown", space());
    expect(again.prevented).toBe(true);
    expect(phase()).toBe("transcribing");
    expect(caps[0]!.stopCalls).toBe(1);
    rig.off();
  });

  test("a second Space while starting cancels; a Space while transcribing is typed", async () => {
    const f = new Field();
    const rig = install(f);
    rig.win.fire("keydown", space());
    expect(phase()).toBe("starting");
    expect(rig.win.fire("keydown", space()).prevented).toBe(true);
    expect(phase()).toBe("idle");
    rig.win.fire("keydown", space());
    await flush();
    caps[1]!.hear();
    rig.win.fire("keydown", space());
    expect(phase()).toBe("transcribing");
    expect(rig.win.fire("keydown", space()).prevented).toBe(false);
    expect(phase()).toBe("transcribing");
    rig.off();
  });

  test("the repeats of a Space acted on are swallowed until it is released", async () => {
    const f = new Field();
    const rig = install(f);
    rig.win.fire("keydown", space());
    expect(rig.win.fire("keydown", space({ repeat: true })).prevented).toBe(true);
    // A modifier pressed and released meanwhile does not let the next repeats through.
    rig.win.fire("keydown", keyEv({ key: "Shift", metaKey: false, shiftKey: true }));
    rig.win.fire("keyup", keyEv({ key: "Shift", metaKey: false }));
    expect(rig.win.fire("keydown", space({ repeat: true })).prevented).toBe(true);
    rig.win.fire("keyup", space());
    // A plain repeat with nothing acted on is a space like any other (here: the field is not empty).
    f.value = "x";
    rig.off();
    const rig2 = install(new Field());
    expect(rig2.win.fire("keydown", space({ repeat: true })).prevented).toBe(false);
    rig2.off();
  });

  test("a field with text, a modifier, an IME's Space, an unmarked field and dictation off all type a space", async () => {
    const f = new Field();
    f.value = "already typed";
    const rig = install(f);
    expect(rig.win.fire("keydown", space()).prevented).toBe(false);
    f.value = "";
    for (const o of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }, { keyCode: 229 }]) {
      expect(rig.win.fire("keydown", space(o)).prevented).toBe(false);
    }
    rig.doc.activeElement = { tagName: "BUTTON", dataset: {} }; // the mic button itself: its own Space is a click
    expect(rig.win.fire("keydown", space()).prevented).toBe(false);
    rig.doc.activeElement = { tagName: "TEXTAREA", dataset: {}, disabled: false, readOnly: false, value: "" };
    expect(rig.win.fire("keydown", space()).prevented).toBe(false);
    expect(phase()).toBe("idle");
    rig.off();
    status = { ...READY, settings: { ...READY.settings, enabled: false } };
    __resetDictationStoreForTests();
    await ensureStatus();
    const rig2 = install(new Field());
    expect(rig2.win.fire("keydown", space()).prevented).toBe(false);
    expect(phase()).toBe("idle");
    rig2.off();
  });

  test("a Space in another field while a recording runs is typed there and does not stop it", async () => {
    const a = new Field();
    const b = new Field();
    const rig = install(a);
    rig.win.fire("keydown", space());
    await flush();
    caps[0]!.hear();
    expect(phase()).toBe("recording");
    rig.doc.activeElement = b;
    expect(rig.win.fire("keydown", space()).prevented).toBe(false);
    expect(phase()).toBe("recording");
    expect(caps.length).toBe(1);
    rig.off();
  });
});
