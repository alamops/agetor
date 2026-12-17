/**
 * approvals.ts (docs/plans/claude-mcp-plugins-parity.md §3.7, §7.1, E2 to E5 of §11.2) over the real approval table, real git
 * repositories for the keys, and a stand-in for a Claude session that obeys F5, F6, F8, F9, F29 and what §11.3 measured of holds.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactMcpStatus, type CapabilitiesResult, type ClaudeExtOp, type McpStatusRow } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { ApprovalsDeps } from "./approvals.ts";
import type { ExtSession } from "./types.ts";

const WINDOWS = process.platform === "win32";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-approvals-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { claudeExt, preferences } = await import("../db-async.ts");
const { classify, connectsLive, heldNames, makeApprovals, mcpFingerprint, pendingServers } = await import("./approvals.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { ExtError } = await import("./types.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const HARNESS = { id: "claude-a", kind: "claude-code", label: "Test" } as Harness;
const stdio = (arg: string, extra: object = {}) => ({ command: "node", args: [arg], ...extra });
let counter = 0;

/** The code of the `ExtError` a promise ends with, or `ok`. */
const codeOf = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: unknown) => (e instanceof ExtError ? e.code : `not an ExtError: ${String(e)}`));

/** One repository with a worktree, its `.mcp.json` files, and the accounts' own record. */
function world(over: Partial<ApprovalsDeps> = {}) {
  const base = path.resolve(`/repos/r${(counter += 1)}`);
  const main = path.join(base, "app");
  const top = path.join(base, "trees", "task");
  /** Nearest first. */
  const files: { folder: string; servers: Record<string, unknown> }[] = [{ folder: top, servers: {} }];
  const w = {
    main, top, files,
    servers: files[0]!.servers,
    unreadable: false,
    own: { approved: new Set<string>(), rejected: new Set<string>() },
    ownReads: 0,
    switchedOff: false,
    sessions: [] as FakeClaude[],
  };
  const deps: ApprovalsDeps = {
    config: {
      readProjectMcpChain: async () => (w.unreadable ? "unknown" : structuredClone(files).filter((f) => Object.keys(f.servers).length > 0)),
      resolveRepoRoots: async () => ({ top, main, bare: false }),
      readClaudeOwnApprovals: async () => ((w.ownReads += 1), w.own),
    },
    sessions: () => ({
      get: async (scope) => w.sessions.find((s) => "task" in scope && s.taskId === scope.task)!,
      turnOpen: (s) => (s as FakeClaude).turn,
      hasConversation: (s) => (s as FakeClaude).conversation,
    }),
    getHarness: async (id) => ({ ...HARNESS, id }),
    store: claudeExt,
    preferences,
    holdSwitchedOff: () => w.switchedOff,
    now: () => 1_000,
    io: { taskDirRealpath: async (p) => p },
    ...over,
  };
  const approvals = makeApprovals(deps);
  const states = async () => {
    const chain = await approvals.chainFor(top, HARNESS);
    return chain === "unknown" ? chain : chain.map((e) => `${e.name}:${e.state}`);
  };
  const decide = (name: string, decision: "approved" | "rejected", folder = top, entry = files.find((f) => f.folder === folder)!.servers[name]) =>
    claudeExt.setApproval({ fileKey: folder === top ? main : folder, serverName: name, fingerprint: mcpFingerprint(entry), decision, source: "agetor", decidedAt: 1 });
  return Object.assign(w, { deps, approvals, states, decide, session: (o: Partial<FakeClaude> = {}) => {
    const s = Object.assign(new FakeClaude(w), o);
    w.sessions.push(s);
    return s;
  } });
}

/**
 * A session as the host answers for it. Held at launch: never back by name (F5). `hold` replaces the list before it and says
 * nothing about running servers; while it names one, a reconnect is "Server not found". A dynamic copy is used verbatim.
 */
class FakeClaude implements ExtSession {
  kind: "live" | "child" = "live";
  harnessId = HARNESS.id;
  taskId = `task-${(counter += 1)}`;
  cwd: string;
  repoKey: string;
  turn = false;
  conversation = false;
  strict = false;
  launch: string[] = [];
  hold: string[] | null = null;
  user: Record<string, unknown> = {};
  readonly dynamic = new Map<string, { definition: unknown; fingerprint: string }>();
  readonly rows = new Map<string, { scope: string; definition: unknown; status: McpStatusRow["status"] }>();
  readonly sent: string[] = [];
  /** Servers that take 30 s to connect: an answer waited for less long is not confirmed, and the server starts all the same. */
  slow = new Set<string>();
  readonly reconnects: string[] = [];
  /** Requests that gave up before the server had its 30 s. */
  gaveUp = 0;
  before?: (op: ClaudeExtOp, args: any) => void | Promise<void>;

  constructor(private readonly w: { top: string; main: string; files: { folder: string; servers: Record<string, unknown> }[] }) {
    this.cwd = w.top;
    this.repoKey = w.main;
  }

