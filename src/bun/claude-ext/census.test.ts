/**
 * census.ts (docs/plans/claude-mcp-plugins-parity.md §3.8) over the real preference table, with a session that obeys F1: a
 * connector pushes out the plugin's server at its address, and only once the connectors have arrived.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeMcpUrl, type McpStatusRow } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { CensusDeps } from "./census.ts";
import type { ExtSession } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-census-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");

const { preferences } = await import("../db-async.ts");
const { claudeExtCensusKey } = await import("../db-core/ops/claude-ext.ts");
const { makeCensus } = await import("./census.ts");
const { ExtError } = await import("./types.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

let counter = 0;
type Plugin = { plugin: string; server: string; url?: string };
const plugin = (name: string, url?: string): Plugin => ({ plugin: name, server: `plugin:${name}:api`, ...(url === undefined ? {} : { url }) });
const codeOf = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: unknown) => (e instanceof ExtError ? e.code : `not an ExtError: ${String(e)}`));

function world(over: Partial<CensusDeps> = {}) {
  const w = {
    id: `claude-${(counter += 1)}`,
    gone: false,
    /** Enabled for the account, and the ones a task's repository adds. */
    plugins: [] as Plugin[],
    repoPlugins: [] as Plugin[],
    connectors: {} as Record<string, string>,
    /** The user's own servers. */
    own: {} as Record<string, string>,
    strict: false,
    diskReads: 0,
    /** The task each of those reads was made for. */
    readFor: [] as (string | undefined)[],
    /** The reads before the connectors arrive. */
    early: 0,
    started: 0,
    closed: 0,
    logged: [] as string[],
    onStatus: undefined as (() => void | Promise<void>) | undefined,
  };
  const row = (name: string, scope: string, url: string | undefined, status: McpStatusRow["status"] = "connected"): McpStatusRow =>
    ({ name, scope, status, config: url === undefined ? { type: "stdio", command: "node" } : { type: "http", url } });
  const rows = (plugins: Plugin[], connectorsIn = true): McpStatusRow[] => {
    const connectors = connectorsIn ? Object.entries(w.connectors) : [];
    const taken = new Set([...connectors.map(([, u]) => u), ...Object.values(w.own)].map(normalizeMcpUrl));
    return [
      ...Object.entries(w.own).map(([n, u]) => row(n, "user", u)),
      ...connectors.map(([n, u]) => row(n, "claudeai", u, "needs-auth")),
      ...plugins.filter((p) => p.url === undefined || !taken.has(normalizeMcpUrl(p.url.replace("${HOST}", "vars.invalid")))).map((p) => row(p.server, "dynamic", p.url, connectorsIn ? "connected" : "pending")),
    ];
  };
  const deps: CensusDeps = {
    config: { readPluginServersOnDisk: async (_h, cwd, taskId) => ((w.diskReads += 1), w.readFor.push(taskId), cwd === undefined ? w.plugins : [...w.plugins, ...w.repoPlugins]) },
    getHarness: async (id) => (w.gone ? null : ({ id, kind: "claude-code", label: "Test" } as Harness)),
    preferences,
    sessions: () => ({
      census: async (harnessId) => {
        w.started += 1;
        let reads = 0;
        return {
          kind: "child", purpose: "census", harnessId, cwd: "/neutral", repoKey: null,
          call: async <T>(op: string): Promise<T> => {
            if (op === "capabilities") return { launch: { strict: w.strict } } as T;
            if (op !== "status") throw new Error(`unexpected ${op}`);
            await w.onStatus?.();
            return (w.strict ? [] : rows(w.plugins, (reads += 1) > w.early)) as T;
          },
        };
      },
      close: async () => void (w.closed += 1),
    }),
    now: () => 777,
    sleep: async () => {},
    settleMs: 1_000,
    refreshDelayMs: 1,
    log: (line) => void w.logged.push(line),
    ...over,
  };
  const census = makeCensus(deps);
  const session: ExtSession = { kind: "live", harnessId: w.id, taskId: "task", cwd: "/repo", repoKey: "/repo", call: async () => { throw new Error("a live session is not asked"); } };
  return Object.assign(w, { deps, census, session, raw: () => preferences.get(claudeExtCensusKey(w.id)), liveRows: () => rows([...w.plugins, ...w.repoPlugins]) });
}

