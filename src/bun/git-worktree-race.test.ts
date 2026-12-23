/**
 * Two git commands in one repository at the same time, one of them adding a worktree (git-worktree-race.ts). The window git leaves
 * open is too short to hit on purpose, so most of these hold it open: a registered worktree whose `commondir` is still empty.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "../shared/types.ts";
import { coreSpawnSync } from "./core-spawn.ts";
import { IS_WINDOWS } from "./platform.ts";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

setDefaultTimeout(30_000);

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "PATH"]);
const ROOT = realpathSync.native(mkdtempSync(path.join(tmpdir(), "agetor-wt-race-")));
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
const REAL_GIT = Bun.which("git")!;

const { isWorktreeRaceError, WORKTREE_RACE_WAITS_MS } = await import("./git-worktree-race.ts");
const wt = await import("./worktree.ts");
const { lookupRepoRoots } = await import("./claude-trust.ts");

beforeAll(async () => {
  await import("./db.ts");
});
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

function git(args: string[], cwd: string): string {
  const res = coreSpawnSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

let seq = 0;
function makeRepo(): string {
  const dir = path.join(ROOT, `repo-${(seq += 1)}`);
  mkdirSync(dir);
  git(["init", "-q", "-b", "main"], dir);
  git(["commit", "-q", "--allow-empty", "-m", "first"], dir);
  return dir;
}

const task = (workdir: string, over: Partial<Task> = {}): Task => ({
  id: crypto.randomUUID(),
  title: "t",
  prompt: "p",
  isolation: "worktree",
  branch: `task/${(seq += 1)}`,
  branchSource: "created",
  worktreePath: null,
  baseRef: null,
  workdir,
  ...over,
}) as Task;

/** Another program's worktree of `repo`, as it is in the middle of `git worktree add`. `finish` is the rest of the add. */
function halfMadeWorktree(repo: string): { file: string; finish: () => void; finishInShell: string } {
  git(["worktree", "add", "-q", "-b", "other", path.join(ROOT, `other-${(seq += 1)}`)], repo);
  const id = git(["-C", path.join(ROOT, `other-${seq}`), "rev-parse", "--path-format=absolute", "--git-dir"], repo);
  const file = path.join(id, "commondir");
  const whole = readFileSync(file);
  writeFileSync(file, "");
  return { file, finish: () => writeFileSync(file, whole), finishInShell: `echo "${whole.toString().trim()}" > "${file}"` };
}

