/**
 * The pure parts of claude-trust.ts: the 7.3 table as `decideTrust`, the
 * porcelain parser the lookup trusts, the grant that cannot be forged, and the
 * card's labels; and the read-only `isClaudeTrusted` beside the decision of
 * `ensureClaudeTrust` for the same tasks. The rest of the effectful
 * `ensureClaudeTrust` over real git and the real database is claude-trust.it.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyTmuxChoice } from "../shared/tmux-choice-class.ts";
import type { Task } from "../shared/types.ts";
import { makeRun, makeTask } from "./db-rpc-test-util.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

// Top level, before any import that opens the database (claude-trust.ts imports db-async.ts).
// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-trust-unit-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
process.env.HOME = DATA_DIR;

const ct = await import("./claude-trust.ts");
/** The main worktree: the first block of the list, or null for anything that is not exactly the list shape. */
const parseMainWorktree = (output: string): string | null => ct.parseWorktreeList(output)?.[0] ?? null;

afterAll(() => {
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

const trustedSet = (...paths: string[]) => {
  const s = new Set(paths);
  return (p: string) => s.has(p);
};
const claude = "claude-code";

describe("decideTrust: the table of section 7.3", () => {
  test("Claude already ran an Agetor task there: no card, and the real path is added when only the stored form matched", () => {
    const direct = ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: "/r/a" }], isTrusted: trustedSet("/r/a"), isStoredForm: () => false });
    expect(direct).toEqual({ kind: "trusted", paths: ["/r/a"], add: [] });
    // A migration row holds the path as the task did (a symlink); the real path is what is added.
    const viaStored = ct.decideTrust({ agentKind: claude, targets: [{ given: "/link/a", real: "/r/a" }], isTrusted: trustedSet("/link/a"), isStoredForm: trustedSet("/link/a") });
    expect(viaStored).toEqual({ kind: "trusted", paths: ["/r/a"], add: ["/r/a"] });
    // A row the user's answer or a run wrote holds a real path: a folder that resolves elsewhere now is another
    // repository, and the given form of it vouches for nothing.
    const notStored = ct.decideTrust({ agentKind: claude, targets: [{ given: "/link/a", real: "/r/other" }], isTrusted: trustedSet("/link/a"), isStoredForm: () => false });
    expect(notStored).toEqual({ kind: "ask", paths: ["/r/other"] });
  });

  test("a new repository asks, with its real path", () => {
    expect(ct.decideTrust({ agentKind: claude, targets: [{ given: "/link/a", real: "/r/a" }], isTrusted: () => false, isStoredForm: () => false })).toEqual({ kind: "ask", paths: ["/r/a"] });
  });

  test("several repositories, some new: one decision listing only the new ones, each once, in order", () => {
    const decision = ct.decideTrust({
      agentKind: claude,
      targets: [
        { given: "/r/old", real: "/r/old" },
        { given: "/r/new1", real: "/r/new1" },
        { given: "/wt/new1", real: "/r/new1" }, // a worktree of the same repository: the same key
        { given: "/r/new2", real: "/r/new2" },
      ],
      isTrusted: trustedSet("/r/old"),
      isStoredForm: () => false,
    });
    expect(decision).toEqual({ kind: "ask", paths: ["/r/new1", "/r/new2"] });
  });

  test("a repository added later is asked at the next decision: the same task, one more target", () => {
    const isTrusted = trustedSet("/r/a");
    expect(ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: "/r/a" }], isTrusted, isStoredForm: () => false }).kind).toBe("trusted");
    expect(
      ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: "/r/a" }, { given: "/r/b", real: "/r/b" }], isTrusted, isStoredForm: () => false }),
    ).toEqual({ kind: "ask", paths: ["/r/b"] });
  });

  test("a repository removed from the task is no longer part of the decision: the card lists only the new ones that remain, and nothing is read from an auto-trust setting", () => {
    const isTrusted = trustedSet("/r/a");
    const before = ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: "/r/a" }, { given: "/r/b", real: "/r/b" }, { given: "/r/c", real: "/r/c" }], isTrusted, isStoredForm: () => false });
    expect(before).toEqual({ kind: "ask", paths: ["/r/b", "/r/c"] });
    // /r/b was removed from the task: its path is not asked again
    const after = ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: "/r/a" }, { given: "/r/c", real: "/r/c" }], isTrusted, isStoredForm: () => false });
    expect(after).toEqual({ kind: "ask", paths: ["/r/c"] });
    // and when only trusted ones remain there is no card at all
    expect(ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: "/r/a" }], isTrusted, isStoredForm: () => false }).kind).toBe("trusted");
  });

  test("the lookup failed: ask about the path as given, even when that very string is stored", () => {
    const decision = ct.decideTrust({ agentKind: claude, targets: [{ given: "/r/a", real: null }], isTrusted: trustedSet("/r/a"), isStoredForm: () => false });
    expect(decision).toEqual({ kind: "ask", paths: ["/r/a"] });
  });

  test("one failed lookup among trusted ones still asks", () => {
    const decision = ct.decideTrust({
      agentKind: claude,
      targets: [{ given: "/r/a", real: "/r/a" }, { given: "/r/gone", real: null }],
      isTrusted: trustedSet("/r/a"),
      isStoredForm: () => false,
    });
    expect(decision).toEqual({ kind: "ask", paths: ["/r/gone"] });
  });

  test("other agents are never asked", () => {
    for (const agentKind of ["codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode"]) {
      expect(ct.trustApplies(agentKind)).toBe(false);
      expect(ct.decideTrust({ agentKind, targets: [{ given: "/r/a", real: "/r/a" }], isTrusted: () => false, isStoredForm: () => false })).toEqual({ kind: "not-needed" });
    }
    expect(ct.trustApplies("claude-code")).toBe(true);
  });
});

