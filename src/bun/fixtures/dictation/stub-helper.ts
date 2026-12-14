#!/usr/bin/env bun
/**
 * A deterministic stand-in for the `agetor-dictation` helper (docs/plans/agetor-whisper.md §3.11 "Helper") and a
 * fake "Hugging Face" for the model downloads. Test-only: nothing under `src/bun` imports it, so it is not bundled.
 *
 * As a script (`bun stub-helper.ts --vad <file>`) it speaks the helper's wire protocol on stdin/stdout: one JSON line per
 * request, and for `detect` and `transcribe` exactly `bytes` raw PCM bytes after the line. It answers one JSON line per
 * request with `{id, ok:true, ...}` or `{id, error:"<code>"}`. It never loads a model: `load` and `verify` only answer.
 *
 * It obeys the rules of the real helper (native/dictation/main.cpp), each one pinned by a test of the stub in helper.test.ts:
 *   - `detect` and `transcribe` answer `model-missing` while no model is loaded. A `load` frees whatever was loaded first and
 *     loads again only when it answers ok (`do_load`); `verify` loads nothing (`do_verify`).
 *   - one request runs at a time and at most four wait behind it (`kMaxQueue`); the next answers `busy` (`enqueue`). `cancel`
 *     never waits, answers `{ok:true, found}`, and a request still waiting is removed and answers `cancelled` at once
 *     (`handle_cancel`).
 *   - a `detect` or `transcribe` that answers `internal` ends the process right after (`fail_and_exit`: the Metal backend cannot
 *     be reused). `internalExitMs` is how long after the answer it exits (default 20 ms).
 *
 * As a module it exports `installDictationStub(dir)`, which writes an executable `agetor-dictation` wrapper plus the
 * `silero-vad.bin` file the client wants beside it, and returns the control and log helpers; and `startFakeModelServer`.
 *
 * Behaviour is driven by a control file (`STUB_CTL`, JSON, re-read on every request, so a test changes it between calls)
 * and recorded in a log file (`STUB_LOG`, one JSON object per line). Control fields, all optional:
 *
 *   load / verify    "ok" (default) | "model-mismatch" | "model-missing" | "internal" | "hang"; `loadMs` delays an ok answer.
 *   verifyHash       true: `verify` and `load` really open `path` with O_NOFOLLOW, compare its size with `bytes` and its
 *                    SHA-256 with `sha256` (missing / symlink -> model-missing, anything else wrong -> model-mismatch).
 *   detectLanguage   the language `detect` answers (default "pt"); null answers `{language:null}`.
 *   detect           "ok" (default) | "error" (-> internal) | "hang"; `detectMs` delays the answer.
 *   transcribe       "ok" (default) | "slow" (answers after `ms`, cancellable) | "wait-cancel" (answers only when cancelled)
 *                    | "hang" (never answers, ignores cancel) | "exit" (exits 3 on arrival) | "exit-after-answer"
 *                    (answers, then exits 0) | "bad-request-null-id" (answers `{id:null,error:"bad-request"}`)
 *                    | "error" (answers `{error: errorCode}`, which may be any string).
 *   text, language, noSpeech   what an ok transcribe answers. Default text is `pcm:<bytes>:<sha1 of the audio, 8 chars>`.
 *   garbage          true: every answer is preceded by lines that are not a JSON object.
 *   internalExitMs  how long after an `internal` answer to a detect or transcribe the process exits (default 20 ms), like the real helper.
 *   stderr           text written to stderr on every request (a helper's stderr must never reach a caller).
 *   ignoreEof        true: stay alive after stdin closes (the client must SIGKILL after its grace).
 *   serial           default true: requests run one at a time, in order, like the real worker thread; `cancel` never waits.
 *
 * Log lines: `{t:"start",pid,argv,hasApiToken}`, `{t:"req",pid,cmd,id,bytes,...}` (a transcribe adds `language`, `words`, `pcmSha1`,
 * `first`, `uniform`; a load or verify adds `path`, `modelBytes`, `sha256`), `{t:"cancel",pid,target}`, `{t:"eof",pid}`.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface StubControl {
  load?: "ok" | "model-mismatch" | "model-missing" | "internal" | "hang";
  verify?: "ok" | "model-mismatch" | "model-missing" | "internal" | "hang";
  loadMs?: number;
  verifyHash?: boolean;
  detectLanguage?: string | null;
  detect?: "ok" | "error" | "hang";
  detectMs?: number;
  transcribe?: "ok" | "slow" | "wait-cancel" | "hang" | "exit" | "exit-after-answer" | "bad-request-null-id" | "error";
  errorCode?: string;
  ms?: number;
  text?: string;
  language?: string | null;
  noSpeech?: boolean;
  /** How long after an `internal` answer to a detect or a transcribe the stub exits, ms. Default 20. */
  internalExitMs?: number;
  garbage?: boolean;
  stderr?: string;
  ignoreEof?: boolean;
  serial?: boolean;
}