/** Runs the shell line `then` once, after the first `git worktree add` of `during` lost the race and before its leftover branch is deleted. */
async function afterFirstLostTry<T>(then: string, during: () => Promise<T>): Promise<T> {
  const bin = path.join(ROOT, `bin-${(seq += 1)}`);
  mkdirSync(bin);
  const done = path.join(bin, "done");
  writeFileSync(path.join(bin, "git"), `#!/bin/sh
REAL="${REAL_GIT}"
if [ "$1 $2" = "update-ref -d" ] && mkdir "${done}" 2>/dev/null; then ${then}; fi
exec "$REAL" "$@"
`);
  chmodSync(path.join(bin, "git"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  try {
    const result = await during();
    expect(existsSync(done)).toBe(true);
    return result;
  } finally {
    process.env.PATH = before;
  }
}

/** Finishes that add while the retries of `during` are waiting. */
async function finishSoon<T>(half: { finish: () => void }, during: () => Promise<T>): Promise<T> {
  const timer = setTimeout(half.finish, 100);
  try {
    return await during();
  } finally {
    clearTimeout(timer);
  }
}

test("git's words for the race are recognized in any language and with either slash, and nothing else is", () => {
  expect(isWorktreeRaceError("fatal: failed to read .git/worktrees/1c09-a8/commondir: Undefined error: 0")).toBe(true);
  expect(isWorktreeRaceError("Preparing worktree (new branch 'x')\nfatal: falha ao ler worktrees/a/commondir: Success")).toBe(true);
  expect(isWorktreeRaceError("fatal: failed to read C:\\r\\.git\\worktrees\\a\\commondir: No error")).toBe(true);
  expect(isWorktreeRaceError("fatal: a branch named 'worktrees/a/commondir' already exists")).toBe(false);
  expect(isWorktreeRaceError("fatal: '/x/worktrees/a' already exists")).toBe(false);
});

describe("while another program is adding a worktree", () => {
  test("a task still gets its worktree, on its own branch and not a -2 of it", async () => {
    const repo = makeRepo();
    const t = task(repo);
    const made = await finishSoon(halfMadeWorktree(repo), () => wt.prepareWorkdir(t));
    if ("error" in made) throw new Error(made.error);
    expect(made.branch).toBe(t.branch);
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"], made.cwd)).toBe(t.branch!);
    expect(git(["branch", "--list", "task/*"], repo).split("\n")).toHaveLength(1);
  });

  // The stand-in is a shell script.
  test.skipIf(IS_WINDOWS)("a branch another program moved meanwhile under that name stays as it is, and the task takes the next free name", async () => {
    const repo = makeRepo();
    const base = git(["rev-parse", "HEAD"], repo);
    const theirs = git(["commit-tree", "-p", base, "-m", "theirs", `${base}^{tree}`], repo);
    const half = halfMadeWorktree(repo);
    const t = task(repo, { baseRef: base });
    const made = await afterFirstLostTry(`"$REAL" update-ref "refs/heads/${t.branch}" ${theirs}; ${half.finishInShell}`, () => wt.prepareWorkdir(t));
    if ("error" in made) throw new Error(made.error);
    expect(made.branch).toBe(`${t.branch}-2`);
    expect(git(["rev-parse", "HEAD"], made.cwd)).toBe(base);
    expect(git(["rev-parse", t.branch!], repo)).toBe(theirs);
  });

  test.skipIf(IS_WINDOWS)("a HEAD that moves between two tries does not cost the task its name", async () => {
    const repo = makeRepo();
    const base = git(["rev-parse", "HEAD"], repo);
    const second = git(["commit-tree", "-p", base, "-m", "second", `${base}^{tree}`], repo);
    const half = halfMadeWorktree(repo);
    const t = task(repo);
    const made = await afterFirstLostTry(`"$REAL" update-ref refs/heads/main ${second}; ${half.finishInShell}`, () => wt.prepareWorkdir(t));
    if ("error" in made) throw new Error(made.error);
    expect(git(["rev-parse", "HEAD"], repo)).toBe(second);
    expect(made.branch).toBe(t.branch);
    expect(git(["rev-parse", "HEAD"], made.cwd)).toBe(base);
  });

  // The hook is a shell script.
  test.skipIf(IS_WINDOWS)("a finished checkout whose post-checkout hook lost the race keeps its branch", async () => {
    const repo = makeRepo();
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    mkdirSync(path.dirname(hook), { recursive: true });
    // The add itself must not lose it: the hook empties the file, as another add starting just then would.
    const half = halfMadeWorktree(repo);
    half.finish();
    writeFileSync(hook, `#!/bin/sh\n: > "${half.file}"\n"${REAL_GIT}" worktree list >/dev/null || exit 1\n`);
    chmodSync(hook, 0o755);
    const t = task(repo);
    const made = await wt.prepareWorkdir(t);
    half.finish();
    expect("error" in made && isWorktreeRaceError(made.error)).toBe(true);
    expect(git(["branch", "--list", "--format=%(refname:short)", t.branch!], repo)).toBe(t.branch!);
  });

  test("the branch of a deleted task is really deleted", async () => {
    const repo = makeRepo();
    const t = task(repo);
    const made = await wt.prepareWorkdir(t);
    if ("error" in made) throw new Error(made.error);
    await finishSoon(halfMadeWorktree(repo), () => wt.removeWorktree({ ...t, worktreePath: made.worktreePath }));
    expect(existsSync(made.worktreePath!)).toBe(false);
    expect(git(["branch", "--list", t.branch!], repo)).toBe("");
  });

  test("the repository of a folder can still be told, so Claude's launch is not refused", async () => {
    const repo = makeRepo();
    const found = await finishSoon(halfMadeWorktree(repo), () => lookupRepoRoots(repo));
    expect(found).toMatchObject({ top: repo, main: repo });
  });

  test("a registration a crash left broken for good is still reported, after the last try", async () => {
    const repo = makeRepo();
    halfMadeWorktree(repo);
    const started = performance.now();
    const t = task(repo);
    const made = await wt.prepareWorkdir(t);
    expect("error" in made && isWorktreeRaceError(made.error)).toBe(true);
    expect(existsSync(path.join(repo, ".git", "refs", "heads", ...t.branch!.split("/")))).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(WORKTREE_RACE_WAITS_MS.reduce((a, b) => a + b, 0) - 5);
  });
});

/** A `git` first on PATH that notes in `overlaps` every `worktree add` or `prune` that begins while another one runs. */
function plantOverlapDetector(): { overlaps: string; seen: string } {
  const bin = path.join(ROOT, `bin-${(seq += 1)}`);
  mkdirSync(bin);
  const [busy, overlaps, seen] = ["busy", "overlaps", "seen"].map((n) => path.join(bin, n)) as [string, string, string];
  writeFileSync(path.join(bin, "git"), `#!/bin/sh
case "$1 $2" in "worktree add"|"worktree prune") ;; *) exec "${REAL_GIT}" "$@";; esac
echo "$2" >> "${seen}"
mkdir "${busy}" 2>/dev/null || { echo "$2" >> "${overlaps}"; exec "${REAL_GIT}" "$@"; }
sleep 0.05
"${REAL_GIT}" "$@"
code=$?
rmdir "${busy}"
exit $code
`);
  chmodSync(path.join(bin, "git"), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  return { overlaps, seen };
}

// The stand-in is a shell script.
test.skipIf(IS_WINDOWS)("tasks started together in one repository add their worktrees one at a time, a subfolder and a linked worktree included", async () => {
  const repo = makeRepo();
  const sub = path.join(repo, "sub");
  mkdirSync(sub);
  const linked = path.join(ROOT, `linked-${(seq += 1)}`);
  git(["worktree", "add", "-q", "-b", "linked", linked], repo);
  const before = process.env.PATH;
  const { overlaps, seen } = plantOverlapDetector();
  try {
    const tasks = [repo, sub, linked, repo, repo, linked].map((dir) => task(dir));
    const made = await Promise.all([...tasks.map((t) => wt.prepareWorkdir(t)), wt.pruneWorktrees(repo).then(() => null)]);
    expect(made.slice(0, -1).map((m) => (m && "error" in m ? m.error : m?.branch))).toEqual(tasks.map((t) => t.branch));
  } finally {
    process.env.PATH = before;
  }
  // Six adds, each after its own prune, and the one prune of its own.
  expect(readFileSync(seen, "utf8").trim().split("\n")).toHaveLength(13);
  expect(existsSync(overlaps)).toBe(false);
});
