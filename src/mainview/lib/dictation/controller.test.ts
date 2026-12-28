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
  finishDictationForSubmit,
  getDictationPhase,
  isDictationActive,
  isDictationCancellable,
  isDictationSessionTarget,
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
import { installDictationShortcut } from "./shortcut.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  dismissNotice,
  ensureStatus,
  getDictationLevel,
  getDictationSnapshot,
  pushNotice,
  refreshStatus,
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
  drainCalls = 0;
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
  mutedNow = false;
  muted(): boolean {
    return this.mutedNow;
  }
  mutedFns = new Set<(m: boolean) => void>();
  onMuteChange(fn: (m: boolean) => void): () => void {
    this.mutedFns.add(fn);
    return () => this.mutedFns.delete(fn);
  }
  setMuted(m: boolean): void {
    this.mutedNow = m;
    for (const f of [...this.mutedFns]) f(m);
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

/** A capture that can give slices of its audio, so the controller runs the live transcript for it. */
class LiveCapture extends FakeCapture {
  ranges: Array<[number, number]> = [];
  range(from: number, to: number): Int16Array {
    const total = Math.floor(this.secs * 16000);
    const a = Math.max(0, Math.min(total, from));
    const b = Math.max(a, Math.min(total, to));
    this.ranges.push([a, b]);
    return new Int16Array(b - a).fill(7);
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
  /** What the field primitives render: `data-dictation-kind`, and `data-dictation-task` for a task's composer. Deleting the kind is `dictate={null}`. */
  dataset: Record<string, string | undefined> = { dictationKind: "prose" };
  /** A `display: none` ancestor (a hidden tab): no layout box, and the computed display says so. */
  hiddenByCss = false;
  readonly doc: {
    activeElement: unknown;
    body: object;
    documentElement: object;
    defaultView: { getComputedStyle: (n: { hiddenByCss?: boolean }) => { display: string; visibility: string } };
    execCommand: (cmd: string, ui: boolean, text: string) => boolean;
  };
  constructor(value = "") {
    this.value = value;
    this.selectionStart = this.selectionEnd = value.length;
    this.doc = {
      activeElement: null,
      body: {},
      documentElement: {},
      defaultView: { getComputedStyle: (n) => ({ display: n.hiddenByCss ? "none" : "block", visibility: "visible" }) },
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
  getClientRects(): unknown[] {
    return this.hiddenByCss ? [] : [{}];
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
  /** The track is already muted when the capture opens. */
  captureMuted: { current: boolean };
  captureOptions: StartCaptureOptions[];
  appendImpl: { current: (id: string, text: string) => Promise<unknown> };
  detectImpl: { current: () => Promise<{ language: string | null }> };
  warmImpl: { current: () => Promise<void> };
  /** When false, an aborted transcribe stays pending, like a server that answers anyway. */
  rejectOnAbort: { current: boolean };
  /** The next captures can give slices of their audio (the live transcript runs for them). */
  live: { current: boolean };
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
    captureMuted: { current: false },
    captureOptions: [],
    appendImpl: { current: async () => ({ id: "t1", title: "Fix login" }) },
    detectImpl: { current: async () => ({ language: "pt" }) },
    warmImpl: { current: async () => undefined },
    rejectOnAbort: { current: true },
    live: { current: false },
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
    const fc = ctx.live.current ? new LiveCapture() : new FakeCapture();
    fc.mutedNow = ctx.captureMuted.current;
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

  test("dismissing another notice leaves the kept audio alone: Try again still sends it", async () => {
    const el = focused();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("timeout"));
    await flush();
    dismissNotice(pushNotice({ text: "something else", tone: "info" }));
    expect(getDictationSnapshot().recording.error).toBe("timeout");
    runNoticeAction(retryNotice()!);
    await flush();
    expect(c.transcribes).toHaveLength(2);
    c.transcribes[1]!.resolve(said("kept"));
    await flush();
    expect(el.value).toBe("kept");
  });

  // Rule pinned (R-M6, plan "until a new recording"): the kept audio goes when a NEW RECORDING begins, i.e. at its
  // first audio, not at the press. This replaces the old test that expected the drop at the press.
  test("a new recording drops the kept audio and its notice too, once it hears its first audio", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    expect(retryNotice()).toBeTruthy();
    startDictation(target(el), "button");
    await flush();
    expect(phase()).toBe("starting");
    expect(retryNotice()).toBeTruthy(); // the press alone has recorded nothing yet
    c.caps[1]!.hear();
    await c.clock.advance(50);
    expect(phase()).toBe("recording");
    expect(retryNotice()).toBeUndefined();
    expect(getDictationSnapshot().recording.error).toBeNull();
    stopDictation();
    await flush();
    const before = calls("transcribeDictation").length;
    retryDictation(); // nothing kept any more
    expect(calls("transcribeDictation").length).toBe(before);
  });

  test("a retry while another recording runs is a no-op", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    const n = retryNotice()!;
    // A second session starts straight away: Try again does nothing while it runs.
    startDictation(target(el), "button");
    runNoticeAction(n);
    expect(phase()).toBe("starting");
    expect(calls("transcribeDictation").length).toBe(1);
    // R2-N2: it says why instead of doing nothing, and the kept audio is still behind its notice.
    expect(noticeTexts()).toContain("Finish the current recording first, then try again.");
    expect(retryNotice()).toBeTruthy();
  });

  // Rule pinned (R-N4): the webview waits at least as long as the core does (60 s to load the model, 30 s base),
  // so it never gives up on a request the core is still serving. The core's worst case is 5 s waiting for a cancelled
  // request, 60 s loading, 10 s detecting and 30 s decoding (R2-N3): 105 s plus the audio, so the webview allows 110 s plus the audio.
  test("a transcribe that never answers is aborted at the deadline (110 s plus the audio) and offers Try again", async () => {
    const el = field();
    await startRecording(el);
    await stopAndTranscribe();
    await c.clock.advance(105_000);
    expect(phase()).toBe("transcribing"); // the core may still be serving it
    await c.clock.advance(5_000);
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

  test("a sink that throws in append does not lose the words: they go behind Copy, and the next dictation works", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      registerTaskSink("t1", {
        append: () => {
          throw new Error("boom");
        },
        adopt: () => undefined,
      });
      const el = field();
      await startRecording(el, { extra: { taskId: "t1" } });
      const t = await stopAndTranscribe();
      el.isConnected = false; // the run panel shows the task, but this box is gone: rule 2
      t.resolve(said("precious words"));
      await flush();
      expect(notices().map((n) => n.action)).toEqual([{ label: "Copy", type: "copy", text: "precious words" }]);
      expect(phase()).toBe("idle");
      const next = focused();
      await startRecording(next);
      (await stopAndTranscribe()).resolve(said("again"));
      await flush();
      expect(next.value).toBe("again");
    } finally {
      warn.mockRestore();
    }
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
  test("a task sink registered twice: the newer one wins and the older one's disposer leaves it alone", async () => {
    const log: string[] = [];
    const offOld = registerTaskSink("t1", { append: () => log.push("old"), adopt: () => undefined });
    registerTaskSink("t1", { append: () => log.push("new"), adopt: () => undefined });
    offOld();
    const el = field();
    await startRecording(el, { extra: { taskId: "t1" } });
    const t = await stopAndTranscribe();
    el.isConnected = false;
    t.resolve(said("x"));
    await flush();
    expect(log).toEqual(["new"]);
    expect(calls("appendTaskDraft")).toHaveLength(0); // without the newer sink the words would go to the server's draft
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

// ---------------------------------------------------------------- bug-fix round: the mic UI goes away (R-M1)

const OFF = (): DictationStatus => READY({ settings: { enabled: false, model: "turbo", language: "auto", words: [] } });

describe("R-M1 the mic UI goes away while a session runs: the microphone never stays open unseen", () => {
  test("switched off in Settings while recording: cancelled, mic released, nothing transcribed, a notice says why", async () => {
    const el = field();
    const cap = await startRecording(el);
    c.status.current = OFF();
    await refreshStatus();
    expect(phase()).toBe("idle");
    expect(isDictationActive()).toBe(false);
    expect(cap.released).toBe(true);
    expect(cap.stopCalls).toBe(0);
    expect(calls("transcribeDictation").length).toBe(0);
    expect(heardNotice("switched off")).toBe(true);
  });

  test("switched off while still starting (permission prompt up): the late mic goes straight back", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await flush();
    expect(phase()).toBe("starting");
    c.status.current = OFF();
    await refreshStatus();
    expect(phase()).toBe("idle");
    gate.resolve();
    await flush();
    expect(c.caps[0]!.released).toBe(true);
    expect(calls("warmDictation").length).toBe(0);
    expect(heardNotice("switched off")).toBe(true);
  });

  test("switched off while transcribing: the request is cancelled and nothing is inserted", async () => {
    const el = field("keep");
    await startRecording(el);
    const t = await stopAndTranscribe();
    c.status.current = OFF();
    await refreshStatus();
    expect(phase()).toBe("idle");
    expect(calls("cancelDictationTranscribe").length).toBe(1);
    t.resolve(said("late"));
    await flush();
    expect(el.value).toBe("keep");
    expect(heardNotice("switched off")).toBe(true);
  });

  test("a press before the status loads, which then says dictation is off: the mic is never opened", async () => {
    c.status.current = OFF();
    startDictation(target(field()), "button");
    expect(getDictationSnapshot().status).toBeNull();
    await flush();
    expect(calls("startCapture").length).toBe(0);
    expect(phase()).toBe("idle");
    expect(isDictationActive()).toBe(false);
  });

  test("`dictate` becomes null (the field loses its mark): a recording is cancelled with a notice", async () => {
    const el = field();
    const cap = await startRecording(el);
    delete el.dataset["dictationKind"];
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(calls("transcribeDictation").length).toBe(0);
    expect(heardNotice("no longer takes dictation")).toBe(true);
  });

  test("`dictate` becomes null on a field that has a sink or a task: still cancelled, not delivered to somewhere the user did not mean", async () => {
    const got: string[] = [];
    registerSink("s", (t) => got.push(t));
    const el = field();
    const cap = await startRecording(el, { extra: { sinkId: "s" } });
    delete el.dataset["dictationKind"];
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(got).toEqual([]);
    expect(heardNotice("no longer takes dictation")).toBe(true);
  });

  test("`dictate` becomes null while transcribing: the request is cancelled and the late text is not inserted", async () => {
    const el = field("keep");
    await startRecording(el);
    const t = await stopAndTranscribe();
    delete el.dataset["dictationKind"];
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(calls("cancelDictationTranscribe").length).toBe(1);
    t.resolve(said("late"));
    await flush();
    expect(el.value).toBe("keep");
  });

  test("a field that is still marked, in view and enabled is left alone (positive control for the three rules above)", async () => {
    const el = field();
    await startRecording(el);
    await c.clock.advance(2000);
    expect(phase()).toBe("recording");
    expect(notices().length).toBe(0);
  });

  test("a disabled or read-only field keeps its own session: it runs, can be stopped and delivers; the element is reported as the session's target", async () => {
    const el = focused("a");
    await startRecording(el);
    el.disabled = true; // a send in flight
    el.readOnly = true;
    await c.clock.advance(1000);
    expect(phase()).toBe("recording");
    expect(notices().length).toBe(0);
    expect(isDictationSessionTarget(asEl(el))).toBe(true);
    expect(isDictationSessionTarget(asEl(field()))).toBe(false);
    const t = await stopAndTranscribe();
    expect(isDictationSessionTarget(asEl(el))).toBe(true); // transcribing counts too
    el.disabled = false;
    el.readOnly = false;
    t.resolve(said("b"));
    await flush();
    expect(el.value).toBe("a b");
    expect(isDictationSessionTarget(asEl(el))).toBe(false);
  });

  test("a field hidden by CSS (a hidden tab) is a closed field: a recording with nowhere to deliver is cancelled with a notice", async () => {
    const el = field();
    const cap = await startRecording(el);
    el.hiddenByCss = true;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(heardNotice("field was closed")).toBe(true);
  });

  test("a hidden field with a sink delivers through it, like a field that left the page", async () => {
    const got: string[] = [];
    registerSink("s", (t) => got.push(t));
    const el = field();
    await startRecording(el, { extra: { sinkId: "s" } });
    el.hiddenByCss = true;
    await c.clock.advance(300);
    expect(phase()).toBe("transcribing");
    c.transcribes[0]!.resolve(said("words"));
    await flush();
    expect(got).toEqual(["words"]);
    expect(el.value).toBe("");
  });

  test("a field whose `hidden` box comes back before the next look is not touched; one with no layout box but no display:none ancestor is not hidden either", async () => {
    const el = field();
    await startRecording(el);
    el.hiddenByCss = true;
    el.hiddenByCss = false;
    await c.clock.advance(300);
    expect(phase()).toBe("recording");
    // `getClientRects` empty with a visible computed style (a test DOM without layout): unknown, not gone.
    el.getClientRects = (): unknown[] => [];
    await c.clock.advance(300);
    expect(phase()).toBe("recording");
  });

  test("a field with no `dataset` at all (an element we cannot read) is unknown, not gone", async () => {
    const el = field();
    (el as unknown as { dataset?: unknown }).dataset = undefined;
    await startRecording(el);
    await c.clock.advance(300);
    expect(phase()).toBe("recording");
  });
});

// ---------------------------------------------------------------- bug-fix round: a press that starts no recording keeps the retry audio (R-M6)

describe("R-M6 a press that starts no recording leaves the audio kept for Try again alone", () => {
  /** A failed transcription: the audio is kept behind a Try again notice. */
  async function keepAudio(): Promise<{ el: FakeField; notice: DictationNotice }> {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    const notice = retryNotice()!;
    expect(notice).toBeTruthy();
    return { el, notice };
  }
  /** Try again still works: it transcribes the kept audio once more. */
  function retryStillWorks(): void {
    const before = calls("transcribeDictation").length;
    retryDictation();
    expect(calls("transcribeDictation").length).toBe(before + 1);
  }

  test("model missing: the press opens setup and records nothing; the notice and the audio stay", async () => {
    const { el, notice } = await keepAudio();
    c.status.current = READY({}, [{ id: "turbo", state: "absent", receivedBytes: 0 }, { id: "small", state: "absent", receivedBytes: 0 }]);
    await refreshStatus();
    startDictation(target(el), "button");
    await flush();
    expect(getDictationSnapshot().setupRequested).toBe(true);
    expect(phase()).toBe("idle");
    expect(retryNotice()?.id).toBe(notice.id);
    expect(getDictationSnapshot().recording.error).toBe("internal");
    retryStillWorks();
  });

  test("helper missing: same", async () => {
    const { el, notice } = await keepAudio();
    c.status.current = READY({ helper: "missing" });
    await refreshStatus();
    startDictation(target(el), "button");
    await flush();
    expect(retryNotice()?.id).toBe(notice.id);
    retryStillWorks();
  });

  test("status failure: nothing recorded, and the audio kept for Try again is still there", async () => {
    const { el } = await keepAudio();
    __resetDictationStoreForTests(); // status unknown again (and the old notice with it)
    c.status.current = "fail";
    startDictation(target(el), "button");
    await flush();
    expect(heardNotice("Couldn't start dictation.")).toBe(true);
    expect(calls("startCapture").length).toBe(1); // only the first recording's
    retryStillWorks();
  });

  test("denied microphone: the denied notice shows, and Try again still has its audio", async () => {
    const { el, notice } = await keepAudio();
    c.captureError.current = { name: "NotAllowedError" };
    startDictation(target(el), "button");
    await flush();
    expect(heardNotice("can't use the microphone")).toBe(true);
    expect(retryNotice()?.id).toBe(notice.id);
    retryStillWorks();
  });

  test("cancelled while starting: the audio kept for Try again is still there", async () => {
    const { el, notice } = await keepAudio();
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    startDictation(target(el), "button");
    await flush();
    expect(phase()).toBe("starting");
    cancelDictation("escape");
    gate.resolve();
    await flush();
    expect(retryNotice()?.id).toBe(notice.id);
    retryStillWorks();
  });

  test("a press on another field while one records is ignored and drops nothing either", async () => {
    const { notice } = await keepAudio();
    const a = field();
    const b = field();
    startDictation(target(a), "button");
    startDictation(target(b), "button");
    await flush();
    expect(retryNotice()?.id).toBe(notice.id); // still no audio heard by the new recording
  });
});

// ---------------------------------------------------------------- bug-fix round: a transcript landing while a send or save is in flight (R-M2)

describe("R-M2 a transcript that lands while the field's own send or save is in flight waits for it", () => {
  test("delivered BETWEEN the send call and its answer: the words are in the box after the send cleared it", async () => {
    const el = focused("fix the login bug");
    await startRecording(el);
    const t = await stopAndTranscribe();
    const send = deferred<void>(); // sendRunInput in flight; its tail runs setInput("")
    trackDraftWrite(asEl(el), send.promise);
    t.resolve(said("and the tests"));
    await flush();
    expect(el.value).toBe("fix the login bug"); // held: inserting now would be wiped by the clear below
    el.value = "";
    el.selectionStart = el.selectionEnd = 0; // the send resolved and cleared the box
    send.resolve();
    await flush();
    expect(el.value).toBe("and the tests");
    expect(noticeTexts()).toEqual([]);
  });

  test("the same by the field's sink id (a backlog edit, the New Task prompt)", async () => {
    const got: string[] = [];
    registerSink("compose", (x) => got.push(x));
    const el = field("x");
    await startRecording(el, { extra: { sinkId: "compose" } });
    const t = await stopAndTranscribe();
    const save = deferred<void>();
    trackDraftWrite("compose", save.promise);
    t.resolve(said("words"));
    await flush();
    expect(el.value).toBe("x");
    save.resolve();
    await flush();
    expect(el.value).toBe("x words");
  });

  // R2-S1 replaces the old rule "after 10 s the words go into the box": a send that has not answered by then may still clear
  // the box, so words placed now would be wiped without a word. Pinned below in "R2-S1".
  test("a held key is released at 10 s at most: a send that never answers does not swallow the transcript (it is offered behind Copy)", async () => {
    const el = focused("a");
    await startRecording(el);
    const t = await stopAndTranscribe();
    trackDraftWrite(asEl(el), new Promise(() => undefined));
    t.resolve(said("b"));
    await flush();
    expect(el.value).toBe("a");
    await c.clock.advance(10_000);
    expect(el.value).toBe("a");
    expect(notices().find((n) => n.action?.type === "copy")?.action?.text).toBe("b");
  });

  test("a send that fails still lets the text in", async () => {
    const el = focused("a");
    await startRecording(el);
    const t = await stopAndTranscribe();
    const send = deferred<void>();
    trackDraftWrite(asEl(el), send.promise);
    t.resolve(said("b"));
    await flush();
    send.reject(new Error("503"));
    await flush();
    expect(el.value).toBe("a b");
  });

  test("the rules are evaluated again after the wait: a task switched during the send sends the text to the task's draft, not into the box", async () => {
    const log: string[] = [];
    const off = registerTaskSink("t1", { append: (x) => log.push(`append:${x}`), adopt: () => undefined });
    const el = focused("old");
    await startRecording(el, { extra: { taskId: "t1" } });
    const t = await stopAndTranscribe();
    const send = deferred<void>();
    trackDraftWrite("t1", send.promise);
    t.resolve(said("new words"));
    await flush();
    expect(el.value).toBe("old");
    off(); // the user switched task while the send was pending
    el.isConnected = false;
    send.resolve();
    await flush();
    expect(el.value).toBe("old");
    expect(calls("appendTaskDraft").length).toBe(1);
    expect(heardNotice("Dictation added to")).toBe(true);
  });

  test("a write for another field or task does not hold this transcript", async () => {
    const el = focused("a");
    await startRecording(el);
    const t = await stopAndTranscribe();
    trackDraftWrite("someone-else", new Promise(() => undefined));
    trackDraftWrite(asEl(field()), new Promise(() => undefined));
    t.resolve(said("b"));
    await flush();
    expect(el.value).toBe("a b");
  });

  test("with nothing pending the text is inserted without waiting for any timer (a write that settled earlier is not pending)", async () => {
    const el = focused("a");
    trackDraftWrite(asEl(el), Promise.resolve());
    trackDraftWrite(asEl(el), Promise.reject(new Error("save failed")));
    await flush();
    await startRecording(el);
    const t = await stopAndTranscribe();
    const timersBefore = c.clock.timers.length;
    t.resolve(said("b"));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(el.value).toBe("a b");
    expect(c.clock.timers.length).toBeLessThanOrEqual(timersBefore);
  });
});

// ---------------------------------------------------------------- bug-fix round: should-fix rows in the controller

describe("R-S2 Try again after the dialog closed reaches the Copy notice instead of throwing the audio away", () => {
  test("the field is gone (no sink, no task): the retry transcribes and the words land behind Copy", async () => {
    const el = field();
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    el.isConnected = false; // the dialog closed while the notice was showing
    runNoticeAction(retryNotice()!);
    await c.clock.advance(300); // the first tick
    expect(phase()).toBe("transcribing");
    expect(heardNotice("field was closed")).toBe(false);
    expect(calls("cancelDictationTranscribe").length).toBe(0);
    c.transcribes[1]!.resolve(said("kept words"));
    await flush();
    const copy = notices().find((n) => n.action?.type === "copy");
    expect(copy?.action?.text).toBe("kept words");
  });

  test("a field still on the page: the retry inserts as before", async () => {
    const el = field("a");
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    runNoticeAction(retryNotice()!);
    await c.clock.advance(300);
    c.transcribes[1]!.resolve(said("b"));
    await flush();
    expect(el.value).toBe("a b");
  });

  test("a field that closes during the retry is still caught: the request is cancelled with the 'closed' notice", async () => {
    const el = field("a");
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    runNoticeAction(retryNotice()!);
    await flush();
    expect(phase()).toBe("transcribing");
    el.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(calls("cancelDictationTranscribe")).toHaveLength(1);
    expect(noticeTexts()).toEqual(["Dictation was cancelled because the field was closed."]);
    expect(el.value).toBe("a");
  });
});

describe("R-S5 rule 1 does not insert into a box that now shows another task", () => {
  test("the element's own task differs from the session's: the text goes by rule 2, not into the box", async () => {
    const log: string[] = [];
    registerTaskSink("t1", { append: (x) => log.push(x), adopt: () => undefined });
    const el = focused("task two's text");
    el.dataset["dictationTask"] = "t1";
    await startRecording(el, { extra: { taskId: "t1" } });
    const t = await stopAndTranscribe();
    el.dataset["dictationTask"] = "t2"; // the composer switched to another task, the sink of t1 not yet removed
    t.resolve(said("for task one"));
    await flush();
    expect(el.value).toBe("task two's text");
    expect(log).toEqual(["for task one"]);
  });

  test("the same task, and an element that does not say which task (positive controls): inserted as before", async () => {
    registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const el = focused("a");
    el.dataset["dictationTask"] = "t1";
    await startRecording(el, { extra: { taskId: "t1" } });
    (await stopAndTranscribe()).resolve(said("b"));
    await flush();
    expect(el.value).toBe("a b");

    const el2 = focused("c");
    await startRecording(el2, { extra: { taskId: "t1" } });
    (await stopAndTranscribe()).resolve(said("d"));
    await flush();
    expect(el2.value).toBe("c d");
  });
});

describe("R-S7 hold or tap is judged on the events' own time stamps", () => {
  test("a main thread that stalled for 2 s between press and release does not turn a 100 ms tap into a hold", async () => {
    const el = field();
    startDictation(target(el), "keys", 5000);
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(2000); // the thread was busy: the release is handled 2 s late
    releaseDictation(5100); // but the event happened 100 ms after the press
    expect(phase()).toBe("recording");
    expect(c.caps[0]!.stopCalls).toBe(0);
  });

  test("a real hold is still a hold when the clock moved little: 600 ms between the stamps stops and transcribes", async () => {
    const el = field();
    startDictation(target(el), "keys", 5000);
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(100);
    releaseDictation(5600);
    expect(phase()).toBe("transcribing");
  });

  test("exactly holdMs apart by stamp is a hold, one ms less a tap", async () => {
    const el = field();
    startDictation(target(el), "keys", 100);
    await flush();
    c.caps[0]!.hear();
    releaseDictation(100 + DICTATION_LIMITS.holdMs - 1);
    expect(phase()).toBe("recording");
    tapDictation("keys");
    await flush();
    c.transcribes[0]!.resolve(said("x"));
    await flush();
    const el2 = field();
    startDictation(target(el2), "keys", 100);
    await flush();
    c.caps[1]!.hear();
    releaseDictation(100 + DICTATION_LIMITS.holdMs);
    expect(phase()).toBe("transcribing");
  });

  test("a press with a stamp and a release without one (a window blur) falls back to the clock", async () => {
    const el = field();
    startDictation(target(el), "keys", 5000);
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(DICTATION_LIMITS.holdMs);
    notifyWindowBlur();
    expect(phase()).toBe("transcribing");
  });

  test("no stamps at all (a caller that has none): the clock decides, as before", async () => {
    const el = field();
    startDictation(target(el), "keys");
    await flush();
    c.caps[0]!.hear();
    await c.clock.advance(100);
    releaseDictation();
    expect(phase()).toBe("recording");
  });
});

describe("R-S14 Copy keeps the words until the copy has worked", () => {
  const nav = globalThis.navigator as unknown as Record<string, unknown>;
  let had: PropertyDescriptor | undefined;
  beforeEach(() => {
    had = Object.getOwnPropertyDescriptor(nav, "clipboard");
  });
  afterEach(() => {
    if (had) Object.defineProperty(nav, "clipboard", had);
    else delete nav["clipboard"];
  });
  const withClipboard = (writeText: (t: string) => Promise<void>): void => {
    Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText } });
  };
  /** The notice the controller raises for words that could not be placed. */
  const copyNotice = (text: string): DictationNotice => {
    const id = pushNotice({ text: "The field was closed before the text arrived.", tone: "error", action: { label: "Copy", type: "copy", text } });
    return notices().find((n) => n.id === id)!;
  };

  test("the notice stays while the write is pending and goes once it resolved", async () => {
    const write = deferred<void>();
    withClipboard(() => write.promise);
    const n = copyNotice("the words");
    runNoticeAction(n);
    await flush();
    expect(notices().some((x) => x.id === n.id)).toBe(true);
    write.resolve();
    await flush();
    expect(notices().some((x) => x.id === n.id)).toBe(false);
  });

  test("a write that is refused keeps the notice and its text, and says so", async () => {
    withClipboard(async () => {
      throw new Error("NotAllowedError");
    });
    const n = copyNotice("the words");
    runNoticeAction(n);
    await flush();
    const still = notices().find((x) => x.id === n.id);
    expect(still?.action?.text).toBe("the words");
    expect(noticeTexts()).toContain("Couldn't copy the text.");
  });
});

describe("R-S14 text cut by the field's length limit has a Copy with the full text", () => {
  test("the notice carries the whole transcript, not the part that fit", async () => {
    const el = focused("aaaa");
    el.maxLength = 6;
    await startRecording(el);
    (await stopAndTranscribe()).resolve(said("bbbbbbbb"));
    await flush();
    const n = notices().find((x) => x.text.includes("length limit"));
    expect(n?.action?.type).toBe("copy");
    expect(n?.action?.text).toBe("bbbbbbbb");
  });
});

describe("R-M8 the user's stop waits for the capture's grace window and sends every sample it heard", () => {
  /** Give a fake capture a `stopAndDrain` that answers when the test says so. */
  function drainable(cap: FakeCapture, gate: Deferred<Int16Array>): void {
    (cap as unknown as { stopAndDrain: () => Promise<Int16Array> }).stopAndDrain = () => {
      cap.drainCalls++;
      return gate.promise;
    };
  }

  test("tap to stop: the transcription starts after the drain, with the drained samples, not the early stop()", async () => {
    const el = field();
    const cap = await startRecording(el);
    const gate = deferred<Int16Array>();
    drainable(cap, gate);
    stopDictation();
    await flush();
    expect(phase()).toBe("transcribing"); // the pill answers the press at once
    expect(cap.stopCalls).toBe(0); // the synchronous stop() would have cut the tail
    expect(c.transcribes.length).toBe(0); // nothing sent while the tail is still being heard
    gate.resolve(new Int16Array(24_000).fill(7)); // 1.5 s: what stop() alone (1 s) would have lost
    await flush();
    expect(c.transcribes.length).toBe(1);
    const body = decodeDictationBody(calls("transcribeDictation")[0]!.args[0] as Uint8Array)!;
    expect(body.pcm.byteLength).toBe(24_000 * 2); // 16-bit samples
  });

  test("Escape during the grace window releases the mic and sends nothing", async () => {
    const el = field();
    const cap = await startRecording(el);
    const gate = deferred<Int16Array>();
    drainable(cap, gate);
    stopDictation();
    await flush();
    cancelDictation("escape");
    await flush();
    expect(phase()).toBe("idle");
    expect(cap.cancelCalls).toBe(1);
    expect(c.transcribes.length).toBe(0);
    // The drain that was in flight settles AFTER the cancel, with real audio (R4-N5): `finishStop` must drop it, not start a
    // transcription for a session that is over, and Escape stays quiet (no notice).
    gate.resolve(new Int16Array(24_000).fill(7));
    await flush();
    await flush();
    expect(phase()).toBe("idle");
    expect(c.transcribes.length).toBe(0);
    expect(getDictationSnapshot().notices).toEqual([]);
  });

  test("the mic ending and the cap keep the synchronous stop: nothing to wait for", async () => {
    const el = field();
    const cap = await startRecording(el);
    drainable(cap, deferred<Int16Array>());
    cap.unplug();
    await flush();
    expect(cap.stopCalls).toBe(1);
    expect(cap.drainCalls).toBe(0);
    expect(c.transcribes.length).toBe(1);
  });
});

describe("R-S6 a muted microphone says so", () => {
  test("the track going muted while recording pushes a notice; unmuting does not", async () => {
    const el = field();
    const cap = await startRecording(el);
    cap.setMuted(false);
    expect(noticeTexts()).toEqual([]);
    cap.setMuted(true);
    expect(noticeTexts()).toEqual(["The microphone is muted, so nothing is being heard."]);
  });
});

// ---------------------------------------------------------------- review 2: the controller's rows

describe("R2-S1 a submit that outlasts the 10 s wait: the words are offered behind Copy, never placed", () => {
  const HELD = "The form is still saving, so the dictated text is ready to copy.";
  const copyOf = () => notices().find((n) => n.action?.type === "copy");

  test("rule 1: the box is not touched, and the notice carries the words", async () => {
    const el = focused("typed late words, sent");
    await startRecording(el);
    const t = await stopAndTranscribe();
    trackDraftWrite(asEl(el), new Promise(() => undefined));
    t.resolve(said("more"));
    await flush();
    await c.clock.advance(10_000);
    expect(el.value).toBe("typed late words, sent");
    expect(copyOf()?.action?.text).toBe("more");
    expect(copyOf()?.text).toBe(HELD);
  });

  test("a registered field sink is not called either", async () => {
    const got: string[] = [];
    registerSink("compose", (x) => got.push(x));
    const el = field("x");
    await startRecording(el, { extra: { sinkId: "compose" } });
    const t = await stopAndTranscribe();
    trackDraftWrite("compose", new Promise(() => undefined));
    t.resolve(said("words"));
    await flush();
    await c.clock.advance(10_000);
    expect(got).toEqual([]);
    expect(copyOf()?.action?.text).toBe("words");
  });

  test("the run panel's task sink is not called, and the server is not asked", async () => {
    const log: string[] = [];
    registerTaskSink("t1", { append: (x) => log.push(x), adopt: () => undefined });
    const el = focused("a");
    await startRecording(el, { extra: { taskId: "t1" } });
    const t = await stopAndTranscribe();
    trackDraftWrite("t1", new Promise(() => undefined));
    t.resolve(said("words"));
    await flush();
    await c.clock.advance(10_000);
    expect(el.value).toBe("a");
    expect(log).toEqual([]);
    expect(calls("appendTaskDraft").length).toBe(0);
    expect(copyOf()?.action?.text).toBe("words");
  });

  test("positive control: a write that settles in time still places the words, with no Copy", async () => {
    const el = focused("a");
    await startRecording(el);
    const t = await stopAndTranscribe();
    const w = deferred<void>();
    trackDraftWrite(asEl(el), w.promise);
    t.resolve(said("b"));
    await flush();
    await c.clock.advance(9_000);
    w.resolve();
    await flush();
    expect(el.value).toBe("a b");
    expect(copyOf()).toBeUndefined();
  });
});

describe("R2-S2 Try again on a field that no longer takes dictation keeps the audio and ends in Copy", () => {
  test("the field lost its dictation mark while the failure notice showed: the retry transcribes and the words go behind Copy", async () => {
    const el = field("code");
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    el.dataset["dictationKind"] = undefined; // "Suggest change" was ticked
    runNoticeAction(retryNotice()!);
    await c.clock.advance(300); // the first tick must not cancel the audio
    expect(phase()).toBe("transcribing");
    expect(calls("cancelDictationTranscribe").length).toBe(0);
    c.transcribes[1]!.resolve(said("kept words"));
    await flush();
    expect(el.value).toBe("code");
    expect(notices().find((n) => n.action?.type === "copy")?.action?.text).toBe("kept words");
  });
});

describe("R2-S3 Try again after dictation was switched off keeps the audio and says so", () => {
  test("off: nothing is taken, nothing is cancelled, the notice says why, and switching it on again lets the retry work", async () => {
    const el = field("a");
    await startRecording(el);
    (await stopAndTranscribe()).reject(err("internal"));
    await flush();
    c.status.current = OFF();
    await refreshStatus();
    runNoticeAction(retryNotice()!);
    await flush();
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toContain("Dictation is switched off in Settings. Switch it on to try again.");
    expect(noticeTexts()).not.toContain("No speech heard.");
    expect(retryNotice()).toBeTruthy(); // the audio is still kept behind its button
    c.status.current = READY();
    await refreshStatus();
    runNoticeAction(retryNotice()!);
    await flush();
    expect(calls("transcribeDictation").length).toBe(2);
    c.transcribes[1]!.resolve(said("b"));
    await flush();
    expect(el.value).toBe("a b");
  });
});

describe("R2-M3 a composer that shows another task shows nothing of this session, and Escape is not taken", () => {
  const sink = (): TaskSink => ({ append: () => undefined, adopt: () => undefined });
  type Listener = (e: unknown) => void;
  function rig() {
    const listeners = new Map<string, Listener[]>();
    const win = {
      addEventListener: (t: string, f: Listener) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
      removeEventListener: (t: string, f: Listener) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    };
    // A document with nothing open on top of the field: the layer lookups answer "none" (R5-M1 reads them before Escape is taken).
    const doc = { activeElement: null, querySelectorAll: () => [], querySelector: () => null };
    const off = installDictationShortcut((() => null) as never, doc as unknown as Document, win as unknown as Window);
    const escape = () => {
      const e = { type: "keydown", key: "Escape", keyCode: 27, isComposing: false, defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
      for (const f of listeners.get("keydown") ?? []) f(e);
      return e;
    };
    return { escape, off };
  }

  test("A transcribes; the composer switches to B: no session target, not cancellable, Escape reaches the panel; back to A: all of it again", async () => {
    const off1 = registerTaskSink("t1", sink());
    const el = focused("");
    el.dataset["dictationTask"] = "t1";
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    await stopAndTranscribe();
    expect(isDictationSessionTarget(asEl(el))).toBe(true);
    expect(isDictationCancellable()).toBe(true);

    el.dataset["dictationTask"] = "t2"; // the composer re-rendered for B
    expect(isDictationSessionTarget(asEl(el))).toBe(false); // at once, before any tick
    expect(isDictationCancellable()).toBe(false);
    off1();
    await c.clock.advance(300); // the watch sees the switch and detaches
    expect(isDictationSessionTarget(asEl(el))).toBe(false);
    expect(isDictationCancellable()).toBe(false);
    // The mic passes the task its own props show, which is what the DOM will say after the commit.
    expect(isDictationSessionTarget(asEl(el), "t2")).toBe(false);

    const r = rig();
    const e = r.escape();
    expect(e.defaultPrevented).toBe(false);
    expect(e.stopped).toBe(false);
    expect(phase()).toBe("transcribing");
    expect(calls("cancelDictationTranscribe").length).toBe(0);

    el.dataset["dictationTask"] = "t1"; // back to A
    registerTaskSink("t1", sink());
    expect(isDictationSessionTarget(asEl(el), "t1")).toBe(true);
    expect(isDictationCancellable("t1")).toBe(true); // before the next tick: the pill and the marker can be shown at once
    await c.clock.advance(300);
    expect(isDictationSessionTarget(asEl(el))).toBe(true);
    expect(isDictationCancellable()).toBe(true);
    const e2 = r.escape();
    expect(e2.defaultPrevented).toBe(true);
    expect(e2.stopped).toBe(true);
    expect(phase()).toBe("idle");
    r.off();
  });

  test("an element that does not say which task it shows (a field with no task) is the session's target as before", async () => {
    const el = focused("");
    await startRecording(el);
    await stopAndTranscribe();
    expect(isDictationSessionTarget(asEl(el))).toBe(true);
    expect(isDictationCancellable()).toBe(true);
    expect(isDictationSessionTarget(asEl(field()))).toBe(false);
  });
});

describe("R3-S2 the mic is told when a transcription goes out of view, so its Escape marker leaves with Escape", () => {
  const sink = (): TaskSink => ({ append: () => undefined, adopt: () => undefined });
  /** What the mic's selected slice says, read the way `DictationMic` reads it. */
  const outOfView = () => getDictationSnapshot().recording.outOfView;

  test("the field is hidden while it transcribes: the store says so by the next tick, and again when it is back", async () => {
    const off = registerTaskSink("t1", sink());
    const el = focused("");
    el.dataset["dictationTask"] = "t1";
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    await stopAndTranscribe();
    expect(isDictationCancellable()).toBe(true);
    expect(outOfView()).toBe(false);

    // The task's sink goes (the panel stopped showing the task): the transcription detaches and Escape stops taking it.
    off();
    await c.clock.advance(300);
    expect(isDictationCancellable()).toBe(false);
    expect(outOfView()).toBe(true); // a mic that rendered before this must be told, or its marker outlives Escape

    registerTaskSink("t1", sink()); // the user returned to the task
    await c.clock.advance(300);
    expect(isDictationCancellable()).toBe(true);
    expect(outOfView()).toBe(false);
  });

  test("a hidden field (display: none, still connected) is out of view as well, and a finished session resets it", async () => {
    registerTaskSink("t1", sink());
    const el = focused("");
    el.dataset["dictationTask"] = "t1";
    await startRecording(el, { extra: { taskId: "t1" } });
    releaseDictation();
    await stopAndTranscribe();
    el.hiddenByCss = true; // display: none: still connected, no layout box
    await c.clock.advance(300);
    expect(outOfView()).toBe(true);
    expect(isDictationCancellable()).toBe(false);
    c.transcribes.at(-1)!.resolve(said("late"));
    await flush();
    expect(phase()).toBe("idle");
    expect(outOfView()).toBe(false);
  });
});

describe("R2-M4 every exit of starting after the mic opened says why", () => {
  const MUTED = "The microphone is muted, so nothing is being heard.";
  /** Press and let the mic open; no audio arrives. */
  async function opened(f: FakeField, extra: Partial<DictationTarget> = {}): Promise<FakeCapture> {
    startDictation(target(f, extra), "button");
    await flush();
    expect(c.caps.length).toBeGreaterThan(0);
    return c.caps.at(-1)!;
  }

  test("a track that is muted when it opens: the notice comes at once", async () => {
    c.captureMuted.current = true;
    await opened(field());
    expect(noticeTexts()).toEqual([MUTED]);
    expect(phase()).toBe("starting");
  });

  test("muted, hold and release: the session ends and the one muted notice stands (not two)", async () => {
    c.captureMuted.current = true;
    const cap = await opened(field());
    await c.clock.advance(3000);
    releaseDictation();
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(noticeTexts()).toEqual([MUTED]);
  });

  test("not muted, no audio, hold and release: 'No speech heard.'", async () => {
    const cap = await opened(field());
    await c.clock.advance(DICTATION_LIMITS.holdMs + 100);
    releaseDictation();
    expect(phase()).toBe("idle");
    expect(cap.released).toBe(true);
    expect(noticeTexts()).toEqual(["No speech heard."]);
  });

  test("a tap on Stop while starting says the same", async () => {
    await opened(field());
    tapDictation("button");
    expect(noticeTexts()).toEqual(["No speech heard."]);
  });

  test("a window blur during a hold is the release path: it says why", async () => {
    await opened(field());
    await c.clock.advance(DICTATION_LIMITS.holdMs + 100);
    notifyWindowBlur();
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual(["No speech heard."]);
  });

  test("the field closed while starting: the closed notice; no longer a dictation field: the retired notice", async () => {
    const gone = field();
    await opened(gone);
    gone.isConnected = false;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual(["Dictation was cancelled because the field was closed."]);
    dismissNotice(notices()[0]!.id);

    const retired = field();
    await opened(retired);
    retired.dataset["dictationKind"] = undefined;
    await c.clock.advance(300);
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual(["Dictation was cancelled because the field no longer takes dictation."]);
  });

  test("before the mic opened there was nothing to hear: a release or a closed field is silent (stated reason)", async () => {
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    const el = field();
    startDictation(target(el), "button");
    await flush();
    await c.clock.advance(DICTATION_LIMITS.holdMs + 100);
    releaseDictation();
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual([]);
    for (const leave of [(f: FakeField) => void (f.isConnected = false), (f: FakeField) => void (f.dataset["dictationKind"] = undefined)]) {
      const going = field();
      startDictation(target(going), "button");
      await flush();
      expect(phase()).toBe("starting");
      leave(going); // closed, or no longer a dictation field
      await c.clock.advance(300);
      expect(phase()).toBe("idle");
      expect(noticeTexts()).toEqual([]);
    }
    gate.resolve();
    await flush();
    expect(c.caps.every((cap) => cap.released)).toBe(true); // every mic that arrived late went straight back
    expect(c.caps).toHaveLength(3);
  });

  test("Escape while starting is the user's own cancel: silent (stated reason)", async () => {
    await opened(field());
    cancelDictation("escape");
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual([]);
  });

  test("R3-N1: muted 5 s after the mic opened, the watchdog's lasting error replaces the info notice that is still showing", async () => {
    const cap = await opened(field());
    await c.clock.advance(5_000);
    cap.setMuted(true);
    expect(noticeTexts()).toEqual([MUTED]);
    expect(notices()[0]!.tone).toBe("info");
    await c.clock.advance(5_500); // the watchdog fires at 10 s; the 6 s info notice is still on screen
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual([MUTED]); // one notice, not two
    expect(notices()[0]!.tone).toBe("error"); // and it stays until dismissed
  });

  test("the 10 s watchdog on a muted track says it is muted, not that it could not start", async () => {
    c.captureMuted.current = true;
    await opened(field());
    await c.clock.advance(6_500);
    dismissNotice(notices()[0]!.id); // the info notice's own 6 s ttl (a real timer in the store) has run out
    expect(noticeTexts()).toEqual([]);
    await c.clock.advance(4_000);
    expect(phase()).toBe("idle");
    expect(noticeTexts()).toEqual([MUTED]);
    expect(notices()[0]!.tone).toBe("error"); // the session is over, so it stays until dismissed
    expect(noticeTexts()).not.toContain("Couldn't start dictation.");
  });
});

// R5-S2 (client half): the warm-up and the early detect are fire-and-forget requests that the core may hold while it loads the model.
// A held request holds one of the webview's six connections, so a stop or a cancel aborts them: that is how the core learns nobody waits.
describe("R5-S2 stop and cancel abort the warm-up and the early detect", () => {
  const signalsOf = (name: string, at: number): AbortSignal[] =>
    calls(name).map((x) => x.args[at] as AbortSignal);

  /** A recording past the early-detect mark whose detect request is still waiting for the core. */
  async function recordingWithDetectWaiting(): Promise<FakeCapture> {
    c.detectImpl.current = () => new Promise<{ language: string | null }>(() => undefined);
    const cap = await startRecording(focused("x"));
    releaseDictation();
    cap.secs = 11;
    await c.clock.advance(1000);
    expect(calls("detectDictationLanguage").length).toBe(1);
    return cap;
  }

  test("every warm-up and the detect carry a signal that is live while the recording runs", async () => {
    await recordingWithDetectWaiting();
    await c.clock.advance(61_000); // the periodic warm-up
    const warms = signalsOf("warmDictation", 0);
    const detects = signalsOf("detectDictationLanguage", 1);
    expect(warms.length).toBe(2);
    expect(detects.length).toBe(1);
    for (const s of [...warms, ...detects]) {
      expect(s).toBeInstanceOf(AbortSignal);
      expect(s.aborted).toBe(false);
    }
  });

  test("the user's stop aborts them, and the transcription's own request is not one of them", async () => {
    await recordingWithDetectWaiting();
    await stopAndTranscribe();
    for (const s of [...signalsOf("warmDictation", 0), ...signalsOf("detectDictationLanguage", 1)]) expect(s.aborted).toBe(true);
    const transcribe = signalsOf("transcribeDictation", 1);
    expect(transcribe.length).toBe(1);
    expect(transcribe[0]!.aborted).toBe(false);
  });

  test("Escape aborts them", async () => {
    await recordingWithDetectWaiting();
    cancelDictation("escape");
    expect(phase()).toBe("idle");
    for (const s of [...signalsOf("warmDictation", 0), ...signalsOf("detectDictationLanguage", 1)]) expect(s.aborted).toBe(true);
  });

  test("a cancel while the microphone is still opening sends no warm-up at all", async () => {
    // The warm-up goes out once the mic opened; a session cancelled before that has none to abort, and none may leak out later.
    const gate = deferred<void>();
    c.captureGate.current = gate.promise;
    startDictation(target(focused("x")), "button");
    await flush();
    cancelDictation("escape");
    gate.resolve();
    await flush();
    expect(calls("warmDictation").length).toBe(0);
  });

  test("a session that ends because its field left the page aborts them too", async () => {
    const el = focused("x");
    const cap = await startRecording(el);
    releaseDictation();
    cap.secs = 11;
    c.detectImpl.current = () => new Promise<{ language: string | null }>(() => undefined);
    await c.clock.advance(1000);
    el.isConnected = false; // the field left the page: the session is cancelled with a notice
    await c.clock.advance(1000);
    expect(phase()).toBe("idle");
    for (const s of [...signalsOf("warmDictation", 0), ...signalsOf("detectDictationLanguage", 1)]) expect(s.aborted).toBe(true);
  });

  test("an aborted detect is no hint and no notice, and the next recording's requests are live again", async () => {
    await recordingWithDetectWaiting();
    cancelDictation("escape");
    expect(noticeTexts()).toEqual([]);
    c.detectImpl.current = async () => ({ language: "pt" });
    const cap = await startRecording(focused("y"));
    releaseDictation();
    const second = signalsOf("warmDictation", 0).at(-1)!;
    expect(second.aborted).toBe(false);
    cap.secs = 11;
    await c.clock.advance(1000);
    expect(signalsOf("detectDictationLanguage", 1).at(-1)!.aborted).toBe(false);
  });
});

// ---------------------------------------------------------------- Review 6

describe("R6-S4 a transcript with no letter or digit in any script is no speech", () => {
  test("only punctuation or symbols: 'No speech heard.', nothing inserted, in a prose box too", async () => {
    for (const noise of [".", "...", "。", "♪", "—", "…?", " . ", "[]", "()", "😀"]) {
      const el = field("keep");
      await startRecording(el);
      (await stopAndTranscribe()).resolve(said(noise));
      await flush();
      expect([noise, el.value]).toEqual([noise, "keep"]);
      expect([noise, noticeTexts()]).toEqual([noise, ["No speech heard."]]);
      expect(phase()).toBe("idle");
      dismissNotice(notices()[0]!.id);
    }
  });

  test("what worked before still lands: a letter or a digit in any script is speech", async () => {
    for (const [said_, inserted] of [
      ["OK", "OK"],
      ["42", "42"],
      ["A.", "A."],
      ["我", "我"],
      ["٣", "٣"],
      ["Ça va.", "Ça va."],
      ["A > B", "A > B"],
      ["[BLANK_AUDIO]", "[BLANK_AUDIO]"],
    ] as const) {
      const el = field("");
      await startRecording(el);
      (await stopAndTranscribe()).resolve(said(said_));
      await flush();
      expect([said_, el.value]).toEqual([said_, inserted]);
      expect(noticeTexts()).toEqual([]);
    }
  });
});

describe("R7-S3 the composition wait runs from the last compositionupdate and never replaces a selection when the limit ends it", () => {
  type Listener = (e: unknown) => void;
  function ime() {
    const listeners = new Map<string, Listener[]>();
    const win = {
      addEventListener: (t: string, f: Listener) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
      removeEventListener: (t: string, f: Listener) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    };
    const doc = { activeElement: null, querySelectorAll: () => [], querySelector: () => null };
    const off = installDictationShortcut((() => null) as never, doc as unknown as Document, win as unknown as Window);
    const fire = (type: string, el: FakeField) => {
      for (const f of listeners.get(type) ?? []) f({ type, target: el });
    };
    return {
      start: (el: FakeField) => fire("compositionstart", el),
      update: (el: FakeField) => fire("compositionupdate", el),
      end: (el: FakeField) => fire("compositionend", el),
      off,
    };
  }

  test("a user who keeps typing with the input method for 12 seconds is not cut off at 5: the words wait until the typing pauses", async () => {
    const r = ime();
    const el = focused("abc にほ");
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("Hello world."));
    await flush();
    for (let i = 0; i < 4; i++) {
      await c.clock.advance(3000);
      r.update(el); // a keystroke of the composition
      expect(el.value).toBe("abc にほ");
    }
    expect(el.inputs).toBe(0);
    // The typing stops: the limit runs from the last update.
    await c.clock.advance(10_000);
    expect(el.value).toContain("Hello world.");
    r.off();
  });

  test("a composition that goes on for ever still lets the words land (a hard stop), and they do not replace the selection", async () => {
    const r = ime();
    const el = focused("日本語を");
    el.setSelectionRange(0, 3); // the clause being converted is selected
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("ok"));
    await flush();
    // Updates keep arriving every 3 s, so the 5 s idle limit can never end this wait: only the hard stop can (R8-S1).
    for (let i = 0; i < 19; i++) {
      await c.clock.advance(3000);
      r.update(el);
      expect(el.value).toBe("日本語を");
    }
    await c.clock.advance(2900); // 59.9 s into the wait, 2.9 s after the last update
    expect(el.value).toBe("日本語を");
    await c.clock.advance(200); // 60.1 s: the idle limit would run out only at 62 s
    expect(el.value).toContain("ok");
    expect(el.value).toContain("日本語"); // the user's own clause is still there
    expect(el.value.indexOf("日本語")).toBeLessThan(el.value.indexOf("ok"));
    r.off();
  });

  test("words that land because the limit ran out never replace the selection (no update, a clause selected)", async () => {
    const r = ime();
    const el = focused("日本語を");
    el.setSelectionRange(0, 3);
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("ok"));
    await flush();
    await c.clock.advance(10_000);
    expect(el.value).toContain("日本語");
    expect(el.value).toContain("ok");
    expect(el.value.indexOf("日本語")).toBeLessThan(el.value.indexOf("ok"));
    r.off();
  });

  test("a composition committed in time still lets the words replace the selection (unchanged)", async () => {
    const r = ime();
    const el = focused("one two");
    el.setSelectionRange(4, 7);
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("three"));
    await flush();
    await c.clock.advance(1000);
    r.update(el);
    r.end(el);
    await flush();
    expect(el.value).toBe("one three");
    r.off();
  });
});

