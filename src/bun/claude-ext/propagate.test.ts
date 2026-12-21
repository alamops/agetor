/**
 * propagate.ts (docs/plans/claude-mcp-plugins-parity.md §3.11, §7.2, §11.2 E9). The sessions are fakes that keep to the facts:
 * a reload applies nothing while it is held for its cost (F10), keeps a connected server on its old definition (F9), and one
 * session's switch or sign-in does not reach another (F12).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtStackView, McpStatusRow } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { discoveryFs } from "../discovery-fs.ts";
import { makePropagate, type Propagate } from "./propagate.ts";
import { changesUnderWay, whileChanging } from "./session.ts";
import { ExtError, type ClaudeExtOp, type ExtChange, type ExtSession } from "./types.ts";

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

/** Waits for a condition; every fake answers within a few turns of the event loop. */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (ok()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`never happened: ${what}`);
}

class FakeSession implements ExtSession {
  readonly cwd: string;
  /** Everything asked of the session, the approval module's calls included, in order. */
  log: string[] = [];
  turnOpen = false;
  /** The next reload would change the tools of a cached conversation. */
  costs = false;
  strict = false;
  /** What `reconcileSession` reports as waiting when the user did not ask. */
  waiting: string[] = [];
  rows: McpStatusRow[] = [];
  /** Errors by step, each thrown once per entry. */
  fail = new Map<string, Error[]>();
  /** A step that waits until the test lets it go on. */
  gates = new Map<string, Promise<void>>();
  /** The arguments of every reload asked for. */
  reloads: unknown[] = [];

  constructor(
    readonly taskId: string | undefined,
    readonly harnessId: string,
    readonly repoKey: string | null = "/repo",
    readonly kind: "live" | "child" = "live",
  ) {
    this.cwd = `/work/${taskId ?? "neutral"}`;
  }

  async step(name: string): Promise<void> {
    this.log.push(name);
    await this.gates.get(name);
    const error = this.fail.get(name)?.shift();
    if (error) throw error;
  }

  async call<T>(op: ClaudeExtOp, args?: unknown): Promise<T> {
    const a = (args ?? {}) as { name?: string; enabled?: boolean; holdOnCacheImpact?: boolean };
    switch (op) {
      case "capabilities":
        return { launch: { strict: this.strict } } as T;
      case "status":
        await this.step("status");
        return this.rows as T;
      case "reload-plugins": {
        this.reloads.push(args);
        await this.step(`reload hold=${a.holdOnCacheImpact}`);
        const held = this.costs && a.holdOnCacheImpact === true;
        if (!held) this.costs = false;
        return {
          held, errorCount: 0, servers: this.rows,
          ...(held ? { cacheImpact: { serversAdded: ["plugin:p:s"], serversRemoved: [], lspToolChange: null } } : {}),
        } as T;
      }
      case "reload-skills":
        await this.step("reload-skills");
        return { count: 1 } as T;
      case "toggle":
        await this.step(`toggle ${a.name} ${a.enabled}`);
        return null as T;
      // What the approvals send: the hold before a reload, and a reconnect.
      case "hold":
        await this.step("guard");
        return null as T;
      case "reconnect":
        await this.step(`reconnect ${a.name}`);
        return null as T;
      default:
        throw new Error(`not asked by propagate: ${op}`);
    }
  }
  /** The log without the reads. */
  get changes(): string[] {
    return this.log.filter((l) => l !== "status");
  }
}

const row = (name: string, status: McpStatusRow["status"], scope = "user"): McpStatusRow => ({ name, status, scope });

interface World {
  sessions: FakeSession[];
  stack: ExtStackView | null;
  /** `changed` calls: `<account>` or `<account>/<task>`. */
  told: string[];
  refreshed: string[];
  closed: ExtSession[];
  /** `staleChildren` calls, with what the sessions had been asked by then. */
  stale: { harnessIds: string[] | null; except: ExtSession | undefined; asked: number }[];
  /** `forgetRecent` calls, with everything asked and told by then. */
  forgot: number[];
  mayEnable: boolean;
  /** Called by `mayEnable` before it answers. */
  onMayEnable?: (s: FakeSession) => void;
  /** Each account's `.claude.json`. */
  accounts: Record<string, unknown>;
  /** Every account there is, for the ones that share a folder. */
  all: () => Promise<Harness[]>;
  now: number;
  p: Propagate;
  deps: Parameters<typeof makePropagate>[0];
  /** A core that started again: a new instance over the same sessions. */
  restart(): void;
}

/** A core whose sessions were all started by it, unless `seen: false`. */
function world(sessions: FakeSession[], o: { stack?: ExtStackView | null; seen?: boolean } = {}): World {
  const w: World = {
    sessions, stack: o.stack ?? null, told: [], refreshed: [], closed: [], stale: [], forgot: [], mayEnable: true, accounts: {}, all: async () => [], now: 1_000_000_000,
    p: undefined as never, deps: undefined as never, restart: () => void (w.p = makePropagate(deps)),
  };
  const deps: Parameters<typeof makePropagate>[0] = {
    sessions: {
      live: (filter) => w.sessions.filter((s) => s.kind === "live" && (!filter?.harnessIds || filter.harnessIds.includes(s.harnessId))),
      turnOpen: (s) => (s as FakeSession).turnOpen,
      close: async (s) => void w.closed.push(s),
      staleChildren: (harnessIds, except) =>
        void w.stale.push({ harnessIds, except, asked: [...w.sessions, except as FakeSession | undefined].reduce((n, s) => n + (s?.log.length ?? 0), 0) }),
    },
    approvals: {
      guardSession: (s) => s.call("hold", { disabledMcpjsonServers: [] }),
      reconcileSession: async (s, { userAsked }) => {
        const f = s as FakeSession;
        if (f.turnOpen) f.log.push("RECONCILE IN A TURN");
        await f.step(`reconcile asked=${userAsked}`);
        if (userAsked) f.waiting = [];
        return { waiting: f.waiting };
      },
      guardedReconnect: async (s, name) => void (await s.call("reconnect", { name })),
      mayEnable: async (s) => (w.onMayEnable?.(s as FakeSession), w.mayEnable),
      forgetRecent: () => void w.forgot.push(w.refreshed.length + w.told.length + w.sessions.reduce((n, s) => n + s.log.length, 0)),
    },
    notices: {
      changed: (harnessId, taskId) => void w.told.push(taskId === undefined ? harnessId : `${harnessId}/${taskId}`),
      refresh: async (taskId) => void w.refreshed.push(taskId),
    },
    getHarness: async (id) => ({ id: id === "claude-code" ? "first" : id, kind: "claude-code" }) as Harness,
    stackView: async (id) => (w.stack?.members.includes(id) ? w.stack : null),
    readAccountJson: async (h) => w.accounts[h.id] ?? null,
    listAccounts: () => w.all(),
    now: () => w.now,
  };
  w.deps = deps;
  w.p = makePropagate(deps);
  if (o.seen !== false) {
    for (const s of sessions) if (s.taskId !== undefined && s.kind === "live") w.p.sessionLaunched(s.taskId);
  }
  return w;
}

