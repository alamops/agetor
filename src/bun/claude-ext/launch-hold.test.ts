/** launch-hold.ts (docs/plans/claude-mcp-plugins-parity.md §3.6, steps 0 to 6, and E3 of §11.2) with injected neighbours. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CensusRecord } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { LaunchHoldDeps, LaunchHoldInput } from "./launch-hold.ts";
import type { ClassifiedEntry } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_EXT_HOLD"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-launch-hold-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
delete process.env.AGETOR_CLAUDE_EXT_HOLD;

const { holdSwitchedOff, makeLaunchHold, strictReasonOf } = await import("./launch-hold.ts");
const { makeCensus } = await import("./census.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const HARNESS = { id: "claude-a", kind: "claude-code", label: "Test" } as Harness;
const SECRET = "value-that-must-not-be-logged";
const entry = (name: string, state: ClassifiedEntry["state"], folder = "/repo"): ClassifiedEntry => ({
  folder, fileKey: folder, name, entry: { command: "node", env: { TOKEN: SECRET } }, fingerprint: `fp-${name}`, state,
});
const record = (...servers: string[]): CensusRecord => ({
  checkedAt: 5, unidentified: [], connectors: [], hidden: servers.map((s) => ({ connector: `claude.ai ${s}`, plugin: s, server: `plugin:${s}:api`, picked: false })),
});
const never = <T>(): Promise<T> => new Promise<T>(() => {});

function setup(o: { chain?: ClassifiedEntry[] | "unknown"; stored?: CensusRecord | null; onDisk?: string[] } & Partial<LaunchHoldDeps> = {}) {
  const calls: string[] = [];
  const logged: string[] = [];
  const { chain = [], stored = null, onDisk = ["maps", "notes"], ...over } = o;
  const hold = makeLaunchHold({
    approvals: { chainFor: async () => (calls.push("chain"), chain) },
    census: { stored: async () => (calls.push("stored"), stored), run: async () => (calls.push("run"), record("maps")) },
    config: { readPluginServersOnDisk: async () => onDisk.map((plugin) => ({ plugin, server: `plugin:${plugin}:api` })) },
    askVersion: async () => (calls.push("version"), "2.1.350 (Claude Code)"),
    log: (line) => void logged.push(line),
    ...over,
  });
  return { calls, logged, hold: (a: Partial<LaunchHoldInput> = {}) => hold({ harness: HARNESS, cwd: "/repo", claudeVersion: "2.1.348 (Claude Code)", census: "run", ...a }) };
}

describe("step 0, the kill switch", () => {
  test.each(["0", "false", "off", "no", " OFF "])("%p holds nothing, hides nothing and reads nothing", async (value) => {
    process.env.AGETOR_CLAUDE_EXT_HOLD = value;
    try {
      const t = setup({ chain: "unknown", stored: record("maps") });
      expect(await t.hold()).toEqual({ settings: {}, strict: false, pending: [], reason: "switched-off" });
      await t.hold();
      expect(t.calls).toEqual([]);
      expect(t.logged).toHaveLength(1);
    } finally {
      delete process.env.AGETOR_CLAUDE_EXT_HOLD;
    }
  });
  test("any other value leaves the hold on", () => {
    for (const value of [undefined, "", "1", "true", "on", "nope"]) expect(holdSwitchedOff({ AGETOR_CLAUDE_EXT_HOLD: value })).toBe(false);
  });
});

describe("why a session runs with no MCP server", () => {
  test.each([
    [{ strict: false }, null],
    [{ strict: false, reason: "switched-off" }, null],
    [{ strict: true, reason: "unreadable" }, "unreadable"],
    [{ strict: true, reason: "claude-too-old" }, "claude-too-old"],
    [{ strict: true, reason: "error" }, "error"],
    // The account's own arguments asked for it: nothing to explain, with the kill switch on or off.
    [{ strict: true }, null],
    [{ strict: true, reason: "switched-off" }, null],
  ] as const)("%o: %p", (launch, expected) => {
    expect(strictReasonOf(launch)).toBe(expected);
  });
});

describe("steps 1 to 4, project servers", () => {
  test("a file that cannot be read starts the session strict, and no check is started", async () => {
    const t = setup({ chain: "unknown" });
    expect(await t.hold()).toEqual({ settings: {}, strict: true, pending: [], reason: "unreadable" });
    expect(t.calls).toEqual(["chain"]);
  });

  test("holds each name with any entry that is not approved, once, and lists the ones to answer", async () => {
    const t = setup({
      chain: [entry("ok", "approved"), entry("new", "pending-new"), entry("no", "rejected"), entry("changed", "pending-changed"), entry("twice", "approved"), entry("twice", "pending-new", "/")],
    });
    const got = await t.hold({ census: "none" });
    expect(got.strict).toBe(false);
    expect(got.reason).toBeUndefined();
    expect(got.settings).toEqual({ disabledMcpjsonServers: ["new", "no", "changed", "twice"] });
    expect(got.pending.map((p) => [p.name, p.folder, p.state, p.liveConnect])).toEqual([
      ["new", "/repo", "new", true], ["changed", "/repo", "changed", true], ["twice", "/", "new", false],
    ]);
  });

  test("nothing to hold or hide adds nothing to the launch, on an old or unknown version too, and asks for none", async () => {
    for (const claudeVersion of ["2.1.100", null]) {
      const t = setup({ chain: [entry("ok", "approved")] });
      expect(await t.hold({ claudeVersion, census: "none" })).toEqual({ settings: {}, strict: false, pending: [] });
      expect(t.calls).toEqual(["chain"]);
    }
  });

  const held = [entry("new", "pending-new")];
  test.each(["2.1.347", "2.1.347 (Claude Code)", "2.1.348-beta.1", "1.9.999"])("something to hold on %p is strict, with the pending list", async (version) => {
    const t = setup({ chain: held, askVersion: async () => (t.calls.push("version"), version) });
    const got = await t.hold();
    expect([got.strict, got.reason, got.settings, got.pending.map((p) => p.name)]).toEqual([true, "claude-too-old", {}, ["new"]]);
    expect(t.calls).toEqual(["chain", "version"]);
  });

  test("the version of the binary about to run decides, not the one the caller saw last", async () => {
    // Downgraded since the last look: a hold by name would hold nothing.
    const older = setup({ chain: held, askVersion: async () => "2.1.347 (Claude Code)" });
    expect(await older.hold({ claudeVersion: "2.1.350 (Claude Code)" })).toMatchObject({ strict: true, reason: "claude-too-old" });
    // Upgraded since: no reason to start without servers.
    const newer = setup({ chain: held, askVersion: async () => "2.1.350 (Claude Code)" });
    expect(await newer.hold({ claudeVersion: "2.1.100 (Claude Code)", census: "none" })).toEqual({
      settings: { disabledMcpjsonServers: ["new"] }, strict: false, pending: expect.any(Array),
    });
  });

  test("the version is asked once a launch, and only a good answer in time holds by name", async () => {
    const good = setup({ chain: held });
    expect((await good.hold({ claudeVersion: null, census: "none" })).settings).toEqual({ disabledMcpjsonServers: ["new"] });
    expect(good.calls).toEqual(["chain", "version", "chain"]);
    const old = setup({ chain: held, askVersion: async () => "2.1.347", versionWaitMs: 20 });
    expect(await old.hold({ claudeVersion: "2.1.350" })).toMatchObject({ strict: true, reason: "claude-too-old" });
  });

  test("a version that does not come in time, or says nothing, is a check that could not be made, never a claude too old", async () => {
    for (const askVersion of [async () => null, async () => "no number", () => never<string>()]) {
      const t = setup({ chain: held, askVersion, versionWaitMs: 20 });
      const got = await t.hold({ claudeVersion: "2.1.350" });
      expect([got.strict, got.reason, got.pending.map((p) => p.name)]).toEqual([true, "error", ["new"]]);
    }
  });
});

describe("step 5, connectors to hide", () => {
  const hiding = { deniedMcpServers: [{ serverName: "claude.ai maps" }] };

  test("none: nothing is read", async () => {
    const t = setup({ stored: record("maps") });
    expect((await t.hold({ census: "none" })).settings).toEqual({});
    expect(t.calls).toEqual(["chain"]);
  });

  test("stored: what is stored, and a check is never started", async () => {
    expect((await setup({ stored: record("maps") }).hold({ census: "stored" })).settings).toEqual(hiding);
    const empty = setup();
    expect((await empty.hold({ census: "stored" })).settings).toEqual({});
    expect(empty.calls).toEqual(["chain", "stored", "chain"]);
  });

  test("run: a stored check is used, an empty one too; with none, one runs now", async () => {
    const t = setup({ stored: record("maps", "notes") });
    expect((await t.hold()).settings.deniedMcpServers).toEqual([{ serverName: "claude.ai maps" }, { serverName: "claude.ai notes" }]);
    const none = setup({ stored: record() });
    expect((await none.hold()).settings).toEqual({});
    expect([...t.calls, ...none.calls]).not.toContain("run");
    const first = setup();
    expect((await first.hold()).settings).toEqual(hiding);
    expect(first.calls).toEqual(["chain", "stored", "run", "chain"]);
  });

  test("a check that fails or is late hides nothing and the launch goes on", async () => {
    for (const run of [async () => { throw new Error("no child"); }, () => never<CensusRecord>()]) {
      const t = setup({ chain: [entry("new", "pending-new")], census: { stored: async () => null, run }, censusWaitMs: 20 });
      const got = await t.hold();
      expect([got.strict, got.reason, got.settings]).toEqual([false, undefined, { disabledMcpjsonServers: ["new"] }]);
    }
  });

  test("a duplicate seen live before any check ran: the check runs, and the duplicate counts if it fails", async () => {
    const live = { ...record("notes"), checkedAt: 0 };
    expect((await setup({ stored: live }).hold()).settings).toEqual(hiding);
    const failing = setup({ census: { stored: async () => live, run: async () => { throw new Error("no child"); } } });
    expect((await failing.hold()).settings.deniedMcpServers).toEqual([{ serverName: "claude.ai notes" }]);
  });

  test("a connector stays when this session does not load the plugin it was hidden for", async () => {
    const t = setup({ stored: record("maps", "notes"), onDisk: ["maps"] });
    expect((await t.hold()).settings).toEqual(hiding);
  });

  test("a connector stays when the plugin's server has moved to another address; an entry without an address still counts", async () => {
    const maps = { connector: "claude.ai maps", plugin: "maps", server: "plugin:maps:api" };
    const hides = async (over: { picked: boolean; address?: string }, url?: string): Promise<boolean> => {
      const t = setup({
        stored: { ...record(), hidden: [{ ...maps, ...over }] },
        config: { readPluginServersOnDisk: async () => [{ plugin: "maps", server: "plugin:maps:api", ...(url === undefined ? {} : { url }) }] },
      });
      return (await t.hold()).settings.deniedMcpServers !== undefined;
    };
    const found = { picked: false, address: "https://maps.invalid/mcp" };
    expect(await hides(found, "https://Maps.invalid/mcp/?source=plugin")).toBe(true);
    expect(await hides(found, "https://moved.invalid/mcp")).toBe(false);
    expect(await hides(found, "https://${HOST}/mcp")).toBe(false);
    expect(await hides(found)).toBe(false); // a program now
    expect(await hides({ picked: true }, "https://moved.invalid/mcp")).toBe(true);
    expect(await hides({ picked: false }, "https://moved.invalid/mcp")).toBe(true);
  });

  test("two launches of one account share one check; nothing is stored for one that fails", async () => {
    const prefs = new Map<string, string>();
    let children = 0;
    let fail = true;
    const config = { readPluginServersOnDisk: async () => [{ plugin: "maps", server: "plugin:maps:api", url: "https://maps.invalid/mcp" }] };
    const census = makeCensus({
      config,
      getHarness: async () => HARNESS,
      preferences: { get: async (k) => prefs.get(k) ?? null, set: async (k, v) => prefs.set(k, v) },
      sessions: () => ({
        census: async () => {
          children += 1;
          return {
            kind: "child", purpose: "census", harnessId: HARNESS.id, cwd: "/neutral", repoKey: null,
            call: async <T>(op: string): Promise<T> => {
              if (fail) throw new Error("it died");
              return (op === "capabilities" ? { launch: { strict: false } } : [{ name: "claude.ai maps", scope: "claudeai", status: "needs-auth", config: { url: "https://maps.invalid/mcp" } }]) as T;
            },
          };
        },
        close: async () => {},
      }),
    });
    const t = setup({ census, config });
    const both = () => Promise.all([t.hold(), t.hold()]);
    expect((await both()).map((h) => h.settings)).toEqual([{}, {}]);
    expect([children, prefs.size]).toEqual([1, 0]);
    fail = false;
    expect((await both()).map((h) => h.settings)).toEqual([hiding, hiding]);
    expect([children, prefs.size]).toEqual([2, 1]);
  });
});

describe("a server added to the file during a wait", () => {
  /** The file gains `late` while `slow` is waited for, however short that is. */
  const adding = (slow: "version" | "stored" | "census" | "plugins") => {
    const chain = slow === "version" ? [entry("new", "pending-new")] : [];
    const during = (what: typeof slow) => void (slow === what && chain.push(entry("late", "pending-new")));
    return setup({
      approvals: { chainFor: async () => [...chain] },
      askVersion: async () => (during("version"), "2.1.350"),
      census: { stored: async () => (during("stored"), null), run: async () => (during("census"), record("maps")) },
      config: { readPluginServersOnDisk: async () => (during("plugins"), [{ plugin: "maps", server: "plugin:maps:api" }]) },
    });
  };

  test.each(["version", "stored", "census", "plugins"] as const)("is held: the files are read again after the %s", async (slow) => {
    const got = await adding(slow).hold({ claudeVersion: null });
    const names = slow === "version" ? ["new", "late"] : ["late"];
    expect(got).toMatchObject({ strict: false, settings: { disabledMcpjsonServers: names, deniedMcpServers: [{ serverName: "claude.ai maps" }] } });
    expect(got.pending.map((p) => p.name)).toEqual(names);
  });

  test("what is decided on is the last thing asked for, and each question is asked once", async () => {
    const chains = [[], [entry("late", "pending-new")], [entry("late", "pending-new"), entry("later", "pending-new")]];
    const t = setup({ stored: record("maps"), approvals: { chainFor: async () => (t.calls.push("chain"), chains.shift()!) } });
    expect((await t.hold()).settings.disabledMcpjsonServers).toEqual(["late", "later"]);
    expect(t.calls).toEqual(["chain", "stored", "chain", "version", "chain"]);
  });

  test("a file that becomes unreadable meanwhile starts the session strict", async () => {
    const chains: (ClassifiedEntry[] | "unknown")[] = [[], "unknown"];
    const t = setup({ approvals: { chainFor: async () => chains.shift()! } });
    expect(await t.hold()).toMatchObject({ strict: true, reason: "unreadable" });
  });
});

describe("a failure inside", () => {
  test.each(["chain", "stored", "plugins", "version"])("%s throws: strict, with no definition in the log", async (where) => {
    const boom = async (): Promise<never> => {
      throw new Error(`bad entry ${SECRET}`);
    };
    const t = setup({
      chain: [entry("new", "pending-new")],
      stored: record("maps"),
      ...(where === "chain" ? { approvals: { chainFor: boom } } : {}),
      ...(where === "stored" ? { census: { stored: boom, run: boom } } : {}),
      ...(where === "plugins" ? { config: { readPluginServersOnDisk: boom } } : {}),
      ...(where === "version" ? { askVersion: boom } : {}),
    });
    expect(await t.hold({ claudeVersion: where === "version" ? null : "2.1.350" })).toEqual({ settings: {}, strict: true, pending: [], reason: "error" });
    expect(t.logged).toHaveLength(1);
    expect(t.logged[0]).not.toContain(SECRET);
  });
});
