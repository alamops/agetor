/**
 * server-edit-journal.ts: the old entry of a server while an edit replaces it, and what the next start does with what is left.
 * `servers.test.ts` stops a real edit at each point between its commands, against the Claude stub.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import type { ProcessTable } from "../host/process-tree.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { RecoverDeps } from "./server-edit-journal.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-journal-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
const { dropHarnessServerEdits, dropServerEdits, FILE_MAX_BYTES, journalFileOk, leftoverServerEdits, openServerEdit, recoverServerEdits, SERVER_EDITS_DIR, ServerEditTooBig } = await import("./server-edit-journal.ts");
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const SECRET = "journal-secret-value-1";
const OLD = { type: "http", url: "https://old.example.invalid/mcp", headers: { Authorization: `Bearer ${SECRET}` } };
const ME = { start: "2026-12-17T00:00:00Z", cmd: "bun test" };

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
let runs: { args: string[]; stdin?: string; cwd?: string; restores?: boolean; secrets?: string[] }[];
let answer: () => { ok: boolean; exitCode: number; message: string; unknown?: true };
let logged: string[];
/** What ran under the account lock, and who was told of a put back. */
let locked: string[];
let restoredOn: string[];
beforeEach(() => {
  dataDir = path.join(ROOT, `data-${(n += 1)}`);
  stored = new Map();
  runs = [];
  answer = () => ({ ok: true, exitCode: 0, message: "Added" });
  logged = [];
  locked = [];
  restoredOn = [];
});

const harness = { id: "a", kind: "claude-code", label: "A", home: "/nowhere" } as Harness;
const key = (scope: string, name: string, cwd?: string): string => JSON.stringify([scope, name, cwd ?? null]);
function deps(over: Partial<RecoverDeps> = {}): RecoverDeps {
  return {
    dataDir,
    cli: {
      during: async (_folder, work) => work(),
      closeFolder: async () => {},
      run: async (_h, a) => {
        runs.push(a);
        if (locked.at(-1) !== "held") throw new Error("a put back ran outside the account's lock");
        const res = answer();
        if (res.ok) stored.set(key(a.args[5]!, a.args[2]!, a.cwd), JSON.parse(a.stdin!));
        return res;
      },
    },
    getHarness: async (id) => (id === "a" ? harness : null),
    config: { readStoredServer: async (_h, scope, name, cwd) => stored.get(key(scope, name, cwd)) ?? null },
    table: nobody(),
    log: (line) => logged.push(line),
    folderExists: async () => true,
    lockAccount: async (id, work) => {
      locked.push(`lock ${id}`, "held");
      try {
        return await work();
      } finally {
        locked.push(`unlock ${id}`);
      }
    },
    onRestored: (id) => void restoredOn.push(id),
    ...over,
  };
}
type OpenOver = { name?: string; scope?: "user" | "local" | "project"; cwd?: string; harnessId?: string; old?: Record<string, unknown>; at?: number };
const open = (over: OpenOver = {}) =>
  openServerEdit(
    { dataDir, table: self(), ...(over.at === undefined ? {} : { now: () => over.at! }) },
    { harnessId: over.harnessId ?? "a", scope: over.scope ?? "user", cwd: over.cwd, name: over.name ?? "acme", old: over.old ?? OLD },
  );
/** The account's lock, held by someone else: `waiting` settles once the start asks for it, and `release` lets it in. */
function busyLock(): { lockAccount: NonNullable<RecoverDeps["lockAccount"]>; waiting: Promise<void>; release: () => void } {
  let release!: () => void;
  let reached!: () => void;
  const free = new Promise<void>((r) => (release = r));
  const waiting = new Promise<void>((r) => (reached = r));
  const lockAccount = async <T,>(id: string, work: () => Promise<T>): Promise<T> => {
    reached();
    await free;
    return deps().lockAccount!(id, work);
  };
  return { lockAccount, waiting, release };
}
const files = (): string[] => {
  try {
    return readdirSync(path.join(dataDir, SERVER_EDITS_DIR)).filter((f) => !f.startsWith("."));
  } catch {
    return [];
  }
};

