/**
 * server-edit-journal.ts: one test per guard a review found untested (R6-S5). Each goes red, on its assertion, when that guard
 * alone is taken out. The journal's behavior as a whole is `server-edit-journal.test.ts`'s; the fixtures mirror its own.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import type { ProcessTable } from "../host/process-tree.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { RecoverDeps } from "./server-edit-journal.ts";

/**
 * The pid of a fake `claude` command. Never this process's own, nor next to it: `endVerified` refuses to end this process, and a
 * table that shows this process alive would show it as the command (a CI run once gave this test process pid 4242).
 */
const CHILD_PID = Math.abs(process.pid - 4242) <= 5 ? 4342 : 4242;

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-journal-guards-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
const { dropServerEdits, FILE_MAX_BYTES, leftoverServerEdits, openServerCommand, openServerEdit, recoverServerEdits, SERVER_EDITS_DIR, serverEditsRunning, UnreadServerEdits } =
  await import("./server-edit-journal.ts");
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const OLD = { type: "http", url: "https://old.example.invalid/mcp" };
const ME = { start: "2026-12-17T00:00:00Z", cmd: "bun test" };

/** Accounts a window shows by id alone: it lists only what they wrote (`ShownAccount.home` null). */
const byId = (...ids: string[]) => ids.map((id) => ({ id, home: null }));
function table(alive: Map<number, { start: string; cmd: string }> | "lookup-failed"): ProcessTable {
  return {
    read: async (pid) => (alive === "lookup-failed" ? "lookup-failed" : alive.has(pid) ? { pid, ppid: 1, ...alive.get(pid)! } : null),
    list: async () => [],
    signal: () => {
      throw new Error("a test signals nothing");
    },
    killTree: async () => {
      throw new Error("a test ends nothing");
    },
  };
}
const self = () => table(new Map([[process.pid, ME]]));
const nobody = () => table(new Map());

let n = 0;
let dataDir: string;
let stored: Map<string, unknown>;
let runs: { args: string[]; stdin?: string; cwd?: string }[];
let logged: string[];
beforeEach(() => {
  dataDir = path.join(ROOT, `data-${(n += 1)}`);
  stored = new Map();
  runs = [];
  logged = [];
});

const harness = { id: "a", kind: "claude-code", label: "A", home: "/nowhere" } as Harness;
const key = (scope: string, name: string, cwd?: string): string => JSON.stringify([scope, name, cwd ?? null]);
function deps(over: Partial<RecoverDeps> = {}): RecoverDeps {
  return {
    dataDir,
    accounts: async () => [],
    cli: {
      during: async (_folder, work) => work(),
      closeFolder: async () => {},
      run: async (_h, { beforeSpawn: _before, onSpawn: _on, onExit: _exit, ...a }) => {
        runs.push({ args: a.args, stdin: a.stdin, cwd: a.cwd });
        stored.set(key(a.args[5]!, a.args[2]!, a.cwd), JSON.parse(a.stdin!));
        return { ok: true, exitCode: 0, message: "Added" };
      },
    },
    getHarness: async (id) => (id === "a" ? harness : null),
    config: { readStoredServer: async (_h, scope, name, cwd) => stored.get(key(scope, name, cwd)) ?? null },
    table: nobody(),
    log: (line) => logged.push(line),
    folderExists: async () => true,
    lockAccount: async (_id, work) => work(),
    ...over,
  };
}
type Open = { name?: string; scope?: "user" | "local" | "project"; cwd?: string; repo?: string | null; harnessId?: string; home?: string; old?: Record<string, unknown>; at?: number };
const open = (o: Open = {}) =>
  openServerEdit(
    { dataDir, table: self(), ...(o.at === undefined ? {} : { now: () => o.at! }) },
    {
      harnessId: o.harnessId ?? "a", scope: o.scope ?? "user", cwd: o.cwd, ...(o.repo === undefined ? {} : { repo: o.repo }),
      ...(o.home === undefined ? {} : { home: o.home }), name: o.name ?? "acme", old: o.old ?? OLD,
    },
  );
