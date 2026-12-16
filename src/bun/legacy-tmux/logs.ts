// Old one-shot runs (Codex, Gemini, Copilot, OpenCode 1.x) after the update (T54, plan §7.5 rows 1 to 3).
//
// An earlier Agetor ran each of these as `sh -c 'exec <agent> ... > <log> 2>&1'` in a tmux session and read the
// run's end from its log (a terminal event) or an exit file. Neither needs tmux: this follows the SAME files
// with the SAME mappers and the SAME line ids, so a row saved before the update is never saved twice.
//
//   process alive          follow the log, settle when it ends
//   process gone, end seen settle with the real result
//   process gone, no end   load the output, then report an orphan (the caller marks the run orphaned)
//
// The mapper functions come from the per-kind event modules (codex-events.ts, gemini-events.ts, copilot-events.ts, opencode-run-events.ts).

import { open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ChunkHandler } from "../agent-types.ts";
import { codexExitLimitSignal, mapCodexEvent, type CodexMapSeq } from "../codex-events.ts";
import {
  createCopilotMapCtx,
  finalizeCopilotTurn,
  mapCopilotEvent,
  type CopilotMapCtx,
  type CopilotSubagentSink,
} from "../copilot-events.ts";
import { mapGeminiEvent } from "../gemini-events.ts";
import { createOpencodeLineProcessor } from "../opencode-run-events.ts";
import { READ_NOFOLLOW, readTextNoFollow } from "../no-follow.ts";
import { LineSplitter } from "./lines.ts";
import { HARNESS_LIMIT_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } from "../../shared/types.ts";
import {
  endLegacyProcess,
  findRunProcesses,
  noteFollowerFailure,
  stillThere,
  type AgentMatch,
  type ProcessDeps,
} from "./processes.ts";

export type OneShotKind = "codex" | "gemini" | "copilot" | "opencode";

export interface OneShotPaths {
  log: string;
  /** The exit-code file (Copilot, OpenCode), or null for a kind that ends in its log. */
  exit: string | null;
  /** Copilot's `--usage-output-file`. */
  usage: string | null;
  /** Every file of the run an earlier Agetor wrote: the log is the one the agent holds open. */
  all: string[];
}

/** Where an earlier Agetor wrote a run's files. They derive from the run id alone, so a run of the old build is
 *  found without any state of its own. */
export function oneShotPaths(kind: OneShotKind, dataDirPath: string, runId: string): OneShotPaths {
  const dir = path.join(dataDirPath, `${kind}-logs`);
  const log = path.join(dir, `${runId}.jsonl`);
  switch (kind) {
    case "codex":
      return { log, exit: null, usage: null, all: [log, path.join(dir, `${runId}.prompt.txt`)] };
    case "gemini":
      return { log, exit: null, usage: null, all: [log] };
    case "copilot":
      return {
        log,
        exit: path.join(dir, `${runId}.exit`),
        usage: path.join(dir, `${runId}.usage.json`),
        all: [log, path.join(dir, `${runId}.prompt.txt`), path.join(dir, `${runId}.exit`), path.join(dir, `${runId}.usage.json`)],
      };
    case "opencode":
      return { log, exit: path.join(dir, `${runId}.exit`), usage: null, all: [log, path.join(dir, `${runId}.prompt`), path.join(dir, `${runId}.exit`)] };
  }
}

/** The exit code in an exit file, or null when it is absent or not a number. */
function readExitFile(file: string | null): number | null {
  if (!file) return null;
  let raw: string;
  try {
    raw = readTextNoFollow(file).trim();
  } catch {
    return null;
  }
  if (!/^-?\d+$/.test(raw)) return null;
  const code = Number.parseInt(raw, 10);
  return Number.isFinite(code) ? code : null;
}

// -- reading the log ---------------------------------------------------------------------------------------------

const READ_STEP_BYTES = 64 * 1024;
/** A pass over a big log yields to the event loop this often (the repository's cooperative-job slice). */
const SLICE_MS = 20;

/** Reads a log from the start, a complete line at a time, without ever following a link. */
class LogReader {
  private offset = 0;
  private readonly splitter = new LineSplitter();
  private readonly decoder = new StringDecoder("utf8");

  constructor(private readonly file: string) {}

