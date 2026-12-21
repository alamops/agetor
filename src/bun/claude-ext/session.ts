/**
 * Who answers for a scope (docs/plans/claude-mcp-plugins-parity.md §3.5, §7.3): the live host of a task, or an `ext-session`
 * child of the host binary (`host/claude-ext-session.ts`), which has no prompt, saves nothing and runs no hook.
 *
 * A `manager` child is kept per account and folder and shared by every request; a `census` child belongs to who asked for it.
 * Each starts with the launch hold of its own folder. In a task's folder a child runs only when `isClaudeTrusted` says the
 * task is trusted, which is the only question about trust asked here; otherwise it runs in the neutral folder.
 *
 * Nothing here ends a task's session. A child ends when its stdin closes, so one is never left behind by a core that died.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { EXT_MIN_CLAUDE, type ClaudeExtOp, type ExtScope } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import type { SdkSessionView } from "../claude-sdk-driver.ts";
import { isRepository } from "../claude-trust.ts";
import { coreSpawn, currentGitHelperAuthority } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { extProbeCwd } from "../discovery/probe-cwd.ts";
import type { ExtSessionConfig, ExtSessionReply, ExtSessionRequest } from "../host/claude-ext-session.ts";
import { HostRequestLostError, HostRequestTimeoutError, HostUnsupportedError } from "../host/client.ts";
import { resolveHostCommand } from "../host/entry.ts";
import { ExtOpError } from "../host/mode.ts";
import { endOwnChild, killOwnChild, readProcIdRetry } from "../host/process-tree.ts";
import { taskDirExists } from "../task-dir-fs.ts";
import { claudeAccountEnv } from "./claude-cli.ts";
import type { LaunchHoldInput } from "./launch-hold.ts";
import { ConnectionDownError, ExtError, type ConfigRead, type ExtSession, type ExtSessions, type LaunchHold } from "./types.ts";

/** A manager child that was asked nothing for this long is closed. */
const IDLE_MS = 2 * 60_000;
/** How long a closed child gets to leave by itself; it gives its `claude` 5 s and its last answers 2 s. */
const EXIT_WAIT_MS = 10_000;
/** A host that cannot be reached is usually back within this; a read waits for it once. */
const RECONNECT_WAIT_MS = 3_000;
const RECONNECT_POLL_MS = 100;
/** A folder with no known repository is looked up again after this: git may only have failed. */
const REPO_RETRY_MS = 60_000;
const QUICK_MS = 15_000;
const SLOW_MS = 45_000;
const LOGIN_MS = 10 * 60_000;
/** What a child's first answer may take on top: `claude` is still starting. */
const STARTING_MS = 30_000;
/** How long a child that gave a sign-in's address waits for its caller's hold. */
const SIGN_IN_TAKEN_MS = 10_000;

/** Ops that only look. They can be asked twice, so a lost answer is asked for again. */
const READS: ReadonlySet<ClaudeExtOp> = new Set<ClaudeExtOp>(["capabilities", "status", "skills", "rules", "hooks", "info"]);
/** A host or child does these one after another, and one of them can wait for a server that does not come up. */
const SLOW: ReadonlySet<ClaudeExtOp> = new Set<ClaudeExtOp>(["toggle", "reconnect", "dynamic-add", "dynamic-remove", "hold", "reload-plugins"]);
/** They begin a sign-in, which only the process that answered can finish. */
const BEGINS: ReadonlySet<ClaudeExtOp> = new Set<ClaudeExtOp>(["auth-start", "login-start"]);
/** They go on with something begun in the same process: another one knows nothing of it. */
const CONTINUES: ReadonlySet<ClaudeExtOp> = new Set<ClaudeExtOp>(["auth-callback", "login-code", "login-wait"]);

const defaultTimeout = (op: ClaudeExtOp): number => (op === "login-wait" ? LOGIN_MS : SLOW.has(op) ? SLOW_MS : QUICK_MS);

/** A started `ext-session` process: lines in, lines out. */
export interface ExtChildProcess {
  write(line: string): void;
  /** Closes its stdin, which ends it. */
  end(): void;
  lines: AsyncIterable<string>;
  exited: Promise<unknown>;
  /** Ends it and what it started, when closing its stdin did not. */
  kill(): Promise<void>;
}

