/**
 * The client for the long-lived `agetor-dictation` child (docs/plans/agetor-whisper.md §3.2, §3.11 "Helper", §4.3).
 *
 * The helper is a whisper.cpp binary that never touches the microphone, a file or a socket: the webview records, the service hands the
 * audio here, and this client streams it to the helper's stdin as `a JSON line + exactly <bytes> raw bytes` frames and reads one JSON
 * line back per request.
 *
 * - One process at a time, started lazily through `coreSpawn` (disclaimed, scrubbed env) on the first call, and replaced lazily after a
 *   crash. Two calls at once start one process. Each process has its own `Session` (pending map, write queue, loaded model), so a
 *   crash or a model switch can never leak state into the next process.
 * - Writes to stdin are serialized per session, in call order, so two frames never interleave. A large buffer is written in slices and
 *   awaits the pipe's backpressure; the audio is never copied to a file or a temp path.
 * - A request has one numeric helper id (ours) and, for `transcribe`, the caller's string id, which only `cancel` uses.
 * - A crash, a stdout EOF, a write error, a `{"id":null,"error":"bad-request"}` line (the helper is exiting) or a timeout retires the
 *   session: it is SIGKILLed, every pending call fails (`timeout` for the one that timed out, `helper-crashed` for the rest), and the
 *   next call starts a new process. An intentional `unload` or `close` fails what is still pending with `cancelled`.
 * - A `load` that answers `internal` or `model-mismatch` ends the helper the same way (the real helper exits after it, main.cpp
 *   `answer_and_exit`): the session is retired at once, the load keeps its own code and is never retried.
 * - A failed `detect` or `transcribe` (`internal`) ends the helper too: ggml's Metal backend keeps a sticky error flag, so the real
 *   helper exits right after that answer (main.cpp `fail_and_exit`) and this client retires the session at once, without waiting for
 *   the EOF, so no call can find the process "loaded" or send a request to it.
 * - A `detect`, `transcribe` or `verify` that was queued behind the request that killed the process (a timeout, a crash, an `internal`
 *   answer) never ran. It is run once more on the next process, after the model it was queued for (its own, not a newer one asked for
 *   since) is loaded again; a request that was itself running is not. A cancel that arrives while that reload runs ends the
 *   `transcribe` at once (the reload goes on, for whoever comes next), and `onReload` tells the caller when the reload starts and ends.
 * - `helper-missing` means only that the binary or its detector file is not there (`resolve()` does not find both). A spawn that fails
 *   while both are there (no free descriptors or processes) is `helper-crashed`, and so is a `helper-missing`
 *   ANSWER from a running helper (its speech detector would not start this once): both are retryable and the caller keeps the audio.
 * - Once `cancel(id)` has returned for a request that is on the wire, that id never starts again: the request is marked, and if the
 *   process dies before it answers (a crash, a timeout, an `internal` answer to another request) it settles `cancelled` and is not
 *   retried on the next process, however far down the queue it was.
 * - Nothing the helper prints is trusted or kept. A stdout line that is not a JSON object is ignored, stderr is discarded by the
 *   spawn, and a `DictationError` message is fixed text per code: it never holds a transcript, a word, a path, a hash or helper output.
 *   Nothing here logs.
 * - Five idle minutes after the last call (`idleUnloadMs`) the helper's stdin is closed, which frees the model and exits it; a process
 *   still alive 5 s later is SIGKILLed. `warm()` resets the timer, so a long recording keeps the model loaded.
 */
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { remoteSeamsAllowed } from "../../shared/build-flags.ts";
import { DICTATION_LIMITS, type DictationErrorCode } from "../../shared/dictation.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";

/** Per-command timeouts, ms (plan §4.3). `transcribe` adds one second per second of audio on top of its base. */
export const DICTATION_HELPER_TIMEOUTS_MS = {
  load: 60_000,
  verify: 60_000,
  detect: 10_000,
  transcribeBase: 30_000,
} as const;

/** After stdin closes, how long the helper has to exit before it is SIGKILLed. */
export const DICTATION_HELPER_EXIT_GRACE_MS = 5_000;