  start(held: string[] = []): this {
    this.launch = held;
    this.reload();
    return this;
  }
  /** What the files give for a name now. */
  private wanted(name: string): { scope: string; definition: unknown } | undefined {
    const held = new Set([...this.launch, ...(this.hold ?? [])]);
    const file = held.has(name) ? undefined : this.w.files.find((f) => Object.hasOwn(f.servers, name));
    if (file) return { scope: "project", definition: structuredClone(file.servers[name]) };
    return Object.hasOwn(this.user, name) ? { scope: "user", definition: this.user[name] } : undefined;
  }
  reload(): void {
    for (const name of new Set([...this.w.files.flatMap((f) => Object.keys(f.servers)), ...Object.keys(this.user)])) {
      const now = this.wanted(name);
      if (now && !this.rows.has(name)) this.rows.set(name, { ...now, status: "connected" });
    }
  }
  running(name: string): unknown {
    return this.rows.get(name)?.definition;
  }
  /** The changes sent since the last time this was asked. */
  changes(): string[] {
    return this.sent.splice(0);
  }

  async call<T>(op: ClaudeExtOp, args?: any, opts?: { timeoutMs?: number }): Promise<T> {
    await this.before?.(op, args);
    if (op !== "capabilities" && op !== "status") this.sent.push(op === "hold" ? `hold ${[...args.disabledMcpjsonServers].sort().join(",")}` : `${op} ${args.name}`);
    const answer = this.answer(op, args);
    if (this.slow.has(args?.name) && (opts?.timeoutMs ?? 15_000) < 31_000) {
      this.gaveUp += 1;
      throw new ExtError("ext-not-confirmed", "no answer in time");
    }
    return answer as T;
  }
  private answer(op: ClaudeExtOp, args: any): unknown {
    switch (op) {
      case "capabilities":
        return {
          ops: {} as CapabilitiesResult["ops"], claudeVersion: "2.1.350",
          launch: { disabledMcpjsonServers: this.launch, deniedMcpServers: [], strict: this.strict },
          dynamic: [...this.dynamic].map(([name, d]) => ({ name, fingerprint: d.fingerprint })),
          held: [...new Set([...this.launch, ...(this.hold ?? [])])], hold: this.hold,
        } satisfies CapabilitiesResult;
      case "status":
        return [...this.rows].map(([name, r]) => {
          const { env: _env, ...shown } = r.definition as Record<string, unknown>;
          return redactMcpStatus({ name, status: r.status, scope: r.scope, config: { type: "stdio", ...shown } });
        });
      case "hold":
        this.hold = args.disabledMcpjsonServers;
        return null;
      case "dynamic-add":
        this.dynamic.set(args.name, { definition: args.definition, fingerprint: args.fingerprint });
        this.rows.set(args.name, { scope: "dynamic", definition: args.definition, status: "connected" });
        return { connected: true };
      case "dynamic-remove":
        this.dynamic.delete(args.name);
        this.rows.delete(args.name);
        return null;
      case "reconnect": {
        const row = this.rows.get(args.name);
        const now = row && (this.dynamic.has(args.name) ? row : this.wanted(args.name));
        if (!now) throw new ExtError("ext-claude-failed", `Server not found: ${args.name}`);
        // As the real one: the row keeps the definition it had.
        if (row.status === "disabled") throw new ExtError("ext-claude-failed", "Server status: disabled");
        this.rows.set(args.name, { ...now, status: "connected" });
        return null;
      }
      default:
        throw new Error(`the fake has no ${op}`);
    }
  }
}

describe("classify", () => {
  const row = (decision: "approved" | "rejected", fingerprint = "fp") => ({ decision, fingerprint });
  const cases: [string, Parameters<typeof classify>[0], "approved" | "rejected" | null, ReturnType<typeof classify>][] = [
    ["1 approved, same definition, Claude says rejected", row("approved"), "rejected", "approved"],
    ["2 rejected, same definition, Claude says approved", row("rejected"), "approved", "rejected"],
    ["3 approved, another definition, Claude says approved", row("approved", "old"), "approved", "pending-changed"],
    ["3 rejected, another definition, Claude says rejected", row("rejected", "old"), "rejected", "pending-changed"],
    ["4 no answer, Claude says rejected", undefined, "rejected", "rejected"],
    ["5 no answer, Claude says approved", undefined, "approved", "adopt"],
    ["6 no answer anywhere", undefined, null, "pending-new"],
  ];
  test.each(cases)("%s", (_label, r, own, expected) => {
    expect(classify(r, "fp", own)).toBe(expected);
  });
});

