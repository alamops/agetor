// The dictation state machine (docs/plans/agetor-whisper.md §7.1 to §7.4): every
// row of "How a recording ends" and "First click, by state", delivery to a task,
// stale-response protection and the notices. Time is a fake clock, the capture
// is `setCaptureFactory`'s fake, the routes are `__setDictationApiForTests`'s fake.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DICTATION_LIMITS, decodeDictationBody, type DictationStatus } from "../../../shared/dictation.ts";
import type { Task } from "../../../shared/types.ts";
import { CaptureError, setCaptureFactory, type Capture, type LevelSource, type StartCaptureOptions } from "./capture.ts";
import {
  __resetControllerForTests,
  __setControllerDepsForTests,
  cancelDictation,
  getDictationPhase,
  isDictationActive,
  notifyWindowBlur,
  registerSink,
  registerTaskSink,
  releaseDictation,
  retryDictation,
  runNoticeAction,
  startDictation,
  stopDictation,
  tapDictation,
  trackDraftWrite,
  type DictationTarget,
  type TaskSink,
} from "./controller.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  dismissNotice,
  ensureStatus,
  getDictationLevel,
  getDictationSnapshot,
  type DictationApi,
  type DictationNotice,
  type NoticeActionType,
} from "./store.ts";

// ---------------------------------------------------------------- fakes

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

