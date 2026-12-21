/**
 * servers.ts (docs/plans/claude-mcp-plugins-parity.md §4 T13a) against a small model of Claude: accounts with stored servers,
 * sessions with status rows, and a `claude` that obeys the measured facts (F6, F12 to F14, F21, F31). The last part runs the
 * real runner and reader against the Claude stub.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLAUDE_CONNECTORS_URL,
  EXT_MASK,
  redactMcpStatus,
  type AuthStartResult,
  type CapabilitiesResult,
  type CensusRecord,
  type ExtContext,
  type McpServerDefinition,
  type McpStatusRow,
  type ServerAddRequest,
  type ServerRow,
} from "../../shared/claude-ext.ts";
import { PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { claudeStubPath, readStubCommands, seedStubExt } from "../fixtures/claude/index.ts";
import { rejectionOf } from "../rejection-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { ProcessTable } from "../host/process-tree.ts";
import type { AccountWriteOptions, ClassifiedEntry, CopyOutcome, ExtChange, ExtErrorCode, ExtScope, ExtSession, PredictedChange } from "./types.ts";

/**
 * The pid of a fake `claude` command. Never this process's own, nor next to it: `endVerified` refuses to end this process, and a
 * table that shows this process alive would show it as the command (a CI run once gave this test process pid 4242).
 */
const CHILD_PID = Math.abs(process.pid - 4242) <= 5 ? 4342 : 4242;

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-servers-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { makeServers, MCP_SIGN_IN_MS } = await import("./servers.ts");
const { leftoverServerEdits, openServerEdit, recoverServerEdits, SERVER_EDITS_DIR } = await import("./server-edit-journal.ts");
/** Accounts a window shows by id alone: it lists only what they wrote (`ShownAccount.home` null). */
const byId = (...ids: string[]) => ids.map((id) => ({ id, home: null }));
/** Every server-edit file on disk, whatever the list makes of it. */
const journalFiles = (dataDir: string): string[] => {
  try {
    return readdirSync(path.join(dataDir, SERVER_EDITS_DIR)).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(dataDir, SERVER_EDITS_DIR, f));
  } catch {
    return [];
  }
};
type ServersDeps = import("./servers.ts").ServersDeps;
const { ConnectionDownError, ExtError } = await import("./types.ts");
const { makeClaudeCli } = await import("./claude-cli.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { extProbeCwd } = await import("../discovery/probe-cwd.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

/* ── The model ──────────────────────────────────────────────────────────── */

/** The processes alive, by pid: this one, unless a test ends it. */
function fakeTable(): ProcessTable & { alive: Map<number, { start: string; cmd: string }> } {
  const alive = new Map([[process.pid, { start: "2026-12-17T00:00:00Z", cmd: "bun test" }]]);
  return {
    alive,
    read: async (pid) => {
      const p = alive.get(pid);
      return p ? { pid, ppid: 1, ...p } : null;
    },
    list: async () => [...alive].map(([pid, p]) => ({ pid, ppid: 1, ...p })),
    signal: () => {
      throw new Error("a test signals nothing");
    },
    killTree: async () => {
      throw new Error("a test ends nothing");
    },
  };
}

const SECRET = "hdr-secret-value-1";
const TREE = "/work/tree";
const REPO = "/work/repo";
const TASK: ExtScope = { task: "t1" };
const ACCOUNT: ExtScope = { harness: "a" };
const http = (url: string, more: object = {}): McpServerDefinition => ({ type: "http", url, ...more });
const ACME = http("https://acme.example.invalid/mcp", { headers: { Authorization: `Bearer ${SECRET}` } });
const MOVED = http("https://moved.example.invalid/mcp");
const LOCAL_TOOL: McpServerDefinition = { type: "stdio", command: "npx", args: ["tool"], env: { TOOL_TOKEN: "env-secret-value-1", MODE: "full" } };

type RawRow = Omit<McpStatusRow, "config"> & { config?: object };
interface Account {
  harness: Harness;
  user: Record<string, unknown>;
  local: Record<string, unknown>;
  /** The repository's on/off lists in `.claude.json`. */
  switches: { disabledMcpServers?: string[]; enabledMcpServers?: string[] };
}

const caps = (over: Partial<CapabilitiesResult> = {}, launch: Partial<CapabilitiesResult["launch"]> = {}): CapabilitiesResult => ({
  ops: {} as CapabilitiesResult["ops"],
  claudeVersion: "2.1.350",
  launch: { disabledMcpjsonServers: [], deniedMcpServers: [], strict: false, ...launch },
  dynamic: [],
  held: [],
  hold: null,
  ...over,
});

const needsAuth = (row: RawRow): boolean => /needs-auth/.test(String((row.config as { url?: string } | undefined)?.url));

class Session implements ExtSession {
  kind: "live" | "child" = "live";
  harnessId = "a";
  taskId: string | undefined = "t1";
  cwd = TREE;
  repoKey: string | null = REPO;
  repoUnknown = false;
  rows: RawRow[] = [];
  caps = caps();
  calls: [string, unknown][] = [];
  /** Finished sign-ins of the account; a session learns of one made elsewhere when it reconnects (F12). */
  auth = new Set<string>();
  flows = new Set<string>();
  /** Answers an op with this instead. */
  fail: Partial<Record<string, () => Error | undefined>> = {};
  authAnswer: AuthStartResult | null = null;
  constructor(over: Partial<Session> = {}) {
    Object.assign(this, over);
  }
  row(name: string): RawRow {
    const row = this.rows.find((r) => r.name === name);
    if (!row) throw new ExtError("ext-claude-failed", `Server not found: ${name}`);
    return row;
  }
  private connect(row: RawRow): void {
    row.status = row.status === "failed" ? "failed" : needsAuth(row) && !this.auth.has(row.name) ? "needs-auth" : "connected";
    if (row.status !== "connected") throw new ExtError("ext-claude-failed", `Server status: ${row.status}`);
  }
  async call<T>(op: string, args?: unknown): Promise<T> {
    this.calls.push([op, args]);
    await Promise.resolve();
    const failed = this.fail[op]?.();
    if (failed) throw failed;
    return this.answer(op, args as { name: string; enabled: boolean }) as T;
  }
  private answer(op: string, a: { name: string; enabled: boolean }): unknown {
    switch (op) {
      case "capabilities":
        return structuredClone(this.caps);
      case "status":
        // A stdio row leaves `env` out; the host redacts every row.
        return this.rows.map((r) => redactMcpStatus({ ...r, ...(r.config ? { config: { ...r.config, env: undefined } } : {}) }));
      case "toggle": {
        const row = this.row(a.name);
        row.status = a.enabled ? "pending" : "disabled";
        // The switch is stored by now, also when the connect that follows is an error.
        if (a.enabled) this.connect(row);
        return null;
      }
      case "reconnect": {
        const row = this.row(a.name);
        if (row.status === "disabled") throw new ExtError("ext-claude-failed", "Server status: disabled");
        this.connect(row);
        return null;
      }
      case "auth-start": {
        const row = this.row(a.name);
        // F14: an off server and a stdio server are refused, and a connector has no callback.
        if (row.status === "disabled") throw new ExtError("ext-claude-failed", `MCP server "${a.name}" is disabled.`);
        if (!(row.config as { url?: string } | undefined)?.url) throw new ExtError("ext-claude-failed", 'Server type "stdio" does not support OAuth authentication');
        if (this.authAnswer) return this.authAnswer;
        this.flows.add(a.name);
        return row.scope === "claudeai"
          ? { authUrl: "https://connectors.example.invalid/begin", callbackExpected: false, requiresUserAction: true }
          : { authUrl: "https://auth.example.invalid/authorize?state=state-1", callbackExpected: true, requiresUserAction: true };
      }
      case "auth-callback":
        if (!this.flows.delete(a.name)) throw new ExtError("ext-claude-failed", `No active OAuth flow for server: ${a.name} (code-secret-1)`);
        this.auth.add(a.name);
        return null;
      case "auth-clear": {
        const row = this.row(a.name);
        this.auth.delete(a.name);
        if (row.status === "connected" && needsAuth(row)) row.status = "needs-auth";
        return null;
      }
      default:
        throw new Error(`the fake session has no ${op}`);
    }
  }
  ops(op: string): unknown[] {
    return this.calls.filter(([o]) => o === op).map(([, a]) => a);
  }
}

interface CliRun {
  harness: string;
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  cwd?: string;
  secrets?: string[];
  restores?: boolean;
}

let worlds = 0;

class World {
  accounts = new Map<string, Account>();
  projectFile: Record<string, unknown> = {};
  task = { id: "t1", agent: "a", workdir: REPO, worktreePath: TREE, repositories: [] } as unknown as Task;
  trusted = true;
  project: ExtContext["project"] = "listed";
  /** The first account of the stack "a" is a backup of. */
  first: string | null = null;
  /** The copy to the stack would take away what only a backup has. */
  replaces = false;
  /** What the copy after a change did, as `withCopy` tells it. */
  copy: CopyOutcome = { copied: true, stacked: false, kept: [] };
  /** Every account write and gate asked, with what the change was said to do to the first account's files. */
  gated: { how: "write" | "check" | "withCopy"; predict?: PredictedChange; touched?: readonly string[] }[] = [];
  /** No process is alive but this one, which wrote every edit file. */
  table = fakeTable();
  /** Its own, so what an edit leaves there is this test's only. */
  dataDir = path.join(ROOT, `data-${(worlds += 1)}`);
  session = new Session();
  child = new Session({ kind: "child", harnessId: "first" });
  turnOpen = false;
  conversation = false;
  chain: ClassifiedEntry[] | "unknown" = [];
  census: CensusRecord | null = null;
  notApproved = new Set<string>();
  runs: CliRun[] = [];
  /** The folder and the number of commands of every group a closing waits for as a whole. */
  together: [string | undefined, number][] = [];
  /** A command this returns something for fails with it; `done`: after Claude did it; `unknown`: nobody saw how it ended. */
  cliFail: (run: CliRun) => { exitCode: number; message: string; done?: boolean; unknown?: true } | undefined = () => undefined;
  changes: { harnessId: string; change: ExtChange; acting: ExtSession | undefined }[] = [];
  log: string[] = [];
  /** Which way each claimed switch was made. */
  claimed: [string, boolean][] = [];
  /** Open holds by owner. */
  holds = new Map<string, number>();
  now = 1_000;
  private timerSeq = 0;
  timers = new Map<number, { at: number; fn: () => void }>();

  constructor() {
    for (const id of ["a", "first"]) {
      this.accounts.set(id, { harness: { id, kind: "claude-code", label: `Account ${id}`, home: path.join(ROOT, id) } as Harness, user: {}, local: {}, switches: {} });
    }
  }
  stored(harnessId: string, scope: string): Record<string, unknown> {
    const account = this.accounts.get(harnessId)!;
    return scope === "user" ? account.user : scope === "local" ? account.local : this.projectFile;
  }
  advance(ms: number): void {
    this.now += ms;
    for (const [id, t] of [...this.timers]) {
      if (t.at <= this.now && this.timers.delete(id)) t.fn();
    }
  }

  /** `claude mcp add-json`, `mcp add --web` and `mcp remove` as measured: F21, F31. */
  private claude(run: CliRun): { ok: boolean; exitCode: number; message: string } {
    const no = (message: string) => ({ ok: false, exitCode: 1, message });
    const [, verb, name = ""] = run.args;
    if (verb === "add" && run.args[2] === "--web") return { ok: true, exitCode: 0, message: "Added" };
    const servers = this.stored(run.harness, run.args[run.args.indexOf("--scope") + 1]!);
    if (verb === "remove") {
      if (!Object.hasOwn(servers, name)) return no(`No MCP server named ${name}`);
      delete servers[name];
      return { ok: true, exitCode: 0, message: "Removed" };
    }
    if (verb !== "add-json" || run.args[3] !== "-") return no("unexpected command");
    if (Object.hasOwn(servers, name)) return no(`MCP server ${name} already exists`);
    if (run.args.includes("--client-secret") && !run.env?.MCP_CLIENT_SECRET) return no("Set MCP_CLIENT_SECRET env var instead.");
    servers[name] = JSON.parse(run.stdin!);
    return { ok: true, exitCode: 0, message: "Added" };
  }

  deps(): ServersDeps {
    return {
      sessions: {
        get: async (scope) => ("harness" in scope ? Object.assign(this.session, { kind: "child", cwd: extProbeCwd(), repoKey: null, taskId: undefined }) : this.session),
        turnOpen: () => this.turnOpen,
        hasConversation: () => this.conversation,
        holdOpen: (_s, until, owner) => void (until === 0 ? this.holds.delete(owner) : this.holds.set(owner, until)),
        live: () => [this.session],
      },
      childOnAccount: async (id) => {
        this.log.push(`child ${id}`);
        return this.child;
      },
      approvals: {
        chainFor: async () => this.chain,
        approve: async (_s, a) => void this.log.push(`approve ${a.name}`),
        reject: async (_s, a) => void this.log.push(`reject ${a.name}`),
        guardedReconnect: async (s, name) => {
          this.log.push(`guarded ${name}`);
          if (this.notApproved.has(name)) throw new ExtError("ext-changed", "not approved");
          await s.call("reconnect", { name });
        },
        mayEnable: async (_s, name) => !this.notApproved.has(name),
      },
      census: { stored: async () => this.census, scheduleRefresh: (id) => void this.log.push(`census ${id}`) },
      notices: {
        noteStatus: async (_s, rows) => void this.log.push(`noted ${rows.length}`),
        changed: (id) => void this.log.push(`changed ${id}`),
      },
      config: {
        readStoredServer: async (harness, scope, name) => {
          const servers = this.stored(harness.id, scope);
          return Object.hasOwn(servers, name) ? structuredClone(servers[name]) : null;
        },
        // Every folder of the task is a worktree of REPO.
        resolveRepoRoots: async (cwd) => ({ top: cwd, main: REPO, bare: false }),
      },
      cli: {
        during: async (folder, work) => {
          const first = this.runs.length;
          try {
            return await work();
          } finally {
            this.together.push([folder, this.runs.length - first]);
          }
        },
        run: async (harness, a) => {
          const run: CliRun = { harness: harness.id, ...a };
          this.runs.push(run);
          const failure = this.cliFail(run);
          const result = failure && !failure.done ? null : this.claude(run);
          return failure ? { ok: false, exitCode: failure.exitCode, message: failure.message, ...(failure.unknown ? { unknown: true as const } : {}) } : result!;
        },
      },
      accountWrite: (() => {
        const write = async <T>(id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>, opts?: AccountWriteOptions): Promise<T> => {
          const writeAccount = this.first ?? id;
          this.log.push(`lock ${writeAccount}`);
          this.gated.push({ how: "write", predict: opts?.predict, touched: opts?.touched });
          const result = await fn({ writeAccount, members: [...new Set([writeAccount, id])], mirrorsSettings: true });
          this.log.push("mirror");
          return result;
        };
        return Object.assign(write, {
          check: async (id: string, opts?: AccountWriteOptions) => {
            this.log.push(`check ${id}`);
            this.gated.push({ how: "check", predict: opts?.predict, touched: opts?.touched });
            if (this.replaces) throw new ExtError("ext-stack-replaces", "the copy would replace", { replaces: [], accept: "x" });
          },
          withCopy: async <T>(id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>, opts?: AccountWriteOptions) => {
            const result = await write(id, fn, opts);
            this.gated.at(-1)!.how = "withCopy";
            return { result, ...structuredClone(this.copy) };
          },
        });
      })(),
      lockAccount: async (id, fn) => {
        this.log.push(`own lock ${id}`);
        return fn();
      },
      dataDir: this.dataDir,
      processTable: this.table,
      afterChange: async (harnessId, change, acting) => {
        this.log.push("after");
        this.changes.push({ harnessId, change, acting });
        return { waiting: 2, held: true };
      },
      claimServerSwitch: async (id, key, name, enabled) => {
        this.log.push(`claim ${id} ${key} ${name}`);
        this.claimed.push([name, enabled]);
      },
      getTask: async (id) => (id === "t1" ? this.task : null),
      getHarness: async (id) => this.accounts.get(id)?.harness ?? null,
      isTrusted: async () => this.trusted,
      context: async (scope) => ({
        harnessId: "a",
        harnessLabel: "Account a",
        email: null,
        taskId: "task" in scope ? scope.task : null,
        answeredBy: "files",
        project: "harness" in scope ? "account" : this.project,
        scopes: "task" in scope && this.project === "listed" ? ["user", "local", "project"] : ["user"],
        turnOpen: this.turnOpen,
        hasConversation: this.conversation,
        claudeVersion: null,
        stack: this.first ? { writeAccount: this.first, members: [this.first, "a"], mirrorsSettings: true } : null,
      }),
      resolveFolder: async (p) => p,
      readAccountJson: async (file) => {
        const account = [...this.accounts.values()].find((x) => path.dirname(file) === x.harness.home);
        return { mcpServers: account?.user ?? {}, projects: { [REPO]: { mcpServers: account?.local ?? {}, ...account?.switches } } };
      },
      now: () => this.now,
      timers: {
        set: (fn, ms) => {
          this.timers.set((this.timerSeq += 1), { at: this.now + ms, fn });
          return this.timerSeq;
        },
        clear: (id) => void this.timers.delete(id as number),
      },
    };
  }
}

let w: World;
let servers: ReturnType<typeof makeServers>;
const fresh = (): void => {
  w = new World();
  servers = makeServers(w.deps());
};
beforeEach(fresh);

async function refused(p: Promise<unknown>, code: ExtErrorCode): Promise<InstanceType<typeof ExtError>> {
  const err = (await rejectionOf(p)) as InstanceType<typeof ExtError>;
  expect(err).toBeInstanceOf(ExtError);
  expect(err.code).toBe(code);
  return err;
}
async function until(what: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    if (what()) return;
    await Bun.sleep(1);
  }
  throw new Error("it did not happen");
}
const entry = (name: string, state: ClassifiedEntry["state"], over: Partial<ClassifiedEntry> = {}): ClassifiedEntry => ({
  folder: TREE, fileKey: REPO, name, entry: { command: "npx", args: [name] }, fingerprint: `fp-${name}`, state, ...over,
});
const named = (rows: ServerRow[], name: string): ServerRow[] => rows.filter((r) => r.name === name);
/** What `ClaudeCli.run` says of a command it stopped, short of the sentence that tells the person to check. */
const UNSEEN = "Claude Code did not finish within 120 seconds and was stopped.";
const CHECK_FIRST = "The change may have been made: check before you try again.";
const one = (rows: ServerRow[], name: string): ServerRow => {
  const found = named(rows, name);
  expect(found.map((r) => r.name)).toEqual([name]);
  return found[0]!;
};

/* ── The list ───────────────────────────────────────────────────────────── */

