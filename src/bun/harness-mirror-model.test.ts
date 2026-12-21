/**
 * The stack mirror against a model of its one rule (docs/architecture/harness-stacks.md): a value the backup's user set is never
 * lost, replaced or handed back changed without the answer saying so, and a value of the stack's is never the backup's own.
 *
 * Random histories of copies, edits on either side, undos, removals and Restores run on real files, and after each step the files,
 * the saved originals, the question before the copy, its answer and the preview must be what the model says. The model knows no
 * object tree: an entry is a flat list of named parts, each with the value in the file, the one the mirror wrote and the one saved.
 *
 * Deterministic: seeds are fixed. A failure prints its seed and the shortest history that still shows it. For a longer run:
 * `MIRROR_MODEL_RUNS=5000 MIRROR_MODEL_SEED=100000 bun test src/bun/harness-mirror-model.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// POSIX-only, as harness-mirror.test.ts.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
/** Every folder this file makes is in here, and goes with it. */
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-mirror-model-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;

type Json = Record<string, any>;
type Kind = "claude-code" | "codex";

let dbm: typeof import("./db.ts");
let mirror: typeof import("./harness-mirror.ts");
let stacks: typeof import("./harness-stacks.ts");
let backups: typeof import("./harness-mirror-backup.ts");
let rows: typeof import("./harness-mirror-provenance.ts").mirrorProvenance;
let restoreHarnesses: (() => void) | undefined;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  dbm = await import("./db.ts");
  mirror = await import("./harness-mirror.ts");
  stacks = await import("./harness-stacks.ts");
  backups = await import("./harness-mirror-backup.ts");
  rows = (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
});
afterAll(() => {
  restoreHarnesses?.();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

// ---- the files ---------------------------------------------------------------

const SETTINGS = "settings.json";
const CLAUDE_JSON = ".claude.json";
const INSTALLED = "plugins/installed_plugins.json";
const KNOWN = "plugins/known_marketplaces.json";
const TOML = "config.toml";
const CLAUDE_FILES = [INSTALLED, KNOWN, SETTINGS, CLAUDE_JSON];

const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Json)[k])}`).join(",")}}`
      : JSON.stringify(v) ?? "null";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

interface Part {
  name: string;
  /** Where the value is in the file; of the part an entry needs, where the members in `fields` are. */
  at: string[];
  fields?: string[];
  /** Of an install record: what it is an install of. */
  install?: { scope: string; projectPath?: string };
  make(tag: string, who: Who, side: Side): unknown;
}
interface Entry {
  rel: string;
  key: string;
  parts: Part[];
  /** The part without which none of the others can be in the file. */
  needs?: string;
  /** Set for an entry whose members survive each other: an earlier version did not say which of them it wrote. */
  merged?: true;
  /** Of a marketplace, the plugins that come from it; safe mode does not copy `commands`. */
  plugins?: string[];
  commands?: true;
}
type Who = "F" | 0 | 1;

const whole = (rel: string, key: string, at: string[], make: (tag: string) => unknown, extra: Partial<Entry> = {}): Entry =>
  ({ rel, key, parts: [{ name: "", at, make }], ...extra });
const text = (tag: string) => tag;
const list = (tag: string) => [tag];

/** A payload folder with a file in it. Its content is the same everywhere, so a copy never replaces a file of the backup's. */
const folderOf = (record: unknown): string | undefined => (record as Json | undefined)?.installPath ?? (record as Json | undefined)?.installLocation;
const payload = (folder: string) => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "payload.txt"), "payload");
  return folder;
};
const install = (plugin: string, scope: string, projectPath?: string): Part => ({
  name: `${scope} ${projectPath ?? ""}`, at: ["plugins", plugin], install: { scope, projectPath },
  make: (tag, who, side) => {
    const [name, marketplace] = plugin.split("@") as [string, string];
    // A repository of the backup's own often uses the very files the stack brought.
    const used = who === "F" || projectPath === undefined ? undefined : (side.read(INSTALLED).plugins?.[plugin] as Json[] | undefined)?.find((r) => r.scope === "user")?.installPath;
    const installPath = used ?? payload(path.join(side.root, "plugins", "cache", marketplace, name, tag));
    return { scope, ...(projectPath === undefined ? {} : { projectPath }), installPath, version: tag, lastUpdated: tag };
  },
});
const marketplace = (name: string, plugins: string[]): Entry => ({
  rel: KNOWN, key: name, needs: "address", merged: true, plugins,
  parts: [
    {
      name: "address", at: [name], fields: ["source", "installLocation", "lastUpdated"],
      make: (tag, who, side) => ({
        source: { source: "github", repo: `owner/${tag}` }, lastUpdated: tag,
        installLocation: payload(path.join(side.root, "plugins", "marketplaces", who === "F" ? name : `own-${name}`)),
      }),
    },
    { name: "autoUpdate", at: [name, "autoUpdate"], make: text },
  ],
});