/** A fake clock: `advance(ms)` runs due timers in order, letting promises settle after each. */
class Clock {
  t = 1000;
  private seq = 0;
  timers: Timer[] = [];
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

class FakeCapture implements Capture {
  secs = 0;
  audio = false;
  stopCalls = 0;
  cancelCalls = 0;
  released = false;
  pcm = new Int16Array(16000).fill(100);
  snapshots: number[] = [];
  private firstAudioFns = new Set<() => void>();
  private endedFns = new Set<() => void>();
  private limitFns = new Set<() => void>();
  private levelFns = new Set<(n: number) => void>();
  level: LevelSource = {
    get: () => 0,
    subscribe: (fn) => {
      this.levelFns.add(fn);
      return () => this.levelFns.delete(fn);
    },
  };
  stop(): Int16Array {
    this.stopCalls++;
    this.released = true;
    return this.pcm;
  }
  cancel(): void {
    this.cancelCalls++;
    this.released = true;
  }
  seconds(): number {
    return this.secs;
  }
  snapshot(maxSeconds: number): Int16Array {
    this.snapshots.push(maxSeconds);
    return new Int16Array(maxSeconds * 16000).fill(5);
  }
  hasAudio(): boolean {
    return this.audio;
  }
  onFirstAudio(fn: () => void): () => void {
    if (this.audio) {
      fn();
      return () => undefined;
    }
    this.firstAudioFns.add(fn);
    return () => this.firstAudioFns.delete(fn);
  }
  onEnded(fn: () => void): () => void {
    this.endedFns.add(fn);
    return () => this.endedFns.delete(fn);
  }
  onLimit(fn: () => void): () => void {
    this.limitFns.add(fn);
    return () => this.limitFns.delete(fn);
  }
  // test drivers
  hear(): void {
    this.audio = true;
    for (const f of [...this.firstAudioFns]) f();
  }
  unplug(): void {
    for (const f of [...this.endedFns]) f();
  }
  hitLimit(): void {
    for (const f of [...this.limitFns]) f();
  }
  setLevel(v: number): void {
    for (const f of [...this.levelFns]) f(v);
  }
  listenerCount(): number {
    return this.firstAudioFns.size + this.endedFns.size + this.limitFns.size + this.levelFns.size;
  }
}

class FakeField {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  maxLength = -1;
  isConnected = true;
  disabled = false;
  readOnly = false;
  parentElement = null;
  inputs = 0;
  readonly doc: { activeElement: unknown; body: object; documentElement: object; execCommand: (cmd: string, ui: boolean, text: string) => boolean };
  constructor(value = "") {
    this.value = value;
    this.selectionStart = this.selectionEnd = value.length;
    this.doc = {
      activeElement: null,
      body: {},
      documentElement: {},
      execCommand: (_cmd, _ui, text) => {
        this.value = this.value.slice(0, this.selectionStart) + text + this.value.slice(this.selectionEnd);
        this.selectionStart = this.selectionEnd = this.selectionStart + text.length;
        this.inputs++;
        return true;
      },
    };
  }
  get ownerDocument() {
    return this.doc;
  }
  setSelectionRange(a: number, b: number): void {
    this.selectionStart = a;
    this.selectionEnd = b;
  }
  focus(): void {
    this.doc.activeElement = this;
  }
  setRangeText(text: string, start: number, end: number): void {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
  dispatchEvent(): boolean {
    this.inputs++;
    return true;
  }
}

type TranscribeResult = { text: string; language: string | null; noSpeech: boolean };

interface Ctx {
  clock: Clock;
  caps: FakeCapture[];
  calls: Array<{ name: string; args: unknown[] }>;
  /** One per `transcribeDictation` call, in order. */
  transcribes: Array<Deferred<TranscribeResult>>;
  status: { current: DictationStatus | "fail" };
  captureGate: { current: Promise<void> | null };
  captureError: { current: unknown };
  captureOptions: StartCaptureOptions[];
  appendImpl: { current: (id: string, text: string) => Promise<unknown> };
  detectImpl: { current: () => Promise<{ language: string | null }> };
  warmImpl: { current: () => Promise<void> };
  /** When false, an aborted transcribe stays pending, like a server that answers anyway. */
  rejectOnAbort: { current: boolean };
}

let c: Ctx;

const READY = (over: Partial<DictationStatus> = {}, models?: DictationStatus["models"]): DictationStatus => ({
  helper: "ok",
  settings: { enabled: true, model: "turbo", language: "auto", words: [] },
  models: models ?? [
    { id: "turbo", state: "ready", receivedBytes: 574041195 },
    { id: "small", state: "absent", receivedBytes: 0 },
  ],
  ...over,
});

function calls(name: string): Array<{ name: string; args: unknown[] }> {
  return c.calls.filter((x) => x.name === name);
}

beforeEach(() => {
  const clock = new Clock();
  __resetControllerForTests();
  __resetDictationStoreForTests();
  let ids = 0;
  __setControllerDepsForTests({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    randomId: () => `req-${++ids}`,
  });
  const ctx: Ctx = {
    clock,
    caps: [],
    calls: [],
    transcribes: [],
    status: { current: READY() },
    captureGate: { current: null },
    captureError: { current: null },
    captureOptions: [],
    appendImpl: { current: async () => ({ id: "t1", title: "Fix login" }) },
    detectImpl: { current: async () => ({ language: "pt" }) },
    warmImpl: { current: async () => undefined },
    rejectOnAbort: { current: true },
  };
  const rec =
    <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    (...args: A): R => {
      ctx.calls.push({ name, args });
      return fn(...args);
    };
  const api = {
    getDictation: rec("getDictation", async () => {
      if (ctx.status.current === "fail") throw new Error("down");
      return ctx.status.current;
    }),
    putDictationSettings: rec("putDictationSettings", async () => READY()),
    startDictationModelDownload: rec("startDictationModelDownload", async () => undefined),
    cancelDictationModelDownload: rec("cancelDictationModelDownload", async () => undefined),
    removeDictationModel: rec("removeDictationModel", async () => undefined),
    warmDictation: rec("warmDictation", () => ctx.warmImpl.current()),
    detectDictationLanguage: rec("detectDictationLanguage", (_body: Uint8Array) => ctx.detectImpl.current()),
    transcribeDictation: rec("transcribeDictation", (_body: Uint8Array, signal?: AbortSignal) => {
      const d = deferred<TranscribeResult>();
      ctx.transcribes.push(d);
      signal?.addEventListener("abort", () => {
        if (ctx.rejectOnAbort.current) d.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
      return d.promise;
    }),
    cancelDictationTranscribe: rec("cancelDictationTranscribe", async (_id: string) => undefined),
    openMicrophoneSettings: rec("openMicrophoneSettings", async () => undefined),
    appendTaskDraft: rec("appendTaskDraft", (id: string, text: string) => ctx.appendImpl.current(id, text)),
  };
  __setDictationApiForTests(api as unknown as DictationApi);
  setCaptureFactory(async (opts) => {
    ctx.calls.push({ name: "startCapture", args: [] });
    ctx.captureOptions.push(opts);
    if (ctx.captureGate.current) await ctx.captureGate.current;
    if (ctx.captureError.current) throw ctx.captureError.current;
    const fc = new FakeCapture();
    ctx.caps.push(fc);
    return fc;
  });
  c = ctx;
});

afterEach(() => {
  __resetControllerForTests();
  __resetDictationStoreForTests();
  __setDictationApiForTests(null);
  setCaptureFactory(null);
});

const asEl = (f: FakeField): HTMLTextAreaElement => f as unknown as HTMLTextAreaElement;
function field(value = ""): FakeField {
  return new FakeField(value);
}
function focused(value = ""): FakeField {
  const f = new FakeField(value);
  f.doc.activeElement = f;
  return f;
}
const target = (f: FakeField, extra: Partial<DictationTarget> = {}): DictationTarget => ({ el: asEl(f), kind: "prose", ...extra });
const notices = (): readonly DictationNotice[] => getDictationSnapshot().notices;
const noticeTexts = (): string[] => notices().map((n) => n.text);
const phase = () => getDictationSnapshot().recording.phase;
const heardNotice = (part: string): boolean => noticeTexts().some((t) => t.includes(part));
const retryNotice = (): DictationNotice | undefined => notices().find((n) => n.action?.type === "retry");
const said = (text: string): TranscribeResult => ({ text, language: null, noSpeech: false });
const err = (code: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(code), { code, ...extra });

/** Press, wait for the mic, hear the first audio and let `holdMs` pass (the press is still down). */
async function startRecording(f: FakeField, opts: { holdMs?: number; extra?: Partial<DictationTarget>; via?: "button" | "keys" } = {}): Promise<FakeCapture> {
  const before = c.caps.length;
  startDictation(target(f, opts.extra), opts.via ?? "button");
  await flush();
  expect(c.caps.length).toBe(before + 1);
  const cap = c.caps.at(-1)!;
  cap.hear();
  await c.clock.advance(opts.holdMs ?? 100);
  return cap;
}

/** Stop and wait until the transcribe request is in flight. */
async function stopAndTranscribe(): Promise<Deferred<TranscribeResult>> {
  const before = c.transcribes.length;
  stopDictation();
  await flush();
  expect(c.transcribes.length).toBe(before + 1);
  return c.transcribes[before]!;
}

// ---------------------------------------------------------------- 7.2

describe("7.2 how a recording ends: pressing again", () => {
  test("tap to start, tap again to stop: transcribed, inserted at the caret, mic released, warmed once", async () => {
    const el = focused("hello");
    startDictation(target(el), "button");
    expect(phase()).toBe("starting");
    await flush();
    await c.clock.advance(100);
    releaseDictation(); // 100 ms: a tap
    c.caps[0]!.hear();
    await c.clock.advance(1000);
    expect(phase()).toBe("recording");
    startDictation(target(el), "button"); // tap again, same field
    expect(phase()).toBe("transcribing");
    expect(c.caps[0]!.stopCalls).toBe(1);
    expect(c.caps[0]!.released).toBe(true);
    releaseDictation(); // the release of the second press does nothing
    expect(calls("transcribeDictation").length).toBe(1);
    c.transcribes[0]!.resolve(said("world"));
    await flush();
    expect(el.value).toBe("hello world");
    expect(phase()).toBe("idle");
    expect(isDictationActive()).toBe(false);
    expect(calls("warmDictation").length).toBe(1);
  });

  test("tap again while starting cancels, and the mic that arrives late goes straight back", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await flush();
    expect(phase()).toBe("starting");
    startDictation(target(el), "button");
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    expect(c.caps[0]!.released).toBe(true);
    expect(calls("transcribeDictation").length).toBe(0);
    expect(calls("warmDictation").length).toBe(0);
  });

  test("tap again while transcribing is ignored: nothing is cancelled", async () => {
    const el = field();
    await startRecording(el);
    await stopAndTranscribe();
    startDictation(target(el), "button");
    tapDictation("keys");
    expect(phase()).toBe("transcribing");
    expect(calls("cancelDictationTranscribe").length).toBe(0);
    expect(c.transcribes.length).toBe(1);
  });

  test("a press on another field while one records is ignored: one capture, one target", async () => {
    const a = field();
    const b = field();
    startDictation(target(a), "button");
    startDictation(target(b), "button");
    await flush();
    expect(calls("startCapture").length).toBe(1);
    expect(getDictationSnapshot().recording.targetEl).toBe(asEl(a));
  });
});

describe("7.2 the 0.5 s tap versus hold rule", () => {
  test("released at exactly 0.5 s while recording: a hold, stops and transcribes", async () => {
    const el = field();
    startDictation(target(el), "keys");
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(DICTATION_LIMITS.holdMs);
    releaseDictation();
    expect(phase()).toBe("transcribing");
    expect(c.caps[0]!.released).toBe(true);
    c.transcribes[0]!.resolve(said("ok"));
    await flush();
    expect(el.value).toBe("ok");
  });

  test("released at 499 ms: a tap, keeps recording until the next tap", async () => {
    const el = field();
    startDictation(target(el), "button");
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(DICTATION_LIMITS.holdMs - 1);
    releaseDictation();
    await c.clock.advance(5000);
    expect(phase()).toBe("recording");
    expect(c.caps[0]!.released).toBe(false);
    stopDictation();
    expect(phase()).toBe("transcribing");
  });

  test("the hold is measured from the press, not from the first audio", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await c.clock.advance(400); // the permission prompt is up
    gate.resolve();
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(150); // 550 ms since the press, only 150 ms of audio
    releaseDictation();
    expect(phase()).toBe("transcribing");
  });

  test("a hold released while still starting cancels; a tap release while starting keeps going", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await c.clock.advance(600);
    releaseDictation();
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    expect(c.caps[0]!.released).toBe(true);
    expect(calls("transcribeDictation").length).toBe(0);

    c.captureGate.current = null;
    startDictation(target(el), "button");
    await flush();
    await c.clock.advance(100);
    releaseDictation();
    c.caps[1]!.hear();
    await c.clock.advance(1000);
    expect(phase()).toBe("recording");
  });

  test("a release is acted on only once: a second release, or a release with nothing running, does nothing", async () => {
    releaseDictation();
    expect(phase()).toBe("idle");
    const el = field();
    await startRecording(el, { holdMs: 100 });
    releaseDictation();
    releaseDictation();
    await c.clock.advance(2000);
    expect(phase()).toBe("recording");
  });

  test("a release while transcribing never cancels it", async () => {
    const el = field();
    await startRecording(el, { holdMs: 700 });
    await stopAndTranscribe();
    releaseDictation();
    expect(phase()).toBe("transcribing");
    expect(calls("cancelDictationTranscribe").length).toBe(0);
  });
});

describe("7.2 Escape cancels", () => {
  test("while starting: the late mic goes back and nothing is requested", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await flush();
    cancelDictation("escape");
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    expect(c.caps[0]!.released).toBe(true);
    expect(c.captureOptions[0]!.signal!.aborted).toBe(true);
    expect(calls("transcribeDictation").length).toBe(0);
  });

  test("while recording: released without a stop(), nothing inserted, nothing transcribed, no notice", async () => {
    const el = field("keep");
    const cap = await startRecording(el, { holdMs: 600 });
    cancelDictation("escape");
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(cap.stopCalls).toBe(0);
    expect(cap.cancelCalls).toBeGreaterThan(0);
    expect(calls("transcribeDictation").length).toBe(0);
    expect(el.value).toBe("keep");
    expect(notices().length).toBe(0);
  });

  test("while transcribing: the request is cancelled by its id and a late answer is never inserted", async () => {
    const el = field("keep");
    await startRecording(el, { holdMs: 600 });
    const d = await stopAndTranscribe();
    cancelDictation("escape");
    expect(phase()).toBe("idle");
    expect(calls("cancelDictationTranscribe").map((x) => x.args[0])).toEqual(["req-1"]);
    d.resolve(said("too late"));
    await flush();
    expect(el.value).toBe("keep");
    expect(notices().length).toBe(0);
  });

  test("with nothing running it does nothing", () => {
    cancelDictation("escape");
    expect(notices().length).toBe(0);
    expect(phase()).toBe("idle");
  });

  test("closed says why in a notice; escape and a tap do not", async () => {
    const el = field();
    await startRecording(el);
    cancelDictation("closed");
    expect(heardNotice("field was closed")).toBe(true);
  });
});