describe("run", () => {
  test("one address is a match, also when only the query, the case of the host or a slash differ", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://Maps.invalid/mcp?source=plugin"), plugin("notes", "https://notes.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp/?source=connector", "claude.ai Other": "https://other.invalid/mcp" };
    const found = await w.census.run(w.id);
    expect(found).toEqual({
      checkedAt: 777,
      hidden: [{ connector: "claude.ai Maps", plugin: "maps", server: "plugin:maps:api", picked: false, address: "https://maps.invalid/mcp" }],
      unidentified: [],
      connectors: ["claude.ai Maps", "claude.ai Other"],
    });
    expect(await w.census.stored(w.id)).toEqual(found);
    expect([w.started, w.closed]).toEqual([1, 1]);
  });

  test("it looks again until the connectors have arrived", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    w.early = 3;
    expect((await w.census.run(w.id)).hidden).toHaveLength(1);
  });

  test("no match: unidentified; a program, or one the user's own server took the place of, is not", async () => {
    const w = world();
    // The stand-in drops the first for a reason the file does not show: its address has a variable.
    w.plugins = [plugin("vars", "https://${HOST}/mcp"), plugin("mine", "https://mine.invalid/mcp"), plugin("program")];
    w.connectors = { "claude.ai Vars": "https://vars.invalid/mcp" };
    w.own = { mine: "https://mine.invalid/mcp" };
    const found = await w.census.run(w.id);
    expect(found.unidentified).toEqual([{ plugin: "vars", server: "plugin:vars:api" }]);
    expect(found.hidden).toEqual([]);
  });

  test("nothing dropped: nothing hidden", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Other": "https://other.invalid/mcp" };
    expect(await w.census.run(w.id)).toMatchObject({ hidden: [], unidentified: [] });
  });

  test("no plugin declares a server: an empty record is stored and no session starts", async () => {
    const w = world();
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    expect(await w.census.run(w.id)).toEqual({ checkedAt: 777, hidden: [], unidentified: [], connectors: [] });
    expect(await w.raw()).not.toBeNull();
    expect(w.started).toBe(0);
  });

  test("a session that fails, or was started strict, stores nothing and is closed", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.strict = true;
    expect(await codeOf(w.census.run(w.id))).toBe("ext-no-session");
    w.strict = false;
    w.onStatus = () => {
      throw new ExtError("ext-no-session", "it died");
    };
    expect(await codeOf(w.census.run(w.id))).toBe("ext-no-session");
    expect(await w.raw()).toBeNull();
    expect([w.started, w.closed]).toEqual([2, 2]);
  });

  test("two at once are one check, and the next one looks again", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    const [a, b] = await Promise.all([w.census.run(w.id), w.census.run(w.id)]);
    expect(a).toEqual(b);
    expect(w.started).toBe(1);
    w.connectors = { "claude.ai Other": "https://other.invalid/mcp" };
    expect((await w.census.run(w.id)).hidden).toEqual([]);
    expect(w.started).toBe(2);
  });

  test("an account removed while its check runs gets no record back", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    w.onStatus = () => void (w.gone = true);
    expect(await codeOf(w.census.run(w.id))).toBe("not-found");
    expect(await w.raw()).toBeNull();
  });
});

