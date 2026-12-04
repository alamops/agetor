import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Task } from "../shared/types.ts";

// Top level, before anything imports db.ts (CLAUDE.md § Persistence).
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-wtroot-data-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const SCRATCH = mkdtempSync(path.join(tmpdir(), "agetor-wtroot-scratch-"));
const noRepo = async () => null;

function scratchDir(name: string): string {
  return path.join(SCRATCH, `${name}-${randomUUID().slice(0, 8)}`);
}

async function git(args: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  await proc.exited;
}

async function makeRepo(): Promise<string> {
  const repo = mkdtempSync(path.join(SCRATCH, "repo-"));
  await git(["init", "-b", "main"], repo);
  await git(["config", "user.email", "test@example.com"], repo);
  await git(["config", "user.name", "test"], repo);
  writeFileSync(path.join(repo, "README"), "hi\n");
  await git(["add", "."], repo);
  await git(["commit", "-m", "init"], repo);
  return repo;
}

function fakeTask(overrides: Partial<Task> & { workdir: string }): Task {
  return {
    id: randomUUID(),
    title: "Fix the thing",
    prompt: "p",
    column: "ready",
    agent: "claude-code",
    isolation: "worktree",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: null,
    effort: null,
    speed: "off", maxMode: false, opencodeServer: "shared",
    references: [], backlog: [], plans: [], draft: null,
    runId: null,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

async function resetSetting(): Promise<void> {
  const root = await import("./worktrees-root.ts");
  const { preferences } = await import("./db.ts");
  root.__setWorktreesRootForTests({ root: null, history: [] });
  preferences.delete(root.WORKTREES_ROOT_PREF);
  preferences.delete(root.WORKTREES_ROOT_HISTORY_PREF);
}

afterEach(async () => {
  await resetSetting();
});

afterAll(async () => {
  await resetSetting();
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe("checkWorktreesRootShape", () => {
  const ctx = () => ({
    home: path.join(SCRATCH, "home"),
    dataDir: path.join(SCRATCH, "home", ".agetor"),
    otherRoots: [path.join(SCRATCH, "home", ".agetor", "worktrees")],
  });

  test("accepts an absolute folder and normalizes a trailing slash", async () => {
    const { checkWorktreesRootShape } = await import("./worktrees-root.ts");
    const target = path.join(SCRATCH, "ws");
    expect(checkWorktreesRootShape(`${target}/`, ctx())).toEqual({ ok: true, path: target });
  });

  test("expands ~/ against the home folder", async () => {
    const { checkWorktreesRootShape } = await import("./worktrees-root.ts");
    expect(checkWorktreesRootShape("~/ws", ctx())).toEqual({ ok: true, path: path.join(SCRATCH, "home", "ws") });
  });

  test("refuses empty, relative, dot-segment and .git paths", async () => {
    const { checkWorktreesRootShape } = await import("./worktrees-root.ts");
    for (const bad of ["", "   ", "ws", "./ws", `${SCRATCH}/a/../b`, `${SCRATCH}/./b`, `${SCRATCH}/repo/.git/wt`, `${SCRATCH}/repo/.GIT`]) {
      expect(checkWorktreesRootShape(bad, ctx()).ok).toBe(false);
    }
  });

  test("refuses the disk root, the home folder and its ancestors, and the data dir's ancestors", async () => {
    const { checkWorktreesRootShape } = await import("./worktrees-root.ts");
    const c = ctx();
    for (const bad of ["/", c.home, path.dirname(c.home), c.dataDir]) {
      expect(checkWorktreesRootShape(bad, c).ok).toBe(false);
    }
  });

  test("refuses overlapping another root but accepts being equal to it", async () => {
    const { checkWorktreesRootShape } = await import("./worktrees-root.ts");
    const c = ctx();
    const def = c.otherRoots[0]!;
    expect(checkWorktreesRootShape(path.join(def, "nested"), c).ok).toBe(false);
    expect(checkWorktreesRootShape(def, c)).toEqual({ ok: true, path: def });
    // Inside the data dir but beside the default folder is fine.
    expect(checkWorktreesRootShape(path.join(c.dataDir, "elsewhere"), c).ok).toBe(true);
  });
});

describe("validateWorktreesRoot", () => {
  const ctx = () => ({ home: homedir(), dataDir: DATA_DIR, otherRoots: [path.join(DATA_DIR, "worktrees")] });

  test("accepts a folder that does not exist yet, and an empty one", async () => {
    const { validateWorktreesRoot } = await import("./worktrees-root.ts");
    const missing = scratchDir("missing");
    expect(await validateWorktreesRoot(missing, ctx(), noRepo)).toEqual({ ok: true, value: { path: missing, exists: false } });
    const empty = scratchDir("empty");
    mkdirSync(empty);
    writeFileSync(path.join(empty, ".DS_Store"), "");
    expect(await validateWorktreesRoot(empty, ctx(), noRepo)).toEqual({ ok: true, value: { path: empty, exists: true } });
  });

  test("refuses a file and a folder that already holds something", async () => {
    const { validateWorktreesRoot } = await import("./worktrees-root.ts");
    const file = scratchDir("file");
    writeFileSync(file, "x");
    expect((await validateWorktreesRoot(file, ctx(), noRepo)).ok).toBe(false);
    const busy = scratchDir("busy");
    mkdirSync(path.join(busy, "my-project"), { recursive: true });
    const r = await validateWorktreesRoot(busy, ctx(), noRepo);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("empty");
  });

  test("accepts a non-empty folder that carries the marker (used before)", async () => {
    const { validateWorktreesRoot, WORKTREES_ROOT_MARKER } = await import("./worktrees-root.ts");
    const used = scratchDir("used");
    mkdirSync(path.join(used, randomUUID()), { recursive: true });
    writeFileSync(path.join(used, WORKTREES_ROOT_MARKER), "");
    expect((await validateWorktreesRoot(used, ctx(), noRepo)).ok).toBe(true);
  });

  test("refuses a folder under a file (it can never be created)", async () => {
    const { validateWorktreesRoot } = await import("./worktrees-root.ts");
    const file = scratchDir("blocker");
    writeFileSync(file, "x");
    expect((await validateWorktreesRoot(path.join(file, "ws"), ctx(), noRepo)).ok).toBe(false);
  });

  test("refuses a folder inside a git work tree or a .git folder (real git)", async () => {
    const { validateWorktreesRoot } = await import("./worktrees-root.ts");
    const repo = await makeRepo();
    const inside = await validateWorktreesRoot(path.join(repo, "workspaces"), ctx());
    expect(inside.ok).toBe(false);
    if (!inside.ok) expect(inside.error).toContain("git repository");
    // A bare repository has no `.git` segment, only git can tell.
    const bare = mkdtempSync(path.join(SCRATCH, "bare-"));
    await git(["init", "--bare"], bare);
    const inBare = await validateWorktreesRoot(path.join(bare, "ws"), ctx());
    expect(inBare.ok).toBe(false);
  });

  test("a folder outside any repository passes the real git probe", async () => {
    const { validateWorktreesRoot } = await import("./worktrees-root.ts");
    expect((await validateWorktreesRoot(scratchDir("plain"), ctx())).ok).toBe(true);
  });
});

describe("adoptWorktreesRoot", () => {
  test("creates the folder and writes the marker", async () => {
    const { adoptWorktreesRoot, WORKTREES_ROOT_MARKER } = await import("./worktrees-root.ts");
    const target = path.join(scratchDir("adopt"), "nested");
    expect(adoptWorktreesRoot(target)).toBeNull();
    expect(readFileSync(path.join(target, WORKTREES_ROOT_MARKER), "utf8")).toContain("task workspaces");
    expect(adoptWorktreesRoot(target)).toBeNull(); // idempotent
  });

  test("refuses a symlink planted at the marker's name", async () => {
    const { adoptWorktreesRoot, WORKTREES_ROOT_MARKER } = await import("./worktrees-root.ts");
    const target = scratchDir("planted");
    mkdirSync(target);
    const elsewhere = scratchDir("elsewhere");
    writeFileSync(elsewhere, "keep");
    symlinkSync(elsewhere, path.join(target, WORKTREES_ROOT_MARKER));
    expect(adoptWorktreesRoot(target)).not.toBeNull();
    expect(readFileSync(elsewhere, "utf8")).toBe("keep");
  });

  test("reports a folder that isn't writable", async () => {
    const { adoptWorktreesRoot } = await import("./worktrees-root.ts");
    const target = scratchDir("readonly");
    mkdirSync(target);
    chmodSync(target, 0o500);
    try {
      expect(adoptWorktreesRoot(target)).toContain("writable");
    } finally {
      chmodSync(target, 0o700);
    }
  });
});

describe("setWorktreesRoot / loadWorktreesRoot", () => {
  test("defaults to <dataDir>/worktrees", async () => {
    const root = await import("./worktrees-root.ts");
    expect(root.worktreesDir()).toBe(path.join(DATA_DIR, "worktrees"));
    expect(root.worktreesRootInfo()).toMatchObject({ isDefault: true, previous: [] });
  });

  test("a set folder is used for new worktrees, stored, and survives a reload", async () => {
    const root = await import("./worktrees-root.ts");
    const { preferences } = await import("./db.ts");
    const target = scratchDir("custom");
    const res = await root.setWorktreesRoot(target, { probe: noRepo });
    expect(res.ok).toBe(true);
    expect(root.worktreesDir()).toBe(target);
    expect(existsSync(path.join(target, root.WORKTREES_ROOT_MARKER))).toBe(true);
    expect(preferences.get(root.WORKTREES_ROOT_PREF)).toBe(target);

    root.__setWorktreesRootForTests({ root: null, history: [] });
    await root.loadWorktreesRoot({ probe: noRepo, log: () => {} });
    expect(root.worktreesDir()).toBe(target);
  });

  test("switching folders keeps the earlier one owned; resetting returns to the default", async () => {
    const root = await import("./worktrees-root.ts");
    const first = scratchDir("first");
    const second = scratchDir("second");
    expect((await root.setWorktreesRoot(first, { probe: noRepo })).ok).toBe(true);
    expect((await root.setWorktreesRoot(second, { probe: noRepo })).ok).toBe(true);
    expect(root.worktreesDir()).toBe(second);
    expect(root.ownedWorktreesRoots()).toEqual([path.join(DATA_DIR, "worktrees"), second, first]);

    const reset = await root.setWorktreesRoot(null, { probe: noRepo });
    expect(reset.ok && reset.info.isDefault).toBe(true);
    expect(root.worktreesDir()).toBe(path.join(DATA_DIR, "worktrees"));
    expect(root.worktreesRootInfo().previous).toEqual([second, first]);

    // Picking an earlier folder again is allowed (no overlap with itself).
    expect((await root.setWorktreesRoot(first, { probe: noRepo })).ok).toBe(true);
    expect(root.worktreesRootInfo().previous).toEqual([second]);
  });

  test("a refused folder changes nothing", async () => {
    const root = await import("./worktrees-root.ts");
    const { preferences } = await import("./db.ts");
    const res = await root.setWorktreesRoot("relative/path", { probe: noRepo });
    expect(res.ok).toBe(false);
    expect(root.worktreesDir()).toBe(path.join(DATA_DIR, "worktrees"));
    expect(preferences.get(root.WORKTREES_ROOT_PREF)).toBeNull();
  });

  test("the default path itself means 'use the default'", async () => {
    const root = await import("./worktrees-root.ts");
    const res = await root.setWorktreesRoot(path.join(DATA_DIR, "worktrees"), { probe: noRepo });
    expect(res.ok && res.info.isDefault).toBe(true);
  });

  test("a stored folder planted in SQLite is ignored unless it passes validation", async () => {
    const root = await import("./worktrees-root.ts");
    const { preferences } = await import("./db.ts");
    // An existing folder with someone's files and no marker.
    const userFolder = scratchDir("user-folder");
    mkdirSync(path.join(userFolder, "project"), { recursive: true });
    preferences.set(root.WORKTREES_ROOT_PREF, userFolder);
    const logs: string[] = [];
    await root.loadWorktreesRoot({ probe: noRepo, log: (m) => logs.push(m) });
    expect(root.worktreesDir()).toBe(path.join(DATA_DIR, "worktrees"));
    expect(root.ownedWorktreesRoots()).not.toContain(userFolder);
    expect(logs.join("\n")).toContain("ignored");

    // The home folder, outright.
    preferences.set(root.WORKTREES_ROOT_PREF, homedir());
    await root.loadWorktreesRoot({ probe: noRepo, log: () => {} });
    expect(root.ownedWorktreesRoots()).not.toContain(homedir());
  });

  test("an earlier folder is trusted only while it carries the marker", async () => {
    const root = await import("./worktrees-root.ts");
    const { preferences } = await import("./db.ts");
    const marked = scratchDir("marked");
    mkdirSync(marked);
    writeFileSync(path.join(marked, root.WORKTREES_ROOT_MARKER), "");
    const unmarked = scratchDir("unmarked");
    mkdirSync(unmarked);
    preferences.set(root.WORKTREES_ROOT_HISTORY_PREF, JSON.stringify([marked, unmarked, "/", "not json path"]));
    await root.loadWorktreesRoot({ probe: noRepo, log: () => {} });
    expect(root.ownedWorktreesRoots()).toEqual([path.join(DATA_DIR, "worktrees"), marked]);

    preferences.set(root.WORKTREES_ROOT_HISTORY_PREF, "{not json");
    await root.loadWorktreesRoot({ probe: noRepo, log: () => {} });
    expect(root.ownedWorktreesRoots()).toEqual([path.join(DATA_DIR, "worktrees")]);
  });
});

describe("ownership helpers", () => {
  test("owningWorktreesRoot needs strictly-inside unless allowRoot", async () => {
    const root = await import("./worktrees-root.ts");
    const custom = scratchDir("own");
    root.__setWorktreesRootForTests({ root: custom });
    expect(root.owningWorktreesRoot(path.join(custom, "x"))).toBe(custom);
    expect(root.owningWorktreesRoot(custom)).toBeNull();
    expect(root.owningWorktreesRoot(custom, { allowRoot: true })).toBe(custom);
    expect(root.owningWorktreesRoot(path.join(custom, "..", "x"))).toBeNull();
    expect(root.owningWorktreesRoot(`${custom}-sibling/x`)).toBeNull();
    expect(root.isInsideOwnedWorktreesRoot(path.join(DATA_DIR, "worktrees", "t"))).toBe(true);
  });

  test("withOwnedWorktreesRoots appends the owned roots once", async () => {
    const root = await import("./worktrees-root.ts");
    const custom = scratchDir("scan");
    root.__setWorktreesRootForTests({ root: custom });
    const def = path.join(DATA_DIR, "worktrees");
    expect(root.withOwnedWorktreesRoots([def, "/elsewhere/worktrees"])).toEqual([def, "/elsewhere/worktrees", custom]);
  });
});

describe("worktree.ts with a configured workspace folder", () => {
  test("new worktrees land in the configured folder; a task's recorded path is kept", async () => {
    const root = await import("./worktrees-root.ts");
    const { prepareWorkdir, removeWorktree, worktreePath } = await import("./worktree.ts");
    const custom = scratchDir("prepare");
    expect((await root.setWorktreesRoot(custom, { probe: noRepo })).ok).toBe(true);
    const repo = await makeRepo();
    const task = fakeTask({ workdir: repo });
    expect(worktreePath(task)).toBe(path.join(custom, task.id));
    const created = await prepareWorkdir(task);
    if ("error" in created) throw new Error(created.error);
    expect(created.worktreePath).toBe(path.join(custom, task.id));
    expect(existsSync(path.join(created.worktreePath!, "README"))).toBe(true);

    // The setting moves on; the task keeps its folder and still tears down.
    expect((await root.setWorktreesRoot(null, { probe: noRepo })).ok).toBe(true);
    const reused = await prepareWorkdir({ ...task, worktreePath: created.worktreePath, branch: created.branch });
    if ("error" in reused) throw new Error(reused.error);
    expect(reused.worktreePath).toBe(created.worktreePath);
    await removeWorktree({ ...task, worktreePath: created.worktreePath, branch: created.branch });
    expect(existsSync(created.worktreePath!)).toBe(false);
  }, 30_000);

  test("the rm -rf fallback accepts the configured and earlier folders and refuses everything else", async () => {
    const root = await import("./worktrees-root.ts");
    const { removeWorktree } = await import("./worktree.ts");
    const first = scratchDir("fallback-a");
    const second = scratchDir("fallback-b");
    expect((await root.setWorktreesRoot(first, { probe: noRepo })).ok).toBe(true);
    expect((await root.setWorktreesRoot(second, { probe: noRepo })).ok).toBe(true);
    // Not a repository: git can't remove it, only the fallback can.
    const workdir = scratchDir("not-a-repo");
    mkdirSync(workdir);

    const leftover = (base: string) => {
      const dir = path.join(base, randomUUID());
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "f.txt"), "x");
      return dir;
    };
    const inCurrent = leftover(second);
    const inEarlier = leftover(first);
    const outside = leftover(scratchDir("outside"));
    const sneaky = path.join(second, "..", path.basename(outside));
    mkdirSync(sneaky, { recursive: true });

    await removeWorktree(fakeTask({ workdir, worktreePath: inCurrent }));
    await removeWorktree(fakeTask({ workdir, worktreePath: inEarlier }));
    await removeWorktree(fakeTask({ workdir, worktreePath: outside }));
    await removeWorktree(fakeTask({ workdir, worktreePath: second }));
    await removeWorktree(fakeTask({ workdir, worktreePath: sneaky }));

    expect(existsSync(inCurrent)).toBe(false);
    expect(existsSync(inEarlier)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(second)).toBe(true);
    expect(existsSync(path.resolve(sneaky))).toBe(true);
  });

  test("a folder that lost its marker is no longer trusted for the fallback", async () => {
    const root = await import("./worktrees-root.ts");
    const { removeWorktree } = await import("./worktree.ts");
    const old = scratchDir("unmarked-old");
    expect((await root.setWorktreesRoot(old, { probe: noRepo })).ok).toBe(true);
    expect((await root.setWorktreesRoot(null, { probe: noRepo })).ok).toBe(true);
    rmSync(path.join(old, root.WORKTREES_ROOT_MARKER));
    await root.loadWorktreesRoot({ probe: noRepo, log: () => {} });
    const dir = path.join(old, randomUUID());
    mkdirSync(dir);
    const workdir = scratchDir("nr");
    mkdirSync(workdir);
    await removeWorktree(fakeTask({ workdir, worktreePath: dir }));
    expect(existsSync(dir)).toBe(true);
  });

  test("detachWorktree's fallback follows the same rule", async () => {
    const root = await import("./worktrees-root.ts");
    const { detachWorktree } = await import("./worktree.ts");
    const custom = scratchDir("detach");
    expect((await root.setWorktreesRoot(custom, { probe: noRepo })).ok).toBe(true);
    const workdir = scratchDir("nr2");
    mkdirSync(workdir);
    const inside = path.join(custom, randomUUID());
    mkdirSync(inside);
    const outside = scratchDir("detach-outside");
    mkdirSync(outside);
    expect(await detachWorktree(fakeTask({ workdir, worktreePath: inside }), { force: true })).toEqual({ removed: true });
    const kept = await detachWorktree(fakeTask({ workdir, worktreePath: outside }), { force: true });
    expect(kept.removed).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  test("resolveWorktreeRef: a configured folder addresses only task-id children; locate searches every root", async () => {
    const root = await import("./worktrees-root.ts");
    const { resolveWorktreeRef, locateWorktreeRef, WORKTREES_DIR } = await import("./worktree.ts");
    const first = scratchDir("ref-a");
    const second = scratchDir("ref-b");
    expect((await root.setWorktreesRoot(first, { probe: noRepo })).ok).toBe(true);
    const id = randomUUID();
    mkdirSync(path.join(first, id));
    expect((await root.setWorktreesRoot(second, { probe: noRepo })).ok).toBe(true);

    expect(resolveWorktreeRef("my-project").ok).toBe(false);
    expect(resolveWorktreeRef(`my-project__api`).ok).toBe(false);
    const r = resolveWorktreeRef(id);
    expect(r.ok && r.value.path).toBe(path.join(second, id));
    expect(resolveWorktreeRef(id, scratchDir("not-owned")).ok).toBe(false);
    // The default folder keeps accepting any safe id, as before.
    expect(resolveWorktreeRef("legacy-id", WORKTREES_DIR).ok).toBe(true);

    const located = locateWorktreeRef(id);
    expect(located.ok && located.value.path).toBe(path.join(first, id));
    expect(located.ok && located.value.root).toBe(first);
  });

  test("isOwnedRepositoryCheckoutPath and workspacePathFor accept an earlier folder", async () => {
    const root = await import("./worktrees-root.ts");
    const { isOwnedRepositoryCheckoutPath, workspacePathFor } = await import("./worktree.ts");
    const old = scratchDir("ws-old");
    expect((await root.setWorktreesRoot(old, { probe: noRepo })).ok).toBe(true);
    expect((await root.setWorktreesRoot(null, { probe: noRepo })).ok).toBe(true);
    const task = fakeTask({ workdir: path.join(old, "placeholder") });
    const ws = path.join(old, task.id);
    expect(isOwnedRepositoryCheckoutPath(task, "api", path.join(ws, "api"))).toBe(true);
    expect(isOwnedRepositoryCheckoutPath(task, "api", path.join(scratchDir("x"), task.id, "api"))).toBe(false);
    const multi = { ...task, workdir: ws, worktreePath: ws };
    expect(workspacePathFor(multi)).toBe(ws);
    // A row pointing at a root itself is never adopted as a workspace.
    expect(workspacePathFor({ ...task, workdir: old, worktreePath: old })).toBe(path.join(DATA_DIR, "worktrees", task.id));
  });
});

describe("listWorktrees / deleteOrphanWorktree with a configured folder", () => {
  test("only task-id children of a configured folder are listed or deletable", async () => {
    const root = await import("./worktrees-root.ts");
    const { listWorktrees, deleteOrphanWorktree } = await import("./orchestrator.ts");
    const custom = scratchDir("list");
    expect((await root.setWorktreesRoot(custom, { probe: noRepo })).ok).toBe(true);
    const orphanId = randomUUID();
    mkdirSync(path.join(custom, orphanId));
    mkdirSync(path.join(custom, "my-notes"));

    const rows = await listWorktrees();
    const paths = rows.map((r) => r.path);
    expect(paths).toContain(path.join(custom, orphanId));
    expect(paths).not.toContain(path.join(custom, "my-notes"));

    expect(await deleteOrphanWorktree("my-notes")).toMatchObject({ error: "invalid worktree id" });
    expect(existsSync(path.join(custom, "my-notes"))).toBe(true);
    expect(await deleteOrphanWorktree(orphanId)).toEqual({ ok: true });
    expect(existsSync(path.join(custom, orphanId))).toBe(false);
  }, 30_000);
});
