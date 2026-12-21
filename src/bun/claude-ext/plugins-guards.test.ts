/**
 * plugins.ts guards with no other test (code review 5, R5-S2): the repository of a task's worktree where git cannot say it (the
 * fix of R4-M5h), and a plugin's secret value on a backup account after the wait for that account's lock. `claude` is a fake that
 * answers the measured shapes `plugins.test.ts` uses; the repository lookup is the real `makeConfigRead` and `known-repos.ts`
 * over a stand-in git and a store of the test's own.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import type { RepoLookup } from "../claude-trust.ts";
import { claudeStubPath } from "../fixtures/claude/index.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { PluginsDeps } from "./plugins.ts";
import type { AccountWrite, AccountWriteOptions, ClaudeCli } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-plugins-guards-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
// Nothing here starts `claude`; were something to, it would be the stub.
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { makePlugins } = await import("./plugins.ts");
const { makeConfigRead } = await import("./config-read.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const PLUGIN = "tickets@m";
const INSTALLED = "plugins/installed_plugins.json";
type Obj = Record<string, unknown>;
type Run = Parameters<ClaudeCli["run"]>[1];
type CliAnswer = Awaited<ReturnType<ClaudeCli["run"]>>;
const ok = (json: unknown): CliAnswer => ({ ok: true, exitCode: 0, message: "", text: "", json }) as unknown as CliAnswer;

let seq = 0;
const accountOf = (name: string): Harness => {
  const home = path.join(ROOT, `${name}-${(seq += 1)}`);
  mkdirSync(home, { recursive: true });
  return { id: `${name}-${seq}`, kind: "claude-code", label: name, home } as Harness;
};

/** An account write that records what each change says it writes, with no stack unless `ctx` names one. */
function recordingWrite(ctx: { writeAccount: string; members: string[] }, reached: string[] = []) {
  const written: (AccountWriteOptions | undefined)[] = [];
  const call = { ...ctx, mirrorsSettings: true };
  const write = Object.assign(async (_id: string, fn: Parameters<AccountWrite>[1]) => fn(call), {
    check: async () => {},
    withCopy: async (_id: string, fn: Parameters<AccountWrite>[1], opts?: AccountWriteOptions) => {
      written.push(opts);
      return { result: await fn(call), copied: true, stacked: ctx.members.length > 1, kept: [], ...(reached.length > 0 ? { reached } : {}) };
    },
  }) as unknown as AccountWrite;
  return { write, written };
}

/**
 * A task made in a sub-folder of the repository `main`, run in its worktree `tree`. The plugin is installed for this repository
 * ("Only me"), which Claude records under the main checkout. Git first answers, then cannot say (`gitAnswers = false`).
 */
function worktreeWorld() {
  const dir = path.join(ROOT, `w${(seq += 1)}`);
  const main = path.join(dir, "main");
  const workdir = path.join(main, "packages", "app");
  const tree = path.join(dir, "trees", "t1");
  for (const d of [workdir, tree]) mkdirSync(d, { recursive: true });
  const harness = accountOf("A");
  const task = { id: "t1", agent: harness.id, workdir, worktreePath: tree, isolation: "worktree", repositories: [] } as unknown as Task;
  const getTask = async (id: string) => (id === task.id ? task : null);

  let gitAnswers = true;
  const git = new Map<string, RepoLookup>([
    [tree, { top: tree, main, bare: false }],
    [workdir, { top: main, main, bare: false }],
  ]);
  const kept = new Map<string, string>();
  const config = makeConfigRead({
    lookupRepoRoots: async (folder) => (gitAnswers ? (git.get(folder) ?? "outside") : "unknown"),
    taskDirRealpath: async (folder) => folder,
    known: { preferences: { get: async (k) => kept.get(k) ?? null, set: async (k, v) => void kept.set(k, v) }, getTask },
  });

  const calls: string[] = [];
  const cli: Pick<ClaudeCli, "run"> = {
    run: async (_h: Harness, a: Run) => {
      calls.push(a.args.slice(0, 3).join(" "));
      if (a.args[1] === "marketplace") return ok([]);
      if (a.args[1] === "list") return ok({ installed: [{ id: PLUGIN, scope: "local", enabled: true, projectPath: main }], available: [] });
      return ok({});
    },
  };
  const { write, written } = recordingWrite({ writeAccount: harness.id, members: [harness.id] });
  const plugins = makePlugins({
    cli: cli as ClaudeCli,
    accountWrite: write,
    lockAccount: async (_id, fn) => fn(),
    afterChange: async () => ({ waiting: 0, held: false }),
    census: { scheduleRefresh: () => {} },
    sessions: { live: () => [] },
    configRead: config,
    getTask,
    getHarness: async (id) => (id === harness.id ? harness : null),
    isTrusted: async () => true,
    context: async () => ({ harnessId: harness.id, project: "listed", answeredBy: "files", stack: null }) as unknown as ExtContext,
  });
  return {
    main, workdir, tree, config, plugins, written, calls, kept,
    gitCannotSay: () => void (gitAnswers = false),
  };
}

