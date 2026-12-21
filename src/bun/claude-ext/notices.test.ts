/** notices.ts (docs/plans/claude-mcp-plugins-parity.md §3.12, §7.5, §11.2 E6): every row of the notice table and every field of the overview. */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CapabilitiesResult, CensusRecord, McpConnectionStatus, McpStatusRow, ParkedAsk, RestartReason } from "../../shared/claude-ext.ts";
import { PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { AppEvent, Harness, Task } from "../../shared/types.ts";
import type { ClaudeSeenServer } from "../db-core/ops/claude-ext.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { NoticesDeps, NoticesService } from "./notices.ts";
import type { ClassifiedEntry, ClaudeExtOp, ExtSession } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-notices-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");

const { FIRST_LOOK_MS, makeNotices } = await import("./notices.ts");
const { makeCensus } = await import("./census.ts");
const { ExtError } = await import("./types.ts");
const { subscribeAppEvents } = await import("../quit-guard.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (ok()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`never happened: ${what}`);
}

const row = (name: string, status: McpConnectionStatus, scope = "user"): McpStatusRow => ({ name, status, scope });
const entry = (name: string, state: ClassifiedEntry["state"], o: { folder?: string; entry?: unknown; fileKey?: null } = {}): ClassifiedEntry => ({
  folder: o.folder ?? "/work/t", fileKey: o.fileKey === null ? null : (o.folder ?? "/repo"), name, entry: o.entry ?? { command: name }, fingerprint: `fp-${name}`, state,
});

class FakeSession implements ExtSession {
  readonly cwd = "/work/t";
  rows: McpStatusRow[] = [];
  caps = {
    ops: {} as CapabilitiesResult["ops"],
    claudeVersion: "2.1.350",
    launch: { disabledMcpjsonServers: [] as string[], deniedMcpServers: [], strict: false } as CapabilitiesResult["launch"],
    dynamic: [] as CapabilitiesResult["dynamic"],
    held: [] as string[],
    hold: null,
  };
  fail = new Map<ClaudeExtOp, Error>();
  calls: ClaudeExtOp[] = [];
  gate: Promise<void> | null = null;

  constructor(
    readonly taskId: string | undefined = "t",
    readonly kind: "live" | "child" = "live",
    readonly harnessId = "acc",
    readonly repoKey: string | null = "/repo",
    readonly repoUnknown = false,
  ) {}

  async call<T>(op: ClaudeExtOp): Promise<T> {
    this.calls.push(op);
    const answer = op === "status" ? this.rows : this.caps;
    if (op === "status") await this.gate;
    const error = this.fail.get(op);
    if (error) throw error;
    if (op !== "status" && op !== "capabilities") throw new Error(`not asked by notices: ${op}`);
    return structuredClone(answer) as T;
  }
}

/** Everything notices.ts depends on, each part changeable while a test runs. */
function world() {
  const w = {
    session: new FakeSession() as FakeSession | null,
    chain: [] as ClassifiedEntry[] | "unknown" | Error,
    chainReads: 0,
    /** The third argument of every `chainFor`. */
    chainAsked: [] as unknown[],
    chainGate: null as Promise<void> | null,
    seen: [] as (ClaudeSeenServer & { harnessId: string })[],
    seenFails: false,
    marks: [] as [string, string, string[]][],
    census: null as CensusRecord | null,
    duplicate: false,
    duplicateFails: false,
    liveNotes: 0,
    forgotten: [] as string[],
    asks: [] as ParkedAsk[],
    waiting: 0,
    switchedOff: false,
    events: [] as AppEvent[],
    now: 1_000_000,
    timers: [] as { fn: () => void; ms: number; cancelled: boolean }[],
    /** Fires the timers that are due, as a clock would. */
    advance(ms: number): void {
      w.now += ms;
      for (const t of w.timers.splice(0)) if (!t.cancelled) t.fn();
    },
    n: undefined as unknown as NoticesService,
    note: (rows: McpStatusRow[]) => {
      w.session!.rows = rows;
      return w.n.noteStatus(w.session!, rows);
    },
    view: () => w.n.overview("t"),
  };
  const deps: NoticesDeps = {
    sessions: { live: () => (w.session?.kind === "live" ? [w.session] : []) },
    approvals: {
      chainFor: async (cwd, _harness, o) => {
        expect(cwd).toBe("/work/t");
        w.chainAsked.push(o);
        w.chainReads++;
        await w.chainGate;
        if (w.chain instanceof Error) throw w.chain;
        return w.chain;
      },
    },
    census: {
      stored: async () => w.census,
      noteLiveStatus: async () => {
        w.liveNotes++;
        if (w.duplicateFails) throw new Error("no plugins folder");
        return w.duplicate;
      },
      forgetSession: (taskId) => void w.forgotten.push(taskId),
    },
    driver: { parkedAsksOf: (taskId) => (taskId === "t" ? w.asks : []) },
    seen: {
      seen: async (harnessId) => {
        if (w.seenFails) throw new Error("database is restarting");
        return w.seen.filter((s) => s.harnessId === harnessId);
      },
      markSeen: async (harnessId, scopeKey, names, at) => {
        w.marks.push([harnessId, scopeKey, names]);
        for (const serverName of names) w.seen.push({ harnessId, scopeKey, serverName, lastConnectedAt: at });
      },
    },
    getTask: async (id) => (id === "gone" ? null : ({ id, agent: id === "codex-task" ? "codex" : "acc" }) as Task),
    getHarness: async (id) => ({ id, kind: id === "codex" ? "codex" : "claude-code" }) as Harness,
    waitingChanges: () => w.waiting,
    holdSwitchedOff: () => w.switchedOff,
    broadcast: (e) => void w.events.push(e),
    now: () => w.now,
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      w.timers.push(t);
      return () => void (t.cancelled = true);
    },
  };
  w.n = makeNotices(deps);
  return w;
}
type World = ReturnType<typeof world>;
const seenBefore = (w: World, serverName: string, scopeKey = "/repo"): void =>
  void w.seen.push({ harnessId: "acc", serverName, scopeKey, lastConnectedAt: 1 });

