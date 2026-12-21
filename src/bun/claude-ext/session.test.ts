/**
 * session.ts (docs/plans/claude-mcp-plugins-parity.md §3.5, §7.3): who answers for a scope, and the life of a child. Fake
 * processes, a fake driver and a clock the tests move; at the end the real host command, the real Agent SDK and the Claude stub.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXT_MIN_CLAUDE, type ClaudeExtOp, type McpStatusRow } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import type { SdkSessionView } from "../claude-sdk-driver.ts";
import type { ExtSessionConfig, ExtSessionReply, ExtSessionRequest } from "../host/claude-ext-session.ts";
import { claudeStubPath, readStubLog, seedStubExt } from "../fixtures/claude/index.ts";
import { rejectionOf } from "../rejection-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { LaunchHoldInput } from "./launch-hold.ts";
import type { ExtChildProcess, SessionsDeps } from "./session.ts";
import type { ExtSession, LaunchHold } from "./types.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_USE_BEDROCK"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-session-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { makeSessions, whileChanging } = await import("./session.ts");
const { ConnectionDownError, ExtError } = await import("./types.ts");
const { currentGitHelperAuthority, withGitHelperAuthority } = await import("../core-spawn.ts");
const { extProbeCwd } = await import("../discovery/probe-cwd.ts");
const { HostRequestLostError, HostRequestTimeoutError, HostUnsupportedError } = await import("../host/client.ts");
const { ExtOpError } = await import("../host/mode.ts");
const { pidAlive, waitUntil } = await import("../host/host-test-util.ts");
const { endVerified, readProcIdRetry } = await import("../host/process-tree.ts");

const NEUTRAL = extProbeCwd();
const MINUTE = 60_000;

/** Let everything that can go on without the clock go on. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

class Clock {
  at = 1_000_000;
  private readonly timers = new Set<{ at: number; fn: () => void }>();
  readonly now = (): number => this.at;
  readonly timer = (fn: () => void, ms: number): (() => void) => {
    const t = { at: this.at + ms, fn };
    this.timers.add(t);
    return () => void this.timers.delete(t);
  };
  async advance(ms: number): Promise<void> {
    const end = this.at + ms;
    for (;;) {
      await flush();
      const next = [...this.timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers.delete(next);
      this.at = Math.max(this.at, next.at);
      next.fn();
    }
    this.at = end;
    await flush();
  }
}

/** What a fake child does with a request: answer it, or keep it until the test does. */
type Answer = (op: ClaudeExtOp, child: FakeChild, id: string) => unknown;
const KEEP = Symbol("no answer yet");
/** The teardown of a task that is over already. */
const DONE = Promise.resolve();

class FakeChild implements ExtChildProcess {
  config: ExtSessionConfig | null = null;
  readonly asked: ExtSessionRequest[] = [];
  closed = false;
  killed = false;
  gone = false;
  /** Goes on after its stdin closed. */
  stubborn = false;
  readonly exited: Promise<unknown>;
  private exit!: () => void;
  private readonly queue: string[] = [];
  private wake: () => void = () => {};
  constructor(readonly harness: Harness, private readonly answer: Answer) {
    this.exited = new Promise<void>((resolve) => (this.exit = resolve));
  }
  write(line: string): void {
    if (this.gone) return;
    const v = JSON.parse(line) as ExtSessionConfig & ExtSessionRequest;
    if (!this.config) {
      this.config = v;
      return;
    }
    this.asked.push(v);
    let data: unknown;
    try {
      data = this.answer(v.op, this, v.id);
    } catch (e) {
      const err = e as InstanceType<typeof ExtOpError>;
      return this.say({ id: v.id, ok: false, code: err.code, message: err.message });
    }
    if (data !== KEEP) this.say({ id: v.id, ok: true, data });
  }
  say(reply: ExtSessionReply): void {
    this.raw(JSON.stringify(reply));
  }
  raw(line: string): void {
    this.queue.push(line);
    this.wake();
  }
  end(): void {
    this.closed = true;
    if (!this.stubborn) this.die();
  }
  die(): void {
    this.gone = true;
    this.exit();
    this.wake();
  }
  async kill(): Promise<void> {
    this.killed = true;
    this.die();
  }
  readonly lines: AsyncIterable<string> = (async function* (self: FakeChild) {
    for (;;) {
      while (self.queue.length > 0) yield self.queue.shift()!;
      if (self.gone) return;
      await new Promise<void>((resolve) => (self.wake = resolve));
    }
  })(this);
  get ops(): string[] {
    return this.asked.map((a) => a.op);
  }
}

const ROWS: McpStatusRow[] = [];
const work: Harness = { id: "claude-work", kind: "claude-code", label: "Work" } as Harness;
const spare: Harness = { id: "claude-spare", kind: "claude-code", label: "Spare" } as Harness;

function world(over: Partial<SessionsDeps> & { answer?: Answer } = {}) {
  const clock = new Clock();
  const started: FakeChild[] = [];
  const holds: LaunchHoldInput[] = [];
  const asked: { taskId: string; op: string; args: unknown; timeoutMs: number }[] = [];
  const busy: [string, number][] = [];
  const uses: string[] = [];
  const w = {
    clock,
    started,
    holds,
    asked,
    busy,
    /** `use` and its release, by task, in order: `+t1`, `-t1`. */
    uses,
    rows: [] as SdkSessionView[],
    tasks: new Map<string, Partial<Task>>(),
    trusted: new Set<string>(),
    missing: new Set<string>(),
    hold: { settings: { disabledMcpjsonServers: ["held"] }, strict: false, pending: [] } as LaunchHold,
    answer: over.answer ?? ((op: ClaudeExtOp) => (op === "status" ? ROWS : null)) as Answer,
    host: (async () => ROWS) as (op: ClaudeExtOp, n: number) => Promise<unknown>,
    /** Awaited before a child starts. */
    gate: Promise.resolve() as Promise<void>,
    sessions: null as unknown as ReturnType<typeof makeSessions>,
    task(id: string, t: Partial<Task> = {}): string {
      w.tasks.set(id, { id, agent: work.id, isolation: "worktree", workdir: "/src/app", worktreePath: `/wt/${id}`, ...t });
      return id;
    },
    live(taskId: string, row: Partial<SdkSessionView> = {}): SdkSessionView {
      const r: SdkSessionView = { taskId, harnessId: work.id, hostId: `host-${taskId}`, cwd: `/wt/${taskId}`, connected: true, turnOpen: false, finishedTurns: 1, startedAt: 1, ...row };
      w.rows.push(r);
      return r;
    },
  };
  w.sessions = makeSessions({
    driver: {
      view: () => w.rows,
      request: async (taskId, op, args, { timeoutMs }) => {
        asked.push({ taskId, op, args, timeoutMs });
        return await w.host(op, asked.length);
      },
      setBusy: (taskId, until) => void busy.push([taskId, until]),
      use: (taskId) => {
        uses.push(`+${taskId}`);
        return () => void uses.push(`-${taskId}`);
      },
    },
    launchHold: async (a) => {
      holds.push(a);
      await w.gate;
      return w.hold;
    },
    config: { resolveRepoRoots: async (cwd) => ({ top: cwd, main: `/main${cwd}`, bare: false }) },
    getTask: async (id) => w.tasks.get(id) as Task | undefined,
    getHarness: async (id) => [work, spare, { id: "codex", kind: "codex", label: "Codex" } as Harness].find((h) => h.id === id),
    isTrusted: async (task) => w.trusted.has(task.id),
    claudeVersion: () => "2.1.350",
    startProcess: async (harness) => {
      const child = new FakeChild(harness, (op, self, id) => w.answer(op, self, id));
      started.push(child);
      return { bin: "/bin/claude", process: child };
    },
    folderExists: async (folder) => !w.missing.has(folder),
    now: clock.now,
    timer: clock.timer,
    exitWaitMs: 5_000,
    ...over,
  });
  return w;
}
type World = ReturnType<typeof world>;