const CLAUDE_ENTRIES: Entry[] = [
  { rel: INSTALLED, key: "plugins.notes@m", merged: true, parts: [install("notes@m", "user"), install("notes@m", "project", "/stack"), install("notes@m", "project", "/own")] },
  { rel: INSTALLED, key: "plugins.other@m", merged: true, parts: [install("other@m", "user"), install("other@m", "local", "/own")] },
  marketplace("m", ["plugins.notes@m", "plugins.other@m"]),
  marketplace("n", []),
  whole(SETTINGS, "model", ["model"], text),
  whole(SETTINGS, "permissions", ["permissions"], (tag) => ({ allow: [tag] }), { commands: true }),
  whole(SETTINGS, "hooks", ["hooks"], (tag) => ({ Stop: [{ hooks: [{ type: "command", command: tag }] }] }), { commands: true }),
  whole(SETTINGS, "env.ONE", ["env", "ONE"], text),
  whole(SETTINGS, "env.TWO", ["env", "TWO"], text),
  whole(SETTINGS, "skillOverrides.deploy", ["skillOverrides", "deploy"], text),
  whole(SETTINGS, "enabledPlugins.tool@builtin", ["enabledPlugins", "tool@builtin"], list),
  {
    rel: SETTINGS, key: "statusLine", needs: "command", merged: true, commands: true,
    parts: [
      { name: "command", at: ["statusLine"], fields: ["type", "command"], make: (tag) => ({ type: "command", command: tag }) },
      { name: "padding", at: ["statusLine", "padding"], make: text },
      { name: "refresh", at: ["statusLine", "refreshInterval"], make: text },
    ],
  },
  { rel: SETTINGS, key: "attribution", merged: true, parts: [{ name: "commit", at: ["attribution", "commit"], make: text }, { name: "pr", at: ["attribution", "pr"], make: text }] },
  { rel: SETTINGS, key: "autoMode", merged: true, parts: [{ name: "allow", at: ["autoMode", "allow"], make: list }, { name: "environment", at: ["autoMode", "environment"], make: list }] },
  {
    rel: SETTINGS, key: "sandbox", merged: true, parts: [
      { name: "enabled", at: ["sandbox", "enabled"], make: text },
      { name: "domains", at: ["sandbox", "network", "allowedDomains"], make: list },
      { name: "port", at: ["sandbox", "network", "httpProxyPort"], make: text },
      { name: "ripgrep", at: ["sandbox", "ripgrep"], make: (tag) => ({ command: "rg", args: [tag] }) },
    ],
  },
  {
    rel: SETTINGS, key: "pluginConfigs", merged: true, parts: [
      { name: "a.k", at: ["pluginConfigs", "a@m", "options", "k"], make: text },
      { name: "a.j", at: ["pluginConfigs", "a@m", "options", "j"], make: text },
      { name: "b.k", at: ["pluginConfigs", "b@m", "options", "k"], make: text },
    ],
  },
  { rel: SETTINGS, key: "someLaterSetting", merged: true, parts: [{ name: "x", at: ["someLaterSetting", "x"], make: text }, { name: "deep", at: ["someLaterSetting", "deep", "er"], make: list }] },
  whole(CLAUDE_JSON, "mcpServers.docs", ["mcpServers", "docs"], (tag) => ({ command: tag })),
  whole(CLAUDE_JSON, "projects./r.mcpServers.docs", ["projects", "/r", "mcpServers", "docs"], (tag) => ({ command: tag })),
];
const CODEX_ENTRIES: Entry[] = [
  whole(TOML, "model", ["model"], text),
  whole(TOML, "approval_policy", ["approval_policy"], text),
  whole(TOML, "mcp_servers.docs", ["mcp_servers", "docs"], (tag) => ({ command: tag })),
  whole(TOML, "mcp_servers.notes", ["mcp_servers", "notes"], (tag) => ({ command: tag, args: ["-v"] })),
  whole(TOML, "features", ["features"], (tag) => ({ flag: tag })),
];
const entriesOf = (kind: Kind) => (kind === "codex" ? CODEX_ENTRIES : CLAUDE_ENTRIES);

/** One account's folder. */
class Side {
  constructor(readonly id: string, readonly root: string) {}
  private file(rel: string) {
    return path.join(this.root, rel);
  }
  text(rel: string): string | null {
    return existsSync(this.file(rel)) ? readFileSync(this.file(rel), "utf8") : null;
  }
  read(rel: string): Json {
    const now = this.text(rel);
    return now === null ? {} : rel === TOML ? (Bun.TOML.parse(now) as Json) : JSON.parse(now);
  }
  put(rel: string, now: string | null): void {
    if (now === null) return rmSync(this.file(rel), { force: true });
    mkdirSync(path.dirname(this.file(rel)), { recursive: true });
    writeFileSync(this.file(rel), now);
  }
  write(rel: string, doc: Json): void {
    if (rel !== TOML) return this.put(rel, JSON.stringify(rel === INSTALLED ? { version: 2, ...doc } : doc));
    const line = ([k, v]: [string, unknown]) => `${k} = ${JSON.stringify(v)}`;
    const top = Object.entries(doc).filter(([, v]) => !isObject(v)).map(line);
    const table = (name: string, t: Json) => [`[${name}]`, ...Object.entries(t).map(line)].join("\n");
    const tables = Object.entries(doc).filter(([, v]) => isObject(v)).flatMap(([k, v]) => (k === "mcp_servers" ? Object.entries(v as Json).map(([n, t]) => table(`${k}.${n}`, t as Json)) : [table(k, v as Json)]));
    this.put(rel, `${[top.join("\n"), ...tables].filter(Boolean).join("\n\n")}\n`);
  }
}

// ---- the model ---------------------------------------------------------------

/** A part's value as text, its account's folder written as `~`: `v` without the times Claude refreshes, `raw` with them. */
type Values = Map<string, { v: string; raw: string }>;