describe("7.2 the window loses focus", () => {
  test("during a hold: starting cancels, recording stops and transcribes, transcribing continues", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "keys");
    await c.clock.advance(700);
    notifyWindowBlur();
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    expect(c.caps[0]!.released).toBe(true);

    c.captureGate.current = null;
    startDictation(target(el), "keys");
    await flush();
    c.caps[1]!.hear();
    await c.clock.advance(800);
    notifyWindowBlur();
    expect(phase()).toBe("transcribing");
    notifyWindowBlur();
    expect(phase()).toBe("transcribing");
    expect(calls("cancelDictationTranscribe").length).toBe(0);
    c.transcribes[0]!.resolve(said("a"));
    await flush();
    expect(el.value).toBe("a");
  });

  test("in tap mode: starting, recording and transcribing all continue", async () => {
    const el = field();
    startDictation(target(el), "keys");
    await flush();
    await c.clock.advance(100);
    releaseDictation(); // a tap
    notifyWindowBlur();
    expect(phase()).toBe("starting");
    c.caps[0]!.hear();
    await c.clock.advance(2000);
    notifyWindowBlur();
    expect(phase()).toBe("recording");
    expect(c.caps[0]!.released).toBe(false);
    stopDictation();
    notifyWindowBlur();
    expect(phase()).toBe("transcribing");
  });
});

describe("7.2 the field or its task goes away", () => {
  test("a task switch while starting cancels", async () => {
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el, { taskId: "t1" }), "button");
    await flush();
    off();
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    expect(c.caps[0]!.released).toBe(true);
    expect(notices().length).toBe(0);
  });

  test("a task switch while recording stops and transcribes, then continues through 7.4", async () => {
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    expect(c.caps[0]!.stopCalls).toBe(1);
    expect(c.caps[0]!.released).toBe(true);
  });

  test("a task switch while transcribing carries on", async () => {
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    await stopAndTranscribe();
    off();
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    expect(calls("cancelDictationTranscribe").length).toBe(0);
  });

  test("any other field disappearing: starting is silent, recording and transcribing cancel with a notice", async () => {
    // starting
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const e1 = field();
    startDictation(target(e1), "button");
    e1.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(notices().length).toBe(0);
    gate.resolve();
    await flush();
    c.captureGate.current = null;

    // recording
    const e2 = field();
    const cap = await startRecording(e2);
    releaseDictation();
    e2.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(cap.stopCalls).toBe(0);
    expect(calls("transcribeDictation").length).toBe(0);
    expect(heardNotice("field was closed")).toBe(true);

    // transcribing
    __resetDictationStoreForTests();
    const e3 = field();
    await startRecording(e3);
    await stopAndTranscribe();
    e3.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(calls("cancelDictationTranscribe").length).toBe(1);
    expect(heardNotice("field was closed")).toBe(true);
  });

  test("a field with a registered sink (New Task panel collapsed) delivers through it: starting cancels, recording and transcribing continue", async () => {
    const got: string[] = [];
    registerSink("new-task", (t) => got.push(t));

    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const e0 = field();
    startDictation(target(e0, { sinkId: "new-task" }), "button");
    e0.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    c.captureGate.current = null;

    const e1 = field();
    await startRecording(e1, { extra: { sinkId: "new-task" } });
    releaseDictation();
    e1.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    c.transcribes[0]!.resolve(said("saved prompt"));
    await flush();
    expect(got).toEqual(["saved prompt"]);

    // collapsed while transcribing
    const e2 = field();
    await startRecording(e2, { extra: { sinkId: "new-task" } });
    await stopAndTranscribe();
    e2.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    c.transcribes[1]!.resolve(said("second"));
    await flush();
    expect(got).toEqual(["saved prompt", "second"]);
    expect(notices().length).toBe(0);
  });

  test("a sink id that nobody registered counts as no sink: the field vanishing cancels with a notice", async () => {
    const el = field();
    await startRecording(el, { extra: { sinkId: "nobody" } });
    el.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(heardNotice("field was closed")).toBe(true);
  });

  test("a sink removed before the text lands falls to the 'closed' Copy notice", async () => {
    const off = registerSink("s", () => undefined);
    const el = field();
    await startRecording(el, { extra: { sinkId: "s" } });
    await stopAndTranscribe();
    el.isConnected = false;
    off();
    c.transcribes[0]!.resolve(said("words"));
    await flush();
    const n = notices().find((x) => x.action?.type === "copy");
    expect(n?.action?.text).toBe("words");
    expect(phase()).toBe("idle");
  });
});

describe("7.2 the ten-minute limit", () => {
  test("the clock sees 600 s: stop and transcribe with a notice", async () => {
    const el = field();
    await startRecording(el);
    releaseDictation();
    c.caps[0]!.secs = DICTATION_LIMITS.maxSeconds;
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    expect(c.caps[0]!.released).toBe(true);
    expect(heardNotice("10-minute")).toBe(true);
    c.transcribes[0]!.resolve(said("x"));
    await flush();
    expect(el.value).toBe("x");
  });

  test("the capture's own limit event does the same, at once", async () => {
    const el = field();
    await startRecording(el);
    releaseDictation();
    c.caps[0]!.hitLimit();
    expect(phase()).toBe("transcribing");
    expect(heardNotice("10-minute")).toBe(true);
    expect(calls("transcribeDictation").length).toBe(1);
  });

  test("just under the limit keeps recording", async () => {
    const el = field();
    await startRecording(el);
    releaseDictation();
    c.caps[0]!.secs = DICTATION_LIMITS.maxSeconds - 1;
    await c.clock.advance(300);
    expect(phase()).toBe("recording");
    expect(notices().length).toBe(0);
  });

  test("the whole seconds recorded are published to the store on every tick", async () => {
    const el = field();
    await startRecording(el);
    releaseDictation();
    c.caps[0]!.secs = 3.9;
    await c.clock.advance(300);
    expect(getDictationSnapshot().recording.seconds).toBe(3);
    c.caps[0]!.secs = 541.2;
    await c.clock.advance(300);
    expect(getDictationSnapshot().recording.seconds).toBe(541);
  });
});