/** A task with a folder Claude is trusted in, and no live session. */
function trustedTask(w: World, id = "t1"): string {
  w.trusted.add(id);
  return w.task(id);
}

async function refusal(asked: Promise<unknown>): Promise<InstanceType<typeof ExtError>> {
  const e = await rejectionOf(asked);
  expect(e).toBeInstanceOf(ExtError);
  return e as InstanceType<typeof ExtError>;
}

describe("who answers (the six rows of §3.5)", () => {
  test("1: a task of another agent is refused, and so are a task and an account that do not exist", async () => {
    const w = world();
    w.task("t1", { agent: "codex" });
    expect((await refusal(w.sessions.get({ task: "t1" }))).code).toBe("invalid");
    expect((await refusal(w.sessions.get({ task: "nope" }))).code).toBe("not-found");
    expect((await refusal(w.sessions.get({ harness: "nope" }))).code).toBe("not-found");
    expect((await refusal(w.sessions.get({ harness: "codex" }))).code).toBe("invalid");
    expect(w.started).toHaveLength(0);
  });

  test("2: a connected live session answers itself; its repository is known by then, of every live session", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    w.live("t2", { harnessId: spare.id });
    const s = await w.sessions.get({ task: "t1" });
    expect(s).toMatchObject({ kind: "live", harnessId: work.id, taskId: "t1", cwd: "/wt/t1", repoKey: "/main/wt/t1" });
    expect(await s.call<McpStatusRow[]>("status")).toBe(ROWS);
    expect(w.asked).toEqual([{ taskId: "t1", op: "status", args: undefined, timeoutMs: 15_000 }]);
    expect(w.started).toHaveLength(0);
    expect(w.sessions.live().map((l) => l.repoKey)).toEqual(["/main/wt/t1", "/main/wt/t2"]);
    expect(w.sessions.live({ harnessIds: [spare.id] }).map((l) => l.taskId)).toEqual(["t2"]);
    // one object per session: callers tell sessions apart by it
    expect(w.sessions.live()[0]).toBe(w.sessions.live()[0]!);
    expect(await w.sessions.get({ task: "t1" })).toBe(s);
  });

  test("R4-M7f: git that named no repository for a caller without the app's Git permission is asked again for the app at once, and the other way round", async () => {
    const lookups: boolean[] = [];
    const w = world({
      // A repository on an external volume: only the app's Git may read it.
      config: {
        resolveRepoRoots: async (cwd) => {
          lookups.push(currentGitHelperAuthority());
          return currentGitHelperAuthority() ? { top: cwd, main: "/volume/main", bare: false } : "unknown";
        },
      },
    });
    trustedTask(w);
    w.live("t1");
    const keyFor = (app: boolean) => withGitHelperAuthority(app, async () => (await w.sessions.get({ task: "t1" })).repoKey);
    expect(await keyFor(false)).toBeNull();
    expect(await keyFor(false)).toBeNull(); // each one's own answer is kept for a while
    expect(await keyFor(true)).toBe("/volume/main");
    expect(lookups).toEqual([false, true]);

    const none = world({ config: { resolveRepoRoots: async () => (lookups.push(currentGitHelperAuthority()), "unknown") } });
    trustedTask(none);
    none.live("t1");
    lookups.length = 0;
    for (const app of [true, true, false, false]) await withGitHelperAuthority(app, () => none.sessions.get({ task: "t1" }));
    expect(lookups).toEqual([true, false]);
    await none.clock.advance(MINUTE);
    for (const app of [true, false]) await withGitHelperAuthority(app, () => none.sessions.get({ task: "t1" }));
    expect(lookups).toEqual([true, false, true, false]);
  });

  test("2: a folder that git found no repository for stays one when git cannot say it the next time", async () => {
    let said: "outside" | "unknown" = "unknown";
    const w = world({ config: { resolveRepoRoots: async () => said } });
    trustedTask(w);
    w.live("t1");
    const look = async () => {
      await w.clock.advance(60_000);
      const { repoKey, repoUnknown } = await w.sessions.get({ task: "t1" });
      return [repoKey, repoUnknown];
    };
    expect(await look()).toEqual([null, true]);
    said = "outside";
    expect(await look()).toEqual([null, false]);
    said = "unknown";
    expect(await look()).toEqual([null, false]);
  });

  test("2: when the host says its session is over, a read goes on with a child and a change answers ext-no-session", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    w.host = async () => {
      throw new ExtOpError("no-session", "ending");
    };
    const s = await w.sessions.get({ task: "t1" });
    const listed = w.sessions.live()[0]!;
    expect((await refusal(s.call("toggle", { name: "a", enabled: false }))).code).toBe("ext-no-session");
    expect(w.started).toHaveLength(0);
    expect(await s.call<McpStatusRow[]>("status")).toEqual(ROWS);
    expect(w.started[0]!.config!.cwd).toBe("/wt/t1");
    // the host is not asked again, and a session handed out as live never answers for a child
    expect(w.asked).toHaveLength(1);
    expect((await refusal(listed.call("status"))).code).toBe("ext-no-session");
    expect(w.sessions.live()).toEqual([]);
    expect((await w.sessions.get({ task: "t1" })).kind).toBe("child");
  });

  test("3: a task that never started gets a child in the neutral folder, also when its repository is trusted", async () => {
    const w = world();
    w.trusted.add("t1");
    w.task("t1", { worktreePath: null });
    const s = await w.sessions.get({ task: "t1" });
    expect(s).toMatchObject({ kind: "child", purpose: "manager", taskId: "t1", cwd: NEUTRAL, repoKey: null });
    expect(w.holds).toEqual([{ harness: work, cwd: NEUTRAL, claudeVersion: "2.1.350", census: "stored" }]);
  });

  test("4: a trusted task gets a child in its folder, with the hold of that folder; without a worktree that is its own folder", async () => {
    const w = world();
    trustedTask(w);
    w.trusted.add("t2");
    w.task("t2", { isolation: "none", worktreePath: null, workdir: "/plain" });
    const s = await w.sessions.get({ task: "t1" });
    expect(s).toMatchObject({ kind: "child", cwd: "/wt/t1", repoKey: "/main/wt/t1", taskId: "t1" });
    expect(w.holds).toEqual([{ harness: work, cwd: "/wt/t1", claudeVersion: "2.1.350", taskId: "t1", census: "stored" }]);
    expect(w.started[0]!.config).toEqual({ bin: "/bin/claude", cwd: "/wt/t1", settings: { disabledMcpjsonServers: ["held"] }, extraArgs: {} });
    w.hold = { settings: {}, strict: true, pending: [], reason: "unreadable" };
    expect((await w.sessions.get({ task: "t2" })).cwd).toBe("/plain");
    expect(w.started[1]!.config).toEqual({ bin: "/bin/claude", cwd: "/plain", settings: {}, extraArgs: { "strict-mcp-config": null }, reason: "unreadable" });
  });

  test("5: not trusted, a trust check that fails, or a folder that is gone: the neutral folder", async () => {
    const w = world({ isTrusted: async (task) => {
      if (task.id === "broken") throw new Error("database");
      return task.id === "removed";
    } });
    for (const id of ["untrusted", "broken", "removed"]) w.task(id);
    w.missing.add("/wt/removed");
    for (const id of ["untrusted", "broken", "removed"]) expect((await w.sessions.get({ task: id })).cwd).toBe(NEUTRAL);
    expect(w.started).toHaveLength(1);
  });

  test("6: an account scope and accountChild share the neutral child, which speaks for no task", async () => {
    const w = world();
    const s = await w.sessions.get({ harness: work.id });
    expect(s).toMatchObject({ kind: "child", cwd: NEUTRAL, harnessId: work.id });
    expect(s.taskId).toBeUndefined();
    expect(await w.sessions.accountChild(work.id)).toBe(s);
    expect(w.started).toHaveLength(1);
  });

  test("a live session whose connection is down is still listed, but a child answers for its task", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1", { connected: false });
    expect(w.sessions.live().map((s) => s.taskId)).toEqual(["t1"]);
    expect((await w.sessions.get({ task: "t1" })).kind).toBe("child");
  });

  test("turnOpen and hasConversation are the driver's, and false for a child and for a session that is over", async () => {
    const w = world();
    trustedTask(w);
    const row = w.live("t1", { turnOpen: true, finishedTurns: 0 });
    const s = await w.sessions.get({ task: "t1" });
    expect([w.sessions.turnOpen(s), w.sessions.hasConversation(s)]).toEqual([true, false]);
    Object.assign(row, { turnOpen: false, finishedTurns: 2 });
    expect([w.sessions.turnOpen(s), w.sessions.hasConversation(s)]).toEqual([false, true]);
    w.rows.length = 0;
    expect([w.sessions.turnOpen(s), w.sessions.hasConversation(s)]).toEqual([false, false]);
    const child = await w.sessions.get({ harness: work.id });
    expect([w.sessions.turnOpen(child), w.sessions.hasConversation(child)]).toEqual([false, false]);
  });
});

