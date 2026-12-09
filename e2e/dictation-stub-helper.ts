#!/usr/bin/env bun
/**
 * A deterministic stand-in for the `agetor-dictation` helper, for the dictation e2e specs
 * (docs/plans/agetor-whisper.md TT4, §3.11 "Helper"). It speaks the helper's real wire protocol: one JSON
 * line per request, and for `detect` and `transcribe` a `bytes` count followed by exactly that many raw
 * PCM bytes, answered by one JSON line per request. It never decodes audio, loads no model and touches no
 * file but its own control and log files, so a run needs no speech model, no whisper.cpp and no network.
 *
 * `e2e/fixtures.ts` puts a two-line wrapper beside a dummy `silero-vad.bin` in the backend's data folder
 * (the backend wants the voice-activity file next to the executable) and points `AGETOR_DICTATION_BIN` at
 * it; the wrapper sets `AGETOR_E2E_DICTATION_DIR` to its own folder and runs this file under bun.
 *
 * It obeys the rules of the real helper (native/dictation/main.cpp, docs/architecture/dictation.md), each one pinned by
 * the "the fake helper" tests of `e2e/dictation.spec.ts`:
 *
 *   - `detect` and `transcribe` answer `model-missing` while no model is loaded. A `load` frees whatever was loaded
 *     first and loads again only when it answers ok; `verify` loads nothing;
 *   - one request runs at a time (a held or slow transcribe keeps the next `detect`, `load` or `transcribe` waiting)
 *     and at most four wait behind it (`kMaxQueue`); the next answers `busy`. `cancel` never waits, answers
 *     `{ok: true, found}`, and a request still waiting is removed and answers `cancelled` at once;
 *   - a `detect` or `transcribe` that answers `internal` ends the process right after (`fail_and_exit`: the Metal
 *     backend cannot be reused), so the next call starts a new process that has no model loaded.
 *
 * Per-test behaviour comes from `<AGETOR_E2E_DICTATION_DIR>/ctl.json`, which is READ AGAIN FOR EVERY
 * request, so a spec rewrites it between steps and the one long-lived helper process follows:
 *
 *   text         string   what `transcribe` answers (default "hello from the stub")
 *   ms           number   how long `transcribe` takes before it answers (default 0). A `cancel` for it
 *                         during that time answers `cancelled`, like the real helper
 *   hold         boolean  `transcribe` does not answer while ctl.json still says `hold: true` (checked every
 *                         50 ms); the answer is then built from the file as it is at that moment. A spec uses
 *                         it to do something (switch task, archive it) while the text is still on its way,
 *                         without racing a timer. `cancel` works while held
 *   noSpeech     boolean  `transcribe` answers `noSpeech: true` with empty text
 *   error        string   `transcribe` answers `{error: <code>}` (e.g. "helper-crashed"-like codes the
 *                         helper itself may answer: "internal", "busy", "model-missing", "model-mismatch").
 *                         "internal" is followed by the process exiting (see above)
 *   detectError  string   `detect` answers `{error: <code>}`, "internal" ending the process like `error` does
 *   internalExitMs number how long after an `internal` answer the process exits (default 20)
 *   language     string   the language `transcribe` reports (default "en")
 *   loadMs       number   how long `load` and `verify` take (default 0)
 *   loadError    string   `load` and `verify` answer `{error: <code>}`
 *   detectLanguage string|null  what `detect` answers (default null: "too little speech")
 *   exitOnTranscribe boolean  the process exits abruptly (code 3) when a transcribe arrives
 *
 * Every request is appended to `<dir>/requests.jsonl` as `{cmd, bytes, language?, words?, target?}` so a
 * spec can see that audio arrived (bytes > 0), which language and expected words were asked for, and that
 * a `cancel` reached the helper. The transcript itself is never logged.
 *
 * Closing stdin ends the process with exit 0, like the real helper.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";

interface Ctl {
  text?: string;
  ms?: number;
  hold?: boolean;
  noSpeech?: boolean;
  error?: string;
  language?: string;
  loadMs?: number;
  loadError?: string;
  detectLanguage?: string | null;
  exitOnTranscribe?: boolean;
  detectError?: string;
  internalExitMs?: number;
}

interface Header {
  id: number;
  cmd: string;
  bytes?: number;
  language?: string;
  words?: string[];
  target?: number;
}

const DIR = process.env.AGETOR_E2E_DICTATION_DIR ?? "";
const CTL_FILE = DIR ? path.join(DIR, "ctl.json") : "";
const LOG_FILE = DIR ? path.join(DIR, "requests.jsonl") : "";

function ctl(): Ctl {
  if (!CTL_FILE || !existsSync(CTL_FILE)) return {};
  try {
    return JSON.parse(readFileSync(CTL_FILE, "utf8")) as Ctl;
  } catch {
    return {};
  }
}

function log(entry: Record<string, unknown>): void {
  if (!LOG_FILE) return;
  try {
    appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`);
  } catch {
    // The log is a convenience for the spec, never a reason to fail a request.
  }
}

/** native/dictation/main.cpp `kMaxQueue`: requests waiting behind the one that runs. */
const MAX_QUEUE = 4;