describe("7.2 the microphone goes away", () => {
  test("recording: stops and transcribes what was heard, with a notice", async () => {
    const el = field();
    await startRecording(el);
    releaseDictation();
    c.caps[0]!.unplug();
    expect(phase()).toBe("transcribing");
    expect(c.caps[0]!.released).toBe(true);
    expect(heardNotice("disconnected")).toBe(true);
    c.transcribes[0]!.resolve(said("heard"));
    await flush();
    expect(el.value).toBe("heard");
  });

  test("starting: cancels with a notice", async () => {
    const el = field();
    startDictation(target(el), "button");
    await flush(); // the mic is open, no audio yet
    c.caps[0]!.unplug();
    expect(phase()).toBe("idle");
    expect(c.caps[0]!.released).toBe(true);
    expect(heardNotice("disconnected")).toBe(true);
  });

  test("transcribing: nothing to do, the listeners were already dropped", async () => {
    const el = field();
    await startRecording(el);
    const cap = c.caps[0]!;
    await stopAndTranscribe();
    expect(cap.listenerCount()).toBe(0);
    cap.unplug();
    expect(phase()).toBe("transcribing");
    expect(notices().length).toBe(0);
  });

  test("a recording with no audio at all after 10 s gives up, releases the mic and says so", async () => {
    const el = field();
    startDictation(target(el), "button");
    await flush();
    releaseDictation();
    await c.clock.advance(10_500);
    expect(phase()).toBe("idle");
    expect(c.caps[0]!.released).toBe(true);
    expect(noticeTexts()).toContain("Couldn't start dictation.");
  });

  test("the timer starts when audio arrives, not before", async () => {
    const el = field();
    startDictation(target(el), "button");
    await flush();
    releaseDictation();
    await c.clock.advance(3000);
    expect(phase()).toBe("starting");
    expect(getDictationSnapshot().recording.seconds).toBe(0);
    c.caps[0]!.hear();
    expect(phase()).toBe("recording");
  });
});

describe("7.2 the helper fails", () => {
  test("a warm-up that fails does not stop the recording", async () => {
    c.warmImpl.current = async () => {
      throw new Error("helper down");
    };
    const el = field();
    await startRecording(el);
    releaseDictation();
    await c.clock.advance(61_000);
    expect(phase()).toBe("recording");
    expect(calls("warmDictation").length).toBeGreaterThanOrEqual(2);
    expect(notices().length).toBe(0);
  });

  test("a failed transcription keeps the audio behind Try again, and the retry sends the same audio under a new id", async () => {
    const el = field();
    await startRecording(el);
    const first = await stopAndTranscribe();
    first.reject(err("helper-crashed", { status: 502 }));
    await flush();
    expect(phase()).toBe("idle");
    expect(c.caps[0]!.released).toBe(true);
    const n = retryNotice()!;
    expect(n).toBeTruthy();
    expect(n.tone).toBe("error");
    expect(n.ttlMs).toBeUndefined();
    expect(getDictationSnapshot().recording.error).toBe("helper-crashed");
    const firstBody = decodeDictationBody(calls("transcribeDictation")[0]!.args[0] as Uint8Array)!;

    runNoticeAction(n);
    expect(phase()).toBe("transcribing");
    expect(notices().find((x) => x.id === n.id)).toBeUndefined();
    await flush();
    expect(calls("transcribeDictation").length).toBe(2);
    const secondBody = decodeDictationBody(calls("transcribeDictation")[1]!.args[0] as Uint8Array)!;
    expect(Array.from(secondBody.pcm)).toEqual(Array.from(firstBody.pcm));
    expect(secondBody.meta.requestId).not.toBe(firstBody.meta.requestId);
    c.transcribes[1]!.resolve(said("again"));
    await flush();
    expect(el.value).toBe("again");
    expect(getDictationSnapshot().recording.error).toBeNull();
  });

  test("a retry that fails again offers Try again once more", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("timeout"));
    await flush();
    runNoticeAction(retryNotice()!);
    await flush();
    c.transcribes[1]!.reject(err("helper-crashed"));
    await flush();
    expect(notices().filter((n) => n.action?.type === "retry").length).toBe(1);
    expect(phase()).toBe("idle");
  });

  test("dismissing the notice drops the kept audio: a later retry does nothing", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("timeout"));
    await flush();
    dismissNotice(retryNotice()!.id);
    retryDictation();
    expect(phase()).toBe("idle");
    expect(calls("transcribeDictation").length).toBe(1);
    expect(getDictationSnapshot().recording.error).toBeNull();
  });

  test("a new recording drops the kept audio and its notice too", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    expect(retryNotice()).toBeTruthy();
    startDictation(target(el), "button");
    await flush();
    expect(retryNotice()).toBeUndefined();
    retryDictation();
    expect(phase()).toBe("starting");
  });

  test("a retry while another recording runs is a no-op", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    const n = retryNotice()!;
    // A second session starts straight away; its start drops the retry.
    startDictation(target(el), "button");
    runNoticeAction(n);
    expect(phase()).toBe("starting");
    expect(calls("transcribeDictation").length).toBe(1);
  });

  test("a transcribe that never answers is aborted at the deadline (45 s plus the audio) and offers Try again", async () => {
    const el = field();
    await startRecording(el);
    await stopAndTranscribe();
    await c.clock.advance(45_000);
    expect(phase()).toBe("transcribing");
    await c.clock.advance(2000); // 1 s of audio adds a second
    expect(phase()).toBe("idle");
    expect(calls("cancelDictationTranscribe").length).toBe(1);
    expect(retryNotice()).toBeTruthy();
    expect(getDictationSnapshot().recording.error).toBe("timeout");
  });

  test("a server-side cancelled keeps the audio for Try again, and our own abort stays silent", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("cancelled", { status: 499 }));
    await flush();
    expect(noticeTexts()).toContain("Couldn't transcribe that recording.");
    runNoticeAction(retryNotice()!);
    await flush();
    expect(calls("transcribeDictation").length).toBe(2);
    cancelDictation("escape");
    await flush();
    expect(notices().length).toBe(0);
  });

  test("a bare AbortError from the client with the session current and no timeout is silent", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    await flush();
    expect(phase()).toBe("idle");
    expect(notices().length).toBe(0);
  });

  const codeTable: Array<[string, string, boolean]> = [
    ["helper-missing", "Dictation isn't included in this build.", false],
    ["too-long", "That recording is too long to transcribe.", false],
    ["bad-request", "Couldn't transcribe that recording.", false],
    ["busy", "Dictation is busy with another recording.", true],
    ["network", "Couldn't transcribe that recording.", true],
    ["internal", "Couldn't transcribe that recording.", true],
    ["helper-crashed", "Couldn't transcribe that recording.", true],
  ];
  for (const [code, text, retries] of codeTable) {
    test(`failure code ${code}: "${text}"${retries ? " with Try again" : " without it"}`, async () => {
      const el = field();
      await startRecording(el);
      (await stopAndTranscribe()).reject(err(code));
      await flush();
      expect(noticeTexts()).toContain(text);
      expect(retryNotice() !== undefined).toBe(retries);
      expect(phase()).toBe("idle");
      expect(c.caps[0]!.released).toBe(true);
    });
  }

  test("an error with no code at all is an internal failure with Try again", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(new Error("socket hang up"));
    await flush();
    expect(retryNotice()).toBeTruthy();
    expect(getDictationSnapshot().recording.error).toBe("internal");
  });

  test("model-missing or model-mismatch at transcribe: setup is requested, the status reloaded, the audio kept", async () => {
    for (const code of ["model-missing", "model-mismatch"]) {
      __resetDictationStoreForTests();
      const el = field();
      await startRecording(el);
      const before = calls("getDictation").length;
      (await stopAndTranscribe()).reject(err(code));
      await flush();
      expect(getDictationSnapshot().setupRequested).toBe(true);
      expect(calls("getDictation").length).toBeGreaterThan(before);
      expect(retryNotice()).toBeTruthy();
      expect(noticeTexts()).toContain("The speech model needs to be downloaded again.");
      dismissNotice(retryNotice()!.id);
    }
  });
});

