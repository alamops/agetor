/**
 * Microphone capture for voice dictation (docs/plans/agetor-whisper.md §3.1,
 * §3.3, §3.6, §7.7). The webview records, the Mac transcribes: this module
 * turns `getUserMedia` into 16 kHz mono Int16 PCM held in memory.
 *
 * Audio stays in memory only (plan D13): it is never written to storage, never
 * offered as a download and never sent anywhere but the local core: during a
 * recording only the one early-detect snapshot (`snapshot`, §3.6) and the live
 * preview's slices (`range`, docs/architecture/dictation.md "Live transcript").
 *
 * Exports
 *   startCapture(opts?)       open the mic; resolves a `Capture`, rejects with a `CaptureError`
 *   Capture                   stop() / stopAndDrain() / cancel() / seconds() / snapshot() / range() / hasAudio() /
 *                             level / onFirstAudio() / onEnded() / onLimit() / muted() / onMuteChange()
 *   drainCapture(capture)     the user-initiated end of a recording: stopAndDrain(), or stop() for a capture without it
 *   CaptureError, CaptureErrorCode, mapCaptureError(e)
 *   setCaptureFactory(fn)     test and e2e seam: replace `startCapture`'s body; `null` restores it
 *   WORKLET_SOURCE            the inline AudioWorklet processor (exported so a test can run it)
 *
 * The start is built to be fast: the audio graph is prepared while the mic is still opening, and the mic is asked for
 * without echo cancellation (see `MIC_CONSTRAINTS`).
 *
 * "Heard" (`hasAudio`, `onFirstAudio`) is decided by one rule: any block from a live, unmuted track, or a block with a
 * non-zero sample. Nothing is trimmed: the zeros stay in the audio, in `seconds()` and in `snapshot()`.
 *
 * The mic is released by one `finish()` on every exit, and each exit records what it promises:
 *   stop()            at once; the samples that have arrived (the worklet's partial block, up to 64 ms, is not among them)
 *   stopAndDrain()    after DRAIN_GRACE_MS of more listening and a flush of the partial block; every sample heard
 *                     (at once when the 10-minute cap is already reached)
 *   cancel()          at once, also while draining; the audio is dropped, the drain settles empty
 *   an ended track    `onEnded` fires and the owner stops; while draining, released at once with what has arrived
 *   a closed or interrupted context   the same as an ended track
 *   the 10-minute limit   `onLimit` fires and the owner stops; while draining, released at once holding the cap
 *   a failed or aborted setup   released before `startCapture` rejects
 */
import { DICTATION_LIMITS } from "../../../shared/dictation.ts";

export type CaptureErrorCode = "denied" | "no-device" | "busy" | "unsupported" | "failed";

export class CaptureError extends Error {
  readonly code: CaptureErrorCode;
  constructor(code: CaptureErrorCode, message?: string) {
    super(message ?? code);
    this.name = "CaptureError";
    this.code = code;
  }
}

/**
 * The browser's `getUserMedia` refusals, by the name of the DOMException:
 * the user or the OS said no (`denied`), nothing to record from or the
 * constraints can't be met (`no-device`), the device exists but can't be
 * opened (`busy`, another app holds it or the start was aborted).
 */
export function mapCaptureError(e: unknown): CaptureErrorCode {
  if (e instanceof CaptureError) return e.code;
  const name = (e as { name?: unknown } | null)?.name;
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError":
      return "denied";
    case "NotFoundError":
    case "OverconstrainedError":
    case "DevicesNotFoundError":
      return "no-device";
    case "NotReadableError":
    case "AbortError":
    case "TrackStartError":
      return "busy";
    default:
      return "failed";
  }
}

/** A value that changes while recording and can be watched. */
export interface LevelSource {
  /** The latest level, 0..1 (RMS of the last block, scaled and smoothed). */
  get(): number;
  /** Called at most about every 50 ms. Returns the unsubscribe function. */
  subscribe(fn: (level: number) => void): () => void;
}