describe("what a failed request is reported as", () => {
  const ask = async (e: unknown, op: ClaudeExtOp): Promise<InstanceType<typeof ExtError>> => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    w.host = async () => {
      throw e;
    };
    return await refusal((await w.sessions.get({ task: "t1" })).call(op));
  };

  test("an older host, an older claude and a sign-in it does not know are three answers", async () => {
    expect((await ask(new HostUnsupportedError("no request"), "status")).code).toBe("ext-unsupported");
    expect(await ask(new ExtOpError("unsupported", "x"), "rules")).toMatchObject({ code: "ext-cli-too-old", extra: { needs: EXT_MIN_CLAUDE, version: "2.1.350" } });
    for (const op of ["auth-start", "auth-clear", "login-start"] as const) {
      expect(await ask(new ExtOpError("unsupported", "x"), op)).toMatchObject({ code: "ext-signin-unsupported", extra: { terminal: true } });
    }
  });

  test("busy, invalid, failed and a timeout", async () => {
    expect((await ask(new ExtOpError("busy", "x"), "reload-plugins")).code).toBe("ext-busy");
    expect(await ask(new ExtOpError("invalid", "no name"), "toggle")).toMatchObject({ code: "invalid", message: "no name" });
    expect(await ask(new ExtOpError("failed", "Server not found"), "reconnect")).toMatchObject({ code: "ext-claude-failed", message: "Server not found" });
    expect((await ask(new HostRequestTimeoutError("toggle", 1), "toggle")).code).toBe("ext-not-confirmed");
  });

  test("a child's answers are the same", async () => {
    const w = world({ answer: (op) => {
      throw new ExtOpError(op === "status" ? "failed" : "unsupported", "said so");
    } });
    const s = await w.sessions.accountChild(work.id);
    expect(await refusal(s.call("status"))).toMatchObject({ code: "ext-claude-failed", message: "said so" });
    expect((await refusal(s.call("login-start"))).code).toBe("ext-signin-unsupported");
    expect((await refusal(s.call("skills"))).code).toBe("ext-cli-too-old");
  });

  test("a lost answer: a read is asked once more when the connection is back, a change is reported and never sent twice", async () => {
    const w = world();
    trustedTask(w);
    const row = w.live("t1");
    w.host = async (_op, n) => {
      if (n > 1) return ROWS;
      row.connected = false;
      throw new HostRequestLostError();
    };
    const s = await w.sessions.get({ task: "t1" });
    const read = s.call<McpStatusRow[]>("status");
    await w.clock.advance(500);
    expect(w.asked).toHaveLength(1);
    row.connected = true;
    await w.clock.advance(100);
    expect(await read).toBe(ROWS);
    expect(w.asked).toHaveLength(2);

    w.host = async () => {
      throw new HostRequestLostError();
    };
    expect((await refusal(s.call("toggle", { name: "a", enabled: true }))).code).toBe("ext-not-confirmed");
    expect(w.asked).toHaveLength(3);
    // lost twice: that is the end of it
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session");
    expect(w.asked).toHaveLength(5);
    // nothing was sent with the connection down, and a read does not wait for ever
    row.connected = false;
    expect((await refusal(s.call("toggle", { name: "a", enabled: true }))).code).toBe("ext-no-session");
    const waiting = refusal(s.call("status"));
    await w.clock.advance(4_000);
    const gaveUp = await waiting;
    expect([gaveUp.code, gaveUp instanceof ConnectionDownError]).toEqual(["ext-no-session", true]);
    expect(w.asked).toHaveLength(5);
  });

  test("the wait is 15 s, 45 s for what is done one after another, ten minutes for a sign-in, or the caller's own", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    const s = await w.sessions.get({ task: "t1" });
    for (const op of ["status", "auth-start", "reload-plugins", "reconnect", "login-wait"] as const) await s.call(op);
    await s.call("status", undefined, { timeoutMs: 7 });
    expect(w.asked.map((a) => a.timeoutMs)).toEqual([15_000, 15_000, 45_000, 45_000, 600_000, 7]);
  });
});