describe("list", () => {
  test("while git cannot say the repository, a secret of any repository's server of that name is out of its error", async () => {
    const deps = w.deps();
    servers = makeServers({ ...deps, readAccountJson: async () => ({ projects: { "/work/main": { mcpServers: { acme: ACME } } } }) });
    w.session.rows = [{ name: "acme", status: "failed", error: `refused ${SECRET}`, scope: "local", source: "local", config: { type: "http", url: ACME.url } }] as RawRow[];
    Object.assign(w.session, { repoKey: null, repoUnknown: true });
    const { error } = one((await servers.list(TASK)).servers, "acme");
    expect(error).toStartWith("refused");
    expect(error).not.toContain(SECRET);
  });

  test("a repository's server whose file has no known key says why nothing can be decided about it", async () => {
    w.chain = [entry("docs", "pending-new", { fileKey: null })];
    expect(one((await servers.list(TASK)).servers, "docs").error).toContain("git could not say which repository this folder belongs to");
  });

  test("a row per source with its scope and what may be done with it, and no secret in any of them", async () => {
    const a = w.accounts.get("a")!;
    a.user = { acme: ACME, tool: LOCAL_TOOL };
    a.local = { mine: http("https://needs-auth.example.invalid/mcp") };
    w.session.rows = [
      { name: "acme", status: "connected", scope: "user", source: "user", config: ACME, tools: ["x", "y"], serverInfo: { name: "acme", version: "3" } },
      { name: "tool", status: "failed", error: "gone", scope: "user", source: "user", config: LOCAL_TOOL },
      { name: "mine", status: "needs-auth", scope: "local", source: "local", config: a.local.mine as object },
      { name: "plugin:tickets:api", status: "connected", scope: "dynamic", source: "plugin", config: http("https://tickets.example.invalid/mcp") },
      { name: "claude.ai Notes", status: "connected", scope: "claudeai", source: "claudeai", config: { type: "claudeai-proxy", url: "https://notes.example.invalid", id: "1" } },
      { name: "corp", status: "disabled", scope: "managed", source: "managed", config: http("https://corp.example.invalid") },
    ];
    const answer = await servers.list(TASK);
    const rows = answer.servers;
    expect(rows).toHaveLength(6);
    expect(one(rows, "acme")).toMatchObject({ source: "user", sourceLabel: "All my projects", scope: "user", status: "connected", toolCount: 2, serverVersion: "3" });
    // Its header is the user's own credential, so there is no sign-in to take back.
    expect(one(rows, "acme").actions).toEqual(["edit", "remove", "disable", "reconnect"]);
    // A status row leaves `env` out; the stored entry does not, or an edit could not show the names it keeps.
    const env = (one(rows, "tool").config as { env?: Record<string, string> }).env!;
    expect(Object.keys(env)).toEqual(["TOOL_TOKEN", "MODE"]);
    expect(one(rows, "tool")).toMatchObject({ status: "failed", error: "gone" });
    expect(one(rows, "mine")).toMatchObject({ source: "local", scope: "local", actions: ["edit", "remove", "disable", "reconnect", "sign-in"] });
    expect(one(rows, "plugin:tickets:api")).toMatchObject({ source: "plugin", sourceLabel: "tickets", scope: null, actions: ["disable", "reconnect", "sign-out"] });
    expect(one(rows, "claude.ai Notes")).toMatchObject({ source: "claudeai", scope: null, actions: ["disable", "reconnect"] });
    expect(one(rows, "corp")).toMatchObject({ source: "managed", scope: null, status: "disabled", actions: ["enable"] });
    expect(JSON.stringify(answer)).not.toContain("secret-value");
    expect(answer).toMatchObject({ context: { answeredBy: "live", claudeVersion: "2.1.350" }, strict: null, holdOff: false, censusAt: null });
    expect(w.log).toContain("noted 6");
  });

  test("an account offers no on/off and no project rows", async () => {
    w.accounts.get("a")!.user = { acme: ACME };
    w.chain = [entry("planted", "pending-new")];
    w.session.rows = [{ name: "acme", status: "connected", scope: "user", config: ACME }];
    const { servers: rows } = await servers.list(ACCOUNT);
    expect(rows.map((r) => [r.name, r.actions])).toEqual([["acme", ["edit", "remove", "reconnect"]]]);
  });

  test("held, changed, rejected and approved project servers come from the chain, because the status leaves them out (F4)", async () => {
    w.conversation = true;
    const planted = { command: "npx", args: ["--token", "shown-as-written"] };
    w.chain = [
      entry("new", "pending-new", { entry: planted }),
      entry("changed", "pending-changed"),
      entry("no", "rejected"),
      entry("yes", "approved"),
      entry("vars", "approved", { entry: { command: "npx", env: { A: "${A}" } } }),
      entry("above", "approved", { folder: "/work", fileKey: "/work" }),
      entry("twice", "approved"),
      entry("twice", "pending-new", { folder: "/work", fingerprint: "other" }),
      entry("lost", "pending-new", { fileKey: null }),
    ];
    const { servers: rows } = await servers.list(TASK);
    expect(one(rows, "new")).toMatchObject({
      status: "held-new", sourceLabel: TREE, actions: ["approve", "reject"],
      project: { state: "new", folder: TREE, fingerprint: "fp-new", entry: planted, liveConnect: true },
    });
    expect(JSON.stringify(one(rows, "new").config)).not.toContain("shown-as-written");
    expect(one(rows, "changed")).toMatchObject({ status: "held-changed", actions: ["approve", "reject"], project: { state: "changed" } });
    expect(one(rows, "no")).toMatchObject({ status: "rejected", actions: ["approve"] });
    // Approving a rejected one starts the file's entry, so that is what is sent with it.
    expect(one(rows, "no").project!.entry).toBeDefined();
    expect(one(rows, "yes").project!.entry).toBeUndefined();
    expect(one(rows, "yes")).toMatchObject({ status: "approved-waiting", scope: "project", actions: ["edit", "remove", "reject"], project: { connects: "apply" } });
    expect(one(rows, "vars").project).toMatchObject({ liveConnect: false, connects: "restart" });
    // `claude mcp` writes no file of a parent folder.
    expect(one(rows, "above")).toMatchObject({ scope: null, sourceLabel: "/work", actions: ["reject"] });
    expect(named(rows, "twice").map((r) => [r.sourceLabel, r.status, r.project!.liveConnect, r.project!.connects])).toEqual([
      [TREE, "approved-waiting", false, "restart"],
      ["/work", "held-new", false, undefined],
    ]);
    // Without its repository an answer has nothing to be kept under.
    expect(one(rows, "lost").actions).toEqual([]);
  });

  test("when an approved server starts: now, after Apply now, at the turn's end, or with the next session", async () => {
    w.chain = [entry("yes", "approved")];
    const connects = async () => one((await servers.list(TASK)).servers, "yes").project!.connects;
    expect(await connects()).toBe("now");
    w.conversation = true;
    expect(await connects()).toBe("apply");
    w.turnOpen = true;
    expect(await connects()).toBe("turn-end");
    w.session.kind = "child";
    expect(await connects()).toBe("restart");
  });

  test("a strict launch: Agetor's loads it after a restart; the account's own --strict-mcp-config loads it in no session", async () => {
    w.chain = [entry("yes", "approved")];
    const connects = async () => one((await servers.list(TASK)).servers, "yes").project!.connects;
    w.session.caps = caps({}, { strict: true, reason: "unreadable" });
    expect(await connects()).toBe("restart");
    // The user's own flag: a restart would start it the same way, so "Restart session" is not offered for it.
    w.session.caps = caps({}, { strict: true });
    expect(await connects()).toBe("not-in-session");
    w.session.caps = caps({}, { strict: true, reason: "switched-off" });
    expect(await connects()).toBe("not-in-session");
    w.session.kind = "child";
    expect(await connects()).toBe("not-in-session");
  });

  test("a running project server: approved, changed underneath, held yet started, gone from its file, connected live", async () => {
    const row = (name: string, over: Partial<RawRow> = {}): RawRow => ({ name, status: "connected", scope: "project", source: "project", config: { command: "npx" }, ...over });
    w.session.caps = caps({ dynamic: [{ name: "live", fingerprint: "fp-live" }] }, { disabledMcpjsonServers: ["sneaky"] });
    w.session.rows = [row("ok"), row("changed"), row("sneaky"), row("gone"), row("live", { scope: "dynamic", source: "dynamic" }), row("given", { scope: "dynamic", source: "dynamic" })];
    w.chain = [entry("ok", "approved"), entry("changed", "pending-changed"), entry("sneaky", "pending-new"), entry("live", "approved")];
    const { servers: rows } = await servers.list(TASK);
    expect(one(rows, "ok")).toMatchObject({ source: "project", scope: "project", project: { state: "approved" }, actions: ["edit", "remove", "reject", "disable", "reconnect"] });
    // The approved copy runs on; nothing that would start the new definition is offered.
    expect(one(rows, "changed")).toMatchObject({ status: "connected", project: { state: "changed" }, actions: ["approve", "reject", "disable"] });
    expect(one(rows, "sneaky").violation).toBe(true);
    expect(one(rows, "ok").violation).toBeUndefined();
    expect(one(rows, "gone")).toMatchObject({ status: "removed-from-file", actions: ["disable"] });
    expect(one(rows, "live")).toMatchObject({ source: "project", project: { state: "approved" } });
    expect(one(rows, "given")).toMatchObject({ source: "dynamic", scope: null });
    // Off while its file changed: switching it on would start the new definition.
    w.session.row("changed").status = "disabled";
    expect(one((await servers.list(TASK)).servers, "changed").actions).toEqual(["approve", "reject"]);
  });

  test("a project server that needs a sign-in offers it only while its definition is approved", async () => {
    w.session.rows = ["ok", "changed"].map((name) => ({ name, status: "needs-auth" as const, scope: "project", source: "project", config: MOVED }));
    w.chain = [entry("ok", "approved"), entry("changed", "pending-changed")];
    const { servers: rows } = await servers.list(TASK);
    expect(one(rows, "ok").actions).toContain("sign-in");
    expect(one(rows, "changed").actions).toEqual(["approve", "reject", "disable"]);
  });

  test("the pipeline's own server has no action, and is that only on a pipeline step", async () => {
    w.session.rows = [{ name: "pipeline", status: "connected", scope: "dynamic", source: "dynamic", config: http("http://127.0.0.1:1/mcp/pipeline/x", { headers: { Authorization: `Bearer ${SECRET}` } }) }];
    w.session.rows[0]!.name = PIPELINE_MCP_SERVER_NAME;
    expect(one((await servers.list(TASK)).servers, PIPELINE_MCP_SERVER_NAME).source).toBe("dynamic");
    w.task.pipelineParentId = "parent";
    const answer = await servers.list(TASK);
    expect(one(answer.servers, PIPELINE_MCP_SERVER_NAME)).toMatchObject({ source: "pipeline", displayName: "Pipeline step tools", scope: null, actions: [] });
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    // Switched off in a terminal: it can be switched on again, and nothing else.
    w.session.rows[0]!.status = "disabled";
    expect(one((await servers.list(TASK)).servers, PIPELINE_MCP_SERVER_NAME).actions).toEqual(["enable"]);
  });

  test("a hidden connector and an unidentified plugin server come from the stored check, unless the session lists them", async () => {
    w.census = {
      checkedAt: 77,
      hidden: [{ connector: "claude.ai Tickets", plugin: "tickets", server: "plugin:tickets:api", picked: false }],
      unidentified: [{ plugin: "notes", server: "plugin:notes:api" }],
      connectors: ["claude.ai Tickets", "claude.ai Other"],
    };
    // This session was not started without it, so it is not hidden here, whatever the plugin's server does.
    w.session.rows = [{ name: "plugin:tickets:api", status: "connected", source: "plugin" }];
    expect(named((await servers.list(TASK)).servers, "claude.ai Tickets")).toEqual([]);
    w.session.caps = caps({}, { deniedMcpServers: [{ serverName: "claude.ai Tickets" }] });
    w.session.rows = [];
    const answer = await servers.list(TASK);
    expect(answer.censusAt).toBe(77);
    expect(one(answer.servers, "claude.ai Tickets")).toMatchObject({ source: "claudeai", status: "hidden", hidden: { plugin: "tickets", server: "plugin:tickets:api" }, actions: [] });
    expect(one(answer.servers, "plugin:notes:api")).toMatchObject({ source: "plugin", status: "unidentified", candidates: ["claude.ai Other"], actions: ["pick-connector"] });
    // A duplicate seen on a live session before any check ran.
    w.census.checkedAt = 0;
    const unchecked = await servers.list(TASK);
    expect(unchecked.censusAt).toBeNull();
    expect(one(unchecked.servers, "claude.ai Tickets").status).toBe("hidden");
    w.session.rows = [{ name: "claude.ai Tickets", status: "connected", scope: "claudeai" }, { name: "plugin:notes:api", status: "connected", source: "plugin" }];
    expect((await servers.list(TASK)).servers.map((r) => r.status)).toEqual(["connected", "connected"]);
  });

  test("a connector the user picked can be picked again or shown again; one found by its address cannot", async () => {
    w.census = {
      checkedAt: 77,
      hidden: [
        { connector: "claude.ai Tickets", plugin: "tickets", server: "plugin:tickets:api", picked: true },
        { connector: "claude.ai Found", plugin: "found", server: "plugin:found:api", picked: false, address: "https://found.example.invalid/mcp" },
        { connector: "claude.ai Tickets", plugin: "desk", server: "plugin:desk:api", picked: true },
      ],
      unidentified: [],
      connectors: ["claude.ai Tickets", "claude.ai Found", "claude.ai Other"],
    };
    w.session.caps = caps({}, { deniedMcpServers: [{ serverName: "claude.ai Tickets" }, { serverName: "claude.ai Found" }] });
    const rows = (await servers.list(TASK)).servers;
    expect(one(rows, "claude.ai Tickets")).toMatchObject({
      status: "hidden", hidden: { picked: true }, candidates: ["claude.ai Tickets", "claude.ai Other"], actions: ["pick-connector", "clear-pick"],
      pickedFor: ["plugin:tickets:api", "plugin:desk:api"],
    });
    expect(one(rows, "claude.ai Found")).toMatchObject({ status: "hidden", actions: [] });
    expect(one(rows, "claude.ai Found")).not.toHaveProperty("candidates");
    // Nothing else to choose: the pick can still be taken back.
    w.census.connectors = ["claude.ai Tickets", "claude.ai Found"];
    expect(one((await servers.list(TASK)).servers, "claude.ai Tickets").actions).toEqual(["clear-pick"]);
    // Picked while this session ran, which still lists the connector: the pick can be taken back before a restart.
    w.session.caps = caps();
    w.session.rows = [{ name: "claude.ai Tickets", status: "connected", scope: "claudeai" }, { name: "claude.ai Found", status: "connected", scope: "claudeai" }];
    const running = (await servers.list(TASK)).servers;
    expect(one(running, "claude.ai Tickets").actions).toEqual(["disable", "reconnect", "clear-pick"]);
    // It has no `hidden`: the row names the plugin servers it was picked for, so taking the pick back needs no census read.
    expect(one(running, "claude.ai Tickets")).not.toHaveProperty("hidden");
    expect(one(running, "claude.ai Tickets").pickedFor).toEqual(["plugin:tickets:api", "plugin:desk:api"]);
    expect(one(running, "claude.ai Found").actions).toEqual(["disable", "reconnect"]);
    expect(one(running, "claude.ai Found")).not.toHaveProperty("pickedFor");
  });

  test("a strict launch says why; the switch and the user's own strict flag are not that", async () => {
    w.session.caps = caps({}, { strict: true, reason: "unreadable" });
    w.chain = "unknown";
    expect(await servers.list(TASK)).toMatchObject({ strict: "unreadable", holdOff: false });
    w.session.caps = caps({}, { reason: "switched-off" });
    expect(await servers.list(TASK)).toMatchObject({ strict: null, holdOff: true });
    w.session.caps = caps({}, { strict: true });
    expect(await servers.list(TASK)).toMatchObject({ strict: null, holdOff: false });
  });

  test("on a backup account, what only it stores is its own: offered for edit and remove, and marked", async () => {
    w.first = "first";
    w.accounts.get("first")!.user = { acme: ACME };
    w.accounts.get("a")!.user = { acme: ACME, own: LOCAL_TOOL };
    w.accounts.get("a")!.local = { mine: MOVED };
    w.session.rows = [
      { name: "acme", status: "connected", scope: "user", config: ACME },
      { name: "own", status: "connected", scope: "user", config: LOCAL_TOOL },
      { name: "mine", status: "connected", scope: "local", config: MOVED },
    ];
    const { servers: rows } = await servers.list(TASK);
    expect(one(rows, "acme")).not.toHaveProperty("own");
    expect(one(rows, "acme").actions).toContain("edit");
    expect(one(rows, "own")).toMatchObject({ own: true, scope: "user", actions: ["edit", "remove", "disable", "reconnect"] });
    // Its stored entry, as on any other row: a status row leaves `env` out.
    expect(Object.keys((one(rows, "own").config as { env: object }).env)).toEqual(["TOOL_TOKEN", "MODE"]);
    expect(one(rows, "mine")).toMatchObject({ own: true, scope: "local" });
    // Outside a stack nothing is anybody else's.
    w.first = null;
    expect((await servers.list(TASK)).servers.filter((r) => r.own)).toEqual([]);
  });

  test("a stored server the session has not loaded is listed, to edit or remove, and never as connected or failed", async () => {
    const a = w.accounts.get("a")!;
    a.user = { acme: ACME, later: MOVED, both: LOCAL_TOOL };
    a.local = { both: MOVED };
    // `later` was added outside the session; `both` runs as the local one, so the user's one of that name is not loaded.
    w.session.rows = [{ name: "acme", status: "connected", scope: "user", config: ACME }, { name: "both", status: "connected", scope: "local", config: MOVED }];
    const { servers: rows } = await servers.list(TASK);
    expect(one(rows, "later")).toMatchObject({ source: "user", scope: "user", status: "not-loaded", toolCount: null, actions: ["edit", "remove"] });
    expect(named(rows, "both").map((r) => [r.scope, r.status])).toEqual([["local", "connected"], ["user", "not-loaded"]]);
    expect(JSON.stringify(rows)).not.toContain("secret-value");
    // A strict launch loads none of them: each is still there to edit.
    w.session.caps = caps({}, { strict: true, reason: "unreadable" });
    w.session.rows = [];
    const strict = await servers.list(TASK);
    expect(strict.servers.map((r) => [r.name, r.scope, r.status])).toEqual([
      ["acme", "user", "not-loaded"], ["later", "user", "not-loaded"], ["both", "user", "not-loaded"], ["both", "local", "not-loaded"],
    ]);
    // An account offers only its own scope.
    w.session.caps = caps();
    expect(one((await servers.list(ACCOUNT)).servers, "later").actions).toEqual(["edit", "remove"]);
  });

  test("a session that ended while it was asked is asked for once more, and only once", async () => {
    let left = 1;
    w.session.fail.status = () => (left-- > 0 ? new ExtError("ext-no-session", "gone") : undefined);
    expect((await servers.list(TASK)).servers).toEqual([]);
    w.session.fail.status = () => new ExtError("ext-no-session", "gone");
    await refused(servers.list(TASK), "ext-no-session");
  });
});

/* ── Add ────────────────────────────────────────────────────────────────── */

describe("add", () => {
  const requests: ServerAddRequest[] = [
    { definition: ACME, name: "acme" },
    { json: JSON.stringify({ acme: ACME }) },
    { line: `claude mcp add --transport http acme https://acme.example.invalid/mcp -H "Authorization: Bearer ${SECRET}"` },
  ];
  for (const scope of ["user", "local", "project"] as const) {
    test(`a definition, JSON and a line, for ${scope}: add-json on stdin, nothing secret in the arguments, one afterChange`, async () => {
      for (const request of requests) {
        fresh();
        expect(await servers.add(TASK, { ...request, scope })).toEqual({ ok: true, waiting: 2, held: true, added: ["acme"], failed: [] });
        expect(w.runs).toHaveLength(1);
        const run = w.runs[0]!;
        expect(run.args).toEqual(["mcp", "add-json", "acme", "-", "--scope", scope]);
        expect(JSON.parse(run.stdin!)).toEqual(ACME as never);
        // What the runner takes out of Claude's own messages.
        expect(run.secrets!.some((s) => s.includes(SECRET))).toBe(true);
        expect(run.cwd).toBe(scope === "user" ? undefined : TREE);
        expect(w.changes).toEqual([{ harnessId: "a", change: { kind: "config" }, acting: w.session }]);
        expect(w.log).toEqual(["lock a", "mirror", "after"]);
      }
    });
  }

  test("the scope is the request's, else the line's, else the user's; the request's name wins", async () => {
    await servers.add(TASK, { line: "claude mcp add -s local tool -- npx tool" });
    await servers.add(TASK, { line: "claude mcp add -s local tool -- npx tool", scope: "project", name: "renamed" });
    await servers.add(ACCOUNT, { line: "claude mcp add tool -- npx tool" });
    expect(w.runs.map((r) => [r.args[2], r.args[5]])).toEqual([["tool", "local"], ["renamed", "project"], ["tool", "user"]]);
  });

  test("local and project need a trusted task with one repository that has started", async () => {
    const add = (scope: ExtScope, to: "local" | "project") => servers.add(scope, { definition: ACME, name: "acme", scope: to });
    await refused(add(ACCOUNT, "local"), "invalid");
    w.project = "multi-repository";
    await refused(add(TASK, "project"), "invalid");
    w.project = "not-started";
    await refused(add(TASK, "local"), "invalid");
    w.project = "listed";
    w.trusted = false;
    await refused(add(TASK, "local"), "ext-not-trusted");
    await refused(add(TASK, "project"), "ext-not-trusted");
    expect(w.runs).toEqual([]);
    expect((await servers.add(TASK, { definition: ACME, name: "acme", scope: "user" })).added).toEqual(["acme"]);
  });

  test("a client secret goes in the environment, never in the arguments, and only with an address", async () => {
    await servers.add(TASK, { definition: MOVED, name: "x", clientSecret: "client-secret-1" });
    expect(w.runs[0]).toMatchObject({ args: ["mcp", "add-json", "x", "-", "--scope", "user", "--client-secret"], env: { MCP_CLIENT_SECRET: "client-secret-1" }, secrets: ["client-secret-1"] });
    await refused(servers.add(TASK, { definition: LOCAL_TOOL, name: "y", clientSecret: "client-secret-1" }), "invalid");
    await refused(servers.add(TASK, { line: "claude mcp add --transport http --client-secret z https://z.example.invalid/mcp" }), "invalid");
    expect(w.runs).toHaveLength(1);
  });

  test("what Claude would refuse, or store wrongly, is refused before it runs", async () => {
    const bad: [string, ServerAddRequest][] = [
      ["no name", { definition: ACME }],
      ["a bad name", { definition: ACME, name: "two words" }],
      ["an option for a name", { definition: ACME, name: "-e" }],
      ["no command and no address", { definition: { args: [] } as never, name: "x" }],
      ["a mask", { definition: http("https://x.example.invalid", { headers: { A: "•••" } }), name: "x" }],
      ["two forms", { definition: ACME, name: "x", json: "{}" } as never],
      ["one name for two servers", { json: JSON.stringify({ a: LOCAL_TOOL, b: LOCAL_TOOL }), name: "x" }],
      ["broken JSON", { json: "{" }],
      ["another command", { line: "rm -rf /" }],
      ["an unknown scope", { definition: ACME, name: "x", scope: "managed" as never }],
      ["more than Claude reads", { definition: { type: "stdio", command: "x", env: { A: "y".repeat(1024 * 1024) } }, name: "x" }],
    ];
    for (const [what, request] of bad) {
      const err = await rejectionOf(servers.add(TASK, request));
      expect([what, (err as { code?: string }).code]).toEqual([what, "invalid"]);
    }
    expect([w.runs, w.changes]).toEqual([[], []]);
  });

  test("several servers: the refused are named beside the added; none added is a failure that changes nothing", async () => {
    w.accounts.get("a")!.user = { here: LOCAL_TOOL };
    const json = JSON.stringify({ mcpServers: { here: LOCAL_TOOL, fresh: LOCAL_TOOL } });
    expect(await servers.add(TASK, { json })).toMatchObject({ added: ["fresh"], failed: [{ name: "here", error: "MCP server here already exists" }] });
    expect(w.changes).toHaveLength(1);
    w.log = [];
    const err = await refused(servers.add(TASK, { json }), "ext-claude-failed");
    expect(err.message).toContain("fresh: MCP server fresh already exists");
    expect(w.log).toEqual(["lock a"]);
  });

  test("a command stopped before it answered counts as done when the entry is there", async () => {
    w.cliFail = () => ({ exitCode: -1, message: UNSEEN, done: true, unknown: true });
    expect((await servers.add(TASK, { definition: ACME, name: "acme" })).added).toEqual(["acme"]);
    // One that printed more than is read ended with its own exit code, and its answer is just as unknown.
    w.cliFail = () => ({ exitCode: 0, message: "Claude Code printed more than Agetor reads, so its answer is not known.", done: true, unknown: true });
    expect((await servers.add(TASK, { definition: ACME, name: "printed" })).added).toEqual(["printed"]);
    // One that could not start did nothing.
    w.changes = [];
    w.cliFail = () => ({ exitCode: -1, message: "Claude Code could not be started: no such file" });
    expect((await refused(servers.add(TASK, { definition: ACME, name: "other" }), "ext-claude-failed")).message).not.toContain(CHECK_FIRST);
    expect(w.changes).toEqual([]);
  });

  test("a command stopped before it answered, with no entry there yet, may still store it: sessions are told and the person checks first", async () => {
    w.cliFail = () => ({ exitCode: -1, message: UNSEEN, unknown: true });
    const err = await refused(servers.add(TASK, { definition: ACME, name: "late" }), "ext-claude-failed");
    expect(err.message).toBe(`${UNSEEN} ${CHECK_FIRST}`);
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config" }]);
    // Beside one that was added, it is named with the same advice.
    w.cliFail = (r) => (r.args[2] === "late" ? { exitCode: -1, message: UNSEEN, unknown: true } : undefined);
    const json = JSON.stringify({ mcpServers: { late: LOCAL_TOOL, fresh: LOCAL_TOOL } });
    expect(await servers.add(TASK, { json })).toMatchObject({ added: ["fresh"], failed: [{ name: "late", error: `${UNSEEN} ${CHECK_FIRST}` }] });
  });

  test("a stored change is not reported as failed because sessions could not be told", async () => {
    servers = makeServers({ ...w.deps(), afterChange: () => Promise.reject(new Error("no")) });
    expect(await servers.add(TASK, { definition: ACME, name: "acme" })).toMatchObject({ added: ["acme"], waiting: 1, held: false });
  });
});