export interface SessionsDeps {
  /** `claude-sdk-driver.ts`: `liveSdkSessionsView`, `sdkExtRequest`, `setSdkExtBusy`. */
  driver: {
    view(): SdkSessionView[];
    request(taskId: string, op: ClaudeExtOp, args: unknown, opts: { timeoutMs: number }): Promise<unknown>;
    setBusy(taskId: string, untilMs: number): void;
    /** `useSdkSessionForExt`: the session is not released as idle until the answer is called. */
    use?(taskId: string): () => void;
  };
  /** `makeLaunchHold(…)` behind the wait for the boot's recovery of a server edit, as a task's launch has it (`index.ts`). Never throws. */
  launchHold(a: LaunchHoldInput): Promise<LaunchHold>;
  config: Pick<ConfigRead, "resolveRepoRoots">;
  getTask(id: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `isClaudeTrusted` of `claude-trust.ts`. */
  isTrusted(task: Task): Promise<boolean>;
  /** The version already known for the account's `claude` (`peekCachedCliVersion`); it starts nothing. */
  claudeVersion(harness: Harness): string | null;
  /** Tests only, like the rest. */
  startProcess?: (harness: Harness) => Promise<{ bin: string; process: ExtChildProcess }>;
  folderExists?: (folder: string) => Promise<boolean>;
  now?: () => number;
  /** Runs `fn` once after `ms`; the answer cancels it. */
  timer?: (fn: () => void, ms: number) => () => void;
  exitWaitMs?: number;
}

/** The folder a task works in, or null before it was prepared: its own folder may be a checkout it will never touch. */
export function preparedFolder(task: Task): string | null {
  return task.worktreePath ?? (task.isolation === "worktree" ? null : task.workdir);
}

/** The sessions one change has asked so far, each with how it lets go of it. Closed once the change has ended. */
interface InUse {
  open: boolean;
  held: Map<object, () => void>;
}
const changing = new AsyncLocalStorage<InUse>();
/** The changes under way, a job's included. */
let changes = 0;

/** A change of the manager is under way: a core that exits now would cut it short (`claudeExtWorking`). */
export function changesUnderWay(): boolean {
  return changes > 0;
}

/**
 * Runs one change of the extensions manager. Every session it asks is kept from being released as idle until the change has
 * ended, however it ends (an answer, a throw, a lost connection): a change asks a session more than once, and an idle review
 * between two of its requests would end the session halfway. Nothing here ends anything by a clock: a change is as long as its
 * own requests. Nested calls belong to the outer change. While one runs the core does not idle out.
 */
export async function whileChanging<T>(work: () => Promise<T>): Promise<T> {
  if (changing.getStore()?.open) return await work();
  const inUse: InUse = { open: true, held: new Map() };
  changes += 1;
  try {
    return await changing.run(inUse, work);
  } finally {
    changes -= 1;
    inUse.open = false;
    for (const release of inUse.held.values()) release();
    inUse.held.clear();
  }
}

/**
 * As `whileChanging`, but always a change of its own, never part of the one that started it. For work that outlives its request
 * (a session's catch-up started by a route): joined to the request's change, it would lose the sessions it holds when the request
 * answers.
 */
export function whileChangingAlone<T>(work: () => Promise<T>): Promise<T> {
  return changing.exit(() => whileChanging(work));
}

/** The change under way uses `key` (once is enough): `use` keeps it, and what it answers lets go. */
function usedByChange(key: object, use: () => () => void): void {
  const inUse = changing.getStore();
  if (!inUse?.open || inUse.held.has(key)) return;
  inUse.held.set(key, use());
}

async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  // A list, because an answer can be megabytes and comes in small parts.
  let rest: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parts = decoder.decode(value, { stream: true }).split("\n");
    for (const part of parts.slice(0, -1)) {
      yield rest.join("") + part;
      rest = [];
    }
    rest.push(parts[parts.length - 1]!);
  }
}

