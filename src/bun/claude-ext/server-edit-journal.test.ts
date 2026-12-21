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

/**
 * The pid of a fake `claude` command. Never this process's own, nor next to it: `endVerified` refuses to end this process, and a
 * table that shows this process alive would show it as the command (a CI run once gave this test process pid 4242).
 */
const CHILD_PID = Math.abs(process.pid - 4242) <= 5 ? 4342 : 4242;

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-journal-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
const { dropHarnessServerEdits, dropServerEdits, FILE_MAX_BYTES, journalFileOk, leftoverServerEdits, openServerCommand, openServerEdit, serverEditsRunning, __journalMarksForTest, settleServerEdits, recoverServerEdits, SERVER_EDITS_DIR, ServerEditTooBig, UnreadServerEdits } = await import("./server-edit-journal.ts");
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

/** Accounts a window shows by id alone: it lists only what they wrote (`ShownAccount.home` null). */
const byId = (...ids: string[]) => ids.map((id) => ({ id, home: null }));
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
    accounts: async () => [],
    cli: {
      during: async (_folder, work) => work(),
      closeFolder: async () => {},
      run: async (_h, { beforeSpawn: _before, onSpawn: _on, onExit: _exit, ...a }) => {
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
type OpenOver = { name?: string; scope?: "user" | "local" | "project"; cwd?: string; repo?: string; harnessId?: string; old?: Record<string, unknown>; at?: number };
const open = (over: OpenOver = {}) =>
  openServerEdit(
    { dataDir, table: self(), ...(over.at === undefined ? {} : { now: () => over.at! }) },
    { harnessId: over.harnessId ?? "a", scope: over.scope ?? "user", cwd: over.cwd, ...(over.repo === undefined ? {} : { repo: over.repo }), name: over.name ?? "acme", old: over.old ?? OLD },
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
    await one.done();
    await one.done();
    expect(files()).toEqual([path.basename(two.file)]);
    // Still under way in this process: its missing name is no failure yet.
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([]);
    two.left();
    expect(files()).toEqual([path.basename(two.file)]);
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([{ kind: "edit", harnessId: "a", scope: "user", name: "acme", file: two.file }]);
    expect(leftoverServerEdits(dataDir, byId("b"), [])).toEqual([]);
    // Done after it was left: the file goes all the same.
    await two.done();
    expect(files()).toEqual([]);
  });

  test("a repository's or a local server's edit is left over only in the list of its own folder", async () => {
    const mine = await open({ scope: "local", cwd: "/work/mine" });
    const theirs = await open({ scope: "project", cwd: "/work/theirs", name: "other" });
    mine.left();
    theirs.left();
    expect(leftoverServerEdits(dataDir, byId("a"), ["/work/mine"]).map((l) => l.file)).toEqual([mine.file]);
    expect(leftoverServerEdits(dataDir, byId("a"), ["/work/theirs"]).map((l) => l.file)).toEqual([theirs.file]);
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([]);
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
    await running.done();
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
    dropHarnessServerEdits(dataDir, "gone", { others: [] });
    expect(files().sort()).toEqual([kept.file, running.file].map((f) => path.basename(f)).sort());
    await running.done();
  });

  test("the list shows one row per server, its newest edit", async () => {
    const older = await open({ at: 100 });
    const newer = await open({ at: 200 });
    older.left();
    newer.left();
    expect(files()).toHaveLength(2);
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([{ kind: "edit", harnessId: "a", scope: "user", name: "acme", file: newer.file }]);
  });

  test("the list reads a file again only once it changed", async () => {
    const parse = spyOn(JSON, "parse");
    try {
      const reads = (): number => parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes(SECRET)).length;
      // Read once when it is written, to drop what earlier edits left.
      const edit = await open({ at: 100 });
      edit.left();
      expect(reads()).toBe(1);
      for (let i = 0; i < 3; i += 1) expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.name)).toEqual(["acme"]);
      dropServerEdits(dataDir, { harnessId: "b", scope: "user", cwd: undefined, name: "acme" });
      expect(reads()).toBe(1);
      // Written again: read again.
      writeFileSync(edit.file, readFileSync(edit.file, "utf8").replace(`"name":"acme"`, `"name":"renamed"`));
      expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.name)).toEqual(["renamed"]);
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
    expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.file)).toEqual([late]);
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
      expect(leftoverServerEdits(dataDir, byId("a"), [])).toHaveLength(1);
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

/** Claude keeps a local server per repository (F13), and a repository's own `.mcp.json` belongs to no account. */
test("the core's own identity is read once, but a lookup that failed is asked again by the next edit", async () => {
  let fails = true;
  let reads = 0;
  const flaky: ProcessTable = {
    ...self(),
    read: async (pid) => {
      reads += 1;
      return fails ? "lookup-failed" : pid === process.pid ? { pid, ppid: 1, ...ME } : null;
    },
  };
  const writerOfNext = async (): Promise<unknown> => {
    const e = await openServerEdit({ dataDir, table: flaky }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: OLD });
    const writer = (JSON.parse(readFileSync(e.file, "utf8")) as { writer: unknown }).writer;
    await e.done();
    return writer;
  };
  expect(await writerOfNext()).toEqual({ pid: process.pid, start: null, cmd: null });
  fails = false;
  expect(await writerOfNext()).toEqual({ pid: process.pid, ...ME });
  const before = reads;
  expect(await writerOfNext()).toEqual({ pid: process.pid, ...ME });
  expect(reads).toBe(before);
});