describe("7.2 a message sent meanwhile", () => {
  test("the text lands in the now-empty box", async () => {
    const el = focused("send me");
    await startRecording(el);
    await stopAndTranscribe();
    el.value = "";
    el.selectionStart = el.selectionEnd = 0;
    c.transcribes[0]!.resolve(said("next"));
    await flush();
    expect(el.value).toBe("next");
  });
});

describe("7.2 nothing heard", () => {
  test("noSpeech: a notice, nothing inserted, mic already released", async () => {
    const el = field("keep");
    await startRecording(el);
    (await stopAndTranscribe()).resolve({ text: "", language: "en", noSpeech: true });
    await flush();
    expect(el.value).toBe("keep");
    expect(noticeTexts()).toContain("No speech heard.");
    expect(c.caps[0]!.released).toBe(true);
    expect(phase()).toBe("idle");
  });

  test("whitespace-only text is the same as no speech", async () => {
    const el = field("keep");
    await startRecording(el);
    (await stopAndTranscribe()).resolve(said("  \n "));
    await flush();
    expect(el.value).toBe("keep");
    expect(noticeTexts()).toContain("No speech heard.");
  });

  test("an empty recording never reaches the server", async () => {
    const el = field();
    startDictation(target(el), "button");
    await flush();
    c.caps[0]!.pcm = new Int16Array(0);
    c.caps[0]!.hear();
    await c.clock.advance(700);
    releaseDictation();
    expect(calls("transcribeDictation").length).toBe(0);
    expect(noticeTexts()).toContain("No speech heard.");
    expect(phase()).toBe("idle");
  });

  test("a transcript that cannot go into the field (maxLength) says it was cut", async () => {
    const el = focused("aaaa");
    el.maxLength = 6;
    await startRecording(el);
    (await stopAndTranscribe()).resolve(said("bbbbbbbb"));
    await flush();
    expect(el.value.length).toBe(6);
    expect(noticeTexts()).toContain("Dictation was cut at this field's length limit.");
  });
});

// ---------------------------------------------------------------- 7.3

describe("7.3 the first click, by state", () => {
  test("helper missing: the notice, the mic never opened", async () => {
    c.status.current = READY({ helper: "missing" });
    startDictation(target(field()), "button");
    await flush();
    expect(noticeTexts()).toEqual(["Dictation isn't included in this build."]);
    expect(calls("startCapture").length).toBe(0);
    expect(phase()).toBe("idle");
  });

  for (const state of ["absent", "partial", "downloading", "verifying"] as const) {
    test(`model ${state}: the setup panel is requested, nothing downloads, the mic is never opened`, async () => {
      c.status.current = READY({}, [
        { id: "turbo", state, receivedBytes: 5 },
        { id: "small", state: "ready", receivedBytes: 1 }, // another model being ready does not count
      ]);
      startDictation(target(field()), "button");
      await flush();
      expect(getDictationSnapshot().setupRequested).toBe(true);
      expect(calls("startCapture").length).toBe(0);
      expect(calls("startDictationModelDownload").length).toBe(0);
      expect(calls("warmDictation").length).toBe(0);
      expect(phase()).toBe("idle");
      expect(notices().length).toBe(0);
    });
  }

  test("the chosen model is the one that counts: small chosen and ready records", async () => {
    c.status.current = READY({ settings: { enabled: true, model: "small", language: "auto", words: [] } }, [
      { id: "turbo", state: "absent", receivedBytes: 0 },
      { id: "small", state: "ready", receivedBytes: 190085487 },
    ]);
    startDictation(target(field()), "button");
    await flush();
    expect(calls("startCapture").length).toBe(1);
  });

  test("ready and not yet asked: stays 'starting' while the macOS prompt is up, then records and warms the model", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    startDictation(target(field()), "button");
    await flush();
    expect(phase()).toBe("starting");
    expect(calls("warmDictation").length).toBe(0);
    gate.resolve();
    await flush();
    expect(calls("warmDictation").length).toBe(1);
    c.caps[0]!.hear();
    expect(phase()).toBe("recording");
  });

  test("ready and allowed: records, warms at start and every 60 s while recording", async () => {
    const el = field();
    await startRecording(el);
    releaseDictation();
    expect(calls("warmDictation").length).toBe(1);
    await c.clock.advance(61_000);
    expect(calls("warmDictation").length).toBe(2);
    await c.clock.advance(60_000);
    expect(calls("warmDictation").length).toBe(3);
  });

  const refusals: Array<[string, string, NoticeActionType | null]> = [
    ["NotAllowedError", "Agetor can't use the microphone. Allow it in System Settings, then try again.", "open-mic-settings"],
    ["SecurityError", "Agetor can't use the microphone. Allow it in System Settings, then try again.", "open-mic-settings"],
    ["NotFoundError", "No microphone found. Connect one and try again.", null],
    ["OverconstrainedError", "No microphone found. Connect one and try again.", null],
    ["NotReadableError", "The microphone is in use by another app.", null],
    ["AbortError", "The microphone is in use by another app.", null],
    ["SomethingStrange", "Couldn't start dictation.", null],
  ];
  for (const [name, text, action] of refusals) {
    test(`getUserMedia ${name}: "${text}"${action ? " with a Settings button" : ""}`, async () => {
      c.captureError.current = Object.assign(new Error(name), { name });
      startDictation(target(field()), "button");
      await flush();
      expect(phase()).toBe("idle");
      expect(notices().length).toBe(1);
      const n = notices()[0]!;
      expect(n.text).toBe(text);
      expect(n.tone).toBe("error");
      expect(n.action?.type ?? null).toBe(action);
      expect(calls("transcribeDictation").length).toBe(0);
      expect(calls("warmDictation").length).toBe(0);
    });
  }

  test("an insecure window or no AudioWorklet (a CaptureError 'unsupported') is told apart from a refusal", async () => {
    c.captureError.current = new CaptureError("unsupported");
    startDictation(target(field()), "button");
    await flush();
    expect(noticeTexts()).toEqual(["Dictation can't record audio in this window."]);
    expect(notices()[0]!.action).toBeUndefined();
  });

  test("the denied notice's button opens System Settings and closes the notice", async () => {
    c.captureError.current = { name: "NotAllowedError" };
    startDictation(target(field()), "button");
    await flush();
    const n = notices()[0]!;
    runNoticeAction(n);
    expect(calls("openMicrophoneSettings").length).toBe(1);
    expect(notices().length).toBe(0);
  });

  test("status not loaded yet: it is loaded first and the press goes on", async () => {
    startDictation(target(field()), "button");
    expect(getDictationSnapshot().status).toBeNull();
    await flush();
    expect(calls("getDictation").length).toBe(1);
    expect(calls("startCapture").length).toBe(1);
  });

  test("status failed: 'Couldn't start dictation', nothing recorded, the status stays unknown, and a later press tries again", async () => {
    c.status.current = "fail";
    startDictation(target(field()), "button");
    await flush();
    expect(noticeTexts()).toEqual(["Couldn't start dictation."]);
    expect(calls("startCapture").length).toBe(0);
    expect(getDictationSnapshot().status).toBeNull();
    expect(phase()).toBe("idle");

    c.status.current = READY();
    startDictation(target(field()), "button");
    await flush();
    expect(calls("getDictation").length).toBe(2);
    expect(calls("startCapture").length).toBe(1);
  });

  test("dictation switched off in Settings: a press does nothing at all", async () => {
    c.status.current = READY({ settings: { enabled: false, model: "turbo", language: "auto", words: [] } });
    await ensureStatus();
    startDictation(target(field()), "button");
    await flush();
    expect(calls("startCapture").length).toBe(0);
    expect(phase()).toBe("idle");
    expect(notices().length).toBe(0);
  });
});

