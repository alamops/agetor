// The dictation model manager (docs/plans/agetor-whisper.md §4.4): downloads the two catalog models, resumes a
// dropped download, has the helper check the hash, and removes them. It is the only code that downloads a model,
// and only `start` does it, which only the Download route calls: nothing in this module starts a download at
// import, at boot, at `status()` or after a restart (plan §7.1).
//
// Trust. The folder `<dataDir>/dictation/models` sits in a folder an agent can write, so every path is built from
// the catalog's file names (never from input), the folders are plain 0700 directories this module creates or
// repairs, a symlink or other non-regular file where a model or its `.partial` should be is replaced rather than
// followed, and every file is opened with O_NOFOLLOW and confirmed regular through its descriptor. The hash is not
// computed here: the helper's `verify` does it off the main thread, and the helper checks it again at every load.
//
// Nothing here logs. An error carries only a `DictationErrorCode`, never a URL or a path.

import type { FileHandle } from "node:fs/promises";
import { constants, type Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { remoteSeamsAllowed } from "../../shared/build-flags.ts";
import {
  DICTATION_MODEL_BASE,
  DICTATION_MODELS,
  type DictationErrorCode,
  type DictationModel,
  type DictationModelId,
  type DictationStatus,
} from "../../shared/dictation.ts";
import type { AppEvent } from "../../shared/types.ts";
import { isPlainDirBelow } from "../no-follow.ts";

export class DictationModelError extends Error {
  readonly code: DictationErrorCode;
  constructor(code: DictationErrorCode, message?: string) {
    super(message ?? code);
    this.name = "DictationModelError";
    this.code = code;
  }
}

export type DictationModelEvent = Extract<AppEvent, { type: "dictation_model" }>;

export interface DictationModelsDeps {
  /** Models live in `<dataDir>/dictation/models`. */
  dataDir: string;
  emit: (event: DictationModelEvent) => void;
  /** The helper's `verify`: resolves on a match; rejects with an Error carrying `.code` ('model-mismatch', 'model-missing' or another). */
  verify: (path: string, model: DictationModel) => Promise<void>;
  /** Replaces `DICTATION_MODEL_BASE`. For tests; production code passes nothing. An `http://` loopback address is allowed only here and in the env seam. */
  base?: string;
  fetchImpl?: typeof fetch;
  /** Free bytes on the volume of the models folder. Default: `statfs`. */
  freeBytes?: (dir: string) => Promise<number>;
  now?: () => number;
  /** Replaces `DICTATION_MODELS`. For tests, which download small files; production code passes nothing. */
  catalog?: readonly DictationModel[];
  /** Replaces `DICTATION_DOWNLOAD_LIMITS.windowBytes`. For tests; production code passes nothing. */
  windowBytes?: number;
  /** Replaces `DICTATION_DOWNLOAD_LIMITS.stallTimeoutMs`. For tests; production code passes nothing. */
  stallTimeoutMs?: number;
  /** Replaces `DICTATION_DOWNLOAD_LIMITS.retryBaseMs`, the first retry delay. For tests; production code passes nothing. */
  retryBaseMs?: number;
}

export interface DictationModels {
  status(): Promise<DictationStatus["models"]>;
  /** The final file path (the catalog's file name only). Throws `bad-request` for an id that is not in the catalog. */
  path(id: DictationModelId): string;
  /** The file exists with the exact size. No hashing here. */
  isReady(id: DictationModelId): Promise<boolean>;
  /** Start or resume. A second call for the same id joins the first. Rejects only on a precondition (`bad-request`, `no-space`); progress and failure arrive as events. */
  start(id: DictationModelId): Promise<void>;
  /** Abort, keep the `.partial`, emit `cancelled`. Works during `verifying` too. */
  cancel(id: DictationModelId): Promise<void>;
  /** Cancel, delete the file and the `.partial`, emit `removed`. */
  remove(id: DictationModelId): Promise<void>;
  /** Delete the final file after a load-time hash mismatch and emit `removed`. */
  discardCorrupt(id: DictationModelId): Promise<void>;
  /** Abort every download quietly and keep every `.partial`. No events. */
  shutdown(): Promise<void>;
}

/** Free space needed on top of the bytes still to download. */
const FREE_SPACE_MARGIN_BYTES = 200 * 1024 * 1024;
/** Progress events are at most 4 a second. */
const PROGRESS_MIN_INTERVAL_MS = 250;
/**
 * `windowBytes`: the file is fetched in `Range` windows of this size, never in one response. The platform's fetch reads the socket as
 * fast as it delivers, whether or not we have written the bytes yet, so a single 574 MB response on a fast link piles up in memory
 * (measured at 110 MB/s: up to 945 MB extra and 871 ms of main-thread lag) and the main thread is shared by every task. A window
 * bounds what can be in flight at once (measured with windows: about 180 MB and 153 ms). Hugging Face honors Range; a server that
 * does not answers 200 with the whole file, which is accepted (unbounded, as before) when it declares exactly the model's length or when
 * nothing is on disk yet; with bytes on disk a 200 that declares no length is retried like a transient failure, never written over them.
 * A 200 that declares no length never said it was this file (a proxy's page looks the same), so what it sends is not the start of the
 * model: when it ends short (the body ends, the connection drops, a stall or a cancel) the partial is emptied and the next window asks
 * from byte 0. Only a body that reaches exactly the model's size is kept (it is then hashed like any other).
 * `stallTimeoutMs`: no response headers, or no body bytes, for this long: that try of the window ends (it is retried like any
 * transient failure) and, once the retries are spent, the download fails with `network` and keeps the `.partial`.
 * `windowRetries`, `retryBaseMs`, `retryMaxMs`: a window that fails for a transient reason (a connection that dropped, reset or stalled,
 * a 408/425/429/5xx, a body that ended early, a stray 416, a 200 that declares no length while bytes are on disk) is asked again, at most
 * `windowRetries` more times, after `retryBaseMs` doubling up to `retryMaxMs`, each delay jittered to 50-100 %. The count starts over
 * whenever a try brings in bytes past the furthest offset the job has reached, so a slow flaky link that keeps moving is never cut off, and one that moves nothing ends in five tries.
 * Anything else (a 404 or other 4xx, a Content-Range that is not this file, more bytes than the model, a disk error) is permanent.
 */
export const DICTATION_DOWNLOAD_LIMITS = {
  windowBytes: 16 * 1024 * 1024,
  stallTimeoutMs: 30_000,
  windowRetries: 4,
  retryBaseMs: 500,
  retryMaxMs: 8_000,
} as const;
const MAX_REDIRECTS = 5;
const MODEL_DIR_MODE = 0o700;
const MODEL_FILE_MODE = 0o600;
const PARTIAL_SUFFIX = ".partial";
const OPEN_PARTIAL_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const HTTPS_URL = /^https:\/\/[^\s/]+(?:\/.*)?$/;
const LOOPBACK_HTTP_URL = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/.*)?$/;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Statuses that say "try again": request timeout, too early, too many requests and every server error. Anything else that is not 200 or 206 is permanent. */
const isTransientStatus = (status: number): boolean => status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);