const withoutTimes = (v: unknown): unknown => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "lastUpdated").map(([k, x]) => [k, withoutTimes(x)])) : v);
const valueOf = (v: unknown, root: string) => {
  const short = JSON.parse(JSON.stringify(v).replaceAll(root, "~"));
  return { v: canon(withoutTimes(short)), raw: canon(short) };
};
const getAt = (doc: unknown, at: readonly string[]): unknown => at.reduce<unknown>((o, name) => (isObject(o) && Object.hasOwn(o, name) ? o[name] : undefined), doc);

function partOf(part: Part, doc: Json): unknown {
  const there = getAt(doc, part.at);
  if (part.install) return (Array.isArray(there) ? there : []).find((r: Json) => r.scope === part.install!.scope && r.projectPath === part.install!.projectPath);
  if (!part.fields) return there;
  const members = Object.entries(isObject(there) ? there : {}).filter(([name]) => part.fields!.includes(name));
  return members.length > 0 ? Object.fromEntries(members) : undefined;
}
function valuesOf(entry: Entry, doc: Json, root: string): Values {
  const out: Values = new Map();
  for (const part of entry.parts) {
    const value = partOf(part, doc);
    if (value !== undefined) out.set(part.name, valueOf(value, root));
  }
  return out;
}
/** `doc` with `value` (undefined: without it) as the part, and no empty object left behind. */
function putPart(part: Part, doc: Json, value: unknown): void {
  const [last, ...above] = [...part.at].reverse() as [string, ...string[]];
  let into = doc;
  for (const name of above.reverse()) into = into[name] = isObject(into[name]) ? into[name] : {};
  if (part.install) {
    const others = ((into[last] ?? []) as Json[]).filter((r) => r.scope !== part.install!.scope || r.projectPath !== part.install!.projectPath);
    into[last] = value === undefined ? others : [...others, value];
  } else if (part.fields) {
    const others = Object.fromEntries(Object.entries((into[last] ?? {}) as Json).filter(([name]) => !part.fields!.includes(name)));
    into[last] = { ...others, ...(value as Json | undefined) };
  } else if (value === undefined) delete into[last];
  else into[last] = value;
  const prune = (o: Json) => {
    for (const [name, v] of Object.entries(o)) {
      if (isObject(v)) prune(v);
      if (typeof v === "object" && v !== null && Object.keys(v).length === 0) delete o[name];
    }
  };
  prune(doc);
}

const same = (a: Values, b: Values, by: "v" | "raw" = "v") => a.size === b.size && [...a].every(([name, x]) => b.get(name)?.[by] === x[by]);
const over = (a: Values, b: Values): Values => new Map([...b, ...a]);
const notIn = (a: Values, b: Values): Values => new Map([...a].filter(([name]) => !b.has(name)));

/**
 * What is on record of one entry of one backup: `none`; `live`, the mirror writes it; `out`, the mirror took out what could not stand
 * alone; `saved`, only an original for Restore is left. `wrote` null: an earlier version's record, which has only the whole (`held`).
 */
interface Record_ {
  row: "none" | "live" | "out" | "saved";
  saved: Values;
  wrote: Values | null;
  held?: Values;
}
const NONE: Record_ = { row: "none", saved: new Map(), wrote: new Map() };
const ended = (rest: Values): Record_ => (rest.size > 0 ? { row: "saved", saved: rest, wrote: new Map() } : NONE);

/** What in an entry is the backup's own: `value` stays in the file where the stack has nothing, `original` is what must be saved. */
interface Own {
  value: Values;
  original: Values;
  live: boolean;
  /** An earlier version's record, and either of two values may be the backup's own. */
  unsure: "no" | "kept" | "over";
}
function ownOf(entry: Entry, rec: Record_, now: Values, theirs: Values): Own {
  if (rec.row === "none" || rec.row === "saved" || (rec.row === "out" && now.size > 0)) return { value: now, original: over(now, rec.saved), live: false, unsure: "no" };
  if (rec.row === "out") return { value: rec.saved, original: rec.saved, live: true, unsure: "no" };
  const own: Own = { value: new Map(), original: new Map(), live: true, unsure: "no" };
  const is = (name: string, x: { v: string; raw: string } | undefined) => {
    if (x) for (const to of [own.value, own.original]) to.set(name, x);
  };
  for (const { name } of entry.parts) {
    const [n, o, t] = [now.get(name), rec.saved.get(name), theirs.get(name)];
    if (rec.wrote) {
      const w = rec.wrote.get(name);
      if (!n) {
        // Gone by hand: of the stack's, what it replaced is still saved. Its own is taken out, and nothing is saved of it.
        if (o && o.v !== w?.v) own.original.set(name, o);
      } else is(name, n.v === w?.v ? o : n);
      continue;
    }
    if (!n) {
      // The whole is gone, and it was not the backup's own: the record of the whole says so much.
      if (o && (t || (now.size === 0 && !same(rec.held!, rec.saved)))) own.original.set(name, o);
    } else if (n.v === o?.v || n.v === t?.v) is(name, o);
    else {
      // That version's hash is of the times too: a record that Claude refreshed since is not known for its writing.
      const untouched = same(now, rec.held!, "raw");
      const onlyTheStacks = name === entry.needs || (entry.rel === INSTALLED && now.size === 1);
      if (untouched && (onlyTheStacks || (t && (o || entry.rel === INSTALLED)))) is(name, o);
      else {
        is(name, n);
        if (own.unsure !== "over") own.unsure = o && !t ? "over" : "kept";
      }
    }
  }
  return own;
}
const stands = (entry: Entry, values: Values) => !entry.needs || values.has(entry.needs);