export type StubLogEntry = { t: string; pid: number } & Record<string, unknown>;

// ------------------------------------------------------------------------------------------------------------ the script

function runStub(): void {
  const CTL = process.env.STUB_CTL;
  const LOG = process.env.STUB_LOG;
  const ctl = (): StubControl => {
    if (!CTL) return {};
    try {
      return JSON.parse(readFileSync(CTL, "utf8")) as StubControl;
    } catch {
      return {};
    }
  };
  const log = (entry: Record<string, unknown>): void => {
    if (LOG) appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
  };
  const sha1 = (b: Uint8Array): string => createHash("sha1").update(b).digest("hex");

  log({ t: "start", argv: process.argv.slice(2), hasApiToken: process.env.AGETOR_API_TOKEN !== undefined });

  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  /** transcribes that can still be cancelled: helper id -> how to answer cancelled */
  const cancellable = new Set<number>();
  let inflight: number | null = null;
  const queue: { hdr: Record<string, any>; pcm: Buffer | null }[] = [];
  /** A model is loaded: set when a `load` answers ok, cleared when a `load` starts (the real helper frees the old model first). */
  let loaded = false;
  /** main.cpp `kMaxQueue`: requests waiting behind the running one. */
  const MAX_QUEUE = 4;

  function out(o: Record<string, unknown>): void {
    const c = ctl();
    if (c.stderr) process.stderr.write(c.stderr + "\n");
    if (c.garbage) process.stdout.write("this is not json\n[1,2,3]\n42\n\n\"a string\"\n{broken\n");
    process.stdout.write(JSON.stringify(o) + "\n");
    if (typeof o.id === "number" && o.id === inflight) {
      inflight = null;
      pump();
    }
  }

  function pump(): void {
    if (inflight !== null) return;
    const next = queue.shift();
    if (!next) return;
    inflight = next.hdr.id as number;
    handle(next.hdr, next.pcm);
  }

  function dispatch(hdr: Record<string, any>, pcm: Buffer | null): void {
    if (hdr.cmd === "cancel" || ctl().serial === false) {
      handle(hdr, pcm);
      return;
    }
    if (queue.length >= MAX_QUEUE) {
      out({ id: hdr.id, error: "busy" });
      return;
    }
    queue.push({ hdr, pcm });
    pump();
  }

  /** The real helper's `fail_and_exit`: answer internal, then leave (the process is never reused after a failed inference). */
  function failAndExit(id: number): void {
    out({ id, error: "internal" });
    setTimeout(() => process.exit(1), ctl().internalExitMs ?? 20);
  }

  function hashCheck(hdr: Record<string, any>): "ok" | "model-mismatch" | "model-missing" {
    let fd = -1;
    try {
      fd = openSync(String(hdr.path), constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isFile()) return "model-missing";
      if (st.size !== hdr.bytes) return "model-mismatch";
      const h = createHash("sha256");
      const buf = Buffer.alloc(1 << 20);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        h.update(buf.subarray(0, n));
      }
      return h.digest("hex") === hdr.sha256 ? "ok" : "model-mismatch";
    } catch {
      return "model-missing";
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  function handle(hdr: Record<string, any>, pcm: Buffer | null): void {
    const id = hdr.id as number;
    const c = ctl();
    const base: Record<string, unknown> = { t: "req", cmd: hdr.cmd, id, bytes: pcm ? pcm.length : null };
    if (hdr.cmd === "load" || hdr.cmd === "verify") {
      log({ ...base, path: hdr.path, modelBytes: hdr.bytes, sha256: hdr.sha256 });
      if (hdr.cmd === "load") loaded = false;
      const mode = (hdr.cmd === "load" ? c.load : c.verify) ?? "ok";
      if (mode === "hang") return;
      if (mode !== "ok") return out({ id, error: mode });
      if (c.verifyHash) {
        const verdict = hashCheck(hdr);
        if (verdict !== "ok") return out({ id, error: verdict });
      }
      timers.set(
        id,
        setTimeout(() => {
          if (hdr.cmd === "load") loaded = true;
          out({ id, ok: true });
        }, c.loadMs ?? 0),
      );
      return;
    }
    if (hdr.cmd === "cancel") {
      log({ t: "cancel", target: hdr.target });
      const target = hdr.target as number;
      let found = false;
      const waiting = queue.findIndex((q) => q.hdr.id === target);
      if (waiting >= 0) {
        // Still waiting: it is removed, never runs, and answers cancelled at once.
        queue.splice(waiting, 1);
        found = true;
        out({ id: target, error: "cancelled" });
      } else if (cancellable.has(target)) {
        cancellable.delete(target);
        const timer = timers.get(target);
        if (timer) clearTimeout(timer);
        found = true;
        out({ id: target, error: "cancelled" });
      }
      out({ id, ok: true, found });
      return;
    }
    if (hdr.cmd === "detect") {
      log(base);
      if (!loaded) return out({ id, error: "model-missing" });
      const mode = c.detect ?? "ok";
      if (mode === "hang") return;
      if (mode === "error") return failAndExit(id);
      const language = c.detectLanguage === undefined ? "pt" : c.detectLanguage;
      timers.set(id, setTimeout(() => out({ id, ok: true, language }), c.detectMs ?? 0));
      return;
    }
    if (hdr.cmd === "transcribe") {
      const audio = pcm ?? Buffer.alloc(0);
      const first = audio.length > 0 ? audio[0]! : null;
      log({ ...base, language: hdr.language, words: hdr.words, pcmSha1: sha1(audio), first, uniform: audio.every((b) => b === first) });
      if (!loaded) return out({ id, error: "model-missing" });
      const mode = c.transcribe ?? "ok";
      const answer = (): void =>
        out({
          id,
          ok: true,
          text: c.text ?? `pcm:${audio.length}:${sha1(audio).slice(0, 8)}`,
          language: c.language === undefined ? "en" : c.language,
          noSpeech: c.noSpeech ?? false,
        });
      if (mode === "hang") return;
      if (mode === "exit") process.exit(3);
      if (mode === "bad-request-null-id") return out({ id: null, error: "bad-request" });
      if (mode === "error") return (c.errorCode ?? "internal") === "internal" ? failAndExit(id) : out({ id, error: c.errorCode });
      if (mode === "wait-cancel") {
        cancellable.add(id);
        return;
      }
      if (mode === "slow") {
        cancellable.add(id);
        timers.set(
          id,
          setTimeout(() => {
            cancellable.delete(id);
            answer();
          }, c.ms ?? 200),
        );
        return;
      }
      if (mode === "exit-after-answer") {
        answer();
        setTimeout(() => process.exit(0), 20);
        return;
      }
      answer();
    }
  }

  let buf = Buffer.alloc(0);
  let want: { hdr: Record<string, any>; bytes: number } | null = null;
  process.stdin.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (want) {
        if (buf.length < want.bytes) return;
        const pcm = Buffer.from(buf.subarray(0, want.bytes));
        buf = buf.subarray(want.bytes);
        const w = want;
        want = null;
        dispatch(w.hdr, pcm);
        continue;
      }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString();
      buf = buf.subarray(nl + 1);
      let hdr: Record<string, any>;
      try {
        hdr = JSON.parse(line) as Record<string, any>;
      } catch {
        // The real helper answers `{id:null, error:"bad-request"}` and exits when it cannot read a line.
        process.stdout.write(JSON.stringify({ id: null, error: "bad-request" }) + "\n");
        process.exit(2);
      }
      if ((hdr.cmd === "detect" || hdr.cmd === "transcribe") && typeof hdr.bytes === "number") want = { hdr, bytes: hdr.bytes };
      else dispatch(hdr, null);
    }
  });
  process.stdin.on("end", () => {
    log({ t: "eof" });
    if (ctl().ignoreEof) {
      setInterval(() => undefined, 1000);
      return;
    }
    process.exit(0);
  });
}