  /**
   * Hand every complete line written so far to `onLine`. `final`: the writer is gone, so a last line with no
   * newline is complete. Returns false when the file could not be read (absent, a link, not a file).
   */
  async drain(onLine: (line: string) => void, final: boolean): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.file, READ_NOFOLLOW);
    } catch {
      return false;
    }
    let sliceStart = Date.now();
    // A yield between rows keeps a long log from holding the core: a row is saved by the caller's handler.
    const emitRow = async (line: string): Promise<void> => {
      if (line.trim() !== "") onLine(line);
      if (Date.now() - sliceStart >= SLICE_MS) {
        await new Promise<void>((r) => setImmediate(r));
        sliceStart = Date.now();
      }
    };
    try {
      if (!(await handle.stat()).isFile()) return false;
      const buf = Buffer.alloc(READ_STEP_BYTES);
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, this.offset);
        if (bytesRead <= 0) break;
        this.offset += bytesRead;
        const rows: string[] = [];
        this.splitter.push(this.decoder.write(buf.subarray(0, bytesRead)), (l) => rows.push(l));
        for (const row of rows) await emitRow(row);
      }
    } finally {
      await handle.close();
    }
    if (final) {
      const rows: string[] = [];
      this.splitter.finish((l) => rows.push(l));
      for (const row of rows) await emitRow(row);
    }
    return true;
  }
}

// -- the mappers ---------------------------------------------------------------------------------------------------

/** What the caller (the orchestrator) supplies for the kinds that need more than a chunk handler. */
export interface CopilotFollowDeps {
  sessionId: string;
  copilotHome: string;
  mode: string | null;
  model: string | null;
  turnStartedAt: number;
  sink?: CopilotSubagentSink;
}

export interface OpencodeFollowDeps {
  major: 1 | 2;
  model?: string | null;
  onSubagent?: Parameters<typeof createOpencodeLineProcessor>[0]["onSubagent"];
  /** awaited before `done` resolves (the turn-end subagent refresh) */
  beforeSettle?: (info: { code: number; sessionId: string | null }) => Promise<void>;
}

interface Mapper {
  feed(line: string): void;
  /** The run has ended in its own files; the exit code the old driver would have settled with, else null. */
  ended(): boolean;
  /** Emit what the end of a turn adds (usage, plan, limit) and return the code to settle with. */
  settle(): Promise<number>;
  /** After the process is gone with no end: a code only when what the log holds still ends the run. */
  settleAfterDeath(): number | null;
  /** The code a mid-follow death settles with (the old driver's `lastCode ?? 1`). */
  deathCode(): number;
}

const BEFORE_SETTLE_MAX_MS = 10_000;

