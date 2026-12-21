/**
 * Whose each part of a merged entry is (docs/architecture/harness-stacks.md, "Whose a part is"): one rule for every kind of entry,
 * also on a record an earlier version wrote, what the files behind a plugin's record have to do with it, and what a read that
 * failed may not be taken for.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// POSIX-only, as harness-mirror.test.ts (symlinks, POSIX paths, file modes).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
/** Every folder this file makes is in here, and goes with it. */
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-mirror-parts-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;

type Json = Record<string, unknown>;

let dbm: typeof import("./db.ts");
let mirror: typeof import("./harness-mirror.ts");
let stacks: typeof import("./harness-stacks.ts");
let backups: typeof import("./harness-mirror-backup.ts");
let rows: typeof import("./harness-mirror-provenance.ts").mirrorProvenance;
let dataDir: string;
let restoreHarnesses: (() => void) | undefined;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  dbm = await import("./db.ts");
  mirror = await import("./harness-mirror.ts");
  stacks = await import("./harness-stacks.ts");
  backups = await import("./harness-mirror-backup.ts");
  rows = (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  ({ dataDir } = await import("./db-path.ts"));
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
});
afterAll(() => {
  restoreHarnesses?.();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const SETTINGS = "settings.json";
const CLAUDE_JSON = ".claude.json";
const INSTALLED = "plugins/installed_plugins.json";
const KNOWN = "plugins/known_marketplaces.json";

const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const put$ = (root: string, rel: string, doc: unknown) => put(path.join(root, rel), JSON.stringify(doc));
const get$ = (root: string, rel = SETTINGS): any => (existsSync(path.join(root, rel)) ? JSON.parse(readFileSync(path.join(root, rel), "utf8")) : {});

let seq = 0;
async function accounts(kind: "claude-code" | "codex" = "claude-code", count = 1) {
  const n = ++seq;
  const account = (name: string) => {
    const home = mkdtempSync(path.join(ROOT, `agetor-parts-${name}-`));
    const id = `mirror-parts-${name}-${n}`;
    dbm.harnesses.insert({ id, kind, label: id, home, env: {} } as never);
    return { id, root: kind === "codex" ? path.join(home, ".codex") : home };
  };
  const first = account("first");
  const others = Array.from({ length: count }, (_, i) => account(`backup${i}`));
  const stack = await stacks.harnessStacks.create({ label: `parts-${n}`, kind, members: [first.id, ...others.map((o) => o.id)], mirrorMode: "full" });
  return { first: first.root, backup: others[0]!.root, id: others[0]!.id, others, stack };
}
type Accounts = Awaited<ReturnType<typeof accounts>>;

/** A plugin of marketplace `m` with its files on an account, as an install record. */
function install(root: string, plugin: string, extra: Json = {}, version = "1.0.0"): Json {
  const installPath = path.join(root, "plugins", "cache", "m", plugin, version);
  put(path.join(installPath, "plugin.json"), version);
  return { scope: "user", installPath, version, ...extra };
}
const installs = (...records: Json[]) => ({ version: 2, plugins: records.length > 0 ? { "notes@m": records } : {} });
const marketFolder = (root: string) => path.join(root, "plugins", "marketplaces", "m");
const market = (root: string, extra: Json = {}) => {
  put(path.join(marketFolder(root), "marketplace.json"), "m");
  return { m: { source: { source: "github", repo: "owner/m" }, installLocation: marketFolder(root), lastUpdated: "01", ...extra } };
};
const savedOf = async (id: string, rel: string, key: string) => {
  return (await backups.readKeyBackups(id, rel))[key];
};

const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Json)[k])}`).join(",")}}`
      : JSON.stringify(v);
/** The state the released version leaves of an entry: a hash of all of it as it is now, and the original saved at its first copy. */
async function released(p: Accounts, rel: string, key: string, saved?: unknown) {
  const backupRef = saved === undefined ? null : await backups.writeKeyBackups(p.id, rel, { ...(await backups.readKeyBackups(p.id, rel)), [key]: saved });
  const doc = get$(p.backup, rel);
  await rows.upsert({
    harnessId: p.id, stackId: p.stack.id, scope: "key", path: rel, key,
    valueHash: createHash("sha256").update(canonical(rel === INSTALLED ? doc.plugins[key.slice("plugins.".length)] : doc[key])).digest("hex"),
    srcMtimeMs: null, srcSize: null, preexisted: saved !== undefined, backupRef, updatedAt: 1,
  });
}

const statusLine = (command: string, extra: Json = {}) => ({ type: "command", command, ...extra });

