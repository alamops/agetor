/**
 * The stack mirror against its plain promise (docs/architecture/harness-stacks.md, "Whose a part is"), told without any of its rules:
 * every value an account's user set and did not change is in the account's file, or saved for Restore, or an answer named it; and
 * nothing that is saved, or called the account's own, is a value only another account ever had.
 *
 * Each value a user sets holds a word nobody else writes (`B12q`: account B, the 12th value), so whose it is can be read off it.
 * Histories mix edits on every account with copies, Restores, switches between full and safe mode, another first account, values
 * that change their kind (a text, a list, an object, null), copies and Restores that fail or stop at one of their writes, and for
 * Codex inline tables, dotted keys, tables in tables and comments. harness-mirror-model.test.ts has the exact result of each step.
 *
 * Deterministic: seeds are fixed. A failure prints its seed and the shortest history that still shows it. For a longer run:
 * `MIRROR_MODEL_RUNS=2000 MIRROR_MODEL_SEED=100000 bun test src/bun/harness-mirror-promise.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// POSIX-only, as harness-mirror.test.ts.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
/** Every folder this file makes is in here, and goes with it. */
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-mirror-promise-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;

type Json = Record<string, any>;
type Kind = "claude-code" | "codex";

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

// ---- values and where they are ------------------------------------------------

const SETTINGS = "settings.json";
const CLAUDE_JSON = ".claude.json";
const TOML = "config.toml";
const FILES: Record<Kind, string[]> = { "claude-code": [SETTINGS, CLAUDE_JSON], codex: [TOML] };
const LETTERS = "ABC";

const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Json)[k])}`).join(",")}}`
      : JSON.stringify(v) ?? "nothing";
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (doc: unknown, where: readonly string[]): unknown => where.reduce<unknown>((o, k) => (isObject(o) && Object.hasOwn(o, k) ? o[k] : undefined), doc);
const wordsOf = (v: unknown): string[] => [...(JSON.stringify(v) ?? "").matchAll(/[ABC]\d+q/g)].map((m) => m[0]);

/** Where a value is: in a JSON file the file and the names down to it; in Codex's the key or `[table]` it was written as. */
type Place = string[];

/** The entry of a place, as the mirror names it, and the names from there on. */
function entryOf(place: Place): { key: string; rest: string[] } {
  const [rel, a, b, ...more] = place as [string, string, ...string[]];
  if (rel === TOML) return { key: a.replace(/^\[+|\]+$/g, ""), rest: [] };
  if (a === "projects") return { key: place.slice(1).join("."), rest: [] };
  if (a === "env" || a === "mcpServers") return { key: `${a}.${b}`, rest: more };
  return { key: a, rest: place.slice(2) };
}
const names = (key: string) => (key.replace(/^\[+|\]+$/g, "").match(/"[^"]*"|[^."]+/g) ?? []).map((name) => name.trim().replaceAll('"', ""));
const sameEntry = (a: Place, b: Place) => a[0] === b[0] && names(entryOf(a).key).join("\n") === names(entryOf(b).key).join("\n");