describe("an edit under way", () => {
  test("its old entry is a 0600 file in a 0700 folder of the data folder, one per edit, gone when done", async () => {
    const [one, two] = [await open(), await open()];
    expect(one.file).not.toBe(two.file);
    expect(files()).toHaveLength(2);
    expect(statSync(one.file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(one.file)).mode & 0o777).toBe(0o700);
    one.done();
    one.done();
    expect(files()).toEqual([path.basename(two.file)]);
    // Still under way in this process: its missing name is no failure yet.
    expect(leftoverServerEdits(dataDir, ["a"], [])).toEqual([]);
    two.left();
    expect(files()).toEqual([path.basename(two.file)]);
    expect(leftoverServerEdits(dataDir, ["a"], [])).toEqual([{ harnessId: "a", scope: "user", name: "acme", file: two.file }]);
    expect(leftoverServerEdits(dataDir, ["b"], [])).toEqual([]);
    // Done after it was left: the file goes all the same.
    two.done();
    expect(files()).toEqual([]);
  });

  test("a repository's or a local server's edit is left over only in the list of its own folder", async () => {
    const mine = await open({ scope: "local", cwd: "/work/mine" });
    const theirs = await open({ scope: "project", cwd: "/work/theirs", name: "other" });
    mine.left();
    theirs.left();
    expect(leftoverServerEdits(dataDir, ["a"], ["/work/mine"]).map((l) => l.file)).toEqual([mine.file]);
    expect(leftoverServerEdits(dataDir, ["a"], ["/work/theirs"]).map((l) => l.file)).toEqual([theirs.file]);
    expect(leftoverServerEdits(dataDir, ["a"], [])).toEqual([]);
  });

  test("an old entry too big for a file recovery reads is refused before anything is removed, and leaves no file", async () => {
    const big = { command: "x", args: ["y".repeat(FILE_MAX_BYTES)] };
    expect(await open({ old: big }).then(() => null, (e: unknown) => e)).toBeInstanceOf(ServerEditTooBig);
    expect(files()).toEqual([]);
  });

  test("a remove or an edit that ended as it should drops what earlier edits left of that server only", async () => {
    const left = async (over: OpenOver) => {
      const e = await open(over);
      e.left();
      return e.file;
    };
    // One under way in this process is its own to finish.
    const running = await open({ scope: "local", cwd: "/work/repo" });
    const mine = await left({ scope: "local", cwd: "/work/repo" });
    const others = [
      await left({ scope: "local", cwd: "/work/other" }),
      await left({ scope: "user" }),
      await left({ scope: "local", cwd: "/work/repo", name: "beta" }),
      await left({ scope: "local", cwd: "/work/repo", harnessId: "b" }),
    ];
    expect(files()).toContain(path.basename(mine));
    expect(dropServerEdits(dataDir, { harnessId: "a", scope: "local", cwd: "/work/repo", name: "acme" })).toBe(1);
    expect(files().sort()).toEqual([...others, running.file].map((f) => path.basename(f)).sort());
    dropServerEdits(dataDir, { harnessId: "a", scope: "user", cwd: undefined, name: "acme" });
    expect(files()).not.toContain(path.basename(others[1]!));
    running.done();
  });

  test("an edit that starts drops what earlier edits of that server left, for its entry is stored then; others keep theirs", async () => {
    const first = await open({ old: { url: "https://old0.example.invalid" }, at: 100 });
    first.left();
    const other = await open({ name: "beta", at: 150 });
    other.left();
    const second = await open({ old: { url: "https://new1.example.invalid" }, at: 200 });
    expect(files().sort()).toEqual([other.file, second.file].map((f) => path.basename(f)).sort());
    // It stopped between its remove and its add: the next start puts back what was stored when it began.
    second.left();
    stored.set(key("user", "beta"), OLD);
    await recoverServerEdits(deps());
    expect(stored.get(key("user", "acme"))).toEqual({ url: "https://new1.example.invalid" });
    expect(files()).toEqual([]);
  });

  test("an account that was removed takes its files along, but not one of its edits still under way", async () => {
    (await open({ harnessId: "gone" })).left();
    (await open({ harnessId: "gone", scope: "local", cwd: "/work/repo" })).left();
    const kept = await open();
    kept.left();
    const running = await open({ harnessId: "gone", name: "beta" });
    dropHarnessServerEdits(dataDir, "gone");
    expect(files().sort()).toEqual([kept.file, running.file].map((f) => path.basename(f)).sort());
    running.done();
  });

  test("the list shows one row per server, its newest edit", async () => {
    const older = await open({ at: 100 });
    const newer = await open({ at: 200 });
    older.left();
    newer.left();
    expect(files()).toHaveLength(2);
    expect(leftoverServerEdits(dataDir, ["a"], [])).toEqual([{ harnessId: "a", scope: "user", name: "acme", file: newer.file }]);
  });

  test("the list reads a file again only once it changed", async () => {
    const parse = spyOn(JSON, "parse");
    try {
      const reads = (): number => parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes(SECRET)).length;
      // Read once when it is written, to drop what earlier edits left.
      const edit = await open({ at: 100 });
      edit.left();
      expect(reads()).toBe(1);
      for (let i = 0; i < 3; i += 1) expect(leftoverServerEdits(dataDir, ["a"], []).map((l) => l.name)).toEqual(["acme"]);
      dropServerEdits(dataDir, { harnessId: "b", scope: "user", cwd: undefined, name: "acme" });
      expect(reads()).toBe(1);
      // Written again: read again.
      writeFileSync(edit.file, readFileSync(edit.file, "utf8").replace(`"name":"acme"`, `"name":"renamed"`));
      expect(leftoverServerEdits(dataDir, ["a"], []).map((l) => l.name)).toEqual(["renamed"]);
      expect(reads()).toBe(2);
    } finally {
      parse.mockRestore();
    }
  });

  test("refused when the folder cannot be made: the edit then does not start", async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, SERVER_EDITS_DIR), "");
    expect(await open().then(() => "kept", () => "refused")).toBe("refused");
  });
});

