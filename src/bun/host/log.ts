// The host's append-only log: `<dataDir>/hosts/<id>.log`, one JSON record per line
// (docs/plans/agent-host-claude-sdk.md §3.1 rule 1, §7.1 "a record is saved before it
// is sent"). Two halves:
//
//  - `openHostLog` is the host's writer. `append` writes the line to the file and only
//    then tells its listeners (the socket server), so nothing is ever sent that is not
//    already saved. It keeps no record bodies in memory: only a sparse index of byte
//    offsets, so a reader that fell behind is fed from the file.
//  - `readHostLog` / `forEachHostRecord` are the core's reader. They open the file with
//    the no-follow helpers, check owner and mode (the mode check is skipped on Windows,
//    F24) and drop a torn last line.

import { closeSync, constants, fstatSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";
import { openReadNoFollow } from "../no-follow.ts";
import type { HostRecord, HostRecordInput } from "./protocol.ts";

/** One index entry per this many records. */
const INDEX_STEP = 128;
const READ_CHUNK_BYTES = 256 * 1024;
/** The reader gives up on a line longer than this. */
const MAX_LINE_BYTES = 96 * 1024 * 1024;
/** `append` refuses a record whose line is longer than this, so the reader (and the socket frame,
 *  which adds a few dozen bytes) can always take what was written: a record that is too big is
 *  an error at the writer, never a stall at the reader. Callers split long text first
 *  (`appendOutput` in pipe-mode.ts). */
export const MAX_RECORD_BYTES = 90 * 1024 * 1024;

export class RecordTooLargeError extends Error {
  constructor(bytes: number) {
    super(`a log record of ${bytes} bytes is over the ${MAX_RECORD_BYTES} byte limit`);
    this.name = "RecordTooLargeError";
  }
}

/** A host that records megabytes of output makes a lot of short-lived strings, and (measured) its resident
 *  size ratchets up without a collection. Every `GC_CHECK_BYTES` written it may collect, but the collection
 *  is timed and the next one waits until `GC_DUTY` times its cost has passed: a small heap collects in
 *  a few milliseconds and does so often (20 MB of output with no reader stays under 100 MB), a large
 *  heap that takes long to collect is paused for at most 1/(GC_DUTY+1) of the time. */
const GC_CHECK_BYTES = 2 * 1024 * 1024;
const GC_DUTY = 9;

const NEWLINE = 0x0a;
const SEQ_PREFIX = Buffer.from('{"seq":');

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export interface OpenHostLogOptions {
  /** The clock for `at`; tests pin it. */
  now?: () => number;
  /** How bytes are written to the file (a test makes a write fail half way). Default `writeSync`. */
  write?: (fd: number, buf: Buffer, offset: number, length: number) => number;
}

export type AppendListener = (rec: HostRecord, line: string, endOffset: number) => void;

export interface HostLog {
  readonly path: string;
  /** Sequence number of the last record, 0 for an empty log. */
  readonly lastSeq: number;
  /** Bytes in the file. */
  readonly size: number;
  /** Stamp `seq` and `at`, write the line, then call the listeners. Throws when the write fails. */
  append(rec: HostRecordInput): HostRecord;
  /** Called after each line has been written, in order. Returns the unsubscribe function. */
  onAppend(cb: AppendListener): () => void;
  /** Where to start scanning for the record after `afterSeq`: a byte offset at or before it,
   *  and the sequence number of the record found there. */
  locate(afterSeq: number): { offset: number; seq: number };
  /** A reader with its own descriptor, for feeding a connection from the file. */
  reader(): LogReader;
  close(): void;
}

export interface LogReader {
  /**
   * Whole lines from `offset`: a Buffer ending in a newline and the offset after it. At most
   * about `maxBytes`, unless the first line is longer, which is returned whole. Null when there
   * is no complete line at `offset` (the end of the file).
   */
  readLines(offset: number, maxBytes?: number): { data: Buffer; next: number } | null;
  close(): void;
}

/** The `seq` of a log line, read from its first bytes (`{"seq":<n>,`) without parsing it. */
export function seqOfLine(line: Buffer, start = 0): number {
  if (line.compare(SEQ_PREFIX, 0, SEQ_PREFIX.length, start, start + SEQ_PREFIX.length) !== 0) return -1;
  let i = start + SEQ_PREFIX.length;
  let n = 0;
  let digits = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (c < 0x30 || c > 0x39) break;
    n = n * 10 + (c - 0x30);
    digits += 1;
    i += 1;
  }
  return digits === 0 ? -1 : n;
}

type WriteSome = (fd: number, buf: Buffer, offset: number, length: number) => number;

