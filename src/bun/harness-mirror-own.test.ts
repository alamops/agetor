/**
 * What a backup account has of its own in the files the mirror merges, over several copies (docs/architecture/harness-stacks.md):
 * a part it adds to a value of the stack's, an entry Claude refreshes there, a value set again by hand, a shared plugin folder.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// POSIX-only, as harness-mirror.test.ts (symlinks, POSIX paths).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";
process.env.AGETOR_DATA_DIR ??= mkdtempSync(path.join(tmpdir(), "agetor-mirror-own-"));

type Json = Record<string, unknown>;
type Stack = Awaited<ReturnType<typeof import("./harness-stacks.ts").harnessStacks.create>>;

let dbm: typeof import("./db.ts");
let mirror: typeof import("./harness-mirror.ts");
let stacks: typeof import("./harness-stacks.ts");
let rows: typeof import("./harness-mirror-provenance.ts").mirrorProvenance;
let restoreHarnesses: () => void;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  dbm = await import("./db.ts");
  mirror = await import("./harness-mirror.ts");
  stacks = await import("./harness-stacks.ts");
  rows = (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
});
if (!AGETOR_WINDOWS_SKIP) afterAll(() => restoreHarnesses());

const SETTINGS = "settings.json";
const INSTALLED = "plugins/installed_plugins.json";
const KNOWN = "plugins/known_marketplaces.json";

const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const put$ = (root: string, rel: string, doc: unknown) => put(path.join(root, rel), JSON.stringify(doc));
const get$ = (root: string, rel = SETTINGS): Json => (existsSync(path.join(root, rel)) ? (JSON.parse(readFileSync(path.join(root, rel), "utf8")) as Json) : {});

let seq = 0;
async function pair(kind: "claude-code" | "codex" = "claude-code") {
  const n = ++seq;
  const account = (name: string) => {
    const home = mkdtempSync(path.join(tmpdir(), `agetor-own-${name}-`));
    const id = `mirror-own-${name}-${n}`;
    dbm.harnesses.insert({ id, kind, label: id, home, env: {} } as never);
    return { id, root: kind === "codex" ? path.join(home, ".codex") : home };
  };
  const [first, backup] = [account("first"), account("backup")];
  const stack = await stacks.harnessStacks.create({ label: `own-${n}`, kind, members: [first.id, backup.id], mirrorMode: "full" });
  return { first: first.root, backup: backup.root, id: backup.id, stack };
}
type Pair = Awaited<ReturnType<typeof pair>>;

/** The three ways a copy is made: a change through the extensions manager, the stack's Save, and a swap to the account. */
const COPIES: [string, (stack: Stack, id: string, rel: string) => Promise<import("./harness-mirror.ts").MirrorResult>][] = [
  ["a change of that file", (stack, _id, rel) => mirror.mirrorStack(stack, { only: [rel] })],
  ["Save", (stack) => mirror.mirrorStack(stack, {})],
  ["swap", (stack, id) => mirror.mirrorForSwap(stack, id)],
];

/** A plugin of marketplace `m` with its files on an account, as an install record. */
function install(root: string, plugin: string, extra: Json = {}, version = "1.0.0"): Json {
  const installPath = path.join(root, "plugins", "cache", "m", plugin, version);
  put(path.join(installPath, "plugin.json"), version);
  return { scope: "user", installPath, version, ...extra };
}
const market = (root: string, lastUpdated: string, extra: Json = {}) =>
  ({ m: { source: { source: "github", repo: "owner/m" }, installLocation: path.join(root, "plugins", "marketplaces", "m"), lastUpdated, ...extra } });
const marketFile = (root: string) => path.join(root, "plugins", "marketplaces", "m", "marketplace.json");

