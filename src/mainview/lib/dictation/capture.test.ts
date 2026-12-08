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
  mapCaptureError,
  setCaptureFactory,
  startCapture,
  type CaptureEnv,
  type CaptureErrorCode,
} from "./capture.ts";

// ---------------------------------------------------------------- fakes

class FakeTrack {
  stops = 0;
  private listeners: Record<string, Array<() => void>> = {};
  stop(): void {
    this.stops++;
  }
  addEventListener(type: string, fn: () => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  end(): void {
    for (const fn of this.listeners["ended"] ?? []) fn();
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
    port: null as null | { onmessage: ((ev: { data: unknown }) => void) | null },
    statechange: [] as Array<() => void>,
    contexts: [] as Array<{ state: string }>,
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };

  class FakeContext {
    state: string;
    readonly fixed: boolean;
    readonly destination = {};
    readonly audioWorklet = {
      addModule: async (_url: string): Promise<void> => {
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
    readonly port = { onmessage: null as ((ev: { data: unknown }) => void) | null, close() {} };
    constructor() {
      log.port = this.port;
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
  } as unknown as CaptureEnv;
  const post = (data: unknown): void => log.port?.onmessage?.({ data });
  return { env, track, log, post, stream };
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

  test("asks for one mono channel with echo cancellation and noise suppression", async () => {
    const { env, log } = makeEnv();
    const capture = await startCapture({ env });
    expect(log.gumConstraints).toEqual([{ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }]);
    capture.cancel();
  });
});

// ---------------------------------------------------------------- recording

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
    expect(log.resumeCalls).toBe(1);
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
    const { env } = makeEnv({ getUserMedia: () => gate.promise });
    const ac = new AbortController();
    const p = startCapture({ env, signal: ac.signal });
    ac.abort();
    gate.resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
    await expect(p).rejects.toBeInstanceOf(CaptureError);
    expect(track.stops).toBe(1);
  });

  test("a signal already aborted never reaches getUserMedia", async () => {
    const { env, log } = makeEnv();
    const ac = new AbortController();
    ac.abort();
    await expect(startCapture({ env, signal: ac.signal })).rejects.toBeInstanceOf(CaptureError);
    expect(log.gumCalls).toBe(0);
  });
});

// ---------------------------------------------------------------- rate fallback

describe("the 16 kHz context, and the fallback to the browser's own rate", () => {
  test("a browser that refuses the rate gets a second, default context", async () => {
    const { env, log } = makeEnv({ fixedRateThrows: true });
    const capture = await startCapture({ env });
    expect(log.ctxOptions).toEqual([{ sampleRate: 16000 }, undefined]);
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
    let Processor: (new () => { process(inputs: Float32Array[][]): boolean }) | undefined;
    class Base {
      port = { postMessage: (b: Float32Array) => posted.push(b) };
    }
    new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", WORKLET_SOURCE)(
      Base,
      (_name: string, p: typeof Processor) => {
        Processor = p;
      },
      sampleRate,
    );
    const proc = new Processor!();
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
});