describe("a task's worktree where git cannot say which repository it is in (R4-M5h)", () => {
  /** What git said of the worktree while it could, kept, and then git refusing. */
  async function rememberedThenUnknown() {
    const w = worktreeWorld();
    expect(await w.config.resolveRepoRoots(w.tree, { known: true, taskId: "t1" })).toEqual({ top: w.tree, main: w.main, bare: false });
    w.gitCannotSay();
    // Git itself cannot say now; only what it said of the task's source folder before names the repository.
    expect(await w.config.resolveRepoRoots(w.tree)).toBe("unknown");
    expect(JSON.parse(w.kept.get("claudeExt:repos") ?? "[]")).toEqual([{ dir: w.workdir, top: w.main, main: w.main, bare: false }]);
    return w;
  }

  test("R5-S2e: an uninstall for this repository names the main checkout's install record as the one it takes away", async () => {
    const w = await rememberedThenUnknown();
    await w.plugins.uninstall({ task: "t1" }, PLUGIN, { scope: "local" });
    expect(w.calls).toContain(`plugin uninstall ${PLUGIN}`);
    expect(w.written).toHaveLength(1);
    const predict = w.written[0]!.predict?.[INSTALLED];
    expect(predict).toBeDefined();
    // The record Claude keeps for this repository is under its main checkout, not under the worktree's folder.
    const doc: Obj = { plugins: { [PLUGIN]: [{ scope: "local", projectPath: w.main }, { scope: "local", projectPath: "/elsewhere" }] } };
    expect(predict!(doc)).toEqual({ plugins: { [PLUGIN]: [{ scope: "local", projectPath: "/elsewhere" }] } });
  });

  test("R5-S2f: a plugin installed for this repository is listed as the task's, not as another repository's", async () => {
    const w = await rememberedThenUnknown();
    const listed = await w.plugins.list({ task: "t1" });
    expect(listed.installed.map((p) => p.id)).toEqual([PLUGIN]);
    expect(listed.elsewhere).toEqual([]);
  });
});

test("an install whose record names no folder is not taken for one in Agetor's own working folder", async () => {
  const w = worktreeWorld();
  const record = { scope: "local", projectPath: "" };
  await w.plugins.uninstall({ task: "t1" }, PLUGIN, { scope: "local" });
  const real = process.cwd();
  process.chdir(w.tree);
  try {
    expect(w.written[0]!.predict![INSTALLED]!({ plugins: { [PLUGIN]: [record] } })).toBeNull();
  } finally {
    process.chdir(real);
  }
});