// ------------------------------------------------------------------------------------------------------------ the module side

export interface InstalledStub {
  /** The executable the client spawns (`AGETOR_DICTATION_BIN`). */
  bin: string;
  /** The voice-activity file beside it. */
  vad: string;
  ctlPath: string;
  logPath: string;
  /** The env vars the stub reads: pass them to the helper's env (`STUB_CTL`, `STUB_LOG`). */
  env: { STUB_CTL: string; STUB_LOG: string };
  /** Merge `patch` into the control file (a key set to `undefined` is removed). */
  ctl(patch: StubControl): void;
  /** Replace the control file with exactly `control`. */
  setCtl(control: StubControl): void;
  readLog(): StubLogEntry[];
  /** Log lines of one kind, e.g. `entries("req")`. */
  entries(t: string): StubLogEntry[];
  /** Pids of every stub process started, in start order. */
  starts(): number[];
  clearLog(): void;
}

/** Write the stub into `dir` as an executable `agetor-dictation` (a `/bin/sh` wrapper around this file under the current bun). */
export function installDictationStub(dir: string): InstalledStub {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "agetor-dictation");
  const vad = path.join(dir, "silero-vad.bin");
  const ctlPath = path.join(dir, "ctl.json");
  const logPath = path.join(dir, "stub.log");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${import.meta.path}" "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(vad, "stub vad model");
  writeFileSync(ctlPath, "{}");
  writeFileSync(logPath, "");
  const read = (): StubControl => {
    try {
      return JSON.parse(readFileSync(ctlPath, "utf8")) as StubControl;
    } catch {
      return {};
    }
  };
  const readLog = (): StubLogEntry[] =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as StubLogEntry);
  return {
    bin,
    vad,
    ctlPath,
    logPath,
    env: { STUB_CTL: ctlPath, STUB_LOG: logPath },
    ctl(patch) {
      const next: Record<string, unknown> = { ...read() };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k];
        else next[k] = v;
      }
      writeFileSync(ctlPath, JSON.stringify(next));
    },
    setCtl(control) {
      writeFileSync(ctlPath, JSON.stringify(control));
    },
    readLog,
    entries: (t) => readLog().filter((e) => e.t === t),
    starts: () => readLog().filter((e) => e.t === "start").map((e) => e.pid),
    clearLog: () => writeFileSync(logPath, ""),
  };
}