export interface Capture {
  /**
   * Finish recording at once and release the mic. Returns the samples that have arrived (16 kHz mono Int16),
   * at most `DICTATION_LIMITS.maxSeconds` of it: not the worklet's partial block (up to 64 ms) nor what is still
   * in flight, so a user's stop goes through `stopAndDrain()`. For a mic that has gone, the cap, or nothing to wait
   * for. Idempotent: a second call returns the same samples; after `cancel()` it returns an empty array.
   */
  stop(): Int16Array;
  /**
   * The user's end of a recording: keep listening for DRAIN_GRACE_MS, flush the worklet's partial block,
   * then release the mic and settle with every sample heard. `stop()` and `cancel()` during the wait release at once
   * and settle it with their own result; so does a mic that goes away (without calling `onEnded`: the user already
   * stopped). The same promise for a repeated call. While it waits, the listeners (`onFirstAudio`, `onLimit`,
   * `level`) are silent. Optional so a fake without it still works through `drainCapture`.
   */
  stopAndDrain?(): Promise<Int16Array>;
  /** Release the mic and drop the audio. Idempotent. */
  cancel(): void;
  /**
   * Seconds of audio received so far, counted from the first block of the recording: leading zeros (a gate that
   * has not opened yet) are part of the audio the helper gets, so the timer shows what is in the recording, not
   * what was loud. 0 until the first block arrives.
   */
  seconds(): number;
  /** A copy of the first `maxSeconds` of audio (for the one early language detect). */
  snapshot(maxSeconds: number): Int16Array;
  /**
   * A copy of the samples from `from` (inclusive) to `to` (exclusive), clamped to what has arrived: the audio the live
   * preview sends while the user speaks (docs/architecture/dictation.md, "Live transcript"). Optional: a capture
   * without it gets no live preview, only the transcript at the end.
   */
  range?(from: number, to: number): Int16Array;
  /**
   * True once the mic has been heard (§7.7): the first block of a live and unmuted track, even if every sample is
   * zero (a noise gate or a quiet room with voice isolation sends exact zeros and is still a working microphone, and
   * that block is already in the recording), or a block with any non-zero sample. A muted track's zeros, an ended track's
   * and no blocks at all never count, so the controller's no-audio watchdog fires only for a dead source.
   * The timer is NOT started here: `seconds()` counts every sample since the open, leading zeros included.
   */
  hasAudio(): boolean;
  readonly level: LevelSource;
  /** The mic was heard (see `hasAudio`). Runs at once if it already was. */
  onFirstAudio(fn: () => void): () => void;
  /** The mic went away (device unplugged, track ended, context closed or interrupted). Not fired by `stop()` or `cancel()`. */
  onEnded(fn: () => void): () => void;
  /** `DICTATION_LIMITS.maxSeconds` reached: the capture holds the cap and takes no more. */
  onLimit(fn: () => void): () => void;
  /**
   * Every audio track is muted (the OS or a hardware switch silenced the mic). Not an ending: it can come back.
   * Already true when `startCapture` resolves if the track was muted at the open, so the owner can read it right away.
   */
  muted?(): boolean;
  /** `muted()` changed (the track's `mute` and `unmute` events). Returns the unsubscribe function. */
  onMuteChange?(fn: (muted: boolean) => void): () => void;
}

/** End a recording the way the user asked: `stopAndDrain()` where the capture has it, `stop()` where it does not. */
export function drainCapture(capture: Pick<Capture, "stop" | "stopAndDrain">): Promise<Int16Array> {
  return capture.stopAndDrain ? capture.stopAndDrain() : Promise.resolve(capture.stop());
}

export interface StartCaptureOptions {
  /** Aborting while the mic is still opening (permission prompt) releases it the moment it arrives and rejects. */
  signal?: AbortSignal;
  /** Browser APIs, injectable for tests. */
  env?: CaptureEnv;
  /** How long the audio-graph setup (module load, context resume) may take before it fails. Default 10 s. */
  setupTimeoutMs?: number;
}

type CaptureFactory = (opts: StartCaptureOptions) => Promise<Capture>;
let factory: CaptureFactory | null = null;

