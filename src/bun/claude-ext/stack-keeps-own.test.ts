/**
 * Design B of the stack copy (owner decisions O11 and O17, review 5's R5-M1): a change made through the extensions manager never
 * replaces a backup account's own entry. The copy leaves it as it is, the answer names it in `kept`, and nothing of it is saved as
 * the account's original, so a later Remove, a hand edit of the first account or Restore can never give the stack's rules back to
 * that account as its own. Only the stack's Save, or a swap, replaces it. Real mirror, real stacks, the Claude stub.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StackReplacement } from "../../shared/claude-ext.ts";
import { claudeStubPath } from "../fixtures/claude/index.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SettingsEditOp } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-keeps-own-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { makeAccountWrite, withAcceptedReplacements } = await import("./account-write.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { ExtError } = await import("./types.ts");
const { mirrorStack, restoreMirror } = await import("../harness-mirror.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { readKeyBackups } = await import("../harness-mirror-backup.ts");
const { harnesses } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");

const restoreHarnesses = snapshotHarnessState();
afterAll(() => {
  restoreHarnesses();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const WIN = process.platform === "win32";
type Json = Record<string, any>;
const read = (file: string): Json => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : {});
const write = (file: string, doc: Json) => writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);

interface Account { id: string; dir: string; settings: string; claudeJson: string }
let n = 0;
function account(name: string): Account {
  const id = `${name}-${++n}`;
  const dir = path.join(ROOT, id);
  mkdirSync(dir, { recursive: true });
  harnesses.insert({ id, kind: "claude-code", label: id, home: dir, env: {} });
  return { id, dir, settings: path.join(dir, "settings.json"), claudeJson: path.join(dir, ".claude.json") };
}

async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    warn.mockRestore();
  }
}

interface Done { copied?: boolean; kept?: StackReplacement[]; note?: string }
/** The change, answering the stack's question once when there is one: `asked` lists what it was about. */
async function go(work: () => Promise<unknown>): Promise<{ asked: string[]; done: Done }> {
  return quietly(async () => {
    try {
      return { asked: [], done: (await withAcceptedReplacements(null, work)) as Done };
    } catch (e) {
      if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces") throw e;
      const list = (e.extra as { replaces: StackReplacement[]; accept: string }).replaces;
      const done = (await withAcceptedReplacements((e.extra as { accept: string }).accept, work)) as Done;
      return { asked: list.map((r) => `${r.harnessId}: ${r.kind} ${r.text}`), done };
    }
  });
}