const STACK: ExtStackView = { writeAccount: "first", members: ["first", "backup"], mirrorsSettings: true };
const CONFIG: ExtChange = { kind: "config" };
const RELOADED = ["guard", "reload hold=true", "reconcile asked=false"];
/** An account the stack's copy gave the switch off in `/repo`. */
const SWITCHED_OFF = { projects: { "/repo": { disabledMcpServers: ["srv"] } } };

describe("who takes a change (§3.11, §7.2)", () => {
  /** One idle session per place a session can be in; the change is made with no session asking. */
  const places = (): Record<string, FakeSession> => ({
    first: new FakeSession("t-first", "first"),
    backup: new FakeSession("t-backup", "backup"),
    otherRepo: new FakeSession("t-other-repo", "first", "/other"),
    otherAccount: new FakeSession("t-other-account", "elsewhere"),
  });
  /** `stale`: the accounts whose idle helper sessions are dropped; none for a change Claude reads by itself. */
  /** `accounts`: each account's `.claude.json`, as the stack's copy left it before the sessions are told. */
  const ROWS: { name: string; on: string; change: ExtChange; stale?: string[] | null; accounts?: Record<string, unknown>; expected: Record<string, string[]> }[] = [
    { name: "config asked on the first account", on: "first", change: CONFIG, stale: STACK.members, expected: { first: RELOADED, backup: RELOADED, otherRepo: RELOADED } },
    { name: "config asked on a backup", on: "backup", change: CONFIG, stale: STACK.members, expected: { first: RELOADED, backup: RELOADED, otherRepo: RELOADED } },
    { name: "config on an account in no stack", on: "elsewhere", change: CONFIG, stale: ["elsewhere"], expected: { otherAccount: RELOADED } },
    // A backup's own file is never copied: the first account's sessions have nothing new to read.
    { name: "config of a backup's own file, on that account only", on: "backup", change: { kind: "config", own: true }, stale: ["backup"], expected: { backup: RELOADED } },
    { name: "skills, on the whole stack", on: "backup", change: { kind: "skills" }, stale: STACK.members, expected: { first: ["reload-skills"], backup: ["reload-skills"], otherRepo: ["reload-skills"] } },
    { name: "settings: Claude reads them by itself", on: "first", change: { kind: "settings" }, expected: {} },
    { name: "a sign-in, on its own account only", on: "first", change: { kind: "auth", name: "srv" }, stale: ["first"], expected: { first: ["reconnect srv"], otherRepo: ["reconnect srv"] } },
    { name: "a sign-in on a backup is never the first account's", on: "backup", change: { kind: "auth", name: "srv" }, stale: ["backup"], expected: { backup: ["reconnect srv"] } },
    // A change made on a stack is the whole stack's, in the repository it was made for.
    { name: "a switch, on every account of the stack, in its repository only", on: "first", change: { kind: "toggle", name: "srv", enabled: false, key: "/repo" }, accounts: { first: SWITCHED_OFF, backup: SWITCHED_OFF }, stale: STACK.members, expected: { first: ["toggle srv false"], backup: ["toggle srv false"] } },
    { name: "a switch on a backup reaches the first account too", on: "backup", change: { kind: "toggle", name: "srv", enabled: false, key: "/repo" }, accounts: { first: SWITCHED_OFF, backup: SWITCHED_OFF }, stale: STACK.members, expected: { first: ["toggle srv false"], backup: ["toggle srv false"] } },
    { name: "an approval, on every account", on: "first", change: { kind: "approval" }, stale: null, expected: {
      first: ["reconcile asked=false"], backup: ["reconcile asked=false"], otherRepo: ["reconcile asked=false"], otherAccount: ["reconcile asked=false"] } },
  ];
  for (const r of ROWS) {
    test(r.name, async () => {
      const at = places();
      for (const s of Object.values(at)) s.rows = [row("srv", "connected")];
      const w = world(Object.values(at), { stack: STACK });
      Object.assign(w.accounts, r.accounts);
      expect(await w.p.afterChange(r.on, r.change)).toEqual({ waiting: 0, held: false });
      expect(w.stale.map((c) => c.harnessIds)).toEqual(r.stale === undefined ? [] : [r.stale]);
      // Only a config change can be one of the project's files; an approval drops the shared read itself.
      expect(w.forgot).toEqual(r.change.kind === "config" ? [0] : []);
      // The account's own event is sent when every session is done.
      await until("the account is told", () => w.told.includes(r.on));
      for (const [place, s] of Object.entries(at)) expect([place, s.changes]).toEqual([place, r.expected[place] ?? []]);
      expect(w.refreshed.sort()).toEqual(Object.keys(r.expected).map((k) => at[k]!.taskId!).sort());
    });
  }

  for (const { change } of ROWS.filter((r) => r.on === "first" && r.stale !== undefined)) {
    test(`${change.kind}: the other helper sessions are dropped before the one it was made in is asked anything`, async () => {
      for (const acting of [new FakeSession(undefined, "first", null, "child"), new FakeSession("t", "first")]) {
        const w = world([acting]);
        await w.p.afterChange("first", change, acting);
        expect(w.stale).toHaveLength(1);
        expect(w.stale[0]!.except).toBe(acting);
        expect(w.stale[0]!.asked).toBe(0);
      }
    });
  }

  test("a task names the built-in account by its kind: the change still finds its sessions", async () => {
    const s = new FakeSession("t", "first");
    const w = world([s]);
    await w.p.afterChange("claude-code", CONFIG);
    await until("the session reloads", () => s.changes.length === 3);
  });

  test("a switch made outside a repository reaches the sessions of the same folder", async () => {
    const s = new FakeSession("t", "first", null);
    s.rows = [row("srv", "connected")];
    const w = world([s]);
    await w.p.afterChange("first", { kind: "toggle", name: "srv", enabled: false, key: s.cwd });
    await until("it is switched", () => s.changes.includes("toggle srv false"));
  });

  test("accounts that keep their configuration in one folder are told of each other's changes, in a stack or not (review 9, S20)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agetor-propagate-"));
    try {
      const home = (name: string): string => (mkdirSync(path.join(root, name), { recursive: true }), path.join(root, name));
      symlinkSync(home("backup"), path.join(root, "link"));
      const account = (id: string, folder: string, kind = "claude-code"): Harness => ({ id, kind, home: folder }) as Harness;
      const all = [
        account("first", home("first")), account("backup", home("backup")), account("twin", path.join(root, "link")),
        account("elsewhere", home("elsewhere")), account("codex", home("backup"), "codex"),
      ];
      const told = async (on: string, change: ExtChange, list = async () => all): Promise<string[]> => {
        const sessions = ["first", "backup", "twin", "elsewhere", "codex"].map((id) => new FakeSession(`t-${id}`, id));
        for (const s of sessions) s.rows = [row("srv", "connected")];
        const w = world(sessions, { stack: STACK });
        w.all = list;
        w.accounts = { first: SWITCHED_OFF, backup: SWITCHED_OFF, twin: SWITCHED_OFF };
        await w.p.afterChange(on, change);
        await until("told", () => w.told.includes(on));
        await until("every session is done", () => sessions.every((s) => s.changes.length === 0 || w.refreshed.includes(s.taskId!)));
        return sessions.filter((s) => s.changes.length > 0).map((s) => s.harnessId);
      };
      expect(await told("first", CONFIG)).toEqual(["first", "backup", "twin"]);
      expect(await told("twin", CONFIG)).toEqual(["backup", "twin"]);
      expect(await told("backup", { kind: "config", own: true })).toEqual(["backup", "twin"]);
      expect(await told("backup", { kind: "auth", name: "srv" })).toEqual(["backup", "twin"]);
      expect(await told("first", { kind: "toggle", name: "srv", enabled: false, key: "/repo" })).toEqual(["first", "backup", "twin"]);
      expect(await told("elsewhere", CONFIG)).toEqual(["elsewhere"]);
      // The accounts cannot be listed: the change still reaches the stack.
      expect(await told("first", CONFIG, async () => { throw new Error("database is restarting"); })).toEqual(["first", "backup"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("when the stack cannot be read, every session looks, and the change is not lost", async () => {
    const a = new FakeSession("a", "first");
    const b = new FakeSession("b", "backup");
    const w = world([a, b]);
    const p = makePropagate({
      sessions: { live: () => [a, b], turnOpen: () => false, close: async () => {}, staleChildren: (ids) => void w.stale.push({ harnessIds: ids, except: undefined, asked: 0 }) },
      approvals: { guardSession: (s) => (s as FakeSession).step("guard"), reconcileSession: async () => ({ waiting: [] }), guardedReconnect: async () => {}, mayEnable: async () => true, forgetRecent: () => {} },
      notices: { changed: (id) => void w.told.push(id), refresh: async () => {} },
      getHarness: async (id) => ({ id }) as Harness,
      stackView: async () => { throw new Error("database is restarting"); },
      listAccounts: async () => [],
    });
    p.sessionLaunched("a");
    p.sessionLaunched("b");
    await p.afterChange("first", CONFIG);
    await until("told", () => w.told.includes("first"));
    expect([a.changes, b.changes]).toEqual([["guard", "reload hold=true"], ["guard", "reload hold=true"]]);
    expect(w.stale.map((c) => c.harnessIds)).toEqual([null]);
  });
});

describe("when a session takes it", () => {
  test("a busy session keeps its mark and takes it when its turn ends; an idle one takes it now", async () => {
    const idle = new FakeSession("idle", "first");
    const busy = new FakeSession("busy", "first");
    busy.turnOpen = true;
    const w = world([idle, busy]);
    await w.p.afterChange("first", CONFIG);
    await until("the account is told", () => w.told.includes("first"));
    expect(idle.changes).toEqual(RELOADED);
    expect(busy.log).toEqual([]);
    expect(w.p.waitingChanges("busy")).toBe(0); // it needs no choice from the user, only time
    busy.turnOpen = false;
    await w.p.sessionIdle("busy");
    expect(busy.changes).toEqual(RELOADED);
    await w.p.sessionIdle("busy");
    expect(busy.changes).toEqual([...RELOADED, "reconcile asked=false"]); // reloaded once
  });

  for (const change of [CONFIG, { kind: "approval" }, { kind: "skills" }] as ExtChange[]) {
    test(`nothing is sent during a turn, and the asking session hears that ${change.kind} waits for its end`, async () => {
      const s = new FakeSession("t", "first");
      s.turnOpen = true;
      const w = world([s]);
      expect(await w.p.afterChange("first", change, s)).toEqual({ waiting: 1, held: false });
      await w.p.sessionIdle("t");
      expect(s.log).toEqual([]);
      s.turnOpen = false;
      await w.p.sessionIdle("t");
      expect(s.changes.length).toBeGreaterThan(0);
    });
  }

  test("what a session takes at its idle moment is a change under way, so the core does not exit in the middle of it", async () => {
    const s = new FakeSession("t", "first");
    s.turnOpen = true;
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    s.turnOpen = false;
    const gate = Promise.withResolvers<void>();
    s.gates.set("reload hold=true", gate.promise);
    const idle = w.p.sessionIdle("t");
    await until("the reload is sent", () => s.log.includes("reload hold=true"));
    expect(changesUnderWay()).toBe(true);
    gate.resolve();
    await idle;
    expect(changesUnderWay()).toBe(false);
  });

  test("a turn that opens between two steps stops the rest, which is done at the next idle", async () => {
    const s = new FakeSession("t", "first");
    const gate = Promise.withResolvers<void>();
    s.gates.set("reload hold=true", gate.promise);
    const w = world([s]);
    const change = w.p.afterChange("first", CONFIG, s);
    await until("the reload is sent", () => s.log.includes("reload hold=true"));
    s.turnOpen = true;
    gate.resolve();
    await change;
    expect(s.changes).toEqual(["guard", "reload hold=true"]);
    s.turnOpen = false;
    await w.p.sessionIdle("t");
    expect(s.changes.at(-1)).toBe("reconcile asked=false");
  });

  test("a turn that opens after the guard sends no reload; the next idle moment reloads", async () => {
    const s = new FakeSession("t", "first");
    const gate = Promise.withResolvers<void>();
    s.gates.set("guard", gate.promise);
    const w = world([s]);
    const change = w.p.afterChange("first", CONFIG, s);
    await until("the guard is sent", () => s.log.includes("guard"));
    s.turnOpen = true;
    gate.resolve();
    expect(await change).toEqual({ waiting: 1, held: false });
    s.gates.clear();
    expect(s.changes).toEqual(["guard"]);
    s.turnOpen = false;
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["guard", ...RELOADED]);
  });

  test("an edited server whose reconnect meets a turn is reconnected at the next idle moment, with no second reload", async () => {
    const s = new FakeSession("t", "first");
    s.rows = [row("edited", "connected")];
    const gate = Promise.withResolvers<void>();
    s.gates.set("reload hold=true", gate.promise);
    const w = world([s]);
    const change = w.p.afterChange("first", { kind: "config", reconnect: ["edited"] }, s);
    await until("the reload is sent", () => s.log.includes("reload hold=true"));
    s.turnOpen = true;
    gate.resolve();
    await change;
    s.gates.clear();
    expect(s.changes).toEqual(["guard", "reload hold=true"]);
    s.turnOpen = false;
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["guard", "reload hold=true", "reconnect edited", "reconcile asked=false"]);
  });

  test("every reload asks Claude to refuse it once a turn has started", async () => {
    const s = new FakeSession("t", "first");
    const child = new FakeSession(undefined, "first", null, "child");
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    await w.p.reload(s);
    s.costs = true;
    await w.p.afterChange("first", CONFIG, s);
    await w.p.apply(s, "now");
    await w.p.afterChange("first", CONFIG, child);
    // The child's change reaches the live session of its account too.
    await until("the live session takes it", () => s.reloads.length === 5);
    expect(s.reloads.map((r) => (r as { holdOnCacheImpact: boolean }).holdOnCacheImpact)).toEqual([true, true, true, false, true]);
    expect(child.reloads).toEqual([{ holdOnCacheImpact: false, refuseIfBusy: true }]);
    expect(s.reloads.every((r) => (r as { refuseIfBusy?: boolean }).refuseIfBusy === true)).toBe(true);
  });

  test("a session kept from release by a sign-in but with no open turn is caught up at once", async () => {
    // `turnOpen` is the only question asked; a session that merely "is not idle" has no say here.
    const s = new FakeSession("t", "first");
    (s as unknown as { isIdle: () => boolean }).isIdle = () => false;
    const w = world([s]);
    await w.p.afterChange("first", CONFIG);
    await until("it reloads", () => s.changes.length === 3);
  });

  test("the answer does not wait for another session's slow reload", async () => {
    const acting = new FakeSession("acting", "first");
    const slow = new FakeSession("slow", "first");
    const gate = Promise.withResolvers<void>();
    slow.gates.set("reload hold=true", gate.promise);
    const w = world([acting, slow]);
    expect(await w.p.afterChange("first", CONFIG, acting)).toEqual({ waiting: 0, held: false });
    expect(acting.changes).toEqual(RELOADED);
    expect(slow.changes).not.toContain("reconcile asked=false");
    gate.resolve();
    await until("the slow one finishes", () => slow.changes.length === 3);
  });

  test("another session's catch-up started by a route is a change of its own, which outlives the route's", async () => {
    const acting = new FakeSession("acting", "first");
    const other = new FakeSession("other", "first");
    const gate = Promise.withResolvers<void>();
    other.gates.set("reload hold=true", gate.promise);
    const w = world([acting, other]);
    expect(changesUnderWay()).toBe(false);
    await whileChanging(() => w.p.afterChange("first", CONFIG, acting));
    await until("the other session is reloading", () => other.log.includes("reload hold=true"));
    // The route has answered and its change has ended; the other session is still in the middle of its pass.
    expect(changesUnderWay()).toBe(true);
    gate.resolve();
    await until("its pass ends", () => other.changes.length === 3);
    await until("and its change with it", () => !changesUnderWay());
  });

  test("changes made while a session is being caught up are one more pass, not lost and not doubled", async () => {
    const s = new FakeSession("t", "first");
    const gate = Promise.withResolvers<void>();
    s.gates.set("reload hold=true", gate.promise);
    const w = world([s]);
    const one = w.p.afterChange("first", CONFIG, s);
    await until("the first reload is sent", () => s.log.includes("reload hold=true"));
    const two = w.p.afterChange("first", CONFIG, s);
    const three = w.p.afterChange("first", CONFIG, s);
    s.gates.clear();
    gate.resolve();
    await Promise.all([one, two, three]);
    expect(s.changes).toEqual([...RELOADED, ...RELOADED]);
  });

  test("at most four sessions are caught up at once in the background, and all of them in the end", async () => {
    const all = Array.from({ length: 9 }, (_, i) => new FakeSession(`t${i}`, "first"));
    const gate = Promise.withResolvers<void>();
    for (const s of all) s.gates.set("guard", gate.promise);
    const w = world(all);
    await w.p.afterChange("first", CONFIG);
    const started = () => all.filter((s) => s.log.includes("guard")).length;
    await until("the first four start", () => started() === 4);
    await w.p.afterChange("elsewhere", CONFIG); // another change went all the way through meanwhile
    expect(started()).toBe(4);
    gate.resolve();
    await until("all are done", () => all.every((s) => s.changes.length === 3));
  });
});