describe("pick", () => {
  const unidentified = async () => {
    const w = world();
    w.plugins = [plugin("vars", "https://${HOST}/mcp")];
    w.connectors = { "claude.ai Vars": "https://vars.invalid/mcp", "claude.ai Other": "https://other.invalid/mcp" };
    await w.census.run(w.id);
    return w;
  };
  const hidden = (connector: string) => [{ connector, plugin: "vars", server: "plugin:vars:api", picked: true }];

  test("is stored, can be changed, and is used by the next check while its connector is there", async () => {
    const w = await unidentified();
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Other");
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Vars");
    expect(await w.census.stored(w.id)).toMatchObject({ hidden: hidden("claude.ai Vars"), unidentified: [] });
    expect(await w.census.run(w.id)).toMatchObject({ hidden: hidden("claude.ai Vars"), unidentified: [] });
    // Claude no longer drops it.
    w.connectors = { "claude.ai Other": "https://other.invalid/mcp" };
    expect(await w.census.run(w.id)).toMatchObject({ hidden: [], unidentified: [] });
  });

  test("one made while a check runs is not lost", async () => {
    const w = await unidentified();
    w.onStatus = async () => {
      w.onStatus = undefined;
      await w.census.pick(w.id, "plugin:vars:api", "claude.ai Vars");
    };
    expect((await w.census.run(w.id)).hidden).toEqual(hidden("claude.ai Vars"));
  });

  test("taken back, the server is one nobody named again; with no pick there is nothing to take back", async () => {
    const w = await unidentified();
    const before = await w.raw();
    await w.census.pick(w.id, "plugin:vars:api", null);
    expect(await w.raw()).toBe(before);
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Vars");
    await w.census.pick(w.id, "plugin:vars:api", null);
    expect(await w.census.stored(w.id)).toMatchObject({ hidden: [], unidentified: [{ plugin: "vars", server: "plugin:vars:api" }] });
    expect(await w.census.run(w.id)).toMatchObject({ hidden: [], unidentified: [{ plugin: "vars", server: "plugin:vars:api" }] });
  });

  test("taking back or changing a pick leaves what a check found by its address for the same server", async () => {
    const w = await unidentified();
    const byAddress = { connector: "claude.ai Other", plugin: "vars", server: "plugin:vars:api", picked: false, address: "https://other.invalid/mcp" };
    const store = (picked: string) => w.deps.preferences.set(claudeExtCensusKey(w.id), JSON.stringify({
      checkedAt: 5, hidden: [byAddress, ...hidden(picked)], unidentified: [], connectors: ["claude.ai Other", "claude.ai Vars"],
    }));
    await store("claude.ai Vars");
    await w.census.pick(w.id, "plugin:vars:api", null);
    // Not one nobody named either: the check found what it duplicates.
    expect(await w.census.stored(w.id)).toMatchObject({ hidden: [byAddress], unidentified: [] });
    await store("claude.ai Vars");
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Other");
    expect((await w.census.stored(w.id))?.hidden).toEqual([byAddress, ...hidden("claude.ai Other")]);
  });

  test("stays while its server is dropped, also when its connector is not listed, and the list still names that connector", async () => {
    const w = await unidentified();
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Vars");
    // A launch kept the picked connector out, so the session lists only the other one, and the plugin's server is still dropped.
    w.connectors = { "claude.ai Other": "https://other.invalid/mcp" };
    const ownRows = w.deps.sessions;
    const found = await makeCensus({ ...w.deps, sessions: () => ({ ...ownRows(), census: async (harnessId) => {
      const child = await ownRows().census(harnessId);
      return { ...child, call: async <T>(op: Parameters<ExtSession["call"]>[0]): Promise<T> => (op === "status" ? (await child.call<McpStatusRow[]>(op)).filter((r) => r.name !== "plugin:vars:api") as T : child.call<T>(op)) };
    } }) }).run(w.id);
    expect(found).toMatchObject({ hidden: hidden("claude.ai Vars"), unidentified: [], connectors: ["claude.ai Other", "claude.ai Vars"] });
  });

  test("an unknown server or connector, or no check yet, is refused", async () => {
    const w = await unidentified();
    const before = await w.raw();
    expect(await codeOf(w.census.pick(w.id, "plugin:none:api", "claude.ai Vars"))).toBe("not-found");
    expect(await codeOf(w.census.pick(w.id, "plugin:vars:api", "claude.ai Nobody"))).toBe("invalid");
    expect(await w.raw()).toBe(before);
    const none = world();
    expect(await codeOf(none.census.pick(none.id, "plugin:vars:api", "claude.ai Vars"))).toBe("not-found");
  });
});