/** A Codex file as Codex reads it: also refused where a key and a table are one name, which Bun's parser lets pass. */
function readToml(text: string): Json {
  const paths: { path: string[]; table: string[]; header: boolean }[] = [];
  let table: string[] = [];
  const names = (key: string) => (key.match(/"[^"]*"|[^."]+/g) ?? []).map((name) => name.trim().replaceAll('"', ""));
  for (const line of text.split("\n")) {
    const [, header, key] = /^\[([^\]]+)\]|^([^#=]+)=/.exec(line) ?? [];
    if (header !== undefined) table = names(header);
    if (header !== undefined) paths.push({ path: table, table: [], header: true });
    else if (key !== undefined) paths.push({ path: [...table, ...names(key)], table, header: false });
  }
  const starts = (a: string[], b: string[]) => b.every((name, i) => a[i] === name);
  for (const [i, a] of paths.entries()) for (const [j, b] of paths.entries()) {
    const twice = a.header && b.header ? i < j && a.path.join("\n") === b.path.join("\n")
      : a.header ? false : b.header ? b.path.length > a.table.length && (starts(a.path, b.path) || starts(b.path, a.path)) : i !== j && starts(a.path, b.path);
    if (twice) throw new Error(`${a.path.join(".")} and ${b.path.join(".")} are one name in\n${text}`);
  }
  return Bun.TOML.parse(text) as Json;
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("what the stack replaced stays saved when the backup changes another part", () => {
  const cases: { what: string; rel: string; key: string; own: (b: string) => Json; stack: (f: string) => Json; add: Json }[] = [
    { what: "statusLine", rel: SETTINGS, key: "statusLine", own: () => statusLine("own.sh"), stack: () => statusLine("stack.sh"), add: { padding: 2 } },
    { what: "attribution", rel: SETTINGS, key: "attribution", own: () => ({ commit: "own" }), stack: () => ({ commit: "stack" }), add: { pr: "added" } },
    { what: "autoMode", rel: SETTINGS, key: "autoMode", own: () => ({ allow: ["own"] }), stack: () => ({ allow: ["stack"] }), add: { environment: ["added"] } },
    { what: "another object", rel: SETTINGS, key: "voice", own: () => ({ keys: { talk: "own" } }), stack: () => ({ keys: { talk: "stack" } }), add: { rate: 2 } },
    {
      what: "marketplace record", rel: KNOWN, key: "m", add: { autoUpdate: true },
      own: (b) => ({ ...market(b).m, source: { source: "git", url: "https://git.invalid/own.git" } }), stack: (f) => market(f).m,
    },
  ];
  for (const c of cases) {
    test(`${c.what}: copy, the backup adds a member, copy, Restore`, async () => {
      const p = await accounts();
      const own = c.own(p.backup);
      put$(p.backup, c.rel, { [c.key]: own });
      put$(p.first, c.rel, { [c.key]: c.stack(p.first) });
      await mirror.mirrorStack(p.stack, {});
      const copied = get$(p.backup, c.rel);
      put$(p.backup, c.rel, { [c.key]: { ...copied[c.key], ...c.add } });
      expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
      for (let i = 0; i < 2; i++) await mirror.mirrorForSwap(p.stack, p.id);
      expect(get$(p.backup, c.rel)).toEqual({ [c.key]: { ...copied[c.key], ...c.add } });
      expect(await savedOf(p.id, c.rel, c.key)).toEqual({ ...own, ...c.add });
      await mirror.restoreMirror(p.id);
      expect(get$(p.backup, c.rel)).toEqual({ [c.key]: { ...own, ...c.add } });
    });
  }

  test("a server of .claude.json, the account's or a repository's, is one part: the edit is the newer value of the backup's own", async () => {
    const p = await accounts();
    const doc = (command: string, extra: Json = {}) => ({ mcpServers: { s: { command, ...extra } }, projects: { "/repo": { mcpServers: { s: { command, ...extra } } } } });
    put$(p.backup, CLAUDE_JSON, doc("own"));
    put$(p.first, CLAUDE_JSON, doc("stack"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, CLAUDE_JSON, doc("stack", { args: ["own"] }));
    const keys = ["mcpServers.s", "projects./repo.mcpServers.s"];
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => [r.key, r.own])).toEqual(keys.map((k) => [k, { command: "stack", args: ["own"] }]));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, CLAUDE_JSON)).toEqual(doc("stack"));
    for (const key of keys) expect(await savedOf(p.id, CLAUDE_JSON, key)).toEqual({ command: "stack", args: ["own"] });
  });

  test("a marketplace's address is never mixed from two records", async () => {
    const p = await accounts();
    put$(p.backup, KNOWN, { m: { ...market(p.backup).m, source: { source: "git", url: "https://git.invalid/own.git", ref: "own" } } });
    put$(p.first, KNOWN, market(p.first));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, KNOWN).m.source).toEqual({ source: "github", repo: "owner/m" });
  });

  test("an own part whose replacement the backup deletes by hand is still saved, and Restore puts it back", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { sandbox: { enabled: "own", other: 1 } });
    put$(p.first, SETTINGS, { sandbox: { enabled: "stack" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { sandbox: { other: 1 } });
    for (let i = 0; i < 2; i++) {
      await mirror.mirrorStack(p.stack, {});
      expect([i, get$(p.backup).sandbox, await savedOf(p.id, SETTINGS, "sandbox")]).toEqual([i, { enabled: "stack", other: 1 }, { enabled: "own", other: 1 }]);
    }
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ sandbox: { enabled: "own", other: 1 } });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what is only saved stays so", () => {
  test("a replaced option the backup took out stays saved when it sets another one of the same plugin", async () => {
    const p = await accounts();
    const options = (o: Json) => ({ pluginConfigs: { "a@m": { options: o } } });
    put$(p.backup, SETTINGS, options({ j: "own" }));
    put$(p.first, SETTINGS, options({ j: "stack" }));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, {});
    put$(p.first, SETTINGS, { pluginConfigs: { "b@m": { options: { k: "stack" } } } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { pluginConfigs: { ...get$(p.backup).pluginConfigs, ...options({ k: "new" }).pluginConfigs } });
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(await savedOf(p.id, SETTINGS, "pluginConfigs")).toEqual(options({ j: "own", k: "new" }).pluginConfigs);
  });

  test("the same install records in another order are no other value: an undo still gives them back, and nothing is written again", async () => {
    const p = await accounts();
    const own = [install(p.backup, "notes", { scope: "project", projectPath: "/own" }, "2.0.0"), install(p.backup, "notes", {}, "2.0.0")];
    put$(p.backup, INSTALLED, installs(...own));
    const theirs = () => installs(install(p.first, "notes"), install(p.first, "notes", { scope: "project", projectPath: "/stack" }));
    put$(p.first, INSTALLED, theirs());
    const { replaced } = await mirror.mirrorStack(p.stack, {});
    const saved = await savedOf(p.id, INSTALLED, "plugins.notes@m");
    await mirror.mirrorStack(p.stack, {});
    expect(await savedOf(p.id, INSTALLED, "plugins.notes@m")).toEqual(saved);
    const isOwn = () => expect(get$(p.backup, INSTALLED).plugins["notes@m"]).toEqual(expect.arrayContaining(own));
    await mirror.mirrorStack(p.stack, { giveBack: replaced });
    isOwn();
    // The backup's are in another order by now than when they were saved.
    const again = await mirror.mirrorStack(p.stack, {});
    await mirror.mirrorStack(p.stack, { giveBack: again.replaced });
    isOwn();
  });

  test("what the backup sets in place of an entry that was taken out is its own, asked about and saved", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { statusLine: statusLine("stack") });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { statusLine: statusLine("stack", { padding: 2 }) });
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({});
    put$(p.backup, SETTINGS, { statusLine: statusLine("own") });
    put$(p.first, SETTINGS, { statusLine: statusLine("other") });
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => r.own)).toEqual([statusLine("own")]);
    await mirror.mirrorStack(p.stack, {});
    expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual(statusLine("own", { padding: 2 }));
    put$(p.first, SETTINGS, {});
    await mirror.mirrorStack(p.stack, {});
    // The padding it had no more when it set its own is for Restore only.
    expect([get$(p.backup), await savedOf(p.id, SETTINGS, "statusLine")]).toEqual([{ statusLine: statusLine("own") }, { padding: 2 }]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the released version's record: what differs from the saved original is the backup's own", () => {
  const cases: { what: string; rel: string; key: string; own: Json; edited: Json; deleted: Json; stack: Json }[] = [
    { what: "statusLine", rel: SETTINGS, key: "statusLine", own: statusLine("own", { padding: 0 }), edited: { padding: 2 }, deleted: {}, stack: statusLine("stack") },
    { what: "attribution", rel: SETTINGS, key: "attribution", own: { commit: "own" }, edited: { commit: "edited" }, deleted: {}, stack: { pr: "stack" } },
    { what: "autoMode", rel: SETTINGS, key: "autoMode", own: { allow: ["mine"], soft_deny: ["own"] }, edited: { allow: ["mine", "more"], soft_deny: ["own"] }, deleted: { soft_deny: ["own"] }, stack: { environment: ["stack"] } },
    { what: "another object", rel: SETTINGS, key: "voice", own: { keys: { talk: "own" } }, edited: { keys: { talk: "edited" } }, deleted: {}, stack: { rate: 1 } },
    { what: "marketplace record", rel: KNOWN, key: "m", own: { autoUpdate: false }, edited: { autoUpdate: true }, deleted: {}, stack: {} },
  ];
  for (const c of cases) for (const how of ["edited", "deleted"] as const) {
    test(`${c.what}, ${how}: it stays so at the first copy, with nothing asked, and is what the backup keeps`, async () => {
      for (const by of ["a change", "a swap"]) {
        const p = await accounts();
        const base = (root: string): Json => (c.rel === KNOWN ? market(root).m : {});
        const doc = (root: string, value: Json) => ({ [c.key]: { ...base(root), ...value } });
        const now = { ...c.stack, ...c[how] };
        put$(p.first, c.rel, doc(p.first, c.stack));
        put$(p.backup, c.rel, doc(p.backup, now));
        await released(p, c.rel, c.key, { ...base(p.backup), ...c.own });
        expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
        for (let i = 0; i < 2; i++) await (by === "a swap" ? mirror.mirrorForSwap(p.stack, p.id) : mirror.mirrorStack(p.stack, { only: [c.rel] }));
        expect([by, get$(p.backup, c.rel)]).toEqual([by, doc(p.backup, now)]);
        const saved = (await savedOf(p.id, c.rel, c.key)) as Json | undefined;
        // What it no longer has is not saved either; of a command or an address, the one the stack replaced is.
        const core: Json = c.key === "statusLine" ? statusLine("own") : base(p.backup);
        const mine = { ...core, ...c[how] };
        expect([by, saved]).toEqual([by, Object.keys(mine).length > 0 ? mine : undefined]);
      }
    });
  }

  test("the stack's old command or address is not taken for the backup's own", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { statusLine: statusLine("s1", { padding: 2 }) });
    put$(p.backup, KNOWN, { m: { ...market(p.backup).m, autoUpdate: true } });
    await released(p, SETTINGS, "statusLine");
    await released(p, KNOWN, "m");
    put$(p.first, SETTINGS, { statusLine: statusLine("s2") });
    put$(p.first, KNOWN, { m: { ...market(p.first).m, source: { source: "github", repo: "owner/moved" } } });
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ statusLine: statusLine("s2", { padding: 2 }) });
    expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual({ padding: 2 });
    expect(await savedOf(p.id, KNOWN, "m")).toEqual({ autoUpdate: true });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what the first account withdraws goes, and what is left must mean something", () => {
  for (const key of ["autoMode", "sandbox", "attribution", "voice"]) {
    test(`${key}: the part it drops goes, then all of the stack's, and the backup's own stays`, async () => {
      for (const between of [0, 1]) {
        const p = await accounts();
        put$(p.backup, SETTINGS, {});
        put$(p.first, SETTINGS, { [key]: { allow: ["stack"], keep: 1 } });
        await mirror.mirrorStack(p.stack, {});
        put$(p.backup, SETTINGS, { [key]: { ...get$(p.backup)[key], environment: ["own"] } });
        for (let i = 0; i < between; i++) await mirror.mirrorStack(p.stack, {});
        put$(p.first, SETTINGS, { [key]: { keep: 1 } });
        await mirror.mirrorStack(p.stack, {});
        expect([between, get$(p.backup)]).toEqual([between, { [key]: { keep: 1, environment: ["own"] } }]);
        put$(p.first, SETTINGS, {});
        await mirror.mirrorStack(p.stack, {});
        expect([between, get$(p.backup)]).toEqual([between, { [key]: { environment: ["own"] } }]);
      }
    });
  }

  for (const between of [0, 1]) {
    test(`a status line is never left without its command: the backup's padding is saved, said, and back with the next command (${between} copies between)`, async () => {
      const p = await accounts();
      put$(p.backup, SETTINGS, {});
      put$(p.first, SETTINGS, { statusLine: statusLine("s1") });
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, { statusLine: statusLine("s1", { padding: 2 }) });
      for (let i = 0; i < between; i++) await mirror.mirrorStack(p.stack, {});
      for (const command of ["s2", "s3"]) {
        put$(p.first, SETTINGS, { statusLine: statusLine(command) });
        expect([command, await mirror.mirrorReplacements(p.stack)]).toEqual([command, []]);
        await mirror.mirrorStack(p.stack, {});
        expect(get$(p.backup)).toEqual({ statusLine: statusLine(command, { padding: 2 }) });
      }
      put$(p.first, SETTINGS, {});
      const done = await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual({});
      expect(done.fates).toEqual([{ harnessId: p.id, rel: "settings.json:statusLine", fate: "saved" }]);
      expect(done.warnings.filter((w) => w.includes("statusLine"))).toHaveLength(1);
      expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
      expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual({ padding: 2 });
      put$(p.first, SETTINGS, { statusLine: statusLine("s4") });
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual({ statusLine: statusLine("s4", { padding: 2 }) });
    });
  }

  test("the backup's own status line, when it deleted the stack's command by hand: it is back by Restore, and not by the second of two equal copies", async () => {
    const p = await accounts();
    const own = statusLine("own", { padding: 2 });
    put$(p.backup, SETTINGS, { statusLine: own });
    put$(p.first, SETTINGS, { statusLine: statusLine("stack") });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { statusLine: { padding: 2 } });
    put$(p.first, SETTINGS, {});
    for (let i = 0; i < 2; i++) {
      await mirror.mirrorStack(p.stack, {});
      expect([i, get$(p.backup), await savedOf(p.id, SETTINGS, "statusLine")]).toEqual([i, {}, own]);
    }
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ statusLine: own });
  });

  for (const [what, at, one] of [
    ["sandbox.ripgrep", "sandbox", (extra: Json) => ({ ripgrep: { command: "rg", ...extra } })],
    ["modelPricing.overrides.<model>", "modelPricing", (extra: Json) => ({ overrides: { opus: { input: 1, ...extra } } })],
  ] as const) {
    test(`${what} is never left in pieces: it is one part, and the backup's own once it changed it`, async () => {
      const p = await accounts();
      put$(p.first, SETTINGS, { [at]: one({}) });
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, { [at]: one({ args: ["own"] }) });
      put$(p.first, SETTINGS, {});
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual({ [at]: one({ args: ["own"] }) });
    });
  }

  test("Restore does not write one either: it says what stays saved", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { model: "own" });
    put$(p.first, SETTINGS, { statusLine: statusLine("s1"), model: "stack" });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { statusLine: statusLine("s1", { padding: 2 }), model: "stack" });
    const back = await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ model: "own" });
    expect(back.kept).toEqual(["settings.json:statusLine"]);
    expect(back.warnings).toHaveLength(1);
    expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual({ padding: 2 });
  });

  test("an entry without it is not copied from the first account, and the backup's own stays", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { statusLine: statusLine("own") });
    put$(p.first, SETTINGS, { statusLine: { padding: 1 }, model: "stack" });
    const done = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ statusLine: statusLine("own"), model: "stack" });
    expect(done.leftOut?.map((l) => l.rel)).toEqual(["settings.json:statusLine"]);
    const fresh = await accounts();
    put$(fresh.first, SETTINGS, { statusLine: { padding: 1 } });
    await mirror.mirrorStack(fresh.stack, {});
    expect(get$(fresh.backup)).toEqual({});
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("an equal value the backup set itself is its own", () => {
  const settings: [string, unknown, unknown][] = [
    ["permissions", { allow: ["X"] }, { allow: ["X", "Y"] }],
    ["model", "one", "two"],
    ["sandbox", { enabled: "one" }, { enabled: "two" }],
    ["statusLine", statusLine("one"), statusLine("two")],
  ];
  for (const [key, one, two] of settings) for (const undo of ["the value before", "nothing"]) {
    test(`${key}: the first account sets what the backup had set, then goes back to ${undo}`, async () => {
      const p = await accounts();
      put$(p.first, SETTINGS, { [key]: one });
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, { [key]: two });
      put$(p.first, SETTINGS, { [key]: two });
      expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
      const done = await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
      expect([done.warnings, done.leftOut]).toEqual([[], []]);
      expect(done.replaced?.map((r) => r.key)).toEqual([key]);
      put$(p.first, SETTINGS, undo === "nothing" ? {} : { [key]: one });
      await mirror.mirrorStack(p.stack, { only: [SETTINGS], giveBack: JSON.parse(JSON.stringify(done.replaced)) });
      expect(get$(p.backup)).toEqual({ [key]: two });
    });
  }

  test("an undo of it is not asked about when the gate is told what it gives back", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { model: "one" });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { model: "two" });
    put$(p.first, SETTINGS, { model: "two" });
    const { replaced } = await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { model: "one" });
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => r.own)).toEqual(["two"]);
    expect(await mirror.mirrorReplacements(p.stack, { giveBack: replaced })).toEqual([]);
  });

  test("an undo gives back the parts that change replaced, and none an earlier one did", async () => {
    const p = await accounts();
    const doc = (a: unknown, b: unknown) => ({ sandbox: { a, b } });
    put$(p.backup, SETTINGS, doc("own", "own"));
    put$(p.first, SETTINGS, { sandbox: { a: "stack" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, doc("stack", "stack"));
    const { replaced } = await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { sandbox: { a: "stack" } });
    await mirror.mirrorStack(p.stack, { giveBack: replaced });
    expect(get$(p.backup)).toEqual(doc("stack", "own"));
  });

  test("Codex: a key and a table", async () => {
    const p = await accounts("codex");
    const toml = (root: string, v: string) => put(path.join(root, "config.toml"), v === "" ? "# none\n" : `model = "${v}"\n\n[mcp_servers.x]\ncommand = "${v}"\n`);
    toml(p.first, "one");
    await mirror.mirrorStack(p.stack, {});
    toml(p.backup, "two");
    toml(p.first, "two");
    await mirror.mirrorStack(p.stack, {});
    toml(p.first, "");
    await mirror.mirrorStack(p.stack, {});
    expect(readFileSync(path.join(p.backup, "config.toml"), "utf8")).toContain(`model = "two"\n\n[mcp_servers.x]\ncommand = "two"`);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a plugin's switch goes where the folder its record names is", () => {
  const theirs = (p: Accounts) => {
    put$(p.first, KNOWN, market(p.first));
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
  };
  for (const only of [undefined, [SETTINGS]]) {
    const by = only ? "a change of the settings" : "Save";
    test(`not where the backup's plugins/cache is a link, by ${by}`, async () => {
      const p = await accounts();
      theirs(p);
      mkdirSync(path.join(p.backup, "plugins"));
      symlinkSync(mkdtempSync(path.join(ROOT, "agetor-parts-away-")), path.join(p.backup, "plugins", "cache"));
      const done = await mirror.mirrorStack(p.stack, only ? { only } : {});
      expect(get$(p.backup).enabledPlugins).toBeUndefined();
      expect(done.leftOut?.map((l) => l.rel)).toContain("settings.json:enabledPlugins.notes@m");
      expect(done.fates).toContainEqual({ harnessId: p.id, rel: "settings.json:enabledPlugins.notes@m", fate: "absent" });
    });

    test(`not where the version folder is a link in the first account's cache, by ${by}`, async () => {
      const p = await accounts();
      theirs(p);
      const version = path.join(p.first, "plugins", "cache", "m", "notes", "1.0.0");
      rmSync(version, { recursive: true });
      const work = mkdtempSync(path.join(ROOT, "agetor-parts-work-"));
      put(path.join(work, "plugin.json"), "work");
      symlinkSync(work, version);
      const done = await mirror.mirrorStack(p.stack, only ? { only } : {});
      expect(get$(p.backup).enabledPlugins).toBeUndefined();
      expect(done.leftOut?.map((l) => l.rel)).toContain("settings.json:enabledPlugins.notes@m");
    });

    test(`a registry of the backup that cannot be read says nothing of what came, by ${by}`, async () => {
      for (const broken of [INSTALLED, KNOWN]) {
        const p = await accounts();
        theirs(p);
        put(path.join(p.backup, broken), '{"version":2,"plug');
        const done = await mirror.mirrorStack(p.stack, only ? { only } : {});
        const there = existsSync(path.join(p.backup, broken === INSTALLED ? "plugins/cache/m/notes/1.0.0" : "plugins/marketplaces/m"));
        // Switched on only where the files are, and either way named as not known to have arrived.
        expect([broken, get$(p.backup).enabledPlugins]).toEqual([broken, there ? { "notes@m": true } : undefined]);
        expect(done.leftOut?.map((l) => l.rel)).toContain(there ? `${broken}:${broken === INSTALLED ? "plugins.notes@m" : "m"}` : "settings.json:enabledPlugins.notes@m");
      }
    });
  }

  test("the preview and the gate say the same as the copy", async () => {
    const p = await accounts();
    theirs(p);
    put$(p.backup, SETTINGS, { enabledPlugins: { "notes@m": false } });
    mkdirSync(path.join(p.backup, "plugins"));
    symlinkSync(mkdtempSync(path.join(ROOT, "agetor-parts-away-")), path.join(p.backup, "plugins", "cache"));
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    const plan = (await mirror.previewMirror({ kind: "claude-code", members: p.stack.members.map((m) => m.harnessId), mirrorMode: "full" })).plans[0]!;
    expect(plan.keys.filter((k) => k.file === SETTINGS)).toEqual([]);
    rmSync(path.join(p.backup, "plugins", "cache"));
    expect((await mirror.mirrorReplacements(p.stack)).map((r) => r.key)).toEqual(["enabledPlugins.notes@m"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what a copy of the settings alone brings of the plugins", () => {
  const only = { only: [SETTINGS] };
  const theirs = (p: Accounts) => {
    put$(p.first, KNOWN, market(p.first));
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
  };

  test("the plugin and the marketplace it names, also where the backup has the same switch and only not the record", async () => {
    for (const settings of [{ enabledPlugins: { "notes@m": true } }, { extraKnownMarketplaces: { m: { source: { source: "github", repo: "owner/m" } } } }]) {
      const p = await accounts();
      theirs(p);
      put$(p.first, SETTINGS, settings);
      put$(p.backup, SETTINGS, settings);
      await mirror.mirrorStack(p.stack, only);
      expect(Object.keys(get$(p.backup, KNOWN))).toEqual(["m"]);
      expect(get$(p.backup, INSTALLED).plugins).toEqual("enabledPlugins" in settings ? installs(install(p.backup, "notes")).plugins : undefined);
    }
  });

  test("nothing of a plugin it switches off", async () => {
    const p = await accounts();
    theirs(p);
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": false } });
    await mirror.mirrorStack(p.stack, only);
    expect(get$(p.backup)).toEqual({ enabledPlugins: { "notes@m": false } });
    expect([get$(p.backup, INSTALLED), get$(p.backup, KNOWN)]).toEqual([{}, {}]);
  });

  test("not one the backup has itself already: its files stay as they are", async () => {
    const p = await accounts();
    theirs(p);
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
    const own = installs(install(p.backup, "notes"));
    put$(p.backup, INSTALLED, own);
    const file = path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json");
    put(file, "own");
    await mirror.mirrorStack(p.stack, only);
    expect([get$(p.backup).enabledPlugins, get$(p.backup, INSTALLED), readFileSync(file, "utf8")]).toEqual([{ "notes@m": true }, own, "own"]);
  });

  test("a copy of the record alone brings its marketplace", async () => {
    const p = await accounts();
    theirs(p);
    await mirror.mirrorStack(p.stack, { only: [INSTALLED] });
    expect([get$(p.backup, INSTALLED), Object.keys(get$(p.backup, KNOWN)), existsSync(marketFolder(p.backup))]).toEqual([installs(install(p.backup, "notes")), ["m"], true]);
  });

  test("a switch in .claude.json waits for the plugin as one in settings.json does, and Claude's own plugins need none", async () => {
    const p = await accounts();
    const on = { enabledPlugins: { "notes@m": true, "tool@builtin": true } };
    for (const rel of [SETTINGS, CLAUDE_JSON]) put$(p.first, rel, on);
    put(path.join(p.first, INSTALLED), "not JSON");
    const done = await mirror.mirrorStack(p.stack, {});
    for (const rel of [SETTINGS, CLAUDE_JSON]) {
      expect([rel, get$(p.backup, rel).enabledPlugins]).toEqual([rel, { "tool@builtin": true }]);
      expect(done.leftOut?.map((l) => l.rel)).toContain(`${rel}:enabledPlugins.notes@m`);
    }
  });

  test("an undo gives the backup's own switch back also where the plugin cannot come any more", async () => {
    const p = await accounts();
    theirs(p);
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
    put$(p.backup, SETTINGS, { enabledPlugins: { "notes@m": false } });
    const { replaced } = await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup).enabledPlugins).toEqual({ "notes@m": true });
    rmSync(path.join(p.backup, "plugins", "cache"), { recursive: true });
    put(path.join(p.first, INSTALLED), "not JSON");
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": ["^1"] } });
    await mirror.mirrorStack(p.stack, { ...only, giveBack: replaced });
    expect(get$(p.backup).enabledPlugins).toEqual({ "notes@m": false });
  });

  test("a switch the backup has another value of, and that cannot come, is said to be kept", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
    put(path.join(p.first, INSTALLED), "not JSON");
    put$(p.backup, SETTINGS, { enabledPlugins: { "notes@m": false } });
    const done = await mirror.mirrorStack(p.stack, {});
    expect(done.fates).toContainEqual({ harnessId: p.id, rel: "settings.json:enabledPlugins.notes@m", fate: "kept" });
    expect(get$(p.backup).enabledPlugins).toEqual({ "notes@m": false });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("files a record that stays still needs are not removed", () => {
  for (const between of [0, 1]) {
    test(`the backup installed the stack's plugin for a repository; the stack uninstalls it and removes its marketplace (${between} copies between)`, async () => {
      const p = await accounts();
      put$(p.first, KNOWN, market(p.first));
      put$(p.first, INSTALLED, installs(install(p.first, "notes"), install(p.first, "other", { scope: "local", projectPath: "/stack" })));
      put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
      await mirror.mirrorStack(p.stack, {});
      const project = { ...get$(p.backup, INSTALLED).plugins["notes@m"][0], scope: "project", projectPath: "/own" };
      put$(p.backup, INSTALLED, installs(...get$(p.backup, INSTALLED).plugins["notes@m"], project));
      for (let i = 0; i < between; i++) await mirror.mirrorStack(p.stack, {});
      rmSync(path.join(p.first, "plugins", "cache", "m"), { recursive: true });
      rmSync(marketFolder(p.first), { recursive: true });
      put$(p.first, INSTALLED, installs());
      put$(p.first, KNOWN, {});
      put$(p.first, SETTINGS, {});
      const done = await mirror.mirrorStack(p.stack, { only: [SETTINGS, INSTALLED, KNOWN] });
      expect(get$(p.backup, INSTALLED)).toEqual(installs(project));
      expect(existsSync(path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json"))).toBe(true);
      // Nothing that stays names the other one's files.
      expect(existsSync(path.join(p.backup, "plugins/cache/m/other"))).toBe(false);
      // Its marketplace stays too, with its files, and is named.
      expect(Object.keys(get$(p.backup, KNOWN))).toEqual(["m"]);
      expect(existsSync(path.join(marketFolder(p.backup), "marketplace.json"))).toBe(true);
      expect(done.leftOut?.map((l) => l.rel)).toContain(`${KNOWN}:m`);
      expect(done.fates?.filter((f) => f.fate === "files-gone")).toBeUndefined();
      // They are the account's from now on.
      const after = await mirror.mirrorStack(p.stack, {});
      expect([after.warnings, existsSync(path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json"))]).toEqual([[], true]);
      await mirror.restoreMirror(p.id);
      expect([get$(p.backup, INSTALLED), existsSync(path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json")), Object.keys(get$(p.backup, KNOWN))]).toEqual([installs(project), true, ["m"]]);
    });
  }

  test("Restore leaves them too, with the marketplace", async () => {
    const p = await accounts();
    put$(p.first, KNOWN, market(p.first));
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    await mirror.mirrorStack(p.stack, {});
    const project = { ...get$(p.backup, INSTALLED).plugins["notes@m"][0], scope: "project", projectPath: "/own" };
    put$(p.backup, INSTALLED, installs(...get$(p.backup, INSTALLED).plugins["notes@m"], project));
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup, INSTALLED)).toEqual(installs(project));
    expect(existsSync(path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json"))).toBe(true);
    expect([Object.keys(get$(p.backup, KNOWN)), existsSync(path.join(marketFolder(p.backup), "marketplace.json"))]).toEqual([["m"], true]);
  });

  for (const then of ["Restore", "an undo"]) {
    test(`nor those of a record that a copy has replaced, which ${then} puts back`, async () => {
      const p = await accounts();
      put$(p.first, INSTALLED, installs(install(p.first, "notes")));
      await mirror.mirrorStack(p.stack, {});
      const [stacks] = get$(p.backup, INSTALLED).plugins["notes@m"];
      const project = { ...stacks, scope: "project", projectPath: "/own" };
      put$(p.backup, INSTALLED, installs(stacks, project));
      rmSync(path.join(p.first, "plugins/cache/m/notes/1.0.0"), { recursive: true });
      put$(p.first, INSTALLED, installs(install(p.first, "notes", { scope: "project", projectPath: "/own" }, "2.0.0")));
      const { replaced } = await mirror.mirrorStack(p.stack, {});
      const file = path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json");
      expect([existsSync(file), get$(p.backup, INSTALLED).plugins["notes@m"].map((r: Json) => r.version)]).toEqual([true, ["2.0.0"]]);
      put$(p.first, INSTALLED, installs());
      if (then === "Restore") await mirror.restoreMirror(p.id);
      else await mirror.mirrorStack(p.stack, { giveBack: replaced });
      expect([existsSync(file), get$(p.backup, INSTALLED)]).toEqual([true, installs(project)]);
    });
  }

  test("Restore after a copy that saved such a record leaves them too", async () => {
    const p = await accounts();
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    await mirror.mirrorStack(p.stack, {});
    const project = { ...get$(p.backup, INSTALLED).plugins["notes@m"][0], scope: "project", projectPath: "/own" };
    put$(p.backup, INSTALLED, installs(...get$(p.backup, INSTALLED).plugins["notes@m"], project));
    await mirror.mirrorStack(p.stack, {});
    await mirror.restoreMirror(p.id);
    expect([get$(p.backup, INSTALLED), existsSync(path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json"))]).toEqual([installs(project), true]);
  });

  for (const then of ["Restore", "an uninstall"]) {
    test(`what the stack added beside the backup's own files of the same version goes, and those are back, by ${then}`, async () => {
      const p = await accounts();
      const own = installs(install(p.backup, "notes"));
      put$(p.backup, INSTALLED, own);
      const folder = path.join("plugins/cache/m/notes/1.0.0");
      put(path.join(p.backup, folder, "plugin.json"), "own");
      put$(p.first, INSTALLED, installs({ ...install(p.first, "notes"), gitCommitSha: "a" }));
      put(path.join(p.first, folder, "added.md"), "stack");
      await mirror.mirrorStack(p.stack, {});
      expect(readFileSync(path.join(p.backup, folder, "plugin.json"), "utf8")).toBe("1.0.0");
      if (then === "Restore") await mirror.restoreMirror(p.id);
      else {
        put$(p.first, INSTALLED, installs());
        rmSync(path.join(p.first, folder), { recursive: true });
        await mirror.mirrorStack(p.stack, {});
      }
      expect([get$(p.backup, INSTALLED), readFileSync(path.join(p.backup, folder, "plugin.json"), "utf8"), existsSync(path.join(p.backup, folder, "added.md"))]).toEqual([own, "own", false]);
    });
  }

  test("a copy that could not write the registry does not take the old files for the backup's own: the next one removes them", async () => {
    const p = await accounts();
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    await mirror.mirrorStack(p.stack, {});
    rmSync(path.join(p.first, "plugins/cache/m/notes/1.0.0"), { recursive: true });
    put$(p.first, INSTALLED, installs(install(p.first, "notes", {}, "2.0.0")));
    chmodSync(path.join(p.backup, "plugins"), 0o500);
    await mirror.mirrorStack(p.stack, {});
    chmodSync(path.join(p.backup, "plugins"), 0o700);
    const old = path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json");
    expect([get$(p.backup, INSTALLED).plugins["notes@m"][0].version, existsSync(old)]).toEqual(["1.0.0", true]);
    await mirror.mirrorStack(p.stack, {});
    expect([get$(p.backup, INSTALLED).plugins["notes@m"][0].version, existsSync(old)]).toEqual(["2.0.0", false]);
  });

  test("a file the stack's own plugin no longer has still goes", async () => {
    const p = await accounts();
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    const old = (root: string) => path.join(root, "plugins/cache/m/notes/1.0.0/old.md");
    put(old(p.first), "old");
    await mirror.mirrorStack(p.stack, {});
    expect(existsSync(old(p.backup))).toBe(true);
    rmSync(old(p.first));
    await mirror.mirrorStack(p.stack, {});
    expect(existsSync(old(p.backup))).toBe(false);
  });

  test("with a registry that cannot be read nothing of the plugins is removed, until it can be", async () => {
    const p = await accounts();
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    await mirror.mirrorStack(p.stack, {});
    const text = readFileSync(path.join(p.backup, INSTALLED), "utf8");
    put(path.join(p.backup, INSTALLED), text.slice(0, 20));
    rmSync(path.join(p.first, "plugins", "cache", "m"), { recursive: true });
    put$(p.first, INSTALLED, installs());
    await mirror.mirrorStack(p.stack, {});
    const file = path.join(p.backup, "plugins/cache/m/notes/1.0.0/plugin.json");
    expect(existsSync(file)).toBe(true);
    put(path.join(p.backup, INSTALLED), text);
    await mirror.mirrorStack(p.stack, {});
    expect([existsSync(file), get$(p.backup, INSTALLED)]).toEqual([false, installs()]);
  });

  for (const between of [0, 1]) {
    test(`a marketplace the stack removed goes with its folder, also when the backup switched its updates on (${between} copies between)`, async () => {
      const p = await accounts();
      put$(p.first, KNOWN, market(p.first));
      await mirror.mirrorStack(p.stack, {});
      const doc = get$(p.backup, KNOWN);
      put$(p.backup, KNOWN, { m: { ...doc.m, autoUpdate: true } });
      for (let i = 0; i < between; i++) await mirror.mirrorStack(p.stack, {});
      const undone = async (p: Accounts) => {
        expect(get$(p.backup, KNOWN)).toEqual({});
        expect(existsSync(marketFolder(p.backup))).toBe(false);
      };
      if (between === 0) {
        await mirror.restoreMirror(p.id);
        await undone(p);
        return;
      }
      rmSync(marketFolder(p.first), { recursive: true });
      put$(p.first, KNOWN, {});
      const done = await mirror.mirrorStack(p.stack, { only: [KNOWN] });
      await undone(p);
      expect(done.fates).toEqual([{ harnessId: p.id, rel: `${KNOWN}:m`, fate: "saved" }]);
    });
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a read that failed is not an empty file", () => {
  const storeOf = (id: string, rel: string) => path.join(dataDir, "mirror-backups", id, "keys", `${encodeURIComponent(rel)}.json`);
  for (const how of ["cannot be opened", "is cut short"] as const) {
    test(`the store of saved originals ${how}: nothing of that file is copied, and nothing saved is lost`, async () => {
      const p = await accounts();
      const own = { model: "own", sandbox: { enabled: "own" }, theme: "own" };
      put$(p.backup, SETTINGS, own);
      put$(p.first, SETTINGS, { model: "stack", sandbox: { enabled: "stack" } });
      await mirror.mirrorStack(p.stack, {});
      const store = storeOf(p.id, SETTINGS);
      const text = readFileSync(store, "utf8");
      const was = get$(p.backup);
      if (how === "cannot be opened") chmodSync(store, 0o000);
      else writeFileSync(store, text.slice(0, 12));
      put$(p.first, SETTINGS, { model: "stack", sandbox: { enabled: "stack" }, theme: "stack" });
      put$(p.first, CLAUDE_JSON, { mcpServers: { s: { command: "c" } } });
      const done = await mirror.mirrorStack(p.stack, {});
      // The other files are not held up by it.
      expect(get$(p.backup, CLAUDE_JSON).mcpServers).toEqual({ s: { command: "c" } });
      const back = await mirror.restoreMirror(p.id);
      if (how === "cannot be opened") chmodSync(store, 0o600);
      expect([get$(p.backup), done.leftOut?.map((l) => l.rel)]).toEqual([was, [SETTINGS]]);
      expect(back.warnings.some((w) => w.startsWith(SETTINGS))).toBe(true);
      writeFileSync(store, text);
      await mirror.mirrorStack(p.stack, {});
      put$(p.first, SETTINGS, {});
      await mirror.mirrorStack(p.stack, {});
      expect(get$(p.backup)).toEqual(own);
    });
  }

  test("Restore does not delete a store it could not read, also when no record is left", async () => {
    const p = await accounts();
    await backups.writeKeyBackups(p.id, SETTINGS, { model: "own" });
    const store = storeOf(p.id, SETTINGS);
    chmodSync(store, 0o000);
    await mirror.restoreMirror(p.id);
    expect(existsSync(store)).toBe(true);
    chmodSync(store, 0o600);
  });

  test("the saved original of a plugin's file that cannot be read does not cost the file", async () => {
    const p = await accounts();
    const file = (root: string) => path.join(root, "plugins", "cache", "m", "notes", "1.0.0", "run.sh");
    put(file(p.first), "stack");
    put(file(p.backup), "own");
    await mirror.mirrorStack(p.stack, {});
    const saved = path.join(dataDir, "mirror-backups", p.id, "files", path.relative(p.backup, file(p.backup)));
    chmodSync(saved, 0o000);
    rmSync(file(p.first));
    const done = await mirror.mirrorStack(p.stack, {});
    chmodSync(saved, 0o600);
    expect([readFileSync(file(p.backup), "utf8"), done.warnings.length]).toEqual(["stack", 1]);
    await mirror.mirrorStack(p.stack, {});
    expect(readFileSync(file(p.backup), "utf8")).toBe("own");
  });

  test("a folder of the first account that cannot be looked into is not a removal", async () => {
    const p = await accounts();
    put(path.join(p.first, "skills", "notes", "SKILL.md"), "stack");
    put$(p.first, SETTINGS, { model: "stack" });
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    await mirror.mirrorStack(p.stack, {});
    chmodSync(p.first, 0o000);
    const done = await mirror.mirrorStack(p.stack, {}).finally(() => chmodSync(p.first, 0o700));
    expect([get$(p.backup), existsSync(path.join(p.backup, "skills", "notes", "SKILL.md")), Object.keys(get$(p.backup, INSTALLED).plugins)]).toEqual([{ model: "stack" }, true, ["notes@m"]]);
    expect(done.leftOut?.length).toBeGreaterThan(0);
  });

  test("a file of the backup's that cannot be read is neither removed nor forgotten", async () => {
    const p = await accounts();
    const file = (root: string) => path.join(root, "skills", "notes", "SKILL.md");
    put(file(p.first), "stack");
    await mirror.mirrorStack(p.stack, {});
    rmSync(file(p.first));
    chmodSync(file(p.backup), 0o000);
    const done = await mirror.mirrorStack(p.stack, {});
    chmodSync(file(p.backup), 0o600);
    expect([existsSync(file(p.backup)), done.leftOut?.map((l) => l.rel)]).toEqual([true, ["skills/notes/SKILL.md"]]);
    await mirror.mirrorStack(p.stack, {});
    expect(existsSync(file(p.backup))).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("Codex: a table that still holds what the mirror wrote is never saved as an original", () => {
  for (const how of ["drops the table", "writes it inline"]) {
    test(`the first account ${how} after a copy replaced the backup's own`, async () => {
      const p = await accounts("codex");
      const file = (root: string) => path.join(root, "config.toml");
      const env = (v: string) => `\n[mcp_servers.docs.env]\nTOKEN_FILE = "${v}"\n`;
      const docs = `[mcp_servers.docs]\ncommand = "docs"\n`;
      put(file(p.backup), `${docs}${env("/own")}`);
      put(file(p.first), `${docs}${env("/stack")}`);
      await mirror.mirrorStack(p.stack, {});
      const key = "mcp_servers.docs.env";
      expect(await savedOf(p.id, "config.toml", key)).toContain("/own");
      put(file(p.first), how === "drops the table" ? docs : `${docs}env = { TOKEN_FILE = "/stack" }\n`);
      for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
      expect(await savedOf(p.id, "config.toml", key)).toContain("/own");
      const back = await mirror.restoreMirror(p.id);
      expect(back.warnings).toEqual([]);
      expect((Bun.TOML.parse(readFileSync(file(p.backup), "utf8")) as any).mcp_servers.docs).toEqual({ command: "docs", env: { TOKEN_FILE: "/own" } });
    });
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a copy that stopped half-way, and a file the mirror made", () => {
  test("stopped between the file and its records, the stack's values are still the stack's", async () => {
    const provenance = await import("./harness-mirror-provenance.ts");
    for (const had of [false, true]) {
      const p = await accounts();
      const own = { model: "own", sandbox: { a: "own" } };
      if (had) put$(p.backup, SETTINGS, own);
      put$(p.first, SETTINGS, { model: "one", sandbox: { a: 1 }, env: { X: "1" } });
      if (had) await mirror.mirrorStack(p.stack, {});
      put$(p.first, SETTINGS, { model: "two", sandbox: { a: 2, b: 2 }, env: { X: "2" } });
      // The database goes away once the file is written.
      const upsert = provenance.mirrorProvenance.upsert;
      provenance.mirrorProvenance.upsert = async (row: any) => {
        if (get$(p.backup).model === "two") throw new Error("stopped");
        return upsert(row);
      };
      try {
        expect((await mirror.mirrorStack(p.stack, { only: [SETTINGS] })).warnings.some((w) => w.includes("stopped"))).toBe(true);
      } finally {
        provenance.mirrorProvenance.upsert = upsert;
      }
      expect(get$(p.backup).model).toBe("two");
      expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
      const done = await mirror.mirrorStack(p.stack, {});
      expect([had, done.replaced]).toEqual([had, undefined]);
      put$(p.first, SETTINGS, {});
      await mirror.mirrorStack(p.stack, {});
      const now = get$(p.backup);
      delete now.env;
      expect([had, now]).toEqual([had, had ? own : {}]);
    }
  });

  test("Restore right after it knows them too", async () => {
    const provenance = await import("./harness-mirror-provenance.ts");
    const p = await accounts();
    put$(p.backup, SETTINGS, { model: "own" });
    put$(p.first, SETTINGS, { model: "stack", theme: "stack" });
    const upsert = provenance.mirrorProvenance.upsert;
    provenance.mirrorProvenance.upsert = async (row: any) => {
      if (get$(p.backup).model === "stack") throw new Error("stopped");
      return upsert(row);
    };
    try {
      await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
    } finally {
      provenance.mirrorProvenance.upsert = upsert;
    }
    expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
    expect(get$(p.backup)).toEqual({ model: "own" });
  });

  test("an installed_plugins.json the mirror made is gone after Restore", async () => {
    const p = await accounts();
    put$(p.first, INSTALLED, installs(install(p.first, "notes")));
    await mirror.mirrorStack(p.stack, {});
    expect(existsSync(path.join(p.backup, INSTALLED))).toBe(true);
    await mirror.restoreMirror(p.id);
    expect(existsSync(path.join(p.backup, INSTALLED))).toBe(false);
  });
});

const CONFIG = "config.toml";
const toml = (root: string) => readFileSync(path.join(root, CONFIG), "utf8");
const inSafe = (p: Accounts) => ({ ...p.stack, mirrorMode: "safe" as const });

/** A copy whose `at`th write of a record fails, with every later one: what a program that ends there leaves. */
async function stoppedAt(p: Accounts, at: number): Promise<void> {
  const provenance = await import("./harness-mirror-provenance.ts");
  const { upsert, remove } = provenance.mirrorProvenance;
  let n = 0;
  const stop = () => {
    if (++n >= at) throw new Error("stopped");
  };
  provenance.mirrorProvenance.upsert = async (row) => (stop(), upsert(row));
  provenance.mirrorProvenance.remove = async (...a) => (stop(), remove(...a));
  try {
    expect((await mirror.mirrorStack(p.stack, {})).warnings.join()).toContain("stopped");
  } finally {
    Object.assign(provenance.mirrorProvenance, { upsert, remove });
  }
}

/** A copy that cannot write into the account's folder. */
async function unwritable(p: Accounts): Promise<void> {
  chmodSync(p.backup, 0o555);
  try {
    expect((await mirror.mirrorStack(p.stack, {})).warnings.join()).toContain("EACCES");
  } finally {
    chmodSync(p.backup, 0o755);
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("a saved original goes only when the backup has it back, or has said another value in its place", () => {
  for (const when of ["before", "after"]) {
    test(`the stack goes to safe mode, and the backup adds a member ${when} that`, async () => {
      const p = await accounts();
      put$(p.backup, SETTINGS, { statusLine: statusLine("own.sh") });
      put$(p.first, SETTINGS, { statusLine: statusLine("stack.sh") });
      await mirror.mirrorStack(p.stack, {});
      const add = () => put$(p.backup, SETTINGS, { statusLine: { ...get$(p.backup).statusLine, padding: 2 } });
      if (when === "before") add();
      await mirror.mirrorStack(inSafe(p), {});
      if (when === "after") add();
      for (let i = 0; i < 2; i++) await mirror.mirrorStack(inSafe(p), {});
      expect(get$(p.backup).statusLine).toEqual(statusLine("stack.sh", { padding: 2 }));
      expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual(statusLine("own.sh", { padding: 2 }));
      await mirror.mirrorStack(p.stack, {});
      expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual(statusLine("own.sh", { padding: 2 }));
      await mirror.restoreMirror(p.id);
      expect(get$(p.backup).statusLine).toEqual(statusLine("own.sh", { padding: 2 }));
    });
  }

  test("the address of a marketplace on the first account gains a token, so the entry is copied no more", async () => {
    const p = await accounts();
    const at = (root: string, url: string, extra: Json = {}) => ({ m: { ...market(root, extra).m, source: { source: "git", url } } });
    put$(p.backup, KNOWN, at(p.backup, "https://git.invalid/own"));
    put$(p.first, KNOWN, at(p.first, "https://git.invalid/stack"));
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, KNOWN, { m: { ...get$(p.backup, KNOWN).m, autoUpdate: true } });
    put$(p.first, KNOWN, at(p.first, "https://user:token@git.invalid/stack"));
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    expect(((await savedOf(p.id, KNOWN, "m")) as any)?.source?.url).toBe("https://git.invalid/own");
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup, KNOWN)).toEqual(at(p.backup, "https://git.invalid/own", { autoUpdate: true }));
  });

  test("another value of the backup's own in its place is said, once, and is what Restore leaves", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { hooks: { Stop: ["own"] }, statusLine: statusLine("own.sh") });
    put$(p.first, SETTINGS, { hooks: { Stop: ["stack"] }, statusLine: statusLine("stack.sh") });
    await mirror.mirrorStack(p.stack, {});
    await mirror.mirrorStack(inSafe(p), {});
    const later = { hooks: { Stop: ["later"] }, statusLine: statusLine("later.sh") };
    put$(p.backup, SETTINGS, later);
    const said = async () => (await mirror.mirrorStack(inSafe(p), {})).warnings.filter((w) => w.includes("in place of what was saved")).map((w) => /hooks|statusLine/.exec(w)?.[0]).sort();
    expect(await said()).toEqual(["hooks", "statusLine"]);
    expect(await said()).toEqual([]);
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual(later);
  });

  test("a status line's member is saved by a copy that could not write the file, and stays so in the next one", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { statusLine: statusLine("stack.sh") });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { statusLine: statusLine("stack.sh", { padding: 7 }) });
    put$(p.first, SETTINGS, {});
    await unwritable(p);
    expect((await mirror.mirrorStack(p.stack, {})).warnings.join()).toContain("it is saved");
    expect(await savedOf(p.id, SETTINGS, "statusLine")).toEqual({ padding: 7 });
    put$(p.first, SETTINGS, { statusLine: statusLine("next.sh") });
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup).statusLine).toEqual(statusLine("next.sh", { padding: 7 }));
  });

  test("so is a table of Codex under one the first account has", async () => {
    for (const fails of [unwritable, (p: Accounts) => stoppedAt(p, 1)]) {
      const p = await accounts("codex");
      const own = '[mcp_servers.x]\ncommand = "a"\n\n[mcp_servers.x.env]\nNAME = "own"\n';
      put(path.join(p.first, CONFIG), '[mcp_servers.x]\ncommand = "a"\n');
      put(path.join(p.backup, CONFIG), own);
      await fails(p);
      await mirror.mirrorStack(p.stack, {});
      expect(toml(p.backup)).not.toContain("own");
      expect(await savedOf(p.id, CONFIG, "mcp_servers.x.env")).toContain("own");
      await mirror.restoreMirror(p.id);
      expect(toml(p.backup)).toBe(own);
    }
  });

  test("a copy stopped before its records, then the backup changes another part, all of it, or takes it out", async () => {
    const first = { statusLine: statusLine("stack.sh"), hooks: { Stop: ["stack"] } };
    const own = { statusLine: statusLine("own.sh"), hooks: { Stop: ["own"] } };
    const cases: [edit: (now: any) => Json, back: Json][] = [
      [(now) => ({ ...now, statusLine: { ...now.statusLine, padding: 2 } }), { ...own, statusLine: statusLine("own.sh", { padding: 2 }) }],
      [(now) => ({ ...now, hooks: { Stop: ["later"] } }), { ...own, hooks: { Stop: ["later"] } }],
      [() => ({}), own],
    ];
    for (const [edit, back] of cases) {
      const p = await accounts();
      put$(p.backup, SETTINGS, own);
      put$(p.first, SETTINGS, first);
      await stoppedAt(p, 1);
      expect(get$(p.backup)).toEqual(first);
      put$(p.backup, SETTINGS, edit(first));
      await mirror.mirrorStack(p.stack, {});
      await mirror.restoreMirror(p.id);
      expect(get$(p.backup)).toEqual(back);
    }
  });

  test("a copy stopped before its records, then the first account deletes the file: the backup has its own back", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { model: "own" });
    put$(p.first, SETTINGS, { model: "stack", hooks: { Stop: [1] } });
    await stoppedAt(p, 1);
    rmSync(path.join(p.first, SETTINGS));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ model: "own" });
  });

  for (const how of ["a copy", "a copy stopped between two records"]) {
    test(`${how}, then the backup has an object where the stack's text is: what was in its own is still saved`, async () => {
      for (const next of ["stack", { pr: "next" }]) {
        const p = await accounts();
        put$(p.backup, SETTINGS, { attribution: { commit: "own" } });
        put$(p.first, SETTINGS, { attribution: "stack", model: "stack" });
        await (how === "a copy" ? mirror.mirrorStack(p.stack, {}) : stoppedAt(p, 2));
        expect(get$(p.backup).attribution).toBe("stack");
        put$(p.backup, SETTINGS, { attribution: { pr: "later" } });
        put$(p.first, SETTINGS, { attribution: next });
        await mirror.mirrorStack(p.stack, {});
        expect(await savedOf(p.id, SETTINGS, "attribution")).toEqual({ commit: "own", pr: "later" });
      }
    });
  }

  for (const c of [
    { what: "a status line's padding", rel: SETTINGS, key: "statusLine", of: (_root: string, i: number) => ({ statusLine: statusLine(`stack${i}`) }), own: { padding: 7 } },
    { what: "a marketplace's own switch", rel: KNOWN, key: "m", of: (root: string, i: number) => ({ m: { ...market(root).m, lastUpdated: String(i) } }), own: { autoUpdate: true } },
  ]) {
    for (const then of ["copy", "Restore"]) {
      test(`${c.what} waits for the stack's next entry, and a copy cannot write that: the next ${then} still has it`, async () => {
        const p = await accounts();
        const file = path.join(p.backup, c.rel);
        const entry = () => (JSON.parse(readFileSync(file, "utf8")) as Json)[c.key] as Json | undefined;
        put$(p.backup, SETTINGS, { model: "own" });
        put$(p.backup, KNOWN, { other: market(p.backup).m });
        put$(p.first, c.rel, c.of(p.first, 1));
        await mirror.mirrorStack(p.stack, {});
        put$(p.backup, c.rel, { ...(JSON.parse(readFileSync(file, "utf8")) as Json), [c.key]: { ...entry(), ...c.own } });
        put$(p.first, c.rel, {});
        await mirror.mirrorStack(p.stack, {});
        expect([entry(), await savedOf(p.id, c.rel, c.key)]).toEqual([undefined, c.own]);
        put$(p.first, c.rel, c.of(p.first, 2));
        chmodSync(path.dirname(file), 0o555);
        try {
          expect((await mirror.mirrorStack(p.stack, {})).warnings.join()).toContain("EACCES");
        } finally {
          chmodSync(path.dirname(file), 0o755);
        }
        if (then === "copy") {
          await mirror.mirrorStack(p.stack, {});
          expect(entry()).toMatchObject(c.own);
        } else {
          await mirror.restoreMirror(p.id);
          expect([entry(), await savedOf(p.id, c.rel, c.key)]).toEqual([undefined, c.own]);
        }
      });
    }
  }

  /** A copy that cannot write the saved originals. */
  async function storeClosed(p: Accounts): Promise<void> {
    const store = path.join(dataDir, "mirror-backups", p.id, "keys");
    chmodSync(store, 0o555);
    try {
      expect((await mirror.mirrorStack(p.stack, {})).warnings.join()).toContain("EACCES");
    } finally {
      chmodSync(store, 0o755);
    }
  }

  test("only a part of a saved original goes back, and that copy cannot write the file: all of it is still saved", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { attribution: { commit: "own", pr: "own" } });
    put$(p.first, SETTINGS, { attribution: { commit: "stack", pr: "stack" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { attribution: { commit: "stack" } });
    put$(p.first, SETTINGS, {});
    await unwritable(p);
    expect(await savedOf(p.id, SETTINGS, "attribution")).toEqual({ commit: "own", pr: "own" });
    await mirror.mirrorStack(p.stack, {});
    expect([get$(p.backup).attribution, await savedOf(p.id, SETTINGS, "attribution")]).toEqual([{ commit: "own" }, { pr: "own" }]);
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ attribution: { commit: "own", pr: "own" } });
  });

  test("a copy that would bring a waiting padding back cannot write the file, and the user sets a line of their own: the padding stays saved", async () => {
    for (const fails of [false, true]) {
      const p = await accounts();
      put$(p.first, SETTINGS, { statusLine: statusLine("one") });
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, { model: "own", statusLine: statusLine("one", { padding: 7 }) });
      put$(p.first, SETTINGS, {});
      await mirror.mirrorStack(p.stack, {});
      put$(p.first, SETTINGS, { statusLine: statusLine("two") });
      if (fails) await unwritable(p);
      put$(p.backup, SETTINGS, { model: "own", statusLine: statusLine("mine") });
      await mirror.mirrorStack(p.stack, {});
      expect([fails, await savedOf(p.id, SETTINGS, "statusLine")]).toEqual([fails, statusLine("mine", { padding: 7 })]);
    }
  });

  test("a copy that cannot write the file, then one that cannot write the store: the stack's command is not saved as the backup's own", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { statusLine: statusLine("one") });
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { statusLine: statusLine("two") });
    put$(p.backup, SETTINGS, { statusLine: statusLine("one", { padding: 7 }) });
    await unwritable(p);
    await storeClosed(p);
    await mirror.mirrorStack(p.stack, {});
    expect([get$(p.backup).statusLine, await savedOf(p.id, SETTINGS, "statusLine")]).toEqual([statusLine("two", { padding: 7 }), { padding: 7 }]);
  });

  test("Restore that cannot save what means nothing alone leaves it in the file, and can be done again", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { model: "own" });
    put$(p.first, SETTINGS, { statusLine: statusLine("stack") });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { model: "own", statusLine: statusLine("stack", { padding: 7 }) });
    const store = path.join(dataDir, "mirror-backups", p.id, "keys");
    mkdirSync(store, { recursive: true });
    chmodSync(store, 0o555);
    let result;
    try {
      result = await mirror.restoreMirror(p.id);
    } finally {
      chmodSync(store, 0o755);
    }
    expect(result.warnings.join()).toContain("EACCES");
    expect(get$(p.backup).statusLine).toEqual(statusLine("stack", { padding: 7 }));
    await mirror.restoreMirror(p.id);
    expect([get$(p.backup), await savedOf(p.id, SETTINGS, "statusLine")]).toEqual([{ model: "own" }, { padding: 7 }]);
  });

  test("a copy with nothing to write in the file, stopped before its records are whole: the stack's part is not called the backup's own", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { attribution: { commit: "one" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.backup, SETTINGS, { attribution: { commit: "one", pr: "own" } });
    // The copy's last write of the store fails.
    const provenance = await import("./harness-mirror-provenance.ts");
    const { upsert } = provenance.mirrorProvenance;
    const store = path.join(dataDir, "mirror-backups", p.id, "keys");
    provenance.mirrorProvenance.upsert = async (row) => (await upsert(row), chmodSync(store, 0o555));
    try {
      expect((await mirror.mirrorStack(p.stack, {})).warnings.join()).toContain("EACCES");
    } finally {
      provenance.mirrorProvenance.upsert = upsert;
      chmodSync(store, 0o755);
    }
    put$(p.first, SETTINGS, { attribution: { commit: "two" } });
    await mirror.mirrorStack(p.stack, {});
    expect([get$(p.backup).attribution, await savedOf(p.id, SETTINGS, "attribution")]).toEqual([{ commit: "two", pr: "own" }, { pr: "own" }]);
  });

  test("a copy with nothing to do writes nothing, also while something waits", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { attribution: { pr: "own" }, statusLine: { padding: 7 } });
    put$(p.first, SETTINGS, { attribution: { commit: "one" }, statusLine: statusLine("stack") });
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { attribution: { commit: "one" } });
    for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
    const store = path.join(dataDir, "mirror-backups", p.id, "keys");
    chmodSync(store, 0o555);
    try {
      expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
    } finally {
      chmodSync(store, 0o755);
    }
  });

  test("two copies stopped, one before the file and one after it: the value they were both about is the stack's", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { attribution: { commit: "own" } });
    put$(p.first, SETTINGS, { attribution: { pr: "one" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { attribution: { commit: "two", pr: "one" } });
    await unwritable(p);
    put$(p.backup, SETTINGS, { attribution: { commit: "own" } });
    // The first record is what the other one left.
    await stoppedAt(p, 2);
    expect(get$(p.backup).attribution).toEqual({ commit: "two", pr: "one" });
    await mirror.mirrorStack(p.stack, {});
    expect(await savedOf(p.id, SETTINGS, "attribution")).toEqual({ commit: "own" });
  });

  test("a copy that could not write a text over the stack's own object: no part of that is the backup's own", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { attribution: { commit: "one", pr: "one" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { attribution: "two" });
    await unwritable(p);
    put$(p.backup, SETTINGS, { attribution: { ...get$(p.backup).attribution, more: "added" } });
    await mirror.mirrorStack(p.stack, {});
    expect(await savedOf(p.id, SETTINGS, "attribution")).toEqual({ more: "added" });
  });

  test("the version of the plugin registry's layout that the stack replaced stays saved while the stack's is needed", async () => {
    const p = await accounts();
    const registry = (root: string, name: string, version?: number) => ({ ...(version ? { version } : {}), plugins: { [`${name}@m`]: [{ ...install(root, name), scope: "user" }] } });
    put$(p.backup, INSTALLED, registry(p.backup, "own", 1));
    put$(p.first, INSTALLED, registry(p.first, "notes", 2));
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, INSTALLED, registry(p.first, "notes"));
    await mirror.mirrorStack(p.stack, {});
    expect([get$(p.backup, INSTALLED).version, await savedOf(p.id, INSTALLED, "version")]).toEqual([2, 1]);
  });

  test("the preview of a copy names only what it would newly save", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { statusLine: statusLine("own.sh") });
    put$(p.first, SETTINGS, { statusLine: statusLine("stack.sh") });
    const saves = async (mirrorMode: "full" | "safe") =>
      (await mirror.previewMirror({ kind: "claude-code", members: p.stack.members.map((m) => m.harnessId), mirrorMode }, { stackId: p.stack.id })).plans[0]!.backups;
    expect(await saves("full")).toEqual([`${SETTINGS}:statusLine`]);
    await mirror.mirrorStack(p.stack, {});
    expect(await saves("safe")).toEqual([]);
  });

  test("a server switch a copy could not take out is still the backup's: once it is taken out by hand it stays out", async () => {
    const p = await accounts();
    const doc = (lists: Json) => ({ projects: { "/work/one": lists } });
    put$(p.backup, CLAUDE_JSON, doc({ disabledMcpServers: ["srv"] }));
    put$(p.first, CLAUDE_JSON, doc({ enabledMcpServers: ["srv"] }));
    await unwritable(p);
    put$(p.first, CLAUDE_JSON, doc({}));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, CLAUDE_JSON)).toEqual(doc({ disabledMcpServers: ["srv"] }));
    put$(p.backup, CLAUDE_JSON, doc({}));
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup, CLAUDE_JSON)).toEqual(doc({}));
  });

  test("the same, where the copy replaced one value of the stack's by the next: no part of either is the backup's own", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { attribution: { commit: "own" } });
    put$(p.first, SETTINGS, { attribution: { commit: "one", pr: "one" } });
    await mirror.mirrorStack(p.stack, {});
    put$(p.first, SETTINGS, { attribution: { commit: "two", pr: "two" } });
    await unwritable(p);
    put$(p.backup, SETTINGS, { attribution: { ...get$(p.backup).attribution, more: "added" } });
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    await mirror.mirrorStack(p.stack, {});
    expect(await savedOf(p.id, SETTINGS, "attribution")).toEqual({ commit: "own", more: "added" });
  });

  test("a text replaced by an object, or an object by a text, when the backup changes what is there", async () => {
    const cases: [own: unknown, stack: unknown, edit: unknown, back: unknown][] = [
      // The member stands where the text was: that is said.
      ["none", { commit: "stack" }, { commit: "stack", pr: "added" }, { pr: "added" }],
      ["none", { commit: "stack", pr: "stack" }, { commit: "stack" }, "none"],
      [{ commit: "own", pr: "own" }, "none", { commit: "later" }, { commit: "later", pr: "own" }],
    ];
    for (const [own, stack, edit, back] of cases) for (const copied of [true, false]) {
      const p = await accounts();
      put$(p.backup, SETTINGS, { attribution: own });
      put$(p.first, SETTINGS, { attribution: stack });
      await mirror.mirrorStack(p.stack, {});
      put$(p.backup, SETTINGS, { attribution: edit });
      const said = [];
      if (copied) {
        said.push(...(await mirror.mirrorStack(p.stack, {})).warnings);
        expect(await savedOf(p.id, SETTINGS, "attribution")).toEqual(back);
      }
      said.push(...(await mirror.restoreMirror(p.id)).warnings);
      expect(said.filter((w) => w.includes("in place of what was saved"))).toHaveLength(back === "none" ? 0 : 1);
      expect(get$(p.backup).attribution).toEqual(back);
    }
  });

  test("full, safe, and full again once the first account has deleted the file: what the stack wrote goes", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { theme: "own" });
    put$(p.first, SETTINGS, { hooks: { Stop: [1] } });
    for (const stack of [p.stack, inSafe(p)]) await mirror.mirrorStack(stack, {});
    rmSync(path.join(p.first, SETTINGS));
    await mirror.mirrorStack(inSafe(p), {});
    expect(get$(p.backup)).toEqual({ theme: "own", hooks: { Stop: [1] } });
    await mirror.mirrorStack(p.stack, {});
    expect(get$(p.backup)).toEqual({ theme: "own" });
  });

  test("full, safe and full again: what the stack wrote is still the stack's", async () => {
    const p = await accounts();
    put$(p.first, SETTINGS, { statusLine: statusLine("stack.sh"), hooks: { Stop: [1] } });
    for (const stack of [p.stack, inSafe(p), p.stack]) await mirror.mirrorStack(stack, {});
    put$(p.first, SETTINGS, { statusLine: statusLine("next.sh"), hooks: { Stop: [2] } });
    expect(await mirror.mirrorReplacements(p.stack)).toEqual([]);
    expect((await mirror.mirrorStack(p.stack, {})).replaced).toBeUndefined();
    expect(await savedOf(p.id, SETTINGS, "hooks")).toBeUndefined();
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({});
  });

  test("Restore with the file gone says that nothing was put back, and can be done again once there is one", async () => {
    for (const [kind, rel, own, stack] of [["claude-code", SETTINGS, '{"model":"own"}', '{"model":"stack"}'], ["codex", CONFIG, 'model = "own"\n', 'model = "stack"\n']] as const) {
      const p = await accounts(kind);
      put(path.join(p.backup, rel), own);
      put(path.join(p.first, rel), stack);
      await mirror.mirrorStack(p.stack, {});
      rmSync(path.join(p.backup, rel));
      const gone = await mirror.restoreMirror(p.id);
      expect(gone.warnings).toEqual([expect.stringContaining(`${rel}: `)]);
      expect(gone.warnings[0]).toContain("model");
      put(path.join(p.backup, rel), stack);
      await mirror.restoreMirror(p.id);
      expect(readFileSync(path.join(p.backup, rel), "utf8")).toBe(own);
    }
  });

  test("also where the copy had stopped before its first record: what it saved is said, and stays", async () => {
    const p = await accounts();
    put$(p.backup, SETTINGS, { model: "own" });
    put$(p.first, SETTINGS, { model: "stack" });
    await stoppedAt(p, 1);
    rmSync(path.join(p.backup, SETTINGS));
    expect((await mirror.restoreMirror(p.id)).warnings).toEqual([expect.stringContaining("model")]);
    expect(await savedOf(p.id, SETTINGS, "model")).toBe("own");
    put$(p.backup, SETTINGS, {});
    await mirror.restoreMirror(p.id);
    expect(get$(p.backup)).toEqual({ model: "own" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("Codex: one name is a key or a table, never both", () => {
  const cases: [what: string, own: string, stack: string, merged: Json][] = [
    ["an inline table, the first account's is a table", "tools = { view_image = true }\n", "[tools]\nweb_search = true\n", { tools: { web_search: true } }],
    ["a table, the first account's is inline", "[tools]\nview_image = true\n", "tools = { web_search = true }\n", { tools: { web_search: true } }],
    ["a dotted key, the first account's is a table", 'model = "own"\nfeatures.one = true\n', "[features]\ntwo = true\n", { model: "own", features: { two: true } }],
    ["a table, the first account's is a dotted key", "[features]\none = true\n", "features.two = true\n", { features: { two: true } }],
    ["an inline table, the first account has a table in it", "tools = { a = { b = 1 } }\n", "[tools.a]\nc = 1\n", { tools: { a: { c: 1 } } }],
    ["a table in a table, the first account's is a dotted key there", "[tools.a]\nb = 1\n", "[tools]\na.c = 1\n", { tools: { a: { c: 1 } } }],
    ["a table with a key that is a table of the first account's", "[tools]\na = { b = 1 }\n", "[tools.a]\nc = 1\n", { tools: { a: { c: 1 } } }],
    ["a table the first account spells another way", '[mcp_servers."x"]\ncommand = "own"\n', '[mcp_servers.x]\ncommand = "stack"\n', { mcp_servers: { x: { command: "stack" } } }],
    ["a table the first account spells another way, with other keys in it", '[tools."a"]\nb = 1\n', "[tools.a]\nc = 1\n", { tools: { a: { c: 1 } } }],
    ["an inline table, the first account's is a dotted key", "tools = { view_image = true }\n", "tools.web_search = true\n", { tools: { web_search: true } }],
    ["a key the first account spells another way", '"model" = "own"\n', 'model = "stack"\n', { model: "stack" }],
  ];
  for (const [what, own, stack, merged] of cases) {
    test(what, async () => {
      const p = await accounts("codex");
      put(path.join(p.backup, CONFIG), own);
      put(path.join(p.first, CONFIG), stack);
      for (let i = 0; i < 2; i++) {
        await mirror.mirrorStack(p.stack, {});
        expect(readToml(toml(p.backup))).toEqual(merged);
      }
      put(path.join(p.first, CONFIG), 'approval_policy = "never"\n');
      await mirror.mirrorStack(p.stack, {});
      expect(readToml(toml(p.backup))).toEqual({ approval_policy: "never", ...readToml(own) });
      put(path.join(p.first, CONFIG), stack);
      await mirror.mirrorStack(p.stack, {});
      expect((await mirror.restoreMirror(p.id)).warnings).toEqual([]);
      expect(toml(p.backup)).toBe(own);
    });
  }

  test("the first account writes its own table inline, and back", async () => {
    const p = await accounts("codex");
    for (const text of ["[tools]\nweb_search = true\n", "tools = { web_search = true }\n", "tools.web_search = true\n", "[tools]\nweb_search = false\n"]) {
      put(path.join(p.first, CONFIG), text);
      for (let i = 0; i < 2; i++) expect((await mirror.mirrorStack(p.stack, {})).warnings).toEqual([]);
      expect(toml(p.backup)).toBe(text);
    }
    expect((await backups.readKeyBackups(p.id, CONFIG))).toEqual({});
  });

  test("a table with the backup's own sign-in in it is not given up for a key of the first account's: that is left out, and said", async () => {
    for (const [own, stack] of [
      ['[profiles.work]\nmodel_provider = "own"\n', 'profiles.work.model = "stack"\n'],
      ['profiles.work = { model_provider = "own" }\n', '[profiles.work]\nmodel = "stack"\n'],
    ] as const) {
      const p = await accounts("codex");
      put(path.join(p.backup, CONFIG), own);
      put(path.join(p.first, CONFIG), `approval_policy = "never"\n\n${stack}`.replace(/\n\nprofiles/, "\nprofiles"));
      const { warnings } = await mirror.mirrorStack(p.stack, {});
      expect(readToml(toml(p.backup))).toEqual({ approval_policy: "never", ...readToml(own) });
      expect(warnings.some((w) => w.includes("profiles.work") && w.includes("was not copied"))).toBe(true);
    }
  });

  test("the backup's comments stay, whatever happens to the table or key before or below them", async () => {
    const p = await accounts("codex");
    const own = [
      "# my file", "", 'model = "own"', "", "# about the tools", "[tools]", "web_search = false", "", "# about my server", "# [mcp_servers.old]", '# command = "old"', "",
      "[mcp_servers.notes]", 'command = "own"', "", "# at the end", "",
    ].join("\n");
    put(path.join(p.backup, CONFIG), own);
    for (const stack of ['[tools]\nweb_search = true\n', 'model = "stack"\n\n# of the stack\n[mcp_servers.notes]\ncommand = "stack"\n\n[tui]\na = 1\n', '[tui]\na = 1\n']) {
      put(path.join(p.first, CONFIG), stack);
      for (let i = 0; i < 2; i++) await mirror.mirrorStack(p.stack, {});
      const now = toml(p.backup);
      for (const line of own.split("\n").filter((l) => l.startsWith("#"))) expect([stack, now.split(line).length - 1]).toEqual([stack, 1]);
      expect(now).not.toContain("# of the stack");
    }
    await mirror.restoreMirror(p.id);
    const lines = (text: string) => text.split("\n").filter(Boolean).sort();
    expect(lines(toml(p.backup))).toEqual(lines(own));
    expect(toml(p.backup)).toContain("# about the tools\n[tools]\n");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("with a second owner in it", () => {
  test("an undo gives each backup its own value back, and only its own", async () => {
    const p = await accounts("claude-code", 2);
    const [one, two] = p.others as [(typeof p.others)[0], (typeof p.others)[0]];
    put$(one.root, SETTINGS, { model: "one" });
    put$(two.root, SETTINGS, { model: "two" });
    put$(p.first, SETTINGS, { model: "stack" });
    const { replaced } = await mirror.mirrorStack(p.stack, {});
    expect(replaced?.map((r) => r.harnessId)).toEqual([one.id, two.id]);
    for (const list of [replaced!, [...replaced!].reverse()]) {
      const before = await mirror.mirrorStack(p.stack, {});
      await mirror.mirrorStack(p.stack, { giveBack: [...list, ...(before.replaced ?? [])] });
      expect([get$(one.root), get$(two.root)]).toEqual([{ model: "one" }, { model: "two" }]);
    }
  });

  test("a copy of the settings brings the records of the plugins they switch on, and leaves the backup's own record of another one", async () => {
    const p = await accounts();
    const doc = (root: string, versions: [string, string]) => ({ version: 2, plugins: { "notes@m": [install(root, "notes", {}, versions[0])], "other@m": [install(root, "other", {}, versions[1])] } });
    put$(p.first, KNOWN, { ...market(p.first), n: { ...market(p.first).m, source: { source: "github", repo: "owner/n" } } });
    put$(p.backup, KNOWN, { n: { ...market(p.backup).m, source: { source: "github", repo: "own/n" } } });
    put$(p.first, INSTALLED, doc(p.first, ["2.0.0", "2.0.0"]));
    const own = { "other@m": [install(p.backup, "other", {}, "1.0.0")] };
    put$(p.backup, INSTALLED, { version: 2, plugins: own });
    put$(p.first, SETTINGS, { enabledPlugins: { "notes@m": true } });
    expect(await mirror.mirrorReplacements(p.stack, { only: [SETTINGS] })).toEqual([]);
    const done = await mirror.mirrorStack(p.stack, { only: [SETTINGS] });
    expect(done.replaced).toBeUndefined();
    expect(get$(p.backup, INSTALLED).plugins).toEqual({ ...own, "notes@m": [install(p.backup, "notes", {}, "2.0.0")] });
    expect([get$(p.backup, KNOWN).n.source.repo, get$(p.backup, KNOWN).m.source.repo]).toEqual(["own/n", "owner/m"]);
  });
});