describe("what a reload does", () => {
  test("the guard runs before every reload, and one that fails means no reload", async () => {
    const s = new FakeSession("t", "first");
    s.fail.set("guard", [new ExtError("ext-not-trusted", "a .mcp.json could not be read")]);
    const w = world([s]);
    expect(await w.p.afterChange("first", CONFIG, s)).toEqual({ waiting: 1, held: false });
    expect(s.changes).toEqual(["guard"]);
    // The file can be read again.
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["guard", ...RELOADED]);
  });

  test("an edited server is reconnected after the reload; one switched off in the session is left off", async () => {
    const s = new FakeSession("t", "first");
    s.rows = [row("edited", "connected"), row("off", "disabled")];
    const w = world([s]);
    await w.p.afterChange("first", { kind: "config", reconnect: ["edited", "off"] }, s);
    expect(s.changes).toEqual(["guard", "reload hold=true", "reconnect edited", "reconcile asked=false"]);
  });

  test("an edit during a turn is still reconnected when it ends, and a refused reconnect is not repeated", async () => {
    const s = new FakeSession("t", "first");
    s.turnOpen = true;
    s.fail.set("reconnect edited", [new ExtError("ext-changed", "not approved")]);
    const w = world([s]);
    await w.p.afterChange("first", { kind: "config", reconnect: ["edited"] }, s);
    s.turnOpen = false;
    await w.p.sessionIdle("t");
    await w.p.sessionIdle("t");
    expect(s.changes.filter((c) => c === "reconnect edited")).toHaveLength(1);
  });

  test("a session started strict is not reloaded: only a restart gives it servers", async () => {
    const s = new FakeSession("t", "first");
    s.strict = true;
    const w = world([s]);
    expect(await w.p.afterChange("first", CONFIG, s)).toEqual({ waiting: 0, held: false });
    expect(s.changes).toEqual([]);
  });

  test("a host that cannot answer is asked once and not again", async () => {
    const s = new FakeSession("t", "first");
    s.fail.set("guard", [new ExtError("ext-unsupported", "an older build")]);
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    await w.p.sessionIdle("t");
    expect(s.changes.filter((c) => c === "guard")).toHaveLength(1);
  });

  test("a reload that keeps failing becomes a waiting change instead of a retry without end", async () => {
    const s = new FakeSession("t", "first");
    s.fail.set("reload hold=true", Array.from({ length: 9 }, () => new ExtError("ext-claude-failed", "boom")));
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    for (let i = 0; i < 5; i++) await w.p.sessionIdle("t");
    expect(s.changes.filter((c) => c.startsWith("reload"))).toHaveLength(3);
    expect(w.p.waitingChanges("t")).toBe(1);
    expect(await w.p.apply(s, "now")).toEqual({ waiting: 0, held: false });
    expect(w.p.waitingChanges("t")).toBe(0);
  });

  test("a busy answer is not counted as a failure", async () => {
    const s = new FakeSession("t", "first");
    s.fail.set("reload hold=true", Array.from({ length: 5 }, () => new ExtError("ext-busy", "a turn is open")));
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    for (let i = 0; i < 5; i++) await w.p.sessionIdle("t");
    expect(s.changes.filter((c) => c.startsWith("reload"))).toHaveLength(6);
    expect(w.p.waitingChanges("t")).toBe(0);
  });
});

