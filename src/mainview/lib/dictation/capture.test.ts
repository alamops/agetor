// Microphone capture (docs/plans/agetor-whisper.md §3.1, §3.3, §7.2, §7.3): the
// real `startCapture` against a fake browser (getUserMedia, AudioContext,
// AudioWorkletNode), so every refusal, every exit path and the wire format of
// what comes out are checked without a microphone.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DICTATION_LIMITS, decodeDictationBody, encodeDictationBody } from "../../../shared/dictation.ts";
import {
  CaptureError,
  WORKLET_SOURCE,
  captureSupported,
  drainCapture,
  mapCaptureError,
  setCaptureFactory,
  startCapture,
  type CaptureEnv,
  type CaptureErrorCode,
} from "./capture.ts";

// ---------------------------------------------------------------- fakes

class FakeTrack {
  stops = 0;
  /** Like a MediaStreamTrack: `stop()` ends it without an `ended` event, the device going away ends it with one. */
  readyState: "live" | "ended" = "live";
  muted = false;
  private listeners: Record<string, Array<() => void>> = {};
  stop(): void {
    this.stops++;
    this.readyState = "ended";
  }
  addEventListener(type: string, fn: () => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  private emit(type: string): void {
    for (const fn of this.listeners[type] ?? []) fn();
  }
  end(): void {
    this.readyState = "ended";
    this.emit("ended");
  }
  mute(): void {
    this.muted = true;
    this.emit("mute");
  }
  unmute(): void {
    this.muted = false;
    this.emit("unmute");
  }
}

interface EnvOptions {
  getUserMedia?: () => Promise<unknown>;
  /** Throw from `new AudioContext({sampleRate})` (the browser refuses the rate). */
  fixedRateThrows?: boolean;
  addModuleFails?: boolean;
  /** `resume()` never settles (a context the OS keeps suspended). */
  resumeHangs?: boolean;
  /** `createMediaStreamSource` throws on the 16 kHz context (WebKit with a mic at another rate). */
  sourceThrowsOnFixed?: boolean;
  sourceAlwaysThrows?: boolean;
  /** `connect` throws on the 16 kHz context. */
  connectThrowsOnFixed?: boolean;
  /** Runs inside `addModule` (the track can end while the graph is still being built). */
  onAddModule?: () => void;
  /** Timers the test advances by hand (`advance(ms)`), for the setup timeout and the stop grace. */
  manualTimers?: boolean;
  /** The worklet's messages wait in a queue until `flushQueue()` (a busy main thread). */
  holdMessages?: boolean;
}

/** The real worklet source, run against a fake `AudioWorkletProcessor` base. */
type Processor = { process(inputs: Float32Array[][]): boolean; port: { onmessage: ((ev: { data: unknown }) => void) | null } };
function loadProcessor(sampleRate: number, post: (data: unknown) => void): Processor {
  let Ctor: (new () => Processor) | undefined;
  class Base {
    port = { onmessage: null as ((ev: { data: unknown }) => void) | null, postMessage: (data: unknown) => post(data) };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", WORKLET_SOURCE)(
    Base,
    (_name: string, p: typeof Ctor) => {
      Ctor = p;
    },
    sampleRate,
  );
  return new Ctor!();
}

function makeEnv(opts: EnvOptions = {}) {
  const track = new FakeTrack();
  const log = {
    gumCalls: 0,
    gumConstraints: [] as unknown[],
    revoked: [] as string[],
    created: 0,
    ctxClosed: 0,
    ctxOptions: [] as unknown[],
    resumeCalls: 0,
    port: null as null | { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(data: unknown): void },
    statechange: [] as Array<() => void>,
    contexts: [] as Array<{ state: string }>,
    nodeOptions: [] as unknown[],
    flushRequests: 0,
    queue: [] as unknown[],
    processor: null as Processor | null,
  };
  // Timers the test controls, when asked.
  const clock = { at: 0, seq: 0, pending: [] as Array<{ id: number; at: number; fn: () => void }> };
  const advance = (ms: number): void => {
    const end = clock.at + ms;
    for (;;) {
      const due = clock.pending.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      clock.pending = clock.pending.filter((t) => t !== due);
      clock.at = due.at;
      due.fn();
    }
    clock.at = end;
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };

  class FakeContext {
    state: string;
    readonly fixed: boolean;
    readonly destination = {};
    readonly audioWorklet = {
      addModule: async (_url: string): Promise<void> => {
        opts.onAddModule?.();
        if (opts.addModuleFails) throw new Error("no module");
      },
    };
    constructor(options?: unknown) {
      log.ctxOptions.push(options);
      log.contexts.push(this);
      this.fixed = options !== undefined;
      if (opts.fixedRateThrows && this.fixed) throw new Error("rate refused");
      this.state = opts.resumeHangs ? "suspended" : "running";
    }
    addEventListener(type: string, fn: () => void): void {
      if (type === "statechange") log.statechange.push(fn);
    }
    createMediaStreamSource() {
      if (opts.sourceAlwaysThrows || (opts.sourceThrowsOnFixed && this.fixed)) throw new Error("rate mismatch");
      const fixed = this.fixed;
      return {
        connect() {
          if (opts.connectThrowsOnFixed && fixed) throw new Error("rate mismatch");
        },
        disconnect() {},
      };
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    async close(): Promise<void> {
      log.ctxClosed++;
      this.state = "closed";
    }
    resume(): Promise<void> {
      log.resumeCalls++;
      if (opts.resumeHangs) return new Promise<void>(() => undefined);
      this.state = "running";
      return Promise.resolve();
    }
  }
  class FakeNode {
    // The main-thread side of the port. `postMessage` reaches the real worklet's `onmessage`.
    readonly port = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      close() {},
      postMessage: (data: unknown): void => {
        log.flushRequests += (data as { flush?: boolean } | null)?.flush ? 1 : 0;
        this.processor.port.onmessage?.({ data });
      },
    };
    readonly processor: Processor;
    constructor(ctx: { fixed: boolean }, _name: string, options: unknown) {
      log.nodeOptions.push(options);
      log.port = this.port;
      // Messages the worklet posts reach the main thread's `onmessage` (nothing once it is cleared or closed).
      const deliver = (data: unknown): void => {
        if (opts.holdMessages) log.queue.push(data);
        else this.port.onmessage?.({ data });
      };
      this.processor = loadProcessor(ctx.fixed ? 16000 : 48000, deliver);
      log.processor = this.processor;
    }
    connect() {}
    disconnect() {}
  }
  let t = 0;
  const env = {
    mediaDevices: {
      getUserMedia: (c: unknown) => {
        log.gumCalls++;
        log.gumConstraints.push(c);
        return (opts.getUserMedia ?? (async () => stream))();
      },
    },
    AudioContext: FakeContext,
    AudioWorkletNode: FakeNode,
    createObjectURL: () => {
      log.created++;
      return "blob:worklet";
    },
    revokeObjectURL: (u: string) => {
      log.revoked.push(u);
    },
    now: () => (t += 100),
    ...(opts.manualTimers
      ? {
          setTimeout: (fn: () => void, ms: number) => {
            const id = ++clock.seq;
            clock.pending.push({ id, at: clock.at + ms, fn });
            return id;
          },
          clearTimeout: (id: number) => {
            clock.pending = clock.pending.filter((x) => x.id !== id);
          },
        }
      : {}),
  } as unknown as CaptureEnv;
  const post = (data: unknown): void => log.port?.onmessage?.({ data });
  /** Run what the microphone delivers through the real worklet, 128 samples at a time. */
  const feed = (x: Float32Array): void => {
    for (let i = 0; i < x.length; i += 128) log.processor!.process([[x.subarray(i, i + 128)]]);
  };
  /** A stereo interface: what the worklet sees depends on the node's channel options, as in a browser. */
  const feedStereo = (l: Float32Array, r: Float32Array): void => {
    const o = log.nodeOptions[0] as { channelCount?: number; channelCountMode?: string };
    const explicitMono = o.channelCountMode === "explicit" && o.channelCount === 1;
    for (let i = 0; i < l.length; i += 128) {
      const a = l.subarray(i, i + 128);
      const b = r.subarray(i, i + 128);
      if (explicitMono) log.processor!.process([[a.map((v, k) => (v + b[k]!) / 2)]]);
      else log.processor!.process([[a, b]]);
    }
  };
  const flushQueue = (): void => {
    for (const data of log.queue.splice(0)) log.port?.onmessage?.({ data });
  };
  return { env, track, log, post, stream, advance, feed, feedStereo, flushQueue };
}

function block(value: number, n = 1024): Float32Array {
  return new Float32Array(n).fill(value);
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => setCaptureFactory(null));
afterEach(() => setCaptureFactory(null));

// ---------------------------------------------------------------- refusals

describe("getUserMedia refusals map to a capture error code (7.3)", () => {
  const table: Array<[string, CaptureErrorCode]> = [
    ["NotAllowedError", "denied"],
    ["SecurityError", "denied"],
    ["PermissionDeniedError", "denied"],
    ["NotFoundError", "no-device"],
    ["OverconstrainedError", "no-device"],
    ["DevicesNotFoundError", "no-device"],
    ["NotReadableError", "busy"],
    ["AbortError", "busy"],
    ["TrackStartError", "busy"],
    ["TypeError", "failed"],
    ["SomethingElse", "failed"],
  ];
  for (const [name, code] of table) {
    test(`${name} -> ${code}`, async () => {
      expect(mapCaptureError({ name })).toBe(code);
      const { env, log } = makeEnv({
        getUserMedia: async () => {
          throw Object.assign(new Error(`${name} message`), { name });
        },
      });
      const err = await startCapture({ env }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CaptureError);
      expect((err as CaptureError).code).toBe(code);
      expect((err as CaptureError).message).toBe(`${name} message`);
      expect(log.gumCalls).toBe(1);
    });
  }

  test("mapCaptureError keeps a CaptureError's own code and survives junk", () => {
    expect(mapCaptureError(new CaptureError("busy"))).toBe("busy");
    expect(mapCaptureError(null)).toBe("failed");
    expect(mapCaptureError(undefined)).toBe("failed");
    expect(mapCaptureError("NotAllowedError")).toBe("failed");
  });

  test("an insecure window (no navigator.mediaDevices) is unsupported, and the mic is never touched", async () => {
    const { env, log } = makeEnv();
    const insecure = { ...env, mediaDevices: undefined } as CaptureEnv;
    expect(captureSupported(insecure)).toBe(false);
    const err = await startCapture({ env: insecure }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("unsupported");
    expect(log.gumCalls).toBe(0);
  });

  test("no AudioContext or no AudioWorkletNode is unsupported too, before getUserMedia", async () => {
    const { env, log } = makeEnv();
    for (const missing of ["AudioContext", "AudioWorkletNode"] as const) {
      const partial = { ...env, [missing]: undefined } as CaptureEnv;
      expect(captureSupported(partial)).toBe(false);
      const err = await startCapture({ env: partial }).catch((e: unknown) => e);
      expect((err as CaptureError).code).toBe("unsupported");
    }
    expect(log.gumCalls).toBe(0);
    expect(captureSupported(env)).toBe(true);
  });

  test("asks for one mono channel without echo cancellation or noise suppression (macOS voice processing is slow to open)", async () => {
    const { env, log } = makeEnv();
    const capture = await startCapture({ env });
    expect(log.gumConstraints).toEqual([{ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false } }]);
    capture.cancel();
  });
});

// ---------------------------------------------------------------- recording

describe("the start does not wait for one thing after another", () => {
  test("the audio context, the worklet and the output start in the same task as the mic request", async () => {
    const gate = deferred<unknown>();
    let modules = 0;
    const t = makeEnv({ getUserMedia: () => gate.promise, onAddModule: () => modules++, resumeHangs: true });
    const ac = new AbortController();
    const p = startCapture({ env: t.env, signal: ac.signal });
    // No await yet: everything below happened inside the call, so inside the user's press.
    expect(t.log.gumCalls).toBe(1);
    expect(t.log.contexts.length).toBe(1);
    expect(modules).toBe(1);
    expect(t.log.resumeCalls).toBe(1);
    ac.abort();
    gate.resolve(t.stream);
    await expect(p).rejects.toBeInstanceOf(CaptureError);
  });

  test("the setup timeout does not run while the permission prompt is up", async () => {
    const gate = deferred<unknown>();
    const t = makeEnv({ getUserMedia: () => gate.promise, manualTimers: true });
    const p = startCapture({ env: t.env });
    t.advance(60_000);
    gate.resolve(t.stream);
    const capture = await p;
    expect(t.track.stops).toBe(0);
    capture.cancel();
  });
});

describe("recording: 16 kHz mono Int16, held in memory", () => {
  test("opens a 16 kHz context and loads the worklet from a blob", async () => {
    const { env, log } = makeEnv();
    const capture = await startCapture({ env });
    expect(log.ctxOptions).toEqual([{ sampleRate: DICTATION_LIMITS.sampleRate }]);
    expect(log.created).toBe(1);
    capture.cancel();
  });

  test("float blocks become little-endian-ready Int16 with the full range and clamping", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    post(Float32Array.from([0, 0.5, -0.5, 1, -1, 2, -2, 0.25]));
    const pcm = capture.stop();
    expect(Array.from(pcm)).toEqual([0, Math.round(0.5 * 0x7fff), -0x4000, 0x7fff, -0x8000, 0x7fff, -0x8000, Math.round(0.25 * 0x7fff)]);
    expect(pcm).toBeInstanceOf(Int16Array);
  });

  test("what stop() returns frames into the wire body and back, byte for byte", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    post(block(0.3));
    post(block(-0.3, 500));
    const pcm = capture.stop();
    expect(pcm.length).toBe(1524);
    const body = encodeDictationBody({ requestId: "r1", languageHint: null, projectWords: ["agetor"] }, pcm);
    const decoded = decodeDictationBody(body);
    expect(decoded).not.toBeNull();
    expect(decoded!.pcm.length).toBe(pcm.length * 2);
    expect(Array.from(new Int16Array(decoded!.pcm.buffer, decoded!.pcm.byteOffset, pcm.length))).toEqual(Array.from(pcm));
  });