// ---------------------------------------------------------------- the request

describe("the request the audio goes out in", () => {
  const body = (i = 0) => decodeDictationBody(calls("transcribeDictation")[i]!.args[0] as Uint8Array)!;

  test("carries the request id, the audio and the project words", async () => {
    const el = field();
    const cap = await startRecording(el, { extra: { projectWords: ["agetor", "main"] } });
    cap.pcm = Int16Array.from([1, -2, 3]);
    await stopAndTranscribe();
    const b = body();
    expect(b.meta.requestId).toBe("req-1");
    expect(b.meta.projectWords).toEqual(["agetor", "main"]);
    expect(b.meta.languageHint).toBeNull();
    expect(Array.from(new Int16Array(b.pcm.buffer, b.pcm.byteOffset, 3))).toEqual([1, -2, 3]);
  });

  test("a language fixed in Settings is the hint, and detect is never sent", async () => {
    c.status.current = READY({ settings: { enabled: true, model: "turbo", language: "de", words: [] } });
    const el = field();
    const cap = await startRecording(el);
    releaseDictation();
    cap.secs = 12;
    await c.clock.advance(1000);
    expect(calls("detectDictationLanguage").length).toBe(0);
    await stopAndTranscribe();
    expect(body().meta.languageHint).toBe("de");
  });

  test("on auto, detect fires once at 10 s on the first 10 s, and its answer is the hint", async () => {
    const el = field();
    const cap = await startRecording(el);
    releaseDictation();
    cap.secs = 9.9;
    await c.clock.advance(500);
    expect(calls("detectDictationLanguage").length).toBe(0);
    cap.secs = 10.2;
    await c.clock.advance(500);
    await c.clock.advance(5000);
    expect(calls("detectDictationLanguage").length).toBe(1);
    expect(cap.snapshots).toEqual([DICTATION_LIMITS.earlyDetectSeconds]);
    const sent = decodeDictationBody(calls("detectDictationLanguage")[0]!.args[0] as Uint8Array)!;
    expect(sent.meta.languageHint).toBeNull();
    expect(sent.meta.projectWords).toEqual([]);
    expect(sent.pcm.length).toBe(10 * 16000 * 2);
    await stopAndTranscribe();
    expect(body().meta.languageHint).toBe("pt");
  });

  test("a failed, null or unknown detect answer is no hint and no notice", async () => {
    for (const answer of [
      async () => {
        throw new Error("nope");
      },
      async () => ({ language: null }),
      async () => ({ language: "zz" }),
      async () => ({ language: "auto" }),
    ]) {
      __resetDictationStoreForTests();
      c.transcribes.length = 0;
      c.calls.length = 0;
      c.detectImpl.current = answer;
      const el = field();
      const cap = await startRecording(el);
      releaseDictation();
      cap.secs = 11;
      await c.clock.advance(1000);
      await stopAndTranscribe();
      expect(body().meta.languageHint).toBeNull();
      expect(notices().length).toBe(0);
      cancelDictation("escape");
    }
  });

  test("the retry keeps the hint the first attempt had", async () => {
    const el = field();
    const cap = await startRecording(el);
    releaseDictation();
    cap.secs = 11;
    await c.clock.advance(1000);
    (await stopAndTranscribe()).reject(err("timeout"));
    await flush();
    runNoticeAction(retryNotice()!);
    await flush();
    expect(body(0).meta.languageHint).toBe("pt");
    expect(body(1).meta.languageHint).toBe("pt");
  });
});

// ---------------------------------------------------------------- stale answers

describe("stale-response protection", () => {
  test("a response for a request cancelled with Escape is dropped, and the next recording is untouched", async () => {
    c.rejectOnAbort.current = false; // the server answers the old request anyway
    const el = focused("");
    await startRecording(el, { holdMs: 600 });
    const old = await stopAndTranscribe();
    cancelDictation("escape");
    expect(calls("cancelDictationTranscribe").map((x) => x.args[0])).toEqual(["req-1"]);

    const cap2 = await startRecording(el, { holdMs: 100 });
    expect(phase()).toBe("recording");
    old.resolve(said("from the old request"));
    await flush();
    expect(el.value).toBe("");
    expect(phase()).toBe("recording");
    expect(cap2.released).toBe(false);
    expect(notices().length).toBe(0);
  });

  test("an old request's failure after the session was cancelled makes no notice and no retry slot", async () => {
    c.rejectOnAbort.current = false;
    const el = field();
    await startRecording(el, { holdMs: 600 });
    const old = await stopAndTranscribe();
    cancelDictation("escape");
    old.reject(err("helper-crashed"));
    await flush();
    expect(notices().length).toBe(0);
    expect(retryNotice()).toBeUndefined();
  });

  test("the answer of the first attempt is dropped once a retry is running", async () => {
    c.rejectOnAbort.current = false;
    const el = focused("");
    await startRecording(el);
    const first = await stopAndTranscribe();
    first.reject(err("timeout"));
    await flush();
    runNoticeAction(retryNotice()!);
    await flush();
    expect(c.transcribes.length).toBe(2);
    first.resolve(said("stale")); // already settled: nothing happens
    c.transcribes[1]!.resolve(said("fresh"));
    await flush();
    expect(el.value).toBe("fresh");
  });

  test("a mic that arrives after Escape is released, not adopted", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await flush();
    cancelDictation("escape");
    // A fresh press starts a new session before the first mic has arrived.
    c.captureGate.current = null;
    startDictation(target(el), "button");
    await flush();
    gate.resolve();
    await flush();
    // The second press opened its mic first (no gate); the first mic arrived after.
    expect(c.caps.length).toBe(2);
    expect(c.caps[0]!.released).toBe(false);
    expect(c.caps[1]!.released).toBe(true);
    expect(c.caps[1]!.cancelCalls).toBeGreaterThan(0);
    expect(phase()).toBe("starting");
  });
});

// ---------------------------------------------------------------- 7.4