describe("R6-S3 a transcript that lands during an IME composition in its field waits for the composition to end", () => {
  type Listener = (e: unknown) => void;
  /** The shortcut's own listeners, driven the way the browser fires them: a composition event goes to the window with its element as the target. */
  function ime() {
    const listeners = new Map<string, Listener[]>();
    const win = {
      addEventListener: (t: string, f: Listener) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
      removeEventListener: (t: string, f: Listener) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    };
    const doc = { activeElement: null, querySelectorAll: () => [], querySelector: () => null };
    const off = installDictationShortcut((() => null) as never, doc as unknown as Document, win as unknown as Window);
    const fire = (type: string, el: FakeField) => {
      for (const f of listeners.get(type) ?? []) f({ type, target: el });
    };
    return { start: (el: FakeField) => fire("compositionstart", el), end: (el: FakeField) => fire("compositionend", el), off };
  }
  const LIMIT_MS = 10_000; // far past the wait's own limit, so the test does not pin its exact length

  test("nothing is inserted while the field composes; it lands as soon as the composition ends", async () => {
    const r = ime();
    const el = focused("abc にほ");
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(el); // the user starts typing the next word with the input method while "Transcribing" shows
    t.resolve(said("Hello world."));
    await flush();
    await c.clock.advance(1000);
    expect(el.value).toBe("abc にほ"); // the half-typed word is not frozen by an insertion
    expect(el.inputs).toBe(0);
    expect(phase()).toBe("idle");
    r.end(el);
    await flush();
    expect(el.value).toBe("abc にほ Hello world.");
    expect(noticeTexts()).toEqual([]);
    r.off();
  });

  test("a composition that never ends does not hold the words for ever: they land after the time limit", async () => {
    const r = ime();
    const el = focused("x");
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("late words"));
    await flush();
    await c.clock.advance(1000);
    expect(el.value).toBe("x");
    await c.clock.advance(LIMIT_MS);
    expect(el.value).toBe("x late words");
    r.off();
  });

  test("the field leaves the page during the wait: the words follow the field's sink, not the dead element", async () => {
    const r = ime();
    const got: string[] = [];
    registerSink("compose", (x) => got.push(x));
    const el = focused("x");
    await startRecording(el, { extra: { sinkId: "compose" } });
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("words"));
    await flush();
    el.isConnected = false;
    r.end(el);
    await flush();
    expect(el.value).toBe("x");
    expect(got).toEqual(["words"]);
    r.off();
  });

  test("a draft write that starts during the wait is waited for as well, and a panel that shows the task by then takes the words", async () => {
    const r = ime();
    const off = registerTaskSink("t1", { append: () => undefined, adopt: () => undefined });
    const el = focused("x");
    await startRecording(el, { extra: { taskId: "t1" } });
    const t = await stopAndTranscribe();
    r.start(el);
    t.resolve(said("words"));
    await flush();
    // While the composition is open the user closes the panel: its last autosave goes out, after the first check for pending writes.
    off();
    const autosave = deferred<void>();
    trackDraftWrite("t1", autosave.promise);
    el.isConnected = false;
    r.end(el);
    await flush();
    expect(calls("appendTaskDraft")).toHaveLength(0); // an append now could land before the autosave and be overwritten by it
    const got: string[] = [];
    registerTaskSink("t1", { append: (x) => got.push(x), adopt: () => undefined });
    autosave.resolve();
    await flush();
    expect(got).toEqual(["words"]);
    expect(calls("appendTaskDraft")).toHaveLength(0);
    r.off();
  });

  test("a composition in another field, or one that ended before the answer, delays nothing", async () => {
    const r = ime();
    const other = focused("other");
    const el = focused("x");
    await startRecording(el);
    const t = await stopAndTranscribe();
    r.start(other);
    t.resolve(said("one"));
    await flush();
    expect(el.value).toBe("x one"); // synchronous: nothing waits for a field that is not composing
    r.end(other);
    const el2 = focused("y");
    await startRecording(el2);
    const t2 = await stopAndTranscribe();
    r.start(el2);
    r.end(el2);
    t2.resolve(said("two"));
    await flush();
    expect(el2.value).toBe("y two");
    r.off();
  });

  test("disposing the shortcut stops tracking: a composition left open then is forgotten", async () => {
    const r = ime();
    const el = focused("x");
    r.start(el);
    r.off();
    await startRecording(el);
    (await stopAndTranscribe()).resolve(said("now"));
    await flush();
    expect(el.value).toBe("x now");
  });
});

