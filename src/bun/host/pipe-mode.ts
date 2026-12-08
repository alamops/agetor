// The plumbing every pipe-driven host mode shares, and the two simplest modes built on it
// (docs/plans/agent-host-claude-sdk.md §3.1):
//
//   oneshot  the prompt goes to the agent's stdin, then stdin closes; output lines and the exit
//            code are recorded. Codex, Gemini, Copilot and OpenCode 1.x run like this.
//   server   a long-lived process (OpenCode's `serve`) whose output is recorded. The host has no
//            idle exit of its own for it: the core's sweep decides.
//
// `startPipeAgent` is the one place a pipe agent is spawned: it applies the disclaim setting,
// writes `starting` just before the spawn, `launched` after it (with the identity
// `process-tree.ts` reads), then `out`/`err` for each line and `exit` when the agent has gone.
// The agent's environment is exactly `launch.env`.

import { existsSync } from "node:fs";
import { coreSpawn } from "../core-spawn.ts";
import { setDisclaimSwitch } from "../disclaim.ts";
import type { HostModeContext, HostModeFactory, HostModeHandle } from "./mode.ts";
import { endVerified, killOwnChild, readProcId, readProcIdRetry } from "./process-tree.ts";
import { MAX_RECORD_BYTES, type HostLog } from "./log.ts";
import type { HostCommand, HostLaunch, ProcId } from "./protocol.ts";

/** A line longer than this is recorded in pieces instead of growing without end. */
export const MAX_AGENT_LINE_CHARS = 64 * 1024 * 1024;

/** A piece of output text at most this many UTF-16 units long always serialises under the log's record
 *  limit: JSON needs at most 6 bytes for a unit (`\\u00XX`, a lone surrogate), so 12M units are at most 72 MB. */
export const MAX_RECORD_LINE_CHARS = 12 * 1024 * 1024;

/**
 * Record agent output as `out` or `err`. A line whose serialised record fits goes in whole (a 32 MB
 * line is one record); a longer one, such as 70M quote characters that escape to 140 MB, is cut into
 * pieces that always fit, never in the middle of a surrogate pair. The reader and the socket frame can
 * therefore always take what is written.
 */
export function appendOutput(log: HostLog, k: "out" | "err", line: string): void {
  if (line.length <= MAX_RECORD_LINE_CHARS || Buffer.byteLength(JSON.stringify(line)) <= MAX_RECORD_BYTES - 4096) {
    log.append({ k, line });
    return;
  }
  let start = 0;
  while (start < line.length) {
    let end = Math.min(line.length, start + MAX_RECORD_LINE_CHARS);
    if (end < line.length) {
      const last = line.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1; // keep a surrogate pair together
    }
    log.append({ k, line: line.slice(start, end) });
    start = end;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Make `coreSpawn` follow the launch file's disclaim setting. The core decided and resolved the
 * helper; the host never reads a preference. Returns a reason when the agent must not be started:
 * disclaim was asked for on macOS but the helper isn't there, and a silent undisclaimed spawn
 * would hand the agent Agetor's own permissions.
 */
export function applyDisclaim(launch: HostLaunch): string | null {
  const { on, bin } = launch.disclaim;
  setDisclaimSwitch(on);
  if (!on) return null;
  if (process.platform !== "darwin") return null; // no helper on this platform
  if (!bin || !existsSync(bin)) {
    return `the disclaim helper was asked for but is missing${bin ? `: ${bin}` : ""}`;
  }
  process.env.AGETOR_DISCLAIM_BIN = bin; // read by coreSpawn through disclaim.ts, in this process only
  return null;
}

/** `\r` before the newline is not part of the line. */
function trimCr(s: string): string {
  return s.endsWith("\r") ? s.slice(0, -1) : s;
}

/**
 * Call `onLine` for each line of `stream`. A multi-byte character split across chunks is kept
 * whole; a last line with no newline is delivered at the end; a line over `maxChars` is cut into
 * pieces. Resolves at the end of the stream, or when `cancel()` is called.
 */
export function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  maxChars = MAX_AGENT_LINE_CHARS,
): { done: Promise<void>; cancel(): void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let pieces: string[] = [];
  let len = 0;
  const flushPending = (): void => {
    if (len === 0 && pieces.length === 0) return;
    const line = pieces.length === 1 ? pieces[0]! : pieces.join("");
    pieces = [];
    len = 0;
    onLine(trimCr(line));
  };
  const feed = (text: string): void => {
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) {
        pieces.push(text.slice(start));
        len += text.length - start;
        if (len > maxChars) {
          const line = pieces.join("");
          pieces = [];
          len = 0;
          onLine(line);
        }
        return;
      }
      pieces.push(text.slice(start, nl));
      len += nl - start;
      const line = pieces.length === 1 ? pieces[0]! : pieces.join("");
      pieces = [];
      len = 0;
      onLine(trimCr(line));
      start = nl + 1;
    }
  };
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        feed(decoder.decode(value, { stream: true }));
      }
      feed(decoder.decode());
    } catch {
      /* cancelled or the pipe broke: deliver what was read */
    }
    flushPending();
  })();
  return {
    done,
    cancel() {
      reader.cancel().catch(() => {});
    },
  };
}