describe("whose copy it is", () => {
  const REPO = "/work/repo";
  const W1 = "/work/repo-w1";
  const W2 = "/work/repo-w2";

  test("a Remove in another worktree of the repository drops the copy an edit in the first one left", async () => {
    (await open({ scope: "local", cwd: W1, repo: REPO })).left();
    expect(leftoverServerEdits(dataDir, byId("a"), [W2], [REPO]).map((l) => l.name)).toEqual(["acme"]);
    expect(dropServerEdits(dataDir, { harnessId: "a", scope: "local", cwd: W2, repo: REPO, name: "acme" })).toBe(1);
    expect(files()).toEqual([]);
  });

  test("of two edits made in two worktrees of the repository, only the newest is put back", async () => {
    (await open({ scope: "local", cwd: W1, repo: REPO, at: 100, old: { url: "https://w1.example.invalid" } })).left();
    (await open({ scope: "local", cwd: W2, repo: REPO, at: 200, old: { url: "https://w2.example.invalid" } })).left();
    await recoverServerEdits(deps());
    expect(runs.map((r) => JSON.parse(r.stdin!))).toEqual([{ url: "https://w2.example.invalid" }]);
    expect(files()).toEqual([]);
  });

  test("the worktree it was made in is gone: the repository still has the entry's place, so it is put back there", async () => {
    (await open({ scope: "local", cwd: W1, repo: REPO })).left();
    await recoverServerEdits(deps({ folderExists: async (f) => f !== W1 }));
    expect(runs.map((r) => [r.args.slice(0, 3).join(" "), r.cwd])).toEqual([["mcp add-json acme", REPO]]);
    expect(stored.get(key("local", "acme", REPO))).toEqual(OLD);
    expect(files()).toEqual([]);
    // With the repository gone too, there is nothing left to put it back into.
    (await open({ scope: "local", cwd: W1, repo: REPO })).left();
    stored.clear();
    runs.length = 0;
    await recoverServerEdits(deps({ folderExists: async (f) => f !== W1 && f !== REPO }));
    expect([runs, files()]).toEqual([[], []]);
  });

  test("a repository's copy is the folder's, whichever account's edit left it", async () => {
    (await open({ scope: "project", cwd: W1, harnessId: "a" })).left();
    expect(leftoverServerEdits(dataDir, byId("b"), [W1]).map((l) => l.name)).toEqual(["acme"]);
    expect(dropServerEdits(dataDir, { harnessId: "b", scope: "project", cwd: W1, name: "acme" })).toBe(1);
    expect(files()).toEqual([]);
  });

  test("a file written before the repository was recorded is still read: it is the copy of its folder", async () => {
    const edit = await open({ scope: "local", cwd: W1, repo: REPO });
    edit.left();
    const { repo: _repo, commands: _commands, ...older } = JSON.parse(readFileSync(edit.file, "utf8")) as Record<string, unknown>;
    writeFileSync(edit.file, JSON.stringify({ ...older, version: 1 }));
    expect(leftoverServerEdits(dataDir, byId("a"), [W1], [REPO]).map((l) => l.name)).toEqual(["acme"]);
    expect(leftoverServerEdits(dataDir, byId("a"), [W2], [REPO])).toEqual([]);
    expect(dropServerEdits(dataDir, { harnessId: "a", scope: "local", cwd: W1, repo: REPO, name: "acme" })).toBe(1);
    expect(files()).toEqual([]);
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

/**
 * A `claude` command an edit started is noted in its file: about to start, then its pid, then its identity. The core can stop
 * between any two of these, and the command can outlive it.
 */
describe("a command of an edit, as far as its file knows it", () => {
  const PID = CHILD_PID;
  const CHILD = { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove acme --scope user" };
  /** A table where the writer (this process) is gone and the command runs until it is signalled. */
  function running(child: { start: string; cmd: string }): { table: ProcessTable; signals: string[] } {
    let alive = true;
    const signals: string[] = [];
    return {
      signals,
      table: {
        read: async (pid) => (pid === PID && alive ? { pid, ppid: 1, ...child } : null),
        list: async () => (alive ? [{ pid: PID, ppid: 1, ...child }] : []),
        signal: (pid, signal) => {
          signals.push(`${pid} ${signal}`);
          if (pid === PID) alive = false;
        },
        killTree: async () => {
          throw new Error("not on this platform");
        },
      },
    };
  }
  const recorded = (file: string): { at: number }[] => (JSON.parse(readFileSync(file, "utf8")) as { commands: { at: number }[] }).commands;

  test("one about to start when its core stopped is waited for from then, so a remove it lands meanwhile is put right", async () => {
    stored.set(key("user", "acme"), OLD);
    const edit = await open();
    await edit.noteSpawning();
    edit.left();
    // The command the core started just before it stopped removes the entry a moment later.
    setTimeout(() => stored.delete(key("user", "acme")), 60);
    const started = Date.now();
    await recoverServerEdits(deps({ ...({ commandWaitMs: 300, pollMs: 5 } as object) }));
    expect(runs.map((r) => r.args.slice(0, 3).join(" "))).toEqual(["mcp add-json acme"]);
    expect(stored.get(key("user", "acme"))).toEqual(OLD);
    expect(files()).toEqual([]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  test("its pid, once noted, takes the place of the note that it was about to start", async () => {
    const edit = await open();
    await edit.noteSpawning();
    expect((JSON.parse(readFileSync(edit.file, "utf8")) as { spawning: unknown }).spawning).toEqual(expect.any(Number));
    await edit.noteCommand({ pid: PID, start: null, cmd: null });
    expect((JSON.parse(readFileSync(edit.file, "utf8")) as { spawning: unknown }).spawning).toBeNull();
    edit.left();
  });

  test("one known by its pid only, whose process started when it did, may be it: the file stays, and nothing is signalled or run", async () => {
    const edit = await open();
    await edit.noteCommand({ pid: PID, start: null, cmd: null });
    edit.left();
    const { at } = recorded(edit.file)[0]!;
    const { table, signals } = running({ start: new Date(at).toISOString(), cmd: CHILD.cmd });
    await recoverServerEdits(deps({ table, ...({ commandWaitMs: 30, pollMs: 5 } as object) }));
    expect([files().length, runs, signals]).toEqual([1, [], []]);
    expect(logged.join("\n")).toContain("may still run");
  });

  test("one whose identity was read while the disclaim helper was starting it is the same process: it is ended, and what is stored decides", async () => {
    stored.set(key("user", "acme"), OLD);
    const edit = await open();
    await edit.noteCommand({ pid: PID, start: CHILD.start, cmd: `/Applications/Agetor Beta.app/Contents/MacOS/disclaim ${CHILD.cmd}` });
    edit.left();
    const { table, signals } = running(CHILD);
    await recoverServerEdits(deps({ table, ...({ commandWaitMs: 30, pollMs: 5 } as object) }));
    expect(signals).toEqual([`${PID} SIGTERM`]);
    expect([files(), runs]).toEqual([[], []]);
  });

  test("one known by its pid only, whose pid belongs to a process that started later, has gone: the old entry is put back", async () => {
    const edit = await open();
    await edit.noteCommand({ pid: PID, start: null, cmd: null });
    edit.left();
    const { at } = recorded(edit.file)[0]!;
    const { table, signals } = running({ start: new Date(at + 60_000).toISOString(), cmd: CHILD.cmd });
    await recoverServerEdits(deps({ table, commandWaitMs: 30, pollMs: 5 }));
    expect([files(), runs.length, signals]).toEqual([[], 1, []]);
    expect(stored.get(key("user", "acme"))).toEqual(OLD);
  });

  test("a clock set back since the note does not lengthen the wait, and one set ahead ends it", async () => {
    // Two hours each way, and a command's time far above what a busy machine takes: the wait is that time, or it is none.
    for (const [what, shift, commandWaitMs, least] of [["back", -2 * 3_600_000, 200, 150], ["ahead", 2 * 3_600_000, 3_600_000, 0]] as const) {
      const edit = await open();
      await edit.noteSpawning();
      edit.left();
      const started = performance.now();
      const recovery = recoverServerEdits(deps({ commandWaitMs, pollMs: 5, now: () => Date.now() + shift }));
      expect([what, await Promise.race([recovery.then(() => "ended"), Bun.sleep(15_000).then(() => "still waiting")])]).toEqual([what, "ended"]);
      expect(performance.now() - started).toBeGreaterThanOrEqual(least);
      expect([what, files()]).toEqual([what, []]);
      stored.clear();
    }
  }, 40_000);

  test("the copies of an account that was removed stay until their command has ended, and go then", async () => {
    const gone = await open({ harnessId: "gone" });
    await gone.noteCommand({ pid: PID, ...CHILD });
    gone.left();
    const unsure = await open({ harnessId: "gone", name: "beta" });
    await unsure.noteCommand({ pid: PID + 1, start: null, cmd: null });
    unsure.left();
    const { table, signals } = running(CHILD);
    const read = table.read;
    dropHarnessServerEdits(dataDir, "gone", { others: [], table: { ...table, read: async (pid) => (pid === PID + 1 ? "lookup-failed" : read(pid)) }, commandWaitMs: 60, pollMs: 5 });
    expect(files()).toHaveLength(2);
    for (let i = 0; files().length > 1; i += 1) {
      if (i > 400) throw new Error("it was not dropped");
      await Bun.sleep(10);
    }
    expect(signals).toEqual([`${PID} SIGTERM`]);
    // The other one cannot be told: the next start looks again, and drops it once it can.
    expect(files()).toEqual([path.basename(unsure.file)]);
    await recoverServerEdits(deps());
    expect([files(), runs]).toEqual([[], []]);
  });

  test("a file a later edit took a command over into is read by the next start, which puts back what that edit stored", async () => {
    const first = await open();
    await first.noteCommand({ pid: PID, start: null, cmd: null });
    first.left();
    const next = { url: "https://next.example.invalid/mcp" };
    const lookup = table("lookup-failed");
    const second = await openServerEdit({ dataDir, table: lookup }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: OLD });
    expect(files()).toEqual([path.basename(second.file)]);
    // Its own commands stand beside it, and take neither its place nor its note.
    await second.noteSpawning();
    await second.noteCommand({ pid: PID + 1, start: null, cmd: null });
    expect(recorded(second.file)).toMatchObject([{ pid: PID }, { pid: PID + 1 }]);
    second.noteExit(PID + 1);
    await second.done(next);
    expect(recorded(second.file)).toMatchObject([{ pid: PID }]);
    // A third edit does not lose it either.
    const third = await openServerEdit({ dataDir, table: lookup }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: next });
    expect(recorded(third.file)).toMatchObject([{ pid: PID }]);
    third.left();
    await recoverServerEdits(deps());
    expect([stored.get(key("user", "acme")), files()]).toEqual([next, []]);
  });

  describe("the trace of a Remove's or an Add's command", () => {
    const trace = (table = self(), name = "acme") => openServerCommand({ dataDir, table }, { harnessId: "a", scope: "user", cwd: undefined, name });
    const copyOf = (file: string): void => {
      // As a core that was killed leaves it: this process's own are another matter.
      writeFileSync(path.join(path.dirname(file), "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json"), readFileSync(file, "utf8"), { mode: 0o600 });
    };

    test("holds the command and no entry, and goes once the command has ended", async () => {
      const t = await trace(nobody());
      expect(statSync(t.file).mode & 0o777).toBe(0o600);
      await t.noteSpawning();
      await t.noteCommand({ pid: PID, ...CHILD });
      expect(JSON.parse(readFileSync(t.file, "utf8"))).toMatchObject({ old: null, name: "acme", commands: [{ pid: PID, ...CHILD }], spawning: null });
      expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([]);
      await t.done();
      expect(files()).toEqual([]);
    });

    test("stays while its command may still run, for the list and for the next change", async () => {
      const { table } = running(CHILD);
      const t = await trace(table);
      await t.noteCommand({ pid: PID, ...CHILD });
      await t.done();
      expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([{ kind: "command", harnessId: "a", scope: "user", name: "acme", file: t.file }]);
      expect((await serverEditsRunning({ dataDir, table }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme" })).commands).toMatchObject([{ pid: PID }]);
    });

    test("a start ends a command that takes too long, drops the trace and puts nothing back; one it cannot tell stays", async () => {
      const t = await trace();
      await t.noteCommand({ pid: PID, ...CHILD });
      copyOf(t.file);
      await t.done();
      await recoverServerEdits(deps({ table: table("lookup-failed"), commandWaitMs: 30, pollMs: 5 }));
      expect(files()).toHaveLength(1);
      const { table: next, signals } = running(CHILD);
      await recoverServerEdits(deps({ table: next, commandWaitMs: 30, pollMs: 5 }));
      expect([signals, files(), runs, stored.size]).toEqual([[`${PID} SIGTERM`], [], [], 0]);
    });

    test("is read back for every name a Remove takes, also one Claude would not accept for a new server", async () => {
      for (const name of ["my server", "a.b", "claude.ai Example Drive"]) {
        const t = await trace(running(CHILD).table, name);
        await t.noteCommand({ pid: PID, ...CHILD });
        copyOf(t.file);
        await t.done();
        expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.name), name).toContain(name);
        await recoverServerEdits(deps());
        expect([files(), runs], name).toEqual([[], []]);
      }
    });

    test("an edit's old entry beside it is put back only once the command cannot change the server any more", async () => {
      (await open({ at: 100 })).left();
      const t = await trace();
      await t.noteCommand({ pid: PID, start: null, cmd: null });
      copyOf(t.file);
      await t.done();
      await recoverServerEdits(deps({ table: { ...nobody(), read: async (pid) => (pid === PID ? "lookup-failed" : null) }, commandWaitMs: 30, pollMs: 5 }));
      expect([files().length, runs]).toEqual([2, []]);
      await recoverServerEdits(deps());
      expect([files(), stored.get(key("user", "acme"))]).toEqual([[], OLD]);
    });
  });

  test("a put back is written into the file before it starts and once it runs, a file of version 1 too, and its core's end leaves that", async () => {
    for (const version of [2, 1]) {
      const edit = await open({ scope: "local", cwd: "/work/repo" });
      edit.left();
      if (version === 1) {
        const { repo: _r, commands: _c, spawning: _s, ...v1 } = JSON.parse(readFileSync(edit.file, "utf8")) as Record<string, unknown>;
        writeFileSync(edit.file, JSON.stringify({ ...v1, version: 1 }), { mode: 0o600 });
      }
      const seen: unknown[] = [];
      const base = deps();
      const config = { ...base.config!, resolveRepoRoots: async () => ({ top: "/work/repo", main: "/work/main", bare: false }) };
      const now = () => JSON.parse(readFileSync(edit.file, "utf8")) as Record<string, unknown>;
      await recoverServerEdits(deps({ config, cli: { ...base.cli, run: async (_h, a) => {
        await a.beforeSpawn?.();
        seen.push(now());
        await a.onSpawn?.({ pid: PID, ...CHILD });
        seen.push(now());
        return { ok: false, exitCode: -1, message: "stopped", unknown: true };
      } } }));
      expect(seen).toMatchObject([
        { version: 2, old: OLD, commands: [], spawning: expect.any(Number), writer: { pid: process.pid } },
        { version: 2, old: OLD, commands: [{ pid: PID, ...CHILD }], spawning: null },
      ]);
      // Not known to be back: the file stays, and the next start waits for that command first.
      expect(files()).toHaveLength(1);
      const { table: next, signals } = running(CHILD);
      await recoverServerEdits(deps({ config, table: next, commandWaitMs: 30, pollMs: 5 }));
      expect([signals, files()]).toEqual([[`${PID} SIGTERM`], []]);
      expect(stored.get(key("local", "acme", "/work/repo"))).toEqual(OLD);
      stored.clear();
      runs.length = 0;
    }
  });

  test("a taken-over command that has ended by the time the edit is done keeps no file", async () => {
    const first = await open();
    await first.noteCommand({ pid: PID, ...CHILD });
    first.left();
    const { table, signals } = running(CHILD);
    const second = await openServerEdit({ dataDir, table }, { harnessId: "a", scope: "user", cwd: undefined, name: "acme", old: OLD });
    expect(recorded(second.file)).toMatchObject([{ pid: PID }]);
    table.signal(PID, "SIGTERM"); // it ends
    await second.done({ url: "https://next.example.invalid/mcp" });
    expect([files(), signals.length]).toEqual([[], 1]);
  });

  test("another command line under the same pid and start is not the helper's: nothing is signalled, and the file stays", async () => {
    const edit = await open();
    await edit.noteCommand({ pid: PID, start: CHILD.start, cmd: `/usr/bin/other ${CHILD.cmd}` });
    edit.left();
    const { table, signals } = running(CHILD);
    await recoverServerEdits(deps({ table, ...({ commandWaitMs: 30, pollMs: 5 } as object) }));
    expect([signals, files().length, runs]).toEqual([[], 1, []]);
  });
});

describe("whose copy it is, with two copies left", () => {
  const REPO = "/work/repo";
  const W1 = "/work/repo-w1";
  const W2 = "/work/repo-w2";

  test("two edits of one local server from two worktrees, both files there: only the newest is put back, and the other goes", async () => {
    const older = await open({ scope: "local", cwd: W1, repo: REPO, at: 100, old: { url: "https://w1.example.invalid" } });
    older.left();
    const bytes = readFileSync(older.file);
    // The second edit drops the first one's file when it starts; a core that stopped while writing it would have left both.
    (await open({ scope: "local", cwd: W2, repo: REPO, at: 200, old: { url: "https://w2.example.invalid" } })).left();
    writeFileSync(older.file, bytes, { mode: 0o600 });
    expect(files()).toHaveLength(2);
    await recoverServerEdits(deps());
    expect(runs.map((r) => JSON.parse(r.stdin!))).toEqual([{ url: "https://w2.example.invalid" }]);
    expect(files()).toEqual([]);
  });

  test("one whose repository git could not tell when the edit ran is judged like it: worked out at the start, or kept", async () => {
    const unknown = () => openServerEdit({ dataDir, table: self() }, { harnessId: "a", scope: "local", cwd: W1, repo: null, name: "acme", old: OLD });
    const edit = await unknown();
    edit.left();
    expect((JSON.parse(readFileSync(edit.file, "utf8")) as { repo: unknown }).repo).toBeNull();
    expect(leftoverServerEdits(dataDir, byId("a"), [W1], [REPO]).map((l) => l.name)).toEqual(["acme"]);
    // It may be the server of any repository, so every list of the account's shows it, with the folder it ran in.
    expect(leftoverServerEdits(dataDir, byId("a"), [W2], [REPO]).map((l) => [l.name, l.ranIn])).toEqual([["acme", W1]]);
    expect(leftoverServerEdits(dataDir, byId("b"), [W2], [REPO])).toEqual([]);
    const config = { ...deps().config!, resolveRepoRoots: async () => ({ top: W1, main: REPO, bare: false }) };
    await recoverServerEdits(deps({ config, folderExists: async (f) => f !== W1 }));
    expect([files().length, runs]).toEqual([1, []]);
    await recoverServerEdits(deps({ config }));
    expect([files(), runs.map((r) => r.cwd)]).toEqual([[], [W1]]);
    // Two of them in two folders are two servers.
    (await unknown()).left();
    (await openServerEdit({ dataDir, table: self() }, { harnessId: "a", scope: "local", cwd: W2, repo: null, name: "acme", old: OLD })).left();
    expect(files()).toHaveLength(2);
    expect(leftoverServerEdits(dataDir, byId("a"), [W1, W2])).toHaveLength(2);
  });

  test("a file from before the repository was recorded, whose worktree is gone, is kept: its repository cannot be told", async () => {
    const edit = await open({ scope: "local", cwd: W1, repo: REPO });
    edit.left();
    const { repo: _repo, commands: _commands, ...older } = JSON.parse(readFileSync(edit.file, "utf8")) as Record<string, unknown>;
    writeFileSync(edit.file, JSON.stringify({ ...older, version: 1 }));
    await recoverServerEdits(deps({ folderExists: async (f) => f !== W1 }));
    expect([files().length, runs]).toEqual([1, []]);
    expect(logged.join("\n")).toContain("cannot be told");
  });

  test("one whose worktree is there is put back under the repository it belongs to", async () => {
    const edit = await open({ scope: "local", cwd: W1, repo: REPO });
    edit.left();
    const { repo: _repo, commands: _commands, ...older } = JSON.parse(readFileSync(edit.file, "utf8")) as Record<string, unknown>;
    writeFileSync(edit.file, JSON.stringify({ ...older, version: 1 }));
    const config = { ...deps().config!, resolveRepoRoots: async (cwd: string) => (cwd === W1 ? { top: W1, main: REPO, bare: false } : ("outside" as const)) };
    await recoverServerEdits(deps({ config }));
    expect(runs.map((r) => [r.args.slice(0, 3).join(" "), r.cwd])).toEqual([["mcp add-json acme", W1]]);
    expect(files()).toEqual([]);
  });
});

/** A file as another core left it: this process knows nothing of its change. */
function leftByAnotherCore(record: Record<string, unknown>, n: number): string {
  const file = path.join(dataDir, SERVER_EDITS_DIR, `${String(n).repeat(8)}-0000-4000-8000-000000000000.json`);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  return file;
}
const recordIn = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const ACME = { harnessId: "a", scope: "user", cwd: undefined, name: "acme" } as const;
/** The process table of a system where one command's lookup does `first`, once, and then finds no process. */
const goneAfter = (pid: number, first: () => void): ProcessTable => {
  let asked = false;
  return {
    ...nobody(),
    read: async (p) => {
      if (p === pid && !asked) {
        asked = true;
        first();
      }
      return null;
    },
  };
};

describe("what an earlier change left", () => {
  const PID = CHILD_PID;

  test("an account that was removed leaves a repository's own server to the next start, which puts it back with another account", async () => {
    (await open({ harnessId: "gone", scope: "project", cwd: "/work/repo" })).left();
    dropHarnessServerEdits(dataDir, "gone", { others: [], table: nobody() });
    await Bun.sleep(20);
    expect(files()).toHaveLength(1);
    await recoverServerEdits(deps({ getHarness: async (id) => (id === "claude-code" ? harness : null) }));
    expect([files(), runs.map((r) => r.args.slice(0, 3).join(" "))]).toEqual([[], ["mcp add-json acme"]]);
  });

  test("the list shows an edit that stopped half way also beside the newer trace of a Remove", async () => {
    (await open({ at: 1000 })).left();
    const trace = await openServerCommand({ dataDir, table: table("lookup-failed"), now: () => 2000 }, ACME);
    await trace.noteCommand({ pid: PID, start: null, cmd: null });
    await trace.done();
    expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.kind).sort()).toEqual(["command", "edit"]);
  });

  test("a note from before the clock was set back is handed on as of now, so nobody waits for it again and again", async () => {
    const edit = await open();
    edit.left();
    leftByAnotherCore({ ...recordIn(edit.file), spawning: Date.now() + 3_600_000 }, 1);
    const { spawning } = await serverEditsRunning({ dataDir, table: nobody() }, ACME);
    expect(spawning).not.toBeNull();
    expect(spawning!).toBeLessThanOrEqual(Date.now());
  });

  test("a command that was seen to end leaves nothing to ask about, though the system cannot be asked", async () => {
    const trace = await openServerCommand({ dataDir, table: table("lookup-failed") }, ACME);
    await trace.noteSpawning();
    await trace.noteCommand({ pid: PID, start: null, cmd: null });
    trace.noteExit(PID);
    await trace.done();
    expect(files()).toEqual([]);
  });

  test("an edit takes over no more commands than the next start reads back", async () => {
    const edit = await open();
    edit.left();
    const commands = (n: number) => Array.from({ length: n }, (_, i) => ({ pid: PID + i, start: null, cmd: null, at: Date.now() }));
    const older = leftByAnotherCore({ ...recordIn(edit.file), commands: commands(14) }, 1);
    const again = () => openServerEdit({ dataDir, table: table("lookup-failed") }, { ...ACME, old: OLD });
    await expect(again()).rejects.toThrow("too many commands");
    expect(files()).toContain(path.basename(older));
    writeFileSync(older, JSON.stringify({ ...recordIn(older), commands: commands(13) }), { mode: 0o600 });
    const next = await again();
    for (let i = 0; i < 3; i += 1) await next.noteCommand({ pid: PID + 100 + i, start: null, cmd: null });
    next.left();
    expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.file)).toEqual([next.file]);
  });

  test("a command about to start in another core is still waited for after an edit here took it over and ended", async () => {
    const edit = await open();
    edit.left();
    leftByAnotherCore({ ...recordIn(edit.file), spawning: Date.now() }, 1);
    const next = await openServerEdit({ dataDir, table: nobody() }, { ...ACME, old: OLD });
    await next.noteSpawning();
    await next.noteCommand({ pid: PID, start: null, cmd: null });
    next.left();
    expect((await serverEditsRunning({ dataDir, table: nobody() }, ACME)).spawning).toEqual(expect.any(Number));
    // One that took nothing over has no command about to start once it ended, whatever its file says.
    dropServerEdits(dataDir, ACME);
    const own = await open();
    await own.noteSpawning();
    own.left();
    expect((await serverEditsRunning({ dataDir, table: nobody() }, ACME)).spawning).toBeNull();
  });

  test("a file of the first version without an entry, or one that ended in a way no version writes, is not one of Agetor's", async () => {
    const edit = await open();
    edit.left();
    const record = recordIn(edit.file);
    unlinkSync(edit.file);
    leftByAnotherCore({ ...record, version: 1, old: null }, 1);
    leftByAnotherCore({ ...record, ended: "yes" }, 2);
    await recoverServerEdits(deps());
    expect([files().length, runs, logged.filter((l) => l.includes("left alone")).length]).toEqual([2, [], 2]);
  });

  test("a file that became another while a removed account's command was waited for stays", async () => {
    const edit = await open({ harnessId: "gone" });
    await edit.noteCommand({ pid: PID, start: null, cmd: null });
    edit.left();
    const another = { ...recordIn(edit.file), name: "another", harnessId: "a", commands: [] };
    let asked = false;
    const swap = goneAfter(PID, () => {
      asked = true;
      writeFileSync(edit.file, JSON.stringify(another), { mode: 0o600 });
    });
    dropHarnessServerEdits(dataDir, "gone", { others: [], table: swap, commandWaitMs: 30, pollMs: 5 });
    await Bun.sleep(80);
    expect([asked, files()]).toEqual([true, [path.basename(edit.file)]]);
  });

  test("a trace that became another file while a start waited for its command stays", async () => {
    const edit = await open({ name: "beta" });
    edit.left();
    const beta = recordIn(edit.file);
    unlinkSync(edit.file);
    const trace = await openServerCommand({ dataDir, table: table("lookup-failed") }, ACME);
    await trace.noteCommand({ pid: PID, start: null, cmd: null });
    await trace.done();
    await recoverServerEdits(deps({ table: goneAfter(PID, () => writeFileSync(trace.file, JSON.stringify(beta), { mode: 0o600 })), commandWaitMs: 30, pollMs: 5 }));
    expect([files(), runs]).toEqual([[path.basename(trace.file)], []]);
  });

  test("the time a command gets counts from its own start, not from when somebody looks", async () => {
    const CHILD = { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove acme --scope user" };
    for (const [what, of] of [["a start", "recover"], ["a Remove", "settle"], ["a removed account", "account"]] as const) {
      const edit = await open();
      edit.left();
      leftByAnotherCore({ ...recordIn(edit.file), commands: [{ pid: PID, ...CHILD, at: Date.now() - 60_000 }] }, 1);
      unlinkSync(edit.file);
      let alive = true;
      const runs_: ProcessTable = {
        ...nobody(),
        read: async (pid) => (pid === PID && alive ? { pid, ppid: 1, ...CHILD } : null),
        list: async () => (alive ? [{ pid: PID, ppid: 1, ...CHILD }] : []),
        signal: () => void (alive = false),
      };
      const waits = { table: runs_, commandWaitMs: 30_000, pollMs: 5 };
      const work = of === "recover" ? recoverServerEdits(deps(waits)) : of === "settle" ? settleServerEdits({ dataDir, ...waits }, ACME) : dropHarnessServerEdits(dataDir, "a", { others: [], ...waits });
      for (let i = 0; alive && i < 200; i += 1) await Bun.sleep(10);
      expect([what, alive]).toEqual([what, false]);
      await work;
      for (const f of files()) unlinkSync(path.join(dataDir, SERVER_EDITS_DIR, f));
      stored.clear();
    }
  });

  test("a put back or an edit that was under way when its account was removed leaves no file behind", async () => {
    const edit = await open();
    edit.left();
    const record = recordIn(edit.file);
    const busy = busyLock();
    dropHarnessServerEdits(dataDir, "a", { others: [], table: nobody(), lockAccount: busy.lockAccount });
    expect(files()).toEqual([]);
    // What holds the account's lock notes its next command, and with it writes its file again.
    writeFileSync(edit.file, JSON.stringify(record), { mode: 0o600 });
    busy.release();
    for (let i = 0; files().length > 0 && i < 100; i += 1) await Bun.sleep(10);
    expect(files()).toEqual([]);
  });
});

describe("a file that is there and cannot be read", () => {
  const lock = (file: string) => chmodSync(file, 0o000);
  const unlock = (file: string) => chmodSync(file, 0o600);

  test("it is not taken for no file: no change starts and nothing is dropped, and once it can be read it counts again", async () => {
    const edit = await open();
    edit.left();
    const file = leftByAnotherCore(recordIn(edit.file), 1);
    unlinkSync(edit.file);
    lock(file);
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([]);
    expect(() => dropServerEdits(dataDir, ACME)).toThrow(expect.objectContaining({ name: "UnreadServerEdits", path: file }));
    expect(() => dropServerEdits(dataDir, ACME)).toThrow(UnreadServerEdits);
    await expect(serverEditsRunning({ dataDir, table: nobody() }, ACME)).rejects.toBeInstanceOf(UnreadServerEdits);
    await expect(openServerEdit({ dataDir, table: nobody() }, { ...ACME, old: OLD })).rejects.toBeInstanceOf(UnreadServerEdits);
    expect((await settleServerEdits({ dataDir, table: nobody() }, ACME)).size).toBe(0);
    expect(files()).toHaveLength(1);
    unlock(file);
    expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.name)).toEqual(["acme"]);
    expect(dropServerEdits(dataDir, ACME)).toBe(1);
    expect(files()).toEqual([]);
  });

  test("a folder that cannot be listed is no empty one", async () => {
    (await open()).left();
    const dir = path.join(dataDir, SERVER_EDITS_DIR);
    lock(dir);
    try {
      expect(() => dropServerEdits(dataDir, ACME)).toThrow(expect.objectContaining({ name: "UnreadServerEdits", path: dir }));
      expect(() => dropServerEdits(dataDir, ACME)).toThrow(UnreadServerEdits);
      expect(leftoverServerEdits(dataDir, byId("a"), [])).toEqual([]);
      dropHarnessServerEdits(dataDir, "a", { others: [], table: nobody() });
      await recoverServerEdits(deps());
    } finally {
      chmodSync(dir, 0o700);
    }
    expect([files().length, runs]).toEqual([1, []]);
  });

  test("a start puts back nothing that a newer file it could not read may have made out of date", async () => {
    const older = await open({ at: 100, old: { url: "https://older.example.invalid" } });
    older.left();
    const bytes = readFileSync(older.file);
    const newer = await open({ at: 200, old: { url: "https://newer.example.invalid" } });
    newer.left();
    writeFileSync(older.file, bytes, { mode: 0o600 });
    utimesSync(older.file, new Date(1_000), new Date(1_000));
    lock(newer.file);
    await recoverServerEdits(deps());
    expect([files().length, runs]).toEqual([2, []]);
    expect(logged.join("\n")).toContain("could not be read");
    unlock(newer.file);
    await recoverServerEdits(deps());
    expect([files(), runs.map((r) => JSON.parse(r.stdin!))]).toEqual([[], [{ url: "https://newer.example.invalid" }]]);
  });
});

describe("a copy whose repository was never known", () => {
  const unknown = (over: OpenOver = {}) =>
    openServerEdit({ dataDir, table: self() }, { harnessId: over.harnessId ?? "a", scope: "local", cwd: over.cwd ?? "/work/one", repo: null, name: over.name ?? "acme", old: OLD });

  test("a Remove from another folder drops it only when asked to, and only the account's of that name", async () => {
    const mine = await unknown();
    mine.left();
    (await unknown({ name: "beta" })).left();
    (await unknown({ harnessId: "b" })).left();
    const a = { harnessId: "a", scope: "local", cwd: "/work/two", repo: "/work/two", name: "acme" } as const;
    expect(dropServerEdits(dataDir, a)).toBe(0);
    expect(files()).toHaveLength(3);
    expect(dropServerEdits(dataDir, a, { repoUnknown: true })).toBe(1);
    expect(files()).toHaveLength(2);
    expect(files()).not.toContain(path.basename(mine.file));
  });

  test("it goes with its account", async () => {
    (await unknown()).left();
    dropHarnessServerEdits(dataDir, "a", { others: [], table: nobody() });
    expect(files()).toEqual([]);
  });
});

describe("an account's folder", () => {
  const on = (harnessId: string, home: string, at: number) =>
    openServerEdit({ dataDir, table: self(), now: () => at }, { ...ACME, harnessId, home, old: { url: `https://${harnessId}.example.invalid` } });

  test("changed since the edit: nothing is put into the folder the account has now", async () => {
    const edit = await on("a", "/was/here", 100);
    edit.left();
    await recoverServerEdits(deps());
    expect([files().length, runs]).toEqual([1, []]);
    expect(logged.join("\n")).toContain("another folder now");
    // The account keeps its copy, for a Remove and for the list.
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toMatchObject([{ name: "acme", home: "/was/here" }]);
    expect(dropServerEdits(dataDir, { ...ACME, home: "/nowhere" })).toBe(1);
  });

  const b = { id: "b", kind: "claude-code", label: "B", home: "/nowhere" } as Harness;

  test("R6-S4a: removing one of two accounts in one folder leaves the copy of an edit that stopped half way, for the other one", async () => {
    (await on("a", "/nowhere", 100)).left();
    // B still keeps its servers there: the copy is its too.
    dropHarnessServerEdits(dataDir, "a", { table: nobody(), others: ["/nowhere"] });
    expect(files()).toHaveLength(1);
    // Where the others are could not be told: nothing that names a folder goes.
    dropHarnessServerEdits(dataDir, "a", { table: nobody(), others: null });
    expect(files()).toHaveLength(1);
    // Nobody else uses that folder: it goes with its account.
    dropHarnessServerEdits(dataDir, "a", { table: nobody(), others: ["/elsewhere"] });
    expect(files()).toEqual([]);
  });

  test("R6-S4b: a start puts the entry of a removed account back through another account in the same folder", async () => {
    (await on("a", "/nowhere", 100)).left();
    dropHarnessServerEdits(dataDir, "a", { table: nobody(), others: ["/nowhere"] });
    // An account of another kind in that folder, and the removed one itself if it is still listed, do not put it back.
    await recoverServerEdits(deps({ getHarness: async () => null, accounts: async () => [{ ...b, kind: "codex" } as Harness, { ...b, id: "a" } as Harness] }));
    expect([files().length, runs]).toEqual([0, []]);
    (await on("a", "/nowhere", 150)).left();
    await recoverServerEdits(deps({ getHarness: async () => null, accounts: async () => [b] }));
    expect(runs).toHaveLength(1);
    expect(locked).toEqual(["lock b", "held", "unlock b"]);
    expect(restoredOn).toEqual(["b"]);
    expect([...stored.values()]).toEqual([{ url: "https://a.example.invalid" }]);
    expect(files()).toEqual([]);
  });

  test("R6-S4b: when the accounts cannot be listed, a start keeps the copy of a removed account; with nobody in that folder it goes", async () => {
    (await on("a", "/nowhere", 100)).left();
    await recoverServerEdits(deps({ getHarness: async () => null, accounts: async () => { throw new Error("db"); } }));
    expect([files().length, runs]).toEqual([1, []]);
    expect(logged.join("\n")).toContain("could not be listed");
    await recoverServerEdits(deps({ getHarness: async () => null, accounts: async () => [{ ...b, home: "/elsewhere" } as Harness] }));
    expect([files(), runs]).toEqual([[], []]);
  });

  test("R6-S4c: two spellings of one folder are one home: the edit is put back, and a change through the other spelling drops the copy", async () => {
    const real = path.join(ROOT, `home-real-${n}`);
    const link = path.join(ROOT, `home-link-${n}`);
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    (await on("a", link, 100)).left();
    expect(dropServerEdits(dataDir, { ...ACME, harnessId: "c", home: real })).toBe(1);
    (await on("a", link, 200)).left();
    await recoverServerEdits(deps({ getHarness: async (id) => (id === "a" ? ({ ...harness, home: real } as Harness) : null) }));
    expect(logged.join("\n")).not.toContain("another folder now");
    expect([files(), runs.length]).toEqual([[], 1]);
    // Two files of one server whose homes are spelled two ways (the older one left by another core): one row, its newest.
    const older = await on("a", real, 300);
    older.left();
    const bytes = readFileSync(older.file);
    (await on("b", link, 400)).left();
    writeFileSync(older.file, bytes, { mode: 0o600 });
    expect(files()).toHaveLength(2);
    expect(leftoverServerEdits(dataDir, byId("a", "b"), [])).toMatchObject([{ harnessId: "b", name: "acme" }]);
  });

  test("R7-S1a: a removed account's copy kept for the account in its folder is listed in that one's window, and its Remove there drops it for good", async () => {
    (await on("a", "/nowhere", 100)).left();
    dropHarnessServerEdits(dataDir, "a", { table: nobody(), others: ["/nowhere"] });
    expect(files()).toHaveLength(1);
    expect(leftoverServerEdits(dataDir, [{ id: "b", home: "/nowhere" }], [])).toMatchObject([{ kind: "edit", harnessId: "a", name: "acme", home: "/nowhere" }]);
    // An account that keeps its servers in another folder does not list it, and an account given no folder lists only its own.
    expect(leftoverServerEdits(dataDir, [{ id: "c", home: "/elsewhere" }], [])).toEqual([]);
    expect(leftoverServerEdits(dataDir, [{ id: "b", home: null }], [])).toEqual([]);
    // B's Remove of the row drops it, so the next start puts nothing back.
    expect(dropServerEdits(dataDir, { ...ACME, harnessId: "b", home: "/nowhere" })).toBe(1);
    await recoverServerEdits(deps({ getHarness: async () => null, accounts: async () => [b] }));
    expect([files(), runs]).toEqual([[], []]);
  });

  test("R7-S1a: a live account's copy is listed in the window of the other account in its folder too", async () => {
    (await on("a", "/nowhere", 100)).left();
    expect(leftoverServerEdits(dataDir, [{ id: "b", home: "/nowhere" }], []).map((l) => [l.harnessId, l.name])).toEqual([["a", "acme"]]);
    expect(leftoverServerEdits(dataDir, [{ id: "a", home: "/elsewhere" }], []).map((l) => [l.harnessId, l.name])).toEqual([["a", "acme"]]);
    // A file from before folders were recorded is its writer's alone.
    (await openServerEdit({ dataDir, table: self(), now: () => 200 }, { ...ACME, harnessId: "c", name: "older", old: OLD })).left();
    expect(leftoverServerEdits(dataDir, [{ id: "b", home: "/nowhere" }], []).map((l) => l.name)).toEqual(["acme"]);
  });

  test("R7-S1b: a local copy whose repository could not be told is listed in the window of the other account in its folder", async () => {
    const edit = await openServerEdit({ dataDir, table: self(), now: () => 100 }, { harnessId: "a", scope: "local", cwd: "/work/one", repo: null, home: "/nowhere", name: "acme", old: OLD });
    edit.left();
    expect(leftoverServerEdits(dataDir, [{ id: "b", home: "/nowhere" }], ["/work/two"]).map((l) => [l.harnessId, l.ranIn])).toEqual([["a", "/work/one"]]);
    // And in its own folder's list, as its own account's.
    expect(leftoverServerEdits(dataDir, [{ id: "b", home: "/nowhere" }], ["/work/one"]).map((l) => [l.harnessId, l.ranIn])).toEqual([["a", undefined]]);
    expect(leftoverServerEdits(dataDir, [{ id: "c", home: "/elsewhere" }], ["/work/two"])).toEqual([]);
  });

  test("two accounts in one folder have one set of servers: the newest edit counts, and a change on either drops what the other left", async () => {
    (await on("a", "/nowhere", 100)).left();
    const second = await on("b", "/nowhere", 200);
    expect(files()).toEqual([path.basename(second.file)]);
    second.left();
    expect(dropServerEdits(dataDir, { ...ACME, harnessId: "c", home: "/elsewhere" })).toBe(0);
    expect(dropServerEdits(dataDir, { ...ACME, home: "/nowhere" })).toBe(1);
  });
});

/* ── Review 9 ───────────────────────────────────────────────────────────── */

describe("M2: a put back and the removal of its account", () => {
  test("the account is removed while its entry is put back: the file the put back writes goes once it is done", async () => {
    (await open()).left();
    const base = deps();
    const before = __journalMarksForTest().underWay;
    let removed: string[] = [];
    let during: string[] = [];
    let queued: (() => Promise<unknown>) | null = null;
    await recoverServerEdits(deps({ cli: { ...base.cli, run: async (_h, a) => {
      // The user removes the account now; the removal looks once more when the lock is free.
      dropHarnessServerEdits(dataDir, "a", { others: [], table: nobody(), lockAccount: async (_id, work) => ((queued = work), undefined as never) });
      removed = files();
      await a.beforeSpawn?.();
      await a.onSpawn?.({ pid: CHILD_PID, start: null, cmd: null });
      during = files();
      a.onExit?.(CHILD_PID);
      return { ok: false, exitCode: 1, message: "no" };
    } } }));
    // Neither dropped under the put back nor made again by its notes: one file all along, which the second look takes.
    expect([removed.length, during]).toEqual([1, removed]);
    await queued!();
    for (let i = 0; files().length > 0 && i < 500; i += 1) await Bun.sleep(5);
    expect(files()).toEqual([]);
    expect(__journalMarksForTest().underWay).toBe(before);
  });
});

describe("M3: a Remove of a copy whose repository could not be told", () => {
  const LIVE = { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove foo --scope local" };
  const WT2 = { harnessId: "a", scope: "local", cwd: "/wt2", repo: "/main", name: "foo" } as const;
  const left = async (): Promise<string> => {
    const e = await openServerEdit({ dataDir, table: self() }, { harnessId: "a", scope: "local", cwd: "/wt1", repo: null, name: "foo", old: OLD });
    await e.noteCommand({ pid: CHILD_PID, ...LIVE });
    e.left();
    return e.file;
  };
  test("its command in the other worktree is asked about, and is waited for and ended first", async () => {
    await left();
    let alive = true;
    const signals: string[] = [];
    const running: ProcessTable = {
      ...nobody(),
      read: async (pid) => (pid === CHILD_PID && alive ? { pid, ppid: 1, ...LIVE } : null),
      list: async () => (alive ? [{ pid: CHILD_PID, ppid: 1, ...LIVE }] : []),
      signal: (pid, signal) => {
        signals.push(`${pid} ${signal}`);
        alive = false;
      },
    };
    const waits = { dataDir, table: running, commandWaitMs: 30, pollMs: 5 };
    // This worktree's own server has nothing to do with it.
    expect((await serverEditsRunning(waits, WT2)).commands).toEqual([]);
    expect((await serverEditsRunning(waits, WT2, new Set(), { repoUnknown: true })).commands).toMatchObject([{ pid: CHILD_PID }]);
    const settled = await settleServerEdits(waits, WT2, { repoUnknown: true });
    expect([signals, settled.size]).toEqual([[`${CHILD_PID} SIGTERM`], 1]);
    expect((await serverEditsRunning(waits, WT2, settled, { repoUnknown: true })).commands).toEqual([]);
    expect(dropServerEdits(dataDir, WT2, { repoUnknown: true })).toBe(1);
    expect(files()).toEqual([]);
  });

  test("the trace of another worktree's command is not taken either while it runs, and a file that cannot be read refuses the drop", async () => {
    const t = await openServerCommand({ dataDir, table: { ...nobody(), read: async () => "lookup-failed" } }, { harnessId: "a", scope: "local", cwd: "/wt1", repo: null, name: "foo" });
    await t.noteCommand({ pid: CHILD_PID, ...LIVE });
    await t.done();
    const unsure = { dataDir, table: table("lookup-failed"), commandWaitMs: 10, pollMs: 5 };
    expect((await serverEditsRunning(unsure, WT2, await settleServerEdits(unsure, WT2, { repoUnknown: true }), { repoUnknown: true })).commands).toMatchObject([{ pid: CHILD_PID }]);
    chmodSync(leftByAnotherCore(recordIn(t.file), 2), 0o000);
    expect(() => dropServerEdits(dataDir, WT2, { repoUnknown: true })).toThrow(UnreadServerEdits);
    expect(files()).toHaveLength(2);
  });
});

describe("M4: an edit that is done while a command of its own may still run", () => {
  const LIVE = { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp add-json acme - --scope user" };
  const NEXT = { url: "https://next.example.invalid/mcp" };
  const alone = () => table(new Map([[process.pid, ME], [CHILD_PID, LIVE]]));

  test("its file stays with what is stored now, and goes once a later change finds the command gone", async () => {
    const edit = await openServerEdit({ dataDir, table: alone() }, { ...ACME, old: OLD });
    await edit.noteSpawning();
    await edit.noteCommand({ pid: CHILD_PID, ...LIVE });
    // Stopped after its time, and what it was to do is seen done: nobody saw it end.
    await edit.done(NEXT);
    expect(files()).toHaveLength(1);
    expect(recordIn(edit.file)).toMatchObject({ ended: true, old: NEXT, commands: [{ pid: CHILD_PID }], spawning: null });
    expect(leftoverServerEdits(dataDir, byId("a"), [])).toMatchObject([{ kind: "taken-over", name: "acme" }]);
    expect((await serverEditsRunning({ dataDir, table: alone() }, ACME)).commands).toMatchObject([{ pid: CHILD_PID }]);
    expect((await serverEditsRunning({ dataDir, table: self() }, ACME)).commands).toEqual([]);
  });

  test("beside one taken over from an earlier edit, both stay", async () => {
    const both = table(new Map([[process.pid, ME], [CHILD_PID, LIVE], [CHILD_PID + 1, { ...LIVE, cmd: "/bin/claude mcp remove acme" }]]));
    const first = await openServerEdit({ dataDir, table: both }, { ...ACME, old: OLD });
    await first.noteCommand({ pid: CHILD_PID + 1, start: LIVE.start, cmd: "/bin/claude mcp remove acme" });
    first.left();
    const second = await openServerEdit({ dataDir, table: both }, { ...ACME, old: OLD });
    await second.noteCommand({ pid: CHILD_PID, ...LIVE });
    await second.done(NEXT);
    expect((recordIn(second.file).commands as { pid: number }[]).map((c) => c.pid).sort()).toEqual([CHILD_PID, CHILD_PID + 1]);
  });

  test("one that was seen to end, or is gone, keeps no file", async () => {
    for (const how of ["seen", "gone"] as const) {
      const edit = await openServerEdit({ dataDir, table: how === "seen" ? alone() : self() }, { ...ACME, old: OLD });
      await edit.noteCommand({ pid: CHILD_PID, ...LIVE });
      if (how === "seen") edit.noteExit(CHILD_PID);
      await edit.done(NEXT);
      expect([how, files()]).toEqual([how, []]);
    }
  });
});

test("S8: the folder a file names is compared as it is written, and never looked up", async () => {
  const real = path.join(ROOT, `planted-${n}`);
  const link = path.join(ROOT, `planted-link-${n}`);
  mkdirSync(real, { recursive: true });
  symlinkSync(real, link);
  const edit = await openServerEdit({ dataDir, table: self() }, { ...ACME, home: link, old: OLD });
  edit.left();
  // Agetor's own file holds the real path, whichever way the account spells its folder.
  expect(recordIn(edit.file).home).toBe(real);
  expect(leftoverServerEdits(dataDir, [{ id: "b", home: link }], [])).toHaveLength(1);
  // A path somebody wrote into a file is not followed to where it leads.
  leftByAnotherCore({ ...recordIn(edit.file), home: link }, 3);
  unlinkSync(edit.file);
  expect(leftoverServerEdits(dataDir, [{ id: "b", home: real }], [])).toEqual([]);
});

test("S10: a removed account's command is waited for once, though the removal looks twice", async () => {
  const CHILD = { start: "2026-12-17T00:00:05Z", cmd: "/bin/claude mcp remove acme --scope user" };
  const edit = await open();
  await edit.noteCommand({ pid: CHILD_PID, ...CHILD });
  edit.left();
  let alive = true;
  const signals: string[] = [];
  const once: ProcessTable = {
    ...nobody(),
    read: async (pid) => (pid === CHILD_PID && alive ? { pid, ppid: 1, ...CHILD } : null),
    list: async () => (alive ? [{ pid: CHILD_PID, ppid: 1, ...CHILD }] : []),
    // Ends a moment after it was asked to.
    signal: (pid, signal) => {
      signals.push(`${pid} ${signal}`);
      setTimeout(() => (alive = false), 30);
    },
  };
  dropHarnessServerEdits(dataDir, "a", { others: [], table: once, commandWaitMs: 30, pollMs: 5, lockAccount: async (_id, work) => work() });
  await Bun.sleep(0);
  expect(__journalMarksForTest().waitedFor).toBe(1);
  for (let i = 0; (files().length > 0 || __journalMarksForTest().waitedFor > 0) && i < 500; i += 1) await Bun.sleep(10);
  expect([files(), signals, __journalMarksForTest().waitedFor]).toEqual([[], [`${CHILD_PID} SIGTERM`], 0]);
});

describe("S20: a file that could not tell its repository, and one that could", () => {
  const OLD0 = { url: "https://old0.example.invalid" };
  const NEW1 = { url: "https://new1.example.invalid" };
  const unknownOf = (at: number, cwd: string) => openServerEdit({ dataDir, table: self(), now: () => at }, { harnessId: "a", scope: "local", cwd, repo: null, name: "acme", old: OLD0 });

  test("are edits of one server: only the newest is put back, and the older one goes with it", async () => {
    const older = await unknownOf(100, "/wt1");
    older.left();
    const bytes = readFileSync(older.file);
    (await open({ scope: "local", cwd: "/wt2", repo: "/main", old: NEW1, at: 200 })).left();
    writeFileSync(older.file, bytes, { mode: 0o600 });
    expect(files()).toHaveLength(2);
    const config = { ...deps().config!, resolveRepoRoots: async (cwd: string) => ({ top: cwd, main: "/main", bare: false }) };
    await recoverServerEdits(deps({ config }));
    expect([runs.map((r) => JSON.parse(r.stdin!)), files()]).toEqual([[NEW1], []]);
  });

  test("the folder is gone: another change in it says the repository, so the newest waits for nothing and is put back there", async () => {
    // The older one knew it; the newer one, in the same folder, did not.
    (await open({ scope: "local", cwd: "/wt1", repo: "/main", old: OLD0, at: 100 })).left();
    const [first] = files().map((f) => path.join(dataDir, SERVER_EDITS_DIR, f));
    const bytes = readFileSync(first!);
    const newer = await openServerEdit({ dataDir, table: self(), now: () => 200 }, { harnessId: "a", scope: "local", cwd: "/wt1", repo: null, name: "acme", old: NEW1 });
    newer.left();
    writeFileSync(first!, bytes, { mode: 0o600 });
    await recoverServerEdits(deps({ folderExists: async (f) => f !== "/wt1" }));
    expect([runs.map((r) => [r.cwd, JSON.parse(r.stdin!)]), files()]).toEqual([[["/main", NEW1]], []]);
  });
});

test("N3: an edit starts only when the notes of its commands fit into its file too, and a command line too long for one is known by its pid", async () => {
  const sized = (bytes: number) => ({ command: "x", args: ["y".repeat(bytes)] });
  expect(await open({ old: sized(FILE_MAX_BYTES - 2_000) }).then(() => null, (e: unknown) => e)).toBeInstanceOf(ServerEditTooBig);
  const edit = await open({ old: sized(FILE_MAX_BYTES - 60_000) });
  for (const pid of [CHILD_PID - 1, CHILD_PID, CHILD_PID + 1]) await edit.noteCommand({ pid, start: "2026-12-17T00:00:05Z", cmd: `/bin/claude ${"z".repeat(30_000)}` });
  edit.left();
  expect(statSync(edit.file).size).toBeLessThanOrEqual(FILE_MAX_BYTES);
  expect(leftoverServerEdits(dataDir, byId("a"), []).map((l) => l.name)).toEqual(["acme"]);
  expect((recordIn(edit.file).commands as { cmd: unknown }[]).map((c) => c.cmd)).toEqual([null, null, null]);
});

test("N4: what is known of a file goes with the file, whoever deleted it", async () => {
  leftoverServerEdits(dataDir, byId("a"), []);
  const before = __journalMarksForTest().endedHere;
  const [mine, other] = [await open(), await open({ name: "beta" })];
  mine.left();
  other.left();
  expect(__journalMarksForTest().endedHere).toBe(before + 2);
  dropServerEdits(dataDir, ACME);
  expect(__journalMarksForTest().endedHere).toBe(before + 1);
  unlinkSync(other.file);
  leftoverServerEdits(dataDir, byId("a"), []);
  expect(__journalMarksForTest().endedHere).toBe(before);
});