describe("switches and sign-ins from another session", () => {
  const toggle = (enabled: boolean): ExtChange => ({ kind: "toggle", name: "srv", enabled, key: "/repo" });

  test("the session it was made in is not asked to do it again", async () => {
    const acting = new FakeSession("acting", "first");
    const other = new FakeSession("other", "first");
    for (const s of [acting, other]) s.rows = [row("srv", "connected")];
    const w = world([acting, other]);
    await w.p.afterChange("first", { kind: "auth", name: "srv" }, acting);
    await w.p.afterChange("first", toggle(false), acting);
    await until("the other took both", () => other.changes.length === 2);
    expect(other.changes.sort()).toEqual(["reconnect srv", "toggle srv false"]);
    expect(acting.changes).toEqual([]);
  });

  test("switching on asks the approvals first, and a definition nobody approved stays off", async () => {
    const s = new FakeSession("t", "first");
    s.rows = [row("srv", "disabled")];
    const w = world([s]);
    w.mayEnable = false;
    await w.p.afterChange("first", toggle(true));
    await until("it looked", () => w.told.includes("first"));
    expect(s.changes).toEqual([]);
    w.mayEnable = true;
    await w.p.afterChange("first", toggle(true));
    await until("it is on", () => s.changes.includes("toggle srv true"));
  });

  test("a server the session does not have, or has as asked already, is left alone", async () => {
    const without = new FakeSession("without", "first");
    const already = new FakeSession("already", "first");
    already.rows = [row("srv", "disabled")];
    const w = world([without, already]);
    await w.p.afterChange("first", toggle(false));
    await w.p.afterChange("first", { kind: "auth", name: "srv" });
    await until("both looked twice", () => [without, already].every((s) => s.log.filter((l) => l === "status").length === 2));
    await until("told", () => w.told.filter((t) => t === "first").length === 2);
    expect([...without.changes, ...already.changes]).toEqual([]);
  });

  test("a switch on reaches another account of the stack only when that account holds it on", async () => {
    const first = new FakeSession("t-first", "first");
    const backup = new FakeSession("t-backup", "backup");
    for (const s of [first, backup]) s.rows = [row("srv", "disabled")];
    const w = world([first, backup], { stack: STACK });
    const on: ExtChange = { kind: "toggle", name: "srv", enabled: true, key: "/repo" };
    // A server that is on by default: switching it on takes it off the first account's list and names it nowhere.
    w.accounts.first = { projects: { "/repo": { disabledMcpServers: [] } } };
    const takes = async (backupJson: unknown): Promise<boolean> => {
      w.accounts.backup = backupJson;
      for (const s of [first, backup]) s.log = [];
      w.told = [];
      await w.p.afterChange("first", on);
      await until("told", () => w.told.includes("first"));
      expect(first.changes).toEqual(["toggle srv true"]);
      return backup.changes.includes("toggle srv true");
    };
    // The copy to the backup did not happen, or its file cannot be read: it keeps what it has.
    expect(await takes({ projects: { "/repo": { disabledMcpServers: ["srv"] } } })).toBe(false);
    expect(await takes(null)).toBe(false);
    // Another repository's switch says nothing about this one.
    expect(await takes({ projects: { "/other": { disabledMcpServers: [] }, "/repo": { disabledMcpServers: ["srv", "x"] } } })).toBe(false);
    expect(await takes({ projects: { "/repo": { disabledMcpServers: ["x"] } } })).toBe(true);
    expect(await takes({ projects: { "/repo": { disabledMcpServers: ["srv"], enabledMcpServers: ["srv"] } } })).toBe(true);
    expect(await takes({ projects: {} })).toBe(true);

    // Off by default: the first account's file has to name it as on, so a file that does not name it has it off (review 9, S11).
    w.accounts.first = { projects: { "/repo": { enabledMcpServers: ["srv"] } } };
    expect(await takes({ projects: { "/repo": { enabledMcpServers: ["x"] } } })).toBe(false);
    expect(await takes({ projects: {} })).toBe(false);
    expect(await takes({ projects: { "/repo": { enabledMcpServers: ["srv"] } } })).toBe(true);
    // Which of the two it is cannot be told.
    delete w.accounts.first;
    expect(await takes({ projects: {} })).toBe(false);
  });

  test("a backup's file is read as it is now, not as an earlier read had it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-propagate-"));
    // What a read that timed out answers: the value of the last one that did not.
    const stale = spyOn(discoveryFs(), "readJsonCached").mockImplementation(async () => ({ projects: { "/repo": { enabledMcpServers: ["srv"] } } }));
    try {
      writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ projects: { "/repo": { disabledMcpServers: ["srv"] } } }));
      const backup = new FakeSession("t-backup", "backup");
      backup.rows = [row("srv", "disabled")];
      const w = world([backup], { stack: STACK });
      const p = makePropagate({ ...w.deps, getHarness: async (id) => ({ id, kind: "claude-code", home }) as Harness, readAccountJson: undefined });
      p.sessionLaunched("t-backup");
      await p.afterChange("first", { kind: "toggle", name: "srv", enabled: true, key: "/repo" });
      await until("told", () => w.told.includes("first"));
      expect(backup.changes).toEqual([]);
    } finally {
      stale.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a switch off reaches another account of the stack only when that account holds it off (R8-T1)", async () => {
    const first = new FakeSession("t-first", "first");
    const backup = new FakeSession("t-backup", "backup");
    for (const s of [first, backup]) s.rows = [row("srv", "connected")];
    const w = world([first, backup], { stack: STACK });
    const off: ExtChange = { kind: "toggle", name: "srv", enabled: false, key: "/repo" };
    const takes = async (backupJson: unknown): Promise<boolean> => {
      w.accounts.backup = backupJson;
      for (const s of [first, backup]) s.log = [];
      w.told = [];
      await w.p.afterChange("first", off);
      await until("told", () => w.told.includes("first"));
      expect(first.changes).toEqual(["toggle srv false"]);
      return backup.changes.includes("toggle srv false");
    };
    // The backup kept its own switch on: its session would store the opposite switch beside it on its own account.
    expect(await takes({ projects: { "/repo": { enabledMcpServers: ["srv"] } } })).toBe(false);
    expect(await takes({ projects: { "/repo": { enabledMcpServers: ["srv"], disabledMcpServers: ["srv"] } } })).toBe(false);
    // Nothing stored is on; a file that cannot be read keeps the session as it is.
    expect(await takes({ projects: { "/repo": {} } })).toBe(false);
    expect(await takes(null)).toBe(false);
    // Another repository's switch says nothing about this one.
    expect(await takes({ projects: { "/other": { disabledMcpServers: ["srv"] }, "/repo": { enabledMcpServers: ["srv"] } } })).toBe(false);
    expect(await takes({ projects: { "/repo": { disabledMcpServers: ["srv"] } } })).toBe(true);
    expect(await takes({ projects: { "/repo": { disabledMcpServers: ["x", "srv"], enabledMcpServers: ["x"] } } })).toBe(true);
  });

  test("a switch is not sent when a turn opens while the approvals are asked; it is at the turn's end", async () => {
    const s = new FakeSession("t", "first");
    s.rows = [row("srv", "disabled")];
    const w = world([s]);
    w.onMayEnable = () => void (s.turnOpen = true);
    await w.p.afterChange("first", toggle(true));
    await until("told", () => w.told.includes("first"));
    expect(s.changes).toEqual([]);
    w.onMayEnable = undefined;
    s.turnOpen = false;
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["toggle srv true", "reconcile asked=false"]);
  });

  test("off then on while the session is busy leaves the last answer only", async () => {
    const s = new FakeSession("t", "first");
    s.rows = [row("srv", "connected")];
    s.turnOpen = true;
    const w = world([s]);
    await w.p.afterChange("first", toggle(true));
    await w.p.afterChange("first", toggle(false));
    s.turnOpen = false;
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["toggle srv false", "reconcile asked=false"]);
  });

  test("an answer that was lost is tried again, a refusal is not", async () => {
    const s = new FakeSession("t", "first");
    s.rows = [row("srv", "needs-auth")];
    s.fail.set("reconnect srv", [new ExtError("ext-not-confirmed", "no answer"), new ExtError("ext-changed", "not approved")]);
    const w = world([s]);
    await w.p.afterChange("first", { kind: "auth", name: "srv" });
    await until("tried", () => s.changes.length === 1);
    await until("told", () => w.told.includes("first"));
    for (let i = 0; i < 3; i++) await w.p.sessionIdle("t");
    expect(s.changes.filter((c) => c === "reconnect srv")).toHaveLength(2);
  });
});

