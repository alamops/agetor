// `agent-host ext-session`: a Claude session with no task behind it, so the extensions manager can ask about an account or a
// folder while nothing runs there (docs/plans/claude-mcp-plugins-parity.md §3.5, §7.3). The core starts it as a short child,
// as it does `usage`, and talks to it in lines of JSON:
//
//   in   the first line is `ExtSessionConfig`; every later one is `ExtSessionRequest`
//   out  one `ExtSessionReply` per line in (the configuration itself gets none when it is good), in the order they are ready
//   EOF  on stdin ends it, exit code 0: that is how the core closes it, and what a core that died leaves behind
//   1    is its exit code when `claude` ended by itself or never started; a request has then been answered with the reason
//
// What it never does: send a prompt, save a session (`persistSession: false`) or run a hook (`disableAllHooks`). The ops are
// those of `claude-ext-ops.ts`, the same a live task session answers. The environment is the one the core gave this process.
//
// Wired by `host/main.ts`, the only place that loads this file (and with it the SDK).

import { query as sdkQuery, type Query, type SDKUserMessage, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { scrubSecrets, type ClaudeExtOp, type ClaudeExtOpError, type LaunchHoldReason } from "../../shared/claude-ext.ts";
import { createClaudeExtState, runClaudeExtOp, type ClaudeExtState } from "./claude-ext-ops.ts";
import { spawnThroughCore } from "./claude-usage.ts";
import { ExtOpError } from "./mode.ts";
import { errText } from "./pipe-mode.ts";
import { killOwnChild } from "./process-tree.ts";
import { isClaudeExtOp } from "./protocol.ts";

/** The first line on stdin. */
export interface ExtSessionConfig {
  /** The user's `claude`. */
  bin: string;
  cwd: string;
  /** What may start, as `claudeExtLaunchHold` decided for `cwd`. */
  settings: { disabledMcpjsonServers?: string[]; deniedMcpServers?: { serverName: string }[] };
  /** As `ClaudeLaunch.extraArgs`: `strict-mcp-config` for a strict hold. */
  extraArgs: Record<string, string | null>;
  /** Why the hold is not the ordinary one; only reported back, by `capabilities`. */
  reason?: LaunchHoldReason;
}

export interface ExtSessionRequest {
  id: string;
  op: ClaudeExtOp;
  args?: unknown;
}

/** `id` is null for a line that has none. */
export type ExtSessionReply =
  | { id: string; ok: true; data: unknown }
  | { id: string | null; ok: false; code: ClaudeExtOpError; message: string };

/** Where the lines come from and go to; tests pass their own. */
export interface ExtSessionIo {
  input: AsyncIterable<Uint8Array>;
  /** Resolves once the line has been handed over, so the last answer is out before the process ends. */
  write(line: string): Promise<void>;
}

/** How long `claude` gets to leave after its stdin closed. The SDK ends one that has not left after about 2 s. */
const CLOSE_WAIT_MS = 5_000;
/** How long the last answers get to be written: a core that died reads none, and this process must not stay for it. */
const FLUSH_WAIT_MS = 2_000;

/** True when `work` settled within `ms`. */
async function settlesWithin(ms: number, work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

function stdio(): ExtSessionIo {
  // The core may have gone: the write fails, stdin has ended too, and that is what ends this process.
  process.stdout.on("error", () => {});
  return {
    input: process.stdin,
    write: (line) => new Promise((resolve) => process.stdout.write(line, () => resolve())),
  };
}

async function* linesOf(input: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of input) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop()!;
    for (const line of parts) if (line.trim() !== "") yield line;
  }
  // A last line with no newline was cut off: it is not a request.
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The configuration, rebuilt field by field, or why it is refused. */
function parseConfig(v: Record<string, unknown>): ExtSessionConfig | string {
  if (typeof v.bin !== "string" || v.bin === "") return "the configuration has no `bin`";
  if (typeof v.cwd !== "string" || v.cwd === "") return "the configuration has no `cwd`";
  const settings = v.settings ?? {};
  const extraArgs = v.extraArgs ?? {};
  if (!isRec(extraArgs) || !Object.values(extraArgs).every((x) => x === null || typeof x === "string")) return "`extraArgs` is malformed";
  if (!isRec(settings)) return "`settings` is malformed";
  const { disabledMcpjsonServers: held, deniedMcpServers: denied } = settings;
  // A hold that cannot be read must not become "nothing is held".
  if (held !== undefined && !(Array.isArray(held) && held.every((x) => typeof x === "string"))) return "`disabledMcpjsonServers` is malformed";
  if (denied !== undefined && !(Array.isArray(denied) && denied.every((x) => isRec(x) && typeof x.serverName === "string"))) return "`deniedMcpServers` is malformed";
  return {
    bin: v.bin,
    cwd: v.cwd,
    settings: {
      ...(held ? { disabledMcpjsonServers: held as string[] } : {}),
      ...(denied ? { deniedMcpServers: (denied as { serverName: string }[]).map((d) => ({ serverName: d.serverName })) } : {}),
    },
    extraArgs: extraArgs as Record<string, string | null>,
    ...(typeof v.reason === "string" ? { reason: v.reason as LaunchHoldReason } : {}),
  };
}

/** One promptless SDK session. */
class PromptlessSession {
  private readonly state: ClaudeExtState;
  private readonly abort = new AbortController();
  private q: Query | null = null;
  private claude: SpawnedProcess | null = null;
  private claudeExited: Promise<void> = Promise.resolve();
  /** Why there is no session to ask; null while there is one. */
  private goneReason: string | null = null;
  /** Settles when Claude answered that it started, or will not. */
  private readonly started: Promise<void>;
  /** Resolves when the session ended, whoever ended it. */
  readonly ended: Promise<void>;

  constructor(config: ExtSessionConfig) {
    this.state = createClaudeExtState({ ...config, claudeVersion: null });
    try {
      this.q = sdkQuery({
        prompt: this.noPrompt(),
        options: {
          pathToClaudeCodeExecutable: config.bin,
          spawnClaudeCodeProcess: (o) => {
            const claude = spawnThroughCore(o);
            this.claude = claude;
            this.claudeExited = new Promise((resolve) => claude.once("exit", () => resolve()));
            return claude;
          },
          cwd: config.cwd,
          abortController: this.abort,
          persistSession: false,
          settingSources: ["user", "project", "local"],
          settings: { ...config.settings, disableAllHooks: true },
          ...(Object.keys(config.extraArgs).length > 0 ? { extraArgs: config.extraArgs } : {}),
          stderr: () => {},
        },
      });
    } catch (e) {
      this.goneReason = errText(e);
      this.started = Promise.resolve();
      this.ended = Promise.resolve();
      return;
    }
    const q = this.q;
    this.started = q.initializationResult().then(
      (r) => {
        this.state.claudeVersion = r.claude_code_version ?? null;
      },
      (e: unknown) => {
        // No session to ask, whether `claude` exited or refused: closing ends the stream below, and with it this process.
        this.goneReason ??= errText(e);
        q.close();
      },
    );
    this.ended = this.readToEnd(q);
  }

  /** A prompt stream that never yields: the session stays open for control requests until it is closed. */
  private async *noPrompt(): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((resolve) => this.abort.signal.addEventListener("abort", () => resolve(), { once: true }));
  }

  private async readToEnd(q: Query): Promise<void> {
    let reason = "Claude ended the session";
    try {
      for await (const _ of q) {
        // Nothing is asked of the model, so nothing in the stream matters.
      }
    } catch (e) {
      reason = errText(e);
    }
    this.goneReason ??= reason;
  }

  async request(op: ClaudeExtOp, args: unknown): Promise<unknown> {
    await this.started;
    if (!this.q || this.goneReason !== null) throw this.gone();
    try {
      return await runClaudeExtOp(this.q, op, args, this.state);
    } catch (e) {
      if (this.goneReason !== null) throw this.gone();
      throw e;
    }
  }

  private gone(): ExtOpError {
    return new ExtOpError("no-session", scrubSecrets(this.goneReason ?? "the session has ended", []));
  }

  /** Close Claude's stdin and wait for it to leave; one that does not is ended. */
  async close(): Promise<void> {
    this.goneReason ??= "the session was closed";
    this.q?.close();
    if (!(await settlesWithin(CLOSE_WAIT_MS, this.claudeExited)) && this.claude) {
      killOwnChild(this.claude);
      await this.claudeExited;
    }
    this.abort.abort();
  }
}