  test("first audio fires once, hasAudio flips, and a late listener runs at once", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    expect(capture.hasAudio()).toBe(false);
    expect(capture.seconds()).toBe(0);
    post(block(0.1));
    post(block(0.1));
    expect(first).toBe(1);
    expect(capture.hasAudio()).toBe(true);
    let late = 0;
    capture.onFirstAudio(() => late++);
    expect(late).toBe(1);
    expect(capture.seconds()).toBeCloseTo(2048 / DICTATION_LIMITS.sampleRate);
    capture.cancel();
  });

  test("snapshot copies the first seconds without disturbing the recording", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    for (let i = 0; i < 20; i++) post(block(0.5));
    const snap = capture.snapshot(0.5);
    expect(snap.length).toBe(8000);
    expect(snap[0]).toBe(Math.round(0.5 * 0x7fff));
    expect(capture.snapshot(1000).length).toBe(20 * 1024);
    expect(capture.snapshot(-3).length).toBe(0);
    expect(capture.stop().length).toBe(20 * 1024);
  });

  test("the level rises with loud blocks, falls gradually, and is announced at most every 50 ms", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    const seen: number[] = [];
    const off = capture.level.subscribe((v) => seen.push(v));
    post(block(0.5));
    expect(capture.level.get()).toBeGreaterThan(0.9);
    post(block(0));
    const afterQuiet = capture.level.get();
    expect(afterQuiet).toBeLessThan(1);
    expect(afterQuiet).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(0);
    off();
    const count = seen.length;
    post(block(0.5));
    expect(seen.length).toBe(count);
    capture.cancel();
  });

  test("a throwing listener never stops the others or the audio", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { env, post } = makeEnv();
      const capture = await startCapture({ env });
      let ok = 0;
      capture.onFirstAudio(() => {
        throw new Error("boom");
      });
      capture.onFirstAudio(() => ok++);
      capture.level.subscribe(() => {
        throw new Error("boom");
      });
      post(block(0.2));
      expect(ok).toBe(1);
      expect(capture.seconds()).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalled();
      capture.cancel();
    } finally {
      warn.mockRestore();
    }
  });

  test("a non-Float32 message is ignored", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    post("nope");
    post(new Int16Array(10));
    expect(capture.hasAudio()).toBe(false);
    capture.cancel();
  });

  test("the 10-minute cap: no more audio is kept and the limit is signalled once", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    let limits = 0;
    capture.onLimit(() => limits++);
    const minute = new Float32Array(DICTATION_LIMITS.sampleRate * 60).fill(0.1);
    for (let i = 0; i < DICTATION_LIMITS.maxSeconds / 60 - 1; i++) post(minute);
    expect(limits).toBe(0);
    post(minute);
    expect(limits).toBe(1);
    post(minute);
    expect(limits).toBe(1);
    expect(capture.seconds()).toBe(DICTATION_LIMITS.maxSeconds);
    let late = 0;
    capture.onLimit(() => late++);
    expect(late).toBe(1);
    expect(capture.stop().length).toBe(DICTATION_LIMITS.maxSeconds * DICTATION_LIMITS.sampleRate);
  });
});

