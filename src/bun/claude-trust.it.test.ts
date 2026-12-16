/**
 * Folder trust for Claude launches, every row of docs/plans/agent-host-claude-sdk.md
 * section 7.3, over the real database ops and real temporary git repositories
 * with linked worktrees (the lookup is a `git` child through coreSpawn).
 *
 * T81, the 13 rows of 7.3 and where each is tested: rows 1 to 13 are the tests named "row N" in "section 7.3, row by row"
 * (note 8, an imported session, is the last one there). Row 9 (Stop, delete, archive or a harness switch while the card is open)
 * is tested there on `withdrawClaudeTrust`, and again at the end of this file through the real orchestrator, the Claude driver and
 * a real host, once per way of ending the run. The same rows through the driver's own path (the card, "Trust", "Don't trust",
 * Stop) are claude-sdk-driver-holds.test.ts "T42: Claude's trust is asked before anything launches"; row 7 over a crash of the core is
 * claude-sdk-driver-boot.test.ts "T42: the trust card across a restart of the core".
 */
import { rejectionMessage } from "./rejection-test-util.ts";
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyTmuxChoice } from "../shared/tmux-choice-class.ts";
import { makeRun, makeTask } from "./db-rpc-test-util.ts";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

setDefaultTimeout(90_000);

// Top level, before any import that opens the database.
// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv([
  "AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
  // The last describe runs the real orchestrator against the Claude stub (row 9 through delete, archive and a harness switch).
  "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_HOST_STATE_CHECK_MS", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS",
]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-trust-it-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
process.env.HOME = DATA_DIR;
process.env.GIT_CONFIG_GLOBAL = path.join(DATA_DIR, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
process.env.CLAUDE_STUB_LOG = path.join(DATA_DIR, "claude-stub.log");
process.env.CLAUDE_STUB_STEP_MS = "60";
delete process.env.AGETOR_CLAUDE_DRIVER; // every Claude run is on a host
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.AGETOR_HOST_STATE_CHECK_MS = "600000";

const dbm = await import("./db.ts");
const asyncDb = await import("./db-async.ts");
const { getDbRpc } = await import("./db-rpc.ts");
const ct = await import("./claude-trust.ts");
const { tasks, runs, trust } = dbm;

// Only the rows this file adds are dropped at the end: a blanket delete hides what earlier files left, or exposes it, by order (N34).
let dropNewTasks: (() => void) | undefined;
beforeAll(async () => {
  dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks((await import("./db.ts")).db);
});

afterAll(() => {
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});
afterEach(() => {
  ct.__testing.resetWaiters();
});

// --- fixtures ---------------------------------------------------------------

function git(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const real = (p: string) => realpathSync.native(p);
const tmp = (prefix: string) => mkdtempSync(path.join(tmpdir(), `agetor-trust-${prefix}-`));

/** A repository with one commit. `real` is the key a lookup must give. */
function makeRepo(): { dir: string; key: string } {
  const dir = tmp("repo");
  git(["init"], dir);
  git(["commit", "--allow-empty", "-m", "init"], dir);
  return { dir, key: real(dir) };
}

/** A linked worktree of `repo`, in another folder, as Agetor makes them. */
function addWorktree(repo: string, name: string): string {
  const dir = path.join(tmp("wt"), name);
  git(["worktree", "add", "-b", `b-${name}`, dir], repo);
  return dir;
}

/** A task with a running Claude run. */
function mkRun(overrides: Parameters<typeof makeTask>[0] = {}) {
  const task = makeTask({ workdir: "/tmp", ...overrides });
  tasks.insert(task);
  const run = makeRun(task.id, { status: "running" });
  runs.insert(run);
  return { taskId: task.id, runId: run.id };
}

/** Make `runs.setAwaitingTrust` fail for the runs `failFor` accepts, until the returned function restores it. */
function breakSetAwaitingTrust(failFor: (runId: string) => boolean, message: string): () => void {
  const rpc = getDbRpc() as { call: (m: string, method: string, args: readonly unknown[]) => Promise<unknown> };
  const original = rpc.call;
  rpc.call = (m, method, args) =>
    m === "runs" && method === "setAwaitingTrust" && failFor(String(args[0])) ? Promise.reject(new Error(message)) : original.call(rpc, m, method, args);
  return () => {
    rpc.call = original;
  };
}

const awaiting = (runId: string) => (runs.get(runId) as { awaitingTrust?: boolean } | null)!.awaitingTrust === true;
const tick = () => new Promise<void>((r) => setTimeout(r, 25));

/** A single-folder task (`repositories` empty, the folder is the workdir) or, with several folders, a multi-repository one. */
async function ensure(h: { taskId: string; runId: string }, folders: string[]) {
  return ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: folders.length > 1 ? folders : [], workdir: folders[0]! });
}

async function needCard(h: { taskId: string; runId: string }, folders: string[]) {
  const r = await ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: folders.length > 1 ? folders : [], workdir: folders[0]! });
  if (r.kind !== "needs-card") throw new Error(`expected a card, got ${r.kind}`);
  return r;
}

// --- the lookup --------------------------------------------------------------