function writeAll(fd: number, buf: Buffer, write: WriteSome = writeSync): void {
  let off = 0;
  while (off < buf.length) off += write(fd, buf, off, buf.length - off);
}

/**
 * Cut the log at `size`. POSIX truncates through the append descriptor itself. Windows can't: libuv opens an `O_APPEND` descriptor
 * with append-only rights (FILE_APPEND_DATA without FILE_WRITE_DATA), so `ftruncate` on it fails with EPERM. There the cut goes
 * through a second, plain write descriptor, closed at once; the append descriptor's next write lands at the new end of the file.
 */
function truncateLog(fd: number, logPath: string, size: number): void {
  if (process.platform !== "win32") {
    ftruncateSync(fd, size);
    return;
  }
  const wfd = openSync(logPath, constants.O_WRONLY | O_NOFOLLOW);
  try {
    ftruncateSync(wfd, size);
  } finally {
    closeSync(wfd);
  }
}

/**
 * Open (creating, mode 0600) the log for appending. An existing file is scanned so `seq` goes
 * on from its last record, and a torn last line is cut off so the next record starts clean.
 */
export function openHostLog(logPath: string, opts: OpenHostLogOptions = {}): HostLog {
  const now = opts.now ?? Date.now;
  const fd = openSync(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | O_NOFOLLOW, 0o600);
  const index: number[] = []; // index[k] = offset of record seq k*INDEX_STEP+1
  let lastSeq = 0;
  let size = 0;
  const listeners = new Set<AppendListener>();
  let closed = false;
  let sinceGcCheck = 0;
  let nextGcAt = 0; // ms timestamp before which no collection is started

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${logPath} is not a regular file`);
    if (st.size > 0) {
      const scan = scanLog(logPath, (seq, offset) => {
        if ((seq - 1) % INDEX_STEP === 0) index[(seq - 1) / INDEX_STEP] = offset;
        lastSeq = seq;
      });
      if (scan.validBytes < st.size) truncateLog(fd, logPath, scan.validBytes);
      size = scan.validBytes;
    }
  } catch (e) {
    closeSync(fd);
    throw e;
  }

  const log: HostLog = {
    path: logPath,
    get lastSeq() {
      return lastSeq;
    },
    get size() {
      return size;
    },
    append(input) {
      if (closed) throw new Error("log is closed");
      const seq = lastSeq + 1;
      const rec = { seq, at: now(), ...input } as HostRecord;
      const line = JSON.stringify(rec);
      if (line.length + 1 > MAX_RECORD_BYTES / 3 && Buffer.byteLength(line) + 1 > MAX_RECORD_BYTES) {
        throw new RecordTooLargeError(Buffer.byteLength(line) + 1);
      }
      const buf = Buffer.from(`${line}\n`);
      // Written before anything is sent: a failure here throws and nothing else happens. A line that was only partly written (a full
      // disk) is cut off at the end of the last whole record: the next record, or the host's `exit`, must not be glued to it.
      try {
        writeAll(fd, buf, opts.write);
      } catch (e) {
        try {
          truncateLog(fd, logPath, size);
        } catch {
          /* the next open of this log cuts a torn last line off (`scanLog`) */
        }
        throw e;
      }
      if ((seq - 1) % INDEX_STEP === 0) index[(seq - 1) / INDEX_STEP] = size;
      size += buf.length;
      lastSeq = seq;
      sinceGcCheck += buf.length;
      if (sinceGcCheck >= GC_CHECK_BYTES) {
        sinceGcCheck = 0;
        const t0 = performance.now();
        if (t0 >= nextGcAt) {
          Bun.gc(true);
          const t1 = performance.now();
          nextGcAt = t1 + (t1 - t0) * GC_DUTY;
        }
      }
      for (const cb of listeners) cb(rec, line, size);
      return rec;
    },
    onAppend(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    locate(afterSeq) {
      if (afterSeq >= lastSeq) return { offset: size, seq: lastSeq + 1 };
      const k = Math.max(0, Math.floor(Math.max(0, afterSeq) / INDEX_STEP));
      return { offset: index[k] ?? 0, seq: k * INDEX_STEP + 1 };
    },
    reader() {
      return openLogReader(logPath, () => size);
    },
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      closeSync(fd);
    },
  };
  return log;
}

function openLogReader(logPath: string, sizeOf: () => number): LogReader {
  const fd = openReadNoFollow(logPath);
  return {
    readLines(offset, maxBytes = READ_CHUNK_BYTES) {
      const size = sizeOf();
      if (offset >= size) return null;
      let want = Math.min(maxBytes, size - offset);
      for (;;) {
        const buf = Buffer.allocUnsafe(want);
        let got = 0;
        while (got < want) {
          const n = readSync(fd, buf, got, want - got, offset + got);
          if (n === 0) break;
          got += n;
        }
        const lastNl = got > 0 ? buf.lastIndexOf(NEWLINE, got - 1) : -1;
        if (lastNl >= 0) return { data: buf.subarray(0, lastNl + 1), next: offset + lastNl + 1 };
        if (offset + got >= size || want >= MAX_LINE_BYTES) return null; // an unfinished line; wait
        want = Math.min(Math.max(want * 4, want + 1), size - offset, MAX_LINE_BYTES);
      }
    },
    close() {
      closeSync(fd);
    },
  };
}

// -- reading, for the core and for opening an existing log -----------------------------

export interface ScanResult {
  /** Bytes up to and including the last complete line. */
  validBytes: number;
  /** The file ended with an unfinished line, which was ignored. */
  torn: boolean;
}

/** Walk the complete lines of a log, calling `onRecord(seq, startOffset)` for each line that
 *  starts with a seq. Used to rebuild the index of an existing log. */
function scanLog(logPath: string, onRecord: (seq: number, offset: number) => void): ScanResult {
  const fd = openReadNoFollow(logPath);
  try {
    let valid = 0;
    let torn = false;
    walkLines(fd, 0, (line, start) => {
      const seq = seqOfLine(line);
      if (seq >= 0) onRecord(seq, start);
      valid = start + line.length + 1;
    }, () => {
      torn = true;
    });
    return { validBytes: valid, torn };
  } finally {
    closeSync(fd);
  }
}

/** Call `onLine(line, startOffset)` for each newline-terminated line of the file from `from`,
 *  `onTorn` for an unfinished last line. */
function walkLines(
  fd: number,
  from: number,
  onLine: (line: Buffer, start: number) => void,
  onTorn: () => void,
): void {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let pos = from;
  let lineStart = from;
  let parts: Buffer[] = [];
  let partsLen = 0;
  for (;;) {
    const n = readSync(fd, chunk, 0, chunk.length, pos);
    if (n === 0) break;
    let i = 0;
    while (i < n) {
      const nl = chunk.indexOf(NEWLINE, i);
      if (nl < 0 || nl >= n) {
        parts.push(Buffer.from(chunk.subarray(i, n)));
        partsLen += n - i;
        break;
      }
      const piece = chunk.subarray(i, nl);
      const line = parts.length > 0 ? Buffer.concat([...parts, piece], partsLen + piece.length) : piece;
      onLine(line, lineStart);
      lineStart += line.length + 1;
      parts = [];
      partsLen = 0;
      i = nl + 1;
    }
    pos += n;
  }
  if (partsLen > 0) onTorn();
}

export interface ReadHostLogOptions {
  /** Only records after this sequence number. */
  afterSeq?: number;
  /** Skip the owner and mode checks; for a file the caller made itself. */
  skipOwnerCheck?: boolean;
}

export interface ReadHostLogResult {
  records: HostRecord[];
  /** An unfinished last line was dropped. */
  torn: boolean;
  /** Complete lines that did not parse as a record; they are skipped. */
  corrupt: number;
}

export interface StreamHostLogResult {
  torn: boolean;
  corrupt: number;
  lastSeq: number;
}

function errnoError(code: string, message: string, p: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: ${message}, open '${p}'`) as NodeJS.ErrnoException;
  err.code = code;
  err.path = p;
  return err;
}