const ERROR_CODES: Record<DictationErrorCode, true> = {
  busy: true,
  "helper-missing": true,
  "helper-crashed": true,
  "model-missing": true,
  "model-mismatch": true,
  timeout: true,
  cancelled: true,
  "too-long": true,
  "bad-request": true,
  "no-space": true,
  network: true,
  internal: true,
};

type StopReason = "cancel" | "remove" | "shutdown";
type JobPhase = "downloading" | "verifying" | "committing";

interface Job {
  readonly model: DictationModel;
  readonly ctl: AbortController;
  phase: JobPhase;
  received: number;
  /** The furthest offset this job has reached over all its tries (`received` can start over after a 200; this only grows). */
  reach: number;
  /** How many bytes of the partial file are there to protect: the file's size when it was opened, then the most any write reached. Drops to 0 when the file is emptied. */
  disk: number;
  stopReason: StopReason | null;
  stalled: boolean;
  /** The abort controller of the try in flight: a stall ends that try only, a cancel (`ctl`) ends the job. */
  attempt: AbortController | null;
  alreadyReady: boolean;
  lastEmit: number;
  timer: ReturnType<typeof setTimeout> | null;
  preflight: Promise<void>;
  done: Promise<void>;
  resolveDone: () => void;
}

function fsError(e: unknown): DictationModelError {
  if (e instanceof DictationModelError) return e;
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return new DictationModelError(code === "ENOSPC" || code === "EDQUOT" ? "no-space" : "internal");
}

/** An fs step whose failure is a `DictationModelError` (disk full is `no-space`, anything else `internal`). */
async function fsStep<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    throw fsError(e);
  }
}