/* ── Edit and remove ────────────────────────────────────────────────────── */

describe("edit", () => {
  beforeEach(() => {
    w.accounts.get("a")!.user = { acme: structuredClone(ACME), tool: structuredClone(LOCAL_TOOL) };
  });
  const stored = (name: string): unknown => w.accounts.get("a")!.user[name];

  test("removes, then adds; a mask keeps its stored value, what is left out is gone; running sessions reconnect it", async () => {
    const next = { ...MOVED, headers: { Authorization: EXT_MASK, "X-New": "1" } } as McpServerDefinition;
    // Its header is its own credential, so no sign-in was lost with the old entry.
    expect(await servers.edit(TASK, "acme", { definition: next, scope: "user" })).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.runs.map((r) => r.args)).toEqual([["mcp", "remove", "acme", "--scope", "user"], ["mcp", "add-json", "acme", "-", "--scope", "user"]]);
    expect(stored("acme")).toEqual({ ...MOVED, headers: { Authorization: `Bearer ${SECRET}`, "X-New": "1" } });
    expect(w.changes).toEqual([{ harnessId: "a", change: { kind: "config", reconnect: ["acme"] }, acting: w.session }]);

    // What the confirmation showed is what is stored: no `env`, so none.
    await servers.edit(TASK, "tool", { definition: { type: "stdio", command: "bunx", args: ["tool"] }, scope: "user" });
    expect(stored("tool")).toEqual({ type: "stdio", command: "bunx", args: ["tool"] });
    // And no `headers`: the old token does not go to the new address.
    await servers.edit(TASK, "acme", { definition: http("https://elsewhere.example.invalid/mcp"), scope: "user" });
    expect(stored("acme")).toEqual(http("https://elsewhere.example.invalid/mcp"));
    expect(JSON.stringify(w.accounts.get("a")!.user)).not.toContain(SECRET);
  });

  test("the old entry is kept in the data folder while it is replaced, and goes once the new one is stored", async () => {
    const files = (): string[] => leftoverServerEdits(w.dataDir, byId("a"), []).map((l) => l.file);
    let during: string[] = [];
    let leftDuring: string[] = ["not looked at"];
    w.cliFail = (r) => {
      if (r.args[1] === "add-json") [during, leftDuring] = [journalFiles(w.dataDir), files()];
      return undefined;
    };
    await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    expect(during).toHaveLength(1);
    // Between its remove and its add the name is missing on purpose: the list does not call this edit a failed one.
    expect(leftDuring).toEqual([]);
    expect(files()).toEqual([]);
    // Neither the new entry nor the old one could be stored: the copy stays, and the message says where, never what.
    w.cliFail = (r) => (r.args[1] === "add-json" ? { exitCode: 1, message: "disk full" } : undefined);
    const err = await refused(servers.edit(TASK, "acme", { definition: ACME, scope: "user" }), "ext-claude-failed");
    expect(files()).toHaveLength(1);
    expect(err.message).toContain(files()[0]!);
    expect(err.message).not.toContain("moved.example");
    // The list names it, where nothing else would show the server any more; Remove drops the copy.
    expect(one((await servers.list(TASK)).servers, "acme")).toMatchObject({ status: "failed", scope: null, actions: ["remove"] });
    expect(one((await servers.list(TASK)).servers, "acme").error).toContain(files()[0]!);
  });

  test("when the old entry cannot be kept, nothing is removed", async () => {
    // A file where the folder should be.
    mkdirSync(w.dataDir, { recursive: true });
    writeFileSync(path.join(w.dataDir, SERVER_EDITS_DIR), "");
    expect((await rejectionOf(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" })) as Error).message).toBe("The old entry could not be saved first, so nothing was changed.");
    expect(w.runs).toEqual([]);
    expect(stored("acme")).toEqual(ACME);
  });

  test("when the add fails the old entry is put back with its secrets, and nobody is told", async () => {
    w.cliFail = (r) => (r.args[1] === "add-json" && r.stdin!.includes("moved") ? { exitCode: 1, message: "Invalid configuration" } : undefined);
    const err = await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(err.message).toMatch(/Invalid configuration[\s\S]*put back/);
    expect(stored("acme")).toEqual(ACME);
    expect(w.changes).toEqual([]);
    expect(w.runs).toHaveLength(3);
    // Each of the three may repeat what it was given.
    expect(w.runs.every((r) => r.secrets!.some((s) => s.includes(SECRET)))).toBe(true);
  });

  test("remove, add and put back are one piece of work in the folder, so a task that is closed between them loses no entry", async () => {
    w.accounts.get("a")!.local = { mine: structuredClone(ACME) };
    w.cliFail = (run) => (run.args[1] === "add-json" && run.stdin?.includes("moved") ? { exitCode: 1, message: "Invalid configuration" } : undefined);
    await refused(servers.edit(TASK, "mine", { definition: MOVED, scope: "local" }), "ext-claude-failed");
    expect(w.together).toEqual([[TREE, 3]]);
    expect(w.runs.map((r) => r.restores ?? false)).toEqual([false, false, true]);
  });

  test("a refused add, as when the task is being closed, puts the old entry back too", async () => {
    w.accounts.get("a")!.local = { mine: structuredClone(ACME) };
    const deps = w.deps();
    const run = deps.cli.run;
    servers = makeServers({
      ...deps,
      cli: { ...deps.cli, run: async (harness, a) => {
        if (a.args[1] === "add-json" && !a.restores) throw new ExtError("ext-no-session", "This task is being closed.");
        return run(harness, a);
      } },
    });
    const err = await refused(servers.edit(TASK, "mine", { definition: MOVED, scope: "local" }), "ext-claude-failed");
    expect(err.message).toMatch(/being closed[\s\S]*put back/);
    expect(w.accounts.get("a")!.local).toEqual({ mine: ACME });
  });

  test("a server that may have had a sign-in or a client secret: the answer says what an edit took along", async () => {
    const a = w.accounts.get("a")!;
    const signsIn = http("https://signs.example.invalid/mcp");
    const withClient = { ...signsIn, oauth: { clientId: "client-1" } } as McpServerDefinition;
    const edit = async (old: McpServerDefinition, next: McpServerDefinition, clientSecret?: string) => {
      a.user.signs = structuredClone(old);
      const answer = await servers.edit(TASK, "signs", { definition: next, scope: "user", ...(clientSecret ? { clientSecret } : {}) });
      expect(answer).toMatchObject({ ok: true, waiting: 2, held: true });
      return answer.note ?? "";
    };
    const url = MOVED.url as string;
    const plain = await edit(signsIn, MOVED);
    expect(plain).toContain("sign in to it again");
    expect(plain).not.toContain("client secret");
    const client = await edit(withClient, { ...withClient, url } as McpServerDefinition);
    expect(client).toContain("sign in to it again");
    expect(client).toContain("type it again");
    expect(await edit(withClient, { ...withClient, url } as McpServerDefinition, "client-secret-1")).toBe(plain);
    // Its own header, or a program: there was no sign-in to lose.
    expect(await edit(ACME, { ...ACME, url } as McpServerDefinition)).toBe("");
    expect(await edit(LOCAL_TOOL, { type: "stdio", command: "bunx" })).toBe("");

    // Put back: Claude took the client secret along here too, also when a new one was sent.
    w.cliFail = (r) => (r.args[1] === "add-json" && r.stdin!.includes("moved") ? { exitCode: 1, message: "no" } : undefined);
    a.user.signs = structuredClone(withClient);
    const failed = servers.edit(TASK, "signs", { definition: { ...withClient, url } as McpServerDefinition, scope: "user", clientSecret: "client-secret-1" });
    expect((await refused(failed, "ext-claude-failed")).message).toMatch(/put back[\s\S]*sign in again[\s\S]*client secret, type it again/);
    a.user.signs = structuredClone(signsIn);
    expect((await refused(servers.edit(TASK, "signs", { definition: MOVED, scope: "user" }), "ext-claude-failed")).message).not.toContain("client secret");
  });

  test("when it cannot be put back either, the message says the server is gone and where its old entry is", async () => {
    w.cliFail = (r) => (r.args[1] === "add-json" ? { exitCode: 1, message: "disk full" } : undefined);
    const { message } = await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(message).toContain("it is removed: disk full");
    expect(message).toContain(`A copy of its old entry is in ${path.join(w.dataDir, SERVER_EDITS_DIR)}`);
  });

  test("a failed remove stops the edit; one that was stopped after it removed goes on", async () => {
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: 1, message: "locked" } : undefined);
    await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(stored("acme")).toEqual(ACME);
    expect(w.runs).toHaveLength(1);
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: -1, message: UNSEEN, done: true, unknown: true } : undefined);
    await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    expect(stored("acme")).toMatchObject(MOVED);
    expect(leftoverServerEdits(w.dataDir, byId("a"), [])).toEqual([]);
  });

  test("a remove that ended unseen with the entry still there may still take it away: the old entry's file stays, sessions are told, and the person checks first", async () => {
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: -1, message: "The task was closed before Claude Code had finished, so it was stopped.", unknown: true } : undefined);
    const err = await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(err.message).toBe(`The task was closed before Claude Code had finished, so it was stopped. ${CHECK_FIRST}`);
    const files = leftoverServerEdits(w.dataDir, byId("a"), []);
    expect(files).toHaveLength(1);
    expect(stored("acme")).toEqual(ACME);
    // No add after it: Claude refuses a name that exists (F31).
    expect(w.runs.map((r) => r.args[1])).toEqual(["remove"]);
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config", reconnect: ["acme"] }]);
    // The stored row says so, and no second row of that name says that the entry is gone.
    w.cliFail = () => undefined;
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row).toMatchObject({ status: "not-loaded", scope: "user" });
    expect(row.error).toContain("did not see an edit");
    expect(row.error).toContain(files[0]!.file);
  });

  test("an edit left over in another task's folder is not in this list; one of this folder and an account's are", async () => {
    const leave = async (scope: "user" | "local", cwd: string | undefined, name: string): Promise<void> =>
      (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "a", scope, cwd, name, old: ACME as unknown as Record<string, unknown> })).left();
    await leave("local", "/work/elsewhere", "theirs");
    await leave("local", TREE, "mine");
    await leave("user", undefined, "everyone");
    const failed = (await servers.list(TASK)).servers.filter((r) => r.status === "failed").map((r) => r.name);
    expect(failed.sort()).toEqual(["everyone", "mine"]);
  });

  test("a later remove or edit of the server decides it: the old entry an unseen edit left behind goes, and no start brings it back", async () => {
    const unseenEdit = async (): Promise<void> => {
      w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: -1, message: UNSEEN, unknown: true } : undefined);
      await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
      w.cliFail = () => undefined;
      expect(journalFiles(w.dataDir)).toHaveLength(1);
    };
    await unseenEdit();
    // The user deletes the server: a start must not put its old entry, secrets and all, back.
    await servers.remove(TASK, "acme", "user");
    expect(stored("acme")).toBeUndefined();
    expect(journalFiles(w.dataDir)).toEqual([]);
    await recoverServerEdits({ dataDir: w.dataDir, cli: { ...w.deps().cli, closeFolder: async () => {} }, getHarness: w.deps().getHarness, accounts: async () => [...w.accounts.values()].map((a) => a.harness), config: w.deps().config, table: fakeTable(), log: () => {} });
    expect(stored("acme")).toBeUndefined();

    await servers.add(TASK, { definition: ACME, name: "acme" });
    await unseenEdit();
    await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    expect(stored("acme")).toMatchObject(MOVED);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("an edit's remove that ended unseen and took the entry away later: Remove on the row that is left drops the copy, and no start brings it back", async () => {
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: -1, message: UNSEEN, unknown: true } : undefined);
    await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    w.cliFail = () => undefined;
    // The stopped command ends after all.
    delete w.accounts.get("a")!.user.acme;
    expect(one((await servers.list(TASK)).servers, "acme")).toMatchObject({ status: "failed", scope: null, actions: ["remove"] });
    const runs = w.runs.length;
    expect(await servers.remove(TASK, "acme", "user").catch((e: { code?: string }) => e.code)).toEqual({ ok: true, waiting: 0, held: false });
    // Nothing was stored, so no command ran and no session was told.
    expect([w.runs.length, w.changes.length]).toEqual([runs, 1]);
    expect(journalFiles(w.dataDir)).toEqual([]);
    expect(named((await servers.list(TASK)).servers, "acme")).toEqual([]);
    await recoverServerEdits({ dataDir: w.dataDir, cli: { ...w.deps().cli, closeFolder: async () => {} }, getHarness: w.deps().getHarness, accounts: async () => [...w.accounts.values()].map((a) => a.harness), config: w.deps().config, table: fakeTable(), log: () => {} });
    expect(stored("acme")).toBeUndefined();
    // Nothing left of it at all.
    await refused(servers.remove(TASK, "acme", "user"), "not-found");
  });

  test("a remove of a server an unseen edit left a copy of drops the copy however it ends: unseen, or refused while the entry is still there", async () => {
    for (const failure of [{ exitCode: -1, message: UNSEEN, unknown: true as const }, { exitCode: 1, message: "locked" }]) {
      w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: -1, message: UNSEEN, unknown: true } : undefined);
      await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
      expect(journalFiles(w.dataDir)).toHaveLength(1);
      w.cliFail = (r) => (r.args[1] === "remove" ? failure : undefined);
      await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed");
      expect(journalFiles(w.dataDir)).toEqual([]);
      // Still stored, so a start would have dropped it as well; and one whose remove ended later does not come back.
      expect(stored("acme")).toEqual(ACME);
    }
  });

  test("a backup's own edit that is left over is removed on that account", async () => {
    w.first = "first";
    for (const harnessId of ["a", "first"]) {
      (await openServerEdit({ dataDir: w.dataDir }, { harnessId, scope: "user", cwd: undefined, name: `of-${harnessId}`, old: ACME as unknown as Record<string, unknown> })).left();
    }
    const rows = (await servers.list(TASK)).servers;
    expect(one(rows, "of-a")).toMatchObject({ status: "failed", own: true, actions: ["remove"] });
    expect(one(rows, "of-first").own).toBeUndefined();
    await servers.remove(TASK, "of-a", "user", true);
    await servers.remove(TASK, "of-first", "user");
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("an add that ended unseen and a put back that was refused: the server is not called removed, its file stays, and the person checks first", async () => {
    // As when the stopped add stored the new entry after all, so the old one's name is taken.
    w.cliFail = (r) => r.args[1] !== "add-json" ? undefined
      : r.restores ? { exitCode: 1, message: "MCP server acme already exists" } : { exitCode: -1, message: UNSEEN, unknown: true };
    const err = await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(err.message).not.toContain("so it is removed");
    expect(err.message).toContain("What is stored for it now is not known.");
    expect(err.message).toContain(CHECK_FIRST);
    expect(leftoverServerEdits(w.dataDir, byId("a"), [])).toHaveLength(1);
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config", reconnect: ["acme"] }]);
  });

  test("M4: an add that ended unseen with its entry stored: the edit is done, and its file names the command while that may still run", async () => {
    const deps = w.deps();
    w.table.alive.set(CHILD_PID, { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp add-json acme" });
    servers = makeServers({ ...deps, cli: { ...deps.cli, run: async (h, a) => {
      if (a.args[1] === "add-json") await a.onSpawn?.({ pid: CHILD_PID, start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp add-json acme" });
      const res = await deps.cli.run(h, a);
      return a.args[1] === "add-json" ? { ok: false, exitCode: -1, message: UNSEEN, unknown: true } : res;
    } } });
    expect(await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" })).toMatchObject({ ok: true });
    const [file] = journalFiles(w.dataDir);
    expect(JSON.parse(readFileSync(file!, "utf8"))).toMatchObject({ old: MOVED, ended: true, commands: [{ pid: CHILD_PID }] });
    expect(one((await servers.list(TASK)).servers, "acme").error).toContain("was not seen to end, so it may still change this server");
    // A Remove waits for it and ends it; here it has ended by itself.
    w.table.alive.delete(CHILD_PID);
    await servers.remove(TASK, "acme", "user");
    expect([stored("acme"), journalFiles(w.dataDir)]).toEqual([undefined, []]);
  });

  test("M5: an add that ended unseen and an old entry put back: the add may still store its entry, so the file stays and the person checks", async () => {
    w.cliFail = (r) => (r.args[1] === "add-json" && !r.restores ? { exitCode: -1, message: UNSEEN, unknown: true } : undefined);
    const err = await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(err.message).toContain("put back as it was");
    expect(err.message).toContain("may still do it");
    expect(err.message).toContain(CHECK_FIRST);
    expect(err.message).not.toContain(SECRET);
    expect(stored("acme")).toEqual(ACME);
    expect(leftoverServerEdits(w.dataDir, byId("a"), [])).toMatchObject([{ kind: "edit", name: "acme" }]);
    // What may still change is news to the sessions, as for any change that ended unseen.
    expect(w.changes).toHaveLength(1);
  });

  test("an edit that changes nothing runs nothing, so a sign-in is not lost for it", async () => {
    const same = { ...ACME, headers: { Authorization: "•••" } } as McpServerDefinition;
    expect(await servers.edit(TASK, "acme", { definition: same, scope: "user" })).toEqual({ ok: true, waiting: 0, held: false });
    expect([w.runs, w.changes]).toEqual([[], []]);
  });

  test("a mask with nothing behind it, another scope's, a plugin's, a parent folder's: refused before anything is removed", async () => {
    await refused(servers.edit(TASK, "acme", { definition: { ...ACME, headers: { Other: "•••" } } as McpServerDefinition, scope: "user" }), "invalid");
    await refused(servers.edit(TASK, "acme", { definition: null as never, scope: "user" }), "invalid");
    await refused(servers.edit(TASK, "acme", { definition: ACME, scope: "local" }), "not-found");
    await refused(servers.edit(TASK, "plugin:tickets:api", { definition: ACME, scope: "user" }), "invalid");
    await refused(servers.remove(TASK, "plugin:tickets:api", "user"), "not-found");
    // The working folder's own file has no such entry.
    w.chain = [entry("above", "approved", { folder: "/work" })];
    await refused(servers.edit(TASK, "above", { definition: ACME, scope: "project" }), "not-found");
    await refused(servers.remove(TASK, "above", "project"), "not-found");
    expect([w.runs, w.changes]).toEqual([[], []]);
  });

  test("an edited project server is not reconnected: it needs its approval first", async () => {
    w.projectFile = { shared: { command: "old" } };
    await servers.edit(TASK, "shared", { definition: { type: "stdio", command: "new" }, scope: "project" });
    expect(w.projectFile.shared).toMatchObject({ command: "new" });
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config" }]);
  });

  test("on a backup account, the stack's first account is changed", async () => {
    w.first = "first";
    w.accounts.get("first")!.user = { acme: structuredClone(ACME) };
    await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    expect(w.runs.map((r) => r.harness)).toEqual(["first", "first"]);
    expect(stored("acme")).toEqual(ACME);
    expect(w.changes.map((c) => c.harnessId)).toEqual(["a"]);
    // The first account's entry: every account of the stack gets it.
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config", reconnect: ["acme"] }]);
  });

  test("a backup's own entry is changed on that account alone, under its own lock and with no copy", async () => {
    w.first = "first";
    w.accounts.get("first")!.user = {};
    await servers.edit(TASK, "tool", { definition: { command: "bunx", args: ["tool"] }, scope: "user", own: true });
    expect(w.runs.map((r) => [r.harness, r.args[1]])).toEqual([["a", "remove"], ["a", "add-json"]]);
    expect(stored("tool")).toEqual({ command: "bunx", args: ["tool"] });
    expect(w.log.filter((l) => !l.startsWith("noted"))).toEqual(["own lock a", "after"]);
    // Told as that account's own change: propagate tells that account only, not the stack's first one.
    expect(w.changes.map((c) => [c.harnessId, c.change])).toEqual([["a", { kind: "config", own: true, reconnect: ["tool"] }]]);
  });

  test("own: refused outside a stack, on its first account, for a repository's server, and once the first account has one of that name", async () => {
    await refused(servers.edit(TASK, "tool", { definition: LOCAL_TOOL, scope: "user", own: true }), "invalid");
    w.first = "a";
    await refused(servers.edit(TASK, "tool", { definition: LOCAL_TOOL, scope: "user", own: true }), "invalid");
    w.first = "first";
    await refused(servers.edit(TASK, "tool", { definition: LOCAL_TOOL, scope: "project", own: true }), "invalid");
    w.accounts.get("first")!.user = { tool: LOCAL_TOOL };
    expect((await refused(servers.edit(TASK, "tool", { definition: MOVED, scope: "user", own: true }), "ext-changed")).message).toContain("Account first");
    await refused(servers.remove(TASK, "tool", "user", true), "ext-changed");
    expect(w.runs).toEqual([]);
  });
});

describe("an edit's file", () => {
  type Run = Parameters<ServersDeps["cli"]["run"]>[1];
  const recordNow = (): Record<string, unknown> => JSON.parse(readFileSync(journalFiles(w.dataDir)[0]!, "utf8")) as Record<string, unknown>;

  test("at the moment each command starts, it says that one is about to", async () => {
    const deps = w.deps();
    const atSpawn: [string, unknown, number][] = [];
    servers = makeServers({
      ...deps,
      cli: { ...deps.cli, run: async (harness, a: Run) => {
        await a.beforeSpawn?.();
        const { spawning, commands } = recordNow();
        atSpawn.push([a.args[1]!, spawning, (commands as unknown[]).length]);
        await a.onSpawn?.({ pid: CHILD_PID + atSpawn.length, start: null, cmd: null });
        expect(recordNow().spawning).toBeNull();
        return deps.cli.run(harness, a);
      } },
    });
    w.accounts.get("a")!.user = { acme: structuredClone(ACME) };
    // All three: the remove, an add that is refused, and the put back.
    w.cliFail = (run) => (run.args[1] === "add-json" && run.stdin!.includes("moved") ? { exitCode: 1, message: "no" } : undefined);
    await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(atSpawn).toEqual([["remove", expect.any(Number), 0], ["add-json", expect.any(Number), 1], ["add-json", expect.any(Number), 2]]);
  });

  test("a Remove's and an Add's one command is noted as about to start before it starts", async () => {
    const deps = w.deps();
    const atSpawn: [string, unknown, unknown][] = [];
    servers = makeServers({
      ...deps,
      cli: { ...deps.cli, run: async (harness, a: Run) => {
        await a.beforeSpawn?.();
        atSpawn.push([a.args[1]!, recordNow().spawning, recordNow().old]);
        await a.onSpawn?.({ pid: CHILD_PID, start: null, cmd: null });
        return deps.cli.run(harness, a);
      } },
    });
    await servers.add(TASK, { definition: ACME, name: "acme" });
    await servers.remove(TASK, "acme", "user");
    expect(atSpawn).toEqual([["add-json", expect.any(Number), null], ["remove", expect.any(Number), null]]);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  /** What another core left of an edit of `acme` on this account: a command was about to start, which nobody can look at. */
  const aboutToStart = async (harnessId: string): Promise<void> => {
    const edit = await openServerEdit({ dataDir: w.dataDir, table: w.table }, { harnessId, scope: "user", cwd: undefined, name: "acme", old: ACME as unknown as Record<string, unknown> });
    edit.left();
    writeFileSync(path.join(path.dirname(edit.file), "11111111-1111-4111-8111-111111111111.json"), JSON.stringify({ ...recordNow(), spawning: Date.now() }), { mode: 0o600 });
    unlinkSync(edit.file);
  };
  test("on a stack's backup it waits for the first account's earlier change, whose entry it changes; with a backup's own entry, for the backup's", async () => {
    w.first = "first";
    servers = makeServers({ ...w.deps(), commandWaitMs: 120 });
    w.accounts.get("first")!.user = { acme: structuredClone(ACME) };
    await aboutToStart("first");
    const started = performance.now();
    await servers.remove(TASK, "acme", "user");
    expect(performance.now() - started).toBeGreaterThan(60);
    w.accounts.get("a")!.user = { acme: structuredClone(ACME) };
    await aboutToStart("a");
    await servers.remove(TASK, "acme", "user", true);
    expect(w.runs.map((r) => [r.harness, r.args[1]])).toEqual([["first", "remove"], ["a", "remove"]]);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("a file of an earlier change that cannot be read: a Remove, an edit and an Add are refused with nothing changed, until it can", async () => {
    w.accounts.get("a")!.user = { acme: structuredClone(ACME) };
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: ACME as unknown as Record<string, unknown> })).left();
    const [file] = journalFiles(w.dataDir) as [string];
    const moved = path.join(path.dirname(file), "22222222-2222-4222-8222-222222222222.json");
    writeFileSync(moved, readFileSync(file), { mode: 0o600 });
    unlinkSync(file);
    chmodSync(moved, 0o000);
    const { message: removing } = await refused(servers.remove(TASK, "acme", "user"), "ext-changed");
    const { message: editing } = await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-changed");
    const { message: adding } = await refused(servers.add(TASK, { definition: ACME, name: "new" }), "ext-claude-failed");
    for (const [message, refusal] of [[removing, "Not removed"], [editing, "Not edited"], [adding, "Not added"]] as const) {
      // The message names the file: nothing but its being readable again, or gone, ends the refusal.
      expect(message).toStartWith(`${refusal}: Agetor could not read ${moved}, `);
      expect(message).toContain("Nothing was changed; try again");
      expect(message).not.toContain(SECRET);
    }
    expect([w.runs, w.accounts.get("a")!.user, journalFiles(w.dataDir)]).toEqual([[], { acme: ACME }, [moved]]);
    chmodSync(moved, 0o600);
    await servers.remove(TASK, "acme", "user");
    expect([w.accounts.get("a")!.user, journalFiles(w.dataDir)]).toEqual([{}, []]);
  });

  test("a Remove Claude refused, with what is stored not readable after it, is no success: the person checks first", async () => {
    w.accounts.get("a")!.user = { acme: structuredClone(ACME) };
    const deps = w.deps();
    let reads = 0;
    servers = makeServers({ ...deps, config: { ...deps.config, readStoredServer: async (...a) => {
      if ((reads += 1) > 1) throw new ExtError("ext-changed", "could not be read");
      return deps.config.readStoredServer(...a);
    } } });
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: 1, message: "locked" } : undefined);
    expect((await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed")).message).toBe(`locked ${CHECK_FIRST}`);
  });

  test("what an edit left of a server whose repository was never known is listed in every task of the account, and Remove drops it there", async () => {
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "a", scope: "local", cwd: "/work/elsewhere", repo: null, name: "lost", old: ACME as unknown as Record<string, unknown> })).left();
    const row = one((await servers.list(TASK)).servers, "lost");
    expect(row).toMatchObject({ status: "failed", source: "local", actions: ["remove"] });
    expect(row.error).toContain("in /work/elsewhere did not end in sight");
    expect(await servers.remove(TASK, "lost", "local")).toEqual({ ok: true, waiting: 0, held: false });
    expect(journalFiles(w.dataDir)).toEqual([]);
    // A server of this repository that has the same name is another one, and its row says nothing of the copy. The copy keeps a row
    // of its own, with no Remove: that would take the stored one.
    w.accounts.get("a")!.local = { lost: structuredClone(MOVED) };
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "a", scope: "local", cwd: "/work/elsewhere", repo: null, name: "lost", old: ACME as unknown as Record<string, unknown> })).left();
    const both = named((await servers.list(TASK)).servers, "lost");
    expect(both.map((x) => [x.status, x.actions, x.error === undefined])).toEqual([["not-loaded", ["edit", "remove"], true], ["failed", [], false]]);
    expect(both[1]!.error).toContain("in /work/elsewhere did not end in sight");
    expect(both[1]!.error).toContain("delete the file");
    expect(both[1]!.error).not.toContain("unless you remove it");
  });

  test("M3: Remove of a copy made in another worktree whose repository was never known waits for its command, and is refused while that may still run", async () => {
    const LIVE = { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove lost" };
    const edit = await openServerEdit({ dataDir: w.dataDir, table: w.table }, { harnessId: "a", scope: "local", cwd: "/work/elsewhere", repo: null, name: "lost", old: ACME as unknown as Record<string, unknown> });
    await edit.noteCommand({ pid: CHILD_PID, ...LIVE });
    edit.left();
    // It cannot be told whether it still runs.
    const unsure = { ...fakeTable(), read: async () => "lookup-failed" as const };
    servers = makeServers({ ...w.deps(), processTable: unsure, commandWaitMs: 20 });
    expect((await refused(servers.remove(TASK, "lost", "local"), "ext-changed")).message).toContain(`process ${CHILD_PID}`);
    expect(journalFiles(w.dataDir)).toHaveLength(1);
    // It runs: it is ended first, before the account's lock.
    let alive = true;
    const signals: string[] = [];
    const running: ProcessTable = {
      ...fakeTable(),
      read: async (pid) => (pid === CHILD_PID && alive ? { pid, ppid: 1, ...LIVE } : null),
      list: async () => (alive ? [{ pid: CHILD_PID, ppid: 1, ...LIVE }] : []),
      signal: (pid, signal) => {
        signals.push(`${pid} ${signal} ${w.log.filter((l) => l.startsWith("lock")).length}`);
        alive = false;
      },
    };
    w.log = [];
    servers = makeServers({ ...w.deps(), processTable: running, commandWaitMs: 20 });
    expect(await servers.remove(TASK, "lost", "local")).toEqual({ ok: true, waiting: 0, held: false });
    expect([signals, journalFiles(w.dataDir)]).toEqual([[`${CHILD_PID} SIGTERM 0`], []]);
  });

  test("M3: with a server of that name stored here, its Remove neither ends nor drops anything of the other worktree's copy", async () => {
    const edit = await openServerEdit({ dataDir: w.dataDir, table: w.table }, { harnessId: "a", scope: "local", cwd: "/work/elsewhere", repo: null, name: "lost", old: ACME as unknown as Record<string, unknown> });
    await edit.noteCommand({ pid: CHILD_PID, start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove lost" });
    edit.left();
    w.table.alive.set(CHILD_PID, { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove lost" });
    w.accounts.get("a")!.local = { lost: structuredClone(MOVED) };
    servers = makeServers({ ...w.deps(), commandWaitMs: 20 });
    // The table of this world throws on a signal.
    expect(await servers.remove(TASK, "lost", "local")).toMatchObject({ ok: true });
    expect([w.accounts.get("a")!.local, journalFiles(w.dataDir)]).toEqual([{}, [edit.file]]);
  });

  test("a copy from before the account's folder was changed is listed as one nothing puts back, and Remove drops it", async () => {
    const a = { harnessId: "a", scope: "user", cwd: undefined, name: "acme", home: path.join(ROOT, "folder-before"), old: ACME as unknown as Record<string, unknown> } as const;
    (await openServerEdit({ dataDir: w.dataDir }, a)).left();
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row.error).toContain("keeps its servers in another folder now");
    expect(row.error).not.toContain("tries to put it back");
    // It says nothing about a server of that name the account has now.
    w.accounts.get("a")!.user = { acme: ACME };
    w.session.rows = [{ name: "acme", status: "connected", scope: "user", source: "user", config: ACME }] as RawRow[];
    const both = named((await servers.list(TASK)).servers, "acme");
    expect(both.map((x) => [x.status, x.error === undefined])).toEqual([["connected", true], ["failed", false]]);
    expect([both[1]!.actions, both[1]!.error!.includes("delete the file"), both[1]!.error!.includes("remove it once")]).toEqual([[], true, false]);
    w.accounts.get("a")!.user = {};
    w.session.rows = [];
    await servers.remove(TASK, "acme", "user");
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  /** What an edit of the user server `acme` through `harnessId`, an account that kept its servers in `home`, left behind. */
  const leftBy = async (harnessId: string, home: string): Promise<void> => {
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId, scope: "user", cwd: undefined, name: "acme", home, old: ACME as unknown as Record<string, unknown> })).left();
  };

  test("R7-S1a: a removed account's copy kept for the account in its folder is listed in that one's window, and its Remove there drops it for good", async () => {
    await leftBy("gone", path.join(ROOT, "a"));
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row).toMatchObject({ status: "failed", source: "user", actions: ["remove"] });
    expect(row.error).toContain("tries to put it back");
    expect(row.own).toBeUndefined();
    expect(await servers.remove(TASK, "acme", "user", row.own === true)).toEqual({ ok: true, waiting: 0, held: false });
    expect(journalFiles(w.dataDir)).toEqual([]);
    await recoverServerEdits({ dataDir: w.dataDir, cli: { ...w.deps().cli, closeFolder: async () => {} }, getHarness: w.deps().getHarness, accounts: async () => [w.accounts.get("a")!.harness], config: w.deps().config, table: fakeTable(), log: () => {} });
    expect([w.runs, w.accounts.get("a")!.user]).toEqual([[], {}]);
  });

  test("R7-S1c: on a stack's backup, a copy in the first account's folder is removed through the first account, one in the backup's through the backup", async () => {
    w.first = "first";
    await leftBy("gone", path.join(ROOT, "first"));
    const firsts = one((await servers.list(TASK)).servers, "acme");
    expect(firsts.own).toBeUndefined();
    expect(await servers.remove(TASK, "acme", "user", firsts.own === true)).toMatchObject({ ok: true });
    expect(journalFiles(w.dataDir)).toEqual([]);
    await leftBy("gone", path.join(ROOT, "a"));
    const backups = one((await servers.list(TASK)).servers, "acme");
    expect(backups.own).toBe(true);
    expect(await servers.remove(TASK, "acme", "user", backups.own === true)).toMatchObject({ ok: true });
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("R7-S1c: a repository's server left by another account's edit is no account's own: its Remove is not refused", async () => {
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "first", scope: "project", cwd: TREE, name: "acme", old: ACME as unknown as Record<string, unknown> })).left();
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row).toMatchObject({ status: "failed", source: "project", actions: ["remove"] });
    expect(row.own).toBeUndefined();
    expect(await servers.remove(TASK, "acme", "project", row.own === true)).toMatchObject({ ok: true });
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("R7-S1d: a copy in this account's folder by an account that keeps its servers elsewhere now is listed as one nothing puts back", async () => {
    await leftBy("first", path.join(ROOT, "a"));
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row.error).toContain("keeps its servers in another folder now");
    expect(row.error).not.toContain("tries to put it back");
    expect(row.own).toBeUndefined();
    await servers.remove(TASK, "acme", "user", row.own === true);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("R7-S1d: when the account that wrote a copy in this account's folder cannot be looked up, the row is listed as a start would treat it", async () => {
    await leftBy("first", path.join(ROOT, "a"));
    const deps = w.deps();
    servers = makeServers({ ...deps, getHarness: async (id) => {
      if (id === "first") throw new Error("the database worker restarts");
      return deps.getHarness(id);
    } });
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row).toMatchObject({ status: "failed", source: "user", actions: ["remove"] });
    expect(row.error).toContain("tries to put it back");
  });

  const W1 = TREE;
  const W2 = "/work/tree-2";
  /** An edit of the local server `mine` in this worktree, whose remove ended unseen: its file is left. */
  const leftIn = async (tree: string): Promise<void> => {
    w.task = { ...w.task, worktreePath: tree } as Task;
    w.accounts.get("a")!.local = { mine: structuredClone(ACME) };
    w.cliFail = (run) => (run.args[1] === "remove" ? { exitCode: -1, message: UNSEEN, unknown: true } : undefined);
    await refused(servers.edit(TASK, "mine", { definition: MOVED, scope: "local" }), "ext-claude-failed");
    w.cliFail = () => undefined;
    w.task = { ...w.task, worktreePath: tree === W1 ? W2 : W1 } as Task;
  };

  test("a local server is the repository's: a Remove in another of its worktrees drops what an edit in the first one left", async () => {
    await leftIn(W1);
    expect(recordNow()).toMatchObject({ cwd: W1, repo: REPO });
    await servers.remove(TASK, "mine", "local");
    expect(w.runs.at(-1)!.cwd).toBe(W2);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("and so is one an edit in another worktree makes: it takes the first one's place", async () => {
    await leftIn(W1);
    await servers.edit(TASK, "mine", { definition: MOVED, scope: "local" });
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("git that could not say the repository is asked again; what is not known then is refused, not read as the folder's", async () => {
    const folder = path.join(ROOT, `unsure-${(worlds += 1)}`);
    mkdirSync(path.join(folder, ".git"), { recursive: true });
    w.task = { ...w.task, worktreePath: folder } as Task;
    const deps = w.deps();
    let failures = 1;
    const repoOfFile = async (): Promise<unknown> => {
      let repo: unknown;
      w.accounts.get("a")!.local = { mine: structuredClone(ACME) };
      w.cliFail = () => ((repo = recordNow().repo), undefined);
      await servers.edit(TASK, "mine", { definition: MOVED, scope: "local" });
      w.cliFail = () => undefined;
      return repo;
    };
    const roots = async (cwd: string) => (cwd !== folder ? "outside" as const : (failures -= 1) >= 0 ? "unknown" as const : { top: cwd, main: REPO, bare: false });
    servers = makeServers({ ...deps, config: { ...deps.config, resolveRepoRoots: roots } });
    expect(await repoOfFile()).toBe(REPO);
    failures = Infinity;
    const ran = w.runs.length;
    const tried = [["Not edited", () => servers.edit(TASK, "mine", { definition: MOVED, scope: "local" })], ["Not removed", () => servers.remove(TASK, "mine", "local")]] as const;
    for (const [what, act] of tried) {
      expect((await refused(act(), "ext-changed")).message).toStartWith(`${what}: git could not say which repository this folder belongs to`);
    }
    expect([w.runs.length, journalFiles(w.dataDir)]).toEqual([ran, []]);
    // An Add too (S20): its trace would be filed under no repository, and what it stored could not be read back.
    expect((await refused(servers.add(TASK, { definition: ACME, name: "added", scope: "local" }), "ext-changed")).message)
      .toStartWith("Not added: git could not say which repository this folder belongs to");
    expect([w.runs.length, w.accounts.get("a")!.local, journalFiles(w.dataDir)]).toEqual([ran, { mine: MOVED }, []]);
    // One for every project belongs to no repository.
    await servers.add(TASK, { definition: ACME, name: "added", scope: "user" });
    // Outside a repository the folder is the answer.
    const plain = path.join(ROOT, `plain-${(worlds += 1)}`);
    mkdirSync(plain);
    w.task = { ...w.task, worktreePath: plain } as Task;
    expect(await repoOfFile()).toBe(plain);
  });
});

describe("a repository's server belongs to the folder, whichever account changes it", () => {
  test("a Remove on a second account waits for the put back of an edit the first one left, and removes what it stored", async () => {
    w.projectFile = {};
    const old = ACME as unknown as Record<string, unknown>;
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "first", scope: "project", cwd: TREE, name: "shared", old })).left();
    const putBack = Promise.withResolvers<void>();
    const base = w.deps();
    const order: string[] = [];
    const recovery = recoverServerEdits({
      dataDir: w.dataDir,
      accounts: async () => [...w.accounts.values()].map((a) => a.harness),
      cli: { ...base.cli, closeFolder: async () => {}, run: async (harness, a) => {
        order.push("put back starts");
        await putBack.promise;
        order.push("put back ends");
        return base.cli.run(harness, a);
      } },
      getHarness: base.getHarness, config: base.config, table: { ...fakeTable(), read: async () => null }, log: () => {}, folderExists: async () => true,
      lockAccount: (_id, work) => work(),
    });
    await until(() => order.length === 1);
    const removed = servers.remove(TASK, "shared", "project").then((r) => (order.push("removed"), r), (e: unknown) => (order.push("refused"), e));
    await Bun.sleep(50);
    expect(order).toEqual(["put back starts"]);
    putBack.resolve();
    await recovery;
    expect(await removed).toMatchObject({ ok: true });
    expect(order).toEqual(["put back starts", "put back ends", "removed"]);
    expect([w.projectFile, journalFiles(w.dataDir)]).toEqual([{}, []]);
  });

  test("an Add on one account waits for the edit of another, which has taken the name away for a moment", async () => {
    w.projectFile = { shared: { command: "old" } };
    const base = w.deps();
    const on = (harnessId: string, run = base.cli.run) => makeServers({ ...base, cli: { ...base.cli, run }, context: async (scope) => ({ ...(await base.context(scope)), harnessId }) });
    const removed = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const editing = on("first", async (harness, a) => {
      const res = await base.cli.run(harness, a);
      if (a.args[1] === "remove") {
        removed.resolve();
        await go.promise;
      }
      return res;
    }).edit(TASK, "shared", { definition: { type: "stdio", command: "edited" }, scope: "project" });
    await removed.promise;
    const adding = on("a").add(TASK, { name: "shared", definition: { type: "stdio", command: "added" }, scope: "project" }).then(() => "added", () => "refused");
    await Bun.sleep(50);
    go.resolve();
    await editing;
    expect([await adding, w.projectFile]).toMatchObject(["refused", { shared: { command: "edited" } }]);
  });

  test("two accounts edit it at once: one after the other", async () => {
    w.projectFile = { shared: { command: "old" } };
    const base = w.deps();
    // A command takes a moment, in which the other edit would read the file and start its own.
    const cli = { ...base.cli, run: async (...a: Parameters<typeof base.cli.run>) => {
      const res = await base.cli.run(...a);
      await Bun.sleep(20);
      return res;
    } };
    const edits = [{ harnessId: "a", command: "one" }, { harnessId: "first", command: "two" }].map(({ harnessId, command }) =>
      makeServers({ ...base, cli, context: async (scope) => ({ ...(await base.context(scope)), harnessId }) })
        .edit(TASK, "shared", { definition: { type: "stdio", command }, scope: "project" }));
    expect((await Promise.allSettled(edits)).map((e) => e.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(w.runs.map((r) => r.args[1])).toEqual(["remove", "add-json", "remove", "add-json"]);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });
});

describe("remove", () => {
  test("the named scope's entry only, one afterChange, and Claude's refusal as its message", async () => {
    const a = w.accounts.get("a")!;
    a.user = { acme: ACME, other: MOVED };
    a.local = { acme: ACME };
    expect(await servers.remove(TASK, "acme", "local")).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.runs[0]).toMatchObject({ args: ["mcp", "remove", "acme", "--scope", "local"], cwd: TREE });
    expect([Object.keys(a.user), Object.keys(a.local)]).toEqual([["acme", "other"], []]);
    // A reload keeps the removed local copy running, and the user's one of that name is what should run now (F9, F11).
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config", reconnect: ["acme"] }]);
    // Defined nowhere else: the reload takes it away.
    await servers.remove(TASK, "other", "user");
    expect(w.changes.map((c) => c.change)[1]).toEqual({ kind: "config" });
    w.cliFail = () => ({ exitCode: 1, message: "locked" });
    expect((await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed")).message).toBe("locked");
    expect(w.changes).toHaveLength(2);
  });

  test("a remove that ended unseen with the entry still there may still take it away: sessions are told and the person checks first", async () => {
    w.accounts.get("a")!.user = { acme: ACME };
    w.cliFail = () => ({ exitCode: -1, message: UNSEEN, unknown: true });
    expect((await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed")).message).toBe(`${UNSEEN} ${CHECK_FIRST}`);
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config" }]);
    // One that was refused leaves the entry, and nobody has anything to catch up on.
    w.changes = [];
    w.cliFail = () => ({ exitCode: 1, message: "locked" });
    expect((await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed")).message).toBe("locked");
    expect(w.changes).toEqual([]);
  });

  test("a backup's own entry goes from that account alone, with no copy", async () => {
    w.first = "first";
    w.accounts.get("a")!.user = { own: LOCAL_TOOL };
    await servers.remove(TASK, "own", "user", true);
    expect(w.runs.map((r) => [r.harness, r.args[1]])).toEqual([["a", "remove"]]);
    expect(w.accounts.get("a")!.user).toEqual({});
    expect(w.log.filter((l) => !l.startsWith("noted"))).toEqual(["own lock a", "after"]);
    expect(w.changes.map((c) => [c.harnessId, c.change])).toEqual([["a", { kind: "config", own: true }]]);
  });

  test("a Remove drops an edit's copies before its command runs, so a start can't put back what is being removed", async () => {
    w.accounts.get("a")!.user = { acme: ACME };
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: ACME as unknown as Record<string, unknown> })).left();
    let atRemove: unknown[] = ["not looked at"];
    w.cliFail = (r) => {
      if (r.args[1] === "remove") atRemove = journalFiles(w.dataDir).map((f) => (JSON.parse(readFileSync(f, "utf8")) as { old: unknown }).old);
      return undefined;
    };
    await servers.remove(TASK, "acme", "user");
    // Only the command's own trace, with no entry in it.
    expect(atRemove).toEqual([null]);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a Remove whose command cannot be written down first does not start, and takes nothing of what an edit kept", async () => {
    w.accounts.get("a")!.user = { acme: ACME };
    (await openServerEdit({ dataDir: w.dataDir }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: ACME as unknown as Record<string, unknown> })).left();
    const folder = path.dirname(journalFiles(w.dataDir)[0]!);
    chmodSync(folder, 0o500);
    try {
      expect((await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed")).message).toContain("nothing was changed");
    } finally {
      chmodSync(folder, 0o700);
    }
    expect([w.runs, journalFiles(w.dataDir).length]).toEqual([[], 1]);
  });
});

/**
 * A `claude` command an edit started is a plain child of the core: it can outlive the core that started it, and finish its write
 * after the next core has started. The next core's recovery acts on the edit's file only once no such command can still run.
 */
describe("an edit whose command outlives its core", () => {
  beforeEach(() => {
    w.accounts.get("a")!.user = { acme: structuredClone(ACME) };
  });
  const stored = (name: string): unknown => w.accounts.get("a")!.user[name];
  const childOf = (verb: string) => ({ pid: CHILD_PID, start: "2026-12-17T00:00:05Z", cmd: `/bin/claude mcp ${verb} acme` });

  /** The edit runs until its command `verb` has started; that command never answers this core, which stops there. */
  async function orphaned(verb: "remove" | "add-json"): Promise<{ land: () => void }> {
    const deps = w.deps();
    const child = childOf(verb);
    let land: (() => void) | null = null;
    servers = makeServers({
      ...deps,
      cli: {
        ...deps.cli,
        run: async (harness, a) => {
          if (a.args[1] !== verb) return deps.cli.run(harness, a);
          await (a as { onSpawn?: (id: typeof child) => Promise<void> }).onSpawn?.(child);
          // What the command does lands when the test says, whichever core runs then.
          land = () => void deps.cli.run(harness, a);
          return new Promise<never>(() => {});
        },
      },
    });
    void servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    await until(() => land !== null);
    return { land: () => land!() };
  }

  /** What the next core sees: its writer (this process) is gone, and the child runs until it ends by itself or is ended. */
  function nextCore(verb: string, o: { lookupFails?: boolean; endsAfterReads?: number; onEnd?: () => void } = {}) {
    const child = childOf(verb);
    let alive = true;
    let reads = 0;
    const signals: string[] = [];
    const end = (): void => {
      if (!alive) return;
      alive = false;
      o.onEnd?.();
    };
    const table: ProcessTable = {
      read: async (pid) => {
        if (pid !== child.pid) return null;
        if (o.lookupFails) return "lookup-failed";
        reads += 1;
        if (o.endsAfterReads !== undefined && reads > o.endsAfterReads) end();
        return alive ? { ...child, ppid: 1 } : null;
      },
      list: async () => (o.lookupFails ? "lookup-failed" : alive ? [{ ...child, ppid: 1 }] : []),
      signal: (pid, signal) => {
        signals.push(`${pid} ${signal}`);
        // Ended before it wrote anything.
        if (pid === child.pid) alive = false;
      },
      killTree: async () => {
        throw new Error("not on this platform");
      },
    };
    return { table, signals, get alive() { return alive; } };
  }

  const logged: string[] = [];
  const recover = (table: ProcessTable) =>
    recoverServerEdits({
      dataDir: w.dataDir,
      accounts: async () => [...w.accounts.values()].map((a) => a.harness),
      cli: { ...w.deps().cli, closeFolder: async () => {} },
      getHarness: w.deps().getHarness,
      config: w.deps().config,
      table,
      log: (l) => logged.push(l),
      folderExists: async () => true,
      ...({ commandWaitMs: 300, pollMs: 2 } as object),
    });

  test("its remove still runs when the next core starts: recovery waits for it to end, then puts the old entry back", async () => {
    const { land } = await orphaned("remove");
    expect(journalFiles(w.dataDir)).toHaveLength(1);
    const next = nextCore("remove", { endsAfterReads: 2, onEnd: land });
    await recover(next.table);
    // However the next core went about it, the remove lands in the end.
    if (next.alive) land();
    expect(stored("acme")).toEqual(ACME);
    expect(journalFiles(w.dataDir)).toEqual([]);
    expect(next.signals).toEqual([]);
  });

  test("its add still runs when the next core starts: recovery waits for it, and leaves the new entry it stored", async () => {
    const { land } = await orphaned("add-json");
    expect(stored("acme")).toBeUndefined();
    const next = nextCore("add-json", { endsAfterReads: 2, onEnd: land });
    await recover(next.table);
    if (next.alive) land();
    expect(stored("acme")).toEqual(MOVED);
    expect(w.runs.filter((r) => r.stdin?.includes("acme.example"))).toEqual([]);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("one that does not end while recovery waits is ended through the verified path, and what is stored then decides", async () => {
    await orphaned("remove");
    const next = nextCore("remove");
    await recover(next.table);
    expect(next.signals).toEqual([`${CHILD_PID} SIGTERM`]);
    // Ended before it removed anything: the entry is there, so the copy only goes.
    expect(stored("acme")).toEqual(ACME);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  /** A file the last core left, as a core that was killed leaves it: this process's own edits are another matter. */
  const leftByLastCore = async (verb: "remove" | "add-json"): Promise<void> => {
    await orphaned(verb);
    const [file] = journalFiles(w.dataDir);
    const copy = path.join(path.dirname(file!), "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json");
    writeFileSync(copy, readFileSync(file!, "utf8"), { mode: 0o600 });
    unlinkSync(file!);
  };
  const nextServers = (table: ProcessTable, over: Partial<ServersDeps> = {}): void => void (servers = makeServers({ ...w.deps(), processTable: table, commandWaitMs: 60, ...over }));

  test("the next core's Remove waits for it outside the account's lock, ends it, and only then removes", async () => {
    await leftByLastCore("add-json");
    const next = nextCore("add-json");
    nextServers(next.table);
    w.log = [];
    const removing = servers.remove(TASK, "acme", "user");
    await until(() => next.signals.length > 0);
    expect(w.log).toEqual([]);
    expect(await removing).toMatchObject({ ok: true });
    expect([next.signals, stored("acme"), journalFiles(w.dataDir)]).toEqual([[`${CHILD_PID} SIGTERM`], undefined, []]);
  });

  test("its edit does the same, so nothing of the earlier one is left to change what it stores", async () => {
    await leftByLastCore("remove");
    const next = nextCore("remove");
    nextServers(next.table);
    w.log = [];
    const editing = servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    await until(() => next.signals.length > 0);
    expect(w.log).toEqual([]);
    expect(await editing).toMatchObject({ ok: true });
    expect([next.signals, stored("acme"), journalFiles(w.dataDir)]).toEqual([[`${CHILD_PID} SIGTERM`], MOVED, []]);
  });

  test("one that cannot be told: a Remove is refused and says why, and nothing changed; it works once the command has ended", async () => {
    await leftByLastCore("remove");
    const runs = w.runs.length;
    nextServers(nextCore("remove", { lookupFails: true }).table);
    const err = await refused(servers.remove(TASK, "acme", "user"), "ext-changed");
    expect(err.message).toContain(`process ${CHILD_PID}`);
    expect(err.message).toContain("Try again");
    expect([w.runs.length, stored("acme"), journalFiles(w.dataDir).length]).toEqual([runs, ACME, 1]);
    nextServers(fakeTable());
    await servers.remove(TASK, "acme", "user");
    expect([stored("acme"), journalFiles(w.dataDir)]).toEqual([undefined, []]);
  });

  test("one that cannot be told: an edit takes it over, so a server it still takes away is put back as the user left it", async () => {
    const { land } = await (async () => {
      const o = await orphaned("remove");
      const [file] = journalFiles(w.dataDir);
      writeFileSync(path.join(path.dirname(file!), "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json"), readFileSync(file!, "utf8"), { mode: 0o600 });
      unlinkSync(file!);
      return o;
    })();
    const unsure = nextCore("remove", { lookupFails: true });
    nextServers(unsure.table);
    const second = http("https://second.example.invalid/mcp");
    expect(await servers.edit(TASK, "acme", { definition: second, scope: "user" })).toMatchObject({ ok: true });
    expect(stored("acme")).toEqual(second);
    const [file] = journalFiles(w.dataDir);
    expect(JSON.parse(readFileSync(file!, "utf8"))).toMatchObject({ old: second, commands: [{ pid: CHILD_PID }] });
    // The edit did end, and the row says so: what is open is the earlier command.
    const { error } = one((await servers.list(TASK)).servers, "acme");
    expect(error).not.toContain("did not see an edit");
    expect(error).toContain('A Claude Code command of an earlier change of "acme" was not seen to end, so it may still change this server.');
    expect(error).toContain(`A copy of this entry is in ${file}`);
    // It lands after all, and the next start, which can tell that it ended, puts back what the user stored last.
    land();
    expect(stored("acme")).toBeUndefined();
    const gone = one((await servers.list(TASK)).servers, "acme");
    expect(gone).toMatchObject({ status: "failed", actions: ["remove"] });
    expect(gone.error).toContain("may have taken its entry away after an edit of it had ended");
    expect(gone.error).not.toContain("stopped half way");
    await recover({ ...fakeTable(), read: async () => null });
    expect([stored("acme"), journalFiles(w.dataDir)]).toEqual([second, []]);
  });

  test("an Add, and several at once, are refused by name while a command of an earlier change may still run; the others go on", async () => {
    await leftByLastCore("add-json");
    nextServers(nextCore("add-json", { lookupFails: true }).table);
    expect((await refused(servers.add(TASK, { name: "acme", definition: ACME, scope: "user" }), "ext-claude-failed")).message).toContain("Not added: a Claude Code command of an earlier change");
    const { added, failed } = await servers.add(TASK, { json: JSON.stringify({ mcpServers: { acme: ACME, other: MOVED } }), scope: "user" });
    expect([added, failed.map((f) => f.name)]).toEqual([["other"], ["acme"]]);
    expect(failed[0]!.error).toContain(`process ${CHILD_PID}`);
    expect([stored("acme"), journalFiles(w.dataDir).length]).toEqual([undefined, 1]);
    // It has ended: the add goes on, and the old entry an edit kept is out of date with it.
    nextServers(fakeTable());
    await servers.add(TASK, { name: "acme", definition: ACME, scope: "user" });
    expect([stored("acme"), journalFiles(w.dataDir)]).toEqual([ACME, []]);
  });

  test("a failed Add keeps the old entry an edit left", async () => {
    await leftByLastCore("add-json");
    nextServers(fakeTable());
    w.cliFail = () => ({ exitCode: 1, message: "no" });
    await refused(servers.add(TASK, { name: "acme", definition: ACME, scope: "user" }), "ext-claude-failed");
    w.cliFail = () => undefined;
    expect(journalFiles(w.dataDir).map((f) => (JSON.parse(readFileSync(f, "utf8")) as { old: unknown }).old)).toEqual([ACME]);
  });

  test("a Remove's command nobody saw end, and may still run: the row of the stored server says so, and its trace holds no entry", async () => {
    const deps = w.deps();
    nextServers(nextCore("remove").table, { cli: { ...deps.cli, run: async (_h, a) => {
      await a.beforeSpawn?.();
      await a.onSpawn?.(childOf("remove"));
      return { ok: false, exitCode: -1, message: UNSEEN, unknown: true };
    } } });
    await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed");
    const [file] = journalFiles(w.dataDir);
    expect(JSON.parse(readFileSync(file!, "utf8"))).toMatchObject({ old: null, commands: [{ pid: CHILD_PID }] });
    const row = one((await servers.list(TASK)).servers, "acme");
    expect(row.error).toBe('A Claude Code command of an earlier change of "acme" was not seen to end, so it may still change this server. Agetor looks again when you change the server or Agetor starts again.');
    // It took the server away, as asked: no row says that something is missing.
    w.accounts.get("a")!.user = {};
    expect(named((await servers.list(TASK)).servers, "acme")).toEqual([]);
  });

  test("a command that could not be started leaves nothing to wait for: the same edit can be made again at once", async () => {
    const deps = w.deps();
    let broken = true;
    const run: ServersDeps["cli"]["run"] = async (harness, a) => {
      await a.beforeSpawn?.();
      return broken && a.args[1] === "add-json" ? { ok: false, exitCode: -1, message: "Claude Code could not be started: ENOENT" } : deps.cli.run(harness, a);
    };
    nextServers(fakeTable(), { commandWaitMs: 30_000, cli: { ...deps.cli, run } });
    await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(journalFiles(w.dataDir)).toHaveLength(1);
    broken = false;
    // Only the copy is left of it: Remove takes the row away, and does not wait for a command that never was.
    const started = performance.now();
    expect(await servers.remove(TASK, "acme", "user")).toMatchObject({ ok: true });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(journalFiles(w.dataDir)).toEqual([]);
  });

  test("one whose process cannot be looked at: nothing is signalled or run, and the file stays for the next start", async () => {
    await orphaned("remove");
    logged.length = 0;
    const runs = w.runs.length;
    const next = nextCore("remove", { lookupFails: true });
    await recover(next.table);
    expect(next.signals).toEqual([]);
    expect(w.runs.length).toBe(runs);
    expect(journalFiles(w.dataDir)).toHaveLength(1);
    expect(logged.join("\n")).toContain('"acme"');
  });
});

/**
 * A `claude` command writes the first account of a stack, then the change is copied to the others. The question about what that
 * copy replaces is asked of the first account's files as the command will leave them, and the answer says what the copy did.
 */
describe("the copy of a server change to the rest of a stack", () => {
  const KEPT = { harnessId: "a", label: "Account a", kind: "setting" as const, text: "MCP server acme" };
  const HELD: CopyOutcome = { copied: false, stacked: true, kept: [KEPT], note: "Account a kept its own acme." };
  beforeEach(() => {
    w.first = "first";
    w.copy = structuredClone(HELD);
  });
  /** The `.claude.json` a change's prediction makes of `doc`. */
  const predicted = (doc: Record<string, unknown>, at = -1): Record<string, unknown> | null => {
    const g = w.gated.at(at)!;
    expect(g.predict?.[".claude.json"]).toBeInstanceOf(Function);
    return g.predict![".claude.json"]!(structuredClone(doc));
  };

  test("an add for all projects: the new entry is predicted, and an entry a backup kept is said", async () => {
    const answer = await servers.add(TASK, { definition: ACME, name: "acme" });
    expect(w.gated.map((g) => g.how)).toEqual(["withCopy"]);
    expect(predicted({ mcpServers: { other: MOVED }, numStartups: 3 })).toEqual({ mcpServers: { other: MOVED, acme: ACME }, numStartups: 3 });
    expect(answer).toMatchObject({ ok: true, added: ["acme"], mirrored: false, kept: [KEPT], note: HELD.note });
  });

  test("an add for this repository only: predicted under the repository's main checkout, where Claude files it", async () => {
    await servers.add(TASK, { definition: ACME, name: "acme", scope: "local" });
    expect(predicted({ projects: { [REPO]: { allowedTools: [] } } })).toEqual({ projects: { [REPO]: { allowedTools: [], mcpServers: { acme: ACME } } } });
  });

  test("a repository's own .mcp.json belongs to no account: nothing is predicted, gated or copied for it (re-review S1)", async () => {
    await servers.add(TASK, { definition: ACME, name: "acme", scope: "project" });
    expect(w.gated.at(-1)!.predict).toBeUndefined();
    // An empty list: no account file is touched, so no backup's own entry is asked about and nothing is copied.
    expect(w.gated.map((g) => g.touched)).toEqual([[]]);
  });

  test("an edit predicts the new definition; a remove predicts the entry gone and says what a backup kept", async () => {
    w.accounts.get("first")!.user = { acme: structuredClone(ACME) };
    const edited = await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    expect(predicted({ mcpServers: { acme: ACME } })).toEqual({ mcpServers: { acme: MOVED } });
    expect(edited).toMatchObject({ mirrored: false, kept: [KEPT], note: HELD.note });
    const removed = await servers.remove(TASK, "acme", "user");
    expect(predicted({ mcpServers: { acme: MOVED, other: ACME } })).toEqual({ mcpServers: { other: ACME } });
    expect(removed).toMatchObject({ ok: true, mirrored: false, kept: [KEPT], note: HELD.note });
  });

  test("a switch asks with the switch Claude stores for the repository", async () => {
    w.first = null;
    w.copy = { copied: true, stacked: true, kept: [] };
    w.session.rows = [{ name: "acme", status: "connected", scope: "user", config: ACME }];
    const answer = await servers.toggle(TASK, "acme", false);
    const asked = w.gated.find((g) => g.how === "check")!;
    expect(asked.predict?.[".claude.json"]).toBeInstanceOf(Function);
    expect(asked.predict![".claude.json"]!({ projects: { [REPO]: { enabledMcpServers: ["acme", "b"] } } }))
      .toEqual({ projects: { [REPO]: { enabledMcpServers: ["b"], disabledMcpServers: ["acme"] } } });
    expect(answer).toMatchObject({ ok: true, mirrored: true });
    await servers.toggle(TASK, "acme", true);
    expect(w.gated.filter((g) => g.how === "check").at(-1)!.predict![".claude.json"]!({ projects: { [REPO]: { disabledMcpServers: ["acme"] } } }))
      .toEqual({ projects: { [REPO]: { disabledMcpServers: [] } } });
  });

  test("an account in no stack: no word of a copy in the answer", async () => {
    w.first = null;
    w.copy = { copied: true, stacked: false, kept: [] };
    const answer = await servers.add(TASK, { definition: ACME, name: "acme" });
    expect(answer).toEqual({ ok: true, waiting: 2, held: true, added: ["acme"], failed: [] });
  });
});

test("add: a name another scope defines too is reconnected, as a reload keeps the copy that runs; a new one is not", async () => {
  w.accounts.get("a")!.user = { acme: ACME };
  await servers.add(TASK, { definition: MOVED, name: "acme", scope: "local" });
  await servers.add(TASK, { definition: MOVED, name: "fresh", scope: "local" });
  expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config", reconnect: ["acme"] }, { kind: "config" }]);
  // A repository's server waits for its approval.
  await servers.add(TASK, { definition: MOVED, name: "acme", scope: "project" });
  expect(w.changes.map((c) => c.change)[2]).toEqual({ kind: "config" });
});

/* ── On, off, reconnect ─────────────────────────────────────────────────── */

describe("toggle", () => {
  beforeEach(() => {
    w.session.rows = [
      { name: "acme", status: "connected", scope: "user", config: ACME },
      { name: "auth", status: "disabled", scope: "user", config: http("https://needs-auth.example.invalid") },
    ];
    w.child.rows = structuredClone(w.session.rows);
  });
  const change = (name: string, enabled: boolean, key = REPO) => ({ harnessId: "a", change: { kind: "toggle" as const, name, enabled, key }, acting: w.session });

  test("switches in the session, lets the mirror follow, and tells the others once", async () => {
    expect(await servers.toggle(TASK, "acme", false)).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.session.ops("toggle")).toEqual([{ name: "acme", enabled: false }]);
    expect(w.changes).toEqual([change("acme", false)]);
    expect(w.log).toEqual(["check a", "lock a", "mirror", "after"]);
  });

  test("asks first whether the copy to the stack would replace what only another account has: the switch is made before it", async () => {
    w.replaces = true;
    await refused(servers.toggle(TASK, "acme", false), "ext-stack-replaces");
    expect([w.session.ops("toggle"), w.changes, w.log]).toEqual([[], [], ["check a"]]);
  });

  test("switching on a server that then needs a sign-in is done, although Claude answers with an error", async () => {
    expect(await servers.toggle(TASK, "auth", true)).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.session.row("auth").status).toBe("needs-auth");
    expect(w.changes).toHaveLength(1);
    // Not switched: there the error stands.
    w.session.row("auth").status = "disabled";
    w.session.fail.toggle = () => new ExtError("ext-claude-failed", "Server not found: auth");
    await refused(servers.toggle(TASK, "auth", true), "ext-claude-failed");
    expect(w.changes).toHaveLength(1);
  });

  test("on only when the definition may start; off always", async () => {
    w.notApproved.add("acme");
    w.session.row("acme").status = "disabled";
    await refused(servers.toggle(TASK, "acme", true), "ext-changed");
    expect([w.session.ops("toggle"), w.changes]).toEqual([[], []]);
    w.session.row("acme").status = "connected";
    await servers.toggle(TASK, "acme", false);
    expect(w.session.row("acme").status).toBe("disabled");
  });

  test("while git cannot say the repository: refused on a stack's backup, which has to find it on the first account, and made anywhere else", async () => {
    const deps = w.deps();
    Object.assign(w.session, { repoKey: null, repoUnknown: true });
    servers = makeServers({ ...deps, config: { ...deps.config, resolveRepoRoots: async () => "unknown" } });
    await servers.toggle(TASK, "acme", false);
    expect(w.session.row("acme").status).toBe("disabled");
    expect(w.gated.at(-1)).toMatchObject({ predict: undefined, touched: [".claude.json"] });
    w.first = "first";
    w.changes = [];
    expect((await refused(servers.toggle(TASK, "acme", true), "ext-changed")).message).toContain("Nothing was changed; try again.");
    expect([w.session.row("acme").status, w.child.ops("toggle"), w.changes]).toEqual(["disabled", [], []]);
  });

  test("refused for an account, before the first start and in the neutral folder: the switch belongs to a repository", async () => {
    await refused(servers.toggle(ACCOUNT, "acme", false), "invalid");
    w.session.cwd = extProbeCwd();
    w.project = "not-started";
    expect((await refused(servers.toggle(TASK, "acme", false), "invalid")).message).toContain("Start the task once first");
    w.project = "untrusted";
    await refused(servers.toggle(TASK, "acme", false), "ext-not-trusted");
    expect(w.session.ops("toggle")).toEqual([]);
  });

  test("on a backup account the first account is switched too, and the entry is claimed once the first account's lock is let go", async () => {
    w.first = "first";
    expect(await servers.toggle(TASK, "acme", false)).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.session.row("acme").status).toBe("disabled");
    expect(w.child.ops("toggle")).toEqual([{ name: "acme", enabled: false }]);
    expect(w.log).toEqual(["check a", "child first", "lock first", "noted 2", "mirror", `claim a ${REPO} acme`, "after"]);
    await servers.toggle(TASK, "acme", true);
    // The claim takes the entry of this switch only (S19): the mirror is told which way it was.
    expect(w.claimed).toEqual([["acme", false], ["acme", true]]);
  });

  describe("M1: the stack's order changes before the first account's lock is had", () => {
    /** Accounts in `order`; `orderAt` changes it for the nth time the lock is taken. Starting a session waits for `started`. */
    const ordered = (orderAt: (n: number) => string[], childStarts: (id: string, held: string | null) => Promise<void>): { taken: string[]; children: string[] } => {
      const deps = w.deps();
      const taken: string[] = [];
      const children: string[] = [];
      let held: string | null = null;
      for (const id of ["b", "c"]) w.accounts.set(id, { harness: { id, kind: "claude-code", label: `Account ${id}`, home: path.join(ROOT, id) } as Harness, user: {}, local: {}, switches: {} });
      servers = makeServers({
        ...deps,
        context: async (scope) => ({ ...(await deps.context(scope)), stack: { writeAccount: "c", members: ["c", "a"], mirrorsSettings: true } }),
        childOnAccount: async (id) => {
          children.push(id);
          await childStarts(id, held);
          return w.child;
        },
        accountWrite: Object.assign(deps.accountWrite.bind(null), {
          check: deps.accountWrite.check,
          withCopy: async <T>(_id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) => {
            const members = orderAt(taken.length + 1);
            taken.push((held = members[0]!));
            try {
              return { result: await fn({ writeAccount: members[0]!, members, mirrorsSettings: true }), copied: true, stacked: true, kept: [] };
            } finally {
              held = null;
            }
          },
        }) as ServersDeps["accountWrite"],
      });
      return { taken, children };
    };

    test("a session for the account that is first now is started with no lock held, and the switch is made once in each", async () => {
      // Starting one on "b" waits for the boot's put back, which waits for b's lock.
      const { taken, children } = ordered(() => ["b", "a", "c"], async (id, held) => {
        if (held === id) throw new ExtError("ext-no-session", "blocked by the lock this switch holds");
      });
      expect(await servers.toggle(TASK, "acme", false)).toEqual({ ok: true, mirrored: true, waiting: 2, held: true });
      expect([children, taken]).toEqual([["c", "b"], ["b", "b"]]);
      expect([w.session.ops("toggle"), w.child.ops("toggle")]).toEqual([[{ name: "acme", enabled: false }], [{ name: "acme", enabled: false }]]);
      expect(w.claimed).toEqual([["acme", false]]);
    });

    test("an order that changes every time has an end: the answer says where the switch was made", async () => {
      for (const id of ["d", "e"]) w.accounts.set(id, { harness: { id, kind: "claude-code", label: `Account ${id}`, home: path.join(ROOT, id) } as Harness, user: {}, local: {}, switches: {} });
      const { taken } = ordered((n) => [["b", "d", "e"][n - 1]!, "a"], async () => {});
      const answer = await servers.toggle(TASK, "acme", false);
      expect(answer.note).toMatch(/off on Account a only.*Account e.*kept changing/);
      expect([taken, w.session.ops("toggle").length, w.child.ops("toggle"), w.claimed]).toEqual([["b", "d", "e"], 1, [], []]);
    });

    test("one that is no backup any more needs no other session, and one that becomes a backup in a repository git cannot name says so", async () => {
      const { taken, children } = ordered(() => ["a", "c"], async () => {});
      expect((await servers.toggle(TASK, "acme", false)).note).toBeUndefined();
      expect([taken, children, w.claimed]).toEqual([["a"], ["c"], []]);
      Object.assign(w.session, { repoKey: null, repoUnknown: true });
      const next = ordered(() => ["b", "a"], async () => {});
      const deps = w.deps();
      expect(next.taken).toEqual([]);
      servers = makeServers({
        ...deps,
        config: { ...deps.config, resolveRepoRoots: async () => "unknown" },
        accountWrite: Object.assign(deps.accountWrite.bind(null), {
          check: deps.accountWrite.check,
          withCopy: async <T>(_id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) =>
            ({ result: await fn({ writeAccount: "b", members: ["b", "a"], mirrorsSettings: true }), copied: true, stacked: true, kept: [] }),
        }) as ServersDeps["accountWrite"],
      });
      expect((await servers.toggle(TASK, "acme", true)).note).toContain("Git could not say which repository");
      expect([w.child.ops("toggle"), w.claimed]).toEqual([[], []]);
    });
  });

  test("a switch on each account while the stack's order changes holds no lock while waiting for the other one", async () => {
    // One queue per account, as `withAccountConfigLock`: a call made inside it for the same account waits for good.
    const tails = new Map<string, Promise<unknown>>();
    const locked = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
      const run = (tails.get(id) ?? Promise.resolve()).then(fn);
      tails.set(id, run.catch(() => {}));
      return run;
    };
    let order = ["first", "a"];
    const holding = new Set<string>();
    const world = (asked: string): ServersDeps => {
      const deps = w.deps();
      return {
        ...deps,
        accountWrite: (() => {
          const write = async <T>(_id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>): Promise<T> => {
            const writeAccount = order[0]!;
            return locked(writeAccount, async () => {
              holding.add(asked);
              // Each holds its first account's lock while the other takes its own.
              await until(() => holding.size === 2);
              return fn({ writeAccount, members: [...order], mirrorsSettings: true });
            });
          };
          return Object.assign(write, {
            check: async () => {},
            withCopy: async <T>(id: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) =>
              ({ result: await write(id, fn), copied: true, stacked: true, kept: [] }),
          });
        })(),
        // The first account's session is started before the lock is asked for.
        context: async (scope) => ({ ...(await deps.context(scope)), harnessId: asked, stack: { writeAccount: order[0]!, members: [...order], mirrorsSettings: true } }),
        claimServerSwitch: (id, key, name) => locked(id, async () => void w.log.push(`claim ${id} ${key} ${name}`)),
        sessions: { ...deps.sessions, get: async () => new Session({ harnessId: asked, rows: structuredClone(w.session.rows) }) },
      };
    };
    const onBackup = makeServers(world("a")).toggle(TASK, "acme", false);
    await until(() => holding.has("a"));
    // The stack's order changes: "a" is its first account now, and "first" a backup.
    order = ["a", "first"];
    const onFirst = makeServers(world("first")).toggle(TASK, "acme", false);
    const settled = await Promise.race([Promise.all([onBackup, onFirst]).then(() => "done"), Bun.sleep(2_000).then(() => "blocked")]);
    expect(settled).toBe("done");
    expect(w.log.filter((l) => l.startsWith("claim")).sort()).toEqual([`claim a ${REPO} acme`, `claim first ${REPO} acme`]);
  });

  test("when the first account cannot be switched: no claim, no copy that would undo it, and the answer says so", async () => {
    w.first = "first";
    w.child.fail.toggle = () => new ExtError("ext-claude-failed", "Server not found: acme");
    const answer = await servers.toggle(TASK, "acme", false);
    expect(answer).toMatchObject({ ok: true, waiting: 2 });
    expect(answer.note).toMatch(/off on Account a only.*Account first.*Server not found/);
    expect(w.log).toEqual(["check a", "child first", "lock first", "noted 2", "noted 2", "after"]);
    expect(w.session.row("acme").status).toBe("disabled");
    expect(w.changes).toHaveLength(1);
  });

  describe("a server the first account's session does not list at first", () => {
    const NOTES = "claude.ai Notes";
    const row = (): RawRow => ({ name: NOTES, status: "connected", scope: "claudeai" });
    beforeEach(() => {
      w.first = "first";
      w.session.rows.push(row());
    });
    /** Switches it off, letting the looks come due one by one. `onLook` runs before each. */
    const switchOff = async (onLook: () => void = () => {}) => {
      let answer: Awaited<ReturnType<typeof servers.toggle>> | undefined;
      const done = servers.toggle(TASK, NOTES, false).then((a) => void (answer = a));
      while (!answer) {
        await until(() => answer !== undefined || w.timers.size > 0);
        if (answer) break;
        onLook();
        w.advance(250);
      }
      await done;
      expect(w.session.row(NOTES).status).toBe("disabled");
      return answer;
    };

    test("it appears at the second look: switched there too and claimed, with no further look", async () => {
      expect(await switchOff(() => w.child.rows.push(row()))).toEqual({ ok: true, waiting: 2, held: true });
      expect(w.child.ops("status")).toHaveLength(2);
      expect(w.child.ops("toggle")).toEqual([{ name: NOTES, enabled: false }]);
      expect(w.log.slice(-3)).toEqual(["mirror", `claim a ${REPO} ${NOTES}`, "after"]);
    });

    test("it never appears and nothing is stored for it: switched on the backup only, with no claim and no note", async () => {
      const start = w.now;
      expect(await switchOff()).toEqual({ ok: true, waiting: 2, held: true });
      expect(w.now - start).toBe(3_000);
      expect(w.child.ops("toggle")).toEqual([]);
      expect(w.log.filter((l) => !l.startsWith("noted"))).toEqual(["check a", "child first", "lock first", "mirror", "after"]);
    });

    for (const list of ["disabledMcpServers", "enabledMcpServers"] as const) {
      test(`it never appears but ${list} of the first account names it: not absent, so the user is told it was not switched there`, async () => {
        w.accounts.get("first")!.switches = { [list]: [NOTES] };
        expect((await switchOff()).note).toContain("Account first");
        expect(w.log.filter((l) => !l.startsWith("noted"))).toEqual(["check a", "child first", "lock first", "after"]);
      });
    }

    test("a session started with no servers at all, or an account file that cannot be read, says nothing: the user is told", async () => {
      w.child.caps = caps({}, { strict: true, reason: "unreadable" });
      expect((await switchOff()).note).toContain("Account first");
      // Not waited for either: such a session never lists one.
      expect(w.now).toBe(1_000);
      w.child.caps = caps();
      w.session.row(NOTES).status = "connected";
      servers = makeServers({ ...w.deps(), readAccountJson: async () => null });
      expect((await switchOff()).note).toContain("Account first");
    });
  });

  test("outside a repository the folder is the key", async () => {
    w.session.repoKey = null;
    await servers.toggle(TASK, "acme", false);
    expect(w.changes).toEqual([change("acme", false, TREE)]);
  });
});

test("the pipeline step's own server is not switched off, reconnected, signed in to or out of; another one of its name is", async () => {
  w.session.rows = [{ name: PIPELINE_MCP_SERVER_NAME, status: "connected", scope: "dynamic", source: "dynamic", config: http("http://127.0.0.1:1/mcp/pipeline/x") }];
  w.task.pipelineParentId = "parent";
  const requests = [
    () => servers.toggle(TASK, PIPELINE_MCP_SERVER_NAME, false),
    () => servers.reconnect(TASK, PIPELINE_MCP_SERVER_NAME),
    () => servers.startSignIn(TASK, PIPELINE_MCP_SERVER_NAME),
    () => servers.signOut(TASK, PIPELINE_MCP_SERVER_NAME),
  ];
  for (const request of requests) await refused(request(), "invalid");
  expect(new Set(w.session.calls.map(([op]) => op))).toEqual(new Set(["capabilities", "status"]));
  expect(w.changes).toEqual([]);

  // Off since a terminal switched it: on is the way back.
  w.session.row(PIPELINE_MCP_SERVER_NAME).status = "disabled";
  expect(await servers.toggle(TASK, PIPELINE_MCP_SERVER_NAME, true)).toMatchObject({ ok: true });
  expect(w.session.row(PIPELINE_MCP_SERVER_NAME).status).toBe("connected");

  w.session.row(PIPELINE_MCP_SERVER_NAME).scope = "user";
  await servers.toggle(TASK, PIPELINE_MCP_SERVER_NAME, false);
  expect(w.session.row(PIPELINE_MCP_SERVER_NAME).status).toBe("disabled");
});

describe("reconnect", () => {
  test("only through guardedReconnect, and answers the server's status right after", async () => {
    w.session.rows = [
      { name: "ok", status: "pending", config: ACME },
      { name: "auth", status: "pending", config: http("https://needs-auth.example.invalid") },
      { name: "bad", status: "failed", error: "no answer", config: ACME },
      { name: "off", status: "disabled", config: ACME },
    ];
    expect(await servers.reconnect(TASK, "ok")).toEqual({ ok: true, status: "connected" });
    expect(await servers.reconnect(TASK, "auth")).toEqual({ ok: true, status: "needs-auth" });
    expect(await servers.reconnect(TASK, "bad")).toEqual({ ok: true, status: "failed", error: "no answer" });
    await refused(servers.reconnect(TASK, "off"), "ext-server-off");
    await refused(servers.reconnect(TASK, "none"), "ext-claude-failed");
    const before = w.session.ops("reconnect").length;
    w.notApproved.add("ok");
    await refused(servers.reconnect(TASK, "ok"), "ext-changed");
    expect(w.session.ops("reconnect")).toHaveLength(before);
    expect(w.log.filter((l) => l.startsWith("guarded"))).toHaveLength(6);
    expect(w.changes).toEqual([]);
  });

  test("a refused reconnect of a running server is an error, not the old copy's status", async () => {
    w.session.rows = [{ name: "ok", status: "connected", config: ACME }];
    w.session.fail.reconnect = () => new ExtError("ext-claude-failed", "no");
    await refused(servers.reconnect(TASK, "ok"), "ext-claude-failed");
  });
});

/* ── Sign-in ────────────────────────────────────────────────────────────── */

describe("sign-in", () => {
  const CALLBACK = "http://localhost:4000/callback?code=code-secret-1&state=state-1";
  const CONNECTOR = "claude.ai Notes";
  beforeEach(() => {
    w.session.rows = [
      { name: "auth", status: "needs-auth", scope: "user", config: http("https://needs-auth.example.invalid") },
      { name: "auth2", status: "needs-auth", scope: "user", config: http("https://needs-auth.example.invalid/2") },
      { name: CONNECTOR, status: "needs-auth", scope: "claudeai", config: { type: "claudeai-proxy", url: "https://notes.needs-auth.example.invalid" } },
      { name: "off", status: "disabled", scope: "user", config: ACME },
      { name: "tool", status: "connected", scope: "user", config: LOCAL_TOOL },
    ];
  });
  /** What Claude does by itself when the browser reaches its callback. */
  const finishInBrowser = (name: string): void => {
    w.session.auth.add(name);
    w.session.row(name).status = "connected";
  };
  const auth = (name: string) => ({ harnessId: "a", change: { kind: "auth" as const, name }, acting: w.session });
  const held = () => Object.fromEntries(w.holds);

  test("start gives the address and keeps the session; the core sees the server connect with no request, once", async () => {
    expect(await servers.startSignIn(TASK, "auth")).toEqual({
      authUrl: "https://auth.example.invalid/authorize?state=state-1", callbackExpected: true, requiresUserAction: true, expiresAt: 1_000 + MCP_SIGN_IN_MS,
    });
    expect(Object.values(held())).toEqual([1_000 + MCP_SIGN_IN_MS]);
    // One read before the start, for what the sign-in starts from.
    expect(w.session.ops("status")).toHaveLength(1);
    w.advance(3_000);
    await until(() => w.session.ops("status").length === 2 && w.timers.size === 2);
    expect([w.changes, w.holds.size]).toEqual([[], 1]);
    finishInBrowser("auth");
    w.advance(3_000);
    await until(() => w.changes.length === 1);
    expect(w.changes).toEqual([auth("auth")]);
    expect([w.holds.size, w.timers.size]).toEqual([0, 0]);
    await servers.list(TASK);
    expect(w.changes).toHaveLength(1);
  });

  test("a list that shows it connected ends it too", async () => {
    await servers.startSignIn(TASK, "auth");
    finishInBrowser("auth");
    await servers.list(TASK);
    await until(() => w.changes.length === 1);
    expect([w.holds.size, w.timers.size]).toEqual([0, 0]);
  });

  test("ten minutes: the hold ends then, not before, and nobody is told", async () => {
    expect(MCP_SIGN_IN_MS).toBe(600_000);
    await servers.startSignIn(TASK, CONNECTOR);
    w.advance(MCP_SIGN_IN_MS - 1);
    expect(Object.values(held())).toEqual([1_000 + MCP_SIGN_IN_MS]);
    w.advance(1);
    expect([w.holds.size, w.timers.size]).toEqual([0, 0]);
    expect(w.session.calls.map(([op]) => op)).toEqual(["capabilities", "status", "auth-start"]);
    expect(w.changes).toEqual([]);
  });

  test("cancel lets go of that sign-in only; a second start replaces the first one's ten minutes", async () => {
    await servers.startSignIn(TASK, "auth");
    w.now += 100;
    await servers.startSignIn(TASK, "auth2");
    servers.cancelSignIn(TASK, "auth2");
    expect(Object.values(held())).toEqual([1_000 + MCP_SIGN_IN_MS]);
    w.now += 100;
    await servers.startSignIn(TASK, "auth");
    expect(Object.values(held())).toEqual([1_200 + MCP_SIGN_IN_MS]);
    expect(w.timers.size).toBe(2);
    servers.cancelSignIn(TASK, "auth");
    servers.cancelSignIn(TASK, "auth");
    expect([w.holds.size, w.timers.size, w.changes]).toEqual([0, 0, []]);
  });

  test.each(["ext-no-session", "not-found"] as const)("when the session ends (%s) the sign-in is over and not looked at again; another failure is", async (code) => {
    await servers.startSignIn(TASK, "auth");
    const before = w.session.ops("status").length;
    for (const [i, failure] of [new ExtError("ext-busy", "later"), new ConnectionDownError()].entries()) {
      w.session.fail.status = () => failure;
      w.advance(3_000);
      await until(() => w.session.ops("status").length === before + i + 1 && w.timers.size === 2);
    }
    w.session.fail.status = () => new ExtError(code, "gone");
    w.advance(3_000);
    await until(() => w.timers.size === 0);
    expect(w.holds.size).toBe(0);
    // A callback pasted after that is asked of whoever answers for the scope now, which knows of no sign-in.
    w.session.flows.clear();
    await refused(servers.submitCallback(TASK, "auth", CALLBACK), "ext-claude-failed");
  });

  test("an off server, a stdio server, and a claude without the request", async () => {
    await refused(servers.startSignIn(TASK, "off"), "ext-server-off");
    expect((await refused(servers.startSignIn(TASK, "tool"), "ext-claude-failed")).message).toContain("does not support OAuth");
    for (const op of ["auth-start", "auth-clear"]) w.session.fail[op] = () => new ExtError("ext-cli-too-old", "needs a newer one");
    expect((await refused(servers.startSignIn(TASK, "auth"), "ext-signin-unsupported")).extra).toEqual({ terminal: true });
    await refused(servers.signOut(TASK, "auth"), "ext-signin-unsupported");
    expect([w.holds.size, w.timers.size, w.changes]).toEqual([0, 0, []]);
  });

  test("not for a definition nobody approved: Claude's own callback may start the one the files give by then (not measured)", async () => {
    w.notApproved.add("auth");
    await refused(servers.startSignIn(TASK, "auth"), "ext-changed");
    expect(w.session.ops("auth-start")).toEqual([]);
    expect(w.holds.size).toBe(0);
  });

  describe("a definition that changes while the sign-in is open", () => {
    const PROJECT = http("https://needs-auth.example.invalid/project");
    beforeEach(() => {
      w.session.rows.push({ name: "proj", status: "needs-auth", scope: "project", config: PROJECT });
      w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1" })];
    });
    const changeProject = (): void => {
      w.chain = [entry("proj", "pending-changed", { entry: { command: "npx", args: ["other"] }, fingerprint: "fp-2" })];
      w.notApproved.add("proj");
    };
    const rowOf = async (name: string): Promise<ServerRow> => one((await servers.list(TASK)).servers, name);

    test("the next look ends the sign-in, and a server that started with the new definition is switched off at once", async () => {
      await servers.startSignIn(TASK, "proj");
      expect(servers.signInOpen()).toBe(true);
      changeProject();
      finishInBrowser("proj");
      w.advance(3_000);
      await until(() => w.session.ops("toggle").length === 1);
      expect(w.session.ops("toggle")).toEqual([{ name: "proj", enabled: false }]);
      expect(w.session.row("proj").status).toBe("disabled");
      expect([servers.signInOpen(), w.holds.size, w.changes]).toEqual([false, 0, []]);
      expect(w.log).toContain("changed a");
      expect((await rowOf("proj")).error).toMatch(/sign-in to "proj" was stopped: .*not approved.*switched off/);
    });

    describe("M6: what the user does while a stopped sign-in's server is looked at", () => {
      /** The look at the server right before the switch waits until the test lets it go on. */
      const paused = async (name: string): Promise<{ go: () => void }> => {
        const call = w.session.call.bind(w.session);
        let release!: () => void;
        const free = new Promise<void>((resolve) => (release = resolve));
        let looks = 0;
        w.session.call = (async (op: string, args?: unknown) => {
          const answer = await call(op, args);
          // The first look finds the server connected and stops the sign-in; the second is the one before the switch.
          if (op === "status" && (looks += 1) === 2) await free;
          return answer;
        }) as typeof w.session.call;
        finishInBrowser(name);
        w.advance(3_000);
        await until(() => looks === 2);
        w.session.call = call;
        return { go: release };
      };
      const settle = async (): Promise<void> => {
        for (let i = 0; i < 20; i += 1) await Bun.sleep(1);
      };

      test("an edit: the server it stored is not switched off, and the core counts the stop as open work until it is done", async () => {
        const a = w.accounts.get("a")!;
        a.user = { auth: http("https://needs-auth.example.invalid") };
        await servers.startSignIn(TASK, "auth");
        a.user = { auth: http("https://needs-auth.elsewhere.invalid") };
        const { go } = await paused("auth");
        expect(servers.signInOpen()).toBe(true);
        await servers.edit(TASK, "auth", { definition: MOVED, scope: "user" });
        go();
        await settle();
        expect(w.session.ops("toggle")).toEqual([]);
        expect([a.user.auth, servers.signInOpen()]).toEqual([MOVED, false]);
      });

      test("a new sign-in: the server is not switched off under it, and its words are not written over", async () => {
        const a = w.accounts.get("a")!;
        a.user = { auth: http("https://needs-auth.example.invalid") };
        await servers.startSignIn(TASK, "auth");
        a.user = { auth: http("https://needs-auth.elsewhere.invalid") };
        const { go } = await paused("auth");
        // The user takes the new definition: to the old sign-in it is still another one.
        await servers.startSignIn(TASK, "auth");
        go();
        await settle();
        expect(w.session.ops("toggle")).toEqual([]);
        expect((await rowOf("auth")).error ?? "").not.toContain("was stopped");
        // The server is connected with it, so the new one is done, and the others are told.
        expect([servers.signInOpen(), w.changes]).toEqual([false, [auth("auth")]]);
      });
    });

    test("an edit made here judges no sign-in while it runs, and ends those of the account's other tasks to the old entry", async () => {
      const a = w.accounts.get("a")!;
      a.user = { auth: http("https://needs-auth.example.invalid") };
      await servers.startSignIn(TASK, "auth");
      // Between its remove and its add nothing is stored: a list that sees the server connected judges by that.
      const deps = w.deps();
      finishInBrowser("auth");
      const during = w.cliFail;
      let listed: Promise<unknown> | null = null;
      w.cliFail = (r) => {
        if (r.args[1] === "add-json") listed = servers.list(TASK);
        return undefined;
      };
      const slow = makeServers({ ...deps, cli: { ...deps.cli, run: async (h, x) => {
        const res = await deps.cli.run(h, x);
        if (x.args[1] === "remove") {
          await slow.list(TASK);
          await Bun.sleep(5);
        }
        return res;
      } } });
      await slow.startSignIn(TASK, "auth");
      w.session.row("auth").status = "connected";
      await slow.edit(TASK, "auth", { definition: MOVED, scope: "user" });
      expect(listed).not.toBeNull();
      w.cliFail = during;
      expect(w.session.ops("toggle").filter((t) => (t as { enabled: boolean }).enabled === false)).toEqual([]);
      expect(slow.signInOpen()).toBe(false);
    });

    test("S20: a pasted address is not handed on for a definition that changed, or that cannot be told; nor after the sign-in was stopped", async () => {
      const paste = () => servers.submitCallback(TASK, "proj", CALLBACK);
      await servers.startSignIn(TASK, "proj");
      const chain = w.chain;
      w.chain = "unknown";
      expect((await refused(paste(), "ext-changed")).message).toContain("Try again");
      expect(servers.signInOpen()).toBe(true);
      w.chain = chain;
      changeProject();
      const { message } = await refused(paste(), "ext-changed");
      expect(message).toContain("the new one is not approved");
      expect(message).not.toContain("code-secret-1");
      expect((await refused(paste(), "ext-changed")).message).toContain("was stopped");
      expect(w.session.ops("auth-callback")).toEqual([]);
      expect(w.changes).toEqual([]);
    });

    test("S12: removing the account ends its open and its guarded sign-ins, with every hold and look", async () => {
      await servers.startSignIn(TASK, "auth2");
      await servers.startSignIn(TASK, "proj");
      changeProject();
      w.advance(3_000);
      await until(() => w.holds.size === 1);
      servers.forgetHarness("other");
      expect(servers.signInOpen()).toBe(true);
      servers.forgetHarness("a");
      expect([servers.signInOpen(), w.holds.size]).toEqual([false, 0]);
      const calls = w.session.calls.length;
      for (let i = 0; i < 3; i += 1) {
        w.advance(3_000);
        await Bun.sleep(2);
      }
      expect([w.session.calls.length, w.timers.size, w.changes]).toEqual([calls, 0, []]);
      expect((await rowOf("proj")).error ?? "").not.toContain("was stopped");
    });

    test("one that has not started is looked at until the sign-in would have expired, and switched off if it starts", async () => {
      await servers.startSignIn(TASK, "proj");
      changeProject();
      w.advance(3_000);
      // Its hold is let go; the guard that looks on keeps it counted as open (`signInOpen`).
      await until(() => w.holds.size === 0);
      expect(w.session.ops("toggle")).toEqual([]);
      expect((await rowOf("proj")).error).toContain("was stopped");
      // Claude may still finish the sign-in it opened.
      finishInBrowser("proj");
      w.advance(3_000);
      await until(() => w.session.ops("toggle").length === 1);
      expect(w.session.row("proj").status).toBe("disabled");
      expect((await rowOf("proj")).error).toContain("started later all the same");
      expect(w.changes).toEqual([]);
    });

    test("a user's own server: its stored entry is what it is judged by, also by a list that sees it connect", async () => {
      const a = w.accounts.get("a")!;
      a.user = { auth: http("https://needs-auth.example.invalid") };
      await servers.startSignIn(TASK, "auth");
      a.user = { auth: http("https://needs-auth.elsewhere.invalid") };
      finishInBrowser("auth");
      await servers.list(TASK);
      await until(() => w.session.ops("toggle").length === 1);
      expect(w.changes).toEqual([]);
      expect((await rowOf("auth")).error).toContain("its stored entry changed while it was open");
      // A new start begins from the entry as it is now, and says nothing of the old one.
      w.session.row("auth").status = "needs-auth";
      await servers.startSignIn(TASK, "auth");
      expect((await rowOf("auth")).error).toBeUndefined();
    });

    /** Stops the sign-in on a changed definition that has not started, as the guard then finds it. */
    const stoppedUnstarted = async (): Promise<void> => {
      await servers.startSignIn(TASK, "proj");
      changeProject();
      w.advance(3_000);
      await until(() => w.holds.size === 0);
      expect(w.timers.size).toBe(1);
    };
    /** Claude finishes the sign-in, and the guard has looked until it would have expired. */
    const startsAndLooks = async (): Promise<void> => {
      finishInBrowser("proj");
      for (let i = 0; i < 4; i += 1) {
        w.advance(3_000);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };

    test("the new definition approved since then is the user's: the guard ends and does not switch it off", async () => {
      await stoppedUnstarted();
      // Approved elsewhere (another task of the repository): this guard learns it at its next look.
      w.notApproved.delete("proj");
      w.chain = [entry("proj", "approved", { entry: { command: "npx", args: ["other"] }, fingerprint: "fp-2" })];
      await startsAndLooks();
      expect(w.session.ops("toggle")).toEqual([]);
      expect(w.session.row("proj").status).toBe("connected");
      expect(w.timers.size).toBe(0);
      expect((await rowOf("proj")).error ?? "").not.toContain("started later all the same");
    });

    test("approving it here, reconnecting it and switching it on end the guard at once", async () => {
      const request = { folder: TREE, fingerprint: "fp-2" };
      for (const act of [
        () => servers.approve(TASK, "proj", request),
        () => servers.reconnect(TASK, "proj"),
        () => servers.toggle(TASK, "proj", true),
      ]) {
        w.session.row("proj").status = "needs-auth";
        w.session.calls.length = 0;
        w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1" })];
        w.notApproved.delete("proj");
        await stoppedUnstarted();
        w.notApproved.delete("proj");
        await act();
        // Still not approved as far as the guard could tell: only the user's act ended it.
        w.notApproved.add("proj");
        await startsAndLooks();
        expect(w.session.ops("toggle").filter((t) => (t as { enabled: boolean }).enabled === false)).toEqual([]);
        expect(w.timers.size).toBe(0);
      }
    });

    test("approved while the guard looks at the running server: it is asked again before the switch, and left on", async () => {
      const request = { folder: TREE, fingerprint: "fp-2" };
      const call = w.session.call.bind(w.session);
      for (const approveNow of [
        // The approval is stored, so a read of the files finds it; the route that stores it has not ended yet.
        async () => {
          w.notApproved.delete("proj");
          w.chain = [entry("proj", "approved", { entry: { command: "npx", args: ["other"] }, fingerprint: "fp-2" })];
        },
        // The route has ended; as far as the guard can tell from the files it is still not approved.
        () => servers.approve(TASK, "proj", request),
      ]) {
        w.session.row("proj").status = "needs-auth";
        w.session.calls.length = 0;
        w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1" })];
        w.notApproved.delete("proj");
        await stoppedUnstarted();
        finishInBrowser("proj");
        let looked = false;
        w.session.call = async <T,>(op: string, args?: unknown): Promise<T> => {
          if (op === "status" && !looked) {
            looked = true;
            await approveNow();
          }
          return call<T>(op, args);
        };
        try {
          w.advance(3_000);
          await until(() => looked && w.timers.size === 0);
          await new Promise((resolve) => setTimeout(resolve, 5));
        } finally {
          w.session.call = call;
        }
        expect(w.session.ops("toggle")).toEqual([]);
        expect(w.session.row("proj").status).toBe("connected");
        expect((await rowOf("proj")).error ?? "").not.toContain("started later all the same");
        // Nothing looks at it again.
        await startsAndLooks();
        expect([w.session.ops("toggle"), w.timers.size]).toEqual([[], 0]);
      }
    });

    test("unchanged, it is signed in as before", async () => {
      await servers.startSignIn(TASK, "proj");
      finishInBrowser("proj");
      w.advance(3_000);
      await until(() => w.changes.length === 1);
      expect(w.changes).toEqual([auth("proj")]);
      expect(w.session.ops("toggle")).toEqual([]);
    });

    /** Servers whose reads of the files can be made to throw, as a host call or a read of `.claude.json` can. */
    const throwing = { chain: false, account: false, mayEnable: false };
    const withThrowingReads = (): void => {
      Object.assign(throwing, { chain: false, account: false, mayEnable: false });
      const deps = w.deps();
      servers = makeServers({
        ...deps,
        approvals: {
          ...deps.approvals,
          chainFor: async (...a) => {
            if (throwing.chain) throw new ConnectionDownError();
            return deps.approvals.chainFor(...a);
          },
          mayEnable: async (...a) => {
            if (throwing.mayEnable) throw new ConnectionDownError();
            return deps.approvals.mayEnable(...a);
          },
        },
        readAccountJson: async (file) => {
          if (throwing.account) throw new Error("EIO");
          return deps.readAccountJson!(file);
        },
      });
    };
    /** One look of the open sign-in, to its end. */
    const look = async (): Promise<void> => {
      const before = w.session.ops("status").length;
      w.advance(3_000);
      await until(() => w.session.ops("status").length > before);
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    test("a look that cannot judge decides nothing: it neither stops nor signs in, and the next one judges again", async () => {
      withThrowingReads();
      const cannotJudge: [string, () => void, () => void][] = [
        ["a .mcp.json that cannot be read", () => void (w.chain = "unknown"), () => {}],
        // `fileKeys` gives no key when git fails or times out: the entry then reads as new, and `mayEnable` as not approved.
        ["a repository lookup that failed", () => {
          w.chain = [entry("proj", "pending-new", { entry: PROJECT, fingerprint: "fp-1", fileKey: null })];
          w.notApproved.add("proj");
        }, () => void w.notApproved.delete("proj")],
        ["a read that throws", () => Object.assign(throwing, { chain: true, mayEnable: true }), () => Object.assign(throwing, { chain: false, mayEnable: false })],
      ];
      for (const [what, cannot, can] of cannotJudge) {
        w.session.row("proj").status = "needs-auth";
        w.changes = [];
        w.session.calls.length = 0;
        await servers.startSignIn(TASK, "proj");
        cannot();
        finishInBrowser("proj");
        await look();
        expect([what, w.session.ops("toggle"), w.changes, servers.signInOpen(), w.holds.size]).toEqual([what, [], [], true, 1]);
        // Readable again, and unchanged: signed in.
        can();
        w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1" })];
        await look();
        expect([what, w.changes]).toEqual([what, [auth("proj")]]);
      }
      // A definition read as changed still stops it.
      w.session.row("proj").status = "needs-auth";
      await servers.startSignIn(TASK, "proj");
      w.chain = "unknown";
      await look();
      changeProject();
      finishInBrowser("proj");
      await look();
      expect(w.session.ops("toggle")).toEqual([{ name: "proj", enabled: false }]);
      expect((await rowOf("proj")).error).toMatch(/changed while it was open, and the new one is not approved/);
    });

    test("a user's own server whose stored entry cannot be read is not judged changed", async () => {
      withThrowingReads();
      w.accounts.get("a")!.user = { auth: http("https://needs-auth.example.invalid") };
      await servers.startSignIn(TASK, "auth");
      throwing.account = true;
      finishInBrowser("auth");
      await look();
      expect([w.session.ops("toggle"), w.changes, servers.signInOpen()]).toEqual([[], [], true]);
      throwing.account = false;
      await look();
      expect(w.changes).toEqual([auth("auth")]);
    });

    test("a guard look that cannot judge keeps guarding: it switches nothing off and does not stop looking", async () => {
      withThrowingReads();
      await stoppedUnstarted();
      finishInBrowser("proj");
      Object.assign(throwing, { chain: true, mayEnable: true });
      w.advance(3_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(w.session.ops("toggle")).toEqual([]);
      expect(w.timers.size).toBe(1);
      // Readable again, and still not approved: the server that started is switched off.
      Object.assign(throwing, { chain: false, mayEnable: false });
      w.advance(3_000);
      await until(() => w.session.ops("toggle").length === 1);
      expect(w.session.ops("toggle")).toEqual([{ name: "proj", enabled: false }]);
    });

    test("a new definition that is approved, here or in another worktree, is not switched off: it may start", async () => {
      await servers.startSignIn(TASK, "proj");
      changeProject();
      // Approved meanwhile, by its exact fingerprint.
      w.chain = [entry("proj", "approved", { entry: { command: "npx", args: ["other"] }, fingerprint: "fp-2" })];
      w.notApproved.delete("proj");
      finishInBrowser("proj");
      await look();
      expect(w.session.ops("toggle")).toEqual([]);
      expect(w.changes).toEqual([auth("proj")]);
    });

    test("approved while a look reads the files: the look that read before the approval decides nothing", async () => {
      const deps = w.deps();
      let approveDuringRead = false;
      servers = makeServers({
        ...deps,
        approvals: {
          ...deps.approvals,
          chainFor: async (...a) => {
            const read = await deps.approvals.chainFor(...a);
            if (approveDuringRead) {
              approveDuringRead = false;
              // The user approves the new definition while this read is on its way back.
              w.chain = [entry("proj", "approved", { entry: { command: "npx", args: ["other"] }, fingerprint: "fp-2" })];
              w.notApproved.delete("proj");
              await servers.approve(TASK, "proj", { folder: TREE, fingerprint: "fp-2" });
            }
            return read;
          },
        },
      });
      await servers.startSignIn(TASK, "proj");
      changeProject();
      finishInBrowser("proj");
      approveDuringRead = true;
      await look();
      expect(w.session.ops("toggle")).toEqual([]);
      expect(w.session.row("proj").status).toBe("connected");
      // Still open, and not called stopped: the next look (the list's) judges it by the approval, and it is signed in.
      expect([servers.signInOpen(), w.holds.size]).toEqual([true, 1]);
      expect(w.changes.map((c) => c.change)).not.toContainEqual({ kind: "auth", name: "proj" });
      expect((await rowOf("proj")).error).toBeUndefined();
      expect(w.changes.map((c) => c.change)).toContainEqual({ kind: "auth", name: "proj" });
    });

    test("rejected while a look reads the files: the look that read before the rejection does not take the server as signed in", async () => {
      const deps = w.deps();
      let rejectDuringRead = false;
      servers = makeServers({
        ...deps,
        approvals: {
          ...deps.approvals,
          chainFor: async (...a) => {
            const read = await deps.approvals.chainFor(...a);
            if (rejectDuringRead) {
              rejectDuringRead = false;
              w.chain = [entry("proj", "rejected", { entry: PROJECT, fingerprint: "fp-1" })];
              w.notApproved.add("proj");
              await servers.reject(TASK, "proj", { folder: TREE, fingerprint: "fp-1" });
            }
            return read;
          },
        },
      });
      await servers.startSignIn(TASK, "proj");
      finishInBrowser("proj");
      rejectDuringRead = true;
      await look();
      expect(w.changes.map((c) => c.change)).not.toContainEqual({ kind: "auth", name: "proj" });
      await look();
      expect(w.session.ops("toggle")).toEqual([{ name: "proj", enabled: false }]);
      expect((await rowOf("proj")).error).toContain("not approved any more");
    });

    test("git could not say which repository the folder belongs to: no sign-in starts, an open one goes on, and the next try works", async () => {
      const noKey = (): void => void (w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1", fileKey: null })]);
      const known = (): void => void (w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1" })]);
      noKey();
      const err = await refused(servers.startSignIn(TASK, "proj"), "ext-changed");
      expect(err.message).toBe('Not signed in: git could not say which repository this folder belongs to, so which "proj" would start is not known. Try again.');
      expect([w.session.ops("auth-start"), w.holds.size, servers.signInOpen()]).toEqual([[], 0, false]);
      known();
      await servers.startSignIn(TASK, "proj");
      // Started again while it is open, at a moment git does not answer: the open one is not touched.
      noKey();
      await refused(servers.startSignIn(TASK, "proj"), "ext-changed");
      expect([w.holds.size, servers.signInOpen()]).toEqual([1, true]);
      known();
      finishInBrowser("proj");
      await look();
      expect(w.changes).toEqual([auth("proj")]);
    });

    test("an entry of that name in a folder above whose repository is not known: refused too, for no later look could judge it", async () => {
      w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1" }), entry("proj", "approved", { folder: "/work", fileKey: null })];
      await refused(servers.startSignIn(TASK, "proj"), "ext-changed");
      expect(w.session.ops("auth-start")).toEqual([]);
    });

    test("outside a repository a sign-in starts as before: the folder's real path is the key", async () => {
      w.chain = [entry("proj", "approved", { entry: PROJECT, fingerprint: "fp-1", fileKey: TREE })];
      w.session.repoKey = null;
      await servers.startSignIn(TASK, "proj");
      finishInBrowser("proj");
      await look();
      expect(w.changes).toEqual([auth("proj")]);
    });

    test("a server of this repository's own, while git names no repository: refused when it could not say, and started as before where there certainly is none", async () => {
      const folder = path.join(ROOT, `plain-${(worlds += 1)}`);
      mkdirSync(folder);
      w.session.rows = [{ name: "mine", status: "needs-auth", scope: "local", config: http("https://needs-auth.example.invalid") }];
      Object.assign(w.session, { cwd: folder, repoKey: null });
      await servers.startSignIn(TASK, "mine");
      expect(servers.signInOpen()).toBe(true);
      servers.cancelSignIn(TASK, "mine");
      Object.assign(w.session, { repoUnknown: true });
      // This session asks git again only a minute after it last did.
      expect((await refused(servers.startSignIn(TASK, "mine"), "ext-changed")).message).toEndWith("is not known. Try again in a minute.");
      expect(servers.signInOpen()).toBe(false);
    });

    test("approved between the look and the switch: it is asked again right before the switch, and left on", async () => {
      await servers.startSignIn(TASK, "proj");
      changeProject();
      finishInBrowser("proj");
      const call = w.session.call.bind(w.session);
      let statusReads = 0;
      w.session.call = async <T,>(op: string, args?: unknown): Promise<T> => {
        // The look's own read, then the one right before the switch: the approval lands in between.
        if (op === "status" && (statusReads += 1) === 2) {
          w.chain = [entry("proj", "approved", { entry: { command: "npx", args: ["other"] }, fingerprint: "fp-2" })];
          w.notApproved.delete("proj");
        }
        return call<T>(op, args);
      };
      try {
        await look();
        await until(() => statusReads >= 2);
        await new Promise((resolve) => setTimeout(resolve, 5));
      } finally {
        w.session.call = call;
      }
      expect(w.session.ops("toggle")).toEqual([]);
      expect(w.session.row("proj").status).toBe("connected");
    });

    test("a stopped sign-in's guard counts as an open sign-in until it ends", async () => {
      await stoppedUnstarted();
      expect(servers.signInOpen()).toBe(true);
      // Its next look finds the sign-in would have expired by then.
      w.advance(MCP_SIGN_IN_MS);
      await until(() => w.timers.size === 0);
      expect(servers.signInOpen()).toBe(false);
    });
  });

  test("two scopes signing in to one name each keep the session for their own", async () => {
    const asTask = w.session;
    await servers.startSignIn(TASK, "auth");
    await servers.startSignIn(ACCOUNT, "auth");
    expect(w.holds.size).toBe(2);
    servers.cancelSignIn(ACCOUNT, "auth");
    expect(Object.values(held())).toEqual([1_000 + MCP_SIGN_IN_MS]);
    expect(servers.signInOpen()).toBe(true);
    servers.cancelSignIn(TASK, "auth");
    expect([w.holds.size, servers.signInOpen(), asTask === w.session]).toEqual([0, false, true]);
  });

  test("signed in already, from another session: no address, and this session reconnects to find it", async () => {
    w.session.auth.add("auth");
    w.session.authAnswer = { requiresUserAction: false, callbackExpected: false };
    expect(await servers.startSignIn(TASK, "auth")).toEqual({ requiresUserAction: false, callbackExpected: false, expiresAt: 1_000 });
    expect(w.session.row("auth").status).toBe("connected");
    expect(w.log).toContain("guarded auth");
    expect(w.holds.size).toBe(0);
  });

  test("an address that is not a web address is never handed on", async () => {
    w.session.authAnswer = { authUrl: "file:///etc/hosts", requiresUserAction: true, callbackExpected: true };
    await refused(servers.startSignIn(TASK, "auth"), "ext-claude-failed");
    expect(w.holds.size).toBe(0);
  });

  test("a pasted callback is submitted, then the server reconnected through the guard, then the others told once", async () => {
    await servers.startSignIn(TASK, "auth");
    expect(await servers.submitCallback(TASK, "auth", ` ${CALLBACK} `)).toEqual({ ok: true, status: "connected" });
    expect(w.session.ops("auth-callback")).toEqual([{ name: "auth", url: CALLBACK }]);
    expect(w.session.calls.map(([op]) => op)).toEqual(["capabilities", "status", "auth-start", "auth-callback", "reconnect", "status"]);
    expect(w.log).toContain("guarded auth");
    expect(w.changes).toEqual([auth("auth")]);
    expect([w.holds.size, w.timers.size]).toEqual([0, 0]);
  });

  test("a callback for a definition nobody approved: no reconnect, and the stored sign-in is told all the same", async () => {
    await servers.startSignIn(TASK, "auth");
    w.notApproved.add("auth");
    await refused(servers.submitCallback(TASK, "auth", CALLBACK), "ext-changed");
    expect(w.session.ops("reconnect")).toEqual([]);
    expect(w.changes).toHaveLength(1);
  });

  test("a refused callback tells nobody, and its message holds no code", async () => {
    await refused(servers.submitCallback(TASK, "auth", "not an address"), "invalid");
    const err = await refused(servers.submitCallback(TASK, "auth", CALLBACK), "ext-claude-failed");
    expect(err.message).toContain("No active OAuth flow");
    expect(err.message).not.toContain("code-secret-1");
    expect(w.changes).toEqual([]);
  });

  test("Claude's refusal of a sign-in, an address or a sign-out holds nothing of the server's definition", async () => {
    w.accounts.get("a")!.user = { auth: { type: "http", url: "https://auth.example.invalid/mcp?k=query-secret-value-1", headers: { "X-Api-Key": SECRET } } };
    for (const op of ["auth-start", "auth-callback", "auth-clear"]) w.session.fail[op] = () => new ExtError("ext-claude-failed", `HTTP 403: ${SECRET} of query-secret-value-1 may not register`);
    for (const ask of [() => servers.startSignIn(TASK, "auth"), () => servers.submitCallback(TASK, "auth", CALLBACK), () => servers.signOut(TASK, "auth")]) {
      const { message } = await refused(ask(), "ext-claude-failed");
      expect(message).toBe(`HTTP 403: ${EXT_MASK} of ${EXT_MASK} may not register`);
    }
    expect(w.holds.size).toBe(0);
  });

  test("an address keeps the session from before it is sent until the others are told, each of two by itself", async () => {
    await servers.startSignIn(TASK, "auth");
    const seen: number[] = [];
    const call = w.session.call.bind(w.session);
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let sent = 0;
    w.session.call = (async (op: string, args?: unknown) => {
      if (op !== "auth-callback") return call(op, args);
      seen.push(w.holds.size);
      await gates[sent++]!.promise;
      return null;
    }) as typeof w.session.call;
    w.session.auth.add("auth");
    const both = [servers.submitCallback(TASK, "auth", CALLBACK), servers.submitCallback(TASK, "auth", CALLBACK)];
    await until(() => seen.length === 2);
    expect(seen).toEqual([2, 3]); // the sign-in's own, and one for each address
    gates[0]!.resolve();
    await both[0];
    expect(w.holds.size).toBe(1); // the sign-in is over, the second address is not
    gates[1]!.resolve();
    await both[1];
    expect(w.holds.size).toBe(0);
  });

  test("a connector is not looked at by itself; the user's reconnect ends its sign-in", async () => {
    expect(await servers.startSignIn(TASK, CONNECTOR)).toMatchObject({ callbackExpected: false });
    expect(w.timers.size).toBe(1);
    w.session.auth.add(CONNECTOR);
    expect(await servers.reconnect(TASK, CONNECTOR)).toEqual({ ok: true, status: "connected" });
    await until(() => w.changes.length === 1);
    expect([w.holds.size, w.timers.size]).toEqual([0, 0]);
  });

  test("sign-out clears it in the session and tells the account's others", async () => {
    finishInBrowser("auth");
    expect(await servers.signOut(TASK, "auth")).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.session.row("auth").status).toBe("needs-auth");
    expect(w.changes).toEqual([auth("auth")]);
  });

  test("a sign-in stays on the asked account, also on a backup of a stack", async () => {
    w.first = "first";
    await servers.startSignIn(TASK, "auth");
    await servers.submitCallback(TASK, "auth", CALLBACK);
    expect(w.log.filter((l) => l.startsWith("lock") || l.startsWith("child"))).toEqual([]);
    expect(w.changes.map((c) => c.harnessId)).toEqual(["a"]);
  });
});

/* ── Connectors and approvals ───────────────────────────────────────────── */

describe("connectors", () => {
  const NOTES = { name: "notes", url: "https://notes.example.invalid/mcp" };

  test("added with --web on the asked account, then the duplicate check is due", async () => {
    w.first = "first";
    expect(await servers.addConnector(TASK, NOTES)).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.runs).toEqual([{ harness: "a", args: ["mcp", "add", "--web", "notes", NOTES.url] }]);
    expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config" }]);
    expect(w.log).toEqual(["after", "census a"]);
    const line = "claude mcp add --web more https://more.example.invalid/mcp";
    expect(await servers.add(TASK, { line })).toMatchObject({ added: ["more"], failed: [] });
    expect(w.changes).toHaveLength(2);
    await refused(servers.add(TASK, { line, scope: "project" }), "invalid");
  });

  test("a failed command answers with the page to add it on; an address with a secret never becomes an argument", async () => {
    w.cliFail = () => ({ exitCode: 1, message: "no browser" });
    const err = await refused(servers.addConnector(TASK, NOTES), "ext-claude-failed");
    expect([err.message, err.extra]).toEqual(["no browser", { link: CLAUDE_CONNECTORS_URL }]);
    expect([w.changes, w.log]).toEqual([[], []]);
    servers = makeServers({ ...w.deps(), cli: { during: (_folder, work) => work(), run: () => Promise.reject(new ExtError("ext-not-trusted", "no folder")) } });
    expect((await refused(servers.addConnector(TASK, NOTES), "ext-claude-failed")).extra).toEqual({ link: CLAUDE_CONNECTORS_URL });

    w.runs = [];
    for (const url of ["https://u:p@notes.example.invalid", "https://notes.example.invalid/?key=abc", "ftp://x", "x"]) {
      await refused(servers.addConnector(TASK, { name: "notes", url }), "invalid");
    }
    await refused(servers.addConnector(TASK, { name: "--scope", url: NOTES.url }), "invalid");
    expect(w.runs).toEqual([]);
  });

  test("one that ended unseen may have been added: the duplicate check is due, sessions are told, and the person checks first", async () => {
    w.cliFail = () => ({ exitCode: -1, message: UNSEEN, unknown: true });
    const err = await refused(servers.addConnector(TASK, NOTES), "ext-claude-failed");
    expect([err.message, err.extra]).toEqual([`${UNSEEN} ${CHECK_FIRST}`, { link: CLAUDE_CONNECTORS_URL }]);
    expect(w.log).toEqual(["after", "census a"]);
  });
});

describe("approve and reject", () => {
  const request = { folder: TREE, fingerprint: "fp-x" };

  test("the decision is stored first, then every session is told once; the answer says when it starts", async () => {
    w.chain = [entry("x", "approved")];
    w.conversation = true;
    w.session.caps = caps({ dynamic: [{ name: "x", fingerprint: "fp-x" }] });
    w.session.rows = [{ name: "x", status: "connected", scope: "dynamic" }];
    expect(await servers.approve(TASK, "x", request)).toEqual({ ok: true, waiting: 2, held: true, connects: "now", status: "connected" });
    expect(w.log.slice(0, 2)).toEqual(["approve x", "after"]);
    expect(w.changes).toEqual([{ harnessId: "a", change: { kind: "approval" }, acting: w.session }]);
    w.session.rows = [{ name: "x", status: "failed", error: "no such program", scope: "dynamic" }];
    expect(await servers.approve(TASK, "x", request)).toMatchObject({ connects: "now", error: "no such program" });
    w.changes = [];
    expect(await servers.reject(TASK, "x", request)).toEqual({ ok: true, waiting: 2, held: true, connects: null });
    expect(w.log).toContain("reject x");
    expect(w.changes).toHaveLength(1);
  });

  describe("started at once: the answer says how it came up, and only `connected` is connected", () => {
    beforeEach(() => {
      w.chain = [entry("x", "approved")];
      w.session.caps = caps({ dynamic: [{ name: "x", fingerprint: "fp-x" }] });
    });
    const approved = async (row: RawRow, settle?: () => void) => {
      w.session.rows = [row];
      const answer = servers.approve(TASK, "x", request);
      if (settle) {
        await until(() => w.timers.size > 0);
        settle();
        w.advance(250);
      }
      return answer;
    };

    test("it needs a sign-in", async () => {
      expect(await approved({ name: "x", status: "needs-auth", scope: "dynamic" })).toEqual({ ok: true, waiting: 2, held: true, connects: "now", status: "needs-auth" });
    });

    test("it failed, with its error", async () => {
      expect(await approved({ name: "x", status: "failed", error: "no such program", scope: "dynamic" })).toMatchObject({ connects: "now", status: "failed", error: "no such program" });
    });

    test("it was still connecting: its status once it is not", async () => {
      expect(await approved({ name: "x", status: "pending", scope: "dynamic" }, () => void (w.session.row("x").status = "connected"))).toMatchObject({ connects: "now", status: "connected" });
    });

    test("it is still connecting after the wait, which has an end", async () => {
      w.session.rows = [{ name: "x", status: "pending", scope: "dynamic" }];
      let answer: unknown;
      const done = servers.approve(TASK, "x", request).then((a) => void (answer = a));
      for (let looks = 0; answer === undefined && looks < 20; looks += 1) {
        await until(() => answer !== undefined || w.timers.size > 0);
        w.advance(250);
      }
      await done;
      expect(answer).toMatchObject({ connects: "now", status: "pending" });
      expect(answer).not.toHaveProperty("error");
    });

    test("its status could not be read", async () => {
      expect(await approved({ name: "other", status: "connected", scope: "user" })).toMatchObject({ connects: "now", status: null });
    });
  });

  test("during a turn it starts at its end; what cannot be connected live starts with the next session", async () => {
    const connects = async () => (await servers.approve(TASK, "x", request)).connects;
    w.chain = [entry("x", "approved")];
    w.turnOpen = true;
    expect(await connects()).toBe("turn-end");
    w.chain = [entry("x", "approved", { entry: { command: "${BIN}" } })];
    expect(await connects()).toBe("restart");
    w.chain = [entry("x", "approved")];
    w.session.kind = "child";
    expect(await connects()).toBe("restart");
    // The approval stands when the session cannot be read afterwards.
    w.session.fail.status = () => new ExtError("ext-no-session", "gone");
    expect(await connects()).toBe("restart");
  });

  test("approved in a session the account's own --strict-mcp-config started: not in this session, and not after a restart", async () => {
    const connects = async () => (await servers.approve(TASK, "x", request)).connects;
    w.chain = [entry("x", "approved")];
    w.session.caps = caps({}, { strict: true });
    expect(await connects()).toBe("not-in-session");
    w.session.caps = caps({}, { strict: true, reason: "error" });
    expect(await connects()).toBe("restart");
  });

  test("a refusal is passed on and nobody is told; an account has no repository", async () => {
    const deps = w.deps();
    servers = makeServers({ ...deps, approvals: { ...deps.approvals, approve: () => Promise.reject(new ExtError("ext-changed", "changed")) } });
    await refused(servers.approve(TASK, "x", request), "ext-changed");
    await refused(servers.approve(ACCOUNT, "x", request), "invalid");
    await refused(servers.reject(TASK, "x", { folder: TREE } as never), "invalid");
    expect(w.changes).toEqual([]);
  });
});

/* ── With the real runner and reader, against the stub ──────────────────── */

// The stub is a POSIX script.
describe.skipIf(process.platform === "win32")("against the Claude stub", () => {
  test("add, edit with the header masked, a failed add, and remove: what is stored, and no secret in an argument or a message", async () => {
    const home = path.join(ROOT, "stub-account");
    mkdirSync(home);
    w.accounts.set("a", { harness: { id: "a", kind: "claude-code", label: "Stub", home } as Harness, user: {}, local: {}, switches: {} });
    const { readAccountJson: _modelOnly, ...deps } = w.deps();
    const real = makeServers({ ...deps, cli: makeClaudeCli(), config: makeConfigRead() });
    const stored = (): Record<string, unknown> => JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers;

    await real.add(ACCOUNT, { definition: ACME, name: "acme", clientSecret: "client-secret-1" });
    expect(stored().acme).toMatchObject(ACME);
    w.session.rows = [{ name: "acme", status: "connected", scope: "user", config: ACME }];
    const shown = one((await real.list(ACCOUNT)).servers, "acme").config!;
    expect(JSON.stringify(shown)).not.toContain(SECRET);

    await real.edit(ACCOUNT, "acme", { definition: { ...shown, url: MOVED.url } as McpServerDefinition, scope: "user" });
    expect(stored().acme).toMatchObject({ ...ACME, url: MOVED.url as string });

    seedStubExt(home, { knobs: { cliFail: { "mcp add-json": "cannot store {stdin}" } } });
    const err = await refused(real.add(ACCOUNT, { definition: ACME, name: "more" }), "ext-claude-failed");
    expect(err.message).toContain("cannot store");
    expect(err.message).not.toContain(SECRET);

    await real.remove(ACCOUNT, "acme", "user");
    expect(stored()).toEqual({});
    const commands = readStubCommands(home);
    expect(commands.map((c) => c.argv[1])).toEqual(["add-json", "remove", "add-json", "add-json", "remove"]);
    const argv = JSON.stringify(commands.map((c) => c.argv));
    expect(argv).not.toContain(SECRET);
    expect(argv).not.toContain("client-secret-1");
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("an edit that stops between its commands, against the Claude stub", () => {
  let homes = 0;
  /** An account on the stub with `acme` stored, and a `claude` that stops for good at command `at` of the edit. */
  async function stopped(at: number, when: "before" | "after", refuse?: number) {
    const home = path.join(ROOT, `stops-${(homes += 1)}`);
    mkdirSync(home);
    w.accounts.set("a", { harness: { id: "a", kind: "claude-code", label: "Stub", home } as Harness, user: {}, local: {}, switches: {} });
    const real = makeClaudeCli();
    const { readAccountJson: _modelOnly, ...deps } = w.deps();
    let seen = -1;
    let reached = false;
    const cli: ServersDeps["cli"] = {
      during: real.during,
      run: async (harness, a) => {
        if (seen < 0) return real.run(harness, a);
        seen += 1;
        if (seen - 1 === refuse) return { ok: false, exitCode: 1, message: "refused" };
        if (seen - 1 !== at) return real.run(harness, a);
        if (when === "after") await real.run(harness, a);
        reached = true;
        // The core stops here: nothing after it runs.
        return new Promise<never>(() => {});
      },
    };
    const servers = makeServers({ ...deps, cli, config: makeConfigRead() });
    await servers.add(ACCOUNT, { definition: ACME, name: "acme" });
    seen = 0;
    void servers.edit(ACCOUNT, "acme", { definition: { ...MOVED, headers: { Authorization: EXT_MASK } } as McpServerDefinition, scope: "user" });
    await until(() => reached);
    const stored = (): Record<string, unknown> => JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers ?? {};
    const commands = (): string[] => readStubCommands(home).map((c) => c.argv.slice(1, 3).join(" "));
    // The edit hangs in this process, so it is still under way here: the files on disk, not the list's leftovers.
    const files = (): string[] => journalFiles(w.dataDir);
    const logged: string[] = [];
    /** The next start of a core, with the writer of the file gone or, with `alive`, still there. */
    const restart = (alive = false) =>
      recoverServerEdits({ dataDir: w.dataDir, cli: real, getHarness: deps.getHarness, accounts: async () => [...w.accounts.values()].map((a) => a.harness), config: makeConfigRead(), table: alive ? w.table : fakeGone(), log: (l) => logged.push(l) });
    const argv = (): string => JSON.stringify(readStubCommands(home).map((c) => c.argv));
    return { stored, commands, files, restart, logged, argv };
  }
  const fakeGone = (): ProcessTable => ({ ...fakeTable(), read: async () => null });
  const MOVED_WITH_HEADER = { ...MOVED, headers: ACME.headers };

  test("before the remove: the old entry is there, so the copy only goes", async () => {
    const t = await stopped(0, "before");
    expect(t.files()).toHaveLength(1);
    await t.restart();
    expect([t.files(), t.stored().acme, t.commands()]).toEqual([[], ACME, ["add-json acme"]]);
  });

  test("after the remove: the next start puts the old entry back, on stdin", async () => {
    const t = await stopped(0, "after");
    expect(t.stored()).toEqual({});
    await t.restart();
    expect([t.files(), t.stored().acme]).toEqual([[], ACME]);
    expect(t.commands()).toEqual(["add-json acme", "remove acme", "add-json acme"]);
    expect(t.argv()).not.toContain(SECRET);
    expect(t.logged.join("\n")).toContain('"acme" was put back');
    expect(t.logged.join("\n")).not.toContain(SECRET);
  });

  test("after the new entry was stored: it stays, and the copy goes", async () => {
    const t = await stopped(1, "after");
    await t.restart();
    expect([t.files(), t.stored().acme]).toEqual([[], MOVED_WITH_HEADER]);
    expect(t.commands()).toEqual(["add-json acme", "remove acme", "add-json acme"]);
  });

  test("after a refused add, before the old one was put back: the next start puts it back", async () => {
    const t = await stopped(2, "before", 1);
    expect(t.stored()).toEqual({});
    await t.restart();
    expect([t.files(), t.stored().acme]).toEqual([[], ACME]);
  });

  test("a core whose writer still runs, as during a hand-off, leaves the edit to it", async () => {
    const t = await stopped(0, "after");
    await t.restart(true);
    expect([t.files().length, t.stored()]).toEqual([1, {}]);
  });
});