describe("the life of a child (§7.3)", () => {
  test("one per account and folder: requests made while it starts wait for it, later ones reuse it", async () => {
    const w = world();
    let open!: () => void;
    w.gate = new Promise((resolve) => (open = resolve));
    trustedTask(w);
    const gets = [w.sessions.get({ harness: work.id }), w.sessions.accountChild(work.id), w.sessions.get({ task: "t1" }), w.sessions.accountChild(spare.id)];
    await flush();
    expect(w.started).toHaveLength(0);
    open();
    const got = await Promise.all(gets);
    expect(got[0]).toBe(got[1]!);
    expect(w.started.map((c) => `${c.harness.id} ${c.config!.cwd}`).sort()).toEqual([`${spare.id} ${NEUTRAL}`, `${work.id} ${NEUTRAL}`, `${work.id} /wt/t1`].sort());
    await w.sessions.get({ harness: work.id });
    expect(w.started).toHaveLength(3);
  });

  test("two minutes after its last request it is closed, and the next request starts another", async () => {
    const w = world();
    const s = await w.sessions.accountChild(work.id);
    await w.clock.advance(1.5 * MINUTE);
    await s.call("status");
    await w.clock.advance(2 * MINUTE - 1);
    expect(w.started[0]!.closed).toBe(false);
    await w.clock.advance(1);
    expect(w.started[0]!.closed).toBe(true);
    expect(await w.sessions.accountChild(work.id)).not.toBe(s);
    expect(w.started).toHaveLength(2);
  });

  test("a request that takes longer than two minutes keeps it; a login-wait alone does not", async () => {
    const w = world({ answer: (op) => (op === "login-wait" || op === "rules" ? KEEP : null) });
    const s = await w.sessions.accountChild(work.id);
    await s.call("info");
    const slow = s.call("rules", undefined, { timeoutMs: 10 * MINUTE });
    const login = refusal(s.call("login-wait"));
    await w.clock.advance(3 * MINUTE);
    expect(w.started[0]!.closed).toBe(false);
    w.started[0]!.say({ id: "2", ok: true, data: 1 });
    expect(await slow).toBe(1);
    await w.clock.advance(2 * MINUTE);
    expect(w.started[0]!.closed).toBe(true);
    expect((await login).code).toBe("ext-no-session");
  });

  test("an open sign-in keeps it to its end; two owners are independent, and clearing one leaves the other", async () => {
    const w = world();
    const s = await w.sessions.accountChild(work.id);
    const child = w.started[0]!;
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, "account");
    w.sessions.holdOpen(s, w.clock.at + 5 * MINUTE, "server:acme");
    w.sessions.holdOpen(s, 0, "account");
    await w.clock.advance(5 * MINUTE - 1);
    expect(child.closed).toBe(false);
    await w.clock.advance(1);
    expect(child.closed).toBe(true);
    w.sessions.holdOpen(s, w.clock.at + MINUTE, "account"); // harmless on a session that is over
  });

  test("a slow request holds up nothing else, and answers come in any order", async () => {
    const w = world({ answer: (op) => (op === "login-wait" ? KEEP : op) });
    const s = await w.sessions.accountChild(work.id);
    const login = s.call("login-wait");
    expect(await Promise.all([s.call<string>("info"), s.call<string>("status")])).toEqual(["info", "status"]);
    w.started[0]!.say({ id: "1", ok: true, data: { done: true } });
    expect(await login).toEqual({ done: true });
  });

  test("a child that dies: a change fails ext-no-session, a read is asked once more of a new one, and the next request too", async () => {
    const w = world();
    let deaths = 2;
    w.answer = (_op, child) => {
      if (deaths-- > 0) {
        child.die();
        return KEEP;
      }
      return "ok";
    };
    const s = await w.sessions.accountChild(work.id);
    expect((await refusal(s.call("auth-start", { name: "a" }))).code).toBe("ext-no-session");
    expect(w.started[0]!.ops).toEqual(["auth-start"]);
    expect(w.started).toHaveLength(1);
    expect(await s.call<string>("status")).toBe("ok"); // the second dies under it, the third answers
    expect(w.started.map((c) => c.ops)).toEqual([["auth-start"], ["status"], ["status"]]);
    expect(await s.call<string>("auth-start", { name: "a" })).toBe("ok");
    expect(w.started).toHaveLength(3);
  });

  test("a child whose claude cannot start says why, after one more try", async () => {
    const w = world({ answer: (_op, child, id) => {
      child.say({ id, ok: false, code: "no-session", message: "claude: command not found" });
      child.die();
      return KEEP;
    } });
    const e = await refusal((await w.sessions.accountChild(work.id)).call("status"));
    expect(e.code).toBe("ext-no-session");
    expect(e.message).toContain("claude: command not found");
    expect(w.started).toHaveLength(2);
  });

  test("a configuration it refuses, a process that cannot be started", async () => {
    const w = world({ answer: () => KEEP });
    const s = await w.sessions.accountChild(work.id);
    const asked = refusal(s.call("toggle", { name: "a", enabled: true }));
    await flush();
    w.started[0]!.raw("not json");
    w.started[0]!.say({ id: null, ok: false, code: "invalid", message: "the configuration has no `bin`" });
    expect((await asked).message).toContain("the configuration has no `bin`");
    expect(w.started[0]!.closed).toBe(true);
    const broken = world({ startProcess: async () => {
      throw new Error("ENOENT");
    } });
    expect(await refusal(broken.sessions.accountChild(work.id))).toMatchObject({ code: "ext-no-session" });
  });

  test("a sign-in goes with its child: what continues it fails, and so does a read that was asked about it", async () => {
    const w = world();
    const s = await w.sessions.accountChild(work.id);
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, "server:acme");
    w.started[0]!.die();
    await flush();
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session");
    expect((await refusal(s.call("login-code", { code: "a", state: "b" }))).code).toBe("ext-no-session");
    expect(w.started).toHaveLength(1);
  });

  test("so does one on a live session: while it is open a read is not asked of a child instead, and after it is again", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    const s = await w.sessions.get({ task: "t1" });
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, "server:acme");
    expect(await s.call<McpStatusRow[]>("status")).toBe(ROWS);
    w.host = async () => {
      throw new ExtOpError("no-session", "ending");
    };
    for (const op of ["status", "auth-callback", "status"] as const) expect((await refusal(s.call(op))).code).toBe("ext-no-session");
    w.rows.length = 0;
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session");
    expect(w.started).toHaveLength(0);
    w.sessions.holdOpen(s, 0, "server:acme");
    expect(await s.call<McpStatusRow[]>("status")).toEqual(ROWS);
    expect(w.started).toHaveLength(1);
  });

  const SIGN_INS = [["auth-start", "auth-callback", "server:acme"], ["login-start", "login-code", "account"]] as const;

  test.each(SIGN_INS)("a child that went stale while %s was asked lives until its caller holds it, and %s reaches it", async (start, goOn, owner) => {
    const w = world({ answer: (op) => (op === start ? KEEP : null) });
    const s = await w.sessions.accountChild(work.id);
    const asked = s.call(start, { name: "acme" });
    await flush();
    w.sessions.staleChildren([work.id]);
    w.started[0]!.say({ id: "1", ok: true, data: "address" });
    expect(await asked as unknown).toBe("address");
    await flush();
    // As a second sign-in does: the first one's hold goes before the new one is set.
    w.sessions.holdOpen(s, 0, owner);
    expect(w.started[0]!.closed).toBe(false);
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, owner);
    await w.clock.advance(9 * MINUTE);
    expect(await s.call(goOn, {})).toBeNull();
    expect(w.started.map((c) => c.ops)).toEqual([[start, goOn]]);
    // Its own short hold is gone by then, so the caller's alone decides.
    w.sessions.holdOpen(s, 0, owner);
    expect(w.started[0]!.closed).toBe(true);
  });

  test.each(SIGN_INS)("%s on a stale child whose caller never holds it: the child goes by itself", async (start, _goOn, owner) => {
    const w = world({ answer: (op) => (op === start ? KEEP : null) });
    const s = await w.sessions.accountChild(work.id);
    const asked = s.call(start);
    await flush();
    w.sessions.staleChildren([work.id]);
    w.started[0]!.say({ id: "1", ok: true, data: null });
    await asked;
    await w.clock.advance(9_000);
    expect(w.started[0]!.closed).toBe(false);
    await w.clock.advance(1_000);
    expect(w.started[0]!.closed).toBe(true);

    // A caller's hold takes its place at once.
    const held = world({ answer: (op) => (op === start ? KEEP : null) });
    const other = await held.sessions.accountChild(work.id);
    const begun = other.call(start);
    await flush();
    held.sessions.staleChildren([work.id]);
    held.started[0]!.say({ id: "1", ok: true, data: null });
    await begun;
    held.sessions.holdOpen(other, held.clock.at + 10 * MINUTE, owner);
    held.sessions.holdOpen(other, 0, owner);
    expect(held.started[0]!.closed).toBe(true);
  });

  test.each(SIGN_INS)("a session that began %s in a child that has gone does not send %s to the next one", async (start, goOn) => {
    const w = world();
    const s = await w.sessions.accountChild(work.id);
    await s.call(start);
    await w.clock.advance(10_000); // nobody held it
    w.started[0]!.die();
    await flush();
    expect(await s.call<McpStatusRow[]>("status")).toEqual(ROWS);
    expect(w.started).toHaveLength(2);
    expect((await refusal(s.call(goOn))).code).toBe("ext-no-session");
    expect(w.started[1]!.ops).toEqual(["status"]);
    await s.call(start);
    expect(await s.call(goOn)).toBeNull();
    expect(w.started[1]!.ops).toEqual(["status", start, goOn]);
  });

  test("an account whose home, binary or environment was edited gets a new child, also behind a session handed out before", async () => {
    let now: Harness = { ...work, home: "/h1", bin: "/b1", env: { A: "1" } };
    const w = world({ getHarness: async () => structuredClone(now) });
    const first = await w.sessions.accountChild(work.id);
    expect(await w.sessions.accountChild(work.id)).toBe(first);
    for (const edit of [{ home: "/h2" }, { bin: "/b2" }, { env: { A: "2" } }]) {
      now = { ...now, ...edit };
      const s = await w.sessions.accountChild(work.id);
      expect(await s.call<McpStatusRow[]>("status")).toEqual(ROWS);
      expect(w.started.at(-1)!.harness).toMatchObject(edit);
      expect(w.started.map((c) => c.closed)).toEqual(w.started.map((c) => c !== w.started.at(-1)));
    }
    expect(w.started).toHaveLength(4);
    now = { ...now, label: "Renamed" };
    const s = await w.sessions.accountChild(work.id);
    expect(w.started).toHaveLength(4);
    now = { ...now, env: { A: "3" } };
    w.started[3]!.die();
    await flush();
    await s.call("status");
    expect(w.started[4]!.harness.env).toEqual({ A: "3" });
  });

  test("a request that is not answered in time is not confirmed, and a late answer is ignored", async () => {
    const w = world({ answer: (op) => (op === "toggle" ? KEEP : "ok") });
    const s = await w.sessions.accountChild(work.id);
    await s.call("status");
    const asked = refusal(s.call("toggle", { name: "a", enabled: true }));
    await w.clock.advance(45_000);
    expect((await asked).code).toBe("ext-not-confirmed");
    w.started[0]!.say({ id: "2", ok: true, data: null });
    expect(await s.call<string>("status")).toBe("ok");
    expect(w.started).toHaveLength(1);
  });

  test("a child that never answered anything is given more time, then up", async () => {
    const w = world({ answer: () => KEEP });
    const s = await w.sessions.accountChild(work.id);
    const asked = refusal(s.call("status"));
    await w.clock.advance(44_999);
    expect(w.started[0]!.closed).toBe(false);
    await w.clock.advance(1);
    expect((await asked).code).toBe("ext-not-confirmed");
    expect(w.started[0]!.closed).toBe(true);
  });

  test("a child that answered before and then answers nothing, not even a quick read, is ended and the next request gets another", async () => {
    let silent = false;
    const w = world({ answer: (op) => (silent ? KEEP : op === "status" ? ROWS : null) });
    const s = await w.sessions.accountChild(work.id);
    await s.call("status");
    silent = true;
    const asked = refusal(s.call("toggle", { name: "a", enabled: true }));
    await w.clock.advance(45_000);
    expect((await asked).code).toBe("ext-not-confirmed");
    expect(w.started[0]!.ops).toEqual(["status", "toggle", "status"]);
    expect(w.started[0]!.closed).toBe(false);
    await w.clock.advance(15_000);
    expect(w.started[0]!.closed).toBe(true);
    silent = false;
    expect(await s.call<McpStatusRow[]>("status")).toEqual(ROWS);
    expect(w.started).toHaveLength(2);
  });

  test("one that works on something long but answers a quick read is kept, and so is one that answered anything meanwhile", async () => {
    const w = world({ answer: (op) => (op === "reconnect" || op === "toggle" ? KEEP : op === "status" ? ROWS : null) });
    const s = await w.sessions.accountChild(work.id);
    await s.call("status");
    const slow = refusal(s.call("reconnect", { name: "a" }));
    await w.clock.advance(45_000);
    expect((await slow).code).toBe("ext-not-confirmed");
    await w.clock.advance(15_000);
    expect(w.started[0]!.ops).toEqual(["status", "reconnect", "status"]);
    expect(w.started[0]!.closed).toBe(false);
    // An answer while the next one waits: it is alive, and nothing is asked to find out.
    const next = refusal(s.call("toggle", { name: "a", enabled: true }));
    await w.clock.advance(10_000);
    w.started[0]!.say({ id: "2", ok: true, data: null });
    await w.clock.advance(35_000);
    expect((await next).code).toBe("ext-not-confirmed");
    expect(w.started[0]!.ops).toEqual(["status", "reconnect", "status", "toggle"]);
    expect(w.started[0]!.closed).toBe(false);
  });

  test("one that does not leave when its stdin closes is ended", async () => {
    const w = world();
    const s = await w.sessions.accountChild(work.id);
    w.started[0]!.stubborn = true;
    await w.sessions.close(s);
    expect(w.started[0]!).toMatchObject({ closed: true, killed: false });
    await w.clock.advance(5_000);
    expect(w.started[0]!.killed).toBe(true);
  });
});