/** Replace every `strings` entry (and its JSON-escaped form) in `line` with `[redacted]`. */
export function makeRedactor(strings: readonly string[]): (line: string) => string {
  const needles = new Set<string>();
  for (const s of strings) {
    if (typeof s !== "string" || s.length === 0) continue;
    needles.add(s);
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped.length > 0) needles.add(escaped);
  }
  const list = [...needles].sort((a, b) => b.length - a.length);
  if (list.length === 0) return (line) => line;
  return (line) => {
    let out = line;
    for (const n of list) if (out.includes(n)) out = out.split(n).join("[redacted]");
    return out;
  };
}

export interface PipeAgentOptions {
  /** `pipe`: the host writes to the agent; `ignore`: it doesn't. */
  stdin: "pipe" | "ignore";
  onOut(line: string): void;
  onErr(line: string): void;
}

export interface PipeAgent {
  readonly procId: ProcId;
  /** Write one line (a newline is added). Throws when stdin is closed or the pipe is broken. */
  writeLine(line: string): void;
  /** Write text exactly as given, then close stdin. */
  writeAndClose(text: string): Promise<void>;
  closeStdin(): void;
  stdinOpen(): boolean;
  hasExited(): boolean;
  /** Resolves after the `exit` record is written. */
  readonly exited: Promise<void>;
  /** Close stdin, give the agent a moment to leave, then end it and everything under it. */
  stop(): Promise<void>;
}

/**
 * Start the agent. Returns null when it could not be started, after writing the `fail` record.
 */