/** True while `pid` exists (signal 0). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------------------------------------------ fake Hugging Face

export type FakeModelMode =
  | { kind: "normal" }
  /**
   * Send `afterBytes` of the body, then end the connection early (the client sees a short body). `hard` errors the stream
   * instead, which is a reset connection but makes Bun print the error. `once` (default true) goes back to normal afterwards.
   */
  | { kind: "drop"; afterBytes?: number; once?: boolean; hard?: boolean }
  /** Ignore `Range` and answer 200 with the whole file. */
  | { kind: "ignore-range" }
  /** Answer a Range request with 416. */
  | { kind: "416" }
  | { kind: "416-always" }
  /** Send `extra` bytes more than the file holds (the declared length covers them too). */
  | { kind: "extra"; extra: number }
  /** Flip one byte in the middle, keeping the size. */
  | { kind: "wrong" }
  /** Send 60 ms apart in `chunk`-byte pieces, so a test can cancel mid-download. */
  | { kind: "slow"; chunk?: number; delayMs?: number }
  /** Answer 302 to `/cdn/<name>` first (that path then serves normally). */
  | { kind: "redirect" }
  | { kind: "redirect-loop" }
  | { kind: "redirect-to"; location: string }
  | { kind: "status"; status: number };

export interface FakeModelServer {
  /** `http://127.0.0.1:<port>`: the value for `AGETOR_DICTATION_MODEL_BASE` or the manager's `base`. */
  base: string;
  port: number;
  /** Every request, oldest first. */
  requests: { path: string; range: string | null; headers: Headers }[];
  /** Serve `bytes` under `/<name>` (and `/cdn/<name>`). */
  setFile(name: string, bytes: Uint8Array): void;
  /** Serve `size` zero bytes under `/<name>` without holding them in memory (a stand-in for a real model file). */
  setZeroFile(name: string, size: number): void;
  /** The mode for every request from now on. */
  setMode(mode: FakeModelMode): void;
  resetRequests(): void;
  stop(): void;
}