describe("census, childOnAccount and closing", () => {
  test("census starts a child of its own with no deny-list, which the caller closes", async () => {
    const w = world();
    const manager = await w.sessions.accountChild(work.id);
    const a = await w.sessions.census(work.id);
    const b = await w.sessions.census(work.id);
    expect(a).toMatchObject({ kind: "child", purpose: "census", cwd: NEUTRAL, harnessId: work.id });
    expect(a).not.toBe(b);
    expect(w.holds.map((h) => h.census)).toEqual(["stored", "none", "none"]);
    w.sessions.staleChildren(null);
    expect(w.started.map((c) => c.closed)).toEqual([true, false, false]);
    await w.sessions.close(a);
    expect(w.started[1]!.closed).toBe(true);
    expect((await refusal(a.call("status"))).code).toBe("ext-no-session"); // never another one in its place
    expect(await manager.call<McpStatusRow[]>("status")).toEqual(ROWS);
  });

  test("a child on another account runs in the folder of the acting session, under its hold, and closes with its task", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    const acting = await w.sessions.get({ task: "t1" });
    const s = await w.sessions.childOnAccount(spare.id, acting);
    expect(s).toMatchObject({ kind: "child", harnessId: spare.id, cwd: "/wt/t1", repoKey: "/main/wt/t1" });
    expect(s.taskId).toBeUndefined();
    expect(w.holds).toEqual([{ harness: spare, cwd: "/wt/t1", claudeVersion: "2.1.350", taskId: "t1", census: "stored" }]);
    await w.sessions.closeForTask("t1", DONE);
    expect(w.started[0]!.closed).toBe(true);
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session");
  });

  test("childOnAccount refuses an acting session in the neutral folder, and a task that is not trusted any more", async () => {
    const w = world();
    w.task("t1");
    expect((await refusal(w.sessions.childOnAccount(spare.id, await w.sessions.get({ task: "t1" })))).code).toBe("ext-not-trusted");
    w.live("t1");
    expect((await refusal(w.sessions.childOnAccount(spare.id, await w.sessions.get({ task: "t1" })))).code).toBe("ext-not-trusted");
    expect(w.started).toHaveLength(1);
  });

  test("closeForTask waits for the request and the process, gives an open sign-in up, and leaves the account's child", async () => {
    const w = world({ answer: (op) => (op === "toggle" ? KEEP : null) });
    trustedTask(w);
    const account = await w.sessions.accountChild(work.id);
    const s = await w.sessions.get({ task: "t1" });
    const child = w.started[1]!;
    child.stubborn = true;
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, "server:acme");
    const asked = s.call("toggle", { name: "a", enabled: true });
    await flush();
    let closed = false;
    const closing = w.sessions.closeForTask("t1", DONE).then(() => (closed = true));
    await flush();
    expect(child.closed).toBe(false);
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session"); // nothing new
    child.say({ id: "1", ok: true, data: null });
    expect(await asked).toBeNull();
    await flush();
    expect([child.closed, closed]).toEqual([true, false]);
    child.die();
    await closing;
    expect(w.started[0]!.closed).toBe(false);
    expect(await account.call("info")).toBeNull();
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session");
    expect(w.started).toHaveLength(2);
  });

  test("a folder two tasks work in: the child stays while the other task is there", async () => {
    const w = world();
    for (const id of ["t1", "t2"]) {
      w.trusted.add(id);
      w.task(id, { isolation: "none", worktreePath: null, workdir: "/plain" });
      await w.sessions.get({ task: id });
    }
    expect(w.started).toHaveLength(1);
    await w.sessions.closeForTask("t1", DONE);
    expect(w.started[0]!.closed).toBe(false);
    await w.sessions.closeForTask("t2", DONE);
    expect(w.started[0]!.closed).toBe(true);
  });

  test("closeForTask while a child is starting: none is left in the folder, whether the start or the trust check was under way", async () => {
    const w = world();
    trustedTask(w);
    let open!: () => void;
    w.gate = new Promise((resolve) => (open = resolve));
    const starting = refusal(w.sessions.get({ task: "t1" }));
    await flush();
    const closing = w.sessions.closeForTask("t1", DONE);
    open();
    await closing;
    expect((await starting).code).toBe("ext-no-session");
    expect(w.started).toHaveLength(0);

    let trust!: (v: boolean) => void;
    const slow = world({ isTrusted: () => new Promise((resolve) => (trust = resolve)) });
    slow.task("t1");
    const checking = refusal(slow.sessions.get({ task: "t1" }));
    await flush();
    await slow.sessions.closeForTask("t1", DONE);
    trust(true);
    expect((await checking).code).toBe("ext-no-session");
    expect(slow.started).toHaveLength(0);
  });

  test("R4-M6: a server that comes into .mcp.json while git is still asked about the folder is held in the child that starts", async () => {
    const folder = mkdtempSync(path.join(ROOT, "slow-git-"));
    const mcpJson = path.join(folder, ".mcp.json");
    const write = (...names: string[]) => writeFileSync(mcpJson, JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, { command: n }])) }));
    write("first");
    let answer!: () => void;
    const git = new Promise<void>((resolve) => (answer = resolve));
    const w = world({
      config: { resolveRepoRoots: async (cwd) => (await git, { top: cwd, main: cwd, bare: false }) },
      // As the real one: what it holds is what the file names when it is asked.
      launchHold: async () => ({ settings: { disabledMcpjsonServers: Object.keys(JSON.parse(readFileSync(mcpJson, "utf8")).mcpServers) }, strict: false, pending: [] }),
    });
    w.trusted.add("t1");
    w.task("t1", { worktreePath: folder });
    const asked = w.sessions.get({ task: "t1" });
    await flush();
    write("first", "written-meanwhile");
    answer();
    await asked;
    expect(w.started.map((c) => c.config?.settings)).toEqual([{ disabledMcpjsonServers: ["first", "written-meanwhile"] }]);
  });

  test("R4-M6: a hold that fails starts nothing, also after the lookup", async () => {
    const w = world({ launchHold: async () => { throw new Error("no answer about the folder"); } });
    trustedTask(w);
    await refusal(w.sessions.get({ task: "t1" }));
    expect(w.started).toHaveLength(0);
  });

  const teardown = () => {
    let done!: () => void;
    let fail!: (e: Error) => void;
    const until = new Promise<void>((resolve, reject) => ((done = resolve), (fail = reject)));
    return { until, done, fail };
  };

  test("until the folder has gone a task being closed gets no session, whoever else works in that folder", async () => {
    const w = world();
    for (const id of ["t1", "t2"]) {
      w.trusted.add(id);
      w.task(id, { isolation: "none", worktreePath: null, workdir: "/plain" });
    }
    w.task("t3");
    w.live("t3");
    const acting = await w.sessions.get({ task: "t1" });
    const t = teardown();
    await w.sessions.closeForTask("t1", t.until); // does not wait for it
    expect(w.started.map((c) => c.closed)).toEqual([true]);
    const refused = [w.sessions.get({ task: "t1" }), w.sessions.childOnAccount(spare.id, acting), acting.call("status")];
    for (const asked of refused) expect((await refusal(asked)).code).toBe("ext-no-session");
    expect((await refusal(w.sessions.get({ task: "t1" }))).message).toBe("This task is being closed.");
    expect(w.started).toHaveLength(1);
    expect((await w.sessions.get({ task: "t2" })).cwd).toBe("/plain");
    expect((await w.sessions.get({ task: "t3" })).kind).toBe("live");
    expect((await refusal(w.sessions.get({ task: "t1" }))).code).toBe("ext-no-session"); // although there is a child in the folder
    t.done();
    await flush();
    expect((await w.sessions.get({ task: "t1" })).cwd).toBe("/plain");
    expect(w.started).toHaveLength(2);
  });

  test("a live session's read goes on with no child while its task is being closed, and neither does a child's in the neutral folder", async () => {
    const w = world();
    trustedTask(w);
    const row = w.live("t1");
    w.task("t2"); // not trusted
    const live = await w.sessions.get({ task: "t1" });
    const neutral = await w.sessions.get({ task: "t2" });
    const t = teardown();
    await Promise.all([w.sessions.closeForTask("t1", t.until), w.sessions.closeForTask("t2", t.until)]);
    expect((await refusal(w.sessions.get({ task: "t1" }))).code).toBe("ext-no-session"); // its host still runs
    w.host = async () => {
      throw new ExtOpError("no-session", "ending");
    };
    expect((await refusal(live.call("status"))).code).toBe("ext-no-session");
    w.rows.splice(w.rows.indexOf(row), 1);
    expect((await refusal(live.call("status"))).code).toBe("ext-no-session");
    w.started[0]!.die();
    await flush();
    expect((await refusal(neutral.call("status"))).message).toBe("This task is being closed.");
    expect(w.started).toHaveLength(1);
    t.done();
    await flush();
    for (const s of [live, neutral]) expect(await s.call<McpStatusRow[]>("status")).toEqual(ROWS);
    expect(w.started.map((c) => c.config!.cwd)).toEqual([NEUTRAL, "/wt/t1", NEUTRAL]);
  });

  test("two teardowns of one task: closed until the last one settles, also when one fails", async () => {
    const w = world();
    trustedTask(w);
    const [first, second] = [teardown(), teardown()];
    await w.sessions.closeForTask("t1", first.until);
    await w.sessions.closeForTask("t1", second.until);
    first.fail(new Error("the folder is in use"));
    await flush();
    expect((await refusal(w.sessions.get({ task: "t1" }))).code).toBe("ext-no-session");
    second.done();
    await flush();
    expect((await w.sessions.get({ task: "t1" })).cwd).toBe("/wt/t1");
  });

  test("closeForHarness closes every child of the account and no other", async () => {
    const w = world();
    trustedTask(w);
    await w.sessions.accountChild(work.id);
    await w.sessions.get({ task: "t1" });
    await w.sessions.census(work.id);
    const other = await w.sessions.accountChild(spare.id);
    await w.sessions.closeForHarness(work.id);
    expect(w.started.map((c) => c.closed)).toEqual([true, true, true, false]);
    expect(await other.call("info")).toBeNull();
  });

  test("close keeps a manager child for its open sign-in, and does nothing to a live session", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    const live = await w.sessions.get({ task: "t1" });
    await w.sessions.close(live);
    expect(await live.call<McpStatusRow[]>("status")).toBe(ROWS);
    const s = await w.sessions.accountChild(work.id);
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, "account");
    await w.sessions.close(s);
    expect(w.started[0]!.closed).toBe(false);
    expect(await w.sessions.accountChild(work.id)).not.toBe(s);
    w.sessions.holdOpen(s, 0, "account");
    expect(w.started[0]!.closed).toBe(true);
  });
});