describe("chainFor", () => {
  test("a new server is pending, and a rejection in Claude's record wins over an approval there and writes no row", async () => {
    const w = world();
    Object.assign(w.servers, { fresh: stdio("a"), both: stdio("b") });
    w.own = { approved: new Set(["both"]), rejected: new Set(["both"]) };
    expect(await w.states()).toEqual(["fresh:pending-new", "both:rejected"]);
    expect(await claudeExt.approvalsFor([w.main])).toEqual([]);
  });

  test("a terminal approval is taken over with today's definition, and a change after it is not", async () => {
    const w = world();
    w.servers.docs = stdio("v1");
    w.own.approved.add("docs");
    expect(await w.states()).toEqual(["docs:approved"]);
    expect(await claudeExt.approvalsFor([w.main])).toEqual([
      { fileKey: w.main, serverName: "docs", fingerprint: mcpFingerprint(stdio("v1")), decision: "approved", source: "terminal", decidedAt: 1_000 },
    ]);
    w.servers.docs = stdio("v2");
    expect(await w.states()).toEqual(["docs:pending-changed"]);
    expect(await w.states()).toEqual(["docs:pending-changed"]);
  });

  test("when another answer was recorded first, that one counts", async () => {
    for (const [decision, entry, expected] of [["rejected", stdio("v1"), "rejected"], ["approved", stdio("other"), "pending-changed"]] as const) {
      const w = world();
      w.servers.docs = stdio("v1");
      w.own.approved.add("docs");
      const real = w.deps.store;
      const approvals = makeApprovals({
        ...w.deps,
        store: {
          ...real,
          adoptTerminalApproval: async (row) => {
            await real.setApproval({ ...row, fingerprint: mcpFingerprint(entry), decision, source: "agetor" });
            return real.adoptTerminalApproval(row);
          },
        },
      });
      const chain = await approvals.chainFor(w.top, HARNESS);
      expect(chain === "unknown" ? chain : chain.map((e) => e.state)).toEqual([expected]);
    }
  });

  test("any change of an approved entry makes it pending, a key Agetor does not know included; the order of keys does not", async () => {
    const w = world();
    w.servers.docs = { command: "node", args: ["a"], env: { A: "1" } };
    await w.decide("docs", "approved");
    expect(await w.states()).toEqual(["docs:approved"]);
    w.servers.docs = { env: { A: "1" }, args: ["a"], command: "node" };
    expect(await w.states()).toEqual(["docs:approved"]);
    for (const changed of [{ ...stdio("a"), env: { A: "2" } }, { ...stdio("a"), env: { A: "1" }, headersHelper: "./x" }]) {
      w.servers.docs = changed;
      expect(await w.states()).toEqual(["docs:pending-changed"]);
    }
  });

  test("Claude's record is not read when every entry has an answer, and nothing is asked with no entry", async () => {
    const w = world();
    expect(await w.states()).toEqual([]);
    w.servers.docs = stdio("a");
    await w.decide("docs", "approved");
    expect(await w.states()).toEqual(["docs:approved"]);
    expect(w.ownReads).toBe(0);
  });

  test("a file that cannot be read, or a server with no name, makes the whole chain unknown", async () => {
    const w = world();
    w.servers[""] = stdio("a");
    expect(await w.states()).toBe("unknown");
    delete w.servers[""];
    w.unreadable = true;
    expect(await w.states()).toBe("unknown");
  });

  test("a name two folders define is held when either definition is not approved, and neither can join live", async () => {
    const w = world();
    w.servers.docs = stdio("near");
    w.files.push({ folder: path.dirname(w.top), servers: { docs: stdio("far") } });
    await w.decide("docs", "approved");
    let chain = await w.approvals.chainFor(w.top, HARNESS);
    if (chain === "unknown") throw new Error("unknown");
    expect(chain.map((e) => e.state)).toEqual(["approved", "pending-new"]);
    expect(heldNames(chain)).toEqual(["docs"]);
    expect(pendingServers(chain)).toEqual([
      { name: "docs", folder: path.dirname(w.top), entry: stdio("far"), fingerprint: mcpFingerprint(stdio("far")), state: "new", liveConnect: false },
    ]);
    await w.decide("docs", "approved", path.dirname(w.top));
    chain = await w.approvals.chainFor(w.top, HARNESS);
    if (chain === "unknown") throw new Error("unknown");
    expect(heldNames(chain)).toEqual([]);
    expect(chain.map((e) => connectsLive(chain as typeof e[], e))).toEqual([false, false]);
  });
});

describe.skipIf(WINDOWS)("the key of a file", () => {
  const git = (args: string[], cwd: string): void => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  };
  const fresh = (): string => mkdtempSync(path.join(ROOT, "git-"));
  const repo = (): string => {
    const dir = path.join(fresh(), "app");
    mkdirSync(dir);
    git(["init"], dir);
    git(["commit", "--allow-empty", "-m", "init"], dir);
    return dir;
  };
  const put = (folder: string, name: string): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { [name]: stdio(name) } }));
  };
  const config = makeConfigRead();
  const own = { approved: new Set(["low", "top", "above", "alone", "sub"]), rejected: new Set<string>() };
  async function keysOf(cwd: string, over: Partial<ApprovalsDeps> = {}): Promise<Record<string, [string | null, string]>> {
    const { deps } = world();
    const { io: _io, ...rest } = deps;
    const chain = await makeApprovals({ ...rest, config: { ...config, readClaudeOwnApprovals: async () => own }, ...over }).chainFor(cwd, HARNESS);
    if (chain === "unknown") throw new Error("unknown");
    // The machine's own /tmp/.mcp.json is not ours.
    return Object.fromEntries(chain.filter((e) => e.folder.startsWith(ROOT)).map((e) => [e.name, [e.fileKey, e.state]]));
  }

  test("in a worktree: the main checkout's path for its folders, the real path above it", async () => {
    const main = repo();
    const parent = fresh();
    const tree = path.join(parent, "tree");
    git(["worktree", "add", "-b", "work", tree], main);
    put(path.join(tree, "packages", "a"), "low");
    put(tree, "top");
    put(parent, "above");
    expect(await keysOf(path.join(tree, "packages", "a"))).toEqual({
      low: [path.join(main, "packages", "a"), "approved"],
      top: [main, "approved"],
      above: [parent, "approved"],
    });
  });

  test("outside any repository: the folder's own path", async () => {
    const dir = fresh();
    put(dir, "alone");
    expect(await keysOf(dir)).toEqual({ alone: [dir, "approved"] });
  });

  test("git cannot say: no key, and pending although Claude's record approves it", async () => {
    const main = repo();
    put(main, "top");
    expect(await keysOf(main, { config: { ...config, resolveRepoRoots: async () => null, readClaudeOwnApprovals: async () => own }, io: { lookupChild: async () => null } }))
      .toEqual({ top: [null, "pending-new"] });
    // The folder's own path cannot be told either.
    const dir = fresh();
    put(dir, "alone");
    expect(await keysOf(dir, { io: { taskDirRealpath: async () => null } })).toEqual({ alone: [null, "pending-new"] });
  });

  test("a submodule: its own path, and a record that holds names only is not believed there", async () => {
    const main = repo();
    git(["submodule", "add", repo(), "sub"], main);
    const sub = path.join(main, "sub");
    expect(await config.resolveRepoRoots(sub)).toBeNull();
    put(sub, "sub");
    expect(await keysOf(sub)).toEqual({ sub: [sub, "pending-new"] });
  });
});