describe("7.4 delivering to a task", () => {
  interface Sink {
    log: string[];
    sink: TaskSink;
  }
  const makeSink = (): Sink => {
    const log: string[] = [];
    return {
      log,
      sink: {
        append: (t) => log.push(`append:${t}`),
        adopt: (task: Task, t) => log.push(`adopt:${task.id}:${t}`),
      },
    };
  };
  const task = (over: Record<string, unknown> = {}): Task => ({ id: "t1", title: "Fix login", ...over }) as unknown as Task;

  test("rule 1: the original field is on the page and still shows its task: inserted at its caret, no sink, no server", async () => {
    const s = makeSink();
    registerTaskSink("t1", s.sink);
    const el = focused("a");
    await startRecording(el, { extra: { taskId: "t1" } });
    await stopAndTranscribe();
    c.transcribes[0]!.resolve(said("b"));
    await flush();
    expect(el.value).toBe("a b");
    expect(s.log).toEqual([]);
    expect(calls("appendTaskDraft").length).toBe(0);
  });

  test("rule 1 holds after a switch away and back before the text arrives", async () => {
    const s = makeSink();
    const off = registerTaskSink("t1", s.sink);
    const el = focused("a");
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    registerTaskSink("t1", s.sink);
    c.transcribes[0]!.resolve(said("hello"));
    await flush();
    expect(el.value).toBe("a hello");
    expect(s.log).toEqual([]);
  });

  test("rule 2: the field element is gone but the run panel shows the task: sink.append", async () => {
    const s = makeSink();
    registerTaskSink("t1", s.sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    el.isConnected = false; // the composer remounted
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    c.transcribes[0]!.resolve(said("hi"));
    await flush();
    expect(s.log).toEqual(["append:hi"]);
    expect(calls("appendTaskDraft").length).toBe(0);
  });

  test("rule 3: a task switch waits for the pending draft PUT, then POSTs the append, then says so", async () => {
    const s = makeSink();
    const off = registerTaskSink("t1", s.sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1", taskTitle: () => "Fix login" } });
    releaseDictation();
    off();
    const write = deferred<void>();
    trackDraftWrite("t1", write.promise);
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("spoken"));
    await flush();
    expect(calls("appendTaskDraft").length).toBe(0);
    write.resolve();
    await flush();
    expect(calls("appendTaskDraft").map((x) => x.args)).toEqual([["t1", "spoken"]]);
    expect(el.value).toBe("");
    expect(noticeTexts()).toContain("Dictation added to Fix login's draft");
    expect(notices().find((n) => n.text.startsWith("Dictation added"))?.tone).toBe("info");
  });

  test("rule 3: the append is ordered after EVERY write, including one started while it waited", async () => {
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    const w1 = deferred<void>();
    trackDraftWrite("t1", w1.promise);
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("x"));
    await flush();
    const w2 = deferred<void>();
    trackDraftWrite("t1", w2.promise);
    w1.resolve();
    await flush();
    expect(calls("appendTaskDraft").length).toBe(0);
    w2.resolve();
    await flush();
    expect(calls("appendTaskDraft").length).toBe(1);
  });

  test("rule 3: a write for ANOTHER task does not hold the append", async () => {
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    trackDraftWrite("t2", new Promise(() => undefined));
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("x"));
    await flush();
    expect(calls("appendTaskDraft").length).toBe(1);
  });

  test("rule 3: a write that fails still lets the append go", async () => {
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    const write = deferred<void>();
    trackDraftWrite("t1", write.promise);
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("z"));
    await flush();
    write.reject(new Error("PUT failed"));
    await flush();
    expect(calls("appendTaskDraft").length).toBe(1);
  });

  test("rule 3: a write that never settles holds the append for 10 s at most", async () => {
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    trackDraftWrite("t1", new Promise(() => undefined));
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("z"));
    await flush();
    await c.clock.advance(9_000);
    expect(calls("appendTaskDraft").length).toBe(0);
    await c.clock.advance(1_500);
    expect(calls("appendTaskDraft").length).toBe(1);
  });

  test("rule 3 then 2: the panel shows the task again while the append waited for the write: the sink takes it, the server is not asked", async () => {
    const s = makeSink();
    const off = registerTaskSink("t1", s.sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    el.isConnected = false;
    const write = deferred<void>();
    trackDraftWrite("t1", write.promise);
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("back"));
    await flush();
    registerTaskSink("t1", s.sink);
    write.resolve();
    await flush();
    expect(s.log).toEqual(["append:back"]);
    expect(calls("appendTaskDraft").length).toBe(0);
  });

  test("rule 4: a sink that registers while the append is in flight adopts the server's draft", async () => {
    const s = makeSink();
    const off = registerTaskSink("t1", s.sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    const append = deferred<unknown>();
    c.appendImpl.current = () => append.promise;
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("late"));
    await flush();
    expect(calls("appendTaskDraft").length).toBe(1);
    registerTaskSink("t1", s.sink); // the panel opened the task meanwhile
    append.resolve(task({ draft: { text: "late", references: [] } }));
    await flush();
    expect(s.log).toEqual(["adopt:t1:late"]);
    expect(noticeTexts()).toContain("Dictation added to Fix login's draft");
  });

  test("rule 4: a sink that throws in adopt does not lose the notice", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const off = registerTaskSink("t1", makeSink().sink);
      const el = field();
      await startRecording(el, { extra: { taskId: "t1" } });
      releaseDictation();
      off();
      const append = deferred<unknown>();
      c.appendImpl.current = () => append.promise;
      await c.clock.advance(300);
      c.transcribes[0]!.resolve(said("late"));
      await flush();
      registerTaskSink("t1", {
        append: () => undefined,
        adopt: () => {
          throw new Error("boom");
        },
      });
      append.resolve(task());
      await flush();
      expect(noticeTexts()).toContain("Dictation added to Fix login's draft");
    } finally {
      warn.mockRestore();
    }
  });

  test("the notice uses the task's title from the server, else the one read at the start, else 'the task'", async () => {
    for (const [answer, title, expected] of [
      [task({ title: "From server" }), () => "From start", "From server"],
      [task({ title: "" }), () => "From start", "From start"],
      [task({ title: "" }), undefined, "the task"],
    ] as const) {
      __resetDictationStoreForTests();
      c.transcribes.length = 0;
      c.appendImpl.current = async () => answer;
      const el = field();
      const extra: Partial<DictationTarget> = { taskId: "t1", ...(title ? { taskTitle: title } : {}) };
      await startRecording(el, { extra });
      const d = await stopAndTranscribe();
      // No sink registered for t1: the text goes through the server.
      d.resolve(said("x"));
      await flush();
      expect(noticeTexts()).toContain(`Dictation added to ${expected}'s draft`);
    }
  });

  test("a task deleted meanwhile (404): a notice with a Copy button carrying the text", async () => {
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    c.appendImpl.current = async () => {
      throw Object.assign(new Error("gone"), { status: 404 });
    };
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("lost words"));
    await flush();
    const n = notices().find((x) => x.action?.type === "copy")!;
    expect(n.text).toBe("That task no longer exists. The dictated text is ready to copy.");
    expect(n.action!.text).toBe("lost words");
    expect(n.action!.label).toBe("Copy");
    expect(n.tone).toBe("error");
  });

  test("any other append failure: a different notice, still with Copy", async () => {
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    off();
    c.appendImpl.current = async () => {
      throw Object.assign(new Error("server down"), { status: 500 });
    };
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("words"));
    await flush();
    const n = notices().find((x) => x.action?.type === "copy")!;
    expect(n.text).toBe("Couldn't add the dictation to the task's draft. The text is ready to copy.");
    expect(n.action!.text).toBe("words");
  });

  test("without a registered task sink the text still goes through the server, even if the user never left", async () => {
    const el = focused("");
    await startRecording(el, { extra: { taskId: "t9", taskTitle: () => "Task nine" } });
    await stopAndTranscribe();
    c.appendImpl.current = async () => task({ id: "t9", title: "Task nine" });
    c.transcribes[0]!.resolve(said("hi"));
    await flush();
    expect(calls("appendTaskDraft").map((x) => x.args)).toEqual([["t9", "hi"]]);
    expect(el.value).toBe("");
  });

  test("the title of a task is read when recording starts, so a later change of the panel cannot swap it", async () => {
    let title = "First";
    const off = registerTaskSink("t1", makeSink().sink);
    const el = field();
    await startRecording(el, { extra: { taskId: "t1", taskTitle: () => title } });
    releaseDictation();
    off();
    title = "Second";
    c.appendImpl.current = async () => task({ title: "" });
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("x"));
    await flush();
    expect(noticeTexts()).toContain("Dictation added to First's draft");
  });

  test("a throwing taskTitle does not break the start", async () => {
    const el = field();
    startDictation(
      target(el, {
        taskId: "t1",
        taskTitle: () => {
          throw new Error("boom");
        },
      }),
      "button",
    );
    await flush();
    expect(phase()).toBe("starting");
  });

  test("a task-less field that closes between the answer and the insert gets a Copy notice, not a lost transcript", async () => {
    const el = field();
    await startRecording(el);
    await stopAndTranscribe();
    el.isConnected = false;
    c.transcribes[0]!.resolve(said("last words"));
    await flush();
    const n = notices().find((x) => x.action?.type === "copy");
    expect(n?.action?.text).toBe("last words");
  });
});