describe("staleChildren", () => {
  test("an idle child closes at once and get gives a new one; `except` and other accounts are kept", async () => {
    const w = world();
    trustedTask(w);
    const a = await w.sessions.accountChild(work.id);
    const acting = await w.sessions.get({ task: "t1" });
    const other = await w.sessions.accountChild(spare.id);
    w.sessions.staleChildren([work.id], acting);
    expect(w.started.map((c) => c.closed)).toEqual([true, false, false]);
    expect(await w.sessions.accountChild(work.id)).not.toBe(a);
    expect(await w.sessions.get({ task: "t1" })).toBe(acting);
    expect(await w.sessions.accountChild(spare.id)).toBe(other);
    w.sessions.staleChildren(null);
    expect(w.started.map((c) => c.closed)).toEqual([true, true, true, true]);
  });

  test("a child with a request under way answers it and then closes", async () => {
    const w = world({ answer: (op) => (op === "rules" ? KEEP : null) });
    const s = await w.sessions.accountChild(work.id);
    const asked = s.call("rules");
    await flush();
    w.sessions.staleChildren([work.id]);
    expect(w.started[0]!.closed).toBe(false);
    w.started[0]!.say({ id: "1", ok: true, data: "rules" });
    expect(await asked as unknown).toBe("rules");
    expect(w.started[0]!.closed).toBe(true);
  });

  test("a child with an open sign-in stays, and still answers about it, until the hold is cleared; a login-wait alone does not keep it", async () => {
    const w = world({ answer: (op) => (op === "login-wait" ? KEEP : null) });
    const s = await w.sessions.accountChild(work.id);
    w.sessions.holdOpen(s, w.clock.at + 10 * MINUTE, "account");
    const login = refusal(s.call("login-wait"));
    await flush();
    w.sessions.staleChildren([work.id]);
    expect(await s.call("login-code", { code: "a", state: "b" })).toBeNull();
    expect(w.started[0]!.closed).toBe(false);
    expect(await w.sessions.accountChild(work.id)).not.toBe(s);
    w.sessions.holdOpen(s, 0, "account");
    expect(w.started[0]!.closed).toBe(true);
    expect((await login).code).toBe("ext-no-session");
  });

  test("a change made while a child starts: whoever waits for it gets one started after the change", async () => {
    const w = world();
    let open!: () => void;
    w.gate = new Promise((resolve) => (open = resolve));
    const getting = w.sessions.accountChild(work.id);
    await flush();
    w.sessions.staleChildren([work.id]);
    open();
    expect(await (await getting).call("info")).toBeNull();
    expect(w.holds).toHaveLength(2);
    expect(w.started.filter((c) => !c.closed)).toHaveLength(1);
  });

  test("a configuration that changes at every start gives no session rather than one from before the last change", async () => {
    let calm = false;
    const w: ReturnType<typeof world> = world({
      launchHold: async () => {
        if (!calm) w.sessions.staleChildren([work.id]);
        return w.hold;
      },
    });
    expect((await refusal(w.sessions.accountChild(work.id))).code).toBe("ext-no-session");
    await flush();
    expect(w.started.filter((c) => !c.closed)).toEqual([]);
    calm = true;
    expect(await (await w.sessions.accountChild(work.id)).call("info")).toBeNull();
  });

  test("a session handed out before it went stale is asked of the new child, in a folder that is still trusted", async () => {
    const w = world();
    trustedTask(w);
    const s = await w.sessions.get({ task: "t1" });
    w.sessions.staleChildren(null);
    expect(await s.call("toggle", { name: "a", enabled: false })).toBeNull();
    expect(w.started.map((c) => c.ops)).toEqual([[], ["toggle"]]);
    w.sessions.staleChildren(null);
    w.trusted.clear();
    expect((await refusal(s.call("status"))).code).toBe("ext-no-session");
    expect(w.started).toHaveLength(2);
  });
});