describe("a reload that would cost the conversation", () => {
  async function held(): Promise<{ w: World; s: FakeSession }> {
    const s = new FakeSession("t", "first");
    s.costs = true;
    const w = world([s]);
    expect(await w.p.afterChange("first", { kind: "config", reconnect: ["edited"] }, s)).toEqual({ waiting: 1, held: true });
    expect(w.p.waitingChanges("t")).toBe(1);
    expect(s.changes).not.toContain("reconnect edited");
    s.log = [];
    return { w, s };
  }

  test("stays waiting, and is not asked again at every turn's end", async () => {
    const { w, s } = await held();
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["reconcile asked=false"]);
    expect(w.p.waitingChanges("t")).toBe(1);
  });

  test('"Apply now" guards, reloads without the hold, reconnects what was edited and settles the approvals', async () => {
    const { w, s } = await held();
    expect(await w.p.apply(s, "now")).toEqual({ waiting: 0, held: false });
    expect(s.changes).toEqual(["guard", "reload hold=false", "reconnect edited", "reconcile asked=true"]);
    expect(w.p.waitingChanges("t")).toBe(0);
    expect(w.told).toContain("first/t");
  });

  test('"From the next session" clears it and sends nothing', async () => {
    const { w, s } = await held();
    expect(await w.p.apply(s, "next-session")).toEqual({ waiting: 0, held: false });
    expect(w.p.waitingChanges("t")).toBe(0);
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["reconcile asked=false"]);
  });

  test('"Apply now" during a turn is refused and keeps the change; one that fails keeps it too', async () => {
    const { w, s } = await held();
    s.turnOpen = true;
    await expect(w.p.apply(s, "now")).rejects.toMatchObject({ code: "ext-busy" });
    s.turnOpen = false;
    s.fail.set("reload hold=false", [new ExtError("ext-not-confirmed", "no answer")]);
    await expect(w.p.apply(s, "now")).rejects.toMatchObject({ code: "ext-not-confirmed" });
    expect(w.p.waitingChanges("t")).toBe(1);
    await w.p.apply(s, "now");
    expect(s.changes).toContain("reconnect edited");
  });

  test("a later change that no longer costs anything takes it along", async () => {
    const { w, s } = await held();
    s.costs = false;
    expect(await w.p.afterChange("first", CONFIG, s)).toEqual({ waiting: 0, held: false });
    expect(s.changes).toEqual(["guard", "reload hold=true", "reconnect edited", "reconcile asked=false"]);
    expect(w.p.waitingChanges("t")).toBe(0);
  });
});

