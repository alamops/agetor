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
  doc: { activeElement: unknown };
  targets: Array<[unknown, DictationFieldKind]>;
  off: () => void;
}

function install(active: unknown, getTarget?: (el: Field, kind: DictationFieldKind) => DictationTarget | null): Rig {
  const win = new FakeWin();
  const doc = { activeElement: active };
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