const edits = () => makeSettingsEdit({ accountWrite: makeAccountWrite(), getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
const user = (a: Account) => ({ kind: "user" as const, harnessId: a.id });
const edit = (a: Account, op: SettingsEditOp) => go(() => edits().edit(user(a), op));
const keptOf = (d: Done, b: Account) => (d.kept ?? []).filter((r) => r.harnessId === b.id);
/** What is saved of the account's own `settings.json` entries, for Restore and the give-back. */
const savedKeys = async (b: Account) => Object.keys(await readKeyBackups(b.id, "settings.json")).filter((k) => !k.startsWith("("));

/** One kind of whole-judged entry: how the first account adds and removes one, and how the backup's user adds one by hand. */
interface Kind {
  name: string;
  key: "permissions" | "hooks";
  seed: (id: string) => Json;
  add: (id: string) => SettingsEditOp;
  remove: (id: string) => SettingsEditOp;
  handAdd: (doc: Json, id: string) => void;
  /** The ids in force on an account, in file order. */
  ids: (a: Account) => string[];
}

const rule = (id: string) => `Bash(${id} *)`;
const ruleKind = (behavior: "allow" | "deny"): Kind => ({
  name: behavior,
  key: "permissions",
  seed: (id) => ({ permissions: { [behavior]: [rule(id)] } }),
  add: (id) => ({ kind: "rule-add", behavior, rule: rule(id) }),
  remove: (id) => ({ kind: "rule-remove", behavior, rule: rule(id) }),
  handAdd: (doc, id) => void doc.permissions[behavior].push(rule(id)),
  ids: (a) => ((read(a.settings).permissions?.[behavior] ?? []) as string[]).map((r) => /^Bash\((\S+) \*\)$/.exec(r)?.[1] ?? r),
});
const dir = (id: string) => path.join(ROOT, "folders", id);
const folderKind: Kind = {
  name: "additionalDirectories",
  key: "permissions",
  seed: (id) => ({ permissions: { additionalDirectories: [dir(id)] } }),
  add: (id) => ({ kind: "folder-add", folder: dir(id) }),
  remove: (id) => ({ kind: "folder-remove", folder: dir(id) }),
  handAdd: (doc, id) => void doc.permissions.additionalDirectories.push(dir(id)),
  ids: (a) => ((read(a.settings).permissions?.additionalDirectories ?? []) as string[]).map((d) => path.basename(d)),
};
const hook = (id: string) => ({ matcher: "", hooks: [{ type: "command", command: `echo ${id}` }] });
const hookAt = (id: string) => ({ event: "Stop", matcher: "", config: { type: "command", command: `echo ${id}` } });
const hookKind: Kind = {
  name: "Stop hook",
  key: "hooks",
  seed: (id) => ({ hooks: { Stop: [hook(id)] } }),
  add: (id) => ({ kind: "hook-add", entry: hookAt(id) }) as unknown as SettingsEditOp,
  remove: (id) => ({ kind: "hook-remove", expect: hookAt(id) }) as unknown as SettingsEditOp,
  handAdd: (doc, id) => void doc.hooks.Stop.push(hook(id)),
  ids: (a) => ((read(a.settings).hooks?.Stop ?? []) as Json[]).flatMap((m) => (m.hooks as Json[]).map((h) => String(h.command).replace(/^echo /, ""))),
};

for (const id of ["stk-0", "stk-4", "own-5"]) mkdirSync(dir(id), { recursive: true });

/**
 * Review 5's history: A has the stack's stk-0, a Save copies it to B, the manager adds stk-4 (B gets it: it held only the stack's),
 * B's user adds own-5 by hand, the manager removes stk-4, then stk-0 (the last one: the key goes from A). `failAt4`: B's folder
 * cannot be written when stk-4 is removed (scenario B).
 */
async function history(kind: Kind, o: { failAt4?: boolean } = {}) {
  const slug = kind.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const A = account(`a-${slug}`), B = account(`b-${slug}`);
  write(A.settings, kind.seed("stk-0"));
  write(B.settings, {});
  const st = await harnessStacks.create({ label: `st-${A.id}`, kind: "claude-code", members: [A.id, B.id], mirrorMode: "full" });
  await quietly(() => mirrorStack(st, {}));
  const added = await edit(A, kind.add("stk-4"));
  expect(kind.ids(B)).toEqual(["stk-0", "stk-4"]);
  expect(added.done.copied).toBe(true);
  const doc = read(B.settings);
  kind.handAdd(doc, "own-5");
  write(B.settings, doc);
  if (o.failAt4 && !WIN) chmodSync(B.dir, 0o500);
  const removed4 = await edit(A, kind.remove("stk-4"));
  if (o.failAt4 && !WIN) chmodSync(B.dir, 0o700);
  const removed0 = await edit(A, kind.remove("stk-0"));
  return { A, B, st, removed4, removed0 };
}

describe("R5-M1: a manager change never replaces a backup's own entry (design B)", () => {
  for (const kind of [ruleKind("deny"), ruleKind("allow"), folderKind, hookKind]) {
    test(`R5-M1 ${kind.name}, every copy succeeds: the hand-edited list stays, is named kept, and is never saved or given back as its own`, async () => {
      const { A, B, removed4, removed0 } = await history(kind);
      // Remove of stk-4: nothing is asked, B's own list is left as it is and named.
      expect(removed4.asked).toEqual([]);
      expect(removed4.done.copied).toBe(false);
      expect(keptOf(removed4.done, B).length).toBeGreaterThan(0);
      expect(kind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
      expect(await savedKeys(B)).not.toContain(kind.key);
      // Remove of the last one: A has nothing under the key any more; B keeps its own list, which is said, and nothing comes "back".
      expect(read(A.settings)[kind.key]).toBeUndefined();
      expect(removed0.asked).toEqual([]);
      expect(removed0.done.copied).toBe(false);
      expect(keptOf(removed0.done, B).length).toBeGreaterThan(0);
      expect(removed0.done.note ?? "").not.toContain("back");
      expect(kind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
      expect(await savedKeys(B)).not.toContain(kind.key);
      // Restore has nothing of the stack's to give back as B's own.
      await quietly(() => restoreMirror(B.id));
      expect(kind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
    }, 60_000);

    test.skipIf(WIN)(`R5-M1 ${kind.name}, the copy fails at the first Remove: the last Remove does not answer copied, and nothing is saved`, async () => {
      const { B, removed4, removed0 } = await history(kind, { failAt4: true });
      expect(removed4.asked).toEqual([]);
      expect(removed4.done.copied).toBe(false);
      expect(await savedKeys(B)).not.toContain(kind.key);
      expect(removed0.done.copied).toBe(false);
      expect(keptOf(removed0.done, B).length).toBeGreaterThan(0);
      expect(kind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
      await quietly(() => restoreMirror(B.id));
      expect(kind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
    }, 60_000);
  }

  test("R5-M1f: A's hooks deleted by hand after a manager Remove: the next copy keeps B's own hooks and gives nothing of the stack's back", async () => {
    const A = account("hand-a"), B = account("hand-b");
    write(A.settings, hookKind.seed("stk-0"));
    write(B.settings, {});
    const st = await harnessStacks.create({ label: `st-${A.id}`, kind: "claude-code", members: [A.id, B.id], mirrorMode: "full" });
    await quietly(() => mirrorStack(st, {}));
    await edit(A, hookKind.add("stk-4"));
    const doc = read(B.settings);
    hookKind.handAdd(doc, "own-5");
    write(B.settings, doc);
    const removed = await edit(A, hookKind.remove("stk-4"));
    expect(removed.done.copied).toBe(false);
    expect(hookKind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
    write(A.settings, {});
    const copy = await quietly(() => mirrorStack(st, {}));
    expect(copy.leftOut ?? []).toContainEqual({ harnessId: B.id, rel: "settings.json:hooks" });
    expect(hookKind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
    expect(await savedKeys(B)).not.toContain("hooks");
    await quietly(() => restoreMirror(B.id));
    expect(hookKind.ids(B)).toEqual(["stk-0", "stk-4", "own-5"]);
  }, 60_000);

  test("R5-M1h: an env variable and an MCP server of the backup's own are kept, unasked and unsaved, by a manager change of the same name", async () => {
    const A = account("env-a"), B = account("env-b");
    write(A.settings, {});
    write(B.settings, { env: { SHARED: "mine" } });
    const st = await harnessStacks.create({ label: `st-${A.id}`, kind: "claude-code", members: [A.id, B.id], mirrorMode: "full" });
    await quietly(() => mirrorStack(st, {}));
    // A plain settings change of A that sets the same name: the manager writes it through `withSettingsChange`.
    const { withSettingsChange } = await import("./account-write.ts");
    const aw = makeAccountWrite();
    const res = await go(() => withSettingsChange((d) => ({ ...d, env: { SHARED: "stack" } }), () => aw.withCopy(A.id, async () => {
      write(A.settings, { env: { SHARED: "stack" } });
    }, { touched: ["settings.json"] })));
    expect(res.asked).toEqual([]);
    expect(read(B.settings).env).toEqual({ SHARED: "mine" });
    expect(keptOf(res.done, B).map((r) => r.text)).toContain("env SHARED");
    expect(res.done.copied).toBe(false);
    expect(await savedKeys(B)).not.toContain("env.SHARED");
    // The stack's Save still replaces it, and saves the original first, as before.
    await quietly(() => mirrorStack(st, {}));
    expect(read(B.settings).env).toEqual({ SHARED: "stack" });
    await quietly(() => restoreMirror(B.id));
    expect(read(B.settings).env).toEqual({ SHARED: "mine" });
  }, 60_000);

  test("R5-M1i: a server the backup switched on in a project stays on when the manager switches it off on the first account", async () => {
    const A = account("sw-a"), B = account("sw-b");
    const proj = path.join(ROOT, "proj-sw");
    mkdirSync(proj, { recursive: true });
    write(A.settings, {});
    write(B.settings, {});
    write(A.claudeJson, { projects: { [proj]: {} } });
    write(B.claudeJson, { projects: { [proj]: { enabledMcpServers: ["srv"] } } });
    const st = await harnessStacks.create({ label: `st-${A.id}`, kind: "claude-code", members: [A.id, B.id], mirrorMode: "full" });
    await quietly(() => mirrorStack(st, {}));
    const aw = makeAccountWrite();
    const off = { ".claude.json": (d: Json) => ({ ...d, projects: { [proj]: { disabledMcpServers: ["srv"] } } }) };
    const res = await go(() => aw.withCopy(A.id, async () => {
      write(A.claudeJson, { projects: { [proj]: { disabledMcpServers: ["srv"] } } });
    }, { predict: off as never, touched: [".claude.json"] }));
    expect(res.asked).toEqual([]);
    const p = read(B.claudeJson).projects[proj];
    expect(p.enabledMcpServers).toEqual(["srv"]);
    expect(p.disabledMcpServers ?? []).not.toContain("srv");
    expect(res.done.copied).toBe(false);
  }, 60_000);
});