describe("an approved server that waits for the user", () => {
  test("is counted, applied on request, and stays away once it was left to the next session", async () => {
    const acting = new FakeSession("acting", "first");
    const other = new FakeSession("other", "elsewhere");
    other.waiting = ["one"];
    const w = world([acting, other]);
    expect(await w.p.afterChange("first", { kind: "approval" }, acting)).toEqual({ waiting: 0, held: false });
    await until("the other counts it", () => w.p.waitingChanges("other") === 1);

    await w.p.apply(other, "next-session");
    await w.p.sessionIdle("other");
    expect(w.p.waitingChanges("other")).toBe(0);
    // A second approval is a new question.
    other.waiting = ["one", "two"];
    await w.p.afterChange("first", { kind: "approval" }, acting);
    await until("the new one counts", () => w.p.waitingChanges("other") === 1);

    // Also when it comes just as the first one goes: what was left to the next session is that one, not a number.
    await w.p.apply(other, "next-session");
    other.waiting = ["three"];
    await w.p.afterChange("first", { kind: "approval" }, acting);
    await until("the one in its place counts", () => w.p.waitingChanges("other") === 1);

    expect(await w.p.apply(other, "now")).toEqual({ waiting: 0, held: false });
    expect(other.changes.at(-1)).toBe("reconcile asked=true");
    expect(other.changes.some((c) => c.startsWith("reload"))).toBe(false); // nothing was held, so nothing is reloaded
  });

  test("the asking session hears that its own approval waits for a choice", async () => {
    const s = new FakeSession("t", "first");
    s.waiting = ["one"];
    const w = world([s]);
    expect(await w.p.afterChange("first", { kind: "approval" }, s)).toEqual({ waiting: 1, held: true });
  });
});