interface Step {
  next: Values;
  rec: Record_;
  /** Own parts that another value replaces: the question before the copy names the entry. */
  lost?: boolean;
  /** What the answer says was replaced, for an undo. */
  replaced?: string[];
  /** The answer says that what is left of it is saved, and not in the file. */
  setAside?: boolean;
}

function copied(entry: Entry, rec: Record_, now: Values, theirs: Values, back: string[] | undefined, needed: (own: Own) => boolean): Step {
  const asIs: Step = { next: now, rec };
  if (theirs.size > 0 && !stands(entry, theirs)) return asIs;
  const own = ownOf(entry, rec, now, theirs);
  if (theirs.size > 0) {
    const next = over(theirs, own.value);
    if (back) {
      for (const name of back) if (rec.saved.has(name)) next.set(name, rec.saved.get(name)!);
      if (same(next, rec.saved)) return { next, rec: NONE };
    }
    const mine = [...own.value.keys()].filter((name) => now.get(name)?.v === own.value.get(name)!.v);
    const lost = mine.filter((name) => next.get(name)!.v !== now.get(name)!.v);
    const equal = mine.filter((name) => !lost.includes(name) && theirs.has(name) && own.unsure === "no" && rec.wrote && rec.wrote.get(name)?.v !== now.get(name)!.v);
    const steady = rec.row === "live" && rec.wrote !== null && same(next, rec.wrote) && same(now, next, "raw") && same(own.original, rec.saved);
    const replaced = steady ? [] : [...lost, ...equal];
    return { next, rec: { row: "live", saved: own.original, wrote: next }, lost: lost.length > 0, ...(replaced.length > 0 ? { replaced } : {}) };
  }
  if (rec.row === "none" || rec.row === "saved") return asIs;
  if (own.live && rec.row === "out") return asIs;
  if (!own.live || now.size === 0) return { next: now, rec: ended(notIn(own.original, now)) };
  const stay = own.value.size > 0 && stands(entry, own.value);
  if (now.size > 0 && !stay && needed(own)) {
    const left = over(own.value, new Map([...now].filter(([name]) => name === entry.needs)));
    return { next: left, rec: ended(notIn(own.original, left)) };
  }
  if (stay) return { next: own.value, rec: own.unsure === "over" ? { row: "saved", saved: rec.saved, wrote: new Map() } : ended(notIn(own.original, own.value)) };
  if (own.value.size === 0) return { next: new Map(), rec: ended(own.original) };
  return { next: new Map(), rec: { row: "out", saved: own.original, wrote: new Map() }, setAside: true };
}

function restored(entry: Entry, rec: Record_, now: Values, theirs: Values, needed: boolean): Step {
  if (rec.row === "none") return { next: now, rec };
  const own = ownOf(entry, rec, now, theirs);
  const back = own.original;
  // Edited since: it stays, and so does the record.
  if (now.size > 0 && same(back, now)) return { next: now, rec: own.unsure === "no" && same(back, rec.saved) ? NONE : rec };
  if (now.size > 0 && needed && !(back.size > 0 && stands(entry, back))) return { next: over(back, new Map([...now].filter(([name]) => name === entry.needs))), rec: NONE };
  if (back.size > 0 && !stands(entry, back)) return { next: new Map(), rec: { row: "out", saved: back, wrote: new Map() } };
  return { next: back, rec: NONE };
}

// ---- histories ---------------------------------------------------------------

type Op =
  | { op: "set"; who: Who; entry: number; part: number; like?: Who; clean?: boolean }
  | { op: "drop"; who: Who; entry: number; part?: number; clean?: boolean }
  | { op: "refresh"; who: 0 | 1 }
  | { op: "copy"; only?: string[]; swap?: 0 | 1 }
  | { op: "undo" }
  | { op: "restore"; who: 0 | 1 };
interface History {
  kind: Kind;
  safe: boolean;
  backups: 1 | 2;
  /** The number of a state the released version left ({@link RELEASED}), of one backup. */
  released?: number;
  ops: Op[];
}