// ---------------------------------------------------------------- release

describe("the mic is released on every exit (7.1)", () => {
  test("stop(): tracks stopped, blob revoked, context closed, same samples on a second call, later blocks dropped", async () => {
    const { env, track, log, post } = makeEnv();
    const capture = await startCapture({ env });
    post(block(0.5));
    const pcm = capture.stop();
    expect(pcm.length).toBe(1024);
    expect(capture.stop()).toBe(pcm);
    expect(track.stops).toBe(1);
    expect(log.revoked).toEqual(["blob:worklet"]);
    expect(log.ctxClosed).toBe(1);
    post(block(0.5));
    expect(capture.stop()).toBe(pcm);
    expect(capture.stop().length).toBe(1024);
  });

  test("cancel() drops the audio, releases once, and a stop() after it is empty", async () => {
    const { env, track, log, post } = makeEnv();
    const capture = await startCapture({ env });
    post(block(0.2));
    capture.cancel();
    capture.cancel();
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
    expect(log.revoked.length).toBe(1);
    expect(capture.stop().length).toBe(0);
    expect(capture.seconds()).toBe(0);
  });

  test("an ended track fires onEnded, but stop() and cancel() do not", async () => {
    const a = makeEnv();
    const capA = await startCapture({ env: a.env });
    let endedA = 0;
    capA.onEnded(() => endedA++);
    a.track.end();
    expect(endedA).toBe(1);
    capA.stop();
    a.track.end();
    expect(endedA).toBe(1);

    const b = makeEnv();
    const capB = await startCapture({ env: b.env });
    let endedB = 0;
    capB.onEnded(() => endedB++);
    capB.cancel();
    b.track.end();
    expect(endedB).toBe(0);
  });

  test("a context that is closed or interrupted by the OS fires onEnded; a running one does not", async () => {
    for (const [state, fires] of [["running", 0], ["suspended", 0], ["closed", 1], ["interrupted", 1]] as const) {
      const { env, log } = makeEnv();
      const capture = await startCapture({ env });
      let ended = 0;
      capture.onEnded(() => ended++);
      log.contexts[0]!.state = state;
      for (const fn of log.statechange) fn();
      expect(ended).toBe(fires);
      capture.cancel();
    }
  });

  test("a failure while setting up the graph stops the stream and revokes the blob", async () => {
    const { env, track, log } = makeEnv({ addModuleFails: true });
    const err = await startCapture({ env }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("failed");
    expect(track.stops).toBe(1);
    expect(log.revoked).toEqual(["blob:worklet"]);
    expect(log.ctxClosed).toBe(1);
  });

  test("a resume() that never settles rejects after the setup timeout with everything released", async () => {
    const { env, track, log } = makeEnv({ resumeHangs: true });
    const err = await startCapture({ env, setupTimeoutMs: 20 }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("failed");
    expect((err as CaptureError).message).toContain("timed out");
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
    expect(log.revoked).toEqual(["blob:worklet"]);
  });

  test("aborting during a hung resume() rejects at once and releases the mic", async () => {
    const { env, track, log } = makeEnv({ resumeHangs: true });
    const ac = new AbortController();
    const p = startCapture({ env, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 10));
    expect(log.resumeCalls).toBe(2); // the head start, and again once the mic is there
    expect(track.stops).toBe(0);
    ac.abort();
    const err = await p.catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("failed");
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
  });

  test("an abort while the permission prompt is up releases the stream the moment it arrives", async () => {
    const track = new FakeTrack();
    const gate = deferred<unknown>();
    const { env, log } = makeEnv({ getUserMedia: () => gate.promise });
    const ac = new AbortController();
    const p = startCapture({ env, signal: ac.signal });
    ac.abort();
    expect(log.ctxClosed).toBe(1); // the graph prepared meanwhile does not wait for the prompt's answer
    expect(log.revoked).toEqual(["blob:worklet"]);
    gate.resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
    await expect(p).rejects.toBeInstanceOf(CaptureError);
    expect(track.stops).toBe(1);
  });

  test("a refused mic closes the audio graph that was prepared while it was asked for", async () => {
    const { env, log } = makeEnv({ getUserMedia: async () => { throw new DOMException("no", "NotAllowedError"); } });
    const err = await startCapture({ env }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("denied");
    expect(log.contexts.length).toBe(1);
    expect(log.ctxClosed).toBe(1);
    expect(log.revoked).toEqual(["blob:worklet"]);
  });

  test("a refused mic is reported as refused even when the audio graph fails first", async () => {
    const { env } = makeEnv({ addModuleFails: true, getUserMedia: async () => { throw new DOMException("no", "NotAllowedError"); } });
    const err = await startCapture({ env }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("denied");
  });

  test("a signal already aborted never reaches getUserMedia", async () => {
    const { env, log } = makeEnv();
    const ac = new AbortController();
    ac.abort();
    await expect(startCapture({ env, signal: ac.signal })).rejects.toBeInstanceOf(CaptureError);
    expect(log.gumCalls).toBe(0);
  });
});

// ---------------------------------------------------------------- the end of a recording (R-M8)

/** Stage-1 shape: the method under test, or the plain `stop()` where it does not exist yet. */
function drain(c: { stop(): Int16Array; stopAndDrain?: () => Promise<Int16Array> }): Promise<Int16Array> {
  return typeof c.stopAndDrain === "function" ? c.stopAndDrain() : Promise.resolve(c.stop());
}

/** Settle microtasks (a promise handed back after a timer ran). */
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("stopAndDrain keeps listening briefly and flushes the partial block (R-M8)", () => {
  const samples = (n: number, v = 0.25): Float32Array => new Float32Array(n).fill(v);

  test("the 56 ms the worklet still holds when stop is pressed (896 samples) is in the result", async () => {
    const { env, advance, feed } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    feed(samples(3 * 1024 + 896));
    expect(capture.seconds()).toBe((3 * 1024) / 16000);
    const p = drain(capture);
    advance(150);
    const pcm = await p;
    expect(pcm.length).toBe(3 * 1024 + 896);
    expect(pcm[pcm.length - 1]).toBe(Math.round(0.25 * 0x7fff));
  });

  test("a recording that ends on a block boundary gets no extra samples", async () => {
    const { env, advance, feed } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    feed(samples(3 * 1024));
    const p = drain(capture);
    advance(150);
    expect((await p).length).toBe(3 * 1024);
  });

  test("audio that arrives after the press, inside the grace window, is kept", async () => {
    const { env, advance, feed } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    feed(samples(2 * 1024, 0.1));
    const p = drain(capture);
    advance(100);
    feed(samples(1024 + 500, 0.4));
    advance(50);
    const pcm = await p;
    expect(pcm.length).toBe(2 * 1024 + 1024 + 500);
    expect(pcm[2 * 1024]).toBe(Math.round(0.4 * 0x7fff));
  });

  test("blocks still queued behind a busy main thread when stop is pressed are not lost", async () => {
    const { env, advance, feed, flushQueue } = makeEnv({ manualTimers: true, holdMessages: true });
    const capture = await startCapture({ env });
    feed(samples(3 * 1024 + 300));
    expect(capture.seconds()).toBe(0);
    const p = drain(capture);
    flushQueue();
    advance(150);
    // The flushed tail and its acknowledgement queue behind the busy thread too.
    flushQueue();
    expect((await p).length).toBe(3 * 1024 + 300);
  });

  test("nothing is released before the grace window ends, then everything is, once", async () => {
    const { env, track, log, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let settled = false;
    const p = drain(capture).then((r) => {
      settled = true;
      return r;
    });
    advance(149);
    await tick();
    expect(settled).toBe(false);
    expect(track.stops).toBe(0);
    expect(log.ctxClosed).toBe(0);
    expect(log.revoked).toEqual([]);
    advance(1);
    await p;
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
    expect(log.revoked).toEqual(["blob:worklet"]);
    expect(log.flushRequests).toBe(1);
  });

  test("the flush request goes out once the grace is over, not before", async () => {
    const { env, log, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    const p = drain(capture);
    advance(149);
    expect(log.flushRequests).toBe(0);
    advance(1);
    expect(log.flushRequests).toBe(1);
    await p;
  });

  test("a worklet that never acknowledges the flush ends the wait after 100 ms more, with what arrived", async () => {
    const { env, track, post, log, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    post(samples(1024));
    // A dead worklet: the flush request goes nowhere.
    log.port!.postMessage = () => undefined;
    const p = drain(capture);
    advance(150);
    expect(track.stops).toBe(0);
    advance(99);
    expect(track.stops).toBe(0);
    advance(1);
    expect((await p).length).toBe(1024);
    expect(track.stops).toBe(1);
  });

  test("a second call returns the same promise, and stop() afterwards returns the same samples", async () => {
    const { env, advance, post } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    post(samples(1024));
    const a = drain(capture);
    const b = drain(capture);
    expect(b).toBe(a);
    advance(150);
    const pcm = await a;
    expect(await drain(capture)).toBe(pcm);
    expect(capture.stop()).toBe(pcm);
  });

  test("cancel() during the grace releases at once and the drain settles empty", async () => {
    const { env, track, log, post, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    post(samples(1024));
    const p = drain(capture);
    capture.cancel();
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
    expect((await p).length).toBe(0);
    advance(500);
    expect(track.stops).toBe(1);
    expect(log.flushRequests).toBe(0);
  });

  test("stop() during the grace releases at once and the drain settles with the same samples", async () => {
    const { env, track, post, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    post(samples(1024));
    const p = drain(capture);
    const hard = capture.stop();
    expect(track.stops).toBe(1);
    expect(hard.length).toBe(1024);
    expect(await p).toBe(hard);
    advance(500);
    expect(track.stops).toBe(1);
  });

  test("a mic that goes away during the grace is released at once; onEnded stays quiet because the user already stopped", async () => {
    const { env, track, log, post, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let ended = 0;
    capture.onEnded(() => ended++);
    post(samples(1024));
    const p = drain(capture);
    track.end();
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
    expect((await p).length).toBe(1024);
    expect(ended).toBe(0);
    advance(500);
    expect(log.flushRequests).toBe(0);
  });

  test("a context closed or interrupted during the grace ends it the same way", async () => {
    for (const state of ["closed", "interrupted"]) {
      const { env, track, log, post } = makeEnv({ manualTimers: true });
      const capture = await startCapture({ env });
      post(samples(1024));
      const p = drain(capture);
      log.contexts[0]!.state = state;
      for (const fn of log.statechange) fn();
      expect((await p).length).toBe(1024);
      expect(track.stops).toBe(1);
    }
  });

  test("a recording already at the 10-minute cap has nothing to wait for: it settles with the cap, timers untouched", async () => {
    const { env, track, post } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let limits = 0;
    capture.onLimit(() => limits++);
    const minute = new Float32Array(DICTATION_LIMITS.sampleRate * 60).fill(0.1);
    for (let i = 0; i < DICTATION_LIMITS.maxSeconds / 60; i++) post(minute);
    expect(limits).toBe(1);
    const pcm = await drain(capture);
    expect(pcm.length).toBe(DICTATION_LIMITS.maxSeconds * DICTATION_LIMITS.sampleRate);
    expect(track.stops).toBe(1);
    expect(limits).toBe(1);
  });

  test("the cap reached during the grace ends it at once, holds the cap, and does not announce a limit nobody is waiting for", async () => {
    const { env, track, post, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let limits = 0;
    capture.onLimit(() => limits++);
    const minute = new Float32Array(DICTATION_LIMITS.sampleRate * 60).fill(0.1);
    for (let i = 0; i < DICTATION_LIMITS.maxSeconds / 60 - 1; i++) post(minute);
    post(samples(DICTATION_LIMITS.sampleRate * 30));
    const p = drain(capture);
    post(minute);
    expect(track.stops).toBe(1);
    expect((await p).length).toBe(DICTATION_LIMITS.maxSeconds * DICTATION_LIMITS.sampleRate);
    expect(limits).toBe(0);
    advance(500);
  });

  test("listeners hear nothing from a capture that is draining (the session is already stopping)", async () => {
    const { env, post, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let levels = 0;
    let first = 0;
    capture.level.subscribe(() => levels++);
    capture.onFirstAudio(() => first++);
    const p = drain(capture);
    post(samples(1024, 0.5));
    advance(150);
    await p;
    expect(levels).toBe(0);
    expect(first).toBe(0);
  });

  test("stopAndDrain after stop() or cancel() settles with that result", async () => {
    const a = makeEnv({ manualTimers: true });
    const capA = await startCapture({ env: a.env });
    a.post(samples(1024));
    const hard = capA.stop();
    expect(await drain(capA)).toBe(hard);

    const b = makeEnv({ manualTimers: true });
    const capB = await startCapture({ env: b.env });
    b.post(samples(1024));
    capB.cancel();
    expect((await drain(capB)).length).toBe(0);
  });
});

describe("drainCapture falls back to stop() for a capture that has no stopAndDrain", () => {
  test("a bare capture is stopped and its samples returned", async () => {
    const pcm = new Int16Array([1, 2, 3]);
    let stops = 0;
    const bare = {
      stop: () => {
        stops++;
        return pcm;
      },
    };
    expect(await drainCapture(bare)).toBe(pcm);
    expect(stops).toBe(1);
  });

  test("a real capture is drained, not hard-stopped", async () => {
    const { env, advance, feed } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    feed(new Float32Array(1024 + 896).fill(0.25));
    const p = drainCapture(capture);
    advance(150);
    expect((await p).length).toBe(1024 + 896);
  });
});

// ---------------------------------------------------------------- a mic that delivers nothing (R-S6)

describe("a microphone that delivers nothing does not look like it is recording (R-S6)", () => {
  test("blocks of digital silence from a muted track are kept but are not first audio", async () => {
    const { env, post, track } = makeEnv();
    track.muted = true;
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    post(block(0));
    post(block(0));
    post(block(0));
    expect(first).toBe(0);
    expect(capture.hasAudio()).toBe(false);
    capture.cancel();
  });

  test("the first block with any non-zero sample is first audio, once", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    post(block(0));
    const faint = block(0);
    faint[700] = 0.0003;
    post(faint);
    expect(first).toBe(1);
    expect(capture.hasAudio()).toBe(true);
    post(block(0.3));
    expect(first).toBe(1);
    let late = 0;
    capture.onFirstAudio(() => late++);
    expect(late).toBe(1);
    // The silence before it is part of the recording, so timing is faithful.
    expect(capture.seconds()).toBe(3 * 1024 / 16000);
    capture.cancel();
  });

  test("a track that ended while the graph was being built is refused, and everything is released", async () => {
    const t0 = makeEnv({
      onAddModule: () => {
        // The device went away after getUserMedia and before the listeners existed.
        env0.track.readyState = "ended";
      },
    });
    const env0 = t0;
    const err = await startCapture({ env: t0.env }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CaptureError);
    expect((err as CaptureError).code).toBe("no-device");
    expect(t0.track.stops).toBe(1);
    expect(t0.log.ctxClosed).toBe(1);
    expect(t0.log.revoked).toEqual(["blob:worklet"]);
  });

  test("a stream with no audio track is refused too", async () => {
    const track = new FakeTrack();
    const empty = { getTracks: () => [track], getAudioTracks: () => [] };
    const { env, log } = makeEnv({ getUserMedia: async () => empty });
    const err = await startCapture({ env }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("no-device");
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(1);
  });

  test("a live track passes the check", async () => {
    const { env, track } = makeEnv();
    const capture = await startCapture({ env });
    expect(track.readyState).toBe("live");
    capture.cancel();
  });

  test("mute and unmute are tracked, and each change is announced once", async () => {
    const { env, track } = makeEnv();
    const capture = await startCapture({ env });
    expect(capture.muted!()).toBe(false);
    const seen: boolean[] = [];
    capture.onMuteChange!((m) => seen.push(m));
    track.mute();
    expect(capture.muted!()).toBe(true);
    track.mute();
    track.unmute();
    expect(capture.muted!()).toBe(false);
    expect(seen).toEqual([true, false]);
    capture.cancel();
  });

  test("a track that is already muted when the capture opens reports it", async () => {
    const t = makeEnv();
    t.track.muted = true;
    const capture = await startCapture({ env: t.env });
    expect(capture.muted!()).toBe(true);
    capture.cancel();
  });

  test("a mute listener that is removed hears nothing more, and a throwing one does not stop the others", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { env, track } = makeEnv();
      const capture = await startCapture({ env });
      let a = 0;
      let b = 0;
      const off = capture.onMuteChange!(() => a++);
      capture.onMuteChange!(() => {
        throw new Error("boom");
      });
      capture.onMuteChange!(() => b++);
      track.mute();
      off();
      track.unmute();
      expect([a, b]).toEqual([1, 2]);
      capture.cancel();
    } finally {
      warn.mockRestore();
    }
  });

  test("after stop() or cancel() the track events no longer reach listeners", async () => {
    const { env, track } = makeEnv();
    const capture = await startCapture({ env });
    let n = 0;
    capture.onMuteChange!(() => n++);
    capture.cancel();
    track.mute();
    expect(n).toBe(0);
  });
});

// ---------------------------------------------------------------- a live mic that delivers exact zeros (R2-M4)

describe("a live, unmuted microphone that delivers blocks is never refused for sending zeros (R2-M4)", () => {
  const SECOND = DICTATION_LIMITS.sampleRate;
  /** `n` worklet blocks (64 ms each) of exact zeros, through the real worklet. */
  const zeros = (n: number): Float32Array => new Float32Array(n * 1024);

  test("exact-zero blocks from a live unmuted track reach onFirstAudio with the first block, once", async () => {
    const { env, feed, track } = makeEnv();
    const capture = await startCapture({ env });
    expect(track.readyState).toBe("live");
    expect(track.muted).toBe(false);
    let first = 0;
    capture.onFirstAudio(() => first++);
    expect(capture.hasAudio()).toBe(false);
    feed(zeros(1)); // 64 ms of exact zeros through the real worklet
    expect(first).toBe(1);
    expect(capture.hasAudio()).toBe(true);
    feed(zeros(16));
    expect(first).toBe(1);
    // A late listener runs at once, and the zeros are part of the recording (the timer counts from the open).
    let late = 0;
    capture.onFirstAudio(() => late++);
    expect(late).toBe(1);
    expect(capture.seconds()).toBe(17 * 1024 / SECOND);
    capture.cancel();
  });

  test("a speech block after the zeros does not fire first audio a second time, and the seconds stay faithful", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    for (let i = 0; i < 32; i++) post(block(0)); // 2.05 s of zeros
    expect(first).toBe(1);
    post(block(0.3));
    expect(first).toBe(1);
    // Leading zeros stay in the audio and in the timer: seconds() counts every sample recorded since the open
    // (what the R-S6 test above pins), so the timer shows 2.1 s, not 0.06 s.
    expect(capture.seconds()).toBe(33 * 1024 / SECOND);
    capture.cancel();
  });

  test("a muted track delivering zeros never fires first audio, and muted() says so from the open", async () => {
    const t = makeEnv();
    t.track.muted = true;
    const capture = await startCapture({ env: t.env });
    expect(capture.muted!()).toBe(true);
    let first = 0;
    capture.onFirstAudio(() => first++);
    t.feed(zeros(80)); // 5.12 s
    expect(first).toBe(0);
    expect(capture.hasAudio()).toBe(false);
    expect(capture.seconds()).toBe(80 * 1024 / SECOND);
    capture.cancel();
  });

  test("zeros count only while the track is unmuted", async () => {
    const { env, track, feed } = makeEnv();
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    track.mute();
    feed(zeros(48)); // muted: nothing counts
    expect(first).toBe(0);
    track.unmute();
    feed(zeros(1));
    expect(first).toBe(1);
    capture.cancel();
  });

  test("a muted track that delivers a real signal still counts it as audio (a stale mute flag must not hide speech)", async () => {
    const { env, track, post } = makeEnv();
    const capture = await startCapture({ env });
    track.mute();
    let first = 0;
    capture.onFirstAudio(() => first++);
    post(block(0.2));
    expect(first).toBe(1);
    capture.cancel();
  });

  test("a dead source stays dead: no blocks at all never fires first audio", async () => {
    const { env } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    expect(capture.hasAudio()).toBe(false);
    expect(capture.seconds()).toBe(0);
    expect(first).toBe(0);
    capture.cancel();
  });

  test("a track that ended is dead even if blocks keep coming: zeros after the end never fire first audio", async () => {
    const { env, track, feed } = makeEnv();
    const capture = await startCapture({ env });
    let first = 0;
    let ended = 0;
    capture.onFirstAudio(() => first++);
    capture.onEnded(() => ended++);
    track.end();
    expect(ended).toBe(1);
    feed(zeros(48));
    expect(first).toBe(0);
    expect(capture.hasAudio()).toBe(false);
    capture.cancel();
  });

  test("the zero rule is silent while draining, but a drained recording still reports it heard the mic", async () => {
    const { env, post, advance } = makeEnv({ manualTimers: true });
    const capture = await startCapture({ env });
    let first = 0;
    capture.onFirstAudio(() => first++);
    const drained = capture.stopAndDrain!();
    for (let i = 0; i < 2; i++) post(block(0)); // the first blocks arrive inside the grace window
    expect(first).toBe(0);
    advance(150);
    advance(100);
    const pcm = await drained;
    expect(pcm.length).toBe(2 * 1024);
    expect(first).toBe(0);
    expect(capture.hasAudio()).toBe(true);
  });

  test("the 10-minute cap still signals once for a recording of zeros, and first audio fired once on the way", async () => {
    const { env, post } = makeEnv();
    const capture = await startCapture({ env });
    let first = 0;
    let limits = 0;
    capture.onFirstAudio(() => first++);
    capture.onLimit(() => limits++);
    const minute = new Float32Array(SECOND * 60);
    for (let i = 0; i < DICTATION_LIMITS.maxSeconds / 60; i++) post(minute);
    expect(first).toBe(1);
    expect(limits).toBe(1);
    expect(capture.seconds()).toBe(DICTATION_LIMITS.maxSeconds);
    post(minute);
    expect(limits).toBe(1);
    capture.cancel();
  });

  test("the early-detect snapshot of a recording of zeros has the asked length, all zeros", async () => {
    const { env, feed } = makeEnv();
    const capture = await startCapture({ env });
    feed(zeros(63));
    const snap = capture.snapshot(3);
    expect(snap.length).toBe(3 * SECOND);
    expect(snap.every((v) => v === 0)).toBe(true);
    capture.cancel();
  });

  test("a track that opens muted announces the unmute and then the next mute", async () => {
    const t = makeEnv();
    t.track.muted = true;
    const capture = await startCapture({ env: t.env });
    const seen: boolean[] = [];
    capture.onMuteChange!((m) => seen.push(m));
    t.track.unmute();
    t.track.mute();
    expect(capture.muted!()).toBe(true);
    expect(seen).toEqual([false, true]);
    capture.cancel();
  });
});

// ---------------------------------------------------------------- stereo interfaces (R-N8)

describe("the worklet node downmixes a stereo interface (R-N8)", () => {
  test("it asks for one explicit channel", async () => {
    const { env, log } = makeEnv();
    const capture = await startCapture({ env });
    expect(log.nodeOptions).toEqual([
      { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" },
    ]);
    capture.cancel();
  });

  test("left +0.5 and right -0.5 record as silence-centred mono, not as the left channel alone", async () => {
    const { env, feedStereo } = makeEnv();
    const capture = await startCapture({ env });
    feedStereo(new Float32Array(1024).fill(0.5), new Float32Array(1024).fill(-0.5));
    const pcm = capture.stop();
    expect(pcm.length).toBe(1024);
    expect(Math.max(...Array.from(pcm).map(Math.abs))).toBe(0);
  });

  test("a left-only interface input halves instead of dropping the right channel's share", async () => {
    const { env, feedStereo } = makeEnv();
    const capture = await startCapture({ env });
    feedStereo(new Float32Array(1024).fill(0), new Float32Array(1024).fill(0.8));
    const pcm = capture.stop();
    expect(pcm[0]).toBe(Math.round(0.4 * 0x7fff));
  });
});

// ---------------------------------------------------------------- rate fallback

describe("the 16 kHz context, and the fallback to the browser's own rate", () => {
  test("a browser that refuses the rate gets a second, default context", async () => {
    const { env, log } = makeEnv({ fixedRateThrows: true });
    const capture = await startCapture({ env });
    expect(log.ctxOptions).toEqual([{ sampleRate: 16000 }, undefined]);
    // And it records on that one: a second of audio at the browser's 48 kHz is a second at 16 kHz.
    for (let i = 0; i < 375; i++) log.processor!.process([[new Float32Array(128).fill(0.25)]]);
    expect(capture.hasAudio()).toBe(true);
    expect(capture.seconds()).toBeGreaterThan(0.9);
    expect(capture.seconds()).toBeLessThanOrEqual(1);
    capture.cancel();
  });

  test("createMediaStreamSource failing on the 16 kHz context retries once on a default one, keeping the stream", async () => {
    const { env, track, log } = makeEnv({ sourceThrowsOnFixed: true });
    const capture = await startCapture({ env });
    expect(log.ctxOptions).toEqual([{ sampleRate: 16000 }, undefined]);
    expect(log.ctxClosed).toBe(1);
    expect(track.stops).toBe(0);
    capture.cancel();
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(2);
  });

  test("connect failing on the 16 kHz context falls back the same way", async () => {
    const { env, log } = makeEnv({ connectThrowsOnFixed: true });
    const capture = await startCapture({ env });
    let ended = 0;
    capture.onEnded(() => ended++);
    expect(log.ctxOptions.length).toBe(2);
    expect(ended).toBe(0);
    capture.cancel();
  });

  test("when the default-rate attempt fails too it rejects once and releases everything", async () => {
    const { env, track, log } = makeEnv({ sourceAlwaysThrows: true });
    const err = await startCapture({ env }).catch((e: unknown) => e);
    expect((err as CaptureError).code).toBe("failed");
    expect(log.ctxOptions.length).toBe(2);
    expect(track.stops).toBe(1);
    expect(log.ctxClosed).toBe(2);
  });
});

// ---------------------------------------------------------------- the worklet

describe("the worklet processor resamples to 16 kHz in 1024-sample blocks", () => {
  function run(sampleRate: number, input: Float32Array[]): Float32Array[] {
    const posted: Float32Array[] = [];
    const proc = loadProcessor(sampleRate, (b) => posted.push(b as Float32Array));
    for (const b of input) proc.process([[b]]);
    return posted;
  }

  test("registers under the name the capture asks for", () => {
    expect(WORKLET_SOURCE).toContain("registerProcessor('agetor-dictation-capture'");
  });

  test("a 16 kHz context passes samples through untouched", () => {
    const out = run(16000, [new Float32Array(2048).fill(0.25)]);
    expect(out.length).toBe(2);
    expect(out[0]!.length).toBe(1024);
    expect(out[0]![0]).toBe(0.25);
  });

  test("48 kHz input comes out three times shorter and keeps a ramp continuous across blocks", () => {
    const blocks: Float32Array[] = [];
    let k = 0;
    for (let b = 0; b < 96; b++) {
      const x = new Float32Array(128);
      for (let i = 0; i < 128; i++) x[i] = k++ / 100000;
      blocks.push(x);
    }
    const out = run(48000, blocks);
    const total = out.reduce((a, o) => a + o.length, 0);
    expect(total).toBe(4096);
    const flat = new Float32Array(total);
    let at = 0;
    for (const o of out) {
      flat.set(o, at);
      at += o.length;
    }
    for (const j of [0, 1, 50, 127, 128, 129, 1000, 4000]) expect(flat[j]!).toBeCloseTo((3 * j) / 100000, 5);
  });

  test("44.1 kHz input (a non-integer ratio) produces about 16/44.1 as many samples", () => {
    const blocks = Array.from({ length: 345 }, () => new Float32Array(128).fill(0.1));
    const out = run(44100, blocks);
    const total = out.reduce((a, o) => a + o.length, 0);
    // 44160 samples in -> about 16025 out, in whole 1024-sample blocks
    expect(total).toBeGreaterThanOrEqual(15 * 1024);
    expect(total).toBeLessThanOrEqual(Math.ceil((44160 * 16000) / 44100));
    expect(total % 1024).toBe(0);
  });

  describe("a flush request (R-M8)", () => {
    function flushable(sampleRate = 16000) {
      const posted: unknown[] = [];
      const proc = loadProcessor(sampleRate, (d) => posted.push(d));
      return { proc, posted };
    }

    test("posts the partial block (here 56 ms = 896 samples), then acknowledges", () => {
      const { proc, posted } = flushable();
      const ramp = Float32Array.from({ length: 1024 + 896 }, (_, i) => i / 100000);
      for (let i = 0; i < ramp.length; i += 128) proc.process([[ramp.subarray(i, i + 128)]]);
      expect(posted.length).toBe(1);
      expect((posted[0] as Float32Array).length).toBe(1024);
      proc.port.onmessage!({ data: { flush: true } });
      expect(posted.length).toBe(3);
      const tail = posted[1] as Float32Array;
      expect(tail).toBeInstanceOf(Float32Array);
      expect(tail.length).toBe(896);
      expect(tail[0]).toBeCloseTo(1024 / 100000, 6);
      expect(tail[895]).toBeCloseTo(1919 / 100000, 6);
      expect(posted[2]).toEqual({ flushed: true });
    });

    test("with nothing pending it only acknowledges, and a second flush posts no duplicate", () => {
      const { proc, posted } = flushable();
      proc.process([[new Float32Array(128).fill(0.5)]]);
      proc.port.onmessage!({ data: { flush: true } });
      proc.port.onmessage!({ data: { flush: true } });
      expect(posted.map((p) => (p instanceof Float32Array ? p.length : p))).toEqual([128, { flushed: true }, { flushed: true }]);
    });

    test("a message that is not a flush request is ignored", () => {
      const { proc, posted } = flushable();
      proc.process([[new Float32Array(128).fill(0.5)]]);
      proc.port.onmessage!({ data: "hello" });
      proc.port.onmessage!({ data: null });
      expect(posted.length).toBe(0);
    });
  });
});