describe("the reload the user asks for", () => {
  test("is guarded and settles what was waiting; its errors are counted", async () => {
    const s = new FakeSession("t", "first");
    const w = world([s]);
    expect(await w.p.reload(s)).toEqual({ errorCount: 0, waiting: 0, held: false });
    expect(s.changes).toEqual(RELOADED);
  });

  test("answers what it would cost instead of paying it", async () => {
    const s = new FakeSession("t", "first");
    s.costs = true;
    const w = world([s]);
    await expect(w.p.reload(s)).rejects.toMatchObject({ code: "ext-held", extra: { cacheImpact: { serversAdded: ["plugin:p:s"] } } });
    expect(w.p.waitingChanges("t")).toBe(1);
  });

  test("one that fails leaves an earlier change due, which the next idle moment takes", async () => {
    const s = new FakeSession("t", "first");
    const lost = (): Error => new ExtError("ext-not-confirmed", "no answer");
    s.fail.set("reload hold=true", [lost(), lost()]);
    const w = world([s]);
    expect(await w.p.afterChange("first", { kind: "config", reconnect: ["edited"] }, s)).toEqual({ waiting: 1, held: false });
    await expect(w.p.reload(s)).rejects.toMatchObject({ code: "ext-not-confirmed" });
    s.log = [];
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["guard", "reload hold=true", "reconnect edited", "reconcile asked=false"]);
    // With nothing due before it, a failed reload is the user's to repeat.
    s.fail.set("reload hold=true", [lost()]);
    await expect(w.p.reload(s)).rejects.toMatchObject({ code: "ext-not-confirmed" });
    s.log = [];
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["reconcile asked=false"]);
  });

  test("is refused during a turn, and on a session the guard refuses", async () => {
    const s = new FakeSession("t", "first");
    s.turnOpen = true;
    const w = world([s]);
    await expect(w.p.reload(s)).rejects.toMatchObject({ code: "ext-busy" });
    expect(s.log).toEqual([]);
    s.turnOpen = false;
    s.fail.set("guard", [new ExtError("ext-not-trusted", "started strict")]);
    await expect(w.p.reload(s)).rejects.toMatchObject({ code: "ext-not-trusted" });
    expect(s.changes).toEqual(["guard"]);
  });
});