describe("the key of a folder is the real path of its main checkout (a git child, never read in-process)", () => {
  test("a repository, a subfolder of it and a linked worktree of it all resolve to the main checkout", async () => {
    const repo = makeRepo();
    mkdirSync(path.join(repo.dir, "sub", "deep"), { recursive: true });
    const wt = addWorktree(repo.dir, "one");
    expect(await ct.resolveTrustKey(repo.dir)).toBe(repo.key);
    expect(await ct.resolveTrustKey(path.join(repo.dir, "sub", "deep"))).toBe(repo.key);
    expect(await ct.resolveTrustKey(wt)).toBe(repo.key);
  });

  test("a symlink to a repository resolves to the repository's real path", async () => {
    const repo = makeRepo();
    const link = path.join(tmp("link"), "alias");
    symlinkSync(repo.dir, link);
    expect(await ct.resolveTrustKey(link)).toBe(repo.key);
  });

  test("a bare repository is its own key", async () => {
    const dir = tmp("bare");
    git(["init", "--bare"], dir);
    expect(await ct.resolveTrustKey(dir)).toBe(real(dir));
  });

  test("a folder outside git is the folder's real path, through a symlink too", async () => {
    const dir = tmp("plain");
    const link = path.join(tmp("link"), "alias");
    symlinkSync(dir, link);
    expect(await ct.resolveTrustKey(dir)).toBe(real(dir));
    expect(await ct.resolveTrustKey(link)).toBe(real(dir));
  });

  test("a repository whose folder name has a newline in it resolves to itself, not to a shorter path", async () => {
    const parent = tmp("nl");
    const dir = path.join(parent, "repo\nHEAD abc");
    mkdirSync(dir);
    git(["init"], dir);
    git(["commit", "--allow-empty", "-m", "init"], dir);
    const wt = path.join(tmp("wt"), "w");
    git(["worktree", "add", "-b", "nl-wt", wt], dir);
    expect(await ct.resolveTrustKey(wt)).toBe(real(dir));
  });

  test("GIT_DIR, GIT_WORK_TREE and the like in the core's own environment do not decide the lookup: two repositories give two keys", async () => {
    const a = makeRepo();
    const b = makeRepo();
    const saved: Record<string, string | undefined> = {};
    const vars = { GIT_DIR: path.join(a.dir, ".git"), GIT_WORK_TREE: a.dir, GIT_COMMON_DIR: path.join(a.dir, ".git"), GIT_CEILING_DIRECTORIES: tmpdir(), GIT_INDEX_FILE: path.join(a.dir, ".git", "index") };
    for (const [k, v] of Object.entries(vars)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      expect(await ct.resolveTrustKey(a.dir)).toBe(a.key);
      expect(await ct.resolveTrustKey(b.dir)).toBe(b.key);
      const plain = tmp("plain");
      expect(await ct.resolveTrustKey(plain)).toBe(real(plain));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("a folder whose own .git file points at another repository does not take that repository's key (S30)", async () => {
    const trusted = makeRepo();
    const parent = tmp("pointer");
    const inherit = path.join(parent, "inherit");
    mkdirSync(inherit);
    // The folder is not a worktree of `trusted`: its `.git` file only names that repository's directory.
    writeFileSync(path.join(inherit, ".git"), `gitdir: ${path.join(trusted.dir, ".git")}\n`);
    // Positive control: a real linked worktree of `trusted` and a subfolder of it still resolve to its main checkout.
    const wt = addWorktree(trusted.dir, "control");
    mkdirSync(path.join(wt, "sub"));
    expect(await ct.resolveTrustKey(wt)).toBe(trusted.key);
    expect(await ct.resolveTrustKey(path.join(wt, "sub"))).toBe(trusted.key);
    const key = await ct.resolveTrustKey(inherit);
    expect(key).not.toBe(trusted.key);
    expect(key).toBe(real(inherit));
    // A relative pointer to a sibling repository, the shape in the review (`gitdir: ../trusted/.git`).
    const sibling = path.join(parent, "trusted");
    mkdirSync(sibling);
    git(["init"], sibling);
    git(["commit", "--allow-empty", "-m", "init"], sibling);
    const relative = path.join(parent, "relative");
    mkdirSync(relative);
    writeFileSync(path.join(relative, ".git"), "gitdir: ../trusted/.git\n");
    expect(await ct.resolveTrustKey(sibling)).toBe(real(sibling));
    expect(await ct.resolveTrustKey(relative)).toBe(real(relative));
  });

  test("a folder that is not there has no key", async () => {
    expect(await ct.resolveTrustKey(path.join(tmp("gone"), "missing"))).toBeNull();
  });
});

// --- the table ----------------------------------------------------------------

describe("section 7.3, row by row", () => {
  test("row 1: Claude already ran an Agetor task there (migration 102): no card, and the real path is added", async () => {
    const repo = makeRepo();
    const link = path.join(tmp("link"), "alias");
    symlinkSync(repo.dir, link);
    // The migration stores the path as the task held it: here a symlink, not the real path.
    trust.add([link], "migration");
    expect(trust.has(repo.key)).toBe(false);
    const h = mkRun({ workdir: link });
    const r = await ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: [], workdir: link });
    expect(r.kind).toBe("granted");
    expect(trust.has(repo.key)).toBe(true);
    expect(awaiting(h.runId)).toBe(false);
    // And a worktree of that repository is covered by the same row.
    const wt = addWorktree(repo.dir, "ran");
    const h2 = mkRun();
    expect((await ct.ensureClaudeTrust({ taskId: h2.taskId, runId: h2.runId, repositories: [], workdir: wt })).kind).toBe("granted");
  });

  test("row 1: only a migration row may vouch by the stored form; a folder that now resolves to another repository asks, and its real path is not added", async () => {
    const repoA = makeRepo();
    const repoB = makeRepo();
    // A path a card answer or a run stored (a real path then), which now is a link to ANOTHER repository.
    const link = path.join(tmp("relinked"), "alias");
    symlinkSync(repoB.dir, link);
    trust.add([link], "card");
    expect(trust.has(repoB.key)).toBe(false);
    const h = mkRun({ workdir: link });
    const r = await ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: [], workdir: link });
    expect(r.kind).toBe("needs-card");
    if (r.kind === "needs-card") expect(r.paths).toEqual([repoB.key]);
    expect(trust.has(repoB.key)).toBe(false);
    expect(trust.has(repoA.key)).toBe(false);
    await ct.withdrawClaudeTrust(h.runId);
  });

  test("row 1 with the real path stored: no card, nothing to add", async () => {
    const repo = makeRepo();
    trust.add([repo.key], "migration");
    const h = mkRun();
    const r = await ensure(h, [repo.dir]);
    expect(r.kind).toBe("granted");
    expect(trust.list().filter((t) => t.path === repo.key)).toHaveLength(1);
  });

  test("row 2: a new repository gets a card before Claude starts, and the run waits (awaiting_trust)", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const r = await needCard(h, [repo.dir]);
    expect(r.paths).toEqual([repo.key]);
    expect(awaiting(h.runId)).toBe(true);
    expect(trust.has(repo.key)).toBe(false);
    expect(ct.__testing.listWaiting()).toEqual([{ taskId: h.taskId, runId: h.runId, paths: [repo.key] }]);
    // The wait has not resolved.
    expect(await Promise.race([r.wait.then(() => "resolved"), tick().then(() => "pending")])).toBe("pending");
  });

  test("row 2 for a folder outside git: asked about the folder itself", async () => {
    const dir = tmp("plain");
    const h = mkRun();
    const r = await needCard(h, [dir]);
    expect(r.paths).toEqual([real(dir)]);
  });

  test("row 3: Trust is remembered, the run continues with a grant for this task and run only", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const card = await needCard(h, [repo.dir]);
    const answered = await ct.answerClaudeTrust(h.runId, "trust");
    expect(answered).toEqual({ kind: "answered", outcome: "trusted", released: [h.runId] });
    const result = await card.wait;
    expect(result.kind).toBe("granted");
    if (result.kind !== "granted") return;
    expect(trust.has(repo.key)).toBe(true);
    expect(trust.list().find((t) => t.path === repo.key)!.source).toBe("card");
    expect(awaiting(h.runId)).toBe(false);
    expect(() => ct.assertClaudeTrustGrant(result.grant, { taskId: h.taskId, runId: h.runId })).not.toThrow();
    expect(() => ct.assertClaudeTrustGrant(result.grant, { taskId: h.taskId, runId: "another-run" })).toThrow();
    expect(() => ct.assertClaudeTrustGrant(result.grant, { taskId: "another-task", runId: h.runId })).toThrow();
    // The next run there, from a worktree of it, is not asked.
    const wt = addWorktree(repo.dir, "after-trust");
    const h2 = mkRun();
    expect((await ensure(h2, [wt])).kind).toBe("granted");
  });

  test("row 4: Don't trust stops this run (its wait is denied, the flag is off), stores nothing, and the next run asks again", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const card = await needCard(h, [repo.dir]);
    expect(await ct.answerClaudeTrust(h.runId, "dont-trust")).toEqual({ kind: "answered", outcome: "denied", released: [] });
    expect((await card.wait).kind).toBe("denied");
    expect(awaiting(h.runId)).toBe(false);
    expect(trust.has(repo.key)).toBe(false);
    const next = mkRun();
    const again = await needCard(next, [repo.dir]);
    expect(again.paths).toEqual([repo.key]);
    expect(awaiting(next.runId)).toBe(true);
  });

  test("row 5: several repositories, some new: ONE card listing the new ones; Trust remembers them and the grant covers all", async () => {
    const old = makeRepo();
    const new1 = makeRepo();
    const new2 = makeRepo();
    trust.add([old.key], "migration");
    const h = mkRun();
    const card = await ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: [old.dir, new1.dir, addWorktree(new1.dir, "dup"), new2.dir], workdir: "/tmp" });
    expect(card.kind).toBe("needs-card");
    if (card.kind !== "needs-card") return;
    expect(card.paths).toEqual([new1.key, new2.key]);
    expect(ct.__testing.listWaiting()).toHaveLength(1);
    await ct.answerClaudeTrust(h.runId, "trust");
    const result = await card.wait;
    expect(result.kind).toBe("granted");
    if (result.kind === "granted") expect([...result.grant.paths].sort()).toEqual([old.key, new1.key, new2.key].sort());
    expect(trust.has(new1.key) && trust.has(new2.key)).toBe(true);
  });

  test("row 6: a repository added to the task later is asked at the next launch", async () => {
    const a = makeRepo();
    const b = makeRepo();
    trust.add([a.key], "card");
    const h1 = mkRun();
    expect((await ct.ensureClaudeTrust({ taskId: h1.taskId, runId: h1.runId, repositories: [a.dir], workdir: "/tmp" })).kind).toBe("granted");
    const h2 = mkRun();
    const r = await ct.ensureClaudeTrust({ taskId: h2.taskId, runId: h2.runId, repositories: [a.dir, b.dir], workdir: "/tmp" });
    expect(r.kind).toBe("needs-card");
    if (r.kind === "needs-card") expect(r.paths).toEqual([b.key]);
  });

  test("row 7: the core restarts (in this process: its waiters are reset, the host and its card stay) while the card is open: the same run comes back with the same card, and the answer then continues it", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const before = await needCard(h, [repo.dir]);
    // A restart: the process memory is gone, the run row keeps awaiting_trust.
    ct.__testing.resetWaiters();
    expect((await before.wait).kind).toBe("withdrawn");
    expect(awaiting(h.runId)).toBe(true);
    expect(await ct.answerClaudeTrust(h.runId, "trust")).toEqual({ kind: "not-waiting" });
    // Boot (3.3 row 2) asks again for the same run.
    const after = await needCard(h, [repo.dir]);
    expect(after.runId).toBe(h.runId);
    expect(after.paths).toEqual(before.paths);
    expect(awaiting(h.runId)).toBe(true);
    // Asking twice gives the same wait: one card per run.
    const twice = await needCard(h, [repo.dir]);
    expect(twice.wait).toBe(after.wait);
    await ct.answerClaudeTrust(h.runId, "trust");
    expect((await after.wait).kind).toBe("granted");
    expect(awaiting(h.runId)).toBe(false);
  });

  test("row 7: after a restart, a repository trusted meanwhile needs no card and the stale flag is cleared", async () => {
    const repo = makeRepo();
    const h = mkRun();
    await needCard(h, [repo.dir]);
    ct.__testing.resetWaiters();
    trust.add([repo.key], "card");
    const r = await ensure(h, [repo.dir]);
    expect(r.kind).toBe("granted");
    expect(awaiting(h.runId)).toBe(false);
  });

  test("row 8: two tasks wait for the same repository: one Trust releases both, after checking each run still waits", async () => {
    const repo = makeRepo();
    const a = mkRun();
    const b = mkRun();
    const cardA = await needCard(a, [repo.dir]);
    const cardB = await needCard(b, [repo.dir]);
    const answered = await ct.answerClaudeTrust(a.runId, "trust");
    expect(answered.kind === "answered" && [...answered.released].sort()).toEqual([a.runId, b.runId].sort());
    expect((await cardA.wait).kind).toBe("granted");
    expect((await cardB.wait).kind).toBe("granted");
    expect(awaiting(a.runId) || awaiting(b.runId)).toBe(false);
    expect(ct.__testing.listWaiting()).toEqual([]);
  });

  test("row 8: a run that is no longer waiting (its row stopped, or its flag was cleared) is not released by the other's Trust", async () => {
    const repo = makeRepo();
    const a = mkRun();
    const stopped = mkRun();
    const flagOff = mkRun();
    await needCard(a, [repo.dir]);
    const cardStopped = await needCard(stopped, [repo.dir]);
    const cardFlagOff = await needCard(flagOff, [repo.dir]);
    runs.update(stopped.runId, { status: "cancelled" });
    runs.setAwaitingTrust(flagOff.runId, false);
    const answered = await ct.answerClaudeTrust(a.runId, "trust");
    expect(answered).toEqual({ kind: "answered", outcome: "trusted", released: [a.runId] });
    expect((await cardStopped.wait).kind).toBe("withdrawn");
    expect((await cardFlagOff.wait).kind).toBe("withdrawn");
  });

  test("row 8: Don't trust stops only its own run; the other keeps waiting and can still be trusted", async () => {
    const repo = makeRepo();
    const a = mkRun();
    const b = mkRun();
    const cardA = await needCard(a, [repo.dir]);
    const cardB = await needCard(b, [repo.dir]);
    await ct.answerClaudeTrust(a.runId, "dont-trust");
    expect((await cardA.wait).kind).toBe("denied");
    expect(awaiting(b.runId)).toBe(true);
    expect(await Promise.race([cardB.wait.then(() => "resolved"), tick().then(() => "pending")])).toBe("pending");
    expect(trust.has(repo.key)).toBe(false);
    await ct.answerClaudeTrust(b.runId, "trust");
    expect((await cardB.wait).kind).toBe("granted");
  });

  test("row 8: a run whose card lists more folders than the other's is not released by the other's Trust", async () => {
    const shared = makeRepo();
    const extra = makeRepo();
    const a = mkRun();
    const b = mkRun();
    await needCard(a, [shared.dir]);
    const cardB = await ct.ensureClaudeTrust({ taskId: b.taskId, runId: b.runId, repositories: [shared.dir, extra.dir], workdir: "/tmp" });
    expect(cardB.kind).toBe("needs-card");
    if (cardB.kind !== "needs-card") return;
    const answered = await ct.answerClaudeTrust(a.runId, "trust");
    expect(answered.kind === "answered" && answered.released).toEqual([a.runId]);
    expect(awaiting(b.runId)).toBe(true);
    expect(ct.__testing.listWaiting().map((w) => w.runId)).toEqual([b.runId]);
  });

  test("row 9: Stop, delete, archive or a harness switch while the card is open clears the flag and withdraws the card; a later Trust elsewhere does not start that run", async () => {
    const repo = makeRepo();
    const stopped = mkRun();
    const other = mkRun();
    const cardStopped = await needCard(stopped, [repo.dir]);
    const cardOther = await needCard(other, [repo.dir]);
    expect(await ct.withdrawClaudeTrust(stopped.runId)).toBe(true);
    expect((await cardStopped.wait).kind).toBe("withdrawn");
    expect(awaiting(stopped.runId)).toBe(false);
    // The other task's Trust releases only the run that still waits.
    const answered = await ct.answerClaudeTrust(other.runId, "trust");
    expect(answered).toEqual({ kind: "answered", outcome: "trusted", released: [other.runId] });
    expect((await cardOther.wait).kind).toBe("granted");
    expect((await cardStopped.wait).kind).toBe("withdrawn");
    expect(awaiting(stopped.runId)).toBe(false);
    // Nor does an answer addressed to the withdrawn run: it stores nothing either.
    const repo2 = makeRepo();
    const gone = mkRun();
    await needCard(gone, [repo2.dir]);
    await ct.withdrawClaudeTrust(gone.runId);
    expect(await ct.answerClaudeTrust(gone.runId, "trust")).toEqual({ kind: "not-waiting" });
    expect(trust.has(repo2.key)).toBe(false);
  });

  test("row 9: a withdrawal for a task covers every run of it, and one with nothing waiting still clears a stored flag", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const card = await needCard(h, [repo.dir]);
    expect(await ct.withdrawClaudeTrustForTask(h.taskId)).toEqual([h.runId]);
    expect((await card.wait).kind).toBe("withdrawn");
    expect(await ct.withdrawClaudeTrustForTask("no-such-task")).toEqual([]);
    // After a restart there is no waiter, but the row still says it waits: Stop must clear it.
    runs.setAwaitingTrust(h.runId, true);
    expect(await ct.withdrawClaudeTrust(h.runId)).toBe(false);
    expect(awaiting(h.runId)).toBe(false);
  });

  test("row 9: a withdrawal that lands while the flag is being written leaves no flag and no card", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const pending = ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: [], workdir: repo.dir });
    // Withdraw as soon as the waiter exists, which is before ensure has returned.
    let withdrawn = false;
    for (let i = 0; i < 200 && !withdrawn; i++) {
      if (ct.__testing.listWaiting().length > 0) withdrawn = await ct.withdrawClaudeTrust(h.runId);
      else await new Promise<void>((r) => setTimeout(r, 1));
    }
    expect(withdrawn).toBe(true);
    const r = await pending;
    if (r.kind === "needs-card") expect((await r.wait).kind).toBe("withdrawn");
    expect(awaiting(h.runId)).toBe(false);
    expect(ct.__testing.listWaiting()).toEqual([]);
  });

  test("row 10: a pipeline step's card waits with no timer, and its answer continues the step", async () => {
    const repo = makeRepo();
    const parent = makeTask({ workdir: repo.dir });
    tasks.insert(parent);
    const step = makeTask({ workdir: repo.dir, pipelineParentId: parent.id, pipelineStepId: "step-1" } as never);
    tasks.insert(step);
    const run = makeRun(step.id, { status: "running" });
    runs.insert(run);
    const card = await needCard({ taskId: step.id, runId: run.id }, [repo.dir]);
    expect(awaiting(run.id)).toBe(true);
    await tick();
    await tick();
    expect(await Promise.race([card.wait.then(() => "resolved"), tick().then(() => "pending")])).toBe("pending");
    await ct.answerClaudeTrust(run.id, "trust");
    expect((await card.wait).kind).toBe("granted");
  });

  test("row 11: a lookup that fails asks, about the path as given, even when that very string is stored as trusted", async () => {
    const missing = path.join(tmp("gone"), "not-here");
    trust.add([missing], "migration");
    const h = mkRun();
    const r = await ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: [], workdir: missing });
    expect(r.kind).toBe("needs-card");
    if (r.kind === "needs-card") expect(r.paths).toEqual([missing]);
  });

  test("row 11: a trusted-list read that fails asks too, never trusts", async () => {
    const repo = makeRepo();
    trust.add([repo.key], "card");
    const original = asyncDb.trust.missing;
    const warn = console.warn;
    console.warn = () => {};
    asyncDb.trust.missing = () => Promise.reject(new Error("database busy"));
    try {
      const h = mkRun();
      const r = await ensure(h, [repo.dir]);
      expect(r.kind).toBe("needs-card");
    } finally {
      asyncDb.trust.missing = original;
      console.warn = warn;
    }
  });

  test("row 12: other agents are never asked (the decision), and only the Claude launch asks", async () => {
    for (const kind of ["codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode"]) {
      expect(ct.decideTrust({ agentKind: kind, targets: [{ given: "/x", real: "/x" }], isTrusted: () => false, isStoredForm: () => false })).toEqual({ kind: "not-needed" });
    }
  });

  test("row 13: the phone's signed answer is accepted for the card's two rows and for no other card", () => {
    const text = ct.claudeTrustPromptText(["/r/a"]);
    expect(classifyTmuxChoice(text, { label: "Trust" })).toBe("once");
    expect(classifyTmuxChoice(text, { label: "Don't trust" })).toBe("reject");
    expect(classifyTmuxChoice("Do you want to proceed?", { label: "Trust" })).toBe("unknown");
  });

  test("note 8: a session imported from outside Agetor asks once, then never again for that repository", async () => {
    const repo = makeRepo();
    const imported = mkRun({ workdir: repo.dir, importedClaude: true, importedClaudeSessionId: "5a0f1c2e-0000-4000-8000-000000000000" } as never);
    const card = await needCard(imported, [repo.dir]);
    await ct.answerClaudeTrust(imported.runId, "trust");
    expect((await card.wait).kind).toBe("granted");
    const second = mkRun({ workdir: repo.dir });
    expect((await ensure(second, [repo.dir])).kind).toBe("granted");
  });
});