/** mulberry32: the same numbers for a seed on every machine. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function historyOf(seed: number): History {
  const r = random(seed);
  const chance = (p: number) => r() < p;
  const pick = <T,>(from: readonly T[]): T => from[Math.floor(r() * from.length)]!;
  const kind: Kind = chance(0.12) ? "codex" : "claude-code";
  const released = kind === "claude-code" && chance(0.35) ? Math.floor(r() * RELEASED.length) : undefined;
  const count = released === undefined && chance(0.3) ? 2 : 1;
  const entries = entriesOf(kind);
  // A few entries per history, so that the steps meet, and more often those that have more to go wrong.
  const weighted = entries.flatMap((e, i) => Array.from({ length: e.needs || e.rel === INSTALLED ? 4 : e.parts.length > 1 ? 2 : 1 }, () => i));
  const near = Array.from({ length: 2 }, () => pick(weighted));
  const ops: Op[] = [];
  const edit = () => {
    const who: Who = chance(0.5) ? "F" : count === 2 && chance(0.5) ? 1 : 0;
    const entry = chance(0.9) ? pick(near) : Math.floor(r() * entries.length);
    const part = Math.floor(r() * entries[entry]!.parts.length);
    if (chance(0.06)) ops.push({ op: "refresh", who: who === 1 ? 1 : 0 });
    else if (chance(0.35)) ops.push({ op: "drop", who, entry, ...(chance(0.6) ? { part } : {}), ...(chance(0.6) ? { clean: true } : {}) });
    else ops.push({ op: "set", who, entry, part, ...(chance(0.15) ? { like: who === "F" ? 0 : "F" } : {}), ...(chance(0.6) ? { clean: true } : {}) });
  };
  const copy = () => {
    const only = kind === "codex" || chance(0.5) ? undefined : pick([[SETTINGS], [CLAUDE_JSON], [INSTALLED, KNOWN], [KNOWN]]);
    ops.push({ op: "copy", ...(only ? { only } : chance(0.4) ? { swap: count === 2 && chance(0.5) ? 1 : 0 } : {}) });
  };
  if (kind === "claude-code" && chance(0.3)) {
    // Something of the backup's own on top of an entry the first account then drops, with other steps in between.
    const entry = pick([...entries.keys()].filter((i) => entries[i]!.needs));
    const { rel, plugins, parts } = entries[entry]!;
    const plugin = entries.findIndex((e) => e.key === plugins?.[0]);
    const own: Op = plugin >= 0 && chance(0.7) ? { op: "set", who: 0, entry: plugin, part: 0 } : { op: "set", who: 0, entry, part: 1 + Math.floor(r() * (parts.length - 1)) };
    const all: Op = { op: "copy", ...(chance(0.3) ? { only: rel === KNOWN ? [INSTALLED, KNOWN] : [rel] } : {}) };
    for (const op of [{ op: "set", who: "F", entry, part: 0 }, all, own, all, { op: "drop", who: "F", entry }, all, { op: "set", who: "F", entry, part: 0 }, all] as Op[]) {
      if (op === all && chance(0.2)) continue;
      ops.push(op);
      if (chance(0.15)) edit();
    }
  }
  for (let i = 0; i < 3; i++) edit();
  for (let i = 0; i < 6; i++) {
    for (let n = Math.floor(r() * 3); n > 0; n--) edit();
    if (chance(0.18)) ops.push({ op: "undo" });
    else if (chance(0.1)) ops.push({ op: "restore", who: count === 2 && chance(0.5) ? 1 : 0 });
    else copy();
  }
  ops.push({ op: "restore", who: 0 });
  return { kind, safe: kind === "claude-code" && released === undefined && chance(0.15), backups: count, ...(released === undefined ? {} : { released }), ops };
}

/** A state the released version (1.3.0) left: both accounts' files, its records and the originals it saved. Frozen: never made again. */
interface Released {
  first: Record<string, Json>;
  backup: Record<string, Json>;
  folders: { first: string[]; backup: string[] };
  /** `of`: the value the record's hash is of; `valueHash` where that value names no folder. */
  rows: { path: string; key: string; of: unknown; valueHash?: string; preexisted: boolean }[];
  files: string[];
  saved: Record<string, Json>;
}
const RELEASED: Released[] = JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures", "harness-mirror", "released-states.json"), "utf8"));
const named = <T,>(value: T, root: string): T => JSON.parse(JSON.stringify(value).replaceAll("~/", `${root}/`));

const hits = new Map<string, number>();
const hit = (what: string) => void hits.set(what, (hits.get(what) ?? 0) + 1);

let seq = 0;

/** What the running history is doing, for one that stands still. */
let doing = "";

/** Runs a history. Returns what went wrong first, or null. One that stands still (a lock taken twice) went wrong, too. */
async function run(h: History): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const still = new Promise<string>((resolve) => void (timer = setTimeout(() => resolve(`stands still at ${doing}`), 10_000)));
  // Bun 1.3.10 now and then leaves the result of one file call lying until the next one ends, and here nothing else makes one.
  const next = setInterval(() => void lstat(tmpdir()), 100);
  try {
    return await Promise.race([steps(h), still]);
  } finally {
    clearTimeout(timer);
    clearInterval(next);
  }
}