// ---------------------------------------------------------------- the live transcript

describe("live transcript: the words appear in the field while the user speaks", () => {
  /** Let `secs` of audio arrive and the tick that follows ask for a preview. Answers the request, if one went out. */
  async function hearUntil(cap: FakeCapture, secs: number): Promise<Deferred<TranscribeResult> | undefined> {
    const before = c.transcribes.length;
    cap.secs = secs;
    await c.clock.advance(250);
    return c.transcribes.length > before ? c.transcribes.at(-1) : undefined;
  }
  const pcmSamples = (call: { args: unknown[] }): number => decodeDictationBody(call.args[0] as Uint8Array)!.pcm.byteLength / 2;

  test("each answer replaces the preview after the text already typed, and the final text takes its place once", async () => {
    c.live.current = true;
    const el = focused("Fix the bug");
    const cap = await startRecording(el);
    releaseDictation();
    expect(await hearUntil(cap, 0.5)).toBeUndefined(); // under a second: nothing asked yet
    const first = await hearUntil(cap, 1.2);
    expect(first).toBeDefined();
    first!.resolve(said("in the"));
    await flush();
    expect(el.value).toBe("Fix the bug in the");
    expect(el.selectionStart).toBe(el.value.length); // the caret follows the words
    const second = await hearUntil(cap, 2.5);
    second!.resolve(said("in the login page"));
    await flush();
    expect(el.value).toBe("Fix the bug in the login page");
    // The stop cancels nothing (no request is out) and the final transcript covers the whole recording.
    cap.pcm = new Int16Array(3 * 16000).fill(100);
    const final = await stopAndTranscribe();
    expect(pcmSamples(calls("transcribeDictation").at(-1)!)).toBe(3 * 16000);
    expect(el.value).toBe("Fix the bug in the login page"); // the preview stays while the final text is on its way
    final.resolve(said("in the login page."));
    await flush();
    expect(el.value).toBe("Fix the bug in the login page.");
    expect(isDictationActive()).toBe(false);
  });

  test("the mic works in a field that already has text: the words go at the caret, the text around them stays", async () => {
    c.live.current = true;
    const el = focused("Hello world");
    el.setSelectionRange(5, 5);
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 1.5))!.resolve(said("big"));
    await flush();
    expect(el.value).toBe("Hello big world");
    const final = await stopAndTranscribe();
    final.resolve(said("big"));
    await flush();
    expect(el.value).toBe("Hello big world");
  });

  test("a stop while a preview request is out cancels it, and the final request waits for that cancel", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    const partial = await hearUntil(cap, 1.5);
    expect(partial).toBeDefined();
    const before = c.transcribes.length;
    stopDictation();
    await flush();
    expect(calls("cancelDictationTranscribe").length).toBe(1);
    expect(c.transcribes.length).toBe(before + 1);
    c.transcribes.at(-1)!.resolve(said("all of it"));
    await flush();
    expect(el.value).toBe("all of it");
  });

  test("Escape takes the preview out again; so does a transcription that fails (its audio stays behind Try again)", async () => {
    c.live.current = true;
    const el = focused("Keep this");
    let cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 1.5))!.resolve(said("and this"));
    await flush();
    expect(el.value).toBe("Keep this and this");
    cancelDictation("escape");
    expect(el.value).toBe("Keep this");

    cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 1.5))!.resolve(said("more words"));
    await flush();
    expect(el.value).toBe("Keep this more words");
    const final = await stopAndTranscribe();
    final.reject(err("internal"));
    await flush();
    expect(el.value).toBe("Keep this");
    expect(retryNotice()).toBeDefined();
  });

  test("typing after the preview keeps it in place; typing into it hands the shown words to the user and the final text covers only the rest", async () => {
    c.live.current = true;
    const el = focused("Note:");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 1.0))!.resolve(said("first part"));
    await flush();
    expect(el.value).toBe("Note: first part");
    // The user types after the words: the preview is still ours.
    el.value += "!";
    el.selectionStart = el.selectionEnd = el.value.length;
    (await hearUntil(cap, 2.0))!.resolve(said("first part again"));
    await flush();
    expect(el.value).toBe("Note: first part again!"); // no space before the sentence mark
    // Now they edit inside the words: those words are theirs.
    el.value = "Note: FIRST part again!";
    cap.pcm = new Int16Array(5 * 16000).fill(100);
    const final = await stopAndTranscribe();
    // The shown words covered the first 2 s; the final text is the other 3 s, put at the end of the field.
    expect(pcmSamples(calls("transcribeDictation").at(-1)!)).toBe(3 * 16000);
    final.resolve(said("second part"));
    await flush();
    expect(el.value).toBe("Note: FIRST part again! second part");
  });

  test("a send that clears the box keeps the sent words out of the final text", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 2.0))!.resolve(said("send this"));
    await flush();
    expect(el.value).toBe("send this");
    el.value = ""; // the send button cleared the box
    el.selectionStart = el.selectionEnd = 0;
    await c.clock.advance(250);
    cap.pcm = new Int16Array(4 * 16000).fill(100);
    const final = await stopAndTranscribe();
    expect(pcmSamples(calls("transcribeDictation").at(-1)!)).toBe(2 * 16000);
    final.resolve(said("and then this"));
    await flush();
    expect(el.value).toBe("and then this");
  });

  test("a long recording is sent in pieces cut at a quiet point, so no preview request carries more than 24 s", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = (await startRecording(el)) as LiveCapture;
    releaseDictation();
    (await hearUntil(cap, 10))!.resolve(said("one"));
    await flush();
    const r = (await hearUntil(cap, 30))!;
    const [a, b] = cap.ranges.at(-1)!;
    expect(a).toBe(0);
    expect(b).toBe(30 * 16000);
    const sent = pcmSamples(calls("transcribeDictation").at(-1)!);
    expect(sent).toBeGreaterThanOrEqual(14 * 16000);
    expect(sent).toBeLessThanOrEqual(24 * 16000);
    r.resolve(said("one two"));
    await flush();
    // The next piece starts where the first was cut.
    (await hearUntil(cap, 31))!.resolve(said("three"));
    await flush();
    expect(cap.ranges.at(-1)![0]).toBe(sent);
    expect(el.value).toBe("one two three");
  });

  const FIRST = "I want to change the way the sidebar works.";
  const LATER = "Then open a pull request when you are done with it.";

  test("a final text that lost its beginning: the preview's words stay, and only the audio after them is asked again", async () => {
    c.live.current = true;
    const el = focused("Hi.");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 5))!.resolve(said(`${FIRST} Then open a pull`));
    await flush();
    cap.pcm = new Int16Array(7 * 16000).fill(100);
    const final = await stopAndTranscribe();
    expect(pcmSamples(calls("transcribeDictation").at(-1)!)).toBe(7 * 16000);
    final.resolve(said(LATER));
    await flush();
    expect(pcmSamples(calls("transcribeDictation").at(-1)!)).toBe(2 * 16000);
    expect(getDictationPhase()).toBe("transcribing");
    c.transcribes.at(-1)!.resolve(said("request when you are done with it."));
    await flush();
    expect(el.value).toBe(`Hi. ${FIRST} ${LATER}`);
    expect(isDictationActive()).toBe(false);
  });

  test("a final text that lost words but has more than the preview wins", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 10))!.resolve(said(`${FIRST} ${LATER}`));
    await flush();
    // It lost FIRST, a whole run the preview had; the preview lacks the longer end.
    const more = "After that we should also look at the menu, which never closes by itself, and at every button that has no label people can understand.";
    cap.pcm = new Int16Array(11 * 16000).fill(100);
    const before = c.transcribes.length;
    (await stopAndTranscribe()).resolve(said(`${LATER} ${more}`));
    await flush();
    expect(c.transcribes.length).toBe(before + 1);
    expect(el.value).toBe(`${LATER} ${more}`);
  });

  const spoken = (text: string, language: string): TranscribeResult => ({ text, language, noSpeech: false });
  const KOREAN = "사이드바가 작동하는 방식을 모두에게 더 쉽게 바꾸고 싶어요.";
  const MISHEARD = "I want to change the way the side bar works so that it is easier for everyone here";

  test("a preview in another language than the final text was misheard: the final text wins", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 6))!.resolve(spoken(MISHEARD, "en"));
    await flush();
    cap.pcm = new Int16Array(7 * 16000).fill(100);
    const before = c.transcribes.length;
    (await stopAndTranscribe()).resolve(spoken(KOREAN, "ko"));
    await flush();
    expect(c.transcribes.length).toBe(before + 1);
    expect(el.value).toBe(KOREAN);
  });

  test("so was an earlier preview answer: the newer one replaces it", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = (await startRecording(el)) as LiveCapture;
    releaseDictation();
    (await hearUntil(cap, 6))!.resolve(spoken(MISHEARD, "en"));
    await flush();
    (await hearUntil(cap, 7))!.resolve(spoken(KOREAN, "ko"));
    await flush();
    expect(el.value).toBe(KOREAN);
  });

  test("the audio after the kept words is asked for in their language", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 5))!.resolve(spoken(`${FIRST} Then open a pull`, "en"));
    await flush();
    cap.pcm = new Int16Array(7 * 16000).fill(100);
    (await stopAndTranscribe()).resolve(spoken(LATER, "en"));
    await flush();
    expect(decodeDictationBody(calls("transcribeDictation").at(-1)!.args[0] as Uint8Array)!.meta.languageHint).toBe("en");
    c.transcribes.at(-1)!.resolve(spoken("request when you are done with it.", "en"));
    await flush();
    expect(el.value).toBe(`${FIRST} ${LATER}`);
  });

  test("Escape during that second request drops everything, like during the first", async () => {
    c.live.current = true;
    const el = focused("Hi.");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 5))!.resolve(said(`${FIRST} Then open a pull`));
    await flush();
    cap.pcm = new Int16Array(7 * 16000).fill(100);
    (await stopAndTranscribe()).resolve(said(LATER));
    await flush();
    const rest = c.transcribes.at(-1)!;
    cancelDictation("escape");
    rest.resolve(said("request"));
    await flush();
    expect(el.value).toBe("Hi.");
  });

  test("a final answer of no speech does not take the preview's words away", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 5))!.resolve(said(FIRST));
    await flush();
    const final = await stopAndTranscribe();
    final.resolve({ text: "", language: null, noSpeech: true });
    await flush();
    expect(el.value).toBe(FIRST);
    expect(noticeTexts()).toEqual([]);
  });

  test("Try again keeps them too", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 5))!.resolve(said(`${FIRST} Then open a pull`));
    await flush();
    cap.pcm = new Int16Array(7 * 16000).fill(100);
    const final = await stopAndTranscribe();
    final.reject(err("internal"));
    await flush();
    retryDictation();
    await flush();
    c.transcribes.at(-1)!.resolve(said(LATER));
    await flush();
    c.transcribes.at(-1)!.resolve(said("request when you are done with it."));
    await flush();
    expect(el.value).toBe(`${FIRST} ${LATER}`);
  });

  test("a preview answer that lost words shown before leaves them, and the next request starts after their audio", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = (await startRecording(el)) as LiveCapture;
    releaseDictation();
    (await hearUntil(cap, 10))!.resolve(said(`${FIRST} ${LATER}`));
    await flush();
    (await hearUntil(cap, 12))!.resolve(said(`${LATER} And tell me.`));
    await flush();
    expect(el.value).toBe(`${FIRST} ${LATER}`);
    (await hearUntil(cap, 12.5))!.resolve(said("And tell me."));
    await flush();
    expect(cap.ranges.at(-1)).toEqual([10 * 16000, 12.5 * 16000]);
    expect(el.value).toBe(`${FIRST} ${LATER} And tell me.`);
  });

  test("a short piece after kept words is asked for in their language, so a final text without them is still caught", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    (await hearUntil(cap, 6))!.resolve(spoken(`${FIRST} ${LATER}`, "en"));
    await flush();
    (await hearUntil(cap, 7))!.resolve(spoken("And tell me.", "en"));
    await flush();
    const piece = (await hearUntil(cap, 8))!;
    expect(decodeDictationBody(calls("transcribeDictation").at(-1)!.args[0] as Uint8Array)!.meta.languageHint).toBe("en");
    piece.resolve(spoken("And tell me.", "en"));
    await flush();
    cap.pcm = new Int16Array(8 * 16000).fill(100);
    (await stopAndTranscribe()).resolve(spoken("And tell me.", "en"));
    await flush();
    expect(el.value).toBe(`${FIRST} ${LATER} And tell me.`);
  });

  test("a piece's answer that ends at its cut is whole: the words after the cut come with the next piece, once", async () => {
    c.live.current = true;
    const el = focused("");
    const cap = (await startRecording(el)) as LiveCapture;
    releaseDictation();
    (await hearUntil(cap, 23))!.resolve(said(`${FIRST} ${LATER}`));
    await flush();
    (await hearUntil(cap, 26))!.resolve(said(FIRST));
    await flush();
    (await hearUntil(cap, 27.5))!.resolve(said(LATER));
    await flush();
    expect(el.value).toBe(`${FIRST} ${LATER}`);
  });

  test("a capture that cannot give slices gets no preview: only the final request goes out", async () => {
    const el = focused("");
    const cap = await startRecording(el);
    releaseDictation();
    cap.secs = 5;
    await c.clock.advance(2000);
    expect(calls("transcribeDictation").length).toBe(0);
  });
});