describe("sinks and write tracking", () => {
  test("a task sink registered twice: the newer one wins and the older one's disposer leaves it alone", () => {
    const log: string[] = [];
    const offOld = registerTaskSink("t1", { append: () => log.push("old"), adopt: () => undefined });
    registerTaskSink("t1", { append: () => log.push("new"), adopt: () => undefined });
    offOld();
    // The newer sink is still registered: a task field is dictatable.
    const el = field();
    startDictation(target(el, { taskId: "t1" }), "button");
    expect(isDictationActive()).toBe(true);
    cancelDictation("escape");
  });

  test("a field sink's disposer removes only its own", async () => {
    const got: string[] = [];
    const fn = (t: string) => got.push(`a:${t}`);
    const off = registerSink("s", fn);
    registerSink("s", (t) => got.push(`b:${t}`));
    off();
    const el = field();
    await startRecording(el, { extra: { sinkId: "s" } });
    releaseDictation();
    el.isConnected = false;
    await c.clock.advance(300);
    c.transcribes[0]!.resolve(said("x"));
    await flush();
    expect(got).toEqual(["b:x"]);
  });
});

// ---------------------------------------------------------------- state and robustness

describe("the store reflects the session", () => {
  test("phase, kind, target, task and via through starting, recording and transcribing", async () => {
    const el = field();
    startDictation(target(el, { kind: "title", taskId: "t1" }), "keys");
    expect(getDictationSnapshot().recording).toMatchObject({ phase: "starting", kind: "title", targetEl: asEl(el), taskId: "t1", via: "keys", seconds: 0 });
    await flush();
    c.caps[0]!.hear();
    expect(getDictationSnapshot().recording.phase).toBe("recording");
    expect(getDictationPhase()).toBe("recording");
    await c.clock.advance(100);
    releaseDictation();
    await c.clock.advance(300);
    stopDictation();
    expect(getDictationSnapshot().recording.phase).toBe("transcribing");
    cancelDictation("escape");
    expect(getDictationSnapshot().recording).toMatchObject({ phase: "idle", kind: null, targetEl: null, taskId: null, via: null, seconds: 0 });
  });

  test("the capture's level feeds the store's level channel only while the session is current, and clears at stop", async () => {
    const el = field();
    const cap = await startRecording(el);
    releaseDictation();
    cap.setLevel(0.7);
    expect(getDictationLevel()).toBeCloseTo(0.7);
    stopDictation();
    expect(getDictationLevel()).toBe(0);
    cap.setLevel(0.9); // listeners are gone
    expect(getDictationLevel()).toBe(0);
  });
});

describe("7.1 the mic is released on every exit, and the machine is free again", () => {
  test("stop, escape, unplug, limit, field gone, helper failure and a good answer all end idle with the capture released", async () => {
    const exits: Array<{ name: string; run: (el: FakeField) => Promise<void> }> = [
      { name: "stop", run: async () => stopAndTranscribe().then(() => undefined) },
      { name: "escape", run: async () => cancelDictation("escape") },
      { name: "unplug", run: async () => c.caps.at(-1)!.unplug() },
      { name: "limit", run: async () => c.caps.at(-1)!.hitLimit() },
      {
        name: "field gone",
        run: async (el) => {
          el.isConnected = false;
          await c.clock.advance(300);
        },
      },
      { name: "closed", run: async () => cancelDictation("closed") },
    ];
    for (const exit of exits) {
      const el = field();
      await startRecording(el);
      releaseDictation();
      await exit.run(el);
      expect(c.caps.at(-1)!.released).toBe(true);
      cancelDictation("escape");
      await flush();
      expect(phase()).toBe("idle");
      expect(isDictationActive()).toBe(false);
    }
    expect(c.caps.every((x) => x.released)).toBe(true);
  });

  test("one recording at a time: after any exit the next start works", async () => {
    const el = field();
    await startRecording(el);
    cancelDictation("escape");
    await startRecording(el);
    expect(phase()).toBe("recording");
    expect(c.caps.length).toBe(2);
  });

  test("an unexpected throw while starting ends the session and does not strand the machine", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      setCaptureFactory(async () => {
        const fc = new FakeCapture();
        c.caps.push(fc);
        fc.onEnded = () => {
          throw new Error("boom");
        };
        return fc;
      });
      startDictation(target(field()), "button");
      await flush();
      expect(phase()).toBe("idle");
      expect(isDictationActive()).toBe(false);
      expect(c.caps[0]!.released).toBe(true);
      expect(noticeTexts()).toContain("Couldn't start dictation.");

      setCaptureFactory(async () => {
        const fc = new FakeCapture();
        c.caps.push(fc);
        return fc;
      });
      startDictation(target(field()), "button");
      await flush();
      expect(c.caps.length).toBe(2);
      expect(phase()).toBe("starting");
    } finally {
      warn.mockRestore();
    }
  });

  test("an unexpected throw while transcribing ends the session with Try again and the mic released", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const el = field();
      await startRecording(el);
      __setControllerDepsForTests({
        now: c.clock.now,
        setTimeout: c.clock.setTimeout,
        clearTimeout: c.clock.clearTimeout,
        randomId: () => {
          throw new Error("boom");
        },
      });
      stopDictation();
      await flush();
      expect(phase()).toBe("idle");
      expect(isDictationActive()).toBe(false);
      expect(retryNotice()).toBeTruthy();
      expect(c.caps[0]!.released).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("__resetControllerForTests cancels what runs and forgets sinks, kept audio and injected deps", async () => {
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    expect(retryNotice()).toBeTruthy();
    startDictation(target(field()), "button");
    await flush();
    __resetControllerForTests();
    expect(isDictationActive()).toBe(false);
    expect(c.caps.at(-1)!.released).toBe(true);
    retryDictation();
    expect(isDictationActive()).toBe(false);
  });
});

describe("runNoticeAction", () => {
  test("a notice without an action does nothing", () => {
    runNoticeAction({ id: 1, text: "x", tone: "info" });
    expect(calls("openMicrophoneSettings").length).toBe(0);
  });

  test("Copy writes the carried text to the clipboard and closes the notice", () => {
    const written: string[] = [];
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(nav, "clipboard");
    Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (t: string) => void written.push(t) } });
    try {
      const n: DictationNotice = { id: 7, text: "x", tone: "error", action: { label: "Copy", type: "copy", text: "the words" } };
      runNoticeAction(n);
      expect(written).toEqual(["the words"]);
    } finally {
      if (had) Object.defineProperty(nav, "clipboard", had);
      else delete nav["clipboard"];
    }
  });

  test("Copy with no clipboard says it could not copy", () => {
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(nav, "clipboard");
    Object.defineProperty(nav, "clipboard", { configurable: true, value: undefined });
    try {
      runNoticeAction({ id: 7, text: "x", tone: "error", action: { label: "Copy", type: "copy", text: "t" } });
      expect(noticeTexts()).toContain("Couldn't copy the text.");
    } finally {
      if (had) Object.defineProperty(nav, "clipboard", had);
      else delete nav["clipboard"];
    }
  });
});