describe("parseMainWorktree (git worktree list --porcelain -z)", () => {
  const z = (...fields: string[]) => fields.join("\0") + "\0";
  test("the first block's path, for a checkout, a detached head and a bare repository", () => {
    expect(parseMainWorktree(z("worktree /r/main", "HEAD 0123abc", "branch refs/heads/main", "", "worktree /r/wt", "HEAD 0123abc", "detached", ""))).toBe("/r/main");
    expect(parseMainWorktree(z("worktree /r/bare.git", "bare", ""))).toBe("/r/bare.git");
    expect(parseMainWorktree(z("worktree /r/main", "HEAD abc", "detached", "locked reason", "prunable gitdir file points to non-existent location", ""))).toBe("/r/main");
  });

  test("a path with a newline in it stays one field: it cannot be cut short or inject a line", () => {
    expect(parseMainWorktree(z("worktree /d/x\nHEAD abc", "HEAD 0123abc", "branch refs/heads/main", ""))).toBe("/d/x\nHEAD abc");
    expect(parseMainWorktree(z("worktree /trusted/repo\n/inside", "HEAD abc", ""))).toBe("/trusted/repo\n/inside");
  });

  test("parseWorktreeList lists every block, main first, and a path with a newline stays one entry", () => {
    expect(ct.parseWorktreeList(z("worktree /r/main", "HEAD a", "branch refs/heads/main", "", "worktree /r/wt\nx", "HEAD b", "detached", "", "worktree /r/wt2", "bare", ""))).toEqual(["/r/main", "/r/wt\nx", "/r/wt2"]);
    expect(ct.parseWorktreeList(z("worktree /r/main", "HEAD a", "", "garbage", "", "worktree relative", ""))).toEqual(["/r/main"]);
    expect(ct.parseWorktreeList(z("garbage", "", "worktree /r/main", ""))).toBeNull();
  });

  test("anything that is not that shape is no answer", () => {
    expect(parseMainWorktree("")).toBeNull();
    expect(parseMainWorktree("fatal: not a git repository")).toBeNull();
    expect(parseMainWorktree(z("worktree relative/path", "HEAD abc"))).toBeNull();
    expect(parseMainWorktree(z("HEAD abc", "worktree /r/a"))).toBeNull();
    expect(parseMainWorktree(z("worktree ", "HEAD abc"))).toBeNull();
    expect(parseMainWorktree(z("worktree /r/a", "something else"))).toBeNull();
  });
});

describe("the grant", () => {
  test("a look-alike object is not a grant, and a missing one fails the launch check", () => {
    const forged = { taskId: "t", runId: "r", paths: ["/r/a"] };
    expect(ct.isClaudeTrustGrant(forged)).toBe(false);
    expect(() => ct.assertClaudeTrustGrant(forged, { taskId: "t", runId: "r" })).toThrow(/trust/);
    expect(() => ct.assertClaudeTrustGrant(undefined, { taskId: "t", runId: "r" })).toThrow(/trust/);
    expect(() => ct.assertClaudeTrustGrant(null, { taskId: "t", runId: "r" })).toThrow(/trust/);
  });
});

describe("the card and the phone", () => {
  test("two rows, the exact labels, and a label that is neither means nothing", () => {
    expect(ct.CLAUDE_TRUST_CHOICES.map((c) => c.label)).toEqual(["Trust", "Don't trust"]);
    expect(ct.CLAUDE_TRUST_CHOICES.every((c) => !c.key.startsWith("__"))).toBe(true);
    expect(ct.trustAnswerForLabel("Trust")).toBe("trust");
    expect(ct.trustAnswerForLabel("Don't trust")).toBe("dont-trust");
    for (const label of ["Yes", "trust", "Trust all", "", "Don’t trust"]) expect(ct.trustAnswerForLabel(label)).toBeNull();
  });

  test("the phone gets a signed answer for the card's rows like a permission card: once and reject", () => {
    const text = ct.claudeTrustPromptText(["/r/a", "/r/b"]);
    const [trust, dont] = ct.CLAUDE_TRUST_CHOICES;
    expect(classifyTmuxChoice(text, trust!)).toBe("once");
    expect(classifyTmuxChoice(text, dont!)).toBe("reject");
    // The same rows on another card are not accepted.
    expect(classifyTmuxChoice("Do you want to proceed?", trust!)).toBe("unknown");
    expect(classifyTmuxChoice("Do you want to proceed?", dont!)).toBe("unknown");
  });
});