describe("Enter while dictating: the words go in, then the Enter sends", () => {
  test("recording: stops, places the final text, then answers true", async () => {
    c.live.current = true;
    const el = focused("Please");
    const cap = await startRecording(el);
    releaseDictation();
    cap.secs = 1.5;
    await c.clock.advance(250);
    c.transcribes.at(-1)!.resolve(said("fix it"));
    await flush();
    expect(el.value).toBe("Please fix it");
    const done = finishDictationForSubmit(asEl(el));
    expect(done).not.toBeNull();
    expect(getDictationPhase()).toBe("transcribing");
    let ok: boolean | undefined;
    void done!.then((v) => (ok = v));
    await flush();
    expect(ok).toBeUndefined(); // not before the words are in
    c.transcribes.at(-1)!.resolve(said("fix it now"));
    await flush();
    expect(el.value).toBe("Please fix it now");
    expect(ok).toBe(true);
    expect(isDictationActive()).toBe(false);
  });

  test("starting: cancels quietly and answers true; another field or no session: null", async () => {
    const el = focused("x");
    expect(finishDictationForSubmit(asEl(el))).toBeNull();
    startDictation(target(el), "button");
    expect(finishDictationForSubmit(asEl(focused("other")))).toBeNull();
    const done = finishDictationForSubmit(asEl(el));
    expect(await done).toBe(true);
    expect(isDictationActive()).toBe(false);
    expect(noticeTexts()).toEqual([]);
  });

  test("a failed transcription answers false: the message is not sent without the words", async () => {
    const el = focused("");
    await startRecording(el);
    releaseDictation();
    const done = finishDictationForSubmit(asEl(el));
    await flush();
    c.transcribes.at(-1)!.reject(err("internal"));
    expect(await done).toBe(false);
    expect(retryNotice()).toBeDefined();
  });

  test("no speech answers true: the Enter sends what the box holds", async () => {
    const el = focused("typed");
    await startRecording(el);
    releaseDictation();
    const done = finishDictationForSubmit(asEl(el));
    await flush();
    c.transcribes.at(-1)!.resolve({ text: "", language: null, noSpeech: true });
    expect(await done).toBe(true);
    expect(el.value).toBe("typed");
  });
});