describe("the next start", () => {
  test("a name stored now, as either definition, needs nothing: the copy goes", async () => {
    await open();
    stored.set(key("user", "acme"), { url: "https://new.example.invalid" });
    await recoverServerEdits(deps());
    expect([files(), runs]).toEqual([[], []]);
  });

  test("a missing one gets its old entry back on stdin, for its folder, and the copy goes", async () => {
    await open({ scope: "local", cwd: "/work/repo" });
    await recoverServerEdits(deps());
    expect(runs).toEqual([{ args: ["mcp", "add-json", "acme", "-", "--scope", "local"], stdin: JSON.stringify(OLD), cwd: "/work/repo", secrets: [`Bearer ${SECRET}`], restores: true }]);
    expect(stored.get(key("local", "acme", "/work/repo"))).toEqual(OLD);
    expect(files()).toEqual([]);
    expect(logged.join("\n")).toContain("sign-in or client secret it had must be given again");
    // Under the account's lock, as an edit writes it, and the account's sessions and the manager are told.
    expect(locked).toEqual(["lock a", "held", "unlock a"]);
    expect(restoredOn).toEqual(["a"]);
  });

  test("an entry is put back as Claude stored it, though Agetor's paste parser would refuse it", async () => {
    const odd = [
      { command: "node", args: ["server.js"], env: { PORT: 3000 } },
      { command: "node", args: ["a", 1] },
      { type: "sdk", name: "in-process" },
    ];
    for (const [i, old] of odd.entries()) await open({ name: `odd${i}`, old, at: i });
    await recoverServerEdits(deps());
    expect(runs.map((r) => [r.args[2], JSON.parse(r.stdin!)])).toEqual(odd.map((old, i) => [`odd${i}`, old]));
    expect([files(), restoredOn]).toEqual([[], ["a", "a", "a"]]);
  });

  test("oldest edit first, whatever the files are called", async () => {
    const late = await open({ name: "late", at: 200 });
    const early = await open({ name: "early", at: 100 });
    // The later edit's file sorts first by name.
    const dir = path.dirname(late.file);
    renameSync(late.file, path.join(dir, "00000000-0000-4000-8000-000000000001.json"));
    renameSync(early.file, path.join(dir, "ffffffff-ffff-4fff-8fff-ffffffffffff.json"));
    await recoverServerEdits(deps());
    expect(runs.map((r) => r.args[2])).toEqual(["early", "late"]);
  });

  test("of two edits made in the same millisecond, the one written last is the newest, whatever the files are called", async () => {
    const first = await open({ old: { url: "https://old0.example.invalid" }, at: 100 });
    const second = await open({ old: { url: "https://new1.example.invalid" }, at: 100 });
    first.left();
    second.left();
    // The one written last sorts first by name.
    const dir = path.dirname(first.file);
    const [early, late] = ["ffffffff-ffff-4fff-8fff-ffffffffffff.json", "00000000-0000-4000-8000-000000000001.json"].map((name) => path.join(dir, name)) as [string, string];
    renameSync(first.file, early);
    renameSync(second.file, late);
    utimesSync(early, 1000, 1000);
    utimesSync(late, 2000, 2000);
    expect(leftoverServerEdits(dataDir, ["a"], []).map((l) => l.file)).toEqual([late]);
    await recoverServerEdits(deps());
    expect(runs.map((r) => JSON.parse(r.stdin!))).toEqual([{ url: "https://new1.example.invalid" }]);
    expect(files()).toEqual([]);
  });

  for (const at of ["the account's lock", "the account's lookup"] as const) {
    test(`a leftover the user removes while the start waits for ${at} is not put back`, async () => {
      (await open()).left();
      const lock = busyLock();
      let found!: () => void;
      const lookedUp = new Promise<void>((r) => (found = r));
      const recovery = recoverServerEdits(
        at === "the account's lock"
          ? deps({ lockAccount: lock.lockAccount })
          : deps({ getHarness: async (id) => (await lookedUp, id === "a" ? harness : null) }),
      );
      if (at === "the account's lock") await lock.waiting;
      // The list shows it while the start has it in hand, and the user's Remove drops the copy, under the lock.
      expect(leftoverServerEdits(dataDir, ["a"], [])).toHaveLength(1);
      expect(dropServerEdits(dataDir, { harnessId: "a", scope: "user", cwd: undefined, name: "acme" })).toBe(1);
      lock.release();
      found();
      await recovery;
      // It got as far as the lock, and found nothing left to do there.
      expect(locked).toEqual(["lock a", "held", "unlock a"]);
      expect([stored.has(key("user", "acme")), runs.map((r) => r.args), restoredOn, files()]).toEqual([false, [], [], []]);
    });
  }

  test("a file that became another while the start looked up its account or folder is not acted on", async () => {
    for (const went of ["account", "folder"] as const) {
      const edit = await open({ harnessId: went === "account" ? "gone" : "a", scope: "local", cwd: "/work/gone" });
      edit.left();
      let found!: () => void;
      const lookedUp = new Promise<void>((r) => (found = r));
      let asked!: () => void;
      const asking = new Promise<void>((r) => (asked = r));
      const recovery = recoverServerEdits(
        deps({
          getHarness: async (id) => (asked(), await lookedUp, id === "a" ? harness : null),
          folderExists: async (folder) => folder !== "/work/gone",
        }),
      );
      await asking;
      const tmp = path.join(path.dirname(edit.file), ".swap");
      writeFileSync(tmp, readFileSync(edit.file, "utf8"), { mode: 0o600 });
      renameSync(tmp, edit.file);
      found();
      await recovery;
      expect([went, files(), logged.filter((l) => l.includes("no longer exists"))]).toEqual([went, [path.basename(edit.file)], []]);
      // The next start reads it as it is now.
      await recoverServerEdits(deps({ getHarness: async (id) => (id === "a" ? harness : null), folderExists: async (folder) => folder !== "/work/gone" }));
      expect([went, files(), runs.map((r) => r.args)]).toEqual([went, [], []]);
      logged = [];
    }
  });

  test("an edit that starts while the start waits drops the copy the start read; its own copy waits for the next start", async () => {
    (await open({ old: { url: "https://old0.example.invalid" }, at: 100 })).left();
    const lock = busyLock();
    const recovery = recoverServerEdits(deps({ lockAccount: lock.lockAccount }));
    await lock.waiting;
    // Its add ended unseen: its copy stays.
    const edit = await open({ old: { url: "https://new1.example.invalid" }, at: 200 });
    edit.left();
    lock.release();
    await recovery;
    expect(locked).toEqual(["lock a", "held", "unlock a"]);
    expect([runs.map((r) => r.args), files()]).toEqual([[], [path.basename(edit.file)]]);
    await recoverServerEdits(deps());
    expect(stored.get(key("user", "acme"))).toEqual({ url: "https://new1.example.invalid" });
    expect(files()).toEqual([]);
  });

  test("of the older copies a settled one drops, one already gone is no error, and another file at the name of one is left alone", async () => {
    const oldest = await open({ old: { url: "https://old0.example.invalid" }, at: 100 });
    const older = await open({ old: { url: "https://old1.example.invalid" }, at: 150 });
    const newest = await open({ old: { url: "https://new2.example.invalid" }, at: 200 });
    for (const e of [oldest, older, newest]) e.left();
    const lock = busyLock();
    const recovery = recoverServerEdits(deps({ lockAccount: lock.lockAccount }));
    await lock.waiting;
    unlinkSync(oldest.file);
    const tmp = path.join(path.dirname(older.file), ".swap");
    writeFileSync(tmp, readFileSync(older.file, "utf8"), { mode: 0o600 });
    renameSync(tmp, older.file);
    lock.release();
    await recovery;
    expect(stored.get(key("user", "acme"))).toEqual({ url: "https://new2.example.invalid" });
    expect(files()).toEqual([path.basename(older.file)]);
    expect(logged.join("\n")).not.toContain("could not be put back");
  });

  test("a folder that is gone takes its old entry along; one that cannot be checked is tried as before", async () => {
    const missing = new Set(["/work/gone"]);
    const folderExists = async (folder: string): Promise<boolean> => !missing.has(folder);
    await open({ scope: "local", cwd: "/work/gone" });
    await recoverServerEdits(deps({ folderExists }));
    expect([files(), runs, restoredOn]).toEqual([[], [], []]);
    expect(logged.join("\n")).toContain("no longer exists; its old entry is dropped");
    // And not again at the next start.
    logged = [];
    await recoverServerEdits(deps({ folderExists }));
    expect(logged).toEqual([]);
    await open({ scope: "local", cwd: "/work/unsure" });
    await recoverServerEdits(deps({ folderExists: async () => null }));
    expect([files(), runs.length]).toEqual([[], 1]);
  });

  test("a folder whose parent is missing too, as on a volume that is not mounted, is not gone: its copy is the only one", async () => {
    const missing = new Set(["/Volumes/off/repo", "/Volumes/off"]);
    const folderExists = async (folder: string): Promise<boolean> => !missing.has(folder);
    await open({ scope: "local", cwd: "/Volumes/off/repo" });
    // The folder cannot be worked in, so the put back fails, and the file waits for the volume.
    answer = () => ({ ok: false, exitCode: 1, message: "no such folder" });
    await recoverServerEdits(deps({ folderExists }));
    expect(files()).toHaveLength(1);
    expect(logged.join("\n")).not.toContain("no longer exists");
    // A parent that cannot be read is no proof either.
    await recoverServerEdits(deps({ folderExists: async (folder) => (folder === "/Volumes/off/repo" ? false : null) }));
    expect(files()).toHaveLength(1);
    // Mounted again.
    answer = () => ({ ok: true, exitCode: 0, message: "Added" });
    await recoverServerEdits(deps());
    expect(stored.get(key("local", "acme", "/Volumes/off/repo"))).toEqual(OLD);
    expect(files()).toEqual([]);
  });

  test("of two edits of one server only the newest is put back, and the older goes with it; it waits while the newest is not settled", async () => {
    // Both under way at once, so neither drops the other when it starts.
    const older = await open({ old: { url: "https://old0.example.invalid" }, at: 100 });
    const newer = await open({ old: { url: "https://new1.example.invalid" }, at: 200 });
    older.left();
    newer.left();
    answer = () => ({ ok: false, exitCode: 1, message: "disk full" });
    await recoverServerEdits(deps());
    expect(runs.map((r) => JSON.parse(r.stdin!))).toEqual([{ url: "https://new1.example.invalid" }]);
    expect(files()).toHaveLength(2);
    answer = () => ({ ok: true, exitCode: 0, message: "Added" });
    await recoverServerEdits(deps());
    expect(stored.get(key("user", "acme"))).toEqual({ url: "https://new1.example.invalid" });
    expect(runs).toHaveLength(2);
    expect(files()).toEqual([]);
  });

  test("nothing put back, nobody told: a name stored now, and a put back that failed", async () => {
    await open();
    answer = () => ({ ok: false, exitCode: 1, message: "disk full" });
    await recoverServerEdits(deps());
    stored.set(key("user", "acme"), OLD);
    await recoverServerEdits(deps());
    expect(restoredOn).toEqual([]);
  });

  test("one that cannot be put back stays for the next start, and the log names it and the file, never what it held", async () => {
    const { file } = await open();
    answer = () => ({ ok: false, exitCode: 1, message: "disk full" });
    await recoverServerEdits(deps());
    expect(files()).toHaveLength(1);
    expect(logged.join("\n")).toContain(`"acme" could not be put back`);
    expect(logged.join("\n")).toContain(file);
    expect(logged.join("\n")).not.toContain(SECRET);
    answer = () => ({ ok: true, exitCode: 0, message: "Added" });
    await recoverServerEdits(deps());
    expect(files()).toEqual([]);
  });

  test("a put back that ended unseen with the name still missing keeps the file, says it is not known, and the next start looks again", async () => {
    const { file } = await open();
    answer = () => ({ ok: false, exitCode: -1, unknown: true, message: "Claude Code did not finish within 120 seconds and was stopped." });
    await recoverServerEdits(deps());
    expect(files()).toHaveLength(1);
    expect(logged.join("\n")).toContain("whether it is back is not known");
    expect(logged.join("\n")).not.toContain("could not be put back");
    expect(logged.join("\n")).toContain(file);
    // The stopped command stored it after all: nothing more to do.
    stored.set(key("user", "acme"), OLD);
    runs = [];
    await recoverServerEdits(deps());
    expect([files(), runs]).toEqual([[], []]);
  });

  test("a put back that ended unseen with the name stored is done: a command that puts back can only add", async () => {
    await open();
    answer = () => {
      stored.set(key("user", "acme"), OLD);
      return { ok: false, exitCode: -1, unknown: true, message: "Claude Code did not finish within 120 seconds and was stopped." };
    };
    await recoverServerEdits(deps());
    expect(files()).toEqual([]);
    expect(logged.join("\n")).toContain("was put back as it was");
  });

  test("a writer that still runs keeps its file; one whose pid is reused or gone does not; one that cannot be looked up counts as running", async () => {
    await open();
    await recoverServerEdits(deps({ table: self() }));
    expect([files().length, runs]).toEqual([1, []]);
    await recoverServerEdits(deps({ table: table("lookup-failed") }));
    expect([files().length, runs]).toEqual([1, []]);
    await recoverServerEdits(deps({ table: table(new Map([[process.pid, { ...ME, start: "2026-12-18T00:00:00Z" }]])) }));
    expect([files().length, runs.length]).toEqual([0, 1]);
  });

  test("the account went: there is nothing to put the entry back into", async () => {
    await open({ harnessId: "gone" });
    await recoverServerEdits(deps());
    expect([files(), runs]).toEqual([[], []]);
    expect(logged.join("\n")).toContain("no longer exists");
  });

  test("a file that is not exactly one of Agetor's is never acted on, and never throws", async () => {
    const { file } = await open();
    const dir = path.dirname(file);
    const write = (name: string, value: unknown, mode = 0o600): void => {
      writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
      chmodSync(path.join(dir, name), mode);
    };
    const record = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
    const id = (i: number): string => `00000000-0000-4000-8000-00000000000${i}.json`;
    write(id(1), "not json");
    write(id(2), record, 0o644);
    write(id(3), { ...record, name: "-x" });
    write(id(4), { ...record, scope: "user", cwd: "/work/repo" });
    write(id(5), { ...record, scope: "local", cwd: "relative" });
    write(id(6), { ...record, old: "not an entry" });
    write(id(7), { ...record, writer: { pid: 0, start: null, cmd: null } });
    write("notes.json", record);
    symlinkSync(file, path.join(dir, id(8)));
    // The one real file goes through; the others are left alone.
    await recoverServerEdits(deps());
    expect(runs).toHaveLength(1);
    expect(files().sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(id).concat("notes.json").sort());
    expect(logged.filter((l) => l.includes("is not one of Agetor's server edits"))).toHaveLength(8);
    expect(logged.join("\n")).not.toContain(SECRET);
    await recoverServerEdits({ ...deps(), getHarness: () => Promise.reject(new Error("db gone")) });
  });
});

describe("which files may be ours", () => {
  const st = (mode: number, uid: number, file = true) => ({ isFile: () => file, mode, uid });
  test("elsewhere a plain file only this user may read; on Windows, which reports 0666 for every file and has no uid, a plain file", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(journalFileOk(st(0o100600, 501), platform, 501)).toBe(true);
      expect(journalFileOk(st(0o100666, 501), platform, 501)).toBe(false);
      expect(journalFileOk(st(0o100640, 501), platform, 501)).toBe(false);
      expect(journalFileOk(st(0o100600, 502), platform, 501)).toBe(false);
      expect(journalFileOk(st(0o040700, 501, false), platform, 501)).toBe(false);
    }
    expect(journalFileOk(st(0o100666, 0), "win32", undefined)).toBe(true);
    expect(journalFileOk(st(0o100666, 0), "win32", 501)).toBe(true);
    expect(journalFileOk(st(0o040777, 0, false), "win32", undefined)).toBe(false);
  });
});