describe("a change in use of a session", () => {
  test("a task's session is kept from the idle review from its first request until the change ends, also when it throws", async () => {
    const w = world();
    trustedTask(w);
    w.live("t1");
    const s = await w.sessions.get({ task: "t1" });
    await s.call("status");
    expect(w.uses).toEqual([]);
    await whileChanging(async () => {
      await s.call("status");
      expect(w.uses).toEqual(["+t1"]);
      await s.call("toggle", { name: "a", enabled: false });
      expect(w.uses).toEqual(["+t1"]);
    });
    expect(w.uses).toEqual(["+t1", "-t1"]);
    w.host = async () => {
      throw new HostRequestLostError();
    };
    expect(await rejectionOf(whileChanging(() => s.call("toggle", { name: "a", enabled: true })))).toBeInstanceOf(ExtError);
    expect(w.uses).toEqual(["+t1", "-t1", "+t1", "-t1"]);
  });

  test("a child used by a change is not closed as idle until it ends, and is after", async () => {
    const w = world();
    const s = await w.sessions.accountChild(work.id);
    let end!: () => void;
    const change = whileChanging(async () => {
      await s.call("status");
      await new Promise<void>((resolve) => (end = resolve));
    });
    await flush();
    await w.clock.advance(10 * MINUTE);
    expect(w.started[0]!.closed).toBe(false);
    end();
    await change;
    await w.clock.advance(2 * MINUTE);
    expect(w.started[0]!.closed).toBe(true);
  });

  test("working: while a request is out, but not for a login-wait alone", async () => {
    const w = world({ answer: (op) => (op === "rules" || op === "login-wait" ? KEEP : null) });
    const s = await w.sessions.accountChild(work.id);
    expect(w.sessions.working()).toBe(false);
    const rules = s.call("rules");
    await flush();
    expect(w.sessions.working()).toBe(true);
    w.started[0]!.say({ id: "1", ok: true, data: "rules" });
    await rules;
    expect(w.sessions.working()).toBe(false);
    void s.call("login-wait").catch(() => {});
    await flush();
    expect(w.sessions.working()).toBe(false);
  });
});