/** An edit that stopped between its remove and its add. */
const leftEdit = async (o: Open = {}): Promise<string> => {
  const e = await open(o);
  e.left();
  return e.file;
};
const dir = (): string => path.join(dataDir, SERVER_EDITS_DIR);
const files = (): string[] => {
  try {
    return readdirSync(dir()).filter((f) => !f.startsWith(".")).sort();
  } catch {
    return [];
  }
};
const base = (...f: string[]): string[] => f.map((x) => path.basename(x)).sort();
const recordIn = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
/** A file as another core left it, under a name of the journal's own form. */
function plant(name: string, bytes: string | Buffer): string {
  const file = path.join(dir(), name);
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes, { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}
/** What was thrown, by its name: a refusal the test then shows as a value, on its assertion. */
const nameOf = (e: unknown): string => (e instanceof Error ? e.name : String(e));
const attempt = <T,>(work: () => T): T | string => {
  try {
    return work();
  } catch (e) {
    return nameOf(e);
  }
};
const NOT_OURS = "is not one of Agetor's server edits: left alone";
const UNREAD = "could not be read";

describe("(a) a repository's own server keeps no account folder", () => {
  test("its copy, made by an account that was removed since, is put back through the claude-code account, whatever folder that one has", async () => {
    const file = await leftEdit({ scope: "project", cwd: "/work/repo", home: "/editing/account" });
    // The edit's account folder is not written into a repository's copy: the copy is the folder's.
    expect(Object.hasOwn(recordIn(file), "home")).toBe(false);
    const fallback = { id: "claude-code", kind: "claude-code", label: "Claude Code", home: "/another/folder" } as Harness;
    await recoverServerEdits(deps({ getHarness: async (id) => (id === "claude-code" ? fallback : null) }));
    expect(logged.join("\n")).not.toContain("another folder now");
    expect(runs.map((r) => [r.args.join(" "), r.cwd])).toEqual([["mcp add-json acme - --scope project", "/work/repo"]]);
    expect(stored.get(key("project", "acme", "/work/repo"))).toEqual(OLD);
    expect(files()).toEqual([]);
  });
});

describe("(b) a Remove of a name whose repository is not known", () => {
  test("drops the account's copies whose repository was never known, not one whose repository is known and is another", async () => {
    const elsewhere = await leftEdit({ scope: "local", cwd: "/work/one", repo: "/work/one-main" });
    const unknown = await leftEdit({ scope: "local", cwd: "/work/three", repo: null });
    const remove = { harnessId: "a", scope: "local", cwd: "/work/two", repo: "/work/two", name: "acme" } as const;
    // The pass ran: the copy whose repository was never known went.
    expect(dropServerEdits(dataDir, remove, { repoUnknown: true })).toBe(1);
    expect(files()).not.toContain(path.basename(unknown));
    // The other repository's copy is that repository's, and stays.
    expect(files()).toEqual(base(elsewhere));
    expect(leftoverServerEdits(dataDir, byId("a"), ["/work/one"], ["/work/one-main"]).map((l) => l.file)).toEqual([elsewhere]);
  });
});

describe("(c) a file over the size a record can have", () => {
  test("is not one of ours: it is no unread file, and no change of any server is refused for it", async () => {
    const real = await leftEdit({ at: 100 });
    // A real record's bytes, padded past the cap: the name, mode and owner of one of ours.
    const record = recordIn(real);
    const padded = JSON.stringify({ ...record, name: "beta", pad: "x".repeat(FILE_MAX_BYTES) });
    expect(Buffer.byteLength(padded)).toBeGreaterThan(FILE_MAX_BYTES);
    const big = plant("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.json", padded);
    // Not unread: a change of a server is not refused, and nothing throws.
    expect(await serverEditsRunning({ dataDir, table: nobody() }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme" }).catch(nameOf))
      .toEqual({ commands: [], spawning: null });
    expect(attempt(() => dropServerEdits(dataDir, { harnessId: "a", scope: "user", cwd: undefined, name: "other" }))).toBe(0);
    const next = await open({ name: "gamma", at: 200 }).catch(nameOf);
    expect(typeof next).toBe("object");
    if (typeof next === "object") await next.done();
    // A start leaves it alone as not ours, and still puts back the real copy beside it.
    await recoverServerEdits(deps());
    expect(logged.filter((l) => l.includes(path.basename(big)))).toEqual([`[agetor:claude-ext] ${path.basename(big)} in ${SERVER_EDITS_DIR} ${NOT_OURS}`]);
    expect(logged.join("\n")).not.toContain(UNREAD);
    expect(runs.map((r) => r.args[2])).toEqual(["acme"]);
    expect(files()).toEqual(base(big));
  });
});

describe("(d) two accounts that keep their servers in one folder", () => {
  const on = (harnessId: string, at: number) => open({ harnessId, home: "/shared/home", at, old: { url: `https://${harnessId}.example.invalid` } });

  test("have one server of a name: of a file of each, the list shows one row, the newest, and a start puts back only that one", async () => {
    const older = await on("a", 300);
    older.left();
    const bytes = readFileSync(older.file);
    (await on("b", 400)).left();
    // The newer edit dropped the older file; another core left it back, as it was.
    plant(path.basename(older.file), bytes);
    expect(files()).toHaveLength(2);
    expect(leftoverServerEdits(dataDir, byId("a", "b"), []).map((l) => [l.harnessId, l.name])).toEqual([["b", "acme"]]);
    const b = { id: "b", kind: "claude-code", label: "B", home: "/shared/home" } as Harness;
    const a = { ...harness, home: "/shared/home" } as Harness;
    await recoverServerEdits(deps({ getHarness: async (id) => (id === "a" ? a : id === "b" ? b : null) }));
    expect(runs.map((r) => JSON.parse(r.stdin!) as unknown)).toEqual([{ url: "https://b.example.invalid" }]);
    expect(files()).toEqual([]);
  });
});

describe("(e) a file of the folder that is there and cannot be looked at", () => {
  // A folder that can be listed and not searched: its names are read, and each `lstat` of a file in it fails with EACCES.
  test("is unread, not gone: no change starts, nothing is dropped, and a start says it could not be read", async () => {
    const file = await leftEdit();
    chmodSync(dir(), 0o400);
    try {
      expect(readdirSync(dir())).toEqual([path.basename(file)]);
      expect(() => dropServerEdits(dataDir, { harnessId: "a", scope: "user", cwd: undefined, name: "acme" }))
        .toThrow(expect.objectContaining({ name: "UnreadServerEdits", path: file }));
      await expect(serverEditsRunning({ dataDir, table: nobody() }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme" }))
        .rejects.toBeInstanceOf(UnreadServerEdits);
      await recoverServerEdits(deps());
      expect(logged).toEqual([`[agetor:claude-ext] ${path.basename(file)} in ${SERVER_EDITS_DIR} ${UNREAD}; the next start looks again`]);
    } finally {
      chmodSync(dir(), 0o700);
    }
    expect(files()).toEqual(base(file));
    expect(runs).toEqual([]);
  });
});

describe("(e) one file of the folder that cannot be looked at, beside one that can", () => {
  // One file alone cannot be made to fail `lstat` for real (every file of the folder shares its path), so the call is made to fail
  // for that file, as EACCES; every other path is looked at for real.
  test("is taken as newer than any other: an older copy of the server is not put back while it cannot be read", async () => {
    const older = await open({ at: 100, old: { url: "https://older.example.invalid" } });
    older.left();
    const bytes = readFileSync(older.file);
    const newer = await leftEdit({ at: 200, old: { url: "https://newer.example.invalid" } });
    // Another core left the older copy back, before the newer one was written.
    plant(path.basename(older.file), bytes);
    utimesSync(older.file, new Date(1_000), new Date(1_000));
    const real = fs.lstatSync;
    const failing = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (p === newer) throw Object.assign(new Error(`EACCES: permission denied, lstat '${newer}'`), { code: "EACCES" });
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.lstatSync);
    try {
      await recoverServerEdits(deps());
    } finally {
      failing.mockRestore();
    }
    expect(runs).toEqual([]);
    expect(logged.join("\n")).toContain(`${path.basename(newer)} in ${SERVER_EDITS_DIR} ${UNREAD}`);
    expect(logged.join("\n")).toContain(`the old entry of "acme" is not put back now`);
    expect(files()).toEqual(base(older.file, newer));
    // Once it can be read, the newest is put back.
    await recoverServerEdits(deps());
    expect(runs.map((r) => JSON.parse(r.stdin!) as unknown)).toEqual([{ url: "https://newer.example.invalid" }]);
  });
});

describe("(f) a copy whose repository was never known, in the list of other folders", () => {
  test("is shown only to a list asked for folders: one asked for none shows nothing", async () => {
    const file = await leftEdit({ scope: "local", cwd: "/work/one", repo: null });
    expect(leftoverServerEdits(dataDir, byId("a"), ["/work/two"])).toEqual([{ kind: "edit", harnessId: "a", scope: "local", name: "acme", file, ranIn: "/work/one" }]);
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([]);
  });

  test("only one that holds an entry: the trace of a Remove's command is shown in its own folder alone", async () => {
    const trace = await openServerCommand({ dataDir, table: table("lookup-failed") }, { harnessId: "a", scope: "local", cwd: "/work/one", repo: null, name: "acme" });
    await trace.noteCommand({ pid: CHILD_PID, start: null, cmd: null });
    await trace.done();
    // Its command may still run: the trace stays.
    expect(files()).toEqual(base(trace.file));
    expect(leftoverServerEdits(dataDir, byId("a"), ["/work/one"]).map((l) => [l.kind, l.file, l.ranIn])).toEqual([["command", trace.file, undefined]]);
    expect(leftoverServerEdits(dataDir, byId("a"), ["/work/two"])).toEqual([]);
  });
});

describe("(g) an edit that starts", () => {
  test("drops what an earlier edit of the server left, so a start does not bring back a state from before what is stored now", async () => {
    const earlier = await leftEdit({ at: 100, old: { url: "https://before.example.invalid" } });
    expect(files()).toEqual(base(earlier));
    const next = await open({ at: 200, old: { url: "https://stored.example.invalid" } });
    expect(files()).toEqual(base(next.file));
    // It ended as it should; later the name went missing (removed by hand, say): a start has nothing to put back.
    await next.done();
    expect(files()).toEqual([]);
    await recoverServerEdits(deps());
    expect(runs).toEqual([]);
  });
});

describe("(h) a record whose account folder is not a string", () => {
  test("is not one of ours: a start leaves it alone and puts nothing back for it, and the list does not show it", async () => {
    const real = await leftEdit({ at: 100 });
    const planted = plant("cccccccc-cccc-4ccc-8ccc-cccccccccccc.json", JSON.stringify({ ...recordIn(real), name: "beta", home: 42 }));
    expect(attempt(() => leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.name))).toEqual(["acme"]);
    await recoverServerEdits(deps());
    expect(logged.filter((l) => l.includes(path.basename(planted)))).toEqual([`[agetor:claude-ext] ${path.basename(planted)} in ${SERVER_EDITS_DIR} ${NOT_OURS}`]);
    // The real copy beside it is put back: the start did look.
    expect(runs.map((r) => r.args[2])).toEqual(["acme"]);
    expect(files()).toEqual(base(planted));
  });
});
