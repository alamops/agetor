/**
 * known-repos.ts: what git said before about the folders Agetor starts Claude in, for when git cannot say it now
 * (docs/architecture/claude-extensions.md). Git and the real path are stand-ins a test sets per folder, and the remembered list
 * (`claudeExt:repos`) is a store of the test's own, so no test here starts git or writes the shared database. Every Git that
 * "cannot say" answers `unknown`, as `lookupRepoRoots` does where macOS refuses it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RepoLookup } from "../claude-trust.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { KnownReposDeps } from "./known-repos.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-known-repos-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");

const { makeKnownRepos } = await import("./known-repos.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const KNOWN_KEY = "claudeExt:repos";
type KnownTask = Awaited<ReturnType<KnownReposDeps["getTask"]>>;
type Entry = { dir: string; top: string; main: string; bare: boolean };

let seq = 0;
/**
 * A task made in `src`, whose worktree is `tree`, and two repositories `one` and `two`. `git` is what git says now of each folder
 * (`unknown` for one it is not asked about), `real` the real path of a folder (itself unless set; null: it cannot be read).
 */
function world(o: { getDelay?: () => Promise<void> } = {}) {
  const dir = path.join(ROOT, `w${(seq += 1)}`);
  const [src, one, two] = [path.join(dir, "src"), path.join(dir, "one"), path.join(dir, "two")];
  const tree = path.join(dir, "trees", "t1", "a");
  const next = path.join(dir, "trees", "t1", "b");
  const git = new Map<string, RepoLookup>();
  const real = new Map<string, string | null>();
  const kept = new Map<string, string>();
  const asked: string[] = [];
  const task = { workdir: src, worktreePath: tree, repositories: [], multiRepo: false } as NonNullable<KnownTask>;
  const resolve = makeKnownRepos({
    lookupRepoRoots: async (folder) => {
      asked.push(folder);
      return git.get(folder) ?? "unknown";
    },
    taskDirRealpath: async (folder) => (real.has(folder) ? real.get(folder)! : folder),
    preferences: {
      get: async (key) => {
        // What was there when it was asked for, handed back a turn of the event loop later (a database worker's round trip).
        const value = kept.get(key) ?? null;
        await o.getDelay?.();
        return value;
      },
      set: async (key, value) => void kept.set(key, value),
    },
    getTask: async (id) => (id === "t1" ? task : null),
  });
  const entries = (): Entry[] => JSON.parse(kept.get(KNOWN_KEY) ?? "[]") as Entry[];
  const mains = (): [string, string][] => entries().map((k) => [k.dir, k.main]);
  /** Git answers for every folder of the task as checkouts of `repo` (the worktree its own top, the source folder the main one's). */
  const says = (repo: string, folders: { src?: string; tree?: string } = {}): void => {
    git.set(src, { top: repo, main: folders.src ?? repo, bare: false });
    git.set(tree, { top: tree, main: folders.tree ?? repo, bare: false });
  };
  return { dir, src, one, two, tree, next, git, real, asked, task, resolve, entries, mains, says };
}

describe("what is remembered of a task's source folder", () => {
  test("R5-S2j: a source folder now holding another repository is asked about again, and the task's next worktree gets that repository", async () => {
    const w = world();
    w.says(w.one);
    await w.resolve(w.tree, "t1");
    // The worktree needs no entry of its own: its source folder's says it.
    expect(w.mains()).toEqual([[w.src, w.one]]);

    // The source folder was replaced by a checkout of another repository, and the task's worktree was cut from that one.
    w.says(w.two);
    w.asked.length = 0;
    expect(await w.resolve(w.tree, "t1")).toEqual({ top: w.tree, main: w.two, bare: false });
    // The kept entry named another main checkout than git does now, so git was asked about the source folder again.
    expect(w.asked).toEqual([w.tree, w.src]);
    expect(w.mains()).toEqual([[w.src, w.two]]);

    // Git cannot say now. The task's next worktree, which git never spoke of, is in the repository the folder holds now.
    w.git.clear();
    w.task.worktreePath = w.next;
    expect(await w.resolve(w.next, "t1")).toEqual({ top: w.next, main: w.two, bare: false, recalled: "unknown" });
  });

  test("R5-S2j: a worktree replaced by a checkout of another repository keeps an entry of its own, not the old repository's key", async () => {
    const w = world();
    w.says(w.one);
    await w.resolve(w.tree, "t1");
    expect(w.mains()).toEqual([[w.src, w.one]]);

    // The worktree's folder now holds a checkout of `two`; the source folder is still a checkout of `one`.
    w.says(w.one, { tree: w.two });
    w.asked.length = 0;
    expect(await w.resolve(w.tree, "t1")).toEqual({ top: w.tree, main: w.two, bare: false });
    expect(w.asked).toEqual([w.tree, w.src]);
    expect(w.mains()).toEqual([[w.src, w.one], [w.tree, w.two]]);

    // Where git cannot say it, the worktree is still in `two`: the source folder's `one` is not its key.
    w.git.clear();
    expect(await w.resolve(w.tree, "t1")).toEqual({ top: w.tree, main: w.two, bare: false, recalled: "unknown" });
  });

  test("a source folder whose entry already names git's main checkout is not asked about again", async () => {
    const w = world();
    w.says(w.one);
    await w.resolve(w.tree, "t1");
    w.asked.length = 0;
    await w.resolve(w.tree, "t1");
    expect(w.asked).toEqual([w.tree]);
    expect(w.mains()).toEqual([[w.src, w.one]]);
  });
});

describe("what is answered where git cannot say", () => {
  test("R5-S2k: the worktree's real path that cannot be read gives no answer, never the task's folder as it was given", async () => {
    const w = world();
    w.says(w.one);
    await w.resolve(w.tree, "t1");
    w.git.clear();

    // Git names a worktree by its real path, which is the answer's top.
    const realTree = path.join(w.dir, "real", "a");
    w.real.set(w.tree, realTree);
    expect(await w.resolve(w.tree, "t1")).toEqual({ top: realTree, main: w.one, bare: false, recalled: "unknown" });

    // It cannot be read now: "not known", not the folder as the task gave it.
    w.real.set(w.tree, null);
    expect(await w.resolve(w.tree, "t1")).toBe("unknown");
  });
});

describe("the edits of the remembered list", () => {
  test("R5-S2l: notes written at once run one at a time, and none is lost", async () => {
    // Each read of the store hands back what it held when it was asked, a turn of the event loop later: two edits that ran side by
    // side would each write the list they read, without the other's entry.
    const w = world({ getDelay: () => new Promise<void>((done) => setImmediate(done)) });
    const folders = ["a", "b", "c", "d"].map((name) => path.join(w.dir, "plain", name));
    for (const folder of folders) w.git.set(folder, { top: folder, main: folder, bare: false });
    expect(folders).toHaveLength(4);

    await Promise.all(folders.map((folder) => w.resolve(folder)));

    expect(w.entries().map((k) => k.dir).sort()).toEqual([...folders].sort());
    // Each is found again by itself where git cannot say.
    w.git.clear();
    for (const folder of folders) expect(await w.resolve(folder)).toEqual({ top: folder, main: folder, bare: false, recalled: "unknown" });
  });
});
