/**
 * servers.ts (docs/plans/claude-mcp-plugins-parity.md §4 T13a) against a small model of Claude: accounts with stored servers,
 * sessions with status rows, and a `claude` that obeys the measured facts (F6, F12 to F14, F21, F31). The last part runs the
 * real runner and reader against the Claude stub.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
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
import type { ClassifiedEntry, ExtChange, ExtErrorCode, ExtScope, ExtSession } from "./types.ts";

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

class World {
  accounts = new Map<string, Account>();
  projectFile: Record<string, unknown> = {};
  task = { id: "t1", agent: "a", workdir: REPO, worktreePath: TREE, repositories: [] } as unknown as Task;
  trusted = true;
  project: ExtContext["project"] = "listed";
  /** The first account of the stack "a" is a backup of. */
  first: string | null = null;
  session = new Session();
  child = new Session({ kind: "child", harnessId: "first" });
  turnOpen = false;
  conversation = false;
  chain: ClassifiedEntry[] | "unknown" = [];
  census: CensusRecord | null = null;
  notApproved = new Set<string>();
  runs: CliRun[] = [];
  /** A command this returns something for fails with it; `done`: after Claude did it. */
  /** The folder and the number of commands of every group a closing waits for as a whole. */
  together: [string | undefined, number][] = [];
  cliFail: (run: CliRun) => { exitCode: number; message: string; done?: boolean } | undefined = () => undefined;
  changes: { harnessId: string; change: ExtChange; acting: ExtSession | undefined }[] = [];
  log: string[] = [];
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
      notices: { noteStatus: async (_s, rows) => void this.log.push(`noted ${rows.length}`) },
      config: {
        readStoredServer: async (harness, scope, name) => {
          const servers = this.stored(harness.id, scope);
          return Object.hasOwn(servers, name) ? structuredClone(servers[name]) : null;
        },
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
          return failure ? { ok: false, exitCode: failure.exitCode, message: failure.message } : result!;
        },
      },
      accountWrite: async (id, fn) => {
        const writeAccount = this.first ?? id;
        this.log.push(`lock ${writeAccount}`);
        const result = await fn({ writeAccount, members: [...new Set([writeAccount, id])], mirrorsSettings: true });
        this.log.push("mirror");
        return result;
      },
      afterChange: async (harnessId, change, acting) => {
        this.log.push("after");
        this.changes.push({ harnessId, change, acting });
        return { waiting: 2, held: true };
      },
      claimServerSwitch: async (id, key, name) => void this.log.push(`claim ${id} ${key} ${name}`),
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
const one = (rows: ServerRow[], name: string): ServerRow => {
  const found = named(rows, name);
  expect(found.map((r) => r.name)).toEqual([name]);
  return found[0]!;
};

/* ── The list ───────────────────────────────────────────────────────────── */