export async function startPipeAgent(ctx: HostModeContext, opts: PipeAgentOptions): Promise<PipeAgent | null> {
  const { launch, log, config } = ctx;
  const problem = applyDisclaim(launch);
  if (problem) {
    log.append({ k: "fail", message: problem });
    return null;
  }
  log.append({ k: "starting" });
  let proc: ReturnType<typeof coreSpawn>;
  try {
    proc = coreSpawn(launch.argv, {
      cwd: launch.cwd,
      env: launch.env,
      stdin: opts.stdin,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    log.append({ k: "fail", message: `could not start the agent: ${errText(e)}` });
    return null;
  }

  const found = await readProcIdRetry(proc.pid, undefined, 8, 50);
  if (found === "lookup-failed") {
    // Without its identity the agent could not be ended safely later; it is our own child, so end it now.
    killOwnChild(proc);
    await proc.exited;
    log.append({ k: "fail", message: "could not read the agent's process identity" });
    return null;
  }
  // `null`: it left before we looked. The records that follow tell the rest.
  const procId: ProcId = found ?? { pid: proc.pid, start: "", cmd: launch.argv.join(" ") };
  log.append({ k: "launched", agent: procId });

  let stdinClosed = opts.stdin !== "pipe";
  let exitedFlag = false;
  const sink = opts.stdin === "pipe" ? (proc.stdin as unknown as { write(d: string): number; flush(): number | Promise<number>; end(): number | Promise<number> }) : null;

  const out = readLines(proc.stdout as ReadableStream<Uint8Array>, opts.onOut);
  const err = readLines(proc.stderr as ReadableStream<Uint8Array>, opts.onErr);

  const exited = (async () => {
    await proc.exited;
    // Pipes a background child inherited stay open after the agent is gone; don't wait for them.
    await Promise.race([Promise.all([out.done, err.done]), sleep(config.pipeDrainMs)]);
    out.cancel();
    err.cancel();
    await Promise.all([out.done, err.done]);
    exitedFlag = true;
    stdinClosed = true;
    log.append({ k: "exit", code: proc.exitCode, signal: proc.signalCode ?? null });
  })();

  const closeStdin = (): void => {
    if (stdinClosed || !sink) return;
    stdinClosed = true;
    try {
      void Promise.resolve(sink.end()).catch(() => {});
    } catch {
      /* the agent is gone */
    }
  };

  return {
    procId,
    writeLine(line) {
      if (stdinClosed || !sink) throw new Error("the agent's stdin is closed");
      sink.write(`${line}\n`);
      void Promise.resolve(sink.flush()).catch(() => {});
    },
    async writeAndClose(text) {
      if (stdinClosed || !sink) throw new Error("the agent's stdin is closed");
      stdinClosed = true;
      sink.write(text);
      await sink.end();
    },
    closeStdin,
    stdinOpen: () => !stdinClosed,
    hasExited: () => exitedFlag,
    exited,
    async stop() {
      closeStdin();
      await Promise.race([exited, sleep(config.stdinCloseGraceMs)]);
      if (!exitedFlag) {
        // Our own unreaped child cannot have had its pid reused, so refresh the command line
        // (a program may rewrite its title) and end it through the one verified path.
        const fresh = await readProcId(procId.pid);
        const expected = fresh && fresh !== "lookup-failed" && fresh.start === procId.start ? fresh : procId;
        await endVerified(expected, { termWaitMs: config.termWaitMs, unverifiedWaitMs: config.unverifiedWaitMs });
      }
      await exited;
    },
  };
}

function unsupported(ctx: HostModeContext, mode: string, cmd: HostCommand): void {
  ctx.log.append({ k: "err", line: `[host] ${mode} mode ignores the command ${cmd.type}` });
}

/** `oneshot`: feed the first prompt on stdin, record output lines and the exit code. */
export const oneshotMode: HostModeFactory = async (ctx) => {
  const redact = makeRedactor(ctx.launch.acp?.redact ?? []);
  const agent = await startPipeAgent(ctx, {
    stdin: "pipe",
    onOut: (line) => appendOutput(ctx.log, "out", redact(line)),
    onErr: (line) => appendOutput(ctx.log, "err", redact(line)),
  });
  if (!agent) return failedHandle();
  const first = ctx.launch.first;
  if (first) {
    agent.writeAndClose(first.text).catch((e) => {
      ctx.log.append({ k: "err", line: `[host] could not write the prompt: ${errText(e)}` });
    });
  } else {
    agent.closeStdin();
  }
  const handle: HostModeHandle = {
    command(cmd) {
      if (cmd.type === "stdin-line" && typeof cmd.line === "string" && agent.stdinOpen()) {
        agent.writeLine(cmd.line);
        return;
      }
      unsupported(ctx, "oneshot", cmd);
    },
    isBusy: () => !agent.hasExited(),
    stop: () => agent.stop(),
    done: agent.exited,
  };
  return handle;
};

/** `server`: a long-lived process; the output is recorded and nothing else is done with it. */
export const serverMode: HostModeFactory = async (ctx) => {
  const redact = makeRedactor(ctx.launch.acp?.redact ?? []);
  const agent = await startPipeAgent(ctx, {
    stdin: "ignore",
    onOut: (line) => appendOutput(ctx.log, "out", redact(line)),
    onErr: (line) => appendOutput(ctx.log, "err", redact(line)),
  });
  if (!agent) return failedHandle();
  return {
    command: (cmd) => unsupported(ctx, "server", cmd),
    isBusy: () => !agent.hasExited(),
    stop: () => agent.stop(),
    done: agent.exited,
  };
};

/** The handle of a mode whose agent never started: nothing to stop, already done. */
export function failedHandle(): HostModeHandle {
  return {
    command() {},
    isBusy: () => false,
    async stop() {},
    done: Promise.resolve(),
  };
}