describe("noteLiveStatus", () => {
  test("adds a repository's plugin once and removes nothing", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp", "claude.ai Team": "https://team.invalid/mcp" };
    await w.census.run(w.id);
    w.repoPlugins = [plugin("team", "https://team.invalid/mcp")];
    w.readFor.length = 0;
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(true);
    // The task's folder is read as that task's, so its trust and its worktree are the ones that count (review 9, S21).
    expect(new Set(w.readFor)).toEqual(new Set([w.session.taskId]));
    const after = await w.census.stored(w.id);
    expect(after?.hidden.map((h) => h.connector)).toEqual(["claude.ai Maps", "claude.ai Team"]);
    expect(after?.checkedAt).toBe(777);
    // Another session, or the first one after the core restarted, runs without the plugin's server just the same.
    expect(await w.census.noteLiveStatus({ ...w.session, taskId: "other" }, w.liveRows())).toBe(true);
    expect(await makeCensus(w.deps).noteLiveStatus(w.session, w.liveRows())).toBe(true);
    expect(await w.census.stored(w.id)).toEqual(after);
    // A session started with both hidden shows no connector of theirs at all.
    w.connectors = { "claude.ai Other": "https://other.invalid/mcp" };
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(false);
    expect(await w.census.stored(w.id)).toEqual(after);
  });

  test("with no check yet it stores one that says so; a child's status, or one with no duplicate, adds nothing", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Other": "https://other.invalid/mcp" };
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(false);
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    expect(await w.census.noteLiveStatus({ ...w.session, kind: "child" }, w.liveRows())).toBe(false);
    expect(await w.raw()).toBeNull();
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(true);
    expect(await w.census.stored(w.id)).toMatchObject({ checkedAt: 0, hidden: [{ connector: "claude.ai Maps" }] });
    // 0 means no check has run: the next check stores the time it ran.
    expect((await w.census.run(w.id)).checkedAt).toBe(777);
  });
});

describe("noteLiveStatus and a pick", () => {
  test("a server with no address of its own counts while the user's pick names a connector the session runs, and not once it is taken back", async () => {
    const w = world();
    w.plugins = [plugin("vars", "https://${HOST}/mcp")];
    w.connectors = { "claude.ai Vars": "https://vars.invalid/mcp", "claude.ai Other": "https://other.invalid/mcp" };
    await w.census.run(w.id);
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(false);
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Vars");
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(true);
    await w.census.pick(w.id, "plugin:vars:api", null);
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(false);
    // A pick of a connector this session does not run: the next launch hides it, and this session has no duplicate of it.
    await w.census.pick(w.id, "plugin:vars:api", "claude.ai Other");
    const withoutOther = w.liveRows().filter((r) => r.name !== "claude.ai Other");
    expect(await w.census.noteLiveStatus(w.session, withoutOther)).toBe(false);
  });
});

describe("an entry only a live session can find", () => {
  test("a check keeps it, the first one and one with no plugin for the account too, and replaces its own", async () => {
    const team = { connector: "claude.ai Team", plugin: "team", server: "plugin:team:api", picked: false, address: "https://team.invalid/mcp" };
    const w = world();
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp", "claude.ai Team": "https://team.invalid/mcp" };
    w.repoPlugins = [plugin("team", "https://team.invalid/mcp")];
    expect(await w.census.noteLiveStatus(w.session, w.liveRows())).toBe(true);
    expect(await w.census.run(w.id)).toMatchObject({ checkedAt: 777, hidden: [team] });
    expect(w.started).toBe(0);
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    const maps = { connector: "claude.ai Maps", plugin: "maps", server: "plugin:maps:api", picked: false, address: "https://maps.invalid/mcp" };
    expect((await w.census.run(w.id)).hidden).toEqual([team, maps]);
    w.connectors = { "claude.ai Team": "https://team.invalid/mcp" };
    expect((await w.census.run(w.id)).hidden).toEqual([team]);
  });
});