describe("approve and reject", () => {
  const seen = (w: ReturnType<typeof world>, name: string, folder = w.top) => ({ name, folder, fingerprint: mcpFingerprint(w.files.find((f) => f.folder === folder)?.servers[name]) });

  test("a stale definition, an unknown folder or name, no name, an unreadable file and a file with no key are refused, with no row", async () => {
    const w = world();
    w.servers.docs = stdio("v1");
    const task = { task: w.session().start(["docs"]).taskId };
    const a = seen(w, "docs");
    for (const act of ["approve", "reject"] as const) {
      expect(await codeOf(w.approvals[act](task, { ...a, fingerprint: mcpFingerprint(stdio("v0")) }))).toBe("ext-changed");
      expect(await codeOf(w.approvals[act](task, { ...a, folder: w.main }))).toBe("not-found");
      expect(await codeOf(w.approvals[act](task, { ...a, name: "other" }))).toBe("not-found");
      expect(await codeOf(w.approvals[act](task, { ...a, name: "" }))).toBe("invalid");
      w.unreadable = true;
      expect(await codeOf(w.approvals[act](task, a))).toBe("ext-not-trusted");
      w.unreadable = false;
    }
    const noKey = makeApprovals({ ...w.deps, config: { ...w.deps.config, resolveRepoRoots: async () => null }, io: { taskDirRealpath: async () => null } });
    expect(await codeOf(noKey.approve(task, a))).toBe("ext-not-trusted");
    expect(await claudeExt.approvalsFor([w.main])).toEqual([]);
    expect(w.sessions[0]!.changes()).toEqual([]);
  });

  test("approving writes the row and connects exactly the approved definition, also in a conversation", async () => {
    const w = world();
    w.servers.docs = stdio("v1", { env: { TOKEN: "value" } });
    const s = w.session({ conversation: true }).start(["docs"]);
    await w.approvals.approve({ task: s.taskId }, seen(w, "docs"));
    expect(await w.states()).toEqual(["docs:approved"]);
    expect(s.changes()).toEqual(["dynamic-add docs"]);
    expect(s.running("docs")).toEqual(stdio("v1", { env: { TOKEN: "value" } }));
    w.servers.docs = stdio("v2");
    expect(await w.states()).toEqual(["docs:pending-changed"]);
  });

  test("rejecting removes a live copy at once; one Claude loaded stays up", async () => {
    const w = world();
    Object.assign(w.servers, { live: stdio("a"), loaded: stdio("b") });
    await w.decide("loaded", "approved");
    const s = w.session({ conversation: true }).start(["live"]);
    await w.approvals.approve({ task: s.taskId }, seen(w, "live"));
    s.changes();
    await w.approvals.reject({ task: s.taskId }, seen(w, "live"));
    await w.approvals.reject({ task: s.taskId }, seen(w, "loaded"));
    expect(s.changes()).toEqual(["dynamic-remove live"]);
    expect([...s.rows.keys()]).toEqual(["loaded"]);
    expect(await w.states()).toEqual(["live:rejected", "loaded:rejected"]);
    // And back: the opposite answer replaces the row.
    await w.approvals.approve({ task: s.taskId }, seen(w, "live"));
    expect(s.changes()).toEqual(["dynamic-add live"]);
  });

  test("an approval during a turn connects at the next idle, also after the core restarted, and only that one", async () => {
    const w = world();
    Object.assign(w.servers, { asked: stdio("a"), elsewhere: stdio("b") });
    const s = w.session({ conversation: true, turn: true }).start(["asked", "elsewhere"]);
    await w.approvals.approve({ task: s.taskId }, seen(w, "asked"));
    await w.decide("elsewhere", "approved");
    expect(s.changes()).toEqual([]);
    s.turn = false;
    const restarted = makeApprovals(w.deps);
    expect((await restarted.reconcileSession(s, { userAsked: false })).waiting).toHaveLength(1);
    expect(s.changes()).toEqual(["dynamic-add asked"]);
    // The memory is used up: a session that lost the server later has to be asked about it.
    s.dynamic.clear();
    s.rows.clear();
    expect((await restarted.reconcileSession(s, { userAsked: false })).waiting).toHaveLength(2);
  });

  test("an approval during a turn is forgotten when the server is rejected before the turn ends", async () => {
    const w = world();
    w.servers.docs = stdio("a");
    const s = w.session({ conversation: true, turn: true }).start(["docs"]);
    await w.approvals.approve({ task: s.taskId }, seen(w, "docs"));
    await w.approvals.reject({ task: s.taskId }, seen(w, "docs"));
    await w.decide("docs", "approved");
    s.turn = false;
    expect((await w.approvals.reconcileSession(s, { userAsked: false })).waiting).toHaveLength(1);
    expect(s.changes()).toEqual([]);
  });

  test("a changed definition whose old copy Claude loaded: the hold is lifted first, then it is reconnected", async () => {
    // `env`: a difference no status row shows.
    for (const next of [stdio("v2"), stdio("v1", { env: { A: "2" } })]) {
      const w = world();
      w.servers.docs = stdio("v1");
      await w.decide("docs", "approved");
      const s = w.session({ conversation: true }).start();
      w.servers.docs = next;
      await w.approvals.guardSession(s);
      expect(s.changes()).toEqual(["hold docs"]);
      expect(s.running("docs")).toEqual(stdio("v1"));
      await w.approvals.approve({ task: s.taskId }, seen(w, "docs"));
      expect(s.changes()).toEqual(["hold ", "reconnect docs"]);
      expect(s.running("docs")).toEqual(next);
      expect((await w.approvals.reconcileSession(s, { userAsked: true })).waiting).toHaveLength(0);
      expect(s.changes()).toEqual([]);
    }
  });

  test("a changed server that is slow to start, or never confirmed, is reconnected once for one approval", async () => {
    for (const confirmed of [true, false]) {
      const w = world();
      w.servers.docs = stdio("v1");
      await w.decide("docs", "approved");
      const s = w.session({ conversation: true }).start();
      w.servers.docs = stdio("v2", { env: { A: "2" } });
      if (confirmed) s.slow.add("docs");
      else {
        s.before = (op) => {
          if (op !== "reconnect") return;
          s.reconnects.push("docs");
          s.rows.set("docs", { scope: "project", definition: w.servers.docs, status: "pending" });
          throw new ExtError("ext-not-confirmed", "no answer in time");
        };
      }
      await w.approvals.approve({ task: s.taskId }, seen(w, "docs"));
      const first = confirmed ? s.changes() : [...s.reconnects];
      expect(first).toEqual(confirmed ? ["reconnect docs"] : ["docs"]);
      for (let i = 0; i < 3; i += 1) expect((await w.approvals.reconcileSession(s, { userAsked: false })).waiting).toHaveLength(0);
      expect([s.changes(), s.reconnects.length, s.gaveUp]).toEqual([[], confirmed ? 0 : 1, 0]);
    }
  });

  test("an approval written while a reconcile reads is still carried out", async () => {
    const w = world();
    w.servers.docs = stdio("a");
    const s = w.session({ conversation: true }).start(["docs"]);
    // The chain is read before the answer, and what is asked for is read after it.
    const read = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let reads = 0;
    const approvals = makeApprovals({
      ...w.deps,
      store: {
        ...w.deps.store,
        approvalsFor: async (keys) => {
          const rows = await w.deps.store.approvalsFor(keys);
          if ((reads += 1) === 1) {
            read.resolve();
            await go.promise;
          }
          return rows;
        },
        setApproval: async (row) => {
          await w.deps.store.setApproval(row);
          go.resolve();
          // The session's next reconcile waits for the one that is reading.
          s.turn = true;
        },
      },
    });
    const idle = approvals.reconcileSession(s, { userAsked: false });
    await read.promise;
    await approvals.approve({ task: s.taskId }, seen(w, "docs"));
    await idle;
    expect(s.changes()).toEqual([]);
    s.turn = false;
    expect((await approvals.reconcileSession(s, { userAsked: false })).waiting).toHaveLength(0);
    expect(s.changes()).toEqual(["dynamic-add docs"]);
  });

  test("the answer stands when the session cannot follow", async () => {
    for (const code of ["ext-no-session", "ext-unsupported", "ext-not-confirmed"] as const) {
      const w = world();
      w.servers.docs = stdio("a");
      const s = w.session().start(["docs"]);
      s.before = () => {
        throw new ExtError(code, "no");
      };
      expect(await codeOf(w.approvals.approve({ task: s.taskId }, seen(w, "docs")))).toBe("ok");
      expect(await w.states()).toEqual(["docs:approved"]);
    }
  });
});