function parseRecord(line: Buffer): HostRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(line.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const r = v as { seq?: unknown; at?: unknown; k?: unknown };
  if (typeof r.seq !== "number" || typeof r.at !== "number" || typeof r.k !== "string") return null;
  return v as HostRecord;
}

/** Open a log for reading: no-follow, and (unless skipped) ours and readable by us alone (not checked on Windows, F24). */
function openLogForRead(logPath: string, opts: ReadHostLogOptions): number {
  const fd = openReadNoFollow(logPath);
  try {
    if (!opts.skipOwnerCheck) {
      const st = fstatSync(fd);
      if (process.platform !== "win32") {
        const uid = process.getuid?.();
        if (uid !== undefined && st.uid !== uid) throw errnoError("EACCES", `owned by uid ${st.uid}, not ${uid}`, logPath);
        if ((st.mode & 0o077) !== 0) {
          throw errnoError("EACCES", `mode ${(st.mode & 0o777).toString(8)} is readable by others`, logPath);
        }
      }
    }
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

interface ReadState {
  corrupt: number;
  torn: boolean;
  lastSeq: number;
}

/** The per-line step of both readers. A line whose `seq` (read from its first bytes) is at or below
 *  `after` is not parsed at all: a reopened core asks for the tail of a log of hundreds of megabytes. */
function recordStep(after: number, onRecord: (rec: HostRecord) => void, st: ReadState): (line: Buffer) => void {
  return (line) => {
    if (line.length === 0) return;
    const seq = seqOfLine(line);
    if (seq >= 0 && seq <= after) {
      st.lastSeq = seq;
      return;
    }
    const rec = parseRecord(line);
    if (!rec) {
      st.corrupt += 1;
      return;
    }
    st.lastSeq = rec.seq;
    if (rec.seq > after) onRecord(rec);
  };
}

/**
 * Call `onRecord` for each record of a host log, in order, without holding the file in memory.
 * The file is opened with `openReadNoFollow` (a planted link is refused) and must belong to the
 * user and, except on Windows (F24), be readable by the user alone. An unfinished last line is
 * dropped. Records at or below `afterSeq` are skipped without being parsed.
 *
 * This runs in one go on the calling thread: use it for tests and small logs. The core's replay of a
 * host's log uses `forEachHostRecordAsync`.
 */
export function forEachHostRecord(
  logPath: string,
  onRecord: (rec: HostRecord) => void,
  opts: ReadHostLogOptions = {},
): StreamHostLogResult {
  const fd = openLogForRead(logPath, opts);
  try {
    const st: ReadState = { corrupt: 0, torn: false, lastSeq: 0 };
    walkLines(fd, 0, recordStep(opts.afterSeq ?? 0, onRecord, st), () => {
      st.torn = true;
    });
    return { torn: st.torn, corrupt: st.corrupt, lastSeq: st.lastSeq };
  } finally {
    closeSync(fd);
  }
}

/** How long the async reader works before it lets the event loop run (CLAUDE.md: ~20 ms slices). */
export const READ_SLICE_MS = 20;

export interface ReadHostLogAsyncOptions extends ReadHostLogOptions {
  /** Work this long between yields; default `READ_SLICE_MS`. */
  sliceMs?: number;
  /** How to yield; default `setImmediate`. */
  yieldNow?: () => Promise<void>;
  /** Checked between lines: true stops the read (the result so far is returned). */
  cancelled?: () => boolean;
}

const defaultYield = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * `forEachHostRecord` that never holds the thread for long: it reads in chunks and, whenever a slice
 * of `sliceMs` has passed (reading, skipping and the time `onRecord` itself takes all count), yields to
 * the event loop. Same order, same checks, same result; records at or below `afterSeq` are skipped
 * without being parsed.
 */
export async function forEachHostRecordAsync(
  logPath: string,
  onRecord: (rec: HostRecord) => void,
  opts: ReadHostLogAsyncOptions = {},
): Promise<StreamHostLogResult> {
  const fd = openLogForRead(logPath, opts);
  try {
    const sliceMs = opts.sliceMs ?? READ_SLICE_MS;
    const yieldNow = opts.yieldNow ?? defaultYield;
    const st: ReadState = { corrupt: 0, torn: false, lastSeq: 0 };
    const step = recordStep(opts.afterSeq ?? 0, onRecord, st);
    let sliceStart = performance.now();
    const maybeYield = async (): Promise<void> => {
      if (performance.now() - sliceStart < sliceMs) return;
      await yieldNow();
      sliceStart = performance.now();
    };
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pos = 0;
    let parts: Buffer[] = [];
    let partsLen = 0;
    outer: for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, pos);
      if (n === 0) break;
      let i = 0;
      while (i < n) {
        if (opts.cancelled?.()) break outer;
        const nl = chunk.indexOf(NEWLINE, i);
        if (nl < 0 || nl >= n) {
          parts.push(Buffer.from(chunk.subarray(i, n)));
          partsLen += n - i;
          break;
        }
        const piece = chunk.subarray(i, nl);
        const line = parts.length > 0 ? Buffer.concat([...parts, piece], partsLen + piece.length) : piece;
        step(line);
        parts = [];
        partsLen = 0;
        i = nl + 1;
        await maybeYield();
      }
      pos += n;
      await maybeYield();
    }
    if (partsLen > 0 && !opts.cancelled?.()) st.torn = true;
    return { torn: st.torn, corrupt: st.corrupt, lastSeq: st.lastSeq };
  } finally {
    closeSync(fd);
  }
}

/** All records of a host log (see `forEachHostRecord`). */
export function readHostLog(logPath: string, opts: ReadHostLogOptions = {}): ReadHostLogResult {
  const records: HostRecord[] = [];
  const r = forEachHostRecord(logPath, (rec) => records.push(rec), opts);
  return { records, torn: r.torn, corrupt: r.corrupt };
}