/**
 * Replace `startCapture` with `fn` (a fake for unit tests, a scripted source
 * for e2e). `null` restores the real one. The controller always goes through
 * `startCapture`, so this is the one seam.
 */
export function setCaptureFactory(fn: CaptureFactory | null): void {
  factory = fn;
}

// ---------------------------------------------------------------------------
// The worklet
// ---------------------------------------------------------------------------

/**
 * AudioWorklet processor, as source text loaded from a blob URL (no extra
 * build asset). It runs on the audio thread: converts the first input channel
 * to 16 kHz when the context isn't (linear interpolation, carrying one sample
 * and the fractional position across blocks), and posts Float32 blocks of 1024
 * samples (64 ms) to the main thread, transferring the buffer. A `{ flush: true }`
 * message posts the partial block (up to 1023 samples) and then `{ flushed: true }`,
 * so the owner can take the tail of a recording before it lets go of the mic.
 */
export const WORKLET_SOURCE = `
const TARGET = ${DICTATION_LIMITS.sampleRate};
const BLOCK = 1024;
class AgetorDictationCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET;
    this.pos = 0;
    this.prev = 0;
    this.out = new Float32Array(BLOCK);
    this.n = 0;
    this.port.onmessage = (ev) => {
      if (ev.data && ev.data.flush === true) {
        this.flush();
        this.port.postMessage({ flushed: true });
      }
    };
  }
  flush() {
    if (this.n === 0) return;
    const tail = this.out.slice(0, this.n);
    this.out = new Float32Array(BLOCK);
    this.n = 0;
    this.port.postMessage(tail, [tail.buffer]);
  }
  push(v) {
    this.out[this.n++] = v;
    if (this.n === BLOCK) {
      const block = this.out;
      this.out = new Float32Array(BLOCK);
      this.n = 0;
      this.port.postMessage(block, [block.buffer]);
    }
  }
  process(inputs) {
    const input = inputs[0];
    const x = input && input[0];
    if (!x || x.length === 0) return true;
    if (this.ratio === 1) {
      for (let i = 0; i < x.length; i++) this.push(x[i]);
      return true;
    }
    const len = x.length;
    while (Math.floor(this.pos) <= len - 2) {
      const i = Math.floor(this.pos);
      const f = this.pos - i;
      const a = i < 0 ? this.prev : x[i];
      this.push(a + (x[i + 1] - a) * f);
      this.pos += this.ratio;
    }
    this.pos -= len;
    this.prev = x[len - 1];
    return true;
  }
}
registerProcessor('agetor-dictation-capture', AgetorDictationCapture);
`;

const WORKLET_NAME = "agetor-dictation-capture";

/** Float32 [-1, 1] to Int16, clamped. */
function toInt16(x: Float32Array, n: number): Int16Array {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const v = x[i]!;
    out[i] = v >= 1 ? 0x7fff : v <= -1 ? -0x8000 : v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
  }
  return out;
}

/** True when any sample is not exactly zero: a dead or muted source delivers blocks of digital silence. */
function hasSignal(x: Float32Array): boolean {
  for (let i = 0; i < x.length; i++) if (x[i] !== 0) return true;
  return false;
}

function rms(x: Float32Array, n: number): number {
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += x[i]! * x[i]!;
  return Math.sqrt(sum / n);
}

// RMS of speech is small (0.02 to 0.2); scale so ordinary speech moves the
// meter through most of its range, and let it fall back gradually.
const LEVEL_GAIN = 5;
const LEVEL_DECAY = 0.75;
const LEVEL_EVERY_MS = 50;
const SETUP_TIMEOUT_MS = 10_000;
/**
 * What the mic is asked for. Echo cancellation is off because of what it costs at the start: with it on, WebKit opens the
 * mic through macOS's voice-processing audio unit, which can take from several hundred milliseconds to seconds to create
 * (and turns other apps' sound down), so the first words were lost. Without it the plain input unit is used. Noise
 * suppression belongs to the same unit. Whisper copes with room noise by itself.
 */