async function steps(h: History): Promise<string | null> {
  doing = "its accounts";
  const n = ++seq;
  const homes: string[] = [];
  const account = (name: string) => {
    const home = mkdtempSync(path.join(ROOT, `agetor-model-${name}-`));
    homes.push(home);
    const id = `mirror-model-${name}-${n}`;
    dbm.harnesses.insert({ id, kind: h.kind, label: id, home, env: {} } as never);
    const root = h.kind === "codex" ? path.join(home, ".codex") : home;
    mkdirSync(root, { recursive: true });
    return new Side(id, root);
  };
  const first = account("first");
  const sides = Array.from({ length: h.backups }, (_, i) => account(`backup${i}`));
  const stack = await stacks.harnessStacks.create({ label: `model-${n}`, kind: h.kind, members: [first.id, ...sides.map((s) => s.id)], mirrorMode: h.safe ? "safe" : "full" });
  const entries = entriesOf(h.kind);
  const files = h.kind === "codex" ? [TOML] : CLAUDE_FILES;
  const id = (entry: Entry) => `${entry.rel}:${entry.key}`;
  const recs = sides.map(() => new Map<string, Record_>(entries.map((e) => [id(e), NONE])));
  const values = (side: Side, entry: Entry) => valuesOf(entry, side.read(entry.rel), side.root);
  let tags = 0;
  /** The first account before the last copy, and what that copy replaced: what an undo puts back. */
  let last: { files: (string | null)[]; replaced: Awaited<ReturnType<typeof mirror.mirrorStack>>["replaced"]; parts: Map<string, string[]>[]; saved: Map<string, Values>[] } | null = null;

  if (h.released !== undefined) {
    const state = RELEASED[h.released]!;
    const backup = sides[0]!;
    for (const [side, docs, folders] of [[first, state.first, state.folders.first], [backup, state.backup, state.folders.backup]] as const) {
      for (const folder of folders) payload(path.join(side.root, folder));
      for (const [rel, doc] of Object.entries(docs)) side.put(rel, JSON.stringify(named(doc, side.root)));
    }
    const base = { harnessId: backup.id, stackId: stack.id, srcMtimeMs: null, srcSize: null, updatedAt: 1 };
    for (const rel of state.files) await rows.upsert({ ...base, scope: "file", path: rel, key: "", valueHash: sha256("payload"), preexisted: false, backupRef: null });
    for (const [rel, saved] of Object.entries(state.saved)) await backups.writeKeyBackups(backup.id, rel, named(saved, backup.root));
    for (const row of state.rows) {
      const valueHash = sha256(canon(named(row.of, backup.root)));
      if (row.valueHash !== undefined && row.valueHash !== valueHash) return `the fixture's record of ${row.key} is not of its value`;
      await rows.upsert({ ...base, scope: "key", path: row.path, key: row.key, valueHash, preexisted: row.preexisted, backupRef: row.preexisted ? backups.keyBackupRef(backup.id, row.path) : null });
      const entry = entries.find((e) => e.rel === row.path && e.key === row.key);
      if (!entry) continue;
      const docOf = (value: unknown): Json => {
        const doc: Json = {};
        const at = entry.rel === INSTALLED ? entry.parts[0]!.at : entry.needs ? entry.parts[0]!.at : entry.parts.length === 1 ? entry.parts[0]!.at : [entry.key];
        putPart({ name: "", at, make: text }, doc, value);
        return doc;
      };
      const held = valuesOf(entry, docOf(row.of), "~");
      const saved = row.preexisted && state.saved[row.path]?.[row.key] !== undefined ? valuesOf(entry, docOf(state.saved[row.path]![row.key]), "~") : new Map();
      recs[0]!.set(id(entry), { row: "live", saved, wrote: entry.merged ? null : held, held });
    }
  }

  /** The files and the saved originals of backup `i` are what the model has. */
  const check = async (i: number, expected: Map<string, Values>): Promise<string | null> => {
    const side = sides[i]!;
    for (const rel of files) {
      const doc = side.read(rel);
      const store = await backups.readKeyBackups(side.id, rel);
      for (const entry of entries.filter((e) => e.rel === rel)) {
        const now = valuesOf(entry, doc, side.root);
        const want = expected.get(id(entry))!;
        if (!same(now, want)) return `${id(entry)} is ${show(now)}, not ${show(want)}`;
        const saved = store[entry.key] === undefined ? new Map() : savedValues(entry, store[entry.key], side.root);
        if (!same(saved, recs[i]!.get(id(entry))!.saved)) return `${id(entry)} has ${show(saved)} saved, not ${show(recs[i]!.get(id(entry))!.saved)}`;
        // Nothing but the known parts may be in it.
        const rest = structuredClone(doc);
        for (const e of entries.filter((x) => x.rel === rel)) for (const part of e.parts) putPart(part, rest, undefined);
        delete rest.version;
        if (Object.keys(rest).length > 0) return `${rel} also has ${canon(rest)}`;
      }
    }
    for (const entry of entries.filter((e) => e.rel === INSTALLED || e.rel === KNOWN)) {
      for (const part of entry.parts) {
        const folder = folderOf(partOf(part, side.read(entry.rel)));
        if (folder !== undefined && !existsSync(path.join(folder, "payload.txt"))) return `${id(entry)} names a folder whose files are gone: ${folder.replace(side.root, "~")}`;
      }
    }
    return null;
  };

  const apply = (op: Extract<Op, { op: "set" | "drop" }>): void => {
    const side = op.who === "F" ? first : sides[op.who]!;
    const entry = entries[op.entry]!;
    const doc = side.read(entry.rel);
    const parts = op.op === "drop" && op.part === undefined ? entry.parts : [entry.parts[op.part!]!];
    for (const part of parts) {
      const folder = folderOf(partOf(part, doc));
      if (op.op === "drop") {
        // Nobody takes an address out of a record and leaves the rest.
        const all = entry.rel === KNOWN && part.name === entry.needs ? entry.parts : [part];
        for (const p of all) putPart(p, doc, undefined);
      } else {
        const other = op.like === undefined || entry.rel === KNOWN || entry.rel === INSTALLED ? undefined : partOf(part, (op.like === "F" ? first : sides[op.like]!).read(entry.rel));
        putPart(part, doc, other ?? part.make(`${op.who === "F" ? "F" : `B${op.who}x`}${++tags}`, op.who, side));
      }
      if (op.who === "F" && op.clean && folder !== undefined && !JSON.stringify(doc).includes(folder)) rmSync(folder, { recursive: true, force: true });
    }
    side.write(entry.rel, doc);
  };

  const copy = async (op: { only?: string[]; swap?: 0 | 1 }, undoing: typeof last): Promise<string | null> => {
    const before = files.map((rel) => first.text(rel));
    const targets = sides.map((_, i) => i).filter((i) => op.swap === undefined || op.swap === i);
    const giveBack = h.kind === "codex" ? undefined : undoing?.replaced;
    const opts = { ...(op.only ? { only: op.only } : {}), ...(giveBack ? { giveBack } : {}) };
    const steps = sides.map((side, i) => {
      const out = new Map<string, Step>();
      for (const entry of entries) {
        const now = values(side, entry);
        const rec = recs[i]!.get(id(entry))!;
        if ((op.only && !op.only.includes(entry.rel)) || (h.safe && entry.commands)) {
          out.set(id(entry), { next: now, rec });
          continue;
        }
        const theirs = values(first, entry);
        // An undo is of the extensions manager, which is Claude's.
        const undo = h.kind === "codex" ? undefined : undoing?.parts[i]!.get(id(entry));
        const back = undo && rec.row === "live" && rec.wrote !== null && same(now, rec.wrote) && same(rec.saved, undoing!.saved[i]!.get(id(entry))!, "raw") ? undo : undefined;
        const needed = () => (entry.plugins ?? []).some((key) => {
          const plugin = entries.find((e) => e.key === key)!;
          const [there, after] = [values(first, plugin), out.get(id(plugin))!];
          const own = ownOf(plugin, after.rec, after.next, there).value;
          return after.next.size > 0 && own.size > 0 && !same(own, there);
        });
        const step = copied(entry, rec, now, theirs, back, needed);
        out.set(id(entry), step);
        if (step.setAside) hit("set aside");
        if (back) hit("given back");
        if (rec.wrote === null && step.rec !== rec) hit("earlier version");
        if (theirs.size > 0 && rec.row === "out" && step.rec.row === "live") hit("back with the next one");
        if (entry.plugins && theirs.size === 0 && step.next.size > 0 && rec.row === "live" && !step.next.get(entry.needs!)?.v.includes("B")) hit("needed marketplace");
      }
      return out;
    });
    const at = (i: number, key: (s: Step) => unknown) => [...steps[i]!].filter(([, s]) => key(s)).map(([name]) => name).sort();

    if (h.kind === "claude-code") {
      const found = await mirror.mirrorReplacements(stack, opts);
      for (const i of targets) {
        const asked = found.filter((f) => f.harnessId === sides[i]!.id).map((f) => `${f.file}:${f.key}`).sort();
        if (canon(asked) !== canon(at(i, (s) => s.lost))) return `backup ${i}: asks about ${asked.join()}, not about ${at(i, (s) => s.lost).join()}`;
        if (asked.length > 0) hit("asked");
      }
      if (!op.only && !giveBack) {
        const { plans } = await mirror.previewMirror({ kind: h.kind, members: [first.id, ...sides.map((s) => s.id)], mirrorMode: h.safe ? "safe" : "full" }, { stackId: stack.id });
        for (const i of targets) {
          const changes = new Set(entries.filter((e) => !same(values(sides[i]!, e), steps[i]!.get(id(e))!.next)).map(id));
          const said = plans.find((p) => p.harnessId === sides[i]!.id)!.keys.map((k) => `${k.file}:${k.key}`);
          const wrong = [...[...changes].filter((x) => !said.includes(x)), ...said.filter((x) => !changes.has(x) && !x.startsWith("plugins/"))];
          if (wrong.length > 0) return `backup ${i}: the preview differs from the copy about ${wrong.join()}`;
        }
      }
    }
    const done = op.swap === undefined ? await mirror.mirrorStack(stack, opts) : await mirror.mirrorForSwap(stack, sides[op.swap]!.id);
    if (h.kind === "claude-code" && done.warnings.some((w) => w.includes("could not be read") || w.includes("mirror failed"))) return `the copy failed: ${done.warnings.join()}`;
    for (const i of targets) {
      for (const [name, step] of steps[i]!) recs[i]!.set(name, step.rec);
      const wrong = await check(i, new Map([...steps[i]!].map(([name, s]) => [name, s.next])));
      if (wrong) return `backup ${i}: ${wrong}`;
      const mine = <T extends { harnessId: string }>(all: T[] | undefined) => (all ?? []).filter((x) => x.harnessId === sides[i]!.id);
      // The version of the plugin registry's layout is no entry of the model.
      const replaced = mine(done.replaced).map((r) => `${r.file}:${r.key}`).filter((name) => name !== `${INSTALLED}:version`).sort();
      if (!giveBack && canon(replaced) !== canon(at(i, (s) => s.replaced))) return `backup ${i}: says it replaced ${replaced.join()}, not ${at(i, (s) => s.replaced).join()}`;
      const aside = mine(done.fates).filter((f) => f.fate === "saved").map((f) => f.rel).sort();
      if (canon(aside) !== canon(at(i, (s) => s.setAside))) return `backup ${i}: says ${aside.join()} is saved, not ${at(i, (s) => s.setAside).join()}`;
    }
    last = {
      files: before, replaced: done.replaced,
      parts: steps.map((s, i) => new Map([...s].filter(([, x]) => x.replaced && targets.includes(i)).map(([name, x]) => [name, x.replaced!]))),
      saved: steps.map((s) => new Map([...s].map(([name, x]) => [name, x.rec.saved]))),
    };
    if (giveBack) return null;

    // The same copy again has nothing to ask, to say or to write.
    const state = async () => canon([
      sides.map((s) => files.map((rel) => s.text(rel))),
      await Promise.all(sides.flatMap((s) => files.map((rel) => backups.readKeyBackups(s.id, rel)))),
      await Promise.all(sides.map(async (s) => (await rows.list(s.id)).map((r) => ({ ...r, updatedAt: 0 })))),
    ]);
    const was = await state();
    if (h.kind === "claude-code" && op.swap === undefined) {
      const asked = await mirror.mirrorReplacements(stack, opts);
      if (asked.length > 0) return `asks again about ${asked.map((f) => f.key).join()}`;
    }
    const again = op.swap === undefined ? await mirror.mirrorStack(stack, opts) : await mirror.mirrorForSwap(stack, sides[op.swap]!.id);
    if (again.replaced || (await state()) !== was) return `the same copy again changes something (${(again.replaced ?? []).map((r) => r.key).join()})\n${was}\n${await state()}`;
    return null;
  };

  const step = async (op: Op): Promise<string | null> => {
    if (op.op === "set" || op.op === "drop") {
      apply(op);
      return null;
    }
    if (op.op === "refresh") {
      const doc = sides[op.who]?.read(KNOWN) ?? {};
      for (const market of Object.values(doc)) if (market.source) market.lastUpdated = `seen ${++tags}`;
      if (Object.keys(doc).length > 0) sides[op.who]!.write(KNOWN, doc);
      return null;
    }
    if (op.op === "copy") return copy(op, null);
    if (op.op === "undo") {
      if (!last) return null;
      files.forEach((rel, i) => first.put(rel, last!.files[i]!));
      for (const rel of [INSTALLED, KNOWN]) {
        for (const entry of entries.filter((e) => e.rel === rel)) for (const part of entry.parts) {
          const folder = folderOf(partOf(part, first.read(rel)));
          if (folder !== undefined) payload(folder);
        }
      }
      return copy({}, last);
    }
    const side = sides[op.who]!;
    const after = new Map<string, Values>();
    for (const entry of entries) {
      const needed = (entry.plugins ?? []).some((key) => after.get(`${INSTALLED}:${key}`)!.size > 0);
      const done = restored(entry, recs[op.who]!.get(id(entry))!, values(side, entry), values(first, entry), needed);
      recs[op.who]!.set(id(entry), done.rec);
      after.set(id(entry), done.next);
    }
    hit("restored");
    last = null;
    await mirror.restoreMirror(side.id);
    const wrong = await check(op.who, after);
    return wrong && `backup ${op.who} after Restore: ${wrong}`;
  };

  try {
    for (const [i, op] of h.ops.entries()) {
      doing = `step ${i + 1}, ${JSON.stringify(op)}`;
      const wrong = await step(op);
      if (wrong) return `step ${i + 1}, ${JSON.stringify(op)}: ${wrong}`;
    }
    return null;
  } catch (err) {
    return `threw ${err instanceof Error ? err.stack : String(err)}`;
  } finally {
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  }
}

