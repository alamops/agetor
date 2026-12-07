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
/** No response headers, or no body bytes, for this long: the download fails with `network` and keeps the `.partial`. */
const STALL_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MODEL_DIR_MODE = 0o700;
const MODEL_FILE_MODE = 0o600;
const PARTIAL_SUFFIX = ".partial";
const OPEN_PARTIAL_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const HTTPS_URL = /^https:\/\/[^\s/]+(?:\/.*)?$/;
const LOOPBACK_HTTP_URL = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/.*)?$/;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
  stopReason: StopReason | null;
  stalled: boolean;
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
  const dictationDir = path.join(deps.dataDir, "dictation");
  const modelsDir = path.join(dictationDir, "models");
  const jobs = new Map<DictationModelId, Job>();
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
    const t = now();
    if (!force && t - job.lastEmit < PROGRESS_MIN_INTERVAL_MS) return;
    job.lastEmit = t;
    send(job.model, "downloading", job.received);
  }

  function arm(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      job.stalled = true;
      job.ctl.abort();
    }, STALL_TIMEOUT_MS);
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

  /** GET `url` with an optional Range, following at most MAX_REDIRECTS redirects by hand so each hop is checked. Only a Range header is sent: no cookies, no credentials. */
  async function request(job: Job, first: string, offset: number, custom: boolean): Promise<Response> {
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
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      arm(job);
      const res = await fetchImpl(parsed.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        credentials: "omit",
        signal: job.ctl.signal,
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

  async function restart(job: Job, fh: FileHandle): Promise<void> {
    await fsStep(fh.truncate(0));
    job.received = 0;
  }

  /** Fetch the missing bytes into `fh`. Throws a `DictationModelError` for the model's own failures; anything else is a transport failure. */
  async function download(job: Job, fh: FileHandle, url: string, custom: boolean): Promise<void> {
    const model = job.model;
    let restarted = false;
    for (;;) {
      const offset = job.received;
      const res = await request(job, url, offset, custom);
      arm(job);
      let streamFrom = offset;
      if (res.status === 416 || (res.status === 206 && !rangeStartsAt(res, offset, model.bytes))) {
        // The partial can't be continued from here: start over once, without a Range.
        void res.body?.cancel().catch(() => undefined);
        if (restarted || offset === 0) throw new DictationModelError("network");
        restarted = true;
        await restart(job, fh);
        continue;
      }
      if (res.status === 200) {
        // The server ignored the Range (or there was none): it sends the whole file.
        if (offset > 0) {
          await restart(job, fh);
          streamFrom = 0;
        }
      } else if (res.status !== 206) {
        void res.body?.cancel().catch(() => undefined);
        throw new DictationModelError("network");
      }
      const declaredHeader = res.headers.get("content-length");
      if (declaredHeader !== null && Number.isFinite(Number(declaredHeader)) && streamFrom + Number(declaredHeader) > model.bytes) {
        void res.body?.cancel().catch(() => undefined);
        throw new DictationModelError("model-mismatch");
      }
      if (!res.body) throw new DictationModelError("network");
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arm(job);
          if (job.received + value.length > model.bytes) throw new DictationModelError("model-mismatch");
          await writeAll(fh, value, job.received);
          job.received += value.length;
          progress(job, false);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
      return;
    }
  }

  /** A 206 whose Content-Range starts where the partial ends, for the catalog's file (a different total means the file at that address is not this one). */
  function rangeStartsAt(res: Response, offset: number, total: number): boolean {
    const m = CONTENT_RANGE.exec(res.headers.get("content-range") ?? "");
    if (!m) return false;
    if (Number(m[1]) !== offset) return false;
    return m[3] === "*" || Number(m[3]) === total;
  }

  function errorCodeOf(e: unknown): DictationErrorCode {
    if (e instanceof DictationModelError) return e.code;
    // Everything else comes from fetch or the body stream: the connection dropped, timed out or was refused.
    return "network";
  }

  async function runDownload(job: Job, url: string, custom: boolean): Promise<void> {
    const model = job.model;
    let fh: FileHandle | null = null;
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
        send(model, "failed", job.received, code);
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
        send(model, "failed", job.received, errorCodeOf(e));
        return;
      }
      send(model, "ready", model.bytes);
    } catch (e) {
      if (job.stopReason) return;
      const code = job.stalled ? "network" : errorCodeOf(e);
      if (code === "model-mismatch") {
        // More bytes than the catalog says (or a file of another size): what is on disk is not this model.
        if (fh) await fh.close().catch(() => undefined);
        fh = null;
        if (foldersArePlain()) await fsp.rm(partialPath(model), { force: true, recursive: true }).catch(() => undefined);
        job.received = 0;
      }
      send(model, "failed", job.received, code);
    } finally {
      if (fh) await fh.close().catch(() => undefined);
      finishJob(job);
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
      stopReason: null,
      stalled: false,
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
      // The claim is taken before the first await, so two presses make one download.
      for (let existing = jobs.get(model.id); existing; existing = jobs.get(model.id)) {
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
      const job = jobs.get(model.id);
      if (job) await stopJob(job, "remove");
      if (foldersArePlain()) {
        await fsStep(fsp.rm(finalPath(model), { force: true, recursive: true }));
        await fsStep(fsp.rm(partialPath(model), { force: true, recursive: true }));
      }
      send(model, "removed", 0);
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