const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false },
};
/**
 * After a stop is requested the capture keeps listening this long: the worklet holds up to 64 ms in its
 * partial block, messages queue behind a busy main thread, and the input has its own latency (56 ms were
 * measured lost on a plain stop). Then it asks the worklet to flush and waits up to FLUSH_WAIT_MS for the answer.
 */
const DRAIN_GRACE_MS = 150;
const FLUSH_WAIT_MS = 100;

// ---------------------------------------------------------------------------
// Browser surface (injectable)
// ---------------------------------------------------------------------------

/** The browser pieces capture uses, so a test can supply fakes. */
export interface CaptureEnv {
  mediaDevices?: { getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> };
  AudioContext?: new (options?: AudioContextOptions) => AudioContext;
  AudioWorkletNode?: new (context: AudioContext, name: string, options?: AudioWorkletNodeOptions) => AudioWorkletNode;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  now(): number;
  /** Timers, injectable so a test can hold the stop grace and the setup timeout. Default: the globals. */
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

function browserEnv(): CaptureEnv {
  const g = globalThis as unknown as {
    navigator?: { mediaDevices?: CaptureEnv["mediaDevices"] };
    AudioContext?: CaptureEnv["AudioContext"];
    webkitAudioContext?: CaptureEnv["AudioContext"];
    AudioWorkletNode?: CaptureEnv["AudioWorkletNode"];
  };
  return {
    mediaDevices: g.navigator?.mediaDevices,
    AudioContext: g.AudioContext ?? g.webkitAudioContext,
    AudioWorkletNode: g.AudioWorkletNode,
    createObjectURL: (b) => URL.createObjectURL(b),
    revokeObjectURL: (u) => URL.revokeObjectURL(u),
    now: () => Date.now(),
  };
}

/** Whether this window can record at all (the mic is hidden when it can't). */
export function captureSupported(env: CaptureEnv = browserEnv()): boolean {
  return typeof env.mediaDevices?.getUserMedia === "function"
    && typeof env.AudioContext === "function"
    && typeof env.AudioWorkletNode === "function";
}

/** The audio graph refused to connect (WebKit, a mic at another rate than the 16 kHz context). */
class GraphError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "GraphError";
  }
}

function abortError(): CaptureError {
  return new CaptureError("failed", "aborted");
}

/**
 * Open the microphone and start accumulating 16 kHz mono PCM.
 *
 * Rejects with a `CaptureError`: `unsupported` (no `getUserMedia`, no
 * AudioContext or AudioWorklet; checked before the mic is touched), `denied`,
 * `no-device`, `busy`, or `failed`. Whatever was opened is released before it rejects.
 */
export function startCapture(opts: StartCaptureOptions = {}): Promise<Capture> {
  if (factory) return factory(opts);
  return openCapture(opts);
}