describe("a sign-in on a live session", () => {
  test("holds it in the driver until the last owner's end, and tells the driver when that is over", async () => {
    const w = world();
    trustedTask(w);
    const row = w.live("t1");
    const s = await w.sessions.get({ task: "t1" });
    const until = w.clock.at + 10 * MINUTE;
    w.sessions.holdOpen(s, until, "server:a");
    w.sessions.holdOpen(s, until - MINUTE, "account");
    w.sessions.holdOpen(s, 0, "server:a");
    expect(w.busy).toEqual([["t1", until], ["t1", until], ["t1", until - MINUTE]]);
    await w.clock.advance(9 * MINUTE);
    expect(w.busy.at(-1)).toEqual(["t1", 0]);
    // the task has another host by now: a hold on the old session says nothing about it
    const told = w.busy.length;
    row.hostId = "host-2";
    w.sessions.holdOpen(s, w.clock.at + MINUTE, "account");
    expect(w.busy).toHaveLength(told);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a real child", () => {
  const realChildren: { sessions: ReturnType<typeof makeSessions>; id: string }[] = [];
  afterAll(async () => {
    for (const c of realChildren) await c.sessions.closeForHarness(c.id);
  });

  function real(id: string) {
    const home = path.join(ROOT, id);
    const folder = path.join(ROOT, `${id}-folder`);
    mkdirSync(home);
    mkdirSync(folder);
    const log = path.join(ROOT, `${id}.log`);
    const bin = path.join(ROOT, `${id}-claude`);
    writeFileSync(bin, `#!/bin/sh\nenv | cut -d= -f1 > '${log}.env'\nexec '${claudeStubPath()}' "$@"\n`, { mode: 0o755 });
    const harness = { id, kind: "claude-code", label: "Test", home, bin, env: { CLAUDE_STUB_LOG: log } } as unknown as Harness;
    const task = { id: "t1", agent: id, isolation: "none", workdir: folder, worktreePath: null } as Task;
    const w = world({
      startProcess: undefined,
      folderExists: undefined,
      now: undefined,
      timer: undefined,
      getHarness: async () => harness,
      getTask: async () => task,
      isTrusted: async () => true,
    });
    realChildren.push({ sessions: w.sessions, id });
    const argv = () => readStubLog(log).find((e) => e.dir === "argv") as { pid: number; argv: string[] } | undefined;
    return { w, home, folder, argv, envNames: () => readFileSync(`${log}.env`, "utf8").split("\n") };
  }
  const row = async (s: ExtSession, name: string): Promise<McpStatusRow> => {
    for (;;) {
      const found = (await s.call<McpStatusRow[]>("status")).find((r) => r.name === name);
      if (found && found.status !== "pending") return found;
    }
  };

  test("starts the host's own ext-session with the account's environment and the folder's hold, answers, and leaves with its claude", async () => {
    // Set for this test only, and put back when it ends: the next tests of the file start their children without them.
    const before = { child: process.env.CLAUDE_CODE_CHILD_SESSION, bedrock: process.env.CLAUDE_CODE_USE_BEDROCK };
    const putBack = (name: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    process.env.CLAUDE_CODE_CHILD_SESSION = "1";
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    try {
      const { w, home, folder, argv, envNames } = real("real-1");
      writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { held: { command: "npx" }, free: { command: "npx" } } }));
      seedStubExt(home, { user: { mine: { type: "http", url: "https://mine.example.invalid/mcp" } } } as never);
      const s = await w.sessions.get({ task: "t1" });
      expect(s.cwd).toBe(folder);
      expect((await row(s, "free")).status).toBe("connected");
      const names = (await s.call<McpStatusRow[]>("status")).map((r) => r.name);
      expect(names).toContain("free");
      expect(names).not.toContain("held");
      expect(await s.call<object>("capabilities")).toMatchObject({ held: ["held"], launch: { strict: false } });
      expect(envNames()).toEqual(expect.arrayContaining(["CLAUDE_CONFIG_DIR", "CLAUDE_STUB_LOG"]));
      expect(envNames()).not.toContain("CLAUDE_CODE_CHILD_SESSION"); // the mark of another session is dropped
      expect(envNames()).toContain("CLAUDE_CODE_USE_BEDROCK"); // a provider switch is kept, as a task keeps it
      const claude = argv()!;
      expect(pidAlive(claude.pid)).toBe(true);
      await w.sessions.closeForTask("t1", DONE);
      await waitUntil(() => !pidAlive(claude.pid), 10_000, "claude to leave");
    } finally {
      putBack("CLAUDE_CODE_CHILD_SESSION", before.child);
      putBack("CLAUDE_CODE_USE_BEDROCK", before.bedrock);
    }
  }, 60_000);

  test("its claude is killed: a read is answered by a new child", async () => {
    const { w, argv } = real("real-2");
    const s = await w.sessions.accountChild("real-2");
    await s.call("status");
    const { pid } = argv()!;
    // The stub this test's own child started, its pid read from the stub's log: ended through the verified path (CLAUDE.md), at
    // once (`termWaitMs` 0), as a claude that is killed.
    const id = await readProcIdRetry(pid);
    if (id === null || id === "lookup-failed") throw new Error("the stub's process could not be looked at");
    expect(await endVerified(id, { alone: true, termWaitMs: 0, unverifiedWaitMs: 1_000 })).toMatchObject({ kind: "ended" });
    await waitUntil(() => !pidAlive(pid), 10_000, "claude to be gone");
    expect(Array.isArray(await s.call("status"))).toBe(true);
    await w.sessions.close(s);
  }, 60_000);
});

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});