describe.skipIf(process.platform === "win32")("isClaudeTrusted: the same answer as ensureClaudeTrust, and nothing else of it", () => {
  const tmp = (prefix: string) => realpathSync(mkdtempSync(path.join(tmpdir(), `agetor-trusted-${prefix}-`)));
  const git = (args: string[], cwd: string) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "ignore", stderr: "pipe", env: { ...process.env } });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  const repo = (): string => {
    const dir = tmp("repo");
    git(["init"], dir);
    git(["commit", "--allow-empty", "-m", "init"], dir);
    return dir;
  };
  const multi = (...paths: string[]) => ({ multiRepo: true, workdir: "/unused", repositories: paths.map((p, i) => ({ path: p, name: `r${i}` })) }) as unknown as Partial<Task>;

  test("trusted, untrusted, partly trusted, unresolvable, and a path only a migration holds", async () => {
    const { db, tasks, runs, trust } = await import("./db.ts");
    const dropTasks = snapshotTestTasks(db);
    const rows = () => trust.list().map((t) => `${t.path} ${t.source}`).sort();
    const added: string[] = [];
    const add = (p: string, source: string) => (added.push(p), trust.add([p], source));
    try {
      const a = repo();
      const b = repo();
      const fresh = repo();
      add(a, ct.TRUST_SOURCE_CARD);
      add(b, ct.TRUST_SOURCE_CARD);
      const wt = path.join(tmp("wt"), "task");
      git(["worktree", "add", "-b", "task", wt], a);
      const gone = path.join(tmp("gone"), "not-here");
      add(gone, "migration");
      const ran = repo();
      const ranAs = path.join(tmp("link"), "alias");
      symlinkSync(ran, ranAs);
      add(ranAs, "migration");
      const moved = path.join(tmp("link"), "moved");
      symlinkSync(fresh, moved);
      add(moved, ct.TRUST_SOURCE_CARD);

      const cases: Array<[string, Partial<Task>, boolean]> = [
        ["a trusted repository", { workdir: a }, true],
        ["a worktree of it", { workdir: wt }, true],
        ["one nobody trusted", { workdir: fresh }, false],
        ["two trusted repositories", multi(a, b), true],
        ["one of two", multi(a, fresh), false],
        ["a folder that cannot be resolved, though its path is stored", { workdir: gone }, false],
        ["one of two that cannot be resolved", multi(a, gone), false],
        ["a path as a migration stored it", { workdir: ranAs }, true],
        ["a link the user trusted that now leads to another repository", { workdir: moved }, false],
      ];
      const before = rows();
      for (const [name, over, want] of cases) {
        const task = makeTask(over);
        expect({ name, trusted: await ct.isClaudeTrusted(task) }).toEqual({ name, trusted: want });
        // Nothing recorded and nobody asked: no path added (the migration one would be, at a launch), no run waiting.
        expect(rows()).toEqual(before);
        expect(ct.__testing.listWaiting()).toEqual([]);
      }
      for (const [name, over, want] of cases) {
        const task = makeTask(over);
        tasks.insert(task);
        const run = makeRun(task.id, { status: "running" });
        runs.insert(run);
        const res = await ct.ensureClaudeTrust({ taskId: task.id, runId: run.id, repositories: task.multiRepo ? task.repositories!.map((r) => r.path) : [], workdir: task.workdir });
        expect({ name, kind: res.kind }).toEqual({ name, kind: want ? "granted" : "needs-card" });
        if (res.kind === "needs-card") await ct.withdrawClaudeTrust(run.id);
      }
      added.push(ran);
    } finally {
      ct.__testing.resetWaiters();
      dropTasks();
      for (const p of added) db.query("DELETE FROM trusted_repositories WHERE path = ?").run(p);
    }
  }, 60_000);

  test("false when the list cannot be read and for a task with no folder", async () => {
    const { db, trust } = await import("./db.ts");
    const asyncTrust = (await import("./db-async.ts")).trust;
    const a = repo();
    trust.add([a], ct.TRUST_SOURCE_CARD);
    const original = asyncTrust.missing;
    const warn = console.warn;
    try {
      expect(await ct.isClaudeTrusted(makeTask({ workdir: a }))).toBe(true);
      console.warn = () => {};
      asyncTrust.missing = () => Promise.reject(new Error("database busy"));
      expect(await ct.isClaudeTrusted(makeTask({ workdir: a }))).toBe(false);
    } finally {
      asyncTrust.missing = original;
      console.warn = warn;
      db.query("DELETE FROM trusted_repositories WHERE path = ?").run(a);
    }
    expect(await ct.isClaudeTrusted(makeTask({ workdir: "" }))).toBe(false);
  });
});