describe("list", () => {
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

  test("a strict launch says why; the switch and the user's own strict flag are not that", async () => {
    w.session.caps = caps({}, { strict: true, reason: "unreadable" });
    w.chain = "unknown";
    expect(await servers.list(TASK)).toMatchObject({ strict: "unreadable", holdOff: false });
    w.session.caps = caps({}, { reason: "switched-off" });
    expect(await servers.list(TASK)).toMatchObject({ strict: null, holdOff: true });
    w.session.caps = caps({}, { strict: true });
    expect(await servers.list(TASK)).toMatchObject({ strict: null, holdOff: false });
  });

  test("on a backup account, edit is offered only for what the stack's first account stores", async () => {
    w.first = "first";
    w.accounts.get("first")!.user = { acme: ACME };
    w.accounts.get("a")!.user = { acme: ACME, own: LOCAL_TOOL };
    w.session.rows = [{ name: "acme", status: "connected", scope: "user", config: ACME }, { name: "own", status: "connected", scope: "user", config: LOCAL_TOOL }];
    const { servers: rows } = await servers.list(TASK);
    expect(one(rows, "acme").actions).toContain("edit");
    expect(one(rows, "own").actions).toEqual(["disable", "reconnect"]);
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
    w.cliFail = () => ({ exitCode: -1, message: "did not finish", done: true });
    expect((await servers.add(TASK, { definition: ACME, name: "acme" })).added).toEqual(["acme"]);
    w.cliFail = () => ({ exitCode: -1, message: "did not finish" });
    await refused(servers.add(TASK, { definition: ACME, name: "other" }), "ext-claude-failed");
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

  test("removes, then adds; what was sent masked or left out keeps its stored value; running sessions reconnect it", async () => {
    const next = { ...MOVED, headers: { Authorization: "•••", "X-New": "1" } } as McpServerDefinition;
    // Its header is its own credential, so no sign-in was lost with the old entry.
    expect(await servers.edit(TASK, "acme", { definition: next, scope: "user" })).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.runs.map((r) => r.args)).toEqual([["mcp", "remove", "acme", "--scope", "user"], ["mcp", "add-json", "acme", "-", "--scope", "user"]]);
    expect(stored("acme")).toEqual({ ...MOVED, headers: { Authorization: `Bearer ${SECRET}`, "X-New": "1" } });
    expect(w.changes).toEqual([{ harnessId: "a", change: { kind: "config", reconnect: ["acme"] }, acting: w.session }]);

    await servers.edit(TASK, "tool", { definition: { type: "stdio", command: "bunx", args: ["tool"] }, scope: "user" });
    expect(stored("tool")).toMatchObject({ command: "bunx", env: LOCAL_TOOL.env as object });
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

  test("when it cannot be put back either, the message says the server is gone", async () => {
    w.cliFail = (r) => (r.args[1] === "add-json" ? { exitCode: 1, message: "disk full" } : undefined);
    expect((await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed")).message).toContain("it is removed: disk full");
  });

  test("a failed remove stops the edit; one that was stopped after it removed goes on", async () => {
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: 1, message: "locked" } : undefined);
    await refused(servers.edit(TASK, "acme", { definition: MOVED, scope: "user" }), "ext-claude-failed");
    expect(stored("acme")).toEqual(ACME);
    expect(w.runs).toHaveLength(1);
    w.cliFail = (r) => (r.args[1] === "remove" ? { exitCode: -1, message: "did not finish", done: true } : undefined);
    await servers.edit(TASK, "acme", { definition: MOVED, scope: "user" });
    expect(stored("acme")).toMatchObject(MOVED);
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
  });
});

test("remove: the named scope's entry only, one afterChange, and Claude's refusal as its message", async () => {
  const a = w.accounts.get("a")!;
  a.user = { acme: ACME };
  a.local = { acme: ACME };
  expect(await servers.remove(TASK, "acme", "local")).toEqual({ ok: true, waiting: 2, held: true });
  expect(w.runs[0]).toMatchObject({ args: ["mcp", "remove", "acme", "--scope", "local"], cwd: TREE });
  expect([Object.keys(a.user), Object.keys(a.local)]).toEqual([["acme"], []]);
  expect(w.changes.map((c) => c.change)).toEqual([{ kind: "config" }]);
  w.cliFail = () => ({ exitCode: 1, message: "locked" });
  expect((await refused(servers.remove(TASK, "acme", "user"), "ext-claude-failed")).message).toBe("locked");
  expect(w.changes).toHaveLength(1);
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
    expect(w.log).toEqual(["lock a", "mirror", "after"]);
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

  test("refused for an account, before the first start and in the neutral folder: the switch belongs to a repository", async () => {
    await refused(servers.toggle(ACCOUNT, "acme", false), "invalid");
    w.session.cwd = extProbeCwd();
    w.project = "not-started";
    expect((await refused(servers.toggle(TASK, "acme", false), "invalid")).message).toContain("Start the task once first");
    w.project = "untrusted";
    await refused(servers.toggle(TASK, "acme", false), "ext-not-trusted");
    expect(w.session.ops("toggle")).toEqual([]);
  });

  test("on a backup account the first account is switched too and the entry is claimed, before the mirror runs", async () => {
    w.first = "first";
    expect(await servers.toggle(TASK, "acme", false)).toEqual({ ok: true, waiting: 2, held: true });
    expect(w.session.row("acme").status).toBe("disabled");
    expect(w.child.ops("toggle")).toEqual([{ name: "acme", enabled: false }]);
    expect(w.log).toEqual(["lock first", "child first", "noted 2", `claim a ${REPO} acme`, "mirror", "after"]);
  });

  test("when the first account cannot be switched: no claim, no copy that would undo it, and the answer says so", async () => {
    w.first = "first";
    w.child.fail.toggle = () => new ExtError("ext-claude-failed", "Server not found: acme");
    const answer = await servers.toggle(TASK, "acme", false);
    expect(answer).toMatchObject({ ok: true, waiting: 2 });
    expect(answer.note).toMatch(/off on Account a only.*Account first.*Server not found/);
    expect(w.log).toEqual(["lock first", "child first", "noted 2", "noted 2", "after"]);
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
      expect(w.log.slice(-3)).toEqual([`claim a ${REPO} ${NOTES}`, "mirror", "after"]);
    });

    test("it never appears and nothing is stored for it: switched on the backup only, with no claim and no note", async () => {
      const start = w.now;
      expect(await switchOff()).toEqual({ ok: true, waiting: 2, held: true });
      expect(w.now - start).toBe(3_000);
      expect(w.child.ops("toggle")).toEqual([]);
      expect(w.log.filter((l) => !l.startsWith("noted"))).toEqual(["lock first", "child first", "mirror", "after"]);
    });

    for (const list of ["disabledMcpServers", "enabledMcpServers"] as const) {
      test(`it never appears but ${list} of the first account names it: not absent, so the user is told it was not switched there`, async () => {
        w.accounts.get("first")!.switches = { [list]: [NOTES] };
        expect((await switchOff()).note).toContain("Account first");
        expect(w.log.filter((l) => !l.startsWith("noted"))).toEqual(["lock first", "child first", "after"]);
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
    expect(held()).toEqual({ "server:auth": 1_000 + MCP_SIGN_IN_MS });
    w.advance(3_000);
    await until(() => w.session.ops("status").length === 1 && w.timers.size === 2);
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
    expect(held()).toEqual({ [`server:${CONNECTOR}`]: 1_000 + MCP_SIGN_IN_MS });
    w.advance(1);
    expect([w.holds.size, w.timers.size]).toEqual([0, 0]);
    expect(w.session.calls.map(([op]) => op)).toEqual(["auth-start"]);
    expect(w.changes).toEqual([]);
  });

  test("cancel lets go of that sign-in only; a second start replaces the first one's ten minutes", async () => {
    await servers.startSignIn(TASK, "auth");
    w.now += 100;
    await servers.startSignIn(TASK, "auth2");
    servers.cancelSignIn(TASK, "auth2");
    expect(held()).toEqual({ "server:auth": 1_000 + MCP_SIGN_IN_MS });
    w.now += 100;
    await servers.startSignIn(TASK, "auth");
    expect(held()).toEqual({ "server:auth": 1_200 + MCP_SIGN_IN_MS });
    expect(w.timers.size).toBe(2);
    servers.cancelSignIn(TASK, "auth");
    servers.cancelSignIn(TASK, "auth");
    expect([w.holds.size, w.timers.size, w.changes]).toEqual([0, 0, []]);
  });

  test.each(["ext-no-session", "not-found"] as const)("when the session ends (%s) the sign-in is over and not looked at again; another failure is", async (code) => {
    await servers.startSignIn(TASK, "auth");
    for (const [i, failure] of [new ExtError("ext-busy", "later"), new ConnectionDownError()].entries()) {
      w.session.fail.status = () => failure;
      w.advance(3_000);
      await until(() => w.session.ops("status").length === i + 1 && w.timers.size === 2);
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

  test("not for a definition nobody approved: Claude's own callback would start it", async () => {
    w.notApproved.add("auth");
    await refused(servers.startSignIn(TASK, "auth"), "ext-changed");
    expect(w.session.ops("auth-start")).toEqual([]);
    expect(w.holds.size).toBe(0);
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
    expect(w.session.calls.map(([op]) => op)).toEqual(["auth-start", "auth-callback", "reconnect", "status"]);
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
});

describe("approve and reject", () => {
  const request = { folder: TREE, fingerprint: "fp-x" };

  test("the decision is stored first, then every session is told once; the answer says when it starts", async () => {
    w.chain = [entry("x", "approved")];
    w.conversation = true;
    w.session.caps = caps({ dynamic: [{ name: "x", fingerprint: "fp-x" }] });
    w.session.rows = [{ name: "x", status: "connected", scope: "dynamic" }];
    expect(await servers.approve(TASK, "x", request)).toEqual({ ok: true, waiting: 2, held: true, connects: "now" });
    expect(w.log.slice(0, 2)).toEqual(["approve x", "after"]);
    expect(w.changes).toEqual([{ harnessId: "a", change: { kind: "approval" }, acting: w.session }]);
    w.session.rows = [{ name: "x", status: "failed", error: "no such program", scope: "dynamic" }];
    expect(await servers.approve(TASK, "x", request)).toMatchObject({ connects: "now", error: "no such program" });
    w.changes = [];
    expect(await servers.reject(TASK, "x", request)).toEqual({ ok: true, waiting: 2, held: true, connects: null });
    expect(w.log).toContain("reject x");
    expect(w.changes).toHaveLength(1);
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