function createMapper(
  kind: OneShotKind,
  paths: OneShotPaths,
  runId: string,
  emit: ChunkHandler,
  copilot: CopilotFollowDeps | undefined,
  opencode: OpencodeFollowDeps | undefined,
  onSessionId: ((id: string) => void) | undefined,
): Mapper {
  // The old Codex and Gemini drivers saved a line that is not JSON with no id (a banner, a retry notice). So
  // does this: an id of ours would never match a row saved before the update, and it would be saved twice.
  const strayLine = (line: string): void => emit("stderr", line.trim(), undefined);
  switch (kind) {
    case "codex": {
      const seq: CodexMapSeq = { n: 0 };
      let code: number | null = null;
      let sessionSent = false;
      return {
        feed(line) {
          let evt: unknown;
          try { evt = JSON.parse(line); } catch { strayLine(line); return; }
          if (!evt || typeof evt !== "object") return;
          const res = mapCodexEvent(evt as Parameters<typeof mapCodexEvent>[0], emit, seq);
          if (res.threadId && !sessionSent) {
            sessionSent = true;
            onSessionId?.(res.threadId);
          }
          if (typeof res.done === "number") code = res.done;
        },
        ended: () => code !== null,
        settle: async () => code ?? 1,
        settleAfterDeath() {
          if (code !== null) return code;
          // A codex that printed a usage-limit `error` and exited: the exit is the end, and the limit is real.
          const limit = codexExitLimitSignal(seq);
          if (!limit) return null;
          emit("status", `${HARNESS_LIMIT_STATUS_PREFIX}${JSON.stringify(limit)}`, `exit:${seq.n++}:limit`);
          return 1;
        },
        deathCode: () => code ?? 1,
      };
    }
    case "gemini": {
      const seq = { n: 0 };
      let code: number | null = null;
      return {
        feed(line) {
          let evt: unknown;
          try { evt = JSON.parse(line); } catch { strayLine(line); return; }
          if (!evt || typeof evt !== "object") return;
          const res = mapGeminiEvent(evt as Parameters<typeof mapGeminiEvent>[0], emit, seq);
          if (typeof res.done === "number") code = res.done;
        },
        ended: () => code !== null,
        settle: async () => code ?? 1,
        settleAfterDeath: () => code,
        deathCode: () => code ?? 1,
      };
    }
    case "copilot": {
      if (!copilot) throw new Error("a Copilot run needs its Copilot settings");
      const ctx: CopilotMapCtx = createCopilotMapCtx({
        runId,
        model: copilot.model,
        mode: copilot.mode,
        turnStartedAt: copilot.turnStartedAt,
        sink: copilot.sink,
      });
      let lastCode: number | null = null;
      let index = 0;
      const settleWith = (exit: number | null): number => {
        let code = lastCode ?? (exit === null || exit !== 0 ? 1 : 0);
        if (exit !== null && exit !== 0 && code === 0) code = 1;
        let usageText: string | null = null;
        if (paths.usage) { try { usageText = readTextNoFollow(paths.usage); } catch { /* none */ } }
        finalizeCopilotTurn({
          runId,
          code,
          mode: copilot.mode,
          sessionId: copilot.sessionId,
          copilotHome: copilot.copilotHome,
          turnStartedAt: copilot.turnStartedAt,
          ctx,
          usageText,
          emit,
          sink: copilot.sink,
        });
        return code;
      };
      return {
        feed(line) {
          const res = mapCopilotEvent(line, index++, ctx);
          for (const c of res.chunks) emit(c.stream, c.data, c.lineUuid);
          if (res.done !== undefined && lastCode === null) lastCode = res.done;
        },
        ended: () => lastCode !== null || readExitFile(paths.exit) !== null,
        settle: async () => settleWith(readExitFile(paths.exit)),
        settleAfterDeath() {
          const exit = readExitFile(paths.exit);
          return lastCode === null && exit === null ? null : settleWith(exit);
        },
        deathCode: () => lastCode ?? 1,
      };
    }
    case "opencode": {
      if (!opencode) throw new Error("an OpenCode run needs its OpenCode settings");
      const proc = createOpencodeLineProcessor({
        onChunk: emit,
        onSessionId,
        onSubagent: opencode.onSubagent,
        seenLineUuids: undefined,
        major: opencode.major,
        model: opencode.model ?? null,
      });
      const settleWith = async (exit: number): Promise<number> => {
        const r = proc.result();
        let code = exit;
        if (code === 0 && r.failed) code = 1;
        if (code !== 0 && !r.lastError) emit("status", `opencode: exited with code ${code}`, "opencode:exit:1");
        if (opencode.beforeSettle) {
          const hook = opencode.beforeSettle;
          const sessionId = proc.result().sessionId;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.resolve().then(() => hook({ code, sessionId })),
              new Promise<void>((r2) => { timer = setTimeout(r2, BEFORE_SETTLE_MAX_MS); }),
            ]);
          } catch { /* a failing hook never strands the run */ } finally {
            if (timer) clearTimeout(timer);
          }
        }
        return code;
      };
      return {
        feed: (line) => proc.feed(line),
        ended: () => readExitFile(paths.exit) !== null,
        settle: async () => settleWith(readExitFile(paths.exit) ?? 1),
        // OpenCode ends only in its exit file; `ended()` has already covered a file that exists.
        settleAfterDeath: () => null,
        deathCode: () => 1,
      };
    }
  }
}

// -- the follower ------------------------------------------------------------------------------------------------------

export interface OneShotFollowOptions {
  kind: OneShotKind;
  runId: string;
  dataDirPath: string;
  deps: ProcessDeps;
  /** The run's chunk handler (`makeChunkHandler`). */
  onChunk: ChunkHandler;
  /** Line ids already saved for this run: replaying the log never saves a row twice. */
  seenLineUuids: Set<string>;
  onSessionId?: (id: string) => void;
  copilot?: CopilotFollowDeps;
  opencode?: OpencodeFollowDeps;
  /** Called once the run has settled and its process is gone (the caller sweeps an idle tmux server). */
  afterSettle?: () => Promise<void>;
  /** How often the log is read while the process lives. */
  pollMs?: number;
  /** How often the process table is read while the process lives. */
  livenessMs?: number;
  /** How long after the process is gone its last bytes are given to reach the file. */
  graceMs?: number;
  /** Copilot: the longest wait for the exit file after its `result` event. */
  exitFileWaitMs?: number;
}