function isNotFound(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

function codeOfVerifyError(e: unknown): DictationErrorCode {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && Object.hasOwn(ERROR_CODES, code) ? (code as DictationErrorCode) : "internal";
}

/** A directory that is a real directory (not a symlink or a file), mode 0700. Creates it, repairs it, or replaces what stood there. */
async function ensurePlainDir(dir: string): Promise<void> {
  let st = await lstatOrNull(dir);
  if (st && !st.isDirectory()) {
    // A symlink or file where the folder belongs: remove the entry itself (rm never follows a final symlink), then recreate it.
    await fsp.rm(dir, { force: true, recursive: true });
    st = null;
  }
  if (!st) {
    try {
      await fsp.mkdir(dir, { mode: MODEL_DIR_MODE });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    st = await lstatOrNull(dir);
    if (!st || !st.isDirectory()) throw new DictationModelError("internal");
  }
  if ((Number(st.mode) & 0o077) !== 0) await fsp.chmod(dir, MODEL_DIR_MODE);
}

async function defaultFreeBytes(dir: string): Promise<number> {
  const s = await fsp.statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

export function createDictationModels(deps: DictationModelsDeps): DictationModels {
  const catalog = deps.catalog ?? DICTATION_MODELS;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const freeBytes = deps.freeBytes ?? defaultFreeBytes;
  const now = deps.now ?? Date.now;
  const windowBytes = Math.max(1, Math.floor(deps.windowBytes ?? DICTATION_DOWNLOAD_LIMITS.windowBytes));
  const stallTimeoutMs = deps.stallTimeoutMs ?? DICTATION_DOWNLOAD_LIMITS.stallTimeoutMs;
  const retryBaseMs = Math.max(0, deps.retryBaseMs ?? DICTATION_DOWNLOAD_LIMITS.retryBaseMs);
  const dictationDir = path.join(deps.dataDir, "dictation");
  const modelsDir = path.join(dictationDir, "models");
  const jobs = new Map<DictationModelId, Job>();
  /** A removal that is still deleting, by model: a Download pressed meanwhile waits for it instead of writing a partial it is about to delete. */
  const removals = new Map<DictationModelId, Promise<void>>();
  let closed = false;

  function lookup(id: unknown): DictationModel {
    const model = typeof id === "string" ? catalog.find((m) => m.id === id) : undefined;
    // The file name comes from the catalog row, never from the caller; a name that is not a bare file name would be a bad catalog.
    if (!model || path.basename(model.file) !== model.file || model.file === "" || model.file.startsWith(".")) {
      throw new DictationModelError("bad-request");
    }
    return model;
  }

  const finalPath = (m: DictationModel): string => path.join(modelsDir, m.file);
  const partialPath = (m: DictationModel): string => path.join(modelsDir, m.file + PARTIAL_SUFFIX);

  /** Where a download comes from. The env seam is guarded INLINE (see `src/shared/build-flags.ts`) so a release bundle holds neither the branch nor the variable's name. */
  function resolveBase(): { base: string; custom: boolean } {
    let base: string = DICTATION_MODEL_BASE;
    if (deps.base) {
      base = deps.base;
    } else if (
      !(typeof __AGETOR_RELEASE_BUILD__ !== "undefined" && __AGETOR_RELEASE_BUILD__) &&
      remoteSeamsAllowed(process.env) &&
      process.env.AGETOR_DICTATION_MODEL_BASE
    ) {
      base = process.env.AGETOR_DICTATION_MODEL_BASE;
    }
    base = base.replace(/\/+$/, "");
    const custom = base !== DICTATION_MODEL_BASE;
    // A custom base is https, or plain http to this machine for the local test server. Anything else is refused, never replaced by the real host.
    if (!(HTTPS_URL.test(base) || (custom && LOOPBACK_HTTP_URL.test(base)))) throw new DictationModelError("internal");
    return { base, custom };
  }

  function send(model: DictationModel, phase: DictationModelEvent["phase"], receivedBytes: number, error?: DictationErrorCode): void {
    try {
      deps.emit({
        type: "dictation_model",
        modelId: model.id,
        phase,
        receivedBytes,
        totalBytes: model.bytes,
        ...(error ? { error } : {}),
      });
    } catch {
      // A listener that throws must not break a download.
    }
  }

  function progress(job: Job, force: boolean): void {
    // A job that was told to stop (cancel, remove, shutdown) says nothing more, even about a disk write that was already in flight.
    if (job.stopReason) return;
    const t = now();
    if (!force && t - job.lastEmit < PROGRESS_MIN_INTERVAL_MS) return;
    job.lastEmit = t;
    send(job.model, "downloading", job.received);
  }

  function arm(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      job.stalled = true;
      // The try in flight ends; the job does not, so a stall is retried like any transient failure.
      (job.attempt ?? job.ctl).abort();
    }, stallTimeoutMs);
  }

  function disarm(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
  }

  function finishJob(job: Job): void {
    disarm(job);
    if (jobs.get(job.model.id) === job) jobs.delete(job.model.id);
    job.resolveDone();
  }

  /** The folders are plain directories all the way down from the data dir (a symlinked folder is never read through). */
  function foldersArePlain(): boolean {
    return isPlainDirBelow(deps.dataDir, modelsDir);
  }

  async function readyOnDisk(model: DictationModel): Promise<boolean> {
    if (!foldersArePlain()) return false;
    try {
      const st = await lstatOrNull(finalPath(model));
      return !!st && st.isFile() && st.size === model.bytes;
    } catch {
      return false;
    }
  }

  async function partialSizeOnDisk(model: DictationModel): Promise<number> {
    if (!foldersArePlain()) return 0;
    try {
      const st = await lstatOrNull(partialPath(model));
      return st && st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Start: the preconditions
  // ---------------------------------------------------------------------------

  async function preflight(job: Job): Promise<void> {
    const model = job.model;
    await fsStep(fsp.mkdir(deps.dataDir, { recursive: true }));
    await fsStep(ensurePlainDir(dictationDir));
    await fsStep(ensurePlainDir(modelsDir));
    if (await readyOnDisk(model)) {
      job.alreadyReady = true;
      job.received = model.bytes;
      return;
    }
    const partial = partialPath(model);
    const st = await fsStep(lstatOrNull(partial));
    let have = 0;
    if (st) {
      if (!st.isFile() || st.size > model.bytes) {
        // A symlink, directory or pipe, or more bytes than the model has: not a partial download of this file.
        await fsStep(fsp.rm(partial, { force: true, recursive: true }));
      } else {
        have = st.size;
      }
    }
    job.received = have;
    job.disk = have;
    if (have < model.bytes) {
      let free: number | null = null;
      try {
        free = await freeBytes(modelsDir);
      } catch {
        // Unknown free space is not "no space": the download goes ahead, and a full disk surfaces as `no-space` from the write.
        free = null;
      }
      if (free !== null && free < model.bytes - have + FREE_SPACE_MARGIN_BYTES) throw new DictationModelError("no-space");
    }
  }

  // ---------------------------------------------------------------------------
  // The download
  // ---------------------------------------------------------------------------

  function allowedUrl(url: URL, custom: boolean): boolean {
    if (url.protocol === "https:") return true;
    return custom && url.protocol === "http:" && LOOPBACK_HTTP_URL.test(url.origin + "/");
  }

  /** GET `url` with an optional Range (`first-last`, inclusive), following at most MAX_REDIRECTS redirects by hand so each hop is checked. Only a Range header is sent: no cookies, no credentials. */
  async function request(job: Job, first: string, range: { first: number; last: number } | null, custom: boolean): Promise<Response> {
    let url = first;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new DictationModelError("network");
      }
      if (!allowedUrl(parsed, custom)) throw new DictationModelError("network");
      const headers: Record<string, string> = { "Accept-Encoding": "identity" };
      if (range) headers.Range = `bytes=${range.first}-${range.last}`;
      arm(job);
      const res = await fetchImpl(parsed.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        credentials: "omit",
        signal: job.attempt ? AbortSignal.any([job.ctl.signal, job.attempt.signal]) : job.ctl.signal,
      });
      if (!REDIRECT_STATUSES.has(res.status)) return res;
      const location = res.headers.get("location");
      void res.body?.cancel().catch(() => undefined);
      if (!location) throw new DictationModelError("network");
      try {
        url = new URL(location, parsed).toString();
      } catch {
        throw new DictationModelError("network");
      }
    }
    throw new DictationModelError("network");
  }

  async function openPartial(job: Job): Promise<FileHandle> {
    const model = job.model;
    const p = partialPath(model);
    const st = await fsStep(lstatOrNull(p));
    if (st && !st.isFile()) await fsStep(fsp.rm(p, { force: true, recursive: true }));
    const fh = await fsStep(fsp.open(p, OPEN_PARTIAL_FLAGS, MODEL_FILE_MODE));
    try {
      const fst = await fsStep(fh.stat());
      if (!fst.isFile()) throw new DictationModelError("internal");
      if (fst.size > model.bytes) {
        await fsStep(fh.truncate(0));
        job.received = 0;
      } else {
        job.received = fst.size;
      }
      job.reach = job.received;
      job.disk = job.received;
      return fh;
    } catch (e) {
      await fh.close().catch(() => undefined);
      throw e;
    }
  }

  async function writeAll(fh: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
    let written = 0;
    while (written < chunk.length) {
      const { bytesWritten } = await fsStep(fh.write(chunk, written, chunk.length - written, position + written));
      if (bytesWritten <= 0) throw new DictationModelError("internal");
      written += bytesWritten;
    }
  }

  /** The Content-Length a response declares, or null when it declares none (or nonsense). */
  function declaredLength(res: Response): number | null {
    const h = res.headers.get("content-length");
    if (h === null || h.trim() === "") return null;
    const n = Number(h);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  /**
   * An answer that is not this file. Nothing has been written or truncated yet when this is called, so the partial stays as it is:
   * "the server said something odd" is no evidence that the bytes already on disk are wrong. The one exception is a download that has
   * no bytes to protect and a file longer than the catalog's, which is the catalog's `model-mismatch` (the file at that address is not
   * the model). Everything else is `network`, and the next press tries again from the same offset. "Bytes to protect" is what is in the
   * file (`job.disk`), not what this try has received: a 200 that declares the exact length restarts `received` at 0 while the file
   * still holds up to 400 MB.
   */
  function refuse(job: Job, res: Response, theirBytes: number | null): never {
    void res.body?.cancel().catch(() => undefined);
    throw new DictationModelError(job.disk === 0 && theirBytes !== null && theirBytes > job.model.bytes ? "model-mismatch" : "network");
  }

  /**
   * Empty the partial after an answer that never said it was this file ended short, so nothing of it is ever resumed. `received` and
   * `disk` are 0 before the truncate is awaited. A truncate that fails changes nothing that matters: every later window writes from
   * byte 0 over whatever is left, and the leftovers are never longer than the model.
   */
  async function startOver(job: Job, fh: FileHandle): Promise<void> {
    job.received = 0;
    job.disk = 0;
    try {
      await fh.truncate(0);
    } catch {
      /* see above */
    }
  }

  /**
   * One try at the window that starts at `job.received`. Resolves `"done"` when the window's bytes are in and `"retry"` when the
   * answer was a transient failure (a 408/425/429/5xx, a stray 416, a 200 that declares no length while bytes are on disk, a body
   * that ended early). Throws a `DictationModelError` for the model's own, permanent failures; any other throw comes from fetch or
   * the body stream (a dropped, reset or stalled connection) and the caller treats it as transient. Every check of an answer
   * happens before the first byte of it is written, and only one thing ever writes at an offset other than the end of the file: a
   * 200 whose declared length is exactly the model's, which is written over the partial from byte 0 without truncating it first.
   * No answer, however odd, is evidence that the bytes already on disk are wrong, so nothing truncates a partial that was there
   * before the answer. The one truncate is of a file that held nothing: a 200 with no declared length is only accepted then, and
   * if it ends short (`startOver`) its bytes are not resumable.
   */
  async function fetchWindow(job: Job, fh: FileHandle, url: string, custom: boolean): Promise<"done" | "retry"> {
    const model = job.model;
    const offset = job.received;
    const want = Math.min(windowBytes, model.bytes - offset);
    const res = await request(job, url, { first: offset, last: offset + want - 1 }, custom);
    arm(job);
    if (res.status === 416) {
      // The offset is outside the file the server has. With bytes on disk that is a server (or cache) that is wrong, not the
      // partial: keep it and ask again, with the same Range.
      void res.body?.cancel().catch(() => undefined);
      return "retry";
    }
    const declared = declaredLength(res);
    /** How many bytes of this response are wanted, and what the server says it holds. */
    let quota: number;
    let expected: number;
    /** A 200 that declared no length: nothing says its bytes are this file's. */
    let unidentified = false;
    if (res.status === 200) {
      // The server ignored the Range: it sends the whole file, so what it declares must be the model's size. With bytes on disk a
      // 200 that declares nothing could be a chunked error page written over them: only a declared, exact length is taken.
      if (declared === null && job.disk > 0) {
        void res.body?.cancel().catch(() => undefined);
        return "retry";
      }
      if (declared !== null && declared !== model.bytes) refuse(job, res, declared);
      job.received = 0;
      unidentified = declared === null;
      quota = model.bytes;
      expected = model.bytes;
    } else if (res.status === 206) {
      const m = CONTENT_RANGE.exec(res.headers.get("content-range") ?? "");
      if (!m || Number(m[1]) !== offset) refuse(job, res, null);
      const last = Number(m[2]);
      if (m[3] !== "*" && Number(m[3]) !== model.bytes) refuse(job, res, Number(m[3]));
      if (last < offset || last >= model.bytes) refuse(job, res, last + 1);
      if (declared !== null && declared !== last - Number(m[1]) + 1) refuse(job, res, null);
      // A server may answer with a shorter or a longer range than asked: take what is wanted of it.
      quota = Math.min(want, last - offset + 1);
      expected = quota;
    } else {
      void res.body?.cancel().catch(() => undefined);
      if (isTransientStatus(res.status)) return "retry";
      throw new DictationModelError("network");
    }
    if (!res.body) throw new DictationModelError("network");
    const reader = res.body.getReader();
    let got = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        arm(job);
        let chunk = value;
        if (res.status === 200) {
          if (job.received + chunk.length > model.bytes) throw new DictationModelError("model-mismatch");
        } else if (got + chunk.length > quota) {
          chunk = chunk.subarray(0, quota - got);
        }
        if (chunk.length > 0) {
          await writeAll(fh, chunk, job.received);
          job.received += chunk.length;
          if (job.received > job.reach) job.reach = job.received;
          if (job.received > job.disk) job.disk = job.received;
          got += chunk.length;
          progress(job, false);
        }
        if (res.status === 206 && got >= quota) break;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      // Whatever ended this body (its end, a drop, a stall, a cancel), bytes that never said they were this file are not kept short.
      if (unidentified && job.received < model.bytes) await startOver(job, fh);
    }
    // The body ended before the bytes it promised: a dropped connection, retried from where it stopped.
    return got < expected ? "retry" : "done";
  }

  /** Wait before a retry: doubling from `retryBaseMs` to a ceiling, jittered to 50-100 %. A cancel, remove or shutdown ends the wait at once. */
  async function backoff(job: Job, failures: number): Promise<void> {
    disarm(job);
    const ceiling = Math.max(retryBaseMs, DICTATION_DOWNLOAD_LIMITS.retryMaxMs);
    const ms = Math.min(ceiling, retryBaseMs * 2 ** (failures - 1)) * (0.5 + Math.random() / 2);
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        job.ctl.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (job.ctl.signal.aborted) done();
      else job.ctl.signal.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * Fetch the missing bytes into `fh`, one `Range` window at a time, asking a window again when its try failed for a transient
   * reason. At most `windowRetries` retries in a row; a try that brought in bytes past the furthest offset reached starts the count over. Spent retries end in
   * `network` with the `.partial` kept, so the next press resumes. A cancel ends the loop (the caller sees `stopReason`).
   */
  async function download(job: Job, fh: FileHandle, url: string, custom: boolean): Promise<void> {
    const model = job.model;
    let failures = 0;
    while (job.received < model.bytes) {
      const reachBefore = job.reach;
      job.attempt = new AbortController();
      job.stalled = false;
      let outcome: "done" | "retry";
      try {
        outcome = await fetchWindow(job, fh, url, custom);
      } catch (e) {
        // The model's own failures (and a cancel) end the download; a dropped, reset or stalled connection is a retry.
        if (job.stopReason || e instanceof DictationModelError) throw e;
        outcome = "retry";
      } finally {
        job.attempt = null;
      }
      if (job.stopReason) return;
      if (outcome === "done") {
        failures = 0;
        continue;
      }
      // Only bytes past the furthest offset reached count as progress: a server that ignores Range and cuts every whole-file 200 at
      // the same byte rewrites the same bytes on each try.
      if (job.reach > reachBefore) failures = 0;
      if (++failures > DICTATION_DOWNLOAD_LIMITS.windowRetries) throw new DictationModelError("network");
      await backoff(job, failures);
      if (job.stopReason) return;
    }
  }

  function errorCodeOf(e: unknown): DictationErrorCode {
    if (e instanceof DictationModelError) return e.code;
    // Everything else comes from fetch or the body stream: the connection dropped, timed out or was refused.
    return "network";
  }

  async function runDownload(job: Job, url: string, custom: boolean): Promise<void> {
    const model = job.model;
    let fh: FileHandle | null = null;
    // The terminal answer (`failed` or `ready`) is announced in `finally`, after `finishJob` has taken the job out of the map: a
    // listener that reads `status()` or presses Download again from inside the event must see a finished job, not a running one.
    let outcome: { phase: "failed" | "ready"; receivedBytes: number; error?: DictationErrorCode } | null = null;
    try {
      if (job.received < model.bytes) {
        fh = await openPartial(job);
        progress(job, true);
        if (job.received < model.bytes) await download(job, fh, url, custom);
        disarm(job);
      }
      if (fh) {
        await fsStep(fh.sync());
        await fsStep(fh.close());
        fh = null;
      }
      if (job.stopReason) return;
      // The folder can be a symlink by now (swapped during the download, which wrote through the descriptor it had open): the size
      // of whatever sits at that name behind the link is no business of this job, and the answer is `internal`, not a retry.
      if (!foldersArePlain()) throw new DictationModelError("internal");
      const st = await fsStep(lstatOrNull(partialPath(model)));
      if (!st || !st.isFile() || st.size !== model.bytes) {
        // The stream ended early: a dropped connection that resumes next time.
        throw new DictationModelError("network");
      }
      // A cancel or remove can land while the lstat above is in flight, and the folders can be swapped for symlinks during a long
      // download. Nothing below awaits before the helper's `verify` is called, so these checks are the last word.
      if (job.stopReason) return;
      if (!foldersArePlain()) throw new DictationModelError("internal");
      job.phase = "verifying";
      disarm(job);
      job.received = model.bytes;
      send(model, "verifying", model.bytes);
      try {
        await deps.verify(partialPath(model), model);
      } catch (e) {
        if (job.stopReason) return;
        const code = codeOfVerifyError(e);
        if (code === "model-mismatch" && foldersArePlain()) await fsp.rm(partialPath(model), { force: true, recursive: true }).catch(() => undefined);
        outcome = { phase: "failed", receivedBytes: job.received, error: code };
        return;
      }
      if (job.stopReason) return;
      job.phase = "committing";
      try {
        // The folders were checked before the download's last byte was verified; a swap since then must not take the rename outside.
        if (!foldersArePlain()) throw new DictationModelError("internal");
        await fsStep(fsp.rm(finalPath(model), { force: true, recursive: true }));
        if (!foldersArePlain()) throw new DictationModelError("internal");
        await fsStep(fsp.rename(partialPath(model), finalPath(model)));
      } catch (e) {
        outcome = { phase: "failed", receivedBytes: job.received, error: errorCodeOf(e) };
        return;
      }
      outcome = { phase: "ready", receivedBytes: model.bytes };
    } catch (e) {
      if (job.stopReason) return;
      const code = job.stalled ? "network" : errorCodeOf(e);
      if (code === "model-mismatch") {
        // More bytes than the catalog says (or a file of another size): what is on disk is not this model.
        if (fh) await fh.close().catch(() => undefined);
        fh = null;
        if (foldersArePlain()) await fsp.rm(partialPath(model), { force: true, recursive: true }).catch(() => undefined);
        job.received = 0;
        job.disk = 0;
      }
      outcome = { phase: "failed", receivedBytes: job.received, error: code };
    } finally {
      if (fh) await fh.close().catch(() => undefined);
      finishJob(job);
      if (outcome && !job.stopReason) send(model, outcome.phase, outcome.receivedBytes, outcome.error);
    }
  }

  // ---------------------------------------------------------------------------
  // The public surface
  // ---------------------------------------------------------------------------

  /** Stop a job for `reason` and wait until it has let go of its file (a job waiting on the helper's `verify` is let go of at once: the result is discarded). */
  async function stopJob(job: Job, reason: StopReason): Promise<"detached" | "stopped" | "committed"> {
    if (job.phase === "committing") {
      await job.done;
      return "committed";
    }
    job.stopReason ??= reason;
    job.ctl.abort();
    if (job.phase === "verifying") {
      if (jobs.get(job.model.id) === job) jobs.delete(job.model.id);
      disarm(job);
      return "detached";
    }
    await job.done;
    return "stopped";
  }

  function newJob(model: DictationModel): Job {
    let resolveDone = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    return {
      model,
      ctl: new AbortController(),
      phase: "downloading",
      received: 0,
      reach: 0,
      disk: 0,
      stopReason: null,
      stalled: false,
      attempt: null,
      alreadyReady: false,
      lastEmit: Number.NEGATIVE_INFINITY,
      timer: null,
      preflight: Promise.resolve(),
      done,
      resolveDone,
    };
  }

  const api: DictationModels = {
    async status() {
      const out: DictationStatus["models"] = [];
      for (const model of catalog) {
        const job = jobs.get(model.id);
        if (job) {
          out.push({ id: model.id, state: job.phase === "downloading" ? "downloading" : "verifying", receivedBytes: job.received });
        } else if (await readyOnDisk(model)) {
          out.push({ id: model.id, state: "ready", receivedBytes: model.bytes });
        } else {
          const size = await partialSizeOnDisk(model);
          out.push(size > 0 ? { id: model.id, state: "partial", receivedBytes: Math.min(size, model.bytes) } : { id: model.id, state: "absent", receivedBytes: 0 });
        }
      }
      return out;
    },

    path(id) {
      return finalPath(lookup(id));
    },

    async isReady(id) {
      return readyOnDisk(lookup(id));
    },

    async start(id) {
      const model = lookup(id);
      if (closed) throw new DictationModelError("internal");
      // The claim is taken before the first await, so two presses make one download. A removal in progress is waited out first (it
      // holds the claim while it deletes), and the checks start over afterwards: another press may have come in meanwhile.
      for (;;) {
        const removing = removals.get(model.id);
        if (removing) {
          await removing.catch(() => undefined);
          if (closed) throw new DictationModelError("internal");
          continue;
        }
        const existing = jobs.get(model.id);
        if (!existing) break;
        if (!existing.stopReason) {
          await existing.preflight;
          return;
        }
        await existing.done;
        if (closed) throw new DictationModelError("internal");
      }
      const { base, custom } = resolveBase();
      const job = newJob(model);
      jobs.set(model.id, job);
      job.preflight = preflight(job);
      try {
        await job.preflight;
      } catch (e) {
        finishJob(job);
        throw fsError(e);
      }
      if (job.stopReason) {
        finishJob(job);
        return;
      }
      if (job.alreadyReady) {
        finishJob(job);
        send(model, "ready", model.bytes);
        return;
      }
      const url = `${base}/${encodeURIComponent(model.file)}`;
      // runDownload settles every failure itself; the catch is a last guard so the job never stays in the map.
      void runDownload(job, url, custom).catch(() => finishJob(job));
    },

    async cancel(id) {
      const model = lookup(id);
      const job = jobs.get(model.id);
      if (!job || job.stopReason) return;
      const outcome = await stopJob(job, "cancel");
      if (outcome === "committed") return;
      send(model, "cancelled", job.received);
    },

    async remove(id) {
      const model = lookup(id);
      // The claim is taken before the first await, behind any removal already running, and held until the files are gone and
      // `removed` is announced: a `start` waits for it, so no download writes a partial that this is about to delete.
      const earlier = removals.get(model.id);
      const run = (async (): Promise<void> => {
        await earlier?.catch(() => undefined);
        const job = jobs.get(model.id);
        if (job) await stopJob(job, "remove");
        if (foldersArePlain()) {
          await fsStep(fsp.rm(finalPath(model), { force: true, recursive: true }));
          await fsStep(fsp.rm(partialPath(model), { force: true, recursive: true }));
        }
        send(model, "removed", 0);
      })();
      removals.set(model.id, run);
      try {
        await run;
      } finally {
        if (removals.get(model.id) === run) removals.delete(model.id);
      }
    },

    async discardCorrupt(id) {
      const model = lookup(id);
      if (foldersArePlain()) await fsStep(fsp.rm(finalPath(model), { force: true, recursive: true }));
      send(model, "removed", 0);
    },

    async shutdown() {
      closed = true;
      await Promise.all([...jobs.values()].map((job) => stopJob(job, "shutdown")));
    },
  };
  return api;
}