// --- states the table leaves implicit -----------------------------------------

describe("the waiting state", () => {
  test("a run that is not there, or no longer running, is not asked about: no card, no flag", async () => {
    const repo = makeRepo();
    const task = makeTask();
    tasks.insert(task);
    const noRow = await ct.ensureClaudeTrust({ taskId: task.id, runId: "no-such-run", repositories: [], workdir: repo.dir });
    expect(noRow.kind).toBe("no-run");
    const ended = makeRun(task.id, { status: "failed" });
    runs.insert(ended);
    expect((await ct.ensureClaudeTrust({ taskId: task.id, runId: ended.id, repositories: [], workdir: repo.dir })).kind).toBe("no-run");
    expect(awaiting(ended.id)).toBe(false);
    expect(ct.__testing.listWaiting()).toEqual([]);
  });

  test("answering twice: the second finds nothing waiting and changes nothing", async () => {
    const repo = makeRepo();
    const h = mkRun();
    await needCard(h, [repo.dir]);
    const [first, second] = await Promise.all([ct.answerClaudeTrust(h.runId, "trust"), ct.answerClaudeTrust(h.runId, "dont-trust")]);
    expect(first.kind).toBe("answered");
    expect(second).toEqual({ kind: "not-waiting" });
    expect(trust.has(repo.key)).toBe(true);
  });

  test("an answer that cannot be stored leaves the card open for another try", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const card = await needCard(h, [repo.dir]);
    const original = asyncDb.trust.add;
    asyncDb.trust.add = () => Promise.reject(new Error("disk full"));
    try {
      expect(await rejectionMessage(ct.answerClaudeTrust(h.runId, "trust"))).toContain("disk full");
    } finally {
      asyncDb.trust.add = original;
    }
    expect(awaiting(h.runId)).toBe(true);
    expect(trust.has(repo.key)).toBe(false);
    expect((await ct.answerClaudeTrust(h.runId, "trust")).kind).toBe("answered");
    expect((await card.wait).kind).toBe("granted");
  });

  test("a database error after the answer was stored leaves the card open: a retry finds it waiting and finishes", async () => {
    const repo = makeRepo();
    const h = mkRun();
    const card = await needCard(h, [repo.dir]);
    const restore = breakSetAwaitingTrust(() => true, "worker restarting");
    try {
      expect(await rejectionMessage(ct.answerClaudeTrust(h.runId, "trust"))).toContain("worker restarting");
    } finally {
      restore();
    }
    // The trust itself was stored, the run still waits, and the card is still answerable.
    expect(trust.has(repo.key)).toBe(true);
    expect(ct.__testing.listWaiting().map((w) => w.runId)).toEqual([h.runId]);
    expect(await Promise.race([card.wait.then(() => "resolved"), tick().then(() => "pending")])).toBe("pending");
    expect(await ct.answerClaudeTrust(h.runId, "trust")).toEqual({ kind: "answered", outcome: "trusted", released: [h.runId] });
    expect((await card.wait).kind).toBe("granted");
  });

  test("a database error while releasing another waiter leaves that waiter waiting too, and Don't trust failing leaves its card open", async () => {
    const repo = makeRepo();
    const a = mkRun();
    const b = mkRun();
    const cardA = await needCard(a, [repo.dir]);
    const cardB = await needCard(b, [repo.dir]);
    let restore = breakSetAwaitingTrust((id) => id === b.runId, "busy");
    try {
      expect(await rejectionMessage(ct.answerClaudeTrust(a.runId, "trust"))).toContain("busy");
    } finally {
      restore();
    }
    // A was released before the error; B was not stranded in a half-released state.
    expect((await cardA.wait).kind).toBe("granted");
    expect(ct.__testing.listWaiting().map((w) => w.runId)).toEqual([b.runId]);
    restore = breakSetAwaitingTrust(() => true, "busy again");
    try {
      expect(await rejectionMessage(ct.answerClaudeTrust(b.runId, "dont-trust"))).toContain("busy again");
    } finally {
      restore();
    }
    expect(ct.__testing.listWaiting().map((w) => w.runId)).toEqual([b.runId]);
    expect((await ct.answerClaudeTrust(b.runId, "trust")).kind).toBe("answered");
    expect((await cardB.wait).kind).toBe("granted");
  });

  test("no folder at all is a caller bug, not a trusted run", async () => {
    const h = mkRun();
    expect(await rejectionMessage(ct.ensureClaudeTrust({ taskId: h.taskId, runId: h.runId, repositories: [], workdir: "" }))).toMatch(/no folder/);
  });
});