describe("the address of an entry", () => {
  const team = { connector: "claude.ai Team", plugin: "team", server: "plugin:team:api", picked: false };
  const at = (address: string) => [{ ...team, address }];

  test("is stored without its query, and follows the plugin and its connector when both move", async () => {
    const w = world();
    w.connectors = { "claude.ai Team": "https://team.invalid/mcp" };
    w.repoPlugins = [plugin("team", "https://Team.invalid/mcp/?key=value")];
    await w.census.noteLiveStatus(w.session, w.liveRows());
    expect((await w.census.stored(w.id))?.hidden).toEqual(at("https://team.invalid/mcp"));
    w.connectors = { "claude.ai Team": "https://moved.invalid/mcp" };
    w.repoPlugins = [plugin("team", "https://moved.invalid/mcp")];
    await w.census.noteLiveStatus(w.session, w.liveRows());
    expect((await w.census.stored(w.id))?.hidden).toEqual(at("https://moved.invalid/mcp"));
  });

  test("is added to an entry stored without one, which stays valid, and never to one the user picked", async () => {
    const w = world();
    w.connectors = { "claude.ai Team": "https://team.invalid/mcp" };
    w.repoPlugins = [plugin("team", "https://team.invalid/mcp")];
    const store = (picked: boolean) => w.deps.preferences.set(claudeExtCensusKey(w.id), JSON.stringify({ checkedAt: 5, hidden: [{ ...team, picked }], unidentified: [], connectors: [] }));
    for (const picked of [true, false]) {
      await store(picked);
      expect((await w.census.stored(w.id))?.hidden).toEqual([{ ...team, picked }]);
      await w.census.noteLiveStatus({ ...w.session, taskId: String(picked) }, w.liveRows());
      expect((await w.census.stored(w.id))?.hidden).toEqual(picked ? [{ ...team, picked }] : at("https://team.invalid/mcp"));
    }
  });
});

describe("the cost of noteLiveStatus", () => {
  const noted = async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    const ask = (over: Partial<ExtSession> = {}, rows = w.liveRows()) => w.census.noteLiveStatus({ ...w.session, ...over }, rows);
    expect(await ask()).toBe(true);
    expect(w.diskReads).toBe(1);
    return { w, ask };
  };

  test("the same servers are not looked up again, whatever their state and order", async () => {
    const { w, ask } = await noted();
    const rows = [...w.liveRows(), { name: "own", scope: "user", status: "pending" as const }];
    expect(await ask({}, rows)).toBe(true);
    expect(w.diskReads).toBe(2);
    expect(await ask({}, rows.map((r) => ({ ...r, status: "failed" as const, error: "x" })).reverse())).toBe(true);
    expect(w.diskReads).toBe(2);
    // Another session, scope or address is another question.
    await ask({ taskId: "other" }, rows);
    await ask({}, rows.map((r) => (r.name === "own" ? { ...r, scope: "local" } : r)));
    expect(await ask({}, [{ name: "claude.ai Maps", scope: "claudeai", status: "connected", config: { url: "https://moved.invalid/mcp" } }])).toBe(false);
    expect(w.diskReads).toBe(5);
  });

  test("a change of the account's plugins or record makes the next one look again, also when it comes in between", async () => {
    const { w, ask } = await noted();
    const acts: (() => unknown)[] = [() => w.census.run(w.id), () => codeOf(w.census.pick(w.id, "plugin:none:api", "x"))];
    for (const act of acts) {
      await act();
      const before = w.diskReads;
      await ask();
      await ask();
      expect(w.diskReads).toBe(before + 1);
    }
    const open = Promise.withResolvers<void>();
    const held = makeCensus({ ...w.deps, refreshDelayMs: 60_000, config: { readPluginServersOnDisk: async () => {
      w.diskReads += 1;
      await open.promise;
      return w.plugins;
    } } });
    const first = held.noteLiveStatus(w.session, w.liveRows());
    held.scheduleRefresh(w.id);
    open.resolve();
    await first;
    const before = w.diskReads;
    await held.noteLiveStatus(w.session, w.liveRows());
    await held.noteLiveStatus(w.session, w.liveRows());
    expect(w.diskReads).toBe(before + 1);
    held.scheduleRefresh(w.id);
  });

  test("a task's new process is another session, and no answer is kept for longer than 10 minutes", async () => {
    let at = 1_000;
    const w = world({ now: () => at });
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    const ask = () => w.census.noteLiveStatus(w.session, w.liveRows());
    expect(await ask()).toBe(false);
    // Installed in a terminal: its server is dropped, so the rows are the same.
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.census.forgetSession("other");
    expect(await ask()).toBe(false);
    w.census.forgetSession("task");
    expect(await ask()).toBe(true);
    w.plugins = [];
    at += 10 * 60_000 - 1;
    expect(await ask()).toBe(true);
    at += 1;
    expect(await ask()).toBe(false);
  });

  test("remembers a bounded number of sessions", async () => {
    const { w, ask } = await noted();
    for (let i = 0; i < 64; i += 1) await ask({ taskId: `t${i}` });
    const before = w.diskReads;
    await ask({ taskId: "t63" });
    expect(w.diskReads).toBe(before);
    await ask();
    expect(w.diskReads).toBe(before + 1);
  });
});