/** How long a `cancel` for a transcribe that has not been registered yet is remembered, and how many such ids are kept. */
const CANCEL_TOMBSTONE_TTL_MS = 30_000;
const CANCEL_TOMBSTONE_MAX = 32;
/** After the helper exits, the most we wait for its stdout to be read to the end before the session is retired. */
const STDOUT_DRAIN_MS = 1_000;

/** 16 kHz, 16-bit, mono. */
const PCM_BYTES_PER_SECOND = 2 * DICTATION_LIMITS.sampleRate;
/** One slice of a frame written to the pipe; the next slice waits for the pipe to drain. */
const WRITE_SLICE_BYTES = 256 * 1024;
/** A helper stdout line longer than this means the stream is broken (a transcript is a few tens of KB at most). */
const MAX_LINE_BYTES = 4 * 1024 * 1024;

const BIN_NAME = "agetor-dictation";
const VAD_NAME = "silero-vad.bin";

/** What a caller sees. Fixed text per code: nothing that came from a request or from the helper ever goes into a message. */
const MESSAGES: Record<DictationErrorCode, string> = {
  busy: "the dictation helper is busy",
  "helper-missing": "the dictation helper is not available",
  "helper-crashed": "the dictation helper stopped unexpectedly",
  "model-missing": "the speech model is missing",
  "model-mismatch": "the speech model does not match the catalog",
  timeout: "the dictation helper did not answer in time",
  cancelled: "the request was cancelled",
  "too-long": "the recording is too long",
  "bad-request": "the dictation helper refused the request",
  "no-space": "there is not enough disk space",
  network: "the network is unavailable",
  internal: "the dictation helper failed",
};

export class DictationError extends Error {
  readonly code: DictationErrorCode;
  constructor(code: DictationErrorCode, message?: string) {
    super(message ?? MESSAGES[code]);
    this.name = "DictationError";
    this.code = code;
  }
}

/**
 * `helper-crashed` for a request that was waiting behind another one when the process died: the helper works one request at a time,
 * in order, so it never reached this one. `reload` is the model that process had loaded or was loading, which the new process needs
 * before the request is sent again. Internal: callers see a plain `helper-crashed` DictationError.
 */
class NeverRanError extends DictationError {
  constructor(readonly reload: DictationHelperModel | null) {
    super("helper-crashed");
  }
}

/** Codes the helper itself answers with (main.cpp); any other string becomes `internal`. */
const HELPER_ERROR_CODES: ReadonlySet<string> = new Set<DictationErrorCode>([
  "model-missing",
  "model-mismatch",
  "bad-request",
  "too-long",
  "cancelled",
  "busy",
  "internal",
]);

function helperError(code: unknown): DictationError {
  // A helper that is answering was found and started, so "missing" from it is its speech detector failing to start this once
  // (main.cpp `Prep::Failed`): the next request tries again. Never the permanent "not in this build".
  if (code === "helper-missing") return new DictationError("helper-crashed");
  return new DictationError(typeof code === "string" && HELPER_ERROR_CODES.has(code) ? (code as DictationErrorCode) : "internal");
}

/** The catalog entry to load or verify. The helper hashes the file against `sha256` and checks `bytes`, so pass the catalog's values. */
export interface DictationHelperModel {
  path: string;
  bytes: number;
  sha256: string;
}

export interface DictationHelperOptions {
  /** The helper executable. `undefined`: resolve it (`resolveDictationBinary`). `null`: there is none. A stub in tests. */
  binPath?: string | null;
  /** The voice-activity model. `undefined` or `null`: `silero-vad.bin` beside the executable. */
  vadPath?: string | null;
  /** The environment the helper is resolved against and spawned with. Default `process.env`, read at each call. */
  env?: Record<string, string | undefined>;
  /** The clock for the idle window. Default `Date.now`. A test that moves it moves it together with its timer. */
  now?: () => number;
  /** How long the helper may sit unused before it is closed. Default `DICTATION_LIMITS.idleUnloadMs`. */
  idleUnloadMs?: number;
}

// ---------------------------------------------------------------------------------------------------------------- resolution