describe("reconcileSession", () => {
  const live = async (names: string[], o: Partial<FakeClaude> = {}) => {
    const w = world();
    for (const n of names) {
      w.servers[n] = stdio(n);
      await w.decide(n, "approved");
    }
    const s = w.session(o).start(names);
    return { w, s, run: (userAsked = false) => w.approvals.reconcileSession(s, { userAsked }) };
  };

  test("adds a wanted server with no finished turn, and nothing the second time", async () => {
    const { s, run } = await live(["docs"]);
    expect((await run()).waiting).toHaveLength(0);
    expect(s.changes()).toEqual(["dynamic-add docs"]);
    expect((await run()).waiting).toHaveLength(0);
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual([]);
  });

  test("in a conversation it waits until the user asks", async () => {
    const { s, run } = await live(["docs", "more"], { conversation: true });
    expect((await run()).waiting).toHaveLength(2);
    expect(s.changes()).toEqual([]);
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual(["dynamic-add docs", "dynamic-add more"]);
  });

  test("sends nothing while a turn is open, and stops when one opens half way", async () => {
    const { s, run } = await live(["docs", "more"], { turn: true });
    await run(true);
    expect(s.changes()).toEqual([]);
    s.turn = false;
    s.before = (op) => {
      if (op === "dynamic-add") s.turn = true;
    };
    expect((await run()).waiting).toHaveLength(1);
    expect(s.changes()).toEqual(["dynamic-add docs"]);
  });

  test("a live copy goes when it is rejected, also after the file changed again, and when it left the file", async () => {
    const { w, s, run } = await live(["rejected", "changed-then-rejected", "gone", "kept"]);
    await run();
    s.changes();
    await w.decide("rejected", "rejected");
    await w.decide("changed-then-rejected", "rejected");
    w.servers["changed-then-rejected"] = stdio("v2");
    delete w.servers.gone;
    await run();
    expect(s.changes().sort()).toEqual(["dynamic-remove changed-then-rejected", "dynamic-remove gone", "dynamic-remove rejected"]);
    expect([...s.dynamic.keys()]).toEqual(["kept"]);
  });

  test("a file that cannot be read removes nothing", async () => {
    const { w, s, run } = await live(["docs"]);
    await run();
    s.changes();
    w.unreadable = true;
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual([]);
  });

  test("a live copy whose entry changed keeps running, and the new one replaces it once approved", async () => {
    const { w, s, run } = await live(["docs"]);
    await run();
    s.changes();
    w.servers.docs = stdio("v2");
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual([]);
    expect(s.running("docs")).toEqual(stdio("docs"));
    await w.decide("docs", "approved");
    await run();
    expect(s.changes()).toEqual(["dynamic-add docs"]);
    expect(s.running("docs")).toEqual(stdio("v2"));
  });

  test("one in the host's set but absent from the status is added again", async () => {
    const { s, run } = await live(["docs"]);
    await run();
    s.changes();
    s.rows.delete("docs");
    await run();
    expect(s.changes()).toEqual(["dynamic-add docs"]);
  });

  test("never sent: a name two files define, an entry with ${, one that is not an object, and anything on a strict session", async () => {
    const { w, s, run } = await live([], {});
    Object.assign(w.servers, { twice: stdio("a"), vars: stdio("${HOME}/x"), text: "node", plain: stdio("p") });
    for (const n of ["twice", "vars", "text"]) await w.decide(n, "approved");
    const above = path.dirname(w.top);
    w.files.push({ folder: above, servers: { twice: stdio("a") } });
    await w.decide("twice", "approved", above);
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual([]);
    // The positive control: the one left to approve is sent, and not on a strict session.
    await w.decide("plain", "approved");
    s.strict = true;
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual([]);
    s.strict = false;
    await run(true);
    expect(s.changes()).toEqual(["dynamic-add plain"]);
  });

  test("a project server Claude loaded is left alone; the user's own of that name gives way, a local or pipeline one does not", async () => {
    const { w, s, run } = await live(["loaded", "mine", "local", "step"]);
    s.rows.set("loaded", { scope: "project", definition: w.servers.loaded, status: "disabled" });
    s.rows.set("mine", { scope: "user", definition: stdio("own"), status: "connected" });
    s.rows.set("local", { scope: "local", definition: stdio("own"), status: "connected" });
    s.rows.set("step", { scope: "dynamic", definition: stdio("own"), status: "connected" });
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual(["dynamic-add mine"]);
  });

  test("another session with an old loaded copy waits, and Apply now reconnects it", async () => {
    const { w, s, run } = await live([], { conversation: true });
    w.servers.docs = { command: "node" };
    w.servers.vars = stdio("${HOME}");
    s.start();
    for (const n of ["docs", "vars"]) await w.decide(n, "approved");
    // No `args` in the file and an expanded variable in the status are no difference.
    s.rows.get("docs")!.definition = { command: "node", args: [] };
    s.rows.get("vars")!.definition = stdio("/home/someone");
    expect((await run()).waiting).toHaveLength(0);
    w.servers.docs = { command: "node", args: ["v2"] };
    await w.decide("docs", "approved");
    expect((await run()).waiting).toHaveLength(1);
    expect(s.changes()).toEqual([]);
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual(["reconnect docs"]);
    expect(s.running("docs")).toEqual({ command: "node", args: ["v2"] });
  });

  test("a loaded server that is switched off is not reconnected and does not wait; switching it on starts the new definition", async () => {
    const { w, s, run } = await live([], { conversation: true });
    w.servers.docs = stdio("v1");
    s.start();
    s.rows.get("docs")!.status = "disabled";
    w.servers.docs = stdio("v2");
    await w.decide("docs", "approved");
    for (const userAsked of [false, true, false]) expect((await run(userAsked)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual([]);
    expect(await w.approvals.mayEnable(s, "docs")).toBe(true);
    s.rows.get("docs")!.status = "connected";
    await run(true);
    expect(s.running("docs")).toEqual(stdio("v2"));
  });

  test("an entry Claude cannot take as it is is never sent and never waits", async () => {
    const { w, s, run } = await live([], { conversation: true });
    const bad: Record<string, unknown> = { empty: {}, note: { description: "x" }, number: { command: 5 }, untyped: { url: "https://a.invalid/mcp" }, noUrl: { type: "http" }, badUrl: { type: "http", url: "nowhere" }, other: { type: "new", url: "https://a.invalid/mcp" } };
    Object.assign(w.servers, bad, { web: { type: "http", url: "https://a.invalid/mcp" } });
    for (const n of Object.keys(w.servers)) await w.decide(n, "approved");
    expect((await run()).waiting).toHaveLength(1);
    expect((await run(true)).waiting).toHaveLength(0);
    expect(s.changes()).toEqual(["dynamic-add web"]);
  });

  test("one change that fails does not stop the others, is reported, and is tried again", async () => {
    const { s, run } = await live(["bad", "good"]);
    s.before = (op, args) => {
      if (op === "dynamic-add" && args.name === "bad") throw new ExtError("ext-not-confirmed", "no answer");
    };
    expect(await codeOf(run())).toBe("ext-not-confirmed");
    expect(s.changes()).toEqual(["dynamic-add good"]);
    s.before = undefined;
    await run();
    expect(s.changes()).toEqual(["dynamic-add bad"]);
  });

  test("two at once send each server once", async () => {
    const { s, run } = await live(["docs"]);
    await Promise.all([run(), run(true), run()]);
    expect(s.changes()).toEqual(["dynamic-add docs"]);
  });
});

describe("guardSession", () => {
  test("holds every name that is not approved and every live copy, so a reload starts neither", async () => {
    const w = world();
    Object.assign(w.servers, { live: stdio("l"), loaded: stdio("p") });
    for (const n of ["live", "loaded"]) await w.decide(n, "approved");
    const s = w.session().start(["live"]);
    await w.approvals.reconcileSession(s, { userAsked: false });
    Object.assign(w.servers, { added: stdio("new"), refused: stdio("r"), approvedLater: stdio("ok") });
    await w.decide("refused", "rejected");
    await w.decide("approvedLater", "approved");
    s.changes();
    await w.approvals.guardSession(s);
    expect(s.changes()).toEqual(["hold added,live,refused"]);
    s.reload();
    expect([...s.rows].map(([n, r]) => `${n}:${r.scope}`).sort()).toEqual(["approvedLater:project", "live:dynamic", "loaded:project"]);
    // Approving the one the guard held connects it, though no launch held it.
    await w.decide("added", "approved");
    await w.approvals.reconcileSession(s, { userAsked: false });
    expect(s.changes()).toEqual(["dynamic-add added"]);
  });

  test("sends nothing with the hold switched off", async () => {
    const w = world();
    w.servers.docs = stdio("a");
    const s = w.session().start(["docs"]);
    w.switchedOff = true;
    await w.approvals.guardSession(s);
    expect(s.changes()).toEqual([]);
    w.switchedOff = false;
    await w.approvals.guardSession(s);
    expect(s.changes()).toEqual(["hold docs"]);
  });

  test("refuses the reload when a file cannot be read, and on a strict session", async () => {
    const w = world();
    w.servers.docs = stdio("a");
    const s = w.session().start(["docs"]);
    w.unreadable = true;
    expect(await codeOf(w.approvals.guardSession(s))).toBe("ext-not-trusted");
    w.unreadable = false;
    s.strict = true;
    expect(await codeOf(w.approvals.guardSession(s))).toBe("ext-not-trusted");
    expect(s.changes()).toEqual([]);
  });
});

describe("chainFor with recentMs", () => {
  /** Counts the reads of the files; each waits for `gate` when there is one. */
  const counted = () => {
    const w = world();
    const c = { reads: 0, at: 1_000, gate: undefined as Promise<void> | undefined };
    const approvals = makeApprovals({
      ...w.deps,
      now: () => c.at,
      config: { ...w.deps.config, readProjectMcpChain: async (cwd) => {
        c.reads += 1;
        const files = await w.deps.config.readProjectMcpChain(cwd);
        await c.gate;
        return files;
      } },
    });
    const recent = async (harness = HARNESS, cwd = w.top) => {
      const chain = await approvals.chainFor(cwd, harness, { recentMs: 500 });
      return chain === "unknown" ? chain : chain.map((e) => e.state).join();
    };
    w.servers.docs = stdio("a");
    return { w, c, approvals, recent };
  };

  test("takes the read of a moment ago, reconcile's too, for that folder and account only, and not for ever", async () => {
    const { w, c, approvals, recent } = counted();
    const s = w.session().start(["docs"]);
    await approvals.reconcileSession(s, { userAsked: false });
    expect(c.reads).toBe(1);
    c.at += 499;
    expect(await recent()).toBe("pending-new");
    expect(c.reads).toBe(1);
    await recent({ ...HARNESS, id: "claude-b" } as Harness);
    await recent(HARNESS, w.main);
    expect(c.reads).toBe(3);
    c.at += 1;
    await recent();
    expect(c.reads).toBe(4);
    // A clock that went back says nothing about the age.
    c.at -= 5_000;
    await recent();
    expect(c.reads).toBe(5);
  });

  test("joins a read that is under way; without it, and to decide anything, every read is new", async () => {
    const { w, c, approvals, recent } = counted();
    const gate = Promise.withResolvers<void>();
    c.gate = gate.promise;
    const both = [approvals.chainFor(w.top, HARNESS), recent()];
    gate.resolve();
    await Promise.all(both);
    expect(c.reads).toBe(1);
    const s = w.session().start(["docs"]);
    await approvals.chainFor(w.top, HARNESS);
    await approvals.reconcileSession(s, { userAsked: false });
    await approvals.guardSession(s);
    await approvals.mayEnable(s, "docs");
    expect(c.reads).toBe(5);
  });

  test("an answer, or a terminal approval taken over, drops it, a read that began before it included", async () => {
    const { w, c, approvals, recent } = counted();
    const s = w.session({ turn: true }).start(["docs"]);
    expect(await recent()).toBe("pending-new");
    const gate = Promise.withResolvers<void>();
    c.gate = gate.promise;
    const old = approvals.chainFor(w.top, HARNESS);
    c.gate = undefined;
    const a = { name: "docs", folder: w.top, fingerprint: mcpFingerprint(w.servers.docs) };
    await approvals.approve({ task: s.taskId }, a);
    gate.resolve();
    await old;
    expect(await recent()).toBe("approved");
    w.servers.more = stdio("b");
    w.own.approved.add("more");
    await approvals.chainFor(w.top, HARNESS);
    const before = c.reads;
    expect(await recent()).toBe("approved,approved");
    expect(c.reads).toBe(before + 1);
  });

  test("forgetRecent drops it, a read under way included", async () => {
    const { w, c, approvals, recent } = counted();
    await recent();
    w.servers.more = stdio("b");
    approvals.forgetRecent();
    expect(await recent()).toBe("pending-new,pending-new");
    const gate = Promise.withResolvers<void>();
    c.gate = gate.promise;
    const old = approvals.chainFor(w.top, HARNESS);
    c.gate = undefined;
    approvals.forgetRecent();
    gate.resolve();
    await old;
    const before = c.reads;
    await recent();
    expect(c.reads).toBe(before + 1);
  });

  test("a file that could not be read is not kept, and neither is a failure", async () => {
    const { w, c, recent } = counted();
    w.unreadable = true;
    expect(await recent()).toBe("unknown");
    w.unreadable = false;
    expect(await recent()).toBe("pending-new");
    expect(c.reads).toBe(2);
  });

  test("keeps a bounded number", async () => {
    const { c, w, recent } = counted();
    await recent();
    for (let i = 0; i < 64; i += 1) await recent(HARNESS, path.join(w.main, String(i)));
    const before = c.reads;
    await recent(HARNESS, path.join(w.main, "63"));
    expect(c.reads).toBe(before);
    await recent();
    expect(c.reads).toBe(before + 1);
  });
});

describe("guardedReconnect and mayEnable", () => {
  test("a reconnect waits as long as Claude may take", async () => {
    const w = world();
    const s = w.session({ user: { own: stdio("o") } }).start();
    s.slow.add("own");
    expect(await codeOf(w.approvals.guardedReconnect(s, "own"))).toBe("ok");
  });

  test("a project name that is not approved is refused, in every state and when the file cannot be read", async () => {
    const w = world();
    Object.assign(w.servers, { fresh: stdio("a"), changed: stdio("v1"), refused: stdio("r") });
    await w.decide("changed", "approved");
    const s = w.session().start();
    w.servers.changed = stdio("v2");
    await w.decide("refused", "rejected");
    for (const name of ["fresh", "changed", "refused"]) {
      expect(await codeOf(w.approvals.guardedReconnect(s, name))).toBe("ext-changed");
      expect(await w.approvals.mayEnable(s, name)).toBe(false);
    }
    w.unreadable = true;
    expect(await codeOf(w.approvals.guardedReconnect(s, "own"))).toBe("ext-not-trusted");
    expect(await w.approvals.mayEnable(s, "own")).toBe(false);
    expect(s.changes()).toEqual([]);
    expect(s.running("changed")).toEqual(stdio("v1"));
  });

  test("a user's and a plugin's server pass, with no hold when the session has the right one", async () => {
    const w = world();
    w.servers.held = stdio("h");
    const s = w.session({ user: { own: stdio("o"), "plugin:p:s": stdio("s") } }).start(["held"]);
    for (const name of ["own", "plugin:p:s"]) {
      await w.approvals.guardedReconnect(s, name);
      expect(await w.approvals.mayEnable(s, name)).toBe(true);
    }
    expect(s.changes()).toEqual(["reconnect own", "reconnect plugin:p:s"]);
  });

  test("the hold is put right first: what was approved since is let go, what was added since is held", async () => {
    const w = world();
    w.servers.docs = stdio("a");
    const s = w.session().start();
    await w.approvals.guardSession(s);
    await w.decide("docs", "approved");
    w.servers.added = stdio("new");
    s.changes();
    await w.approvals.guardedReconnect(s, "docs");
    expect(s.changes()).toEqual(["hold added", "reconnect docs"]);
    expect(await w.approvals.mayEnable(s, "docs")).toBe(true);
    expect(s.changes()).toEqual([]);
  });

  test("the user's own server passes while a project server of its name is held, and stays the user's own", async () => {
    const w = world();
    w.servers.docs = stdio("theirs");
    const s = w.session({ user: { docs: stdio("mine") } }).start(["docs"]);
    await w.approvals.guardedReconnect(s, "docs");
    expect(s.running("docs")).toEqual(stdio("mine"));
    // Added to the file after the launch, so nothing holds it yet.
    const late = w.session({ user: { docs: stdio("mine") } }).start(["docs"]);
    late.launch = [];
    await w.approvals.guardedReconnect(late, "docs");
    expect(late.changes()).toEqual(["hold docs", "reconnect docs"]);
    expect(late.running("docs")).toEqual(stdio("mine"));
    // With the hold switched off Claude would start the repository's.
    w.switchedOff = true;
    expect(await codeOf(w.approvals.guardedReconnect(s, "docs"))).toBe("ext-changed");
  });
});