/** Places near each other, so that the steps of a history meet. */
const CLAUDE_PLACES: Place[][] = [
  [["autoMode", "allow"], ["autoMode", "environment"]],
  [["attribution"], ["attribution", "commit"], ["attribution", "pr"]],
  [["voice", "keys", "talk"], ["voice", "keys", "hold"], ["voice", "rate"], ["voice", "keys", "deep", "er"]],
  [["voice"], ["voice", "keys"], ["voice", "keys", "talk"], ["voice", "rate"]],
  [["a.b", "c.d", "e"], ["a.b", "c.d", "f"], ["a.b", "g"]],
  [["x.y"], ["env", "ONE"], ["env", "A.B"]],
  [["pluginConfigs", "p@m", "options", "k"], ["pluginConfigs", "p@m", "options", "__proto__"], ["pluginConfigs", "q@m", "options", "k"]],
  [["statusLine", "command"], ["statusLine", "padding"], ["statusLine", "refreshInterval"]],
  [["permissions"], ["hooks"], ["statusLine", "command"]],
  [["constructor", "x"], ["toString"]],
].map((family) => family.map((place) => [SETTINGS, ...place])).concat([
  [["mcpServers", "s"], ["mcpServers", "t.u"], ["projects", "/r.mcpServers.x", "mcpServers", "s"]].map((place) => [CLAUDE_JSON, ...place]),
]);
const CODEX_PLACES: Place[][] = [
  ["[mcp_servers.x]", "[mcp_servers.x.env]", "mcp_servers.x", '[mcp_servers."x"]'],
  ["[features]", "features.flag", "features", "model"],
  ["[tui]", "[tui.theme]", "tui", "approval_policy"],
  ['[mcp_servers."y z"]', "[[hooks.Stop]]", "model", '"model"'],
  ["[profiles.work]", "profiles.work.model", "[shell_environment_policy]", "approval_policy"],
].map((family) => family.map((key) => [TOML, key]));
/** What safe mode copies nothing of. */
const COMMANDS = ["statusLine", "permissions", "hooks"];

/** The value a user writes there, holding `word`. `null` and `{}` hold none. */
function valueAt(place: Place, shape: string, word: string): unknown {
  const last = place.at(-1);
  if (place[0] === CLAUDE_JSON) return { command: word };
  if (place[1] === "env" || last === "command") return word;
  if (last === "permissions") return { allow: [word] };
  if (last === "hooks") return { Stop: [{ hooks: [{ type: "command", command: word }] }] };
  return shape === "list" ? [word] : shape === "deep" ? [{ k: word, z: null }] : shape === "null" ? null : shape === "empty" ? {} : word;
}

// ---- Codex's file --------------------------------------------------------------

interface Block {
  header: string;
  lines: string[];
}
/** The file as its tables, each with the comment line right above it. */
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [{ header: "", lines: [] }];
  for (const line of text.split("\n")) {
    const header = /^(\[\[?[^\]]+\]\]?)$/.exec(line)?.[1];
    if (header === undefined) {
      blocks.at(-1)!.lines.push(line);
      continue;
    }
    const above = blocks.at(-1)!.lines;
    blocks.push({ header, lines: [...(above.at(-1)?.startsWith("# ") ? [above.pop()!] : []), line] });
  }
  return blocks;
}
const textOf = (blocks: Block[]) => `${blocks.map((b) => b.lines.join("\n").trim()).filter(Boolean).join("\n\n")}\n`;