/** `Contents/Resources/app/bin` inside the packaged app, found the way `bundledDisclaimPath()` finds its helper. */
function packagedBinDir(): string {
  return path.join(path.dirname(process.execPath), "..", "Resources", "app", "bin");
}

/** `vendor/dictation` of a dev checkout (`bun run vendor:dictation`). */
function devBinDir(): string {
  return path.join(import.meta.dir, "..", "..", "..", "vendor", "dictation");
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isReadableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function pairBeside(bin: string, vad?: string | null): { bin: string; vad: string } | null {
  const vadPath = vad ?? path.join(path.dirname(bin), VAD_NAME);
  return isExecutableFile(bin) && isReadableFile(vadPath) ? { bin, vad: vadPath } : null;
}

/**
 * Where the helper and its voice-activity model are, or null. In order: the test seam (below), then the packaged app's bin folder,
 * then `vendor/dictation` of a dev checkout. Under `NODE_ENV=test` nothing is auto-discovered, so a test run never spawns the real
 * helper as a side effect. The VAD file must sit beside the executable.
 */
export function resolveDictationBinary(
  env: Record<string, string | undefined> = process.env,
  bundledDir: string = packagedBinDir(),
): { bin: string; vad: string } | null {
  // The seam names a binary to run, so it is guarded INLINE exactly as CLAUDE.md prescribes: a release bundle holds neither this branch
  // nor the variable's name (scripts/verify-release.ts greps for it). A seam that points nowhere is "missing", never a fall-through.
  if (!(typeof __AGETOR_RELEASE_BUILD__ !== "undefined" && __AGETOR_RELEASE_BUILD__) && remoteSeamsAllowed(env) && env.AGETOR_DICTATION_BIN) {
    return pairBeside(env.AGETOR_DICTATION_BIN);
  }
  if (env.NODE_ENV === "test") return null;
  for (const dir of [bundledDir, devBinDir()]) {
    const found = pairBeside(path.join(dir, BIN_NAME));
    if (found) return found;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------- the process

interface HelperProc {
  stdin: {
    write(data: string | Uint8Array): number | Promise<number>;
    flush?(): number | Promise<number>;
    end?(): unknown;
  };
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(sig?: number | NodeJS.Signals): void;
  unref?(): void;
}

type Cmd = "verify" | "load" | "detect" | "transcribe" | "cancel";

interface Pending {
  readonly id: number;
  readonly cmd: Cmd;
  readonly callerId: string | null;
  resolve(msg: Record<string, unknown>): void;
  reject(e: Error): void;
  /** This request's own limit, ms. Its timer starts only once it is the oldest unanswered request (the helper works one at a time). */
  readonly timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** The frame has started to go out. A cancel before that never reaches the helper. */
  started: boolean;
  /** `cancel` was called for it after it started: if the process goes before it answers, it ends `cancelled` and is never run again. */
  cancelled: boolean;
  /** Settled (answered, timed out or failed): the write job skips it. */
  settled: boolean;
  /** The model this request was queued for: the newest `load` the process had been sent when the request was. A retry loads this one. */
  readonly model: DictationHelperModel | null;
}

interface LoadEntry {
  readonly key: string;
  readonly model: DictationHelperModel;
  readonly promise: Promise<void>;
}

/** One helper process and everything that is only true of it. */
class Session {
  readonly pending = new Map<number, Pending>();
  writeChain: Promise<void> = Promise.resolve();
  nextId = 1;
  loaded: DictationHelperModel | null = null;
  /** The newest `load` sent to this process: in flight (shared by concurrent warms) or answered. */
  desired: LoadEntry | null = null;
  retired = false;
  killTimer: ReturnType<typeof setTimeout> | null = null;
  readonly exited: Promise<void>;
  hasExited = false;
  /** The stdout reader: resolves once every line the process wrote has been handled. */
  reading: Promise<void> = Promise.resolve();

  constructor(readonly proc: HelperProc) {
    this.exited = proc.exited.then(
      () => undefined,
      () => undefined,
    );
  }
}

function modelKey(m: DictationHelperModel): string {
  return `${m.sha256}\0${m.bytes}\0${m.path}`;
}

function toError(e: unknown): DictationError {
  return e instanceof DictationError ? e : new DictationError("internal");
}

export class DictationHelper {
  private readonly optBin: string | null | undefined;
  private readonly optVad: string | null | undefined;
  private readonly optEnv: Record<string, string | undefined> | undefined;
  private readonly now: () => number;
  private readonly idleUnloadMs: number;

  private session: Session | null = null;
  /** Retired sessions that have not exited yet (closing gracefully); `unload` waits for them. */
  private readonly draining = new Set<Session>();
  /** Caller's transcribe id -> its pending request, for `cancel`. */
  private readonly byCaller = new Map<string, { session: Session; pending: Pending }>();
  /** Caller ids cancelled before their transcribe was registered -> expiry time (`now()` clock). Insertion order = age. */
  private readonly tombstones = new Map<string, number>();

  /** Transcribe ids whose retry is reloading the model right now -> how to end that transcribe with `cancelled`. */
  private readonly reloading = new Map<string, () => void>();

  /** Raised by every `unload` and `close`, so a retry that was waiting to start does not spawn a process after one. */
  private epoch = 0;
  private activeCalls = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivityAt = 0;

  constructor(opts: DictationHelperOptions = {}) {
    this.optBin = opts.binPath;
    this.optVad = opts.vadPath;
    this.optEnv = opts.env;
    this.now = opts.now ?? Date.now;
    this.idleUnloadMs = opts.idleUnloadMs ?? DICTATION_LIMITS.idleUnloadMs;
  }

  private env(): Record<string, string | undefined> {
    return this.optEnv ?? process.env;
  }

  private resolve(): { bin: string; vad: string } | null {
    if (this.optBin === null) return null;
    if (this.optBin !== undefined) return pairBeside(this.optBin, this.optVad);
    if (this.optVad) {
      const found = resolveDictationBinary(this.env());
      return found ? pairBeside(found.bin, this.optVad) : null;
    }
    return resolveDictationBinary(this.env());
  }

  /** True when the binary and its voice-activity model resolve and the binary is executable. Never spawns. */
  available(): boolean {
    return this.resolve() !== null;
  }

  /** The model the live process has loaded, or null (none loaded, a load in flight or failed, no process). */
  get loadedModel(): DictationHelperModel | null {
    return this.session?.loaded ?? null;
  }

  /** The model the live process has loaded or is loading right now, or null. A stale one is dropped even while it is still loading. */
  get heldModel(): DictationHelperModel | null {
    return this.session?.desired?.model ?? null;
  }

  // ------------------------------------------------------------------------------------------------------------- public calls

  /** Check the file against the catalog's size and hash without loading it. */
  async verify(model: DictationHelperModel): Promise<void> {
    // Stateless, so a verify that was queued behind a request that killed the process is simply sent again to the next one.
    await this.retryIfNeverRan(() =>
      this.call(() => this.start(), (s) => this.send(s, "verify", { path: model.path, bytes: model.bytes, sha256: model.sha256 }, DICTATION_HELPER_TIMEOUTS_MS.verify)),
    );
  }

  /** Start the helper if needed, load `model` unless exactly that model is already loaded (or loading), and reset the idle timer. */
  async warm(model: DictationHelperModel): Promise<void> {
    await this.call(() => this.start(), (s) => this.ensureLoaded(s, model));
  }

  /** The language of `pcm`, or null when the helper answered that it heard too little. Any real failure throws. */
  async detect(pcm: Uint8Array): Promise<string | null> {
    const msg = await this.retryIfNeverRan(() => this.call(() => this.start(), (s) => this.send(s, "detect", {}, DICTATION_HELPER_TIMEOUTS_MS.detect, { pcm })));
    if (msg.language === null) return null;
    if (typeof msg.language !== "string") throw new DictationError("internal");
    return msg.language;
  }

  async transcribe(req: {
    id: string;
    pcm: Uint8Array;
    language: string;
    words: string[];
    /** Called with `true` when this request's retry starts reloading the model (the process it was queued on died) and `false` when that ends. */
    onReload?: (loading: boolean) => void;
  }): Promise<{ text: string; language: string | null; noSpeech: boolean }> {
    const timeoutMs = DICTATION_HELPER_TIMEOUTS_MS.transcribeBase + Math.ceil(req.pcm.length / PCM_BYTES_PER_SECOND) * 1000;
    const msg = await this.retryIfNeverRan(
      async () => {
        // A cancel that got here first (the user stopped, then pressed Escape while the audio was still being read) wins: nothing is
        // sent. It is checked again on a retry, because a cancel can arrive while the model reloads.
        if (this.takeTombstone(req.id)) throw new DictationError("cancelled");
        return this.call(() => this.start(), (s) =>
          this.send(s, "transcribe", { language: req.language, words: req.words }, timeoutMs, { pcm: req.pcm, callerId: req.id }),
        );
      },
      { callerId: req.id, onReload: req.onReload },
    );
    if (typeof msg.text !== "string" || typeof msg.noSpeech !== "boolean" || (msg.language !== null && typeof msg.language !== "string")) {
      throw new DictationError("internal");
    }
    return { text: msg.text, language: msg.language, noSpeech: msg.noSpeech };
  }

  /**
   * Ask the helper to stop request `id` (a `transcribe` id); that call then rejects with `cancelled`. An id with no request yet is
   * remembered for 30 s, so a `transcribe` that arrives right after its cancel is refused instead of running to the end.
   */
  cancel(id: string): void {
    // Its retry is reloading the model: end the wait now. The reload itself goes on for whoever is next.
    const reload = this.reloading.get(id);
    if (reload) {
      reload();
      return;
    }
    const entry = this.byCaller.get(id);
    if (!entry) {
      this.addTombstone(id);
      return;
    }
    const { session, pending } = entry;
    if (session.retired || pending.settled) return;
    if (!pending.started) {
      // Still in the write queue: the helper never hears of it.
      this.settle(session, pending, new DictationError("cancelled"));
      return;
    }
    // On the wire: the helper may not get to answer before the process goes, so remember the cancel here as well.
    pending.cancelled = true;
    void this.send(session, "cancel", { target: pending.id }, DICTATION_HELPER_TIMEOUTS_MS.detect).catch(() => undefined);
  }

  private addTombstone(id: string): void {
    const t = this.now();
    for (const [k, until] of this.tombstones) if (until <= t) this.tombstones.delete(k);
    this.tombstones.delete(id);
    this.tombstones.set(id, t + CANCEL_TOMBSTONE_TTL_MS);
    while (this.tombstones.size > CANCEL_TOMBSTONE_MAX) {
      const oldest = this.tombstones.keys().next().value;
      if (oldest === undefined) break;
      this.tombstones.delete(oldest);
    }
  }

  /** True once if `id` was cancelled before it was registered and the cancel has not expired; the tombstone is consumed either way. */
  private takeTombstone(id: string): boolean {
    const until = this.tombstones.get(id);
    if (until === undefined) return false;
    this.tombstones.delete(id);
    return until > this.now();
  }

  /**
   * Run `run`; if it failed only because its process died while it waited in the queue (it never ran), load again what that process
   * had loaded and run it once more. Not for a request that was itself running, and never a second time.
   */
  private async retryIfNeverRan<T>(run: () => Promise<T>, who: { callerId?: string; onReload?: (loading: boolean) => void } = {}): Promise<T> {
    const epoch = this.epoch;
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof NeverRanError)) throw e;
      // `unload` or `close` was called meanwhile: the caller asked for the helper to go, so no new process is started for this.
      if (epoch !== this.epoch) throw new DictationError("cancelled");
      if (e.reload) await this.reloadModel(e.reload, who); // a close during this load retires the new process, and the load rejects `cancelled`
      return await run();
    }
  }

  /**
   * The model reload a retry waits for. It can take a minute on a slow Mac, so a transcribe that is cancelled meanwhile stops waiting
   * at once (`cancel` ends the race), and its caller is told when the reload starts and ends so it can treat the request as still
   * preparing, not decoding. The load itself is never abandoned: the next request joins it.
   */
  private async reloadModel(model: DictationHelperModel, who: { callerId?: string; onReload?: (loading: boolean) => void }): Promise<void> {
    const id = who.callerId ?? null;
    if (id !== null && this.takeTombstone(id)) throw new DictationError("cancelled");
    let end: () => void = () => undefined;
    const ended = new Promise<never>((_, reject) => {
      end = () => reject(new DictationError("cancelled"));
    });
    ended.catch(() => undefined);
    if (id !== null) this.reloading.set(id, end);
    const notify = (loading: boolean): void => {
      try {
        who.onReload?.(loading);
      } catch {
        // A listener that throws must not break the retry.
      }
    };
    notify(true);
    const load = this.warm(model);
    // When the cancel wins the race, nobody is left to hear this load fail.
    load.catch(() => undefined);
    try {
      await Promise.race([load, ended]);
    } finally {
      if (id !== null && this.reloading.get(id) === end) this.reloading.delete(id);
      notify(false);
    }
  }

  /** Close the helper's stdin so it frees the model and exits, SIGKILL it after 5 s, and wait. A later call starts a new process. */
  async unload(): Promise<void> {
    this.epoch++;
    this.clearIdle();
    const current = this.session;
    if (current) this.retire(current, "cancelled", "grace");
    await Promise.all([...this.draining].map((s) => s.exited));
  }

  /** For quitting: the same as `unload`. Nothing is left behind (no child, no timer); the instance can be reused. */
  async close(): Promise<void> {
    await this.unload();
  }

  // ------------------------------------------------------------------------------------------------------------- call bracket

  /** Every public call runs inside this: the idle timer cannot fire while one is in flight, and it restarts when the last one ends. */
  private async call<T>(start: () => Session, run: (s: Session) => Promise<T>): Promise<T> {
    this.activeCalls++;
    this.clearIdle();
    try {
      return await run(start());
    } finally {
      this.activeCalls--;
      this.lastActivityAt = this.now();
      if (this.activeCalls === 0) this.armIdle();
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.session) return;
    this.idleTimer = setTimeout(() => this.onIdle(), this.idleUnloadMs);
    this.idleTimer.unref?.();
  }

  private onIdle(): void {
    this.idleTimer = null;
    if (this.activeCalls > 0 || !this.session) return;
    const idleFor = this.now() - this.lastActivityAt;
    if (idleFor < this.idleUnloadMs) {
      this.idleTimer = setTimeout(() => this.onIdle(), this.idleUnloadMs - idleFor);
      this.idleTimer.unref?.();
      return;
    }
    this.retire(this.session, "cancelled", "grace");
  }

  // ------------------------------------------------------------------------------------------------------------- the process

  /** The live session, spawning one if there is none. Synchronous, so two calls at once share one process. */
  private start(): Session {
    if (this.session && !this.session.retired && !this.session.hasExited) return this.session;
    const found = this.resolve();
    if (!found) throw new DictationError("helper-missing");
    let proc: HelperProc;
    try {
      proc = coreSpawn([found.bin, "--vad", found.vad], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: childEnv({}, this.env()),
      }) as unknown as HelperProc;
    } catch {
      // The files were found a moment ago, so the spawn itself failed (no free descriptors or processes): retryable. Only a file that has
      // gone since is "missing".
      throw new DictationError(this.resolve() ? "helper-crashed" : "helper-missing");
    }
    // The helper must not keep the core alive: a core that exits closes its stdin, and the helper frees its model and exits.
    try {
      proc.unref?.();
    } catch {
      /* not supported */
    }
    const session = new Session(proc);
    this.session = session;
    session.reading = this.readLoop(session);
    void session.exited.then(async () => {
      session.hasExited = true;
      if (session.killTimer) clearTimeout(session.killTimer);
      session.killTimer = null;
      this.draining.delete(session);
      // The exit can be reported before the last stdout chunk has been handled: let the reader finish (bounded, in case a grandchild
      // holds the pipe open) so an answer the helper did write is delivered before the session is retired.
      let guard: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        session.reading,
        new Promise<void>((resolve) => {
          guard = setTimeout(resolve, STDOUT_DRAIN_MS);
          guard.unref?.();
        }),
      ]);
      if (guard) clearTimeout(guard);
      // An exit nobody asked for: whatever is still waiting will never be answered.
      this.retire(session, "helper-crashed", "now");
    }).catch(() => undefined);
    return session;
  }

  /**
   * End a session: detach it, fail everything pending with `code`, and stop the process. `now` SIGKILLs it; `grace` closes stdin
   * (the helper frees its model and exits) and SIGKILLs it if it is still alive 5 s later.
   */
  private retire(session: Session, code: DictationErrorCode, how: "now" | "grace", oldestRan = true): void {
    const first = !session.retired;
    session.retired = true;
    if (this.session === session) {
      this.session = null;
      this.clearIdle();
    }
    if (first) {
      if (!session.hasExited) this.draining.add(session);
      const waiting = [...session.pending.values()];
      // The helper takes requests in order, one at a time. When the process dies on its own the oldest unanswered request is the one
      // it was running (it may be why it died); everything behind it never ran. When the caller already settled the oldest (a timeout,
      // an `internal` answer), everything left never ran.
      const ran = oldestRan ? waiting.find((p) => p.cmd !== "cancel") : undefined;
      for (const p of waiting) {
        // The caller already gave this one up: it is never run again, not even as a request that "never ran".
        if (p.cancelled) {
          this.settle(session, p, new DictationError("cancelled"));
          continue;
        }
        const neverRan = code === "helper-crashed" && p !== ran && (p.cmd === "detect" || p.cmd === "transcribe" || p.cmd === "verify");
        // A retry loads the model its request was queued for, not the newest one asked for since.
        this.settle(session, p, neverRan ? new NeverRanError(p.cmd === "verify" ? null : p.model) : new DictationError(code));
      }
    }
    if (session.hasExited) return;
    if (how === "now") {
      if (session.killTimer) clearTimeout(session.killTimer);
      session.killTimer = null;
      this.kill(session);
      return;
    }
    if (!first) return;
    try {
      void Promise.resolve(session.proc.stdin.end?.()).catch(() => undefined);
    } catch {
      /* already closed */
    }
    session.killTimer = setTimeout(() => this.kill(session), DICTATION_HELPER_EXIT_GRACE_MS);
  }

  private kill(session: Session): void {
    try {
      session.proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }

  private settle(session: Session, p: Pending, err: Error | null, msg?: Record<string, unknown>): void {
    if (p.settled) return;
    p.settled = true;
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    session.pending.delete(p.id);
    if (p.callerId !== null && this.byCaller.get(p.callerId)?.pending === p) this.byCaller.delete(p.callerId);
    if (err) p.reject(err);
    else p.resolve(msg ?? {});
    this.armHead(session);
  }

  /**
   * The helper works one request at a time, so a request's limit only runs while it is the oldest unanswered one: time spent queued
   * behind a slow `load` is not its own. The oldest request is always timed, so a hung helper is still killed at that request's limit.
   */
  private armHead(session: Session): void {
    if (session.retired) return;
    const head = session.pending.values().next().value as Pending | undefined;
    if (!head || head.settled || head.timer) return;
    head.timer = setTimeout(() => {
      // The one that timed out says so (one the caller had already cancelled just ends cancelled); the rest fail with the process.
      this.settle(session, head, new DictationError(head.cancelled ? "cancelled" : "timeout"));
      this.retire(session, "helper-crashed", "now", false);
    }, head.timeoutMs);
  }

  // ------------------------------------------------------------------------------------------------------------- reading

  private async readLoop(session: Session): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of session.proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) this.onLine(session, line);
        }
        if (buf.length > MAX_LINE_BYTES) throw new Error("line too long");
      }
    } catch {
      // A broken pipe or an oversize line: the stream cannot be trusted any more.
      if (!session.retired) this.retire(session, "helper-crashed", "now");
      return;
    }
    // stdout closed: the helper is gone or going. If it was not asked to close, its pending calls will never be answered.
    if (!session.retired) this.retire(session, "helper-crashed", "now");
  }

  private onLine(session: Session, line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return; // not JSON: ignored, never logged
    }
    if (msg.id === null && msg.error === "bad-request") {
      // The helper could not read a line of ours and is exiting; the stream is lost.
      this.retire(session, "helper-crashed", "now");
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = session.pending.get(msg.id);
    if (!p) return;
    if (msg.ok === true) {
      this.settle(session, p, null, msg);
      return;
    }
    const err = helperError(msg.error);
    this.settle(session, p, err);
    // The real helper exits right after answering `internal` to an inference request (its Metal backend cannot be trusted any more).
    // Do not wait for the EOF: until it arrives this session would still count as having the model loaded, and `warm` or the next
    // request would go to a process that is leaving. Whatever was queued behind it never ran (and a detect, a transcribe or a verify of
    // those is run again on the next process).
    if (err.code === "internal" && (p.cmd === "detect" || p.cmd === "transcribe")) this.retire(session, "helper-crashed", "now", false);
    // A load that failed inside the model code (`internal`, or a hash `model-mismatch`) may leave the real helper leaking buffers, so it
    // leaves right after answering (main.cpp `answer_and_exit`). The load itself is settled with its own code above, so it is never
    // retried as a crash; whatever was queued behind it never ran and goes to the next process.
    if (p.cmd === "load" && (err.code === "internal" || err.code === "model-mismatch")) this.retire(session, "helper-crashed", "now", false);
  }

  // ------------------------------------------------------------------------------------------------------------- writing

  /**
   * Send one request and wait for its answer. The frame is queued behind the earlier ones on this session; `timeoutMs` runs from the
   * moment every earlier request has been answered (see `armHead`), so a helper that stops reading or answering is killed rather
   * than waited on forever.
   */
  private send(
    session: Session,
    cmd: Cmd,
    fields: Record<string, unknown>,
    timeoutMs: number,
    extra: { pcm?: Uint8Array; callerId?: string } = {},
  ): Promise<Record<string, unknown>> {
    if (session.retired) return Promise.reject(new DictationError("helper-crashed"));
    const callerId = extra.callerId ?? null;
    if (callerId !== null && this.byCaller.has(callerId)) return Promise.reject(new DictationError("bad-request"));
    const id = session.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const p: Pending = { id, cmd, callerId, resolve, reject, timeoutMs, timer: null, started: false, cancelled: false, settled: false, model: session.desired?.model ?? null };
      session.pending.set(id, p);
      if (callerId !== null) this.byCaller.set(callerId, { session, pending: p });
      this.armHead(session);
      const pcm = extra.pcm;
      const header: Record<string, unknown> = { id, cmd, ...fields };
      if (pcm) header.bytes = pcm.length;
      const line = JSON.stringify(header) + "\n";
      session.writeChain = session.writeChain.then(() => this.writeFrame(session, p, line, pcm));
    });
  }

  private async writeFrame(session: Session, p: Pending, line: string, pcm: Uint8Array | undefined): Promise<void> {
    if (p.settled || session.retired) return;
    p.started = true;
    try {
      const sink = session.proc.stdin;
      await sink.write(line);
      if (pcm) {
        for (let off = 0; off < pcm.length; off += WRITE_SLICE_BYTES) {
          if (session.retired) return;
          await sink.write(pcm.subarray(off, Math.min(off + WRITE_SLICE_BYTES, pcm.length)));
          await sink.flush?.();
        }
      } else {
        await sink.flush?.();
      }
    } catch {
      // The pipe is closed: the process is gone or going.
      this.retire(session, "helper-crashed", "now");
    }
  }

  // ------------------------------------------------------------------------------------------------------------- loading

  /** Load `model` into this process unless it is the one already loaded or being loaded (concurrent warms share one `load`). */
  private ensureLoaded(session: Session, model: DictationHelperModel): Promise<void> {
    const key = modelKey(model);
    if (session.desired?.key === key) return session.desired.promise;
    // A `load` frees whatever was loaded, whether it succeeds or not.
    session.loaded = null;
    const promise: Promise<void> = this.send(
      session,
      "load",
      { path: model.path, bytes: model.bytes, sha256: model.sha256 },
      DICTATION_HELPER_TIMEOUTS_MS.load,
    ).then(
      () => {
        if (session.desired === entry && !session.retired) session.loaded = model;
      },
      (e: unknown) => {
        if (session.desired === entry) session.desired = null;
        throw toError(e);
      },
    );
    const entry: LoadEntry = { key, model, promise };
    session.desired = entry;
    return promise;
  }
}