const show = (values: Values) => `{${[...values].map(([name, x]) => `${name || "value"}: ${x.v}`).join(", ")}}`;

/** A saved original as the parts of its entry. A Codex one is the text of its lines. */
function savedValues(entry: Entry, saved: unknown, root: string): Values {
  if (entry.rel === TOML) return valuesOf(entry, Bun.TOML.parse(String(saved)) as Json, root);
  const doc: Json = {};
  const at = entry.parts.length > 1 && entry.rel === SETTINGS ? [entry.key] : entry.parts[0]!.at;
  putPart({ name: "", at, make: text }, doc, saved);
  return valuesOf(entry, doc, root);
}

/** The shortest history, by taking out one step at a time, that still goes wrong. */
async function shortest(h: History, wrong: string): Promise<{ h: History; wrong: string }> {
  for (let again = true; again;) {
    again = false;
    for (let i = h.ops.length - 1; i >= 0; i--) {
      const shorter = { ...h, ops: h.ops.filter((_, j) => j !== i) };
      const still = await run(shorter);
      if (still) [h, wrong, again] = [shorter, still, true];
    }
  }
  return { h, wrong };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("the stack mirror against its model", () => {
  const RUNS = Number(process.env.MIRROR_MODEL_RUNS ?? 120);
  const SEED = Number(process.env.MIRROR_MODEL_SEED ?? 1);

  test(`${RUNS} histories`, async () => {
    for (let seed = SEED; seed < SEED + RUNS; seed++) {
      const h = historyOf(seed);
      const wrong = await run(h);
      if (wrong === null) continue;
      const least = await shortest(h, wrong);
      const entries = entriesOf(least.h.kind);
      const names = least.h.ops.map((op) => JSON.stringify("entry" in op ? { ...op, entry: `${entries[op.entry]!.rel}:${entries[op.entry]!.key}` } : op));
      throw new Error(`seed ${seed}: ${least.wrong}\n${JSON.stringify({ ...least.h, ops: undefined })}\n${names.join("\n")}`);
    }
    // The histories reach what this is for.
    if (SEED === 1 && RUNS >= 120) for (const what of ["asked", "given back", "set aside", "back with the next one", "needed marketplace", "earlier version", "restored"]) {
      expect([what, (hits.get(what) ?? 0) > 0]).toEqual([what, true]);
    }
  }, RUNS * 1000);
});