describe.skipIf(AGETOR_WINDOWS_SKIP)("a part the backup adds to a value of the stack's is its own", () => {
  interface Case {
    what: string;
    rel: string;
    /** The first account's file. */
    theirs: (p: Pair) => Json;
    /** Its file once it changed another part of the value. */
    changed: (p: Pair) => Json;
    /** What the backup had before the first copy. */
    had?: Json;
    /** The backup's addition, made in its own file. */
    add: (doc: any, p: Pair) => void;
    /** The value in the backup's file. */
    at: (doc: any) => unknown;
    /** The value while the first account has `theirs`, and once it has none. */
    both: (p: Pair) => unknown;
    alone: (p: Pair) => unknown;
  }
  const project = (p: Pair) => ({ ...install(p.backup, "notes"), scope: "project", projectPath: "/own/project" });
  const cases: Case[] = [
    {
      what: "options of another plugin", rel: SETTINGS,
      theirs: () => ({ pluginConfigs: { "x@m": { options: { k: 1 } } } }),
      changed: () => ({ pluginConfigs: { "x@m": { options: { k: 2 } } } }),
      add: (d) => { d.pluginConfigs["mine@m"] = { options: { token: "own" } }; },
      at: (d) => d.pluginConfigs,
      both: () => ({ "x@m": { options: { k: 1 } }, "mine@m": { options: { token: "own" } } }),
      alone: () => ({ "mine@m": { options: { token: "own" } } }),
    },
    {
      what: "another option of the same plugin, beside an original", rel: SETTINGS, had: { pluginConfigs: { "x@m": { options: { k: "own" } } } },
      theirs: () => ({ pluginConfigs: { "x@m": { options: { k: 1 } } } }),
      changed: () => ({ pluginConfigs: { "x@m": { options: { k: 2 } } } }),
      add: (d) => { d.pluginConfigs["x@m"].options.region = "own"; },
      at: (d) => d.pluginConfigs,
      both: () => ({ "x@m": { options: { k: 1, region: "own" } } }),
      alone: () => ({ "x@m": { options: { k: "own", region: "own" } } }),
    },
    {
      what: "a rule for the sandbox's network", rel: SETTINGS,
      theirs: () => ({ sandbox: { enabled: true } }), changed: () => ({ sandbox: { enabled: false } }),
      add: (d) => { d.sandbox.network = { allowedDomains: ["own"] }; },
      at: (d) => d.sandbox,
      both: () => ({ enabled: true, network: { allowedDomains: ["own"] } }),
      alone: () => ({ network: { allowedDomains: ["own"] } }),
    },
    {
      // A status line without its command would not load, so all of it is the backup's then.
      what: "a member of a value that only means something whole", rel: SETTINGS,
      theirs: () => ({ statusLine: { type: "command", command: "s" } }), changed: () => ({ statusLine: { type: "command", command: "t" } }),
      add: (d) => { d.statusLine.padding = 2; },
      at: (d) => d.statusLine,
      both: () => ({ type: "command", command: "s", padding: 2 }),
      alone: () => ({ type: "command", command: "s", padding: 2 }),
    },
    {
      what: "an install for a repository of its own", rel: INSTALLED,
      theirs: (p) => ({ version: 2, plugins: { "notes@m": [install(p.first, "notes")] } }),
      changed: (p) => ({ version: 2, plugins: { "notes@m": [install(p.first, "notes", {}, "2.0.0")] } }),
      add: (d, p) => { d.plugins["notes@m"].push(project(p)); },
      at: (d) => d.plugins["notes@m"],
      both: (p) => [install(p.backup, "notes"), project(p)],
      alone: (p) => [project(p)],
    },
  ];
  const without = (doc: Json, c: Case): Json => (c.rel === INSTALLED ? { version: 2, plugins: {} } : {});

  for (const c of cases) {
    for (const [by, copy] of COPIES) {
      for (const copies of [1, 2, 3]) {
        test(`${c.what}: ${copies} cop${copies === 1 ? "y" : "ies"} by ${by}, then the first account drops the value`, async () => {
          const p = await pair();
          if (c.had) put$(p.backup, c.rel, c.had);
          const theirs = c.theirs(p);
          put$(p.first, c.rel, theirs);
          await copy(p.stack, p.id, c.rel);
          const doc = get$(p.backup, c.rel);
          c.add(doc, p);
          put$(p.backup, c.rel, doc);
          for (let i = 0; i < copies; i++) {
            expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
            const done = await copy(p.stack, p.id, c.rel);
            expect([i, c.at(get$(p.backup, c.rel))]).toEqual([i, c.both(p)]);
            // Nothing was lost, so there is nothing to give back.
            expect(done.replaced).toBeUndefined();
          }
          put$(p.first, c.rel, without(theirs, c));
          await copy(p.stack, p.id, c.rel);
          expect(c.at(get$(p.backup, c.rel))).toEqual(c.alone(p));
        });
      }
    }

    test(`${c.what}: the first account changes its own part, before the next copy and after it`, async () => {
      for (const copiedBetween of [false, true]) {
        const p = await pair();
        if (c.had) put$(p.backup, c.rel, c.had);
        put$(p.first, c.rel, c.theirs(p));
        await mirror.mirrorStack(p.stack, { only: [c.rel] });
        const doc = get$(p.backup, c.rel);
        c.add(doc, p);
        put$(p.backup, c.rel, doc);
        if (copiedBetween) await mirror.mirrorStack(p.stack, { only: [c.rel] });
        put$(p.first, c.rel, c.changed(p));
        for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, { only: [c.rel] });
        const now = c.at(get$(p.backup, c.rel));
        expect(JSON.stringify(now)).not.toEqual(JSON.stringify(c.both(p)));
        put$(p.first, c.rel, without({}, c));
        await mirror.mirrorStack(p.stack, { only: [c.rel] });
        expect([copiedBetween, c.at(get$(p.backup, c.rel))]).toEqual([copiedBetween, c.alone(p)]);
      }
    });

    test(`${c.what}: Restore leaves the backup with its own part`, async () => {
      const p = await pair();
      if (c.had) put$(p.backup, c.rel, c.had);
      put$(p.first, c.rel, c.theirs(p));
      await mirror.mirrorStack(p.stack, { only: [c.rel] });
      const doc = get$(p.backup, c.rel);
      c.add(doc, p);
      put$(p.backup, c.rel, doc);
      await mirror.mirrorStack(p.stack, { only: [c.rel] });
      await mirror.mirrorStack(p.stack, { only: [c.rel] });
      expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
      expect(c.at(get$(p.backup, c.rel))).toEqual(c.alone(p));
    });
  }

  test("a part of its own that the backup took out again does not come back", async () => {
    const p = await pair();
    const theirs = { pluginConfigs: { "x@m": { options: { k: 1 } } } };
    put$(p.backup, SETTINGS, { pluginConfigs: { "a@m": { options: { a: 1 } }, "b@m": { options: { b: 1 } } } });
    put$(p.first, SETTINGS, theirs);
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { pluginConfigs: { ...theirs.pluginConfigs, "b@m": { options: { b: 1 } } } });
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup).pluginConfigs).toEqual({ ...theirs.pluginConfigs, "b@m": { options: { b: 1 } } });
    put$(p.backup, SETTINGS, theirs);
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(theirs);
    // Nor is it kept anywhere.
    const { readKeyBackup } = await import("./harness-mirror-backup.ts");
    expect((await rows.get(p.id, SETTINGS, "pluginConfigs"))?.preexisted).toBe(false);
    expect((await readKeyBackup(p.id, SETTINGS, "pluginConfigs")).found).toBe(false);
    put$(p.first, SETTINGS, {});
    expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
    expect(get$(p.backup)).toEqual({});
    expect((await rows.listForPath(p.id, SETTINGS)).filter((r) => r.key === "pluginConfigs")).toEqual([]);
  });

  test("nor when the first account drops the whole value before another copy", async () => {
    const p = await pair();
    const project = { ...install(p.backup, "notes"), scope: "project", projectPath: "/own/project" };
    put$(p.backup, SETTINGS, { sandbox: { a: "own" } });
    put$(p.backup, INSTALLED, { version: 2, plugins: { "notes@m": [project] } });
    put$(p.first, SETTINGS, { sandbox: { b: 1 } });
    put$(p.first, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.first, "notes")] } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { sandbox: { b: 1 } });
    put$(p.backup, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.backup, "notes")] } });
    put$(p.first, SETTINGS, {});
    put$(p.first, INSTALLED, { version: 2, plugins: {} });
    expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
    expect([get$(p.backup), get$(p.backup, INSTALLED)]).toEqual([{}, { version: 2, plugins: {} }]);
    expect((await rows.list(p.id)).filter((r) => r.scope === "key")).toEqual([]);
  });

  test("the backup's own install of the same scope comes back beside a project of its own it added later", async () => {
    const p = await pair();
    const own = install(p.backup, "notes", {}, "0.9.0");
    const project = { ...install(p.backup, "notes"), scope: "project", projectPath: "/own/project" };
    put$(p.backup, INSTALLED, { version: 2, plugins: { "notes@m": [own] } });
    put$(p.first, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.first, "notes")] } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.backup, "notes"), project] } });
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    put$(p.first, INSTALLED, { version: 2, plugins: {} });
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, INSTALLED).plugins).toEqual({ "notes@m": [own, project] });
  });

  test("what the backup only took out of a value of the stack's comes back, and is nobody's own", async () => {
    const p = await pair();
    const theirs = { statusLine: { type: "command", command: "s", padding: 2 } };
    put$(p.first, SETTINGS, theirs);
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { statusLine: { type: "command", command: "s" } });
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    expect((await mirror.mirrorStack(p.stack, {})).replaced).toBeUndefined();
    expect(get$(p.backup)).toEqual(theirs);
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({});
  });

  test("what the backup added stays when its saved original cannot be read any more", async () => {
    const p = await pair();
    const stack = { "x@m": { options: { k: 1 } } };
    put$(p.backup, SETTINGS, { pluginConfigs: { "x@m": { options: { k: "own" } } } });
    put$(p.first, SETTINGS, { pluginConfigs: stack });
    await mirror.mirrorStack(p.stack, {});
    const { removeBackupEntry } = await import("./harness-mirror-backup.ts");
    await removeBackupEntry(p.id, "key", SETTINGS, "pluginConfigs");
    const now = { pluginConfigs: { ...stack, "mine@m": { options: { token: "own" } } } };
    put$(p.backup, SETTINGS, now);
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(now);
  });

  test("a part of the stack's that the backup changed is asked about; given back, it stands beside the stack's other parts", async () => {
    const p = await pair();
    const options = (x: unknown) => ({ pluginConfigs: { "x@m": { options: { k: x } }, "y@m": { options: { y: 1 } } } });
    put$(p.first, SETTINGS, options(1));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, options("own"));
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => [r.key, r.own])).toEqual([["pluginConfigs", { "x@m": { options: { k: "own" } } }]]);
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(options(1));
    expect(done.replaced?.map((r) => r.key)).toEqual(["pluginConfigs"]);
    await mirror.mirrorStack(p.stack, { giveBack: done.replaced });
    expect(get$(p.backup)).toEqual(options("own"));
  });

  test("a part of its own that the first account starts to set is asked about once, and given back by the undo", async () => {
    const p = await pair();
    const own = { pluginConfigs: { "mine@m": { options: { k: "own" } } } };
    const theirs = { pluginConfigs: { "x@m": { options: {} } } };
    put$(p.backup, SETTINGS, own);
    put$(p.first, SETTINGS, theirs);
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { pluginConfigs: { ...theirs.pluginConfigs, "mine@m": { options: { k: "stack" } } } });
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => [r.key, r.own])).toEqual([["pluginConfigs", own.pluginConfigs]]);
    const done = await mirror.mirrorStack(p.stack, {});
    expect(done.replaced?.map((r) => r.key)).toEqual(["pluginConfigs"]);
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    put$(p.first, SETTINGS, theirs);
    await mirror.mirrorStack(p.stack, { giveBack: done.replaced });
    expect(get$(p.backup)).toEqual({ pluginConfigs: { ...theirs.pluginConfigs, ...own.pluginConfigs } });
  });

  test("what the backup had all along is not called given back", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: { "x@m": {} } });
    put$(p.backup, SETTINGS, { pluginConfigs: { "mine@m": {} } });
    await mirror.mirrorStack(p.stack, {});
    const before: import("./harness-mirror.ts").MirrorGateDocs = new Map();
    await mirror.mirrorReplacements(p.stack, { seen: before });
    put$(p.first, SETTINGS, {});
    const kept: import("./harness-mirror.ts").MirrorReplacement[] = [];
    await mirror.mirrorReplacements(p.stack, { before, kept });
    expect(kept).toEqual([]);
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ pluginConfigs: { "mine@m": {} } });
    expect(done.fates).toBeUndefined();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a registry entry is the same one whenever Claude refreshed it", () => {
  async function refreshed() {
    const p = await pair();
    put(marketFile(p.first), "1");
    put$(p.first, KNOWN, market(p.first, "2026-01-01"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, KNOWN, market(p.backup, "2026-01-05"));
    return p;
  }
  const remove = (p: Pair) => {
    put$(p.first, KNOWN, {});
    rmSync(path.dirname(marketFile(p.first)), { recursive: true });
  };

  test("refreshed on the backup, then removed from the stack: it goes, and is not called the backup's own", async () => {
    const p = await refreshed();
    remove(p);
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, KNOWN)).toEqual({});
    expect(done.leftOut).toEqual([]);
    expect(done.warnings).toEqual([]);
  });

  test("refreshed on both: the stack's entry is not saved as the backup's original, and nothing is given back", async () => {
    const p = await refreshed();
    put$(p.first, KNOWN, market(p.first, "2026-01-09"));
    const again = await mirror.mirrorStack(p.stack, {});
    expect(again.replaced).toBeUndefined();
    expect((await rows.get(p.id, KNOWN, "m"))?.preexisted).toBe(false);
    remove(p);
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, KNOWN)).toEqual({});
    expect(done.fates).toBeUndefined();
  });

  test("an install record refreshed on the backup goes with the plugin, files and all", async () => {
    const p = await pair();
    const record = (root: string, lastUpdated: string) => ({ version: 2, plugins: { "notes@m": [install(root, "notes", { lastUpdated })] } });
    put$(p.first, INSTALLED, record(p.first, "01"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, INSTALLED, record(p.backup, "05"));
    put$(p.first, INSTALLED, record(p.first, "09"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, INSTALLED, record(p.backup, "11"));
    rmSync(path.join(p.first, "plugins", "cache", "m"), { recursive: true });
    put$(p.first, INSTALLED, { version: 2, plugins: {} });
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, INSTALLED)).toEqual({ version: 2, plugins: {} });
    expect(done.fates).toBeUndefined();
    expect(done.warnings).toEqual([]);
  });

  test("an install refreshed on the backup stays the stack's when the backup adds a project of its own", async () => {
    const p = await pair();
    const project = { ...install(p.backup, "notes"), scope: "project", projectPath: "/own/project" };
    put$(p.first, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.first, "notes", { lastUpdated: "01" })] } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.backup, "notes", { lastUpdated: "05" }), project] } });
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    put$(p.first, INSTALLED, { version: 2, plugins: {} });
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, INSTALLED).plugins).toEqual({ "notes@m": [project] });
  });

  test("the backup's own entry put back by hand and refreshed since is its own again, and nothing is said of it", async () => {
    const p = await pair();
    const own = (at: string) => ({ m: { ...market(p.backup, at).m, source: { source: "github", repo: "own/m" } } });
    put(marketFile(p.first), "1");
    put$(p.first, KNOWN, market(p.first, "01"));
    put$(p.backup, KNOWN, own("00"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, KNOWN, own("05"));
    put$(p.first, KNOWN, {});
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, KNOWN)).toEqual(own("05"));
    expect([done.warnings, done.leftOut]).toEqual([[], []]);
    expect(await rows.get(p.id, KNOWN, "m")).toBeNull();
  });

  test("an undo gives the backup's own entry back, also when Claude refreshed the stack's there since", async () => {
    const p = await pair();
    const own = { m: { ...market(p.backup, "00").m, source: { source: "github", repo: "own/m" } } };
    put(marketFile(p.first), "1");
    put$(p.first, KNOWN, market(p.first, "01"));
    put$(p.backup, KNOWN, own);
    const done = await mirror.mirrorStack(p.stack, {});
    put$(p.backup, KNOWN, market(p.backup, "05"));
    await mirror.mirrorStack(p.stack, { giveBack: done.replaced });
    expect(get$(p.backup, KNOWN)).toEqual(own);
  });

  test("Restore takes a refreshed entry of the stack's away, and puts a refreshed original back", async () => {
    const p = await refreshed();
    expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
    expect(get$(p.backup, KNOWN)).toEqual({});
    const own = await pair();
    put(marketFile(own.first), "1");
    put$(own.first, KNOWN, market(own.first, "01"));
    const mine = { m: { ...market(own.backup, "00").m, source: { source: "github", repo: "own/m" } } };
    put$(own.backup, KNOWN, mine);
    await mirror.mirrorStack(own.stack, {});
    put$(own.backup, KNOWN, market(own.backup, "05"));
    expect((await mirror.restoreMirror(own.id)).warnings).toEqual([]);
    expect(get$(own.backup, KNOWN)).toEqual(mine);
  });

  test("the record of an earlier build, which held the times too, still says what the mirror wrote", async () => {
    const p = await refreshed();
    const row = (await rows.get(p.id, KNOWN, "m"))!;
    const { createHash } = await import("node:crypto");
    const sorted = (v: unknown): string => (v && typeof v === "object" ? `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${sorted(x)}`).join(",")}}` : JSON.stringify(v));
    await rows.upsert({ ...row, valueHash: createHash("sha256").update(sorted(get$(p.backup, KNOWN).m)).digest("hex") });
    remove(p);
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, KNOWN)).toEqual({});
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a value the person sets on the backup is theirs, also when the mirror once wrote the same", () => {
  const switches: [string, unknown, unknown][] = [["skillOverrides", "off", "name-only"], ["enabledPlugins", false, true], ["env", "stack", "own"]];
  for (const [container, stack, own] of switches) {
    const doc = (value?: unknown): Json => ({ [container]: value === undefined ? {} : { deploy: value } });
    async function seenWithout() {
      const p = await pair();
      put$(p.first, SETTINGS, doc(stack));
      put$(p.backup, SETTINGS, doc(own));
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual(doc(stack));
      // Taken out on both, and seen so by a copy.
      put$(p.first, SETTINGS, doc());
      put$(p.backup, SETTINGS, doc());
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, doc(stack));
      return p;
    }

    test(`${container}: the next copies leave it`, async () => {
      const p = await seenWithout();
      for (let i = 0; i < 2; i++) {
        const done = await mirror.mirrorStack(p.stack, {});
        expect([i, get$(p.backup), done.fates]).toEqual([i, doc(stack), undefined]);
      }
    });

    test(`${container}: it stays when the first account sets the same and drops it, and is asked about when it sets another`, async () => {
      const p = await seenWithout();
      put$(p.first, SETTINGS, doc(stack));
      await mirror.mirrorStack(p.stack, {});
      put$(p.first, SETTINGS, doc());
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual(doc(stack));
      put$(p.first, SETTINGS, doc("another"));
      expect((await mirror.mirrorReplacements(p.stack)).map((r) => [r.key, r.own])).toEqual([[`${container}.deploy`, stack]]);
      await mirror.mirrorStack(p.stack, {});
      put$(p.first, SETTINGS, doc());
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual(doc(stack));
    });

    test(`${container}: changed there and then dropped by the first account, it is the person's when set back`, async () => {
      const p = await pair();
      put$(p.first, SETTINGS, doc(stack));
      put$(p.backup, SETTINGS, doc(own));
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, doc("edited"));
      put$(p.first, SETTINGS, doc());
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, doc(stack));
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual(doc(stack));
    });

    test(`${container}: Restore still has the original`, async () => {
      const p = await seenWithout();
      put$(p.backup, SETTINGS, doc());
      expect((await mirror.restoreMirror(p.id)).restored).toEqual([`settings.json:${container}.deploy`]);
      expect(get$(p.backup)).toEqual(doc(own));
    });
  }

  test("a value safe mode stopped copying is the person's once it was changed there, and the stack's while it was not", async () => {
    const rules = (rule: string) => ({ permissions: { allow: [rule] } });
    for (const touched of [false, true]) {
      const p = await pair();
      const safe = { ...p.stack, mirrorMode: "safe" as const };
      put$(p.first, SETTINGS, rules("Read"));
      put$(p.backup, SETTINGS, rules("Edit"));
      await mirror.mirrorStack(p.stack, {});
      await mirror.mirrorStack(safe, {});
      if (touched) {
        put$(p.backup, SETTINGS, rules("Write"));
        await mirror.mirrorStack(safe, {});
        put$(p.backup, SETTINGS, rules("Read"));
      }
      put$(p.first, SETTINGS, {});
      await mirror.mirrorStack(p.stack, {});
      expect([touched, get$(p.backup)]).toEqual([touched, rules(touched ? "Read" : "Edit")]);
    }
  });

  test("a value changed there, which the first account then sets too, ends the mirror's say about the earlier one", async () => {
    const rules = (rule: string) => ({ permissions: { allow: [rule] } });
    const p = await pair();
    put$(p.first, SETTINGS, rules("Read"));
    put$(p.backup, SETTINGS, rules("Edit"));
    await mirror.mirrorStack(p.stack, {});
    await mirror.mirrorStack({ ...p.stack, mirrorMode: "safe" as const }, {});
    put$(p.backup, SETTINGS, rules("Write"));
    put$(p.first, SETTINGS, rules("Write"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, rules("Read"));
    put$(p.first, SETTINGS, rules("Read"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(rules("Read"));
  });

  test("a linked skill: made again by the person, Restore leaves it", async () => {
    const fs = await import("node:fs");
    for (const instead of ["nothing", "a folder", "no skills folder"]) {
      const p = await pair();
      const [theirs, own] = ["theirs", "own"].map((n) => mkdtempSync(path.join(tmpdir(), `agetor-own-skill-${n}-`))) as [string, string];
      const link = (root: string) => path.join(root, "skills", "notes");
      const make = (root: string, to: string) => {
        mkdirSync(path.join(root, "skills"), { recursive: true });
        symlinkSync(to, link(root));
      };
      make(p.first, theirs);
      make(p.backup, own);
      await mirror.mirrorStack(p.stack, {});
      const target = fs.readlinkSync(link(p.backup));
      expect(target).not.toBe(own);
      rmSync(link(p.first));
      rmSync(link(p.backup));
      if (instead === "a folder") mkdirSync(link(p.backup));
      if (instead === "no skills folder") rmSync(path.join(p.backup, "skills"), { recursive: true });
      await mirror.mirrorStack(p.stack, {});
      if (instead === "a folder") rmSync(link(p.backup), { recursive: true });
      make(p.backup, target);
      make(p.first, theirs);
      for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
      await mirror.restoreMirror(p.id);
      expect([instead, fs.readlinkSync(link(p.backup))]).toEqual([instead, target]);
    }
  });

  test("a file: written again by the person, Restore leaves it", async () => {
    for (const rel of ["CLAUDE.md", "skills/notes/SKILL.md", "plugins/cache/m/notes/1.0.0/run.sh"]) {
      for (const instead of ["nothing", "a folder", "no parent folder", ...(rel.startsWith("plugins/") ? ["another text"] : [])]) {
        for (const times of ["same", "other"]) {
          const p = await pair();
          const file = (root: string) => path.join(root, rel);
          const nested = rel.includes("/");
          put(file(p.first), "stack");
          put(file(p.backup), "own");
          await mirror.mirrorStack(p.stack, {});
          rmSync(file(p.first));
          rmSync(file(p.backup));
          if (instead === "a folder") mkdirSync(file(p.backup));
          if (instead === "another text") put(file(p.backup), "edited");
          if (instead === "no parent folder" && nested) rmSync(path.dirname(file(p.backup)), { recursive: true });
          await mirror.mirrorStack(p.stack, {});
          if (instead === "a folder") rmSync(file(p.backup), { recursive: true });
          put(file(p.backup), "stack");
          put(file(p.first), "stack");
          // Equal bytes, and equal or other times.
          const { utimesSync } = await import("node:fs");
          utimesSync(file(p.first), 1_000, 1_000);
          utimesSync(file(p.backup), times === "same" ? 1_000 : 2_000, times === "same" ? 1_000 : 2_000);
          for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
          await mirror.restoreMirror(p.id);
          expect([rel, instead, times, readFileSync(file(p.backup), "utf8")]).toEqual([rel, instead, times, "stack"]);
        }
      }
    }
  });

  test("Codex: a key and a table", async () => {
    const p = await pair("codex");
    const toml = (file: string, text: string) => put(path.join(file, "config.toml"), text);
    const text = () => readFileSync(path.join(p.backup, "config.toml"), "utf8").trim();
    const [stack, own] = ["stack", "own"].map((v) => `model = "${v}"\n\n[mcp_servers.x]\ncommand = "${v}"`) as [string, string];
    toml(p.first, stack);
    toml(p.backup, own);
    await mirror.mirrorStack(p.stack, {});
    expect(text()).toBe(stack);
    toml(p.first, "# none");
    toml(p.backup, "# none");
    await mirror.mirrorStack(p.stack, {});
    toml(p.backup, stack);
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(text()).toBe(stack);
    // The first account has the same for a while.
    toml(p.first, stack);
    await mirror.mirrorStack(p.stack, {});
    toml(p.first, "# none");
    await mirror.mirrorStack(p.stack, {});
    expect(text()).toBe(stack);
  });

  test("a plugin's file", async () => {
    const p = await pair();
    const file = (root: string) => path.join(root, "plugins", "cache", "m", "notes", "1.0.0", "run.sh");
    const drop = (root: string) => rmSync(file(root));
    put(file(p.first), "stack");
    put(file(p.backup), "own");
    await mirror.mirrorStack(p.stack, {});
    expect(readFileSync(file(p.backup), "utf8")).toBe("stack");
    drop(p.first);
    drop(p.backup);
    await mirror.mirrorStack(p.stack, {});
    put(file(p.backup), "stack");
    put(file(p.first), "stack");
    await mirror.mirrorStack(p.stack, {});
    drop(p.first);
    await mirror.mirrorStack(p.stack, {});
    expect(readFileSync(file(p.backup), "utf8")).toBe("stack");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a plugin's switch, where the backup's registry cannot say what came", () => {
  const theirs = (p: Pair) => {
    put(marketFile(p.first), "1");
    put$(p.first, KNOWN, market(p.first, "01"));
    put$(p.first, INSTALLED, { version: 2, plugins: { "notes@m": [install(p.first, "notes")] } });
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
  };

  test("a plugins folder that is the first account's own has everything: the switch comes, and nothing is called left out", async () => {
    for (const only of [undefined, [SETTINGS], [SETTINGS, INSTALLED, "plugins/cache"]]) {
      for (const through of ["its folder", "a third folder"] as const) {
        const p = await pair();
        theirs(p);
        if (through === "a third folder") {
          const dotfiles = mkdtempSync(path.join(tmpdir(), "agetor-own-dotfiles-"));
          rmSync(dotfiles, { recursive: true });
          (await import("node:fs")).renameSync(path.join(p.first, "plugins"), dotfiles);
          symlinkSync(dotfiles, path.join(p.first, "plugins"));
        }
        symlinkSync(path.join(p.first, "plugins"), path.join(p.backup, "plugins"));
        const done = await mirror.mirrorStack(p.stack, only ? { only } : {});
        // Said when everything is copied; a change that touches one file says nothing of the others.
        expect(done.warnings.filter((w) => w.includes("share this folder"))).toHaveLength(only ? 0 : 1);
        expect([through, get$(p.backup), done.leftOut, done.fates]).toEqual([through, { enabledPlugins: { "notes@m": true } }, [], undefined]);
      }
    }
  });

  test("a plugins folder linked elsewhere cannot be read, so it does not say that the plugin is missing", async () => {
    const p = await pair();
    theirs(p);
    symlinkSync(mkdtempSync(path.join(tmpdir(), "agetor-own-elsewhere-")), path.join(p.backup, "plugins"));
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ enabledPlugins: { "notes@m": true } });
    expect(done.leftOut?.map((l) => l.rel).sort()).toEqual([INSTALLED, KNOWN, "plugins/cache", "plugins/marketplaces"].sort());
    // A change of the settings alone does not try to write there.
    const limited = await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
    expect([limited.leftOut, limited.warnings]).toEqual([[], []]);
  });

  test("the backup's own switch comes back when the first account drops its own, also with a linked plugins folder", async () => {
    const p = await pair();
    theirs(p);
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": false } });
    put$(p.backup, SETTINGS, { enabledPlugins: { "notes@m": true } });
    symlinkSync(path.join(p.first, "plugins"), path.join(p.backup, "plugins"));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ enabledPlugins: { "notes@m": false } });
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ enabledPlugins: { "notes@m": true } });
  });

  test("a marketplace whose address holds a token never crosses: its plugin stays off, the warning says why, and the backup's own entry of it switches it on", async () => {
    const p = await pair();
    theirs(p);
    const address = (root: string, user: string) => ({ m: { ...market(root, "01").m, source: { source: "git", url: `https://${user}@git.invalid/m.git` } } });
    put$(p.first, KNOWN, address(p.first, "someone:secret"));
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({});
    const said = done.warnings.filter((w) => w.includes("enabledPlugins.notes@m"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("the address of its marketplace m holds a password or token");
    expect(said[0]).not.toContain("secret");
    expect(said[0]).not.toContain("did not get the plugin itself");
    put$(p.backup, KNOWN, address(p.backup, "backup:own"));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ enabledPlugins: { "notes@m": true } });
  });

  test("the registries are read once per run, however many plugins are switched on", async () => {
    const reads = async (plugins: number) => {
      const p = await pair();
      const names = Array.from({ length: plugins }, (_, i) => `p${i}`);
      put$(p.first, INSTALLED, { version: 2, plugins: Object.fromEntries(names.map((n) => [`${n}@m`, [install(p.first, n)]])) });
      put$(p.first, SETTINGS, { enabledPlugins: Object.fromEntries(names.map((n) => [`${n}@m`, true])) });
      await mirror.mirrorStack(p.stack, {});
      const parse = spyOn(JSON, "parse");
      try {
        await mirror.mirrorReplacements(p.stack, { only: [SETTINGS] });
        return parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes("installPath")).length;
      } finally {
        parse.mockRestore();
      }
    };
    expect(await reads(30)).toBe(await reads(2));
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a record an earlier version wrote does not say what in the value is the backup's own", () => {
  const canonical = (v: unknown): string =>
    Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
      : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Json)[k])}`).join(",")}}`
        : JSON.stringify(v);
  const at = (doc: any, key: string): unknown => (key.startsWith("plugins.") ? doc.plugins?.[key.slice("plugins.".length)] : doc[key]);

  /**
   * The state an earlier version leaves once it copied over what the backup has now: the hash of all of it, and the original it
   * saved at its first copy. It knew nothing of what else this version keeps beside the originals.
   */
  async function earlier(p: Pair, rel: string, key: string, saved?: unknown) {
    const { backupKeyOriginal } = await import("./harness-mirror-backup.ts");
    const { createHash } = await import("node:crypto");
    const backupRef = saved === undefined ? null : await backupKeyOriginal(p.id, rel, key, saved);
    const value = at(get$(p.backup, rel), key);
    await rows.upsert({
      harnessId: p.id, stackId: p.stack.id, scope: "key", path: rel, key,
      valueHash: createHash("sha256").update(canonical(value)).digest("hex"),
      srcMtimeMs: null, srcSize: null, preexisted: saved !== undefined, backupRef, updatedAt: 1,
    });
  }
  const options = (o: Json) => Object.fromEntries(Object.entries(o).map(([id, v]) => [id, { options: v }]));
  const user = (root: string, version = "1.0.0") => install(root, "notes", {}, version);
  const project = (root: string) => ({ ...install(root, "notes"), scope: "project", projectPath: "/own/project" });
  const installs = (...records: Json[]) => ({ version: 2, plugins: records.length > 0 ? { "notes@m": records } : {} });

  for (const [by, copy] of COPIES) {
    test(`what the backup had added stays at the first copy by ${by}, and is all it has once the first account drops the rest`, async () => {
      const p = await pair();
      put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }), sandbox: { enabled: true } });
      put$(p.first, INSTALLED, installs(user(p.first)));
      const mine = { pluginConfigs: options({ "x@m": { k: 1 }, "mine@m": { token: "own" } }), sandbox: { enabled: true, network: { allowedDomains: ["own"] } } };
      put$(p.backup, SETTINGS, mine);
      put$(p.backup, INSTALLED, installs(user(p.backup), project(p.backup)));
      for (const key of ["pluginConfigs", "sandbox"]) await earlier(p, SETTINGS, key);
      await earlier(p, INSTALLED, "plugins.notes@m");
      expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
      for (let i = 0; i < 2; i++) {
        for (const rel of [SETTINGS, INSTALLED]) expect((await copy(p.stack, p.id, rel)).warnings).toEqual([]);
        expect([i, get$(p.backup), get$(p.backup, INSTALLED)]).toEqual([i, mine, installs(user(p.backup), project(p.backup))]);
      }
      put$(p.first, SETTINGS, {});
      put$(p.first, INSTALLED, installs());
      for (const rel of [SETTINGS, INSTALLED]) await copy(p.stack, p.id, rel);
      expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "mine@m": { token: "own" } }), sandbox: { network: { allowedDomains: ["own"] } } });
      expect(get$(p.backup, INSTALLED)).toEqual(installs(project(p.backup)));
    });
  }

  test("beside a saved original too", async () => {
    const p = await pair();
    const saved = options({ "own0@m": { z: "own0" }, "x@m": { k: "own" } });
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }) });
    put$(p.backup, SETTINGS, { pluginConfigs: options({ "own0@m": { z: "own0" }, "x@m": { k: 1 }, "mine@m": { token: "own" } }) });
    await earlier(p, SETTINGS, "pluginConfigs", saved);
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup).pluginConfigs).toEqual(options({ "own0@m": { z: "own0" }, "x@m": { k: 1 }, "mine@m": { token: "own" } }));
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup).pluginConfigs).toEqual(options({ "own0@m": { z: "own0" }, "x@m": { k: "own" }, "mine@m": { token: "own" } }));
  });

  test("an own part it had changed since stays as it is, also before Restore, which puts the saved one back", async () => {
    const p = await pair();
    const now = options({ "own0@m": { z: "changed" }, "x@m": { k: 1 } });
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }) });
    put$(p.backup, SETTINGS, { pluginConfigs: now });
    await earlier(p, SETTINGS, "pluginConfigs", options({ "own0@m": { z: "own0" }, "x@m": { k: "own" } }));
    for (let i = 0; i < 3; i++) {
      await mirror.mirrorStack(p.stack, {});
      expect([i, get$(p.backup).pluginConfigs]).toEqual([i, now]);
    }
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup).pluginConfigs).toEqual(options({ "own0@m": { z: "own0" }, "x@m": { k: "own" } }));
  });

  test("a part, or the whole, that the first account dropped before the first copy stays, and the whole is said to", async () => {
    for (const whole of [false, true]) {
      const p = await pair();
      const now = options({ "x@m": { k: 1 }, "gone@m": { k: 1 }, "mine@m": { token: "own" } });
      put$(p.first, SETTINGS, whole ? {} : { pluginConfigs: options({ "x@m": { k: 1 } }) });
      put$(p.first, INSTALLED, installs());
      put$(p.backup, SETTINGS, { pluginConfigs: now });
      put$(p.backup, INSTALLED, installs(user(p.backup), project(p.backup)));
      await earlier(p, SETTINGS, "pluginConfigs");
      await earlier(p, INSTALLED, "plugins.notes@m");
      const done = await mirror.mirrorStack(p.stack, {});
      const about = (key: string) => done.warnings.filter((w) => w.includes(key)).map((w) => w.includes("an earlier version"));
      expect([about("pluginConfigs"), about("notes@m")]).toEqual([whole ? [true] : [], [true]]);
      const again = await mirror.mirrorStack(p.stack, {});
      expect(again.warnings).toEqual([]);
      expect(get$(p.backup).pluginConfigs).toEqual(now);
      expect(get$(p.backup, INSTALLED)).toEqual(installs(user(p.backup), project(p.backup)));
    }
  });

  test("a whole value dropped before the first copy keeps its saved original for Restore", async () => {
    for (const key of ["pluginConfigs", "statusLine"]) {
      const p = await pair();
      const [now, saved] = key === "pluginConfigs"
        ? [options({ "x@m": { k: 1 } }), options({ "x@m": { k: "own" } })]
        : [{ type: "command", command: "s", padding: 2 }, { type: "command", command: "own" }];
      put$(p.first, SETTINGS, {});
      put$(p.backup, SETTINGS, { [key]: now });
      await earlier(p, SETTINGS, key, saved);
      for (let i = 0; i < 2; i++) expect([i, (await mirror.mirrorStack(p.stack, {})).warnings.length]).toEqual([i, i === 0 ? 1 : 0]);
      expect(get$(p.backup)).toEqual({ [key]: now });
      const back = await mirror.restoreMirror(p.id);
      if (key === "pluginConfigs") expect([get$(p.backup), back.warnings]).toEqual([{ [key]: saved }, []]);
      // A status line is one thing: what was added to it may be the account's own.
      else expect([get$(p.backup), back.kept]).toEqual([{ [key]: now }, ["settings.json:statusLine"]]);
    }
  });

  for (const copied of [false, true]) {
    test(`a part of its own that the backup took out ${copied ? "after this version's first copy" : "before it"} does not come back`, async () => {
      for (const drops of [false, true]) {
        const p = await pair();
        const stack = { net: { b: 1 } };
        const saved = { net: { a: "own" } };
        put$(p.first, SETTINGS, { sandbox: stack });
        put$(p.first, INSTALLED, installs(user(p.first)));
        put$(p.backup, SETTINGS, { sandbox: { net: { a: "own", b: 1 } } });
        put$(p.backup, INSTALLED, installs(user(p.backup), project(p.backup)));
        await earlier(p, SETTINGS, "sandbox", saved);
        await earlier(p, INSTALLED, "plugins.notes@m", [project(p.backup)]);
        if (copied) await mirror.mirrorStack(p.stack, {});
        put$(p.backup, SETTINGS, { sandbox: { ...stack, mine: 1 } });
        put$(p.backup, INSTALLED, installs(user(p.backup)));
        if (!copied) for (const [rel, key] of [[SETTINGS, "sandbox"], [INSTALLED, "plugins.notes@m"]] as const) await earlier(p, rel, key, rel === SETTINGS ? saved : [project(p.backup)]);
        if (!drops) {
          await mirror.mirrorStack(p.stack, {});
          expect([get$(p.backup), get$(p.backup, INSTALLED)]).toEqual([{ sandbox: { ...stack, mine: 1 } }, installs(user(p.backup))]);
        }
        put$(p.first, SETTINGS, { sandbox: { c: 1 } });
        await mirror.mirrorStack(p.stack, {});
        // Dropped there before this version ever saw it, a part looks like one of the backup's own.
        expect(get$(p.backup)).toEqual({ sandbox: { ...(drops && !copied ? stack : {}), mine: 1, c: 1 } });
        put$(p.first, INSTALLED, installs());
        await mirror.mirrorStack(p.stack, {});
        expect(get$(p.backup, INSTALLED)).toEqual(installs());
      }
    });
  }

  test("a plugin with one install, and a marketplace, can only be the stack's: removed there, they go", async () => {
    const p = await pair();
    put$(p.first, INSTALLED, installs());
    put$(p.first, KNOWN, {});
    put$(p.backup, INSTALLED, installs(user(p.backup)));
    put$(p.backup, KNOWN, { ...market(p.backup, "05"), mine: { ...market(p.backup, "05").m, autoUpdate: true } });
    await earlier(p, INSTALLED, "plugins.notes@m");
    for (const key of ["m", "mine"]) await earlier(p, KNOWN, key);
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, INSTALLED)).toEqual(installs());
    expect(Object.keys(get$(p.backup, KNOWN))).toEqual(["mine"]);
  });

  test("what the first account changed before the first copy is asked about only where it can be the backup's own", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { statusLine: { type: "command", command: "t" }, pluginConfigs: options({ "mine@m": { token: "stack" } }) });
    put$(p.first, INSTALLED, installs(user(p.first, "2.0.0")));
    put$(p.backup, SETTINGS, { statusLine: { type: "command", command: "s" }, pluginConfigs: options({ "mine@m": { token: "own" } }) });
    put$(p.backup, INSTALLED, installs(user(p.backup), project(p.backup)));
    for (const key of ["statusLine", "pluginConfigs"]) await earlier(p, SETTINGS, key);
    await earlier(p, INSTALLED, "plugins.notes@m");
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => [r.key, r.own])).toEqual([["pluginConfigs", options({ "mine@m": { token: "own" } })]]);
    const done = await mirror.mirrorStack(p.stack, {});
    expect(done.replaced?.map((r) => r.key)).toEqual(["pluginConfigs"]);
    expect(get$(p.backup, INSTALLED)).toEqual(installs(user(p.backup, "2.0.0"), project(p.backup)));
    put$(p.first, SETTINGS, {});
    put$(p.first, INSTALLED, installs());
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "mine@m": { token: "own" } }) });
    expect(get$(p.backup, INSTALLED)).toEqual(installs(project(p.backup)));
  });

  test("an addition to a value that only means something whole makes it the backup's", async () => {
    const p = await pair();
    const now = { statusLine: { type: "command", command: "s", padding: 2 } };
    put$(p.first, SETTINGS, { statusLine: { type: "command", command: "s" } });
    put$(p.backup, SETTINGS, now);
    await earlier(p, SETTINGS, "statusLine");
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(now);
  });

  test("what the backup changed since the earlier version's copy is its own, also where the first account has the part", async () => {
    const p = await pair();
    const value = (k: unknown, z: unknown) => ({ pluginConfigs: options({ "x@m": { k }, "own0@m": { z } }) });
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }) });
    put$(p.first, INSTALLED, installs(user(p.first)));
    put$(p.backup, SETTINGS, value(1, "own0"));
    put$(p.backup, INSTALLED, installs(user(p.backup)));
    await earlier(p, SETTINGS, "pluginConfigs", value("own", "own0").pluginConfigs);
    await earlier(p, INSTALLED, "plugins.notes@m");
    put$(p.backup, SETTINGS, value("mine", "mine"));
    put$(p.backup, INSTALLED, installs(project(p.backup)));
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => [r.key, r.own])).toEqual([["pluginConfigs", value("mine", "mine").pluginConfigs]]);
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(value(1, "mine"));
    put$(p.first, SETTINGS, {});
    put$(p.first, INSTALLED, installs());
    await mirror.mirrorStack(p.stack, {});
    expect([get$(p.backup), get$(p.backup, INSTALLED)]).toEqual([value("mine", "mine"), installs(project(p.backup))]);
  });

  test("an install the backup has of its own in place of the stack's stays when the first account removes the plugin at once", async () => {
    const p = await pair();
    put$(p.first, INSTALLED, installs());
    put$(p.backup, INSTALLED, installs(user(p.backup)));
    await earlier(p, INSTALLED, "plugins.notes@m");
    put$(p.backup, INSTALLED, installs(project(p.backup)));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, INSTALLED)).toEqual(installs(project(p.backup)));
  });

  test("a value with nothing of the backup's own is taken away by Restore, although the saved original was gone", async () => {
    const p = await pair();
    const stack = { pluginConfigs: options({ "x@m": { k: 1 }, "y@m": { k: 1 } }) };
    put$(p.first, SETTINGS, stack);
    put$(p.backup, SETTINGS, stack);
    await earlier(p, SETTINGS, "pluginConfigs", {});
    await (await import("./harness-mirror-backup.ts")).removeBackupEntry(p.id, "key", SETTINGS, "pluginConfigs");
    await mirror.mirrorStack(p.stack, {});
    expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
    expect(get$(p.backup)).toEqual({});
  });

  test("what the backup added stays when the saved original is gone", async () => {
    const p = await pair();
    const now = { pluginConfigs: options({ "x@m": { k: 1 }, "mine@m": { token: "own" } }) };
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }) });
    put$(p.backup, SETTINGS, now);
    await earlier(p, SETTINGS, "pluginConfigs", {});
    await (await import("./harness-mirror-backup.ts")).removeBackupEntry(p.id, "key", SETTINGS, "pluginConfigs");
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "mine@m": { token: "own" } }) });
  });

  test("Restore before any copy takes the first account's parts away and leaves the rest", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 }, "y@m": { k: 1 } }), sandbox: { enabled: true } });
    put$(p.first, INSTALLED, installs(user(p.first)));
    put$(p.backup, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 }, "y@m": { k: 1 }, "mine@m": { token: "own" } }), sandbox: { enabled: true } });
    put$(p.backup, INSTALLED, installs(user(p.backup), project(p.backup)));
    await earlier(p, SETTINGS, "pluginConfigs", options({ "x@m": { k: "own" } }));
    await earlier(p, SETTINGS, "sandbox");
    await earlier(p, INSTALLED, "plugins.notes@m");
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "x@m": { k: "own" }, "mine@m": { token: "own" } }) });
    expect(get$(p.backup, INSTALLED)).toEqual(installs(project(p.backup)));
  });

  test("Restore before any copy puts the saved original back whole, beside what the backup added", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { sandbox: { b: 1 }, statusLine: { type: "command", command: "s" } });
    put$(p.first, INSTALLED, installs(user(p.first)));
    put$(p.backup, SETTINGS, { sandbox: { b: 1, mine: 1 }, statusLine: { type: "command", command: "s", padding: 2 } });
    put$(p.backup, INSTALLED, installs(user(p.backup)));
    await earlier(p, SETTINGS, "sandbox", { a: "own", b: "own" });
    await earlier(p, SETTINGS, "statusLine", { type: "command", command: "own" });
    await earlier(p, INSTALLED, "plugins.notes@m", [project(p.backup)]);
    const done = await mirror.restoreMirror(p.id);
    // A status line only means something whole, and one with an addition is the account's.
    expect(get$(p.backup)).toEqual({ sandbox: { a: "own", b: "own", mine: 1 }, statusLine: { type: "command", command: "s", padding: 2 } });
    expect(get$(p.backup, INSTALLED)).toEqual(installs(project(p.backup)));
    expect(done.kept.sort()).toEqual(["settings.json:sandbox", "settings.json:statusLine"]);
  });

  test("Restore of a value with nothing added puts the original back, also when the first account has the key no more", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, {});
    put$(p.backup, SETTINGS, { statusLine: { type: "command", command: "s" } });
    await earlier(p, SETTINGS, "statusLine", { type: "command", command: "own" });
    expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
    expect(get$(p.backup)).toEqual({ statusLine: { type: "command", command: "own" } });
  });

  test("Restore of an account that left its stack compares with the account it was copied from", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }) });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 }, "mine@m": { token: "own" } }) });
    await earlier(p, SETTINGS, "pluginConfigs");
    await stacks.harnessStacks.delete(p.stack.id);
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "mine@m": { token: "own" } }) });
  });

  test("Restore before any copy, with no first account to compare with, keeps what it cannot tell and says so", async () => {
    const p = await pair();
    const now = { pluginConfigs: options({ "x@m": { k: 1 }, "mine@m": { token: "own" } }), model: "opus", env: { A: "1" } };
    put$(p.backup, SETTINGS, now);
    await earlier(p, SETTINGS, "pluginConfigs");
    await earlier(p, SETTINGS, "model");
    put$(p.backup, KNOWN, market(p.backup, "05"));
    await earlier(p, KNOWN, "m");
    await stacks.harnessStacks.delete(p.stack.id);
    const done = await mirror.restoreMirror(p.id);
    expect(get$(p.backup, KNOWN)).toEqual({});
    expect(get$(p.backup)).toEqual({ pluginConfigs: now.pluginConfigs, env: { A: "1" } });
    expect(done.kept).toEqual(["settings.json:pluginConfigs"]);
    expect(done.warnings.map((w) => w.includes("an earlier version"))).toEqual([true]);
  });

  test("an earlier version that copied after this one is told by the record it left", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 } }) });
    await mirror.mirrorStack(p.stack, {});
    const now = { pluginConfigs: options({ "x@m": { k: 1 }, "mine@m": { token: "own" } }) };
    put$(p.backup, SETTINGS, now);
    await earlier(p, SETTINGS, "pluginConfigs");
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual(now);
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "mine@m": { token: "own" } }) });
  });

  test("a value that is replaced whole needs none of that: dropped by the first account, it goes", async () => {
    const p = await pair();
    const { createHash } = await import("node:crypto");
    const now = { model: "opus", env: { A: "1" }, mcpServers: { s: { command: "c", args: ["a"] } }, permissions: { allow: ["Read"] } };
    put$(p.first, SETTINGS, {});
    put$(p.backup, SETTINGS, now);
    for (const [key, value] of [["model", now.model], ["env.A", "1"], ["mcpServers.s", now.mcpServers.s], ["permissions", now.permissions]] as const) {
      await rows.upsert({
        harnessId: p.id, stackId: p.stack.id, scope: "key", path: SETTINGS, key, valueHash: createHash("sha256").update(canonical(value)).digest("hex"),
        srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null, updatedAt: 1,
      });
    }
    expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
    expect(get$(p.backup)).toEqual({ env: {}, mcpServers: {} });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("an undo and a removal leave the backup only what is its own", () => {
  const options = (o: Json) => Object.fromEntries(Object.entries(o).map(([id, v]) => [id, { options: v }]));

  test("an install of its own that is gone already is not asked about again when the plugin is updated", async () => {
    const p = await pair();
    const record = (root: string, projectPath: string, version: string) => ({ ...install(root, "notes", {}, version), scope: "project", projectPath });
    const doc = (...records: Json[]) => ({ version: 2, plugins: { "notes@m": records } });
    put$(p.first, INSTALLED, doc(record(p.first, "/a", "1.0.0")));
    put$(p.backup, INSTALLED, doc(record(p.backup, "/a", "0.5.0")));
    await mirror.mirrorStack(p.stack, {});
    for (const version of ["2.0.0", "3.0.0"]) {
      put$(p.first, INSTALLED, doc(record(p.first, "/a", version)));
      expect([version, await mirror.mirrorReplacements(p.stack)]).toEqual([version, []]);
      expect((await mirror.mirrorStack(p.stack, {})).replaced).toBeUndefined();
    }
  });

  for (const how of ["drops everything", "drops its part, then the rest", "is restored from", "changes its part"] as const) {
    test(`after an undo gave back a part, the first account's other parts are still its own: it ${how}`, async () => {
      const p = await pair();
      const stack = options({ "x@m": { k: "stack" }, "z@m": { token: "stack" } });
      put$(p.first, SETTINGS, { pluginConfigs: stack });
      put$(p.backup, SETTINGS, { pluginConfigs: options({ "x@m": { k: "own" } }) });
      const done = await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
      await mirror.mirrorStack(p.stack, { only: [SETTINGS], giveBack: done.replaced });
      expect(get$(p.backup).pluginConfigs).toEqual(options({ "x@m": { k: "own" }, "z@m": { token: "stack" } }));
      if (how === "is restored from") {
        expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
      } else if (how === "changes its part") {
        put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: "other" }, "z@m": { token: "stack" } }) });
        expect((await mirror.mirrorReplacements(p.stack)).map((r) => r.own)).toEqual([options({ "x@m": { k: "own" } })]);
        await mirror.mirrorStack(p.stack, {});
        put$(p.first, SETTINGS, {});
        await mirror.mirrorStack(p.stack, {});
      } else {
        if (how !== "drops everything") {
          put$(p.first, SETTINGS, { pluginConfigs: options({ "z@m": { token: "stack" } }) });
          await mirror.mirrorStack(p.stack, {});
        }
        put$(p.first, SETTINGS, {});
        await mirror.mirrorStack(p.stack, {});
      }
      expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "x@m": { k: "own" } }) });
    });
  }

  for (const whole of [false, true]) {
    test(`the first account drops ${whole ? "a whole value" : "parts of it"} the backup changed: its parts go, the backup's stay`, async () => {
      const p = await pair();
      const rest = whole ? {} : { "rest@m": { r: 1 } };
      put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1, j: 1 }, "y@m": { k: 1 }, ...rest }), sandbox: { enabled: true, net: { a: 1, b: 2 } } });
      await mirror.mirrorStack(p.stack, {});
      const doc = get$(p.backup) as any;
      doc.pluginConfigs["x@m"].options.k = "own";
      delete doc.sandbox.net.a;
      put$(p.backup, SETTINGS, doc);
      put$(p.first, SETTINGS, whole ? {} : { pluginConfigs: options(rest) });
      for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual({ pluginConfigs: options({ ...rest, "x@m": { k: "own" } }) });
      put$(p.first, SETTINGS, {});
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "x@m": { k: "own" } }) });
    });
  }

  test("dropped whole, a value the backup changed over an original of its own is its own: nothing is left to restore", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 }, "y@m": { k: 1 } }) });
    put$(p.backup, SETTINGS, { pluginConfigs: options({ "x@m": { k: "before" } }) });
    await mirror.mirrorStack(p.stack, {});
    const own = { pluginConfigs: options({ "x@m": { k: "own" } }) };
    put$(p.backup, SETTINGS, { pluginConfigs: { ...own.pluginConfigs, ...options({ "y@m": { k: 1 } }) } });
    put$(p.first, SETTINGS, {});
    expect((await mirror.mirrorStack(p.stack, {})).warnings.map((w) => w.includes("was edited on this account"))).toEqual([true]);
    expect([get$(p.backup), await rows.listForPath(p.id, SETTINGS)]).toEqual([own, []]);
    expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
    expect(get$(p.backup)).toEqual(own);
  });

  test("a copy cut short before it wrote the file still tells the parts apart", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { k: 1 }, "z@m": { k: 1 } }) });
    await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
    put$(p.backup, SETTINGS, { pluginConfigs: options({ "x@m": { k: "own" }, "z@m": { k: 1 } }) });
    chmodSync(p.backup, 0o500);
    try {
      expect((await mirror.mirrorStack(p.stack, { only: [SETTINGS] })).warnings).not.toEqual([]);
    } finally {
      chmodSync(p.backup, 0o700);
    }
    expect((await rows.get(p.id, SETTINGS, "pluginConfigs"))?.preexisted).toBe(true);
    put$(p.first, SETTINGS, { pluginConfigs: options({ "y@m": { k: 1 } }) });
    await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
    expect(get$(p.backup)).toEqual({ pluginConfigs: options({ "x@m": { k: "own" }, "y@m": { k: 1 } }) });
  });

  test("anything else in its place tells nothing: the backup keeps what cannot be told apart", async () => {
    const { backupKeyOriginal } = await import("./harness-mirror-backup.ts");
    const name = "(the parts the mirror wrote)";
    for (const planted of [null, [], "x", { pluginConfigs: 5 }, { pluginConfigs: { hash: "HASH", parts: { "x@m": { hash: 1, parts: {} } } } }, { pluginConfigs: { hash: "0", parts: {} } }]) {
      const p = await pair();
      const [x, y] = [options({ "x@m": { k: 1 } }), options({ "y@m": { k: 1 } })];
      put$(p.first, SETTINGS, { pluginConfigs: { ...x, ...y } });
      await mirror.mirrorStack(p.stack, {});
      const hash = (await rows.get(p.id, SETTINGS, "pluginConfigs"))!.valueHash!;
      await backupKeyOriginal(p.id, SETTINGS, name, JSON.parse(JSON.stringify(planted).replace("HASH", hash)), { force: true });
      put$(p.first, SETTINGS, { pluginConfigs: y });
      expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
      expect([planted, get$(p.backup)]).toEqual([planted, { pluginConfigs: { ...x, ...y } }]);
    }
  });

  test("a setting of that name is never taken for it, nor given back as it", async () => {
    const name = "(the parts the mirror wrote)";
    const p = await pair();
    put$(p.first, SETTINGS, { [name]: "stack", pluginConfigs: options({ "x@m": { k: 1 } }) });
    put$(p.backup, SETTINGS, { [name]: "own" });
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect((await rows.listForPath(p.id, SETTINGS)).map((r) => r.key)).toEqual(["pluginConfigs"]);
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ [name]: "stack" });
  });

  test("what is kept to tell the parts apart holds no value, and goes with the record", async () => {
    const p = await pair();
    put$(p.first, SETTINGS, { pluginConfigs: options({ "x@m": { token: "stack-secret" } }) });
    await mirror.mirrorStack(p.stack, {});
    const { dataDir } = await import("./db-path.ts");
    const file = path.join(dataDir, "mirror-backups", p.id, "keys", `${SETTINGS}.json`);
    expect(readFileSync(file, "utf8")).not.toContain("stack-secret");
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(existsSync(file)).toBe(false);
  });
});