export type OneShotFollow =
  | { kind: "orphan"; reason: "gone-no-end" }
  | {
      kind: "follow";
      done: Promise<number>;
      kill: () => void;
      /** {@link kill}, awaited: resolves once the processes were ended, or found not endable for now. */
      endNow: () => Promise<void>;
      /** Resolves once the run's processes are confirmed gone, which can be after `done` (an end that could not be confirmed leaves them in the table, and the task keeps waiting for them: S16). */
      whenGone: Promise<void>;
    };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Follow one run of an earlier Agetor. See the file's header for the three outcomes. The returned handle
 * is what the orchestrator's reattach path takes (`done`, `kill`); a one-shot takes no input mid-turn.
 */
export async function followOneShot(opts: OneShotFollowOptions): Promise<OneShotFollow> {
  const paths = oneShotPaths(opts.kind, opts.dataDirPath, opts.runId);
  const pollMs = opts.pollMs ?? 150;
  const livenessMs = opts.livenessMs ?? 1_000;
  const graceMs = opts.graceMs ?? 250;
  const exitWaitMs = opts.exitFileWaitMs ?? 2_000;
  const seen = opts.seenLineUuids;
  const emit: ChunkHandler = (stream, data, lineUuid) => {
    if (lineUuid) {
      if (seen.has(lineUuid)) return;
      seen.add(lineUuid);
    }
    opts.onChunk(stream, data, lineUuid);
  };
  const mapper = createMapper(opts.kind, paths, opts.runId, emit, opts.copilot, opts.opencode, opts.onSessionId);
  const reader = new LogReader(paths.log);
  const query = { logPaths: [paths.log] };
  const drain = (final: boolean): Promise<boolean> => reader.drain((line) => mapper.feed(line), final);

  let resolveGone: () => void = () => undefined;
  const whenGone = new Promise<void>((r) => { resolveGone = r; });

  let gone = false;
  let watching = false;
  /** The run is over (a Stop, or its turn's end): a process of it found later is ended too, not only watched. */
  let endWanted = false;
  /** Processes whose end could not be confirmed: they are never signalled again by themselves. */
  let held: AgentMatch[] = [];
  const confirmGone = (): void => { gone = true; resolveGone(); };
  const endEach = async (targets: readonly AgentMatch[]): Promise<AgentMatch[]> => {
    const left: AgentMatch[] = [];
    for (const m of targets) if ((await endLegacyProcess(m.proc, opts.deps)) === "left-alone") left.push(m);
    return left;
  };

  /** Wait, without end, until the table no longer shows what is held and a lookup that can be made finds nothing (S16). */
  function watch(): void {
    if (watching) return;
    watching = true;
    void (async () => {
      while (!gone) {
        await sleep(livenessMs);
        try {
          if (held.length > 0 && (await stillThere(held, opts.deps)) !== false) continue;
          const found = await findRunProcesses(opts.deps, query);
          if (found.matches.length === 0) {
            if (found.certain) confirmGone();
            continue;
          }
          held = endWanted ? await endEach(found.matches) : found.matches;
        } catch (err) {
          noteFollowerFailure("watching an old process", err);
        }
      }
    })();
  }

  /**
   * End `targets` (verified). The run's processes are gone only when each was ended and the lookup that named them could
   * be made (`certain`): an empty list from a failed lookup proves nothing, and `whenGone` waits.
   */
  async function endAll(targets: readonly AgentMatch[], certain = true): Promise<void> {
    endWanted = true;
    held = await endEach(targets);
    if (held.length === 0 && certain) { confirmGone(); return; }
    watch();
  }

  // 1. Everything the log holds now.
  await drain(false);
  let matches: AgentMatch[] = [];
  let certain = true;
  if (!mapper.ended()) {
    const found = await findRunProcesses(opts.deps, query);
    matches = found.matches;
    certain = found.certain;
    if (matches.length === 0 && certain) {
      // The process is gone and the log has no end. Its last bytes are in the file already; read them whole.
      await drain(true);
      const code = mapper.ended() ? await mapper.settle() : mapper.settleAfterDeath();
      if (code === null) return { kind: "orphan", reason: "gone-no-end" };
      return { kind: "follow", done: Promise.resolve(code).then((c) => finish(c, [])), kill: () => undefined, endNow: async () => undefined, whenGone: Promise.resolve() };
    }
  } else {
    const found = await findRunProcesses(opts.deps, query);
    matches = found.matches;
  }

  let stopped = false;
  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((r) => { resolveDone = r; });

  /** A second Stop (or delete) on a run whose processes are still there: try what was left alone once more. */
  async function retryEnd(): Promise<void> {
    if (gone) return;
    endWanted = true;
    const targets = held.length > 0 ? held : (await findRunProcesses(opts.deps, query)).matches;
    held = await endEach(targets);
    watch();
  }

  /** Settle the run: its own end is in the files. A process that lingers after its end is ended, verified. */
  async function finish(code: number, left: AgentMatch[], certain = true): Promise<number> {
    await endAll(left, certain);
    try { await opts.afterSettle?.(); } catch (err) {
      noteFollowerFailure("the tmux sweep after a run", err);
    }
    return code;
  }

  const settleRun = async (final: AgentMatch[], certain = true): Promise<void> => {
    if (stopped) return;
    const code = await mapper.settle();
    resolveDone(await finish(code, final, certain));
  };

  const run = async (): Promise<void> => {
    let lastLive = Date.now();
    for (;;) {
      if (stopped) return;
      await drain(false);
      if (stopped) return;
      if (mapper.ended()) {
        // Copilot's `result` comes before its exit file: wait a short while for the file, as the old driver did.
        // This is the only clock in this follower and it decides nothing about work: the turn already ended
        // (its `result` event is in the log), so the wait only collects the exit code, and a missing file after
        // it settles the run from the `result` alone. What is ended afterwards (`finish`) is a process whose
        // turn has already settled.
        if (opts.kind === "copilot" && readExitFile(paths.exit) === null) {
          const until = Date.now() + exitWaitMs;
          while (readExitFile(paths.exit) === null && Date.now() < until && !stopped) await sleep(50);
          if (stopped) return;
          await drain(false);
        }
        const again = await findRunProcesses(opts.deps, query);
        await settleRun(again.matches.length > 0 ? again.matches : matches, again.certain);
        return;
      }
      if (Date.now() - lastLive >= livenessMs) {
        lastLive = Date.now();
        const alive = matches.length > 0 ? await stillThere(matches, opts.deps) : "unknown";
        if (alive === false || (alive === "unknown" && matches.length === 0)) {
          const refound = await findRunProcesses(opts.deps, query);
          if (refound.matches.length > 0) matches = refound.matches;
          else if (refound.certain) {
            await sleep(graceMs);
            await drain(true);
            if (stopped) return;
            if (mapper.ended()) { await settleRun([]); return; }
            const code = mapper.settleAfterDeath();
            if (code !== null) { resolveDone(await finish(code, [])); return; }
            // Gone mid-turn with nothing that ends it: say so, as the old driver did, and fail the run.
            emit("status", `${SESSION_DIED_STATUS_PREFIX}the agent process ended unexpectedly - task blocked`);
            resolveDone(await finish(mapper.deathCode(), []));
            return;
          }
        }
      }
      await sleep(pollMs);
    }
  };
  void run().catch((err: unknown) => {
    if (stopped) return;
    stopped = true;
    noteFollowerFailure("following an old run", err);
    resolveDone(1);
    held = matches;
    watch(); // the run is failed; whether its process is gone is still to be seen
  });

  /** A Stop: resolves once the run's processes were ended, or found not endable for now (`whenGone` still waits for them). */
  let ending: Promise<void> = Promise.resolve();
  const endNow = (): Promise<void> => {
    if (stopped) {
      ending = ending.then(retryEnd).catch((err: unknown) => noteFollowerFailure("ending an old run", err));
      return ending;
    }
    stopped = true;
    ending = (async () => {
      // The run is cancelled: end its verified processes, give the log a beat, then let `done` go.
      const found = matches.length > 0 ? { matches, certain: true } : await findRunProcesses(opts.deps, query);
      await endAll(found.matches, found.certain);
      await sleep(graceMs);
      await drain(true).catch(() => false);
      try { await opts.afterSettle?.(); } catch { /* best effort */ }
      resolveDone(mapper.deathCode());
    })().catch(() => resolveDone(mapper.deathCode()));
    return ending;
  };

  return {
    kind: "follow",
    done,
    whenGone,
    endNow,
    kill: () => { void endNow(); },
  };
}