/**
 * Run the session until stdin ends or `claude` does. Returns the exit code. A request is answered when its op is done, beside
 * the others: one that waits for a browser (`login-wait`) holds up nothing.
 */
export async function runClaudeExtSession(io: ExtSessionIo = stdio()): Promise<number> {
  let session: PromptlessSession | null = null;
  const answering = new Set<Promise<void>>();
  let sawRequest!: () => void;
  const firstRequest = new Promise<void>((resolve) => {
    sawRequest = resolve;
  });
  let sawClaudeGone!: () => void;
  const claudeGone = new Promise<void>((resolve) => {
    sawClaudeGone = resolve;
  });

  const send = (reply: ExtSessionReply): Promise<void> => io.write(`${JSON.stringify(reply)}\n`);
  const refuse = (id: string | null, message: string): void => track(send({ id, ok: false, code: "invalid", message }));
  const track = (work: Promise<void>): void => {
    const one = work.catch(() => {}).finally(() => answering.delete(one));
    answering.add(one);
  };
  const answer = async (from: PromptlessSession, id: string, op: ClaudeExtOp, args: unknown): Promise<void> => {
    let reply: ExtSessionReply;
    try {
      reply = { id, ok: true, data: (await from.request(op, args)) ?? null };
    } catch (e) {
      reply = e instanceof ExtOpError ? { id, ok: false, code: e.code, message: e.message } : { id, ok: false, code: "failed", message: scrubSecrets(errText(e), []) };
    }
    await send(reply);
  };

  const onLine = (line: string): void => {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return refuse(null, "the line is not JSON");
    }
    if (!isRec(v)) return refuse(null, "the line is not an object");
    const id = typeof v.id === "string" && v.id !== "" ? v.id : null;
    if (!session) {
      const config = parseConfig(v);
      if (typeof config === "string") return refuse(id, config);
      session = new PromptlessSession(config);
      void session.ended.then(sawClaudeGone);
      return;
    }
    if (id === null) return refuse(null, "a request needs a string id");
    if (!isClaudeExtOp(v.op)) return track(send({ id, ok: false, code: "unsupported", message: "this host does not know that request" }));
    track(answer(session, id, v.op, v.args));
    sawRequest();
  };

  const stdinEnded = (async () => {
    try {
      for await (const line of linesOf(io.input)) onLine(line);
    } catch {
      /* a stdin that cannot be read is one that ended */
    }
  })();

  // A `claude` that ended by itself leaves nothing to ask: this process goes too, and the core starts another when it needs
  // one. Not before a request was there to be answered, though, or a `claude` that cannot start would leave no reason.
  const lostClaude = Promise.all([claudeGone, firstRequest]);
  const code = await Promise.race([stdinEnded.then(() => 0), lostClaude.then(() => 1)]);
  // Closing rejects what is still asked, so every open request has an answer to write.
  await (session as PromptlessSession | null)?.close();
  await settlesWithin(FLUSH_WAIT_MS, Promise.all(answering));
  return code;
}