async function openCapture(opts: StartCaptureOptions): Promise<Capture> {
  const env = opts.env ?? browserEnv();
  const { signal } = opts;
  if (!captureSupported(env)) throw new CaptureError("unsupported", "audio capture is not available here");
  if (signal?.aborted) throw abortError();

  // The mic is asked for first and the audio graph is prepared while it opens (`prepare` below), both in the same task as
  // the user's press. Everything from here on owns the stream and the graph: any failure releases both.
  const opening = (async (): Promise<MediaStream> => env.mediaDevices!.getUserMedia(MIC_CONSTRAINTS))();
  opening.catch(() => undefined);
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let node: AudioWorkletNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let sink: GainNode | null = null;
  let url: string | null = null;
  let finished = false;
  let cancelled = false;
  const startTimer = env.setTimeout ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const stopTimer = env.clearTimeout ?? ((h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>));

  // Take down the audio graph and its context (the stream and the blob url are kept).
  const dropGraph = (): void => {
    try { source?.disconnect(); } catch { /* not connected */ }
    try { node?.disconnect(); } catch { /* not connected */ }
    try { sink?.disconnect(); } catch { /* not connected */ }
    if (node) {
      try { node.port.onmessage = null; node.port.close(); } catch { /* closed */ }
    }
    if (context) {
      try { void context.close().catch(() => undefined); } catch { /* closed */ }
    }
    source = null;
    node = null;
    sink = null;
    context = null;
  };

  const release = (): void => {
    for (const track of stream?.getTracks() ?? []) {
      try { track.stop(); } catch { /* already stopped */ }
    }
    dropGraph();
    if (url) {
      try { env.revokeObjectURL(url); } catch { /* revoked */ }
      url = null;
    }
  };

  const chunks: Int16Array[] = [];
  let total = 0;
  const maxSamples = DICTATION_LIMITS.maxSeconds * DICTATION_LIMITS.sampleRate;
  let firstAudio = false;
  let limitHit = false;
  let result: Int16Array | null = null;
  const firstAudioListeners = new Set<() => void>();
  const endedListeners = new Set<() => void>();
  const limitListeners = new Set<() => void>();
  const levelListeners = new Set<(level: number) => void>();
  let level = 0;
  let lastLevelEmit = 0;
  // `stopAndDrain()` in progress: the user has stopped, so nothing is announced to the owner any more.
  let draining: Promise<Int16Array> | null = null;
  let settleDrain: (() => void) | null = null;
  let flushAck: (() => void) | null = null;
  let muted = false;
  const muteListeners = new Set<(muted: boolean) => void>();

  const fire = (set: Set<() => void>): void => {
    for (const fn of [...set]) {
      try { fn(); } catch (err) { console.warn("[agetor] dictation capture listener failed", err); }
    }
  };

  const finish = (): void => {
    if (finished) return;
    finished = true;
    release();
  };

  const onBlock = (data: Float32Array): void => {
    if (finished || !(data instanceof Float32Array)) return;
    // A muted or dead source still yields blocks, of exact zeros: those do not mean the mic was heard.
    // A real signal does, whatever the mute flag says (a stale flag must not hide speech). Zeros from a live,
    // unmuted track are a gate or a quiet room: the mic works and is being recorded, so they count at once.
    if (!firstAudio) {
      let heard = hasSignal(data);
      if (!heard) {
        const audioTracks = stream?.getAudioTracks() ?? [];
        heard = audioTracks.some((t) => t.readyState === "live" && t.muted !== true);
      }
      if (heard) {
        firstAudio = true;
        if (!draining) fire(firstAudioListeners);
      }
    }
    const room = maxSamples - total;
    const n = Math.min(data.length, Math.max(room, 0));
    if (n > 0) {
      chunks.push(toInt16(data, n));
      total += n;
    }
    level = Math.min(1, Math.max(rms(data, data.length) * LEVEL_GAIN, level * LEVEL_DECAY));
    const now = env.now();
    if (!draining && now - lastLevelEmit >= LEVEL_EVERY_MS) {
      lastLevelEmit = now;
      for (const fn of [...levelListeners]) {
        try { fn(level); } catch (err) { console.warn("[agetor] dictation level listener failed", err); }
      }
    }
    if (total >= maxSamples && !limitHit) {
      limitHit = true;
      // Draining: the cap is all there is to wait for, and nobody is listening for a limit.
      if (draining) capture?.stop();
      else fire(limitListeners);
    }
  };

  const onFlushed = (): void => {
    const ack = flushAck;
    flushAck = null;
    ack?.();
  };

  const ended = (): void => {
    if (finished) return;
    // The user already stopped: take what there is and let go of the mic now.
    if (draining) capture?.stop();
    else fire(endedListeners);
  };

  const onMuteEvent = (tracks: MediaStreamTrack[]): void => {
    if (finished) return;
    const now = tracks.length > 0 && tracks.every((t) => t.muted === true);
    if (now === muted) return;
    muted = now;
    for (const fn of [...muteListeners]) {
      try { fn(now); } catch (err) { console.warn("[agetor] dictation mute listener failed", err); }
    }
  };

  // Setup is not abortable by itself (`addModule` and `resume` can hang, e.g. a suspended
  // context): a gate that rejects on abort or timeout is raced against every await.
  let capture: Capture | undefined;
  let rejectSetup: (e: unknown) => void = () => undefined;
  const gate = new Promise<never>((_, reject) => { rejectSetup = reject; });
  gate.catch(() => undefined);
  const guard = <T,>(p: Promise<T>): Promise<T> => Promise.race([p, gate]);
  const onAbort = (): void => {
    if (capture) capture.cancel();
    else {
      finish();
      rejectSetup(abortError());
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  // The part of the graph that needs no mic: the context, the worklet module and the output starting up.
  const prepare = (ctx: AudioContext): Promise<void> => {
    context = ctx;
    if (typeof ctx.audioWorklet?.addModule !== "function") throw new CaptureError("unsupported", "AudioWorklet is not available");
    if (!url) url = env.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
    const loaded = ctx.audioWorklet.addModule(url);
    // A head start only: a browser may hold this until the mic is live, so `attach` asks again when it still has to.
    if (ctx.state === "suspended") ctx.resume().catch(() => undefined);
    return loaded;
  };

  // The rest, once the mic is there. A throw from the graph step becomes a `GraphError` so the caller can retry on a
  // context at the browser's own rate.
  const attach = async (ctx: AudioContext, loaded: Promise<void>, mic: MediaStream): Promise<void> => {
    await guard(loaded);
    if (signal?.aborted) throw abortError();
    if (ctx.state === "suspended") await guard(ctx.resume());
    if (signal?.aborted) throw abortError();
    try {
      // One explicit channel: the browser downmixes a stereo interface, where the default would hand the
      // worklet two channels and it would keep only the left one.
      node = new env.AudioWorkletNode!(ctx, WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
      });
      node.port.onmessage = (ev: MessageEvent) => {
        const d = ev.data as unknown;
        if (d !== null && typeof d === "object" && (d as { flushed?: unknown }).flushed === true) onFlushed();
        else onBlock(d as Float32Array);
      };
      source = ctx.createMediaStreamSource(mic);
      sink = ctx.createGain();
      sink.gain.value = 0;
      // The worklet is pulled by the graph, so it ends in a muted gain node.
      source.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);
    } catch (err) {
      throw new GraphError(err);
    }
  };

  // An audio context at 16 kHz makes the browser resample for us. If it refuses the rate, or WebKit refuses to attach a
  // mic of another rate to it, use the browser's own and let the worklet resample.
  let first: AudioContext | null = null;
  let fixedRate = true;
  // A failure here is reported after the mic's own answer: "denied" says more than "no audio graph".
  const prepared = (async (): Promise<void> => {
    try {
      first = new env.AudioContext!({ sampleRate: DICTATION_LIMITS.sampleRate });
    } catch {
      fixedRate = false;
      first = new env.AudioContext!();
    }
    await prepare(first);
  })();
  prepared.catch(() => undefined);

  let setupTimer: unknown = null;
  try {
    let mic: MediaStream;
    try {
      mic = await opening;
    } catch (e) {
      throw new CaptureError(mapCaptureError(e), (e as Error | undefined)?.message);
    }
    stream = mic;
    if (signal?.aborted) {
      // Cancelled while the permission prompt was up: the graph is gone already, the mic goes straight back.
      for (const track of mic.getTracks()) track.stop();
      throw abortError();
    }
    // Counted from here, not from the press: the permission prompt stays up as long as the user needs.
    setupTimer = startTimer(() => {
      finish();
      rejectSetup(new CaptureError("failed", "audio setup timed out"));
    }, opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS);

    try {
      // `first` is null only when no context could be made, and then `prepared` has rejected.
      await attach(first as unknown as AudioContext, prepared, mic);
    } catch (err) {
      if (!(err instanceof GraphError) || !fixedRate || finished) throw err;
      dropGraph();
      const own = new env.AudioContext!();
      await attach(own, prepare(own), mic);
    }

    const tracks = mic.getAudioTracks();
    for (const track of tracks) {
      track.addEventListener("ended", ended);
      track.addEventListener("mute", () => onMuteEvent(tracks));
      track.addEventListener("unmute", () => onMuteEvent(tracks));
    }
    muted = tracks.length > 0 && tracks.every((t) => t.muted === true);
    // The device can go away while the graph is being built, before any listener above exists.
    if (tracks.length === 0 || tracks.every((t) => t.readyState === "ended")) {
      throw new CaptureError("no-device", "the microphone stopped before recording began");
    }
    const live = context as AudioContext | null;
    live?.addEventListener("statechange", () => {
      const state = live.state as string | undefined;
      if (state === "closed" || state === "interrupted") ended();
    });
  } catch (e) {
    finish();
    throw e instanceof CaptureError ? e : new CaptureError("failed", (e as Error | undefined)?.message);
  } finally {
    if (setupTimer !== null) stopTimer(setupTimer);
  }

  const joined = (): Int16Array => {
    const out = new Int16Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };

  capture = {
    stop() {
      if (result) return result;
      finish();
      result = cancelled ? new Int16Array(0) : joined();
      chunks.length = 0;
      settleDrain?.();
      return result;
    },
    stopAndDrain() {
      if (draining) return draining;
      if (result) return Promise.resolve(result);
      // At the cap nothing more is taken, so there is nothing to wait for.
      if (limitHit) return Promise.resolve(capture!.stop());
      draining = new Promise<Int16Array>((resolve) => {
        let grace: unknown = null;
        let flushWait: unknown = null;
        settleDrain = () => {
          if (grace !== null) stopTimer(grace);
          if (flushWait !== null) stopTimer(flushWait);
          grace = null;
          flushWait = null;
          flushAck = null;
          settleDrain = null;
          resolve(result ?? new Int16Array(0));
        };
        const complete = (): void => {
          capture!.stop();
        };
        grace = startTimer(() => {
          grace = null;
          if (finished || !node) {
            complete();
            return;
          }
          flushAck = complete;
          flushWait = startTimer(complete, FLUSH_WAIT_MS);
          try {
            node.port.postMessage({ flush: true });
          } catch {
            complete();
          }
        }, DRAIN_GRACE_MS);
      });
      return draining;
    },
    cancel() {
      if (!finished) cancelled = true;
      finish();
      chunks.length = 0;
      total = 0;
      result = result ?? new Int16Array(0);
      settleDrain?.();
    },
    seconds: () => total / DICTATION_LIMITS.sampleRate,
    snapshot(maxSeconds) {
      const want = Math.min(total, Math.max(0, Math.floor(maxSeconds * DICTATION_LIMITS.sampleRate)));
      const out = new Int16Array(want);
      let at = 0;
      for (const c of chunks) {
        if (at >= want) break;
        const take = Math.min(c.length, want - at);
        out.set(c.subarray(0, take), at);
        at += take;
      }
      return out;
    },
    range(from, to) {
      const a = Math.max(0, Math.min(total, Math.floor(from)));
      const b = Math.max(a, Math.min(total, Math.floor(to)));
      const out = new Int16Array(b - a);
      let base = 0;
      for (const c of chunks) {
        const cEnd = base + c.length;
        if (cEnd > a && base < b) {
          const s0 = Math.max(a, base) - base;
          const s1 = Math.min(b, cEnd) - base;
          out.set(c.subarray(s0, s1), base + s0 - a);
        }
        if (cEnd >= b) break;
        base = cEnd;
      }
      return out;
    },
    hasAudio: () => firstAudio,
    level: {
      get: () => level,
      subscribe(fn) {
        levelListeners.add(fn);
        return () => levelListeners.delete(fn);
      },
    },
    onFirstAudio(fn) {
      if (firstAudio) {
        fn();
        return () => undefined;
      }
      firstAudioListeners.add(fn);
      return () => firstAudioListeners.delete(fn);
    },
    onEnded(fn) {
      endedListeners.add(fn);
      return () => endedListeners.delete(fn);
    },
    onLimit(fn) {
      if (limitHit) {
        fn();
        return () => undefined;
      }
      limitListeners.add(fn);
      return () => limitListeners.delete(fn);
    },
    muted: () => muted,
    onMuteChange(fn) {
      muteListeners.add(fn);
      return () => muteListeners.delete(fn);
    },
  };

  // An abort that lands after setup but before the caller holds the capture.
  if (signal?.aborted) {
    capture.cancel();
    throw abortError();
  }
  return capture;
}