describe("a plugin's secret value on a backup account, after the wait for its lock", () => {
  const SECRET = "tok-abcd-1234";
  const NOT_IN_STACK = "This account was not seen in the stack any more, so its secret values were left as they are.";

  /** A stack of `first` and `backup`; the save is asked from the backup. `now`: the stack as `first`'s context says it after the wait. */
  function stackWorld(now: () => Promise<ExtContext["stack"]>, o: { reached?: string[]; backupHome?: (first: string) => string } = {}) {
    const [first, backup, other] = [accountOf("first"), accountOf("backup"), accountOf("other")];
    if (o.backupHome) backup.home = o.backupHome(first.home!);
    /** What a save answers instead of taking the values. */
    let saveAnswer: CliAnswer | null = null;
    const accounts = [first, backup, other];
    const stack = { writeAccount: first.id, members: [first.id, backup.id], mirrorsSettings: true };
    const saved: [string, unknown][] = [];
    const cli: Pick<ClaudeCli, "run"> = {
      run: async (h: Harness, a: Run) => {
        if (a.args.includes("--values-stdin")) {
          if (saveAnswer) return saveAnswer;
          saved.push([h.id, JSON.parse(a.stdin!)]);
          return ok({});
        }
        // `claude plugin configure <id> --json`: one secret option, set on no account yet.
        return ok({ schema: { token: { type: "string", title: "Token", sensitive: true } }, configured: [], inputs: {} });
      },
    };
    const { write } = recordingWrite(stack, o.reached ?? [backup.id]);
    const locked: string[] = [];
    const plugins = makePlugins({
      cli: cli as ClaudeCli,
      accountWrite: write,
      lockAccount: async (id, fn) => {
        locked.push(id);
        return fn();
      },
      afterChange: async () => ({ waiting: 0, held: false }),
      census: { scheduleRefresh: () => {} },
      sessions: { live: () => [] },
      configRead: { resolveRepoRoots: async () => "unknown" },
      getTask: async () => null,
      getHarness: async (id) => accounts.find((a) => a.id === id) ?? null,
      isTrusted: async () => true,
      context: async (scope) => {
        if ("harness" in scope && scope.harness === first.id) {
          return { harnessId: first.id, project: "account", answeredBy: "files", stack: await now() } as unknown as ExtContext;
        }
        return { harnessId: backup.id, project: "account", answeredBy: "files", stack } as unknown as ExtContext;
      },
    });
    const save = (token = SECRET) => plugins.setOptions({ harness: backup.id }, PLUGIN, { values: { token } });
    return {
      first, backup, other, stack, saved, locked, save,
      /** Every save is stopped before it answers. */
      unseen: () => void (saveAnswer = { ok: false, exitCode: -1, message: "Claude Code did not answer in time.", unknown: true } as unknown as CliAnswer),
      refuse: (message: string) => void (saveAnswer = { ok: false, exitCode: 1, message } as unknown as CliAnswer),
    };
  }

  test("R5-S2g: is not written once the stack's first account is another one, though the backup is still in the stack", async () => {
    let moved = false;
    const s = stackWorld(async () => (moved ? { writeAccount: s.other.id, members: [s.other.id, s.first.id, s.backup.id], mirrorsSettings: true } : s.stack));
    // The stack as it was: the backup gets the secret after the first one.
    expect(await s.save()).not.toHaveProperty("notSaved");
    expect(s.saved).toEqual([[s.first.id, { token: SECRET }], [s.backup.id, { token: SECRET }]]);

    // Another account became the stack's first while the save waited for the backup's lock.
    s.saved.length = 0;
    s.locked.length = 0;
    moved = true;
    const answer = await s.save();
    expect(s.locked).toEqual([s.backup.id]);
    expect(s.saved).toEqual([[s.first.id, { token: SECRET }]]);
    expect(answer.notSaved).toEqual([{ harnessId: s.backup.id, label: "backup", message: NOT_IN_STACK }]);
  });

  test("R5-S2h: is not written when the stack cannot be read after the wait (could not tell)", async () => {
    let fails = false;
    const s = stackWorld(async () => {
      if (fails) throw new Error("the database could not be read");
      return s.stack;
    });
    expect(await s.save()).not.toHaveProperty("notSaved");
    expect(s.saved.map(([id]) => id)).toEqual([s.first.id, s.backup.id]);

    s.saved.length = 0;
    s.locked.length = 0;
    fails = true;
    const answer = await s.save();
    expect(s.locked).toEqual([s.backup.id]);
    expect(s.saved).toEqual([[s.first.id, { token: SECRET }]]);
    // Said as an account that was not seen in the stack, not as a save that failed.
    expect(answer.notSaved).toEqual([{ harnessId: s.backup.id, label: "backup", message: NOT_IN_STACK }]);
  });

  test("an account the copy did not reach is said to have left the stack when it has, and to have got no copy while it is in it", async () => {
    let left = false;
    const s = stackWorld(async () => (left ? null : s.stack), { reached: [] });
    expect((await s.save()).notSaved).toMatchObject([{ harnessId: s.backup.id, message: expect.stringContaining("was not copied to this account") }]);
    left = true;
    expect((await s.save()).notSaved).toEqual([{ harnessId: s.backup.id, label: "backup", message: NOT_IN_STACK }]);
    expect(s.saved.map(([id]) => id)).toEqual([s.first.id, s.first.id]);
  });

  test("an account with the first one's folder, spelled in another way too, has the first one's secrets: neither written twice nor named as left out", async () => {
    const link = path.join(ROOT, `link-${(seq += 1)}`);
    const s = stackWorld(async () => s.stack, { backupHome: (first) => (symlinkSync(first, link), link) });
    expect(await s.save()).not.toHaveProperty("notSaved");
    expect(s.saved.map(([id]) => id)).toEqual([s.first.id]);

    s.unseen();
    const err = (await s.save().then(() => null, (e: unknown) => e)) as Error;
    expect(err.message).toContain("may have been made");
    expect(err.message).not.toContain("were not given the secret values");
  });

  test("a value of blanks alone is in every message, so Claude's own words are still shown", async () => {
    const s = stackWorld(async () => s.stack);
    s.refuse("the keychain is locked");
    const err = (await s.save("  ").then(() => null, (e: unknown) => e)) as Error;
    expect(err.message).toContain("the keychain is locked");
  });
});
