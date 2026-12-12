// Test support for the consumers of the dictation controller (not a test file: bun discovers
// only `*.test.*`). It stands up the real controller with a fake clock, a fake microphone, a fake
// text field and a fake server, so a consumer's submit flow can be driven against the real
// `deliver()` rules. The controller's own suite keeps its richer copies of these fakes
// (`lib/dictation/controller.test.ts`); this one is the part the consumers' tests need.
import type { Task } from "../shared/types.ts";
import type { DictationStatus } from "../shared/dictation.ts";
import { setCaptureFactory, type Capture, type LevelSource } from "./lib/dictation/capture.ts";
import {
  __resetControllerForTests,
  __setControllerDepsForTests,
  releaseDictation,
  startDictation,
  stopDictation,
  type DictationTarget,
} from "./lib/dictation/controller.ts";
import {
  __resetDictationStoreForTests,
  __setDictationApiForTests,
  type DictationApi,
} from "./lib/dictation/store.ts";

export async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
export function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/** A fake clock: `advance(ms)` runs due timers in order, letting promises settle after each. */
export class Clock {
  t = 1000;
  private seq = 0;
  timers: Array<{ id: number; at: number; fn: () => void }> = [];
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

class FakeCapture implements Capture {
  audio = false;
  released = false;
  pcm = new Int16Array(16000).fill(100);
  private firstAudioFns = new Set<() => void>();
  private endedFns = new Set<() => void>();
  private limitFns = new Set<() => void>();
  level: LevelSource = { get: () => 0, subscribe: () => () => undefined };
  stop(): Int16Array {
    this.released = true;
    return this.pcm;
  }
  cancel(): void {
    this.released = true;
  }
  seconds(): number {
    return 1;
  }
  snapshot(maxSeconds: number): Int16Array {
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
  hear(): void {
    this.audio = true;
    for (const f of [...this.firstAudioFns]) f();
  }
}

/** A textarea as the controller sees it: a value, a caret, the attributes the `dictate` prop sets, a connected flag. */
export class FakeField {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  maxLength = -1;
  isConnected = true;
  disabled = false;
  readOnly = false;
  parentElement = null;
  inputs = 0;
  /** `data-dictation-kind` while the field's `dictate` prop is set; React removes it (undefined) when `dictate` becomes `null`. */
  dataset: { dictationKind?: string; dictationTask?: string } = { dictationKind: "prose" };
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

export interface TranscribeResult {
  text: string;
  language: string | null;
  noSpeech: boolean;
}

export interface Harness {
  clock: Clock;
  caps: FakeCapture[];
  /** One per `transcribeDictation` call, in order. */
  transcribes: Array<Deferred<TranscribeResult>>;
  /** Every `appendTaskDraft(taskId, text)` the controller made. */
  appends: Array<{ taskId: string; text: string }>;
  /** What `appendTaskDraft` does; the default echoes a task titled "Fix login". */
  appendImpl: { current: (id: string, text: string) => Promise<unknown> };
}

const READY: DictationStatus = {
  helper: "ok",
  settings: { enabled: true, model: "turbo", language: "auto", words: [] },
  models: [{ id: "turbo", state: "ready", receivedBytes: 574041195 }],
} as unknown as DictationStatus;

/** Install the fakes. Pair with `teardownHarness()` in `afterEach`. */
export function setupHarness(): Harness {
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
  const h: Harness = {
    clock,
    caps: [],
    transcribes: [],
    appends: [],
    appendImpl: { current: async (id) => ({ id, title: "Fix login" }) },
  };
  const api = {
    getDictation: async () => READY,
    putDictationSettings: async () => READY,
    startDictationModelDownload: async () => undefined,
    cancelDictationModelDownload: async () => undefined,
    removeDictationModel: async () => undefined,
    warmDictation: async () => undefined,
    detectDictationLanguage: async () => ({ language: null }),
    transcribeDictation: (_body: Uint8Array, signal?: AbortSignal) => {
      const d = deferred<TranscribeResult>();
      h.transcribes.push(d);
      signal?.addEventListener("abort", () => d.reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      return d.promise;
    },
    cancelDictationTranscribe: async () => undefined,
    openMicrophoneSettings: async () => undefined,
    appendTaskDraft: (taskId: string, text: string) => {
      h.appends.push({ taskId, text });
      return h.appendImpl.current(taskId, text);
    },
  };
  __setDictationApiForTests(api as unknown as DictationApi);
  setCaptureFactory(async () => {
    const fc = new FakeCapture();
    h.caps.push(fc);
    return fc;
  });
  return h;
}

export function teardownHarness(): void {
  __resetControllerForTests();
  __resetDictationStoreForTests();
  __setDictationApiForTests(null);
  setCaptureFactory(null);
}

export const asEl = (f: FakeField): HTMLTextAreaElement => f as unknown as HTMLTextAreaElement;
export const said = (text: string): TranscribeResult => ({ text, language: null, noSpeech: false });
export const taskOf = (over: Record<string, unknown> = {}): Task => ({ id: "t1", title: "Fix login", ...over }) as unknown as Task;

/** The user taps the mic on `f` and the first audio arrives: the recording is running (tap mode). */
export async function startRecording(h: Harness, f: FakeField, extra: Partial<DictationTarget> = {}): Promise<void> {
  startDictation({ el: asEl(f), kind: "prose", ...extra }, "button");
  await flush();
  h.caps.at(-1)!.hear();
  await h.clock.advance(100);
  releaseDictation(); // 100 ms: a tap, so the recording runs on
  await h.clock.advance(1000);
}

/**
 * The user dictates into `f` (a tap) and stops: the recording is over and the
 * transcribe request is in flight. Resolve `h.transcribes[n]` to land the words.
 */
export async function dictateAndStop(
  h: Harness,
  f: FakeField,
  extra: Partial<DictationTarget> = {},
): Promise<Deferred<TranscribeResult>> {
  const before = h.transcribes.length;
  await startRecording(h, f, extra);
  stopDictation();
  await flush();
  if (h.transcribes.length !== before + 1) throw new Error("the transcribe request never started");
  return h.transcribes[before]!;
}