/** Timers of transcribes that are still "decoding", by request id, so `cancel` can cut them short. */
const decoding = new Map<number, ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
/** The id of the request that runs now; the next one starts when its answer is written (`out`). */
let inflight: number | null = null;
const queue: Header[] = [];
/** An `internal` answer was written: nothing else runs, the process is on its way out. */
let exiting = false;
/** A model is loaded: set when a `load` answers ok, cleared when a `load` starts (the real helper frees the old model first). */
let loaded = false;

function out(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
  if (typeof message.id === "number" && message.id === inflight) {
    inflight = null;
    pump();
  }
}

function pump(): void {
  if (inflight !== null || exiting) return;
  const next = queue.shift();
  if (!next) return;
  inflight = next.id;
  handle(next);
}

function dispatch(header: Header, pcm: Buffer | null): void {
  log({
    cmd: header.cmd,
    bytes: pcm ? pcm.length : 0,
    ...(header.cmd === "transcribe" ? { language: header.language, words: header.words ?? [] } : {}),
    ...(header.cmd === "cancel" ? { target: header.target } : {}),
  });
  // `cancel` never waits behind a request; everything else takes its turn, and a fifth waiter is refused.
  if (header.cmd === "cancel") {
    handle(header);
    return;
  }
  if (queue.length >= MAX_QUEUE) {
    out({ id: header.id, error: "busy" });
    return;
  }
  queue.push(header);
  pump();
}

/** The real helper's `fail_and_exit`: answer internal, then leave (the process is never reused after a failed inference). */
function failAndExit(id: number): void {
  exiting = true;
  out({ id, error: "internal" });
  setTimeout(() => process.exit(1), ctl().internalExitMs ?? 20);
}

function handle(header: Header): void {
  const { id, cmd } = header;
  const c = ctl();

  switch (cmd) {
    case "verify":
    case "load": {
      if (cmd === "load") loaded = false;
      const answer = (): void => {
        if (c.loadError) {
          out({ id, error: c.loadError });
          return;
        }
        if (cmd === "load") loaded = true;
        out({ id, ok: true });
      };
      if (c.loadMs && c.loadMs > 0) setTimeout(answer, c.loadMs);
      else answer();
      return;
    }
    case "detect": {
      if (!loaded) {
        out({ id, error: "model-missing" });
        return;
      }
      if (c.detectError) {
        if (c.detectError === "internal") failAndExit(id);
        else out({ id, error: c.detectError });
        return;
      }
      out({ id, ok: true, language: c.detectLanguage ?? null });
      return;
    }
    case "transcribe": {
      if (!loaded) {
        out({ id, error: "model-missing" });
        return;
      }
      if (c.exitOnTranscribe) process.exit(3);
      const answer = (now: Ctl): void => {
        decoding.delete(id);
        if (now.error) {
          if (now.error === "internal") failAndExit(id);
          else out({ id, error: now.error });
          return;
        }
        if (now.noSpeech) {
          out({ id, ok: true, text: "", language: null, noSpeech: true });
          return;
        }
        out({ id, ok: true, text: now.text ?? "hello from the stub", language: now.language ?? "en", noSpeech: false });
      };
      if (c.hold) {
        const poll = setInterval(() => {
          const now = ctl();
          if (now.hold) return;
          clearInterval(poll);
          answer(now);
        }, 50);
        decoding.set(id, poll);
      } else if (c.ms && c.ms > 0) {
        decoding.set(id, setTimeout(() => answer(ctl()), c.ms));
      } else answer(c);
      return;
    }
    case "cancel": {
      const target = header.target;
      let found = false;
      const waiting = queue.findIndex((q) => q.id === target);
      if (waiting >= 0) {
        // Still waiting: it is removed, never runs, and answers cancelled at once.
        queue.splice(waiting, 1);
        found = true;
        out({ id: target, error: "cancelled" });
      } else {
        const timer = target === undefined ? undefined : decoding.get(target);
        if (target !== undefined && timer) {
          clearTimeout(timer as ReturnType<typeof setTimeout>);
          clearInterval(timer as ReturnType<typeof setInterval>);
          decoding.delete(target);
          found = true;
          out({ id: target, error: "cancelled" });
        }
      }
      out({ id, ok: true, found });
      return;
    }
    default:
      out({ id, error: "bad-request" });
  }
}

let buffer = Buffer.alloc(0);
let waiting: { header: Header; bytes: number } | null = null;

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    if (waiting) {
      if (buffer.length < waiting.bytes) return;
      const pcm = Buffer.from(buffer.subarray(0, waiting.bytes));
      buffer = buffer.subarray(waiting.bytes);
      const { header } = waiting;
      waiting = null;
      dispatch(header, pcm);
      continue;
    }
    const newline = buffer.indexOf(10);
    if (newline < 0) return;
    const line = buffer.subarray(0, newline).toString("utf8");
    buffer = buffer.subarray(newline + 1);
    let header: Header;
    try {
      header = JSON.parse(line) as Header;
    } catch {
      out({ id: null, error: "bad-request" });
      process.exit(2);
    }
    if ((header.cmd === "detect" || header.cmd === "transcribe") && typeof header.bytes === "number") {
      waiting = { header, bytes: header.bytes };
    } else {
      dispatch(header, null);
    }
  }
});

process.stdin.on("end", () => {
  for (const timer of decoding.values()) {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
    clearInterval(timer as ReturnType<typeof setInterval>);
  }
  process.exit(0);
});