/** A served file: its size and a way to read a byte range, so a file of zeros never has to be held in memory. */
interface FakeSource {
  size: number;
  read(start: number, end: number): Uint8Array;
}

const MAX_BUFFERED_BODY = 64 * 1024 * 1024;

export function startFakeModelServer(): FakeModelServer {
  const files = new Map<string, FakeSource>();
  let mode: FakeModelMode = { kind: "normal" };
  let dropSpent = false;
  const requests: FakeModelServer["requests"] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const name = url.pathname.replace(/^\/(cdn\/)?/, "");
      const range = req.headers.get("range");
      requests.push({ path: url.pathname, range, headers: req.headers });
      const m = mode;
      if (m.kind === "status") return new Response(null, { status: m.status });
      if (m.kind === "redirect-loop") return new Response(null, { status: 302, headers: { location: url.pathname + "x" } });
      if (m.kind === "redirect-to") return new Response(null, { status: 302, headers: { location: m.location } });
      if (m.kind === "redirect" && !url.pathname.startsWith("/cdn/")) return new Response(null, { status: 302, headers: { location: `/cdn/${name}` } });
      const source = files.get(name);
      if (!source) return new Response("no such file", { status: 404 });
      // `extra` and `wrong` change what the file holds, not how it is served.
      const extra = m.kind === "extra" ? m.extra : 0;
      const total = source.size + extra;
      const flipAt = m.kind === "wrong" ? Math.floor(source.size / 2) : -1;
      const read = (start: number, end: number): Uint8Array => {
        const out = new Uint8Array(end - start);
        if (start < source.size) out.set(source.read(start, Math.min(end, source.size)));
        if (flipAt >= start && flipAt < end) out[flipAt - start] = out[flipAt - start]! ^ 0xff;
        return out;
      };
      if (range && (m.kind === "416-always" || m.kind === "416")) return new Response(null, { status: 416 });
      if (m.kind === "416-always") return new Response(null, { status: 416 });
      let start = 0;
      let status = 200;
      const headers: Record<string, string> = {};
      if (range && m.kind !== "ignore-range") {
        start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
        status = 206;
        headers["content-range"] = `bytes ${start}-${total - 1}/${total}`;
      }
      const length = total - start;
      headers["content-length"] = String(length);
      let dropAt = -1;
      const hard = m.kind === "drop" && m.hard === true;
      if (m.kind === "drop" && !(dropSpent && (m.once ?? true))) {
        dropAt = Math.floor(m.afterBytes ?? length / 2);
        dropSpent = true;
      }
      const chunk = m.kind === "slow" ? (m.chunk ?? 50_000) : m.kind === "drop" || m.kind === "wrong" ? 50_000 : 1 << 20;
      const delay = m.kind === "slow" ? (m.delayMs ?? 60) : 0;
      const limit = dropAt >= 0 ? Math.min(length, dropAt) : length;
      // A real host declares a Content-Length (the client's R2-S6 rule takes a 200 over a partial only with one), but Bun's server sends a
      // streamed body chunked whatever header it is given. A body that is held in memory keeps its length; only the shapes that need a
      // stream (a drop, a pause, a file too big to hold) are streamed, and those are chunked.
      if (dropAt < 0 && delay === 0 && length <= MAX_BUFFERED_BODY) return new Response(read(start, start + length) as Uint8Array<ArrayBuffer>, { status, headers });
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(c) {
          if (sent >= limit) {
            if (dropAt >= 0 && hard) c.error(new Error("connection dropped"));
            else c.close();
            return;
          }
          const n = Math.min(chunk, limit - sent);
          c.enqueue(read(start + sent, start + sent + n));
          sent += n;
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        },
      });
      return new Response(stream, { status, headers });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    port: server.port ?? 0,
    requests,
    setFile: (name, bytes) => void files.set(name, { size: bytes.length, read: (a, b) => bytes.subarray(a, b) }),
    setZeroFile: (name, size) => void files.set(name, { size, read: (a, b) => new Uint8Array(b - a) }),
    setMode(next) {
      mode = next;
      dropSpent = false;
    },
    resetRequests: () => void (requests.length = 0),
    stop: () => void server.stop(true),
  };
}

/** A fresh request id for a test. */
export function stubRequestId(prefix = "req"): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

if (import.meta.main) runStub();