async function startExtSession(harness: Harness): Promise<{ bin: string; process: ExtChildProcess }> {
  // `agents.ts` imports this folder (the launch hold), so it is loaded when a child starts.
  const { harnessEnv, resolveBin } = await import("../agents.ts");
  const { argv } = resolveHostCommand({ dataDir, id: "ext-session", args: ["ext-session"] });
  const proc = coreSpawn(argv, { cwd: dataDir, env: claudeAccountEnv(harness, harnessEnv(harness)), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const stdin = proc.stdin as Bun.FileSink;
  // A pipe whose reader has gone fails; the exit says the same to whoever waits.
  const quietly = (work: () => unknown): void => {
    try {
      void Promise.resolve(work()).catch(() => {});
    } catch {
      /* see above */
    }
  };
  return {
    bin: resolveBin(harness),
    process: {
      write: (line) => quietly(() => Promise.all([stdin.write(`${line}\n`), stdin.flush()])),
      end: () => quietly(() => stdin.end()),
      lines: linesOf(proc.stdout as ReadableStream<Uint8Array>),
      exited: proc.exited,
      kill: async () => {
        const id = await readProcIdRetry(proc.pid);
        if (proc.exitCode !== null) return;
        if (id === null || id === "lookup-failed") killOwnChild(proc);
        else await endOwnChild(proc, id);
      },
    },
  };
}

/** There is nothing to ask any more. `sent`: it had been asked, and may have done it. */
class Gone extends Error {
  constructor(readonly sent: boolean, reason: string) {
    super(reason);
  }
}

/** Until when each owner keeps a session (`ExtSessions.holdOpen`). */
class Holds {
  private readonly ends = new Map<string, number>();
  set(owner: string, untilMs: number): void {
    if (untilMs > 0) this.ends.set(owner, untilMs);
    else this.ends.delete(owner);
  }
  /** The latest end that is still ahead, or 0. */
  until(now: number): number {
    return Math.max(0, ...[...this.ends.values()].filter((at) => at > now));
  }
}

type Lookup = ConfigRead["resolveRepoRoots"];

interface RepoLook {
  running: Promise<void> | null;
  at: number;
}

/**
 * The repository of a folder, looked up once; asked again later when git named none. `cwd` null: there is none to ask about.
 * A lookup that named none counts only for the Git authority it ran with (`currentGitHelperAuthority`): the app's may read a
 * repository on an external volume that another caller's, or work outside a request, could not. `value` is compared and used
 * as a key, never answered to a caller.
 */
class RepoKey {
  value: string | null = null;
  /** git could not say it, and nothing Agetor keeps does. A folder that certainly has no repository is not `unknown`. */
  unknown = false;
  /** An answer came, whichever caller it was for: a later failure takes nothing back. */
  private told = false;
  private readonly looks = { app: { running: null, at: -Infinity } as RepoLook, direct: { running: null, at: -Infinity } as RepoLook };
  constructor(private readonly cwd: string | null, private readonly taskId: string | undefined, private readonly lookup: Lookup, private readonly now: () => number) {}
  async ready(): Promise<void> {
    const look = this.looks[currentGitHelperAuthority() ? "app" : "direct"];
    if (this.cwd === null || this.value !== null || (look.running === null && this.now() - look.at < REPO_RETRY_MS)) return;
    const { cwd } = this;
    look.running ??= (async () => {
      const found = await this.lookup(cwd, { known: true, taskId: this.taskId }).catch(() => "unknown" as const);
      if (isRepository(found)) this.value ??= found.main;
      this.told ||= found !== "unknown";
      this.unknown = !this.told;
      look.at = this.now();
      look.running = null;
    })();
    await look.running;
  }
}

const noSession = (message: string): ExtError => new ExtError("ext-no-session", message);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const CLOSED = "the session was closed";

/** What of an account a child was started with. */
const startedWith = (h: Harness): string => JSON.stringify([h.home ?? null, h.bin ?? null, h.env ?? null]);

interface Ask {
  op: ClaudeExtOp;
  resolve(data: unknown): void;
  reject(e: Error): void;
}

interface Started {
  process: ExtChildProcess;
  config: ExtSessionConfig;
}

interface ChildHost {
  now(): number;
  timer(fn: () => void, ms: number): () => void;
  exitWaitMs: number;
  /** It is not handed out any more. */
  forget(child: Child): void;
  /** Its process has gone, or never was. */
  left(child: Child): void;
}

/** One `ext-session` process. */
class Child {
  /** The tasks whose folder it runs in and that asked for it: `closeForTask` closes it with the last one. */
  readonly tasks = new Set<string>();
  readonly views = new Map<string, ChildView>();
  /** Why there is nothing to ask any more; null while there is. */
  over: string | null = null;
  /** Somebody closed it: who asks it again gets no other one in its place. */
  closing = false;
  /** Its configuration is old: who comes next gets another one. */
  retired = false;
  /** It went with a sign-in open on it, and the sign-in with it. */
  lostSignIn = false;
  /** Resolves when it was started, or could not be (`over` says so). */
  readonly ready: Promise<void>;
  /** Resolves when it was told to end, and when its process has gone. */
  readonly ended: Promise<void>;
  readonly left: Promise<void>;
  private sayEnded!: () => void;
  private sayLeft!: () => void;
  private process: ExtChildProcess | null = null;
  private readonly asks = new Map<string, Ask>();
  private readonly holds = new Holds();
  private nextId = 0;
  private answered = false;
  /** How many answers it gave, late ones included: one that said nothing since a request went has said nothing about it. */
  private answers = 0;
  /** The read that asks whether it still answers at all, while one is out. */
  private probing = false;
  private cancelRest: (() => void) | null = null;
  /** What it is kept for: its start, and every open request but `login-wait`, which waits for a person (the sign-in's hold says how long). */
  private busy = 0;

  constructor(
    readonly harness: Harness,
    readonly cwd: string,
    readonly purpose: "manager" | "census",
    readonly repo: RepoKey,
    private readonly host: ChildHost,
    /** Answers null when the child was closed meanwhile. */
    start: (child: Child) => Promise<Started | null>,
  ) {
    this.ended = new Promise((resolve) => (this.sayEnded = resolve));
    this.left = new Promise((resolve) => (this.sayLeft = resolve));
    this.ready = this.run(start);
  }

  get signInOpen(): boolean {
    return this.holds.until(this.host.now()) > 0;
  }

  private async run(start: (child: Child) => Promise<Started | null>): Promise<void> {
    this.busy += 1;
    try {
      const started = await start(this);
      if (started) {
        this.process = started.process;
        started.process.write(JSON.stringify(started.config));
        void this.read(started.process);
      } else this.finish(CLOSED);
    } catch (e) {
      this.finish(`it could not be started (${errorText(e)})`);
    } finally {
      this.busy -= 1;
      this.rest();
    }
  }

  private async read(process: ExtChildProcess): Promise<void> {
    const reading = (async () => {
      try {
        for await (const line of process.lines) this.onLine(line);
      } catch {
        /* the pipe of a process that has gone */
      }
    })();
    await process.exited.catch(() => {});
    // Its last answers may still be in the pipe, and something it left running can hold that open.
    let cancel = (): void => {};
    await Promise.race([reading, new Promise<void>((resolve) => (cancel = this.host.timer(resolve, 1_000)))]);
    cancel();
    this.finish("Claude Code ended it");
  }

  private onLine(line: string): void {
    let reply: ExtSessionReply | null;
    try {
      reply = JSON.parse(line) as ExtSessionReply | null;
    } catch {
      return; // not one of its answers
    }
    if (typeof reply !== "object" || reply === null) return;
    // It has no request without an id but the configuration, and answers that only to refuse it.
    if (reply.id === null) return this.finish(reply.ok ? CLOSED : reply.message);
    this.answers += 1;
    const ask = this.asks.get(reply.id);
    if (!ask) return; // given up on
    this.answered = true;
    if (reply.ok) {
      // A retired child would end with this answer, before its caller can hold it, and the address would lead nowhere.
      if (BEGINS.has(ask.op)) this.holds.set("begun", this.host.now() + SIGN_IN_TAKEN_MS);
      ask.resolve(reply.data);
    }
    else if (reply.code === "no-session") this.finish(reply.message);
    else ask.reject(new ExtOpError(reply.code, reply.message));
  }

  /** Throws `Gone`, or what the request ended with. */
  async request(op: ClaudeExtOp, args: unknown, timeoutMs: number): Promise<unknown> {
    if (this.over !== null || this.closing) throw new Gone(false, this.over ?? CLOSED);
    const kept = op === "login-wait" ? 0 : 1;
    this.busy += kept;
    this.rest();
    try {
      await this.ready;
      if (this.over !== null || !this.process) throw new Gone(false, this.over ?? CLOSED);
      return await this.ask(this.process, op, args, this.answered ? timeoutMs : timeoutMs + STARTING_MS);
    } finally {
      this.busy -= kept;
      this.rest();
    }
  }

  private ask(process: ExtChildProcess, op: ClaudeExtOp, args: unknown, timeoutMs: number): Promise<unknown> {
    const id = String((this.nextId += 1));
    const answersBefore = this.answers;
    return new Promise<unknown>((resolve, reject) => {
      const cancel = this.host.timer(() => {
        this.asks.delete(id);
        reject(new HostRequestTimeoutError(op, timeoutMs));
        // One that never answered anything will not answer the next one either.
        if (!this.answered) this.finish("Claude Code did not answer");
        // One that has said nothing since this went may have stopped, or may only work on something long: a read tells.
        else if (this.answers === answersBefore) this.askAlive(process);
      }, timeoutMs);
      const done = (): void => {
        this.asks.delete(id);
        cancel();
      };
      this.asks.set(id, {
        op,
        resolve: (data) => {
          done();
          resolve(data);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      process.write(JSON.stringify({ id, op, ...(args === undefined ? {} : { args }) } satisfies ExtSessionRequest));
    });
  }

  /** Ends it, so the next request gets another one, when it does not answer a quick read either. One that answers it stays. */
  private askAlive(process: ExtChildProcess): void {
    if (this.probing || this.over !== null) return;
    this.probing = true;
    const answersBefore = this.answers;
    void this.ask(process, "status", undefined, QUICK_MS)
      .catch(() => {
        if (this.answers === answersBefore) this.finish("Claude Code stopped answering");
      })
      .finally(() => (this.probing = false));
  }

  /** A change uses it: it is not closed as idle until the answer is called. */
  use(): () => void {
    this.busy += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.busy -= 1;
      this.rest();
    };
  }

  hold(owner: string, untilMs: number): void {
    if (this.over !== null) return;
    this.holds.set(owner, untilMs);
    // Only a real hold takes its place: an owner that starts again lets go of its first sign-in first.
    if (untilMs > 0) this.holds.set("begun", 0);
    this.rest();
  }

  /** Nothing new happens to it: close it, or look again when its time is over. */
  private rest(): void {
    this.cancelRest?.();
    this.cancelRest = null;
    if (this.over !== null || this.busy > 0) return;
    const now = this.host.now();
    const held = this.holds.until(now);
    if (this.closing || (this.retired && held === 0)) return this.finish(CLOSED);
    const wait = this.retired ? held - now : Math.max(IDLE_MS, held - now);
    this.cancelRest = this.host.timer(() => {
      this.cancelRest = null;
      if (this.signInOpen) this.rest();
      else this.finish(CLOSED);
    }, wait);
  }

  /** It is not handed out again, and ends once no request and no sign-in needs it. */
  retire(): void {
    this.retired = true;
    this.host.forget(this);
    this.rest();
  }

  /** It ends once the requests it has now are answered; an open sign-in is given up. */
  close(): void {
    this.closing = true;
    this.retire();
  }

  /** Every open request is told that there is nothing to ask any more, and the process is told to end. */
  private finish(reason: string): void {
    if (this.over !== null) return;
    this.lostSignIn = this.signInOpen;
    this.over = reason;
    this.cancelRest?.();
    this.cancelRest = null;
    this.host.forget(this);
    for (const ask of [...this.asks.values()]) ask.reject(new Gone(true, reason));
    void this.leave().then(() => {
      this.host.left(this);
      this.sayLeft();
    });
    this.sayEnded();
  }

  private async leave(): Promise<void> {
    const child = this.process;
    if (!child) return;
    child.end();
    let cancel = (): void => {};
    const late = new Promise<"late">((resolve) => (cancel = this.host.timer(() => resolve("late"), this.host.exitWaitMs)));
    const how = await Promise.race([child.exited.catch(() => {}), late]);
    cancel();
    if (how === "late") await child.kill().catch(() => {});
  }
}

/** A child as it is handed out: for one task, or for the account alone. Asked again when its child is over, it takes the next one. */
class ChildView implements ExtSession {
  readonly kind = "child";
  /** Who answered the last sign-in that was started through it. */
  signInChild: Child | null = null;
  constructor(
    public child: Child,
    readonly taskId: string | undefined,
    /** The task whose folder it runs in. */
    readonly folderOf: string | null,
    private readonly request: (view: ChildView, op: ClaudeExtOp, args: unknown, timeoutMs: number) => Promise<unknown>,
  ) {}
  get purpose(): "manager" | "census" {
    return this.child.purpose;
  }
  get harnessId(): string {
    return this.child.harness.id;
  }
  get cwd(): string {
    return this.child.cwd;
  }
  get repoKey(): string | null {
    return this.child.repo.value;
  }
  get repoUnknown(): boolean {
    return this.child.repo.unknown;
  }
  async call<T = unknown>(op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    return (await this.request(this, op, args, opts?.timeoutMs ?? defaultTimeout(op))) as T;
  }
}

/** A task's session on one host. */
interface Live {
  hostId: string;
  taskId: string;
  harnessId: string;
  cwd: string;
  repo: RepoKey;
  holds: Holds;
  cancelHold: (() => void) | null;
  /** The host said that its session is over. */
  over: boolean;
  /** What `live()` hands out, and what `get()` does: that one goes on with a child when the session ends under a read. */
  listed: LiveView;
  asked: LiveView;
}

class LiveView implements ExtSession {
  readonly kind = "live";
  readonly harnessId: string;
  readonly taskId: string;
  readonly cwd: string;
  constructor(readonly live: Live, private readonly request: (live: Live, op: ClaudeExtOp, args: unknown, timeoutMs: number) => Promise<unknown>) {
    this.harnessId = live.harnessId;
    this.taskId = live.taskId;
    this.cwd = live.cwd;
  }
  get repoKey(): string | null {
    return this.live.repo.value;
  }
  get repoUnknown(): boolean {
    return this.live.repo.unknown;
  }
  async call<T = unknown>(op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    return (await this.request(this.live, op, args, opts?.timeoutMs ?? defaultTimeout(op))) as T;
  }
}

/** What the core asks of the sessions as a whole. */
export interface SessionsWork {
  /** A request to a helper or a task's session is under way. */
  working(): boolean;
}

export function makeSessions(deps: SessionsDeps): ExtSessions & SessionsWork {
  const now = deps.now ?? Date.now;
  const timer = deps.timer ?? ((fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  });
  const startProcess = deps.startProcess ?? startExtSession;
  const folderExists = deps.folderExists ?? taskDirExists;
  const { driver } = deps;

  /** The manager children that are handed out, by account and folder. */
  const managers = new Map<string, Child>();
  /** Every child whose process has not gone. */
  const children = new Set<Child>();
  const lives = new Map<string, Live>();
  /** The tasks that are being closed, each with how many `closeForTask` calls have an `until` that is still open. */
  const closings = new Map<string, number>();
  /** What is on its way to a child for a task. One that `closeForTask` overtook stays refused, however soon its `until` settles. */
  const underWay = new Set<{ taskId: string; overtaken: boolean }>();

  const keyOf = (harnessId: string, cwd: string): string => JSON.stringify([harnessId, cwd]);
  /** The requests under way, but a `login-wait`: that one waits for a person, and the sign-in's own limit ends it. */
  let requests = 0;
  async function counted<T>(op: ClaudeExtOp, work: () => Promise<T>): Promise<T> {
    if (op === "login-wait") return await work();
    requests += 1;
    try {
      return await work();
    } finally {
      requests -= 1;
    }
  }

  /* ── What an answer means ─────────────────────────────────────────────── */

  async function shown(e: unknown, op: ClaudeExtOp, harnessId: string): Promise<unknown> {
    if (e instanceof HostUnsupportedError) return new ExtError("ext-unsupported", "This session was started by an older version of Agetor. Restart the session to do this.");
    if (e instanceof HostRequestTimeoutError || e instanceof HostRequestLostError) {
      return new ExtError("ext-not-confirmed", READS.has(op) ? "Claude Code did not answer in time. Try again." : "Claude Code did not confirm the change in time. It may have been made: check before you try again.");
    }
    if (!(e instanceof ExtOpError)) return e;
    switch (e.code) {
      case "unsupported": {
        if (op.startsWith("auth-") || op.startsWith("login-")) {
          return new ExtError("ext-signin-unsupported", "This version of Claude Code cannot sign in from here. Sign in from a terminal on this account.", { terminal: true });
        }
        const harness = await deps.getHarness(harnessId).catch(() => null);
        return new ExtError("ext-cli-too-old", `This needs Claude Code ${EXT_MIN_CLAUDE} or newer.`, { needs: EXT_MIN_CLAUDE, version: harness ? deps.claudeVersion(harness) : null });
      }
      case "busy":
        return new ExtError("ext-busy", "Claude is working. Try again when the turn is over.");
      case "no-session":
        return noSession("The session has ended. Try again.");
      case "invalid":
        return new ExtError("invalid", e.message);
      default:
        return new ExtError("ext-claude-failed", e.message);
    }
  }

  /* ── Children ─────────────────────────────────────────────────────────── */

  const host: ChildHost = {
    now,
    timer,
    exitWaitMs: deps.exitWaitMs ?? EXIT_WAIT_MS,
    forget: (child) => {
      const key = keyOf(child.harness.id, child.cwd);
      if (managers.get(key) === child) managers.delete(key);
    },
    left: (child) => void children.delete(child),
  };

  function startChild(harness: Harness, cwd: string, purpose: "manager" | "census", taskId: string | null): Child {
    const repo = new RepoKey(cwd === extProbeCwd() ? null : cwd, taskId ?? undefined, deps.config.resolveRepoRoots, now);
    const child = new Child(harness, cwd, purpose, repo, host, async (self) => {
      // Every wait comes before the hold: it says what the project's files ask for at the moment it is asked, and Claude reads
      // them when it starts. What is left after it is the start itself, as for a task (`agents.ts` is loaded by then).
      await repo.ready();
      const hold = await deps.launchHold({
        harness,
        cwd,
        claudeVersion: deps.claudeVersion(harness),
        ...(taskId === null ? {} : { taskId }),
        // "stored" never starts a check, so a child cannot wait for the one it is started for.
        census: purpose === "census" ? "none" : "stored",
      });
      // Closed meanwhile, as every child is whose last task is being closed: its folder may be going.
      if (self.closing) return null;
      const { bin, process } = await startProcess(harness);
      const config: ExtSessionConfig = { bin, cwd, settings: hold.settings, extraArgs: {}, ...(hold.reason ? { reason: hold.reason } : {}) };
      if (hold.strict) config.extraArgs["strict-mcp-config"] = null;
      return { process, config };
    });
    children.add(child);
    return child;
  }

  /** Does this for a task unless it is being closed. `check` throws once it is; ask it after every wait, right before acting. */
  async function whileOpen<T>(taskId: string | null, work: (check: () => void) => Promise<T>): Promise<T> {
    if (taskId === null) return await work(() => {});
    const mine = { taskId, overtaken: closings.has(taskId) };
    const check = (): void => {
      if (mine.overtaken) throw noSession("This task is being closed.");
    };
    check();
    underWay.add(mine);
    try {
      return await work(check);
    } finally {
      underWay.delete(mine);
    }
  }

  /** The manager child of an account in a folder, started when there is none. `folderOf`: the task whose folder it is; `check`: see `whileOpen`. */
  async function manager(harnessId: string, cwd: string, folderOf: string | null, check: () => void = () => {}): Promise<Child> {
    const key = keyOf(harnessId, cwd);
    for (let again = 0; ; again += 1) {
      const harness = await claudeHarness(harnessId);
      check();
      let child = managers.get(key);
      // The account was edited: that child still runs the old binary, or on the old login.
      if (child && startedWith(child.harness) !== startedWith(harness)) {
        child.retire();
        child = undefined;
      }
      if (!child) {
        child = startChild(harness, cwd, "manager", folderOf);
        managers.set(key, child);
      }
      if (folderOf !== null) child.tasks.add(folderOf);
      await child.ready;
      check();
      // Its configuration changed while it was starting: it may have read the old one.
      if (child.retired && !child.closing && again < 3) continue;
      if (child.over !== null) throw noSession(`Claude Code could not be asked: ${child.over}. Try again.`);
      return child;
    }
  }

  function viewOf(child: Child, taskId: string | undefined, folderOf: string | null): ChildView {
    const key = JSON.stringify([taskId ?? null, folderOf]);
    let view = child.views.get(key);
    if (!view) child.views.set(key, (view = new ChildView(child, taskId, folderOf, askChild)));
    return view;
  }

  /** Whether a child may run in this folder of the task. A check that fails counts as no. */
  async function mayRunIn(task: Task, folder: string): Promise<boolean> {
    return (await deps.isTrusted(task).catch(() => false)) && (await folderExists(folder).catch(() => false));
  }

  /** Another child for a view whose own is over, unless what was asked belongs to that one. */
  async function nextChild(view: ChildView, op: ClaudeExtOp): Promise<void> {
    const { child, folderOf } = view;
    const gone = noSession(`The session has ended: ${child.over ?? CLOSED}. Try again.`);
    if (child.purpose === "census" || child.closing || child.lostSignIn || CONTINUES.has(op)) throw gone;
    view.child = await whileOpen(view.taskId ?? folderOf, async (check) => {
      if (folderOf !== null) {
        const task = await deps.getTask(folderOf);
        if (!task || !(await mayRunIn(task, child.cwd))) throw gone;
      }
      return await manager(child.harness.id, child.cwd, folderOf, check);
    });
  }

  async function askChild(view: ChildView, op: ClaudeExtOp, args: unknown, timeoutMs: number): Promise<unknown> {
    for (let again = false; ; again = true) {
      if (view.child.over !== null || view.child.closing) await nextChild(view, op);
      const { child } = view;
      // A read may have moved this view on to another child, which knows nothing of the sign-in.
      if (CONTINUES.has(op) && view.signInChild !== null && view.signInChild !== child) {
        throw noSession("The session this sign-in was started in has ended. Start the sign-in again.");
      }
      await child.repo.ready();
      usedByChange(child, () => child.use());
      try {
        const answer = await counted(op, () => child.request(op, args, timeoutMs));
        if (BEGINS.has(op)) view.signInChild = child;
        return answer;
      } catch (e) {
        if (!(e instanceof Gone)) throw await shown(e, op, child.harness.id);
        // A change that had been sent may have been made: it is not sent twice.
        if (again || (e.sent && !READS.has(op))) throw noSession(`The session ended before it answered: ${e.message}. Try again.`);
      }
    }
  }

  async function claudeHarness(id: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    if (harness.kind !== "claude-code") throw new ExtError("invalid", "That account is not a Claude Code account");
    return harness;
  }

  const accountChild = async (harnessId: string): Promise<ChildView> =>
    viewOf(await manager((await claudeHarness(harnessId)).id, extProbeCwd(), null), undefined, null);

  async function taskChild(task: Task, harness: Harness, check: () => void): Promise<ChildView> {
    const folder = preparedFolder(task);
    const inFolder = folder !== null && (await mayRunIn(task, folder));
    const child = await manager(harness.id, inFolder ? folder : extProbeCwd(), inFolder ? task.id : null, check);
    return viewOf(child, task.id, inFolder ? task.id : null);
  }

  /* ── Live sessions ────────────────────────────────────────────────────── */

  const rowOf = (live: Live): SdkSessionView | undefined => driver.view().find((r) => r.hostId === live.hostId);

  /** The sessions there are now, each with the same objects as before. */
  function liveNow(): Live[] {
    const rows = driver.view();
    for (const [hostId, live] of lives) {
      if (rows.some((r) => r.hostId === hostId)) continue;
      live.cancelHold?.();
      lives.delete(hostId);
    }
    return rows.map((row) => {
      let live = lives.get(row.hostId);
      if (!live) {
        const { hostId, taskId, harnessId, cwd } = row;
        const fresh = { hostId, taskId, harnessId, cwd, repo: new RepoKey(cwd, taskId, deps.config.resolveRepoRoots, now), holds: new Holds(), cancelHold: null, over: false } as Live;
        fresh.listed = new LiveView(fresh, askListed);
        fresh.asked = new LiveView(fresh, askAsked);
        lives.set(hostId, (live = fresh));
      }
      return live;
    }).filter((live) => !live.over);
  }

  async function reconnected(live: Live): Promise<boolean> {
    const end = now() + RECONNECT_WAIT_MS;
    for (;;) {
      const row = rowOf(live);
      if (!row || row.connected) return row !== undefined;
      if (now() >= end) return false;
      await new Promise<void>((resolve) => void timer(resolve, RECONNECT_POLL_MS));
    }
  }

  /** Throws `Gone` when the session is over. */
  async function askHost(live: Live, op: ClaudeExtOp, args: unknown, timeoutMs: number): Promise<unknown> {
    await live.repo.ready();
    const down = new ConnectionDownError();
    for (let again = false; ; again = true) {
      const row = live.over ? undefined : rowOf(live);
      if (!row) throw new Gone(false, "the session has ended");
      if (!row.connected) {
        if (again || !READS.has(op)) throw down;
        if (!(await reconnected(live)) && rowOf(live)) throw down;
        continue;
      }
      // Keyed by the host: the task's next host is another session.
      const { use } = driver;
      if (use) usedByChange(live, () => use(live.taskId));
      try {
        return await counted(op, () => driver.request(live.taskId, op, args, { timeoutMs }));
      } catch (e) {
        if (e instanceof ExtOpError && e.code === "no-session") {
          live.over = true;
          throw new Gone(false, e.message);
        }
        // Lost: the host may have done it, so only what changes nothing is asked again, once.
        if (!(e instanceof HostRequestLostError) || !READS.has(op)) throw await shown(e, op, live.harnessId);
        if (again || (!(await reconnected(live)) && rowOf(live))) throw down;
      }
    }
  }

  async function askListed(live: Live, op: ClaudeExtOp, args: unknown, timeoutMs: number): Promise<unknown> {
    try {
      return await askHost(live, op, args, timeoutMs);
    } catch (e) {
      throw e instanceof Gone ? noSession("This session is ending. Try again in a moment.") : e;
    }
  }

  async function askAsked(live: Live, op: ClaudeExtOp, args: unknown, timeoutMs: number): Promise<unknown> {
    try {
      return await askHost(live, op, args, timeoutMs);
    } catch (e) {
      if (!(e instanceof Gone)) throw e;
      // A sign-in is open in the session that ended: a child's answer would look as if it could still be finished.
      if (!READS.has(op) || live.holds.until(now()) > 0) throw noSession("This session is ending. Try again in a moment.");
      return await (await get({ task: live.taskId })).call(op, args, { timeoutMs });
    }
  }

  /** Tell the driver how long the session is needed, and again when that is over: its review of idle sessions has no clock. */
  function applyHold(live: Live): void {
    live.cancelHold?.();
    live.cancelHold = null;
    const until = live.holds.until(now());
    if (rowOf(live)) driver.setBusy(live.taskId, until);
    if (until > 0) live.cancelHold = timer(() => applyHold(live), until - now());
  }

  /* ── ExtSessions ──────────────────────────────────────────────────────── */

  async function get(scope: ExtScope): Promise<ExtSession> {
    if ("harness" in scope) return await accountChild(scope.harness);
    return await whileOpen(scope.task, async (check) => await taskSession(scope.task, check));
  }

  async function taskSession(taskId: string, check: () => void): Promise<ExtSession> {
    const task = await deps.getTask(taskId);
    if (!task) throw new ExtError("not-found", "That task no longer exists");
    const harness = await deps.getHarness(task.agent);
    if (harness?.kind !== "claude-code") throw new ExtError("invalid", "That task does not run on Claude Code");
    const running = liveNow();
    const live = running.find((l) => l.taskId === task.id);
    if (!live || !rowOf(live)?.connected) return await taskChild(task, harness, check);
    // A change of this session reaches the others by repository (`propagate.ts`), so theirs are known by then too.
    await Promise.all(running.map((l) => l.repo.ready()));
    check();
    return live.asked;
  }

  const childOf = (session: ExtSession): Child | null => (session instanceof ChildView ? session.child : null);
  const rowBehind = (session: ExtSession): SdkSessionView | undefined => (session instanceof LiveView ? rowOf(session.live) : undefined);

  return {
    get,
    accountChild,
    working: () => requests > 0,

    async census(harnessId) {
      const child = startChild(await claudeHarness(harnessId), extProbeCwd(), "census", null);
      await child.ready;
      if (child.over !== null) throw noSession(`Claude Code could not be asked: ${child.over}. Try again.`);
      return viewOf(child, undefined, null);
    },

    async childOnAccount(harnessId, acting) {
      const refused = (): ExtError => new ExtError("ext-not-trusted", "Trust this task's folder first: the switch is stored for its repository.");
      const { taskId, cwd } = acting;
      if (cwd === extProbeCwd() || taskId === undefined) throw refused();
      return await whileOpen(taskId, async (check) => {
        const { id } = await claudeHarness(harnessId);
        const task = await deps.getTask(taskId);
        if (!task || !(await mayRunIn(task, cwd))) throw refused();
        // It has no `taskId`: what another account's session says is nothing about the task.
        return viewOf(await manager(id, cwd, taskId, check), undefined, taskId);
      });
    },

    live(filter) {
      const found = liveNow().filter((l) => !filter?.harnessIds || filter.harnessIds.includes(l.harnessId));
      for (const l of found) void l.repo.ready();
      return found.map((l) => l.listed);
    },

    turnOpen: (session) => rowBehind(session)?.turnOpen ?? false,
    hasConversation: (session) => (rowBehind(session)?.finishedTurns ?? 0) > 0,

    holdOpen(session, untilMs, owner) {
      childOf(session)?.hold(owner, untilMs);
      if (session instanceof LiveView) {
        session.live.holds.set(owner, untilMs);
        applyHold(session.live);
      }
    },

    async close(session) {
      const child = childOf(session);
      if (!child) return;
      if (child.purpose === "manager" && child.signInOpen) return child.retire();
      child.close();
      await child.ended;
    },

    async closeForTask(taskId, until) {
      closings.set(taskId, (closings.get(taskId) ?? 0) + 1);
      const settled = (): void => {
        const open = closings.get(taskId)! - 1;
        if (open > 0) closings.set(taskId, open);
        else closings.delete(taskId);
      };
      void until.then(settled, settled);
      for (const start of underWay) if (start.taskId === taskId) start.overtaken = true;
      await Promise.all([...children].filter((c) => c.tasks.delete(taskId)).map(async (c) => {
        // Two tasks can work in one folder, which is then nobody's worktree: the other one still uses it.
        if (c.tasks.size > 0) return;
        c.close();
        await c.left;
      }));
    },

    async closeForHarness(harnessId) {
      await Promise.all([...children].filter((c) => c.harness.id === harnessId).map(async (c) => {
        c.close();
        await c.left;
      }));
    },

    staleChildren(harnessIds, except) {
      const kept = except ? childOf(except) : null;
      for (const c of children) {
        if (c.purpose === "manager" && c !== kept && (harnessIds === null || harnessIds.includes(c.harness.id))) c.retire();
      }
    },
  };
}