/** The file as Codex reads it: refused also where one name is a key and a table, or there twice, which Bun's parser lets pass. */
function readToml(text: string): Json {
  const seen: { path: string[]; table: string[]; header: boolean }[] = [];
  for (const { header, lines } of blocksOf(text)) {
    const table = names(header);
    if (header) seen.push({ path: table, table: [], header: true });
    for (const line of lines) {
      const key = /^([^#=[]+)=/.exec(line)?.[1];
      if (key !== undefined) seen.push({ path: [...table, ...names(key)], table, header: false });
    }
  }
  const starts = (a: string[], b: string[]) => b.every((name, i) => a[i] === name);
  for (const [i, a] of seen.entries()) for (const [j, b] of seen.entries()) {
    const clash = i === j || a.header && !b.header ? false
      : a.header ? i < j && a.path.join("\n") === b.path.join("\n")
        : b.header ? b.path.length > a.table.length && (starts(a.path, b.path) || starts(b.path, a.path)) : starts(a.path, b.path);
    if (clash) throw new Error(`${a.path.join(".")} and ${b.path.join(".")} are one name`);
  }
  return Bun.TOML.parse(text) as Json;
}

/** Codex's file with the key or table at `place` set to a value holding `word`, or without it; null where Codex would refuse that. */
function tomlEdit(text: string, place: Place, shape: string | null, word: string): string | null {
  const key = place[1]!;
  const table = key.startsWith("[");
  let blocks = blocksOf(text);
  const top = blocks[0]!;
  if (table) blocks = blocks.filter((b) => b.header !== key);
  else top.lines = top.lines.filter((l) => !l.startsWith(`${key} =`));
  if (shape !== null && table) {
    const body = shape === "deep" && key === "[mcp_servers.x]" ? [`command = "${word}"`, `env = { A = "${word}" }`] : shape === "list" ? [`args = ["-v", "${word}"]`] : [`flag = "${word}"`];
    blocks.push({ header: key, lines: [`# on ${word.toLowerCase()}`, key, ...body] });
  } else if (shape !== null) {
    const holds = ["tui", "mcp_servers.x", "features"].includes(key);
    top.lines.push(`${key} = ${holds ? `{ flag = "${word}" }` : shape === "list" ? `["${word}"]` : `"${word}"`}`);
  }
  const next = textOf(blocks);
  try {
    readToml(next);
  } catch {
    return null;
  }
  return next;
}

// ---- one account ----------------------------------------------------------------

/** A value the account's user set, and has not changed since. */
interface Mine {
  place: Place;
  value: unknown;
  /** The user took away what the mirror had put there, or set something above or below it: it need not come back by a copy. */
  aside?: boolean;
}

class Account {
  mine: Mine[] = [];
  constructor(readonly kind: Kind, readonly id: string, readonly root: string, readonly letter: string) {}

  text(rel: string): string {
    const file = path.join(this.root, rel);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  docs(): Json {
    return Object.fromEntries(FILES[this.kind].map((rel) => [rel, this.kind === "codex" ? this.text(rel) : JSON.parse(this.text(rel) || "{}")]));
  }
  async saved(): Promise<Json> {
    const all: Json = {};
    for (const rel of FILES[this.kind]) {
      // What the mirror keeps beside the originals, under names in brackets, is hashes.
      all[rel] = Object.fromEntries(Object.entries(await backups.readKeyBackups(this.id, rel)).filter(([key]) => !key.startsWith("(the parts") && !key.startsWith("(what the")));
    }
    return all;
  }
  /** Words in `v` that no user of this account wrote. */
  foreign(v: unknown): string[] {
    return wordsOf(v).filter((word) => word[0] !== this.letter);
  }
  has(docs: Json, { place, value }: Mine): boolean {
    if (this.kind === "codex") return docs[TOML].includes(wordsOf(value)[0]!);
    const there = at(docs, place);
    // An empty object is there when there is one, whatever the stack put in.
    return canon(value) === "{}" ? isObject(there) : canon(there) === canon(value);
  }
  keeps(saved: Json, { place, value }: Mine): boolean {
    const { key, rest } = entryOf(place);
    if (this.kind === "codex") return wordsOf(saved).includes(wordsOf(value)[0]!);
    const there = Object.hasOwn(saved[place[0]!], key) ? at(saved[place[0]!][key], rest) : undefined;
    return canon(value) === "{}" || canon(there) === canon(value);
  }

  /** One edit of its user. A `shape` of null takes the value away. */
  edit(place: Place, shape: string | null, n: number): void {
    const word = `${this.letter}${n}q`;
    const rel = place[0]!;
    const before = this.docs();
    let value: unknown = shape === null ? undefined : valueAt(place, shape, word);
    if (this.kind === "codex") {
      value = word;
      const next = tomlEdit(before[TOML], place, shape, word);
      if (next === null || next === before[TOML]) return;
      this.write(rel, next);
    } else {
      const doc = structuredClone(before[rel]);
      const command = place[1] === "statusLine";
      // Nobody leaves a status line without its command.
      if (command && place[2] !== "command" && !doc.statusLine?.command) return;
      if (shape === null && at(doc, place.slice(1)) === undefined) return;
      if (command && place[2] === "command" && shape === null) delete doc.statusLine;
      else if (shape === null) drop(doc, place.slice(1));
      else put(doc, place.slice(1), value);
      if (command && doc.statusLine) doc.statusLine.type = "command";
      if (canon(doc) === canon(before[rel])) return;
      this.write(rel, JSON.stringify(doc));
    }
    const now = this.docs();
    const under = (m: Mine) => (this.kind === "codex" ? sameEntry(m.place, place) : place.every((name, i) => m.place[i] === name || (place[1] === "statusLine" && i > 1 && shape === null && place[2] === "command")));
    /** An object the edit put where the mirror had another kind of value: what was saved of it does not come back into it by a copy. */
    const turned = this.kind === "codex" ? 0 : place.findIndex((_, i) => i > 1 && at(before, place.slice(0, i)) !== undefined && !isObject(at(before, place.slice(0, i))));
    const above = (m: Mine) => this.kind !== "codex" && m.place.length < place.length && m.place.every((name, i) => place[i] === name);
    this.mine = this.mine
      // What the user wrote over, or took out, is theirs no more. What the mirror had put there instead may still go back.
      .filter((m) => !(this.has(before, m) && !this.has(now, m)) && !(shape !== null && under(m)))
      .map((m) => (under(m) || above(m) || (turned > 0 && place.slice(0, turned).every((name, i) => m.place[i] === name)) ? { ...m, aside: true } : m));
    // An object emptied is no value of its own.
    if (shape !== null && !(canon(value) === "{}" && isObject(at(before, place)))) this.mine.push({ place, value });
  }
  /** Its user deletes the whole file. */
  delete(rel: string): void {
    const before = this.docs();
    rmSync(path.join(this.root, rel), { force: true });
    this.mine = this.mine.filter((m) => m.place[0] !== rel || !this.has(before, m)).map((m) => (m.place[0] === rel ? { ...m, aside: true } : m));
  }
  write(rel: string, text: string): void {
    mkdirSync(this.root, { recursive: true });
    writeFileSync(path.join(this.root, rel), text);
  }
}

function put(doc: Json, where: string[], value: unknown): void {
  const define = (o: Json, name: string, v: unknown) => Object.defineProperty(o, name, { value: v, enumerable: true, configurable: true, writable: true });
  let into = doc;
  for (const name of where.slice(0, -1)) {
    if (!Object.hasOwn(into, name) || !isObject(into[name])) define(into, name, {});
    into = into[name];
  }
  define(into, where.at(-1)!, value);
}
function drop(doc: Json, where: string[]): void {
  delete (at(doc, where.slice(0, -1)) as Json)[where.at(-1)!];
  // No empty object is left behind.
  for (let n = where.length - 1; n > 0; n--) {
    const there = at(doc, where.slice(0, n));
    if (!isObject(there) || Object.keys(there).length > 0) return;
    delete (at(doc, where.slice(0, n - 1)) as Json)[where[n - 1]!];
  }
}

// ---- histories -------------------------------------------------------------------

/** Where a copy or a Restore fails: it cannot write the account's files, or the saved originals, or its `record`th record; there and
 *  no further (`stops`), as when the program ends, or only there. */
type Fault = { files: true } | { saved: true } | { record: number; stops: boolean };
type Op =
  | { op: "set"; who: number; place: Place; shape: string }
  | { op: "drop"; who: number; place: Place }
  | { op: "delete"; who: number; rel: string }
  | { op: "mode"; safe: boolean }
  | { op: "first"; who: number }
  /** `keep`: the copy after a change of the extensions manager (`keepOwn`, design B): it replaces nothing of an account's own. */
  | { op: "copy"; only?: string; keep?: boolean; fault?: Fault }
  | { op: "restore"; who: number; fault?: Fault };
interface History {
  kind: Kind;
  accounts: number;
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
  const kind: Kind = chance(0.35) ? "codex" : "claude-code";
  const accounts = kind === "claude-code" && chance(0.4) ? 3 : 2;
  const all = kind === "codex" ? CODEX_PLACES : CLAUDE_PLACES;
  const near = [pick(all), pick(all)];
  const faulty = chance(0.5);
  const ops: Op[] = [];
  const edit = () => {
    const place = pick(pick(near));
    const who = Math.floor(r() * accounts);
    if (!chance(0.3)) ops.push({ op: "set", who, place, shape: pick(["text", "text", "list", "deep", "null", "empty"]) });
    else ops.push({ op: "drop", who, place: kind === "codex" || chance(0.7) ? place : place.slice(0, Math.max(2, place.length - 1)) });
  };
  const fault = (): { fault?: Fault } =>
    !faulty || chance(0.6) ? {} : { fault: chance(0.25) ? { files: true } : chance(0.1) ? { saved: true } : { record: 1 + Math.floor(r() * 5), stops: chance(0.6) } };
  for (let i = 0; i < 4; i++) edit();
  for (let i = 0; i < 7; i++) {
    for (let n = Math.floor(r() * 3); n > 0; n--) edit();
    if (chance(0.04)) ops.push({ op: "delete", who: Math.floor(r() * accounts), rel: pick(FILES[kind]) });
    if (chance(0.15)) ops.push({ op: "mode", safe: chance(0.6) });
    if (chance(0.08)) ops.push({ op: "first", who: Math.floor(r() * accounts) });
    if (chance(0.15)) ops.push({ op: "restore", who: Math.floor(r() * accounts), ...fault() });
    else ops.push({
      op: "copy",
      ...(kind === "claude-code" && chance(0.3) ? { only: pick(FILES[kind]) } : {}),
      ...(kind === "claude-code" && chance(0.3) ? { keep: true } : {}),
      ...fault(),
    });
  }
  return { kind, accounts, ops };
}

/** Runs `work` with the fault in it. */
async function withFault<T>(fault: Fault | undefined, targets: Account[], work: () => Promise<T>): Promise<T | null> {
  if (!fault) return work();
  const closed: string[] = [];
  const close = (folder: string) => {
    if (!existsSync(folder) || closed.includes(folder)) return;
    chmodSync(folder, 0o555);
    closed.push(folder);
  };
  const files = () => targets.forEach((t) => close(t.root));
  const saved = () => targets.forEach((t) => close(path.join(dataDir, "mirror-backups", t.id, "keys")));
  const { upsert, remove } = rows;
  let n = 0;
  const record = () => {
    if (!("record" in fault) || ++n < fault.record || (!fault.stops && n > fault.record)) return;
    if (fault.stops) {
      files();
      saved();
    }
    throw new Error("stopped");
  };
  rows.upsert = async (row) => (record(), upsert(row));
  rows.remove = async (...a) => (record(), remove(...a));
  if ("files" in fault) files();
  if ("saved" in fault) saved();
  try {
    return await work().catch((err) => {
      if (String(err).includes("stopped")) return null;
      throw err;
    });
  } finally {
    Object.assign(rows, { upsert, remove });
    for (const folder of closed) if (existsSync(folder)) chmodSync(folder, 0o755);
  }
}

const hits = new Map<string, number>();
const hit = (what: string) => void hits.set(what, (hits.get(what) ?? 0) + 1);

let seq = 0;
let doing = "";

/** Runs a history. Returns what went wrong first, or null. See `run` in harness-mirror-model.test.ts for the two timers. */
async function run(h: History): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const still = new Promise<string>((resolve) => void (timer = setTimeout(() => resolve(`stands still at ${doing}`), 20_000)));
  const next = setInterval(() => void lstat(tmpdir()), 100);
  try {
    return await Promise.race([steps(h), still]);
  } finally {
    clearTimeout(timer);
    clearInterval(next);
  }
}

async function steps(h: History): Promise<string | null> {
  const n = ++seq;
  const homes: string[] = [];
  const accounts = Array.from({ length: h.accounts }, (_, i) => {
    const home = mkdtempSync(path.join(ROOT, "agetor-promise-"));
    homes.push(home);
    const id = `mirror-promise-${i + 1}-${n}`;
    dbm.harnesses.insert({ id, kind: h.kind, label: id, home, env: {} } as never);
    const root = h.kind === "codex" ? path.join(home, ".codex") : home;
    mkdirSync(root, { recursive: true });
    return new Account(h.kind, id, root, LETTERS[i]!);
  });
  const stored = await stacks.harnessStacks.create({ label: `promise-${n}`, kind: h.kind, members: accounts.map((a) => a.id), mirrorMode: "full" });
  let order = accounts.map((_, i) => i);
  let safe = false;
  let edits = 0;
  /** The values with no word in them, and who set them. */
  const wordless = new Set<string>();
  const stack = () => ({ ...stored, mirrorMode: safe ? ("safe" as const) : ("full" as const), members: order.map((i) => stored.members.find((m) => m.harnessId === accounts[i]!.id)!) });
  const state = async () => canon([
    accounts.map((a) => a.docs()),
    await Promise.all(accounts.map((a) => Promise.all(FILES[h.kind].map((rel) => backups.readKeyBackups(a.id, rel))))),
    await Promise.all(accounts.map(async (a) => (await rows.list(a.id)).map((row) => ({ ...row, updatedAt: 0, stackId: 0 })))),
  ]);

  /** The promise itself, after any step. `said`: the answer's sentences about this account. */
  const broken = async (a: Account, said: string[]): Promise<string | null> => {
    const [docs, saved] = [a.docs(), await a.saved()];
    const named = (m: Mine) => said.some((s) => s.includes("in place of what was saved") && sameEntry([m.place[0]!, s.split(m.place[0]!)[1]?.slice(1).split(/ was changed|: edited/)[0]!.trim() ?? ""], [m.place[0]!, entryOf(m.place).key]));
    a.mine = a.mine.filter((m) => {
      if (a.has(docs, m) || a.keeps(saved, m) || !named(m)) return true;
      hit("said");
      return false;
    });
    // A null or {} that another account's user set there too: nobody can tell whose it is.
    a.mine = a.mine.filter((m) => wordsOf(m.value).length > 0 || ![...wordless].some((w) => w[0] !== a.letter && w.slice(1) === canon([m.place, m.value])));
    const lost = a.mine.find((m) => !a.has(docs, m) && !a.keeps(saved, m));
    if (lost) return `${a.letter} lost ${lost.place.join(" ")} = ${canon(lost.value)}; file ${canon(docs)}, saved ${canon(saved)}, said ${said.join(" | ")}`;
    const not = a.foreign(saved);
    if (not.length > 0) return `${a.letter} has ${not.join()} saved as its own: ${canon(saved)}`;
    if (h.kind === "codex") readToml(docs[TOML]);
    return null;
  };
  const about = (a: Account, warnings: string[] | undefined) => (warnings ?? []).filter((w) => w.startsWith(`${a.id}:`));

  const copy = async (op: Extract<Op, { op: "copy" }>): Promise<string | null> => {
    const only = { ...(op.only ? { only: [op.only] } : {}), ...(op.keep ? { keepOwn: true } : {}) };
    const first = accounts[order[0]!]!;
    const others = order.slice(1).map((i) => accounts[i]!);
    if (op.fault) {
      const done = await withFault(op.fault, others, () => mirror.mirrorStack(stack(), only));
      hit("files" in op.fault ? "files not written" : "saved" in op.fault ? "originals not saved" : "records not written");
      for (const a of others) {
        const wrong = await broken(a, about(a, done?.warnings));
        if (wrong) return wrong;
      }
      return null;
    }
    const theirs = first.docs();
    const before = others.map((a) => a.docs());
    if (op.keep) {
      // Design B: nothing is asked, and every value of an account's own that was in its file is there after the copy.
      const asked = await mirror.mirrorReplacements(stack(), only);
      if (asked.length > 0) return `a copy that keeps the accounts' own asks about ${asked.map((x) => x.key).join()}`;
      const done = await mirror.mirrorStack(stack(), only);
      if (canon(first.docs()) !== canon(theirs)) return "the first account's files changed";
      for (const [i, a] of others.entries()) {
        const wrong = await broken(a, about(a, done.warnings));
        if (wrong) return wrong;
        const now = a.docs();
        const gone = a.mine.find((m) => a.has(before[i]!, m) && canon(m.value) !== "{}" && !a.has(now, m));
        if (gone) return `${a.letter}'s own ${gone.place.join(" ")} = ${canon(gone.value)} was replaced by a copy that keeps it; before ${canon(before[i])}, after ${canon(now)}`;
      }
      hit("kept its own");
      return null;
    }
    const asked = h.kind === "codex" ? [] : await mirror.mirrorReplacements(stack(), only);
    const done = await mirror.mirrorStack(stack(), only);
    if (canon(first.docs()) !== canon(theirs)) return "the first account's files changed";
    for (const [i, a] of others.entries()) {
      const said = about(a, done.warnings);
      const was = before[i]!;
      const held = a.mine.filter((m) => a.has(was, m) && canon(m.value) !== "{}");
      const wrong = await broken(a, said);
      if (wrong) return wrong;
      const now = a.docs();
      const questions = asked.filter((x) => x.harnessId === a.id);
      for (const q of questions) {
        hit("asked");
        if (a.foreign(q.own).length > 0) return `${a.letter} is asked about ${q.key}, which is not its own: ${canon(q.own)}`;
      }
      const unasked = h.kind === "codex" ? undefined : held.find((m) => !a.has(now, m)
        && !questions.some((q) => q.file === m.place[0] && q.key === entryOf(m.place).key) && !done.fates?.some((f) => f.harnessId === a.id && f.fate === "saved"));
      if (unasked) return `${a.letter} was not asked about ${unasked.place.join(" ")} = ${canon(unasked.value)}; before ${canon(was)}, after ${canon(now)}`;
      const files = op.only ? [op.only] : FILES[h.kind];
      // What the first account has nothing of is in the file, unless the user put it aside.
      for (const m of a.mine) {
        const { key } = entryOf(m.place);
        const top = h.kind === "codex" ? names(key)[0]! : m.place[1]!;
        const doc = h.kind === "codex" ? Bun.TOML.parse(theirs[TOML]) : theirs[m.place[0]!];
        // Said once: the user wrote that table another way since. Restore still has it.
        m.aside ||= said.some((text) => text.includes(`own ${key} could not go back`));
        if (m.aside || !files.includes(m.place[0]!) || canon(m.value) === "{}" || Object.hasOwn(doc, top) || (safe && COMMANDS.includes(top)) || (safe && top === "hooks")) continue;
        // A status line's member means nothing without a command.
        if (top === "statusLine" && m.place[2] !== "command" && !at(now, [SETTINGS, "statusLine", "command"])) continue;
        if (!a.has(now, m)) return `${a.letter} did not get ${m.place.join(" ")} = ${canon(m.value)} back; file ${canon(now)}, saved ${canon(await a.saved())}`;
      }
      const refused = said.some((s) => /left untouched|left alone|left as it is|was not copied/.test(s));
      if (refused) hit("refused");
      if (safe || refused) continue;
      for (const rel of files) {
        const here = wordsOf(now[rel]);
        const there = wordsOf(theirs[rel]);
        const missing = there.filter((word) => !here.includes(word));
        if (missing.length > 0) return `${a.letter} did not get ${missing.join()}; first ${canon(theirs[rel])}, file ${canon(now[rel])}, said ${said.join(" | ")}`;
        const stale = a.foreign(now[rel]).filter((word) => !there.includes(word));
        if (stale.length > 0) return `${a.letter} still has ${stale.join()}, which the first account has no more; first ${canon(theirs[rel])}, file ${canon(now[rel])}`;
      }
      if (h.kind === "codex") {
        // A comment above a table of the account's own stays, also when the table goes. One above a key goes with the key.
        const gone = [...was[TOML].matchAll(/^# on .*$(?=\n\[)/gm)].map((m) => m[0]).find((line) => !now[TOML].includes(line));
        if (gone) return `${a.letter} lost its comment "${gone}"; before ${was[TOML]}, after ${now[TOML]}`;
      }
    }
    hit(safe ? "copied in safe mode" : "copied");
    const one = await state();
    await mirror.mirrorStack(stack(), only);
    const two = await state();
    return one === two ? null : `the same copy again changes something\n${one}\n${two}`;
  };

  const step = async (op: Op): Promise<string | null> => {
    if (op.op === "mode") safe = op.safe;
    else if (op.op === "first") order = [op.who, ...order.filter((i) => i !== op.who)];
    else if (op.op === "set") {
      const a = accounts[op.who]!;
      a.edit(op.place, op.shape, ++edits);
      for (const m of a.mine) if (wordsOf(m.value).length === 0) wordless.add(a.letter + canon([m.place, m.value]));
    }
    else if (op.op === "delete") accounts[op.who]!.delete(op.rel);
    else if (op.op === "drop") accounts[op.who]!.edit(op.place, null, 0);
    else if (op.op === "copy") return copy(op);
    else {
      const a = accounts[op.who]!;
      const done = await withFault(op.fault, [a], () => mirror.restoreMirror(a.id));
      const wrong = await broken(a, done?.warnings ?? []);
      if (wrong || op.fault || done!.warnings.length > 0) return wrong;
      const now = a.docs();
      const missing = a.mine.find((m) => !m.aside && !a.has(now, m));
      if (missing) return `${a.letter} did not get ${missing.place.join(" ")} = ${canon(missing.value)} back; file ${canon(now)}`;
      if (a.foreign(now).length > 0) return `${a.letter} still has ${a.foreign(now).join()}: ${canon(now)}`;
      hit("restored");
    }
    return null;
  };

  try {
    for (const [i, op] of h.ops.entries()) {
      doing = `step ${i + 1}, ${JSON.stringify(op)}`;
      const wrong = await step(op);
      if (wrong) return `${doing}: ${wrong}`;
    }
    return null;
  } catch (err) {
    return `${doing}: threw ${err instanceof Error ? err.stack : String(err)}`;
  } finally {
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  }
}

/** The shortest history, by leaving steps out, that still goes wrong. */
async function shortest(h: History, wrong: string): Promise<{ h: History; wrong: string }> {
  for (let again = true; again;) {
    again = false;
    for (let i = h.ops.length - 1; i >= 0; i--) {
      const less = { ...h, ops: h.ops.filter((_, j) => j !== i) };
      const still = await run(less);
      if (!still) continue;
      [h, wrong, again] = [less, still, true];
    }
  }
  return { h, wrong };
}

const RUNS = Number(process.env.MIRROR_MODEL_RUNS ?? 120);
/** From here on 120 histories have every rare case in them. */
const FIRST_SEED = 110;
const SEED = Number(process.env.MIRROR_MODEL_SEED ?? FIRST_SEED);

describe.skipIf(AGETOR_WINDOWS_SKIP)("the mirror keeps its promise", () => {
  test(`in ${RUNS} random histories`, async () => {
    for (let seed = SEED; seed < SEED + RUNS; seed++) {
      const h = historyOf(seed);
      const wrong = await run(h);
      if (!wrong) continue;
      const least = await shortest(h, wrong);
      throw new Error(`seed ${seed} (${h.kind}, ${h.accounts} accounts):\n${least.h.ops.map((op) => `  ${JSON.stringify(op)}`).join("\n")}\n${least.wrong}`);
    }
    if (SEED === FIRST_SEED && RUNS >= 120) {
      const wanted = ["copied", "copied in safe mode", "kept its own", "restored", "asked", "said", "files not written", "originals not saved", "records not written", "refused"];
      expect(wanted.filter((what) => !hits.get(what))).toEqual([]);
    }
  }, Math.max(60_000, RUNS * 1000));
});