describe("the manager's helper session", () => {
  const child = (): FakeSession => new FakeSession(undefined, "first", null, "child");

  test("takes a change at once, with no conversation to protect", async () => {
    const s = child();
    s.costs = true;
    const w = world([]);
    expect(await w.p.afterChange("first", { kind: "config", reconnect: ["edited"] }, s)).toEqual({ waiting: 0, held: false });
    expect(s.changes).toEqual(["guard", "reload hold=false", "reconnect edited", "reconcile asked=true"]);
    expect(w.closed).toEqual([]);
  });

  test("is closed when it cannot, so the next one reads the new files", async () => {
    const s = child();
    s.fail.set("reload hold=false", [new ExtError("ext-no-session", "it died")]);
    const w = world([]);
    expect(await w.p.afterChange("first", CONFIG, s)).toEqual({ waiting: 0, held: false });
    expect(w.closed).toEqual([s]);
  });
});

describe("failures", () => {
  test("one failing session does not stop the others, and nothing is thrown to the caller", async () => {
    const bad = new FakeSession("bad", "first");
    bad.fail.set("guard", [new Error("boom")]);
    const good = new FakeSession("good", "first");
    const acting = new FakeSession("acting", "first");
    acting.fail.set("guard", [new Error("boom")]);
    const w = world([bad, good, acting]);
    expect(await w.p.afterChange("first", CONFIG, acting)).toEqual({ waiting: 1, held: false });
    await until("the good one reloads", () => good.changes.length === 3);
    await w.p.sessionIdle("bad");
    expect(bad.changes).toEqual(["guard", ...RELOADED]);
  });
});

describe("restarts and launches", () => {
  test("after a core restart, a new instance, every live session is stale for config and approvals, once", async () => {
    const a = new FakeSession("a", "first");
    const b = new FakeSession("b", "elsewhere");
    const w = world([a, b]);
    await w.p.sessionIdle("a");
    expect(a.changes).toEqual(["reconcile asked=false"]); // the control: started by this core, it missed nothing
    a.log = [];
    w.restart();
    for (const s of [a, b]) {
      await w.p.sessionIdle(s.taskId!);
      expect(s.changes).toEqual(RELOADED);
      await w.p.sessionIdle(s.taskId!);
      expect(s.changes).toEqual([...RELOADED, "reconcile asked=false"]);
    }
  });

  test("a new instance treats the sessions it finds the same way", async () => {
    const s = new FakeSession("t", "first");
    const w = world([s], { seen: false });
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(RELOADED);
  });

  test("a new process starts with nothing waiting", async () => {
    const s = new FakeSession("t", "first");
    s.costs = true;
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    expect(w.p.waitingChanges("t")).toBe(1);
    w.now += 10 * 60_000;
    w.p.sessionLaunched("t");
    expect(w.p.waitingChanges("t")).toBe(0);
    s.log = [];
    await w.p.sessionIdle("t");
    expect(s.changes).toEqual(["reconcile asked=false"]);
  });

  for (const when of ["just before", "just after"]) {
    test(`a change stored ${when} a launch is reported, with the session not up yet, is not missed`, async () => {
      const w = world([]);
      if (when === "just after") w.p.sessionLaunched("t");
      await w.p.afterChange("first", CONFIG);
      await w.p.afterChange("elsewhere", { kind: "skills" }); // another account's: none of its business
      w.now += 5_000;
      if (when === "just before") w.p.sessionLaunched("t");
      const s = new FakeSession("t", "first");
      w.sessions.push(s);
      await w.p.sessionIdle("t");
      expect(s.changes).toEqual(RELOADED);
    });
  }

  test("an idle signal for a task with no session does nothing, and a forgotten task has nothing waiting", async () => {
    const s = new FakeSession("t", "first");
    s.costs = true;
    const w = world([s]);
    await w.p.afterChange("first", CONFIG, s);
    w.p.forgetTask("t");
    expect(w.p.waitingChanges("t")).toBe(0);
    w.sessions = [];
    w.refreshed = [];
    await w.p.sessionIdle("t");
    expect(w.refreshed).toEqual([]);
  });
});