describe("scheduleRefresh", () => {
  const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
    while (!(await done())) await new Promise((r) => setImmediate(r));
  };

  test("several changes end in one more check, which starts after the one that was running", async () => {
    const w = world();
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];
    w.onStatus = async () => {
      order.push(`start ${w.started}`);
      if (w.started === 1) await gate.promise;
      order.push(`end ${w.started}`);
    };
    const first = w.census.run(w.id);
    await until(() => order.length === 1);
    for (let i = 0; i < 3; i += 1) w.census.scheduleRefresh(w.id);
    // A timer set after it has fired, so the refresh is waiting now.
    await new Promise((r) => setTimeout(r, 10));
    gate.resolve();
    await first;
    await until(() => w.closed === 2);
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(w.logged).toEqual([]);
  });

  test("tells the windows when what it found changed, fewer duplicates too, and not when only the time of the check did", async () => {
    const changed: string[] = [];
    let clock = 1;
    const w = world({ changed: (id) => void changed.push(id), now: () => (clock += 1) });
    w.plugins = [plugin("maps", "https://maps.invalid/mcp")];
    w.connectors = { "claude.ai Maps": "https://maps.invalid/mcp" };
    const refresh = async (closed: number): Promise<void> => {
      w.census.scheduleRefresh(w.id);
      await until(() => w.closed === closed);
      // The comparison and the notice come after the session is closed.
      await new Promise((r) => setTimeout(r, 10));
    };
    await refresh(1);
    expect(changed).toEqual([w.id]);
    await refresh(2);
    expect(changed).toEqual([w.id]);
    w.connectors = {};
    await refresh(3);
    expect(changed).toEqual([w.id, w.id]);
    expect((await w.census.stored(w.id))?.hidden).toEqual([]);
  });

  test("a failed one is logged by kind only and leaves the record", async () => {
    const w = world();
    w.gone = true;
    w.census.scheduleRefresh(w.id);
    await until(() => w.logged.length > 0);
    expect(w.logged).toEqual(["[claude-ext] could not check an account for duplicate connectors: ExtError"]);
  });
});

test("a stored record that is not one counts as none", async () => {
  const w = world();
  for (const text of ["{", "[]", "{}", '{"checkedAt":1,"hidden":{},"unidentified":[],"connectors":[]}']) {
    await preferences.set(claudeExtCensusKey(w.id), text);
    expect(await w.census.stored(w.id)).toBeNull();
  }
  await preferences.set(claudeExtCensusKey(w.id), '{"checkedAt":1,"hidden":[{"connector":5},{"connector":"c","plugin":"p","server":"s"}],"unidentified":[null],"connectors":["c",7]}');
  expect(await w.census.stored(w.id)).toEqual({ checkedAt: 1, hidden: [{ connector: "c", plugin: "p", server: "s", picked: false }], unidentified: [], connectors: ["c"] });
});