const QUIET_OVERVIEW = {
  session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0,
  restart: null, strict: null, holdOff: false, violations: [],
};

describe("the notice table (§7.5)", () => {
  const ROWS: { name: string; status: McpConnectionStatus; seen: "yes" | "no" | "lookup failed"; early?: boolean; attention?: "failed" | "needs-auth"; quiet?: number }[] = [
    { name: "connected", status: "connected", seen: "yes" },
    { name: "needs-auth, connected before", status: "needs-auth", seen: "yes", attention: "needs-auth" },
    { name: "needs-auth, never connected", status: "needs-auth", seen: "no", quiet: 1 },
    { name: "needs-auth, lookup failed", status: "needs-auth", seen: "lookup failed", quiet: 1 },
    { name: "failed, connected before", status: "failed", seen: "yes", attention: "failed" },
    { name: "failed, never connected", status: "failed", seen: "no", quiet: 1 },
    { name: "failed, lookup failed", status: "failed", seen: "lookup failed", quiet: 1 },
    { name: "pending within 5 s of the launch", status: "pending", seen: "yes", early: true },
    { name: "pending later", status: "pending", seen: "yes", quiet: 1 },
    { name: "disabled", status: "disabled", seen: "yes" },
  ];
  for (const r of ROWS) {
    test(r.name, async () => {
      const w = world();
      if (r.seen !== "no") seenBefore(w, "srv");
      w.seenFails = r.seen === "lookup failed";
      w.n.sessionLaunched("t");
      w.now += r.early ? FIRST_LOOK_MS - 1 : FIRST_LOOK_MS;
      await w.note([row("srv", r.status)]);
      const o = await w.view();
      expect(o.attention).toEqual(r.attention ? [{ name: "srv", status: r.attention }] : []);
      expect(o.quiet).toBe(r.quiet ?? 0);
    });
  }

  test("a server of one repository that failed in another is no alarm there; the user's own one is", async () => {
    const w = world();
    for (const name of ["mine", "theirs", "ours"]) seenBefore(w, name, "/another");
    await w.note([row("mine", "failed", "user"), row("theirs", "failed", "project"), row("ours", "failed", "local")]);
    const o = await w.view();
    expect(o.attention).toEqual([{ name: "mine", status: "failed" }]);
    expect(o.quiet).toBe(2);
  });

  test("held servers nobody decided on are listed as the file has them, changed ones too, rejected ones not", async () => {
    const w = world();
    const secret = { command: "run", env: { TOKEN: "in-the-file" } };
    w.chain = [
      entry("fresh", "pending-new", { entry: secret }),
      entry("edited", "pending-changed", { entry: { command: "x", args: ["${HOME}"] } }),
      entry("no", "rejected"),
      entry("yes", "approved"),
    ];
    expect((await w.view()).pending).toEqual([
      { name: "fresh", folder: "/work/t", entry: secret, fingerprint: "fp-fresh", state: "new", liveConnect: true },
      { name: "edited", folder: "/work/t", entry: { command: "x", args: ["${HOME}"] }, fingerprint: "fp-edited", state: "changed", liveConnect: false },
    ]);
  });

  test("a connector hidden for a plugin is no notice; a plugin server dropped for an unknown connector counts as quiet", async () => {
    const w = world();
    w.census = {
      checkedAt: 1, connectors: ["Docs"], hidden: [{ connector: "Docs", plugin: "docs", server: "plugin:docs:api", picked: false }],
      unidentified: [{ plugin: "lost", server: "plugin:lost:api" }, { plugin: "back", server: "plugin:back:api" }],
    };
    expect((await w.view()).quiet).toBe(0); // nothing read yet
    await w.note([row("plugin:back:api", "connected", "dynamic")]);
    const o = await w.view();
    expect(o.quiet).toBe(1);
    expect(o.attention).toEqual([]);
  });

  test("no restart is offered for a duplicate while the hold is switched off: it would come back", async () => {
    const w = world();
    w.duplicate = true;
    w.switchedOff = true;
    await w.note([row("Docs", "connected", "claudeai")]);
    expect((await w.view()).restart).toBeNull();
  });

  test("a duplicate found on a live session offers a restart and no warning", async () => {
    const w = world();
    w.duplicate = true;
    await w.note([row("Docs", "connected", "claudeai")]);
    expect(await w.view()).toEqual({ ...QUIET_OVERVIEW, restart: "duplicate-found" } as never);
  });

  test("parked requests and waiting changes are listed", async () => {
    const w = world();
    w.asks = [{ id: "a1", server: "srv", url: "https://sign.invalid/x" }];
    w.waiting = 2;
    expect(await w.view()).toMatchObject({ asks: w.asks, waitingChanges: 2 });
  });

  for (const reason of ["unreadable", "claude-too-old", "error"] as const) {
    test(`a strict launch says why: ${reason}, and approving there cannot connect at once`, async () => {
      const w = world();
      w.session!.caps.launch = { disabledMcpjsonServers: [], deniedMcpServers: [], strict: true, reason };
      w.chain = [entry("fresh", "pending-new")];
      const o = await w.view();
      expect(o.strict).toBe(reason);
      expect(o.pending.map((p) => p.liveConnect)).toEqual([false]);
    });
  }

  for (const reason of [undefined, "switched-off"] as const) {
    test(`a launch the account's own arguments made strict (${reason ?? "no reason"}): no notice, no restart to load, and approving cannot connect at once`, async () => {
      const w = world();
      w.session!.caps.launch = { disabledMcpjsonServers: [], deniedMcpServers: [], strict: true, ...(reason ? { reason } : {}) };
      w.session!.caps.held = ["srv"];
      w.chain = [entry("fresh", "pending-new"), entry("srv", "approved", { entry: "not a definition" })];
      await w.note([]);
      const o = await w.view();
      expect([o.strict, o.restart, o.holdOff]).toEqual([null, null, reason === "switched-off"]);
      expect(o.pending.map((p) => [p.name, p.liveConnect])).toEqual(reason === "switched-off" ? [] : [["fresh", false]]);
    });
  }

  test("a host of an older build cannot answer: only that is said", async () => {
    const w = world();
    w.chain = [entry("fresh", "pending-new")];
    w.session!.fail.set("capabilities", new ExtError("ext-unsupported", "older"));
    expect(await w.view()).toEqual({ ...QUIET_OVERVIEW, supported: false } as never);
  });

  test("nothing read and no live session: nothing, and nothing is started or read to find out", async () => {
    const w = world();
    w.session = null;
    w.chain = new Error("the folder must not be read");
    expect(await w.view()).toEqual({ ...QUIET_OVERVIEW, session: "none" } as never);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the overview (§3.12)", () => {
  test("a session with nothing to say", async () => {
    const w = world();
    await w.note([row("srv", "connected")]);
    expect(await w.view()).toEqual(QUIET_OVERVIEW as never);
  });

  test("the kill switch: from the host for a live session, from here without one", async () => {
    const w = world();
    w.chain = [entry("fresh", "pending-new")];
    w.switchedOff = true; // switched off since: this session was launched with the hold
    expect(await w.view()).toMatchObject({ holdOff: false, pending: [{ name: "fresh" }] });
    w.session!.caps.launch.reason = "switched-off";
    w.switchedOff = false;
    expect(await w.view()).toMatchObject({ holdOff: true, pending: [], strict: null });
    w.session = null;
    expect((await w.view()).holdOff).toBe(false);
    w.switchedOff = true;
    expect((await w.view()).holdOff).toBe(true);
  });

  test("an unknown task and a task of another agent are refused", async () => {
    const w = world();
    await expect(w.n.overview("gone")).rejects.toMatchObject({ code: "not-found" });
    await expect(w.n.overview("codex-task")).rejects.toMatchObject({ code: "invalid" });
  });

  test("the project servers may come from a read a few seconds old", async () => {
    const w = world();
    await w.view();
    expect(w.chainAsked).toEqual([{ recentMs: 5_000, taskId: "t" }]);
  });

  test("a folder that cannot be read for a moment does not take a pending server away", async () => {
    const w = world();
    w.chain = [entry("fresh", "pending-new")];
    expect((await w.view()).pending).toHaveLength(1);
    for (const broken of ["unknown", new Error("boom")] as const) {
      w.chain = broken;
      expect((await w.view()).pending).toHaveLength(1);
    }
    w.chain = [];
    expect((await w.view()).pending).toEqual([]);
  });

  test("while git cannot say the repository, no server the user approved turns into one that waits for an answer", async () => {
    const w = world();
    w.chain = [entry("docs", "approved")];
    expect((await w.view()).pending).toEqual([]);
    w.chain = [entry("docs", "pending-new", { fileKey: null })];
    expect((await w.view()).pending).toEqual([]);
  });

  test("a host that does not answer once keeps what it said before", async () => {
    const w = world();
    w.session!.caps.launch = { disabledMcpjsonServers: [], deniedMcpServers: [], strict: true, reason: "unreadable" };
    await w.view();
    w.session!.fail.set("capabilities", new ExtError("ext-not-confirmed", "no answer"));
    expect(await w.view()).toMatchObject({ supported: true, strict: "unreadable" });
  });

  test("a session that ended leaves its servers' notices and takes the ones about itself", async () => {
    const w = world();
    seenBefore(w, "srv");
    w.waiting = 1;
    w.chain = [entry("fresh", "pending-new")];
    await w.note([row("srv", "failed")]);
    w.n.setRestart("t", "signed-in");
    w.session = null;
    expect(await w.view()).toEqual({
      ...QUIET_OVERVIEW, session: "none", attention: [{ name: "srv", status: "failed" }],
      pending: [{ name: "fresh", folder: "/work/t", entry: { command: "fresh" }, fingerprint: "fp-fresh", state: "new", liveConnect: true }],
    } as never);
  });
});

describe("why a restart is offered", () => {
  const restartWith = async (set: (w: World) => void, rows: McpStatusRow[] = []): Promise<RestartReason | null> => {
    const w = world();
    set(w);
    await w.note(rows);
    return (await w.view()).restart;
  };

  for (const state of ["rejected", "pending-changed", "pending-new"] as const) {
    test(`a ${state} server that still runs as a project server: stale-server`, async () => {
      const set = (w: World) => void (w.chain = [entry("srv", state)]);
      expect(await restartWith(set, [row("srv", "connected", "project")])).toBe("stale-server");
      expect(await restartWith(set, [row("srv", "disabled", "project")])).toBeNull(); // it does not run
      expect(await restartWith(set, [row("srv", "connected", "user")])).toBeNull(); // the user's own of that name
      expect(await restartWith(set, [row("srv", "connected", "dynamic")])).toBeNull(); // the approved copy
      expect(await restartWith(set)).toBeNull();
    });
  }

  test("an approved server that cannot join a running session: load-approved", async () => {
    const expands = { command: "run", args: ["${TOKEN}"] };
    const held = (w: World) => void (w.session!.caps.held = ["srv"]);
    expect(await restartWith((w) => (held(w), (w.chain = [entry("srv", "approved", { entry: expands })])))).toBe("load-approved");
    const twice = (second: ClassifiedEntry["state"]) => [entry("srv", "approved"), entry("srv", second, { folder: "/work" })];
    expect(await restartWith((w) => (held(w), (w.chain = twice("approved"))))).toBe("load-approved");
    // The next launch would hold it again.
    expect(await restartWith((w) => (held(w), (w.chain = twice("pending-new"))))).toBeNull();
    // It connects live, or is loaded.
    expect(await restartWith((w) => (held(w), (w.chain = [entry("srv", "approved")])))).toBeNull();
    expect(await restartWith((w) => (held(w), (w.chain = [entry("srv", "approved", { entry: expands })])), [row("srv", "failed", "project")])).toBeNull();
    // Never held and never shown as pending: Claude left it out by itself, and would again.
    expect(await restartWith((w) => void (w.chain = [entry("srv", "approved", { entry: expands })]))).toBeNull();
  });

  for (const c of [
    { name: "uses a variable", files: (state: ClassifiedEntry["state"]) => [entry("srv", state, { entry: { command: "run", args: ["${TOKEN}"] } })] },
    { name: "is defined twice", files: (state: ClassifiedEntry["state"]) => [entry("srv", state), entry("srv", state, { folder: "/work" })] },
  ]) {
    test(`a server that ${c.name}, added while the session ran and then approved: load-approved, until the next launch`, async () => {
      const w = world();
      await w.note([]);
      w.chain = c.files("pending-new");
      const asked = await w.view();
      expect(asked.restart).toBeNull();
      expect(new Set(asked.pending.map((p) => p.name))).toEqual(new Set(["srv"]));
      w.chain = c.files("approved");
      expect(await w.view()).toMatchObject({ restart: "load-approved", pending: [] });
      // Taken out of the file again, or refused after all: a restart brings nothing.
      w.chain = [];
      expect((await w.view()).restart).toBeNull();
      w.chain = c.files("rejected");
      expect((await w.view()).restart).toBeNull();
      // The new process read it. If it is still not there, Claude left it out.
      w.chain = c.files("approved");
      w.n.sessionLaunched("t");
      await w.note([]);
      expect((await w.view()).restart).toBeNull();
    });
  }

  test("a sign-in to the account: signed-in until the next launch, before any other reason, so the account still offers the restart", async () => {
    const w = world();
    w.n.setRestart("t", "signed-in");
    expect((await w.view()).restart).toBe("signed-in");
    w.chain = [entry("srv", "rejected")];
    w.duplicate = true;
    await w.note([row("srv", "connected", "project"), row("Docs", "connected", "claudeai")]);
    expect((await w.view()).restart).toBe("signed-in");
    w.n.sessionLaunched("t");
    await w.note([row("srv", "connected", "project")]);
    expect((await w.view()).restart).toBe("stale-server");
    w.chain = [];
    w.n.sessionLaunched("t");
    expect((await w.view()).restart).toBeNull();
  });

  test("a duplicate's restart goes when a status read no longer finds one: the connector gone, or the plugin's server running", async () => {
    const w = world();
    w.duplicate = true;
    await w.note([row("Docs", "connected", "claudeai")]);
    expect((await w.view()).restart).toBe("duplicate-found");
    w.duplicate = false;
    await w.note([]);
    expect((await w.view()).restart).toBeNull();
    // A check that fails says nothing either way.
    w.duplicate = true;
    await w.note([row("Docs", "connected", "claudeai")]);
    w.duplicateFails = true;
    await w.note([row("Docs", "connected", "claudeai")]);
    expect((await w.view()).restart).toBe("duplicate-found");
  });

  test("a connector picked or taken back on the account: a session that offers a restart for a duplicate reads its status again", async () => {
    const w = world();
    w.duplicate = true;
    await w.note([row("Docs", "connected", "claudeai")]);
    w.session!.calls.length = 0;
    w.duplicate = false;
    w.n.changed("acc");
    await until("the status is read again", () => w.session!.calls.includes("status"));
    await until("the restart is no longer offered", () => w.events.some((e) => "taskId" in e && e.taskId === "t"));
    expect((await w.view()).restart).toBeNull();
    // Nothing is read for a session with nothing to take back.
    w.session!.calls.length = 0;
    w.n.changed("acc");
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.session!.calls).toEqual([]);
  });

  test("a duplicate is each running session's own matter: a second one hears of it, and the first one after a core restart", async () => {
    const url = "https://docs.invalid/mcp";
    const connector: McpStatusRow = { ...row("Docs", "connected", "claudeai"), config: { type: "http", url } };
    const pluginRow: McpStatusRow = { ...row("plugin:docs:api", "connected", "dynamic"), config: { type: "http", url } };
    const saved = new Map<string, string>();
    /** A core over the same stored record, with the real census. */
    const core = (live: FakeSession[], installed = () => true) => {
      const harness = async (id: string) => ({ id, kind: "claude-code" }) as Harness;
      const census = makeCensus({
        config: { readPluginServersOnDisk: async () => (installed() ? [{ plugin: "docs", server: "plugin:docs:api", url }] : []) },
        getHarness: harness,
        preferences: { get: async (k) => saved.get(k) ?? null, set: async (k, v) => void saved.set(k, v) },
        sessions: () => { throw new Error("no check is run here"); },
      });
      return makeNotices({
        sessions: { live: () => live }, approvals: { chainFor: async () => [] }, census,
        driver: { parkedAsksOf: () => [] }, seen: { seen: async () => [], markSeen: async () => {} }, getTask: async () => null, getHarness: harness,
        waitingChanges: () => 0, holdSwitchedOff: () => false, broadcast: () => {}, schedule: () => () => {},
      });
    };
    const one = new FakeSession("one");
    const two = new FakeSession("two");
    const n = core([one, two]);
    await n.noteStatus(one, [connector]);
    expect((await n.overview("one")).restart).toBe("duplicate-found");
    expect((await n.overview("two")).restart).toBeNull(); // not looked at yet
    const record = [...saved.values()];
    expect(record).toHaveLength(1);
    await n.noteStatus(two, [connector]);
    expect((await n.overview("two")).restart).toBe("duplicate-found");

    const restarted = core([one, two]);
    await restarted.noteStatus(one, [connector]);
    expect((await restarted.overview("one")).restart).toBe("duplicate-found");
    expect([...saved.values()]).toEqual(record); // it was known all along

    // The next process hides the connector, so the plugin's server is there.
    restarted.sessionLaunched("one");
    await restarted.noteStatus(one, [pluginRow]);
    expect((await restarted.overview("one")).restart).toBeNull();

    // A plugin installed in a terminal: the next process drops its server, so it shows the same servers as the one before.
    let installed = false;
    const later = core([one], () => installed);
    await later.noteStatus(one, [connector]);
    expect((await later.overview("one")).restart).toBeNull();
    installed = true;
    later.sessionLaunched("one");
    await later.noteStatus(one, [connector]);
    expect((await later.overview("one")).restart).toBe("duplicate-found");
  });

  test("setting none clears what was set", async () => {
    const w = world();
    w.n.setRestart("t", "signed-in");
    w.n.setRestart("t", null);
    expect((await w.view()).restart).toBeNull();
  });
});

describe("noteStatus", () => {
  test("records connected servers under the session's repository, once while they stay the same", async () => {
    const w = world();
    const rows = [row("b", "connected"), row("a", "connected"), row("down", "failed")];
    await w.note(rows);
    await w.note(rows);
    expect(w.marks).toEqual([["acc", "/repo", ["a", "b"]]]);
    await w.note([...rows, row("c", "connected")]);
    expect(w.marks).toHaveLength(2);
  });

  test("while git cannot say the repository, only the servers that belong to none are recorded", async () => {
    const w = world();
    w.session = new FakeSession("t", "live", "acc", null, true);
    await w.note([row("docs", "connected", "project"), row("mine", "connected", "local"), row("everywhere", "connected", "user")]);
    expect(w.marks).toEqual([["acc", "", ["everywhere"]]]);
  });

  test("an account that was removed and made again is recorded again; another one is not", async () => {
    const w = world();
    const kept = new FakeSession(undefined, "child", "other", null);
    await w.note([row("a", "connected")]);
    await w.n.noteStatus(kept, [row("b", "connected")]);
    w.n.forgetHarness("acc");
    await w.note([row("a", "connected")]);
    await w.n.noteStatus(kept, [row("b", "connected")]);
    expect(w.marks).toEqual([["acc", "/repo", ["a"]], ["other", "", ["b"]], ["acc", "/repo", ["a"]]]);
  });

  test("an account's helper session, with no task and no repository, records too and reports nothing", async () => {
    const w = world();
    await w.n.noteStatus(new FakeSession(undefined, "child", "acc", null), [row("a", "connected")]);
    expect(w.marks).toEqual([["acc", "", ["a"]]]);
    expect(w.liveNotes).toBe(0);
  });

  test("a held server that started is a violation, by the launch list only and not when switched off", async () => {
    const w = world();
    w.session!.caps.launch.disabledMcpjsonServers = ["held", "held-off", "other-scope"];
    // Held after the launch, and let go of on purpose since.
    w.session!.caps.held = ["held", "held-off", "other-scope", "lifted"];
    await w.note([
      row("held", "connected", "project"), row("held-off", "disabled", "project"), row("other-scope", "connected", "user"), row("lifted", "connected", "project"),
    ]);
    expect((await w.view()).violations).toEqual(["held"]);
    // It did start, also when it has been switched off since.
    await w.note([row("held", "disabled", "project")]);
    expect((await w.view()).violations).toEqual(["held"]);
    w.n.sessionLaunched("t");
    expect((await w.view()).violations).toEqual([]);
  });

  test("asks the census about live sessions only, and one part that fails leaves the others", async () => {
    const w = world();
    w.duplicateFails = true;
    w.seenFails = true;
    await w.note([row("a", "connected"), row("down", "failed")]);
    expect(w.liveNotes).toBe(1);
    expect(w.marks).toHaveLength(1);
    expect((await w.view()).quiet).toBe(1);
  });

  test("a helper session speaks for the task only while the task's own is not running", async () => {
    const w = world();
    seenBefore(w, "srv");
    const child = new FakeSession("t", "child");
    await w.note([row("srv", "connected")]);
    await w.n.noteStatus(child, [row("srv", "failed")]);
    expect((await w.view()).attention).toEqual([]);
    w.session = null;
    await w.n.noteStatus(child, [row("srv", "failed")]);
    expect((await w.view()).attention).toHaveLength(1);
  });

  test("a pipeline step's own server is neither recorded nor reported; a user's server of that name is", async () => {
    const w = world();
    seenBefore(w, PIPELINE_MCP_SERVER_NAME);
    await w.note([row(PIPELINE_MCP_SERVER_NAME, "connected", "dynamic"), row("a", "connected")]);
    expect(w.marks).toEqual([["acc", "/repo", ["a"]]]);
    await w.note([row(PIPELINE_MCP_SERVER_NAME, "failed", "dynamic")]);
    expect(await w.view()).toMatchObject({ attention: [], quiet: 0 });
    await w.note([row(PIPELINE_MCP_SERVER_NAME, "failed", "user")]);
    expect((await w.view()).attention).toEqual([{ name: PIPELINE_MCP_SERVER_NAME, status: "failed" }]);
  });
});

describe("the app event", () => {
  const EVENT = { type: "claude_ext_changed", harnessId: "acc", taskId: "t" } as const;

  test("goes out when the task's overview changed, and only then", async () => {
    const w = world();
    seenBefore(w, "srv");
    await w.note([row("srv", "connected")]);
    await until("the first", () => w.events.length === 1);
    expect(w.events[0]).toEqual(EVENT);
    await w.note([row("srv", "connected")]); // the same again
    await w.note([row("srv", "failed")]); // stopped working
    await until("the second", () => w.events.length === 2);
    await w.note([row("srv", "failed")]);
    await w.note([row("srv", "connected")]); // fixed
    await until("the third", () => w.events.length === 3);
    expect((await w.view()).attention).toEqual([]);
    expect(w.events).toEqual([EVENT, EVENT, EVENT]);
  });

  test("reading the overview is not telling: the change is still sent", async () => {
    const w = world();
    w.n.changed("acc", "t");
    await until("the first", () => w.events.length === 1);
    w.waiting = 1;
    expect((await w.view()).waitingChanges).toBe(1);
    w.n.changed("acc", "t");
    await until("the second", () => w.events.length === 2);
  });

  test("a change that arrives while the overview is being worked out is sent too", async () => {
    const w = world();
    const gate = Promise.withResolvers<void>();
    w.chainGate = gate.promise;
    w.n.changed("acc", "t");
    await until("the first comparison is under way", () => w.chainReads === 1);
    w.asks = [{ id: "a1", server: "srv" }]; // after the first one read the requests
    w.n.changed("acc", "t");
    gate.resolve();
    await until("both are sent", () => w.events.length === 2);
  });

  test("for an account with no task it is always sent: what changed there is in no overview", async () => {
    const w = world();
    await w.note([row("srv", "connected")]);
    await until("the task's", () => w.events.length === 1);
    w.n.changed("acc");
    w.n.changed("acc");
    expect(w.events.slice(1)).toEqual([{ type: "claude_ext_changed", harnessId: "acc" }, { type: "claude_ext_changed", harnessId: "acc" }]);
  });

  test("is an app event, never a global one, which a paired phone receives", async () => {
    const source = readFileSync(path.join(import.meta.dir, "notices.ts"), "utf8");
    expect(source).toContain("broadcastAppEvent"); // the control: the right file was read
    expect(source).not.toContain("publishGlobalEvent");

    const got: AppEvent[] = [];
    const stop = subscribeAppEvents((e) => void got.push(e));
    try {
      const none = async (): Promise<null> => null;
      makeNotices({
        sessions: { live: () => [] }, approvals: { chainFor: async () => [] }, census: { stored: none, noteLiveStatus: async () => false, forgetSession: () => {} },
        driver: { parkedAsksOf: () => [] }, seen: { seen: async () => [], markSeen: async () => {} }, getTask: none, getHarness: none,
        waitingChanges: () => 0, holdSwitchedOff: () => false,
      }).changed("acc");
    } finally {
      stop();
    }
    expect(got).toEqual([{ type: "claude_ext_changed", harnessId: "acc" }]);
  });
});

describe("the look after a launch", () => {
  test("one status read, five seconds later", async () => {
    const w = world();
    seenBefore(w, "srv");
    w.session!.rows = [row("srv", "failed")];
    w.n.sessionLaunched("t");
    expect(w.timers.map((t) => t.ms)).toEqual([FIRST_LOOK_MS]);
    expect(FIRST_LOOK_MS).toBe(5_000);
    expect(w.session!.calls).toEqual([]);
    w.advance(FIRST_LOOK_MS);
    await until("the app is told", () => w.events.length === 1);
    expect(w.session!.calls.filter((c) => c === "status")).toHaveLength(1);
    expect((await w.view()).attention).toEqual([{ name: "srv", status: "failed" }]);
    expect(w.timers).toEqual([]);
  });

  test("none when the session ended, and one only when it was launched twice", async () => {
    const w = world();
    const session = w.session!;
    w.n.sessionLaunched("t");
    w.session = null;
    w.advance(FIRST_LOOK_MS);
    w.session = session;
    w.n.sessionLaunched("t");
    w.n.sessionLaunched("t");
    w.advance(FIRST_LOOK_MS);
    await until("the second launch is looked at", () => w.events.length === 1);
    expect(session.calls.filter((c) => c === "status")).toHaveLength(1);
  });

  test("none for a task that is gone", async () => {
    const w = world();
    w.n.sessionLaunched("t");
    w.n.forgetTask("t");
    expect(w.forgotten).toEqual(["t", "t"]);
    w.advance(FIRST_LOOK_MS);
    w.n.changed("acc");
    expect(w.events).toHaveLength(1);
    expect(w.session!.calls).toEqual([]);
  });

  test("an answer about the process before a relaunch is dropped", async () => {
    const w = world();
    seenBefore(w, "srv");
    const gate = Promise.withResolvers<void>();
    w.session!.gate = gate.promise;
    w.session!.rows = [row("srv", "failed")];
    const old = w.n.refresh("t");
    await until("the read is under way", () => w.session!.calls.includes("status"));
    w.n.sessionLaunched("t");
    gate.resolve();
    await old;
    expect((await w.view()).attention).toEqual([]);
  });

  test("an answer that comes after the one of a later read is dropped, and the app is still told (review 9, S13)", async () => {
    const w = world();
    seenBefore(w, "srv");
    const late = async (newer: () => Promise<void>): Promise<void> => {
      const gate = Promise.withResolvers<void>();
      w.session!.calls.length = 0;
      w.session!.gate = gate.promise;
      w.session!.rows = [row("srv", "failed")];
      const old = w.n.refresh("t");
      await until("the first read is under way", () => w.session!.calls.includes("status"));
      w.session!.gate = null;
      w.session!.rows = [row("srv", "connected")];
      await newer();
      gate.resolve();
      await old;
      expect((await w.view()).attention).toEqual([]);
    };
    await late(() => w.n.refresh("t"));
    // One that a reconnect or a reload brought is as new.
    await late(() => w.note([row("srv", "connected")]));
    // The next read counts again.
    w.session!.rows = [row("srv", "failed")];
    await w.n.refresh("t");
    expect((await w.view()).attention).toEqual([{ name: "srv", status: "failed" }]);
  });

  test("the first look after a launch that fails is logged, not left to end the core", async () => {
    const w = world();
    w.session!.rows = {} as never;
    w.n.sessionLaunched("t");
    w.advance(FIRST_LOOK_MS);
    await until("it is logged", () => warn.mock.calls.some((said: unknown[]) => String(said[0]).includes("could not read a session's status")));
  });

  test("a session that does not answer the status still has its overview compared", async () => {
    const w = world();
    w.session!.fail.set("status", new ExtError("ext-unsupported", "older"));
    w.session!.fail.set("capabilities", new ExtError("ext-unsupported", "older"));
    await w.n.refresh("t");
    await until("the app is told", () => w.events.length === 1);
    expect((await w.view()).supported).toBe(false);
  });
});