// --- row 9 through the real orchestrator ---------------------------------------------------------------------------------
//
// Row 9 above is `withdrawClaudeTrust` on its own. Here the orchestrator, the Claude driver and a real host (the Claude stub)
// are in the loop: a run waits at a trust card in a folder nobody trusted, and the user ends it by each of the four ways of
// the table. After each: the card is gone, `awaiting_trust` is off, the run is not running, nothing was launched for it, and
// a later "Trust" for ANOTHER task waiting at the same folder starts that other task only.

const { dataDir: HOST_DATA } = await import("./db-path.ts");
const { claudeStubPath, readStubLog } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
const orch = await import("./orchestrator.ts");
const interactions = await import("./interactions.ts");
const driver = await import("./claude-sdk-driver.ts");
const registry = await import("./host/registry.ts");
const { trustCardId } = await import("./claude-cards.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { assertNoLeakedHosts } = await import("../test-host-sweep.ts");
const stubLog = process.env.CLAUDE_STUB_LOG!;
const restoreHarnesses = snapshotHarnessState();

describe.skipIf(process.platform === "win32")("section 7.3 row 9: Stop, delete, archive and a harness switch with the card open (real orchestrator)", () => {
  const ALT = "trust-it-claude-alt";
  const made: string[] = [];
  beforeAll(() => {
    driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });
    dbm.harnesses.insert({ id: ALT, kind: "claude-code", label: "Claude (trust it alt)", home: path.join(DATA_DIR, "claude-alt") });
    mkdirSync(path.join(DATA_DIR, "claude-alt"), { recursive: true });
    writeFileSync(path.join(DATA_DIR, "claude-alt", ".claude.json"), "{}");
    dbm.harnesses.setEnabled(ALT, true);
    dbm.harnesses.setEnabled("claude-code", true);
  });

  afterAll(async () => {
    for (const id of made.splice(0)) await orch.deleteTask(id).catch(() => undefined);
    driver.__disposeSdkDriverForTest();
    for (const h of await registry.listHosts(HOST_DATA).catch(() => [])) await registry.stopHost(HOST_DATA, h.id, { force: true }).catch(() => undefined);
    restoreHarnesses();
    assertNoLeakedHosts(DATA_DIR);
  });

  const launches = () => readStubLog(stubLog).filter((e) => e.dir === "argv" && e.argv.includes("--input-format")).length;
  async function until(check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
    const end = Date.now() + ms;
    for (;;) {
      if (await check()) return;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(20);
    }
  }
  async function newTask(folder: string, prompt: string): Promise<string> {
    const created = await orch.createTask({ title: prompt.slice(0, 20), prompt, agent: "claude-code", workdir: folder, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    made.push(created.task.id);
    return created.task.id;
  }
  /** A task waiting at its trust card, in a folder nobody trusted. */
  async function waiting(folder: string, prompt: string): Promise<{ taskId: string; runId: string }> {
    const taskId = await newTask(folder, prompt);
    const res = await orch.startTask(taskId);
    if ("error" in res) throw new Error(res.error);
    await until(() => interactions.findTmuxPromptById(trustCardId(res.runId)) !== null, 20_000, "the trust card");
    await until(() => awaiting(res.runId), 5_000, "the awaiting_trust flag");
    return { taskId, runId: res.runId };
  }
  const mechanisms: Array<{ name: string; end: (w: { taskId: string; runId: string }) => Promise<void>; check: (w: { taskId: string; runId: string }) => void }> = [
    {
      name: "Stop",
      end: async (w) => {
        expect(await orch.cancelRun(w.runId)).toBe(true);
      },
      check: (w) => {
        expect(runs.get(w.runId)?.status).toBe("cancelled");
        expect(tasks.get(w.taskId)?.column).toBe("ready");
      },
    },
    {
      name: "delete",
      end: async (w) => {
        await orch.deleteTask(w.taskId);
      },
      check: (w) => {
        expect(tasks.get(w.taskId)).toBeNull();
        expect(runs.get(w.runId)).toBeNull();
      },
    },
    {
      name: "archive",
      end: async (w) => {
        const res = await orch.archiveTask(w.taskId, { force: true, stopRun: true, awaitTeardown: true });
        if ("error" in res) throw new Error(res.error);
      },
      check: (w) => {
        expect(tasks.get(w.taskId)?.archivedAt).not.toBeNull();
        expect(runs.get(w.runId)?.status).toBe("cancelled");
      },
    },
    {
      name: "harness switch",
      end: async (w) => {
        const before = tasks.get(w.taskId)!;
        const after = tasks.update(w.taskId, { agent: ALT })!;
        await orch.reconcileTaskSession(w.taskId, before, after);
      },
      check: (w) => {
        expect(tasks.get(w.taskId)?.agent).toBe(ALT);
        expect(runs.get(w.runId)?.status).not.toBe("running");
      },
    },
  ];

  test("a Stop that lands while the trust lookup is still running leaves no card, no waiter and no stored trust, and nothing launches", async () => {
    const folder = tmp("row9-lookup");
    const before = launches();
    const taskId = await newTask(folder, "row9 stop during lookup");
    // The lookup is held where it reads the stored answers: the run exists, no waiter and no card do yet.
    const rpc = getDbRpc() as unknown as { op: (name: string, args: readonly unknown[]) => Promise<unknown> };
    const original = rpc.op;
    let reached!: () => void;
    const lookupReached = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    rpc.op = async function (this: unknown, name: string, args: readonly unknown[]) {
      if (name === "trust.missing") {
        reached();
        await gate;
      }
      return original.call(rpc, name, args);
    };
    let runId: string;
    try {
      const res = await orch.startTask(taskId);
      if ("error" in res) throw new Error(res.error);
      runId = res.runId;
      await lookupReached;
      expect(await orch.cancelRun(runId)).toBe(true); // finds no waiter: recorded as a Stop for the run
      release();
      await until(() => runs.get(runId)?.status !== "running", 20_000, "the run to be cancelled");
    } finally {
      release();
      rpc.op = original;
    }
    expect(runs.get(runId!)?.status).toBe("cancelled");
    expect(tasks.get(taskId)?.column).toBe("ready");
    expect(interactions.findTmuxPromptById(trustCardId(runId!))).toBeNull();
    expect(ct.__testing.listWaiting()).toEqual([]);
    expect(awaiting(runId!)).toBe(false);
    expect(await asyncDb.trust.missing([real(folder)])).toEqual([real(folder)]); // nothing was trusted
    expect(launches()).toBe(before);
    // The start claim is not held: the task can be started again (and asks, this time, for the card the user can answer).
    const again = await orch.startTask(taskId);
    expect("runId" in again).toBe(true);
    if ("runId" in again) await until(() => interactions.findTmuxPromptById(trustCardId(again.runId)) !== null, 20_000, "the trust card of the second start");
    await orch.deleteTask(taskId);
  });

  test("the next start of a Claude task removes the first-prompt message an earlier start left queued for a prompt that was edited since, and sends the one that is still its prompt, once", async () => {
    const folder = tmp("stale-launch");
    const taskId = await newTask(folder, "the prompt now");
    const { enqueueMessage, listAllForTask } = await import("./queued-inputs.ts");
    const stale = await enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "the prompt before the edit", expanded: "the prompt before the edit" });
    const current = await enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "the prompt now", expanded: "the prompt now" });
    const res = await orch.startTask(taskId);
    if ("error" in res) throw new Error(res.error);
    await until(() => interactions.findTmuxPromptById(trustCardId(res.runId)) !== null, 20_000, "the trust card");
    const launchRows = (await listAllForTask(taskId)).filter((m) => m.source === "launch");
    expect(launchRows.map((m) => [m.id, m.state])).toEqual([[current!.id, "sending"]]);
    expect(launchRows.some((m) => m.id === stale!.id)).toBe(false);
    expect(tasks.get(taskId)?.backlog).toEqual([]);
    await orch.cancelRun(res.runId);
    await orch.deleteTask(taskId);
  });

  for (const how of ["stop", "dont-trust"] as const) {
    test(`review N9: ${how} while the card is open leaves the task's own launch prompt out of the tray (it is the task's prompt, not a draft)`, async () => {
      const folder = tmp(`n9-${how}`);
      const taskId = await newTask(folder, "the prompt of the task");
      const { listAllForTask } = await import("./queued-inputs.ts");
      const res = await orch.startTask(taskId);
      if ("error" in res) throw new Error(res.error);
      await until(() => interactions.findTmuxPromptById(trustCardId(res.runId)) !== null, 20_000, "the trust card");
      if (how === "stop") await orch.cancelRun(res.runId);
      else await ct.answerClaudeTrust(res.runId, "dont-trust");
      await until(() => runs.get(res.runId)?.status === "cancelled", 20_000, "the run to be cancelled");
      await until(() => tasks.get(taskId)?.column === "ready", 20_000, "the card to go back to Ready");
      expect(tasks.get(taskId)?.backlog).toEqual([]);
      expect((await listAllForTask(taskId)).filter((m) => m.source === "launch" && m.state === "sending")).toEqual([]);
      await orch.deleteTask(taskId);
    });
  }

  for (const how of ["delete", "archive"] as const) {
    test(`${how} of a task whose harness row is gone still withdraws its trust card and ends its agent host`, async () => {
      const vanish = (taskId: string): void => {
        tasks.update(taskId, { agent: "claude-vanished-account" }); // no harness row resolves this id
      };
      const end = async (taskId: string): Promise<void> => {
        if (how === "delete") await orch.deleteTask(taskId);
        else {
          const res = await orch.archiveTask(taskId, { force: true, stopRun: true, awaitTeardown: true });
          if ("error" in res) throw new Error(res.error);
        }
      };
      // 1. A run waiting at its card: the card is taken down.
      const card = await waiting(tmp(`gone-card-${how}`), `harness gone ${how} card`);
      vanish(card.taskId);
      await end(card.taskId);
      await until(() => interactions.findTmuxPromptById(trustCardId(card.runId)) === null, 20_000, "the card to be withdrawn");
      expect(ct.__testing.listWaiting().map((w) => w.runId)).not.toContain(card.runId);
      const cardRun = runs.get(card.runId);
      if (cardRun) expect(awaiting(card.runId)).toBe(false);
      // 2. An idle agent host (the run's turn is over): it is ended, not left running.
      const live = await waiting(tmp(`gone-host-${how}`), `harness gone ${how} host`);
      expect(await orch.answerTrustCard(trustCardId(live.runId), { key: "1" })).toEqual({ ok: true });
      await until(() => tasks.get(live.taskId)?.column === "review", 30_000, "the turn to end");
      await until(async () => (await registry.findHostsOfTask(HOST_DATA, live.taskId)).owned.length > 0, 10_000, "the task's agent host");
      vanish(live.taskId);
      await end(live.taskId);
      expect((await registry.findHostsOfTask(HOST_DATA, live.taskId)).owned).toEqual([]);
    });
  }

  for (const m of mechanisms) {
    test(`${m.name} while the card is open: the card is withdrawn, awaiting_trust is cleared, nothing launches, and a later Trust elsewhere does not start that run`, async () => {
      const folder = tmp("row9");
      const before = launches();
      const first = await waiting(folder, `row9 ${m.name} first`);
      const other = await waiting(folder, `row9 ${m.name} other`); // the same folder: two cards, two waiting runs (row 8)
      await m.end(first);
      await until(() => interactions.findTmuxPromptById(trustCardId(first.runId)) === null, 20_000, "the card to be withdrawn");
      await until(() => runs.get(first.runId) === null || (runs.get(first.runId)?.status !== "running"), 20_000, "the run to end");
      if (runs.get(first.runId)) expect(awaiting(first.runId)).toBe(false);
      m.check(first);
      expect(launches()).toBe(before); // the card went before Claude was ever started
      expect(ct.__testing.listWaiting().map((w) => w.runId)).toEqual([other.runId]); // the other run still waits, and only it

      // "Trust" at the other task's card: that task runs; the one that was ended does not.
      expect(await orch.answerTrustCard(trustCardId(other.runId), { key: "1" })).toEqual({ ok: true });
      await until(() => launches() === before + 1, 30_000, "the other task's Claude to start");
      await until(() => tasks.get(other.taskId)?.column === "review", 30_000, "the other task's turn to end");
      await Bun.sleep(300);
      expect(launches()).toBe(before + 1); // exactly one, and it is the other task's
      const firstRun = runs.get(first.runId);
      if (firstRun) expect(firstRun.status).not.toBe("succeeded");
      expect(ct.__testing.listWaiting()).toEqual([]);
      await orch.deleteTask(other.taskId);
      if (tasks.get(first.taskId)) await orch.deleteTask(first.taskId);
    });
  }
});

// A `running` row left here is read by the files after this one (boot reconcile, the daemon's idle check).
afterAll(() => dropNewTasks?.());
