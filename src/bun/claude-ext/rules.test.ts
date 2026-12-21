/**
 * rules.ts (docs/plans/claude-mcp-plugins-parity.md §3.10, §7.2, T13d): the Permissions tab over real settings files, the real
 * editor and a real git worktree. The session is a small fake, and the Claude stub where what matters is how late it answers (F19).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext, ExtProjectAccess, ExtStackView, RulesOpResult, StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { makeStubDirs, STREAM_ARGS, StubProc } from "../fixtures/claude/claude-stub-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SettingsTabDeps } from "./rules.ts";
import type { AccountWrite, ExtChange, ExtScope, ExtSession, SettingsEditOp, SettingsTarget } from "./types.ts";

const WIN = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_DISCLAIM_BIN", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-rules-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.XDG_CONFIG_HOME = path.join(ROOT, "xdg");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
delete process.env.AGETOR_DISCLAIM_BIN;

const { makeRules } = await import("./rules.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { ExtError } = await import("./types.ts");
const { getDisclaimSwitch, setDisclaimSwitch } = await import("../disclaim.ts");
const savedSwitch = getDisclaimSwitch();
setDisclaimSwitch(false);

const stubs: StubProc[] = [];
afterAll(async () => {
  // Before the wait: a hook that runs into its time limit goes on beside the next file, and would hand that one the real home.
  restoreEnv();
  setDisclaimSwitch(savedSwitch);
  await Promise.all(stubs.map((s) => s.finish()));
  rmTestRoot(ROOT, DATA_DIR);
});

function git(args: string[], cwd: string): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

const TASK: ExtScope = { task: "task-1" };
let dir: string;
let main: string;
let tree: string;
/** What a test may change before it calls anything. */
let w: {
  task: { workdir: string; worktreePath: string | null } | null;
  project: ExtProjectAccess;
  harnessId: string;
  stack: ExtStackView | null;
  session: (() => ExtSession) | null;
  live: ExtSession[];
  afterChange: SettingsTabDeps["afterChange"];
  /** Whether the stand-in's copy to the stack was made. */
  copied: boolean;
  /** What else the stand-in's copy answers. */
  copyOut: { kept?: StackReplacement[]; note?: string };
};
/** Calls in order. */
let log: string[];
let changes: { harnessId: string; change: ExtChange; acting: string | undefined }[];
let n = 0;

beforeEach(() => {
  dir = path.join(ROOT, `case-${++n}`);
  main = path.join(dir, "main");
  tree = path.join(dir, "tree");
  for (const d of [main, path.join(dir, "first"), path.join(dir, "second")]) mkdirSync(d, { recursive: true });
  git(["init"], main);
  git(["commit", "--allow-empty", "-m", "init"], main);
  git(["worktree", "add", "-b", "task", tree], main);
  log = [];
  changes = [];
  w = {
    task: { workdir: main, worktreePath: tree },
    project: "listed",
    harnessId: "first",
    stack: null,
    session: null,
    live: [],
    afterChange: async (harnessId, change, acting) => {
      changes.push({ harnessId, change, acting: acting?.taskId });
      return { waiting: 0, held: false };
    },
    copied: true,
    copyOut: {},
  };
});

const file = {
  user: (account = "first") => path.join(dir, account, "settings.json"),
  project: () => path.join(tree, ".claude", "settings.json"),
  local: () => path.join(main, ".claude", "settings.local.json"),
  worktree: () => path.join(tree, ".claude", "settings.local.json"),
};
function put(to: string, permissions: Record<string, unknown>): void {
  mkdirSync(path.dirname(to), { recursive: true });
  writeFileSync(to, `${JSON.stringify({ permissions }, null, 2)}\n`);
}
const permissions = (of: string) => (JSON.parse(readFileSync(of, "utf8")) as { permissions: Record<string, string[]> }).permissions;

const getHarness = async (id: string): Promise<Harness | null> =>
  id === "first" || id === "second" ? ({ id, kind: "claude-code", label: id, home: path.join(dir, id), env: {} } as unknown as Harness) : null;

function deps(over: Partial<SettingsTabDeps> = {}): SettingsTabDeps {
  const run = <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) =>
    fn({ writeAccount: w.stack?.writeAccount ?? harnessId, members: w.stack?.members ?? [], mirrorsSettings: w.stack?.mirrorsSettings ?? true });
  const accountWrite: AccountWrite = Object.assign(run, {
    check: async () => {},
    withCopy: async <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) =>
      ({ result: await run(harnessId, fn), copied: w.copied, stacked: w.stack !== null, kept: [], ...w.copyOut }),
  });
  const settings = makeSettingsEdit({ accountWrite, getHarness, dataDir: path.join(dir, "data") });
  return {
    settings: {
      ...settings,
      edit: (target: SettingsTarget, op: SettingsEditOp) => {
        log.push(`${op.kind} ${target.kind}`);
        return settings.edit(target, op);
      },
    },
    sessions: {
      get: async () => {
        log.push("session");
        if (!w.session) throw new ExtError("ext-no-session", "no session");
        return w.session();
      },
      live: () => w.live,
    },
    resolveRepoRoots: makeConfigRead().resolveRepoRoots,
    getTask: async () => w.task,
    getHarness,
    afterChange: (...a) => w.afterChange(...a),
    context: async (scope): Promise<ExtContext> => ({
      harnessId: w.harnessId,
      harnessLabel: `Account ${w.harnessId}`,
      email: null,
      taskId: "task" in scope ? scope.task : null,
      answeredBy: "files",
      project: w.project,
      scopes: w.project === "listed" ? ["user", "local", "project"] : ["user"],
      turnOpen: false,
      hasConversation: false,
      claudeVersion: "2.1.350",
      stack: w.stack,
    }),
    ...over,
  };
}
const rules = (over: Partial<SettingsTabDeps> = {}) => makeRules(deps(over));

const session = (call: (op: string) => Promise<unknown>, kind: ExtSession["kind"] = "live"): ExtSession => ({
  kind, harnessId: w.harnessId, taskId: "task-1", cwd: tree, repoKey: main, call: (async (op: string) => call(op)) as ExtSession["call"],
});
type SessionRule = RulesOpResult["state"]["rules"][number];
const answering = (list: SessionRule[], managedOnly = false) => () =>
  session(async () => ({ state: { rules: list, workspaceDirectories: [{ path: "/from-session", source: "localSettings" }], originalCwd: tree, managedOnly } }));

async function refusal(work: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await work;
  } catch (e) {
    if (e instanceof ExtError) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error("it was not refused");
}

describe("the list", () => {
  test("every rule and folder with its source and file; both local files are told apart (F16, F20)", async () => {
    put(file.user(), { allow: ["Read"], additionalDirectories: ["/extra/user"] });
    put(file.project(), { deny: ["WebFetch"] });
    put(file.local(), { ask: ["Edit"] });
    put(file.worktree(), { allow: ["Bash(npm test *)"], additionalDirectories: ["/extra/tree"] });
    // As Claude answers: one name for both local files, and every folder called local.
    w.session = answering([
      { behavior: "allow", source: "userSettings", rule: "Read", description: { prefix: "Any use of the ", emphasis: "Read", suffix: " tool" } },
      { behavior: "ask", source: "localSettings", rule: "Edit" },
      { behavior: "allow", source: "localSettings", rule: "Bash(npm test *)" },
      { behavior: "deny", source: "projectSettings", rule: "WebFetch" },
    ]);
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => [r.source, r.behavior, r.rule, r.path, r.actions])).toEqual([
      ["user", "allow", "Read", file.user(), ["remove"]],
      ["project", "deny", "WebFetch", file.project(), ["remove"]],
      ["local", "ask", "Edit", file.local(), ["remove"]],
      ["local-worktree", "allow", "Bash(npm test *)", file.worktree(), ["remove"]],
    ]);
    expect(got.rules[3]!.sourceLabel).toBe("Only me, this worktree");
    expect(got.rules[0]!.description).toBe("Any use of the Read tool");
    expect(got.folders.map((f) => [f.source, f.folder, f.path])).toEqual([
      ["user", "/extra/user", file.user()],
      ["local-worktree", "/extra/tree", file.worktree()],
    ]);
    expect(got.problems).toEqual([]);
    expect(got.context.answeredBy).toBe("live");
  });

  test("managed, plugin and flag rules come from the session, read-only and with no file", async () => {
    w.session = answering([
      { behavior: "deny", source: "policySettings", rule: "WebFetch" },
      { behavior: "allow", source: "pluginSettings", rule: "Read" },
      { behavior: "allow", source: "flagSettings", rule: "Edit" },
    ], true);
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => [r.source, r.rule, r.path, r.actions])).toEqual([
      ["managed", "WebFetch", null, []],
      ["plugin", "Read", null, []],
      ["session", "Edit", null, []],
    ]);
    expect(got.managedOnly).toBe(true);
  });

  test("with no session the files are the whole list", async () => {
    put(file.user(), { allow: ["Read"] });
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => r.rule)).toEqual(["Read"]);
    expect(got.context.answeredBy).toBe("files");

    // Also when a session is there and cannot answer, or answers something else.
    w.session = () => session(async () => ({ state: {} }));
    expect((await rules().list(TASK)).context.answeredBy).toBe("files");
  });

  test.skipIf(WIN)("a file that cannot be read is a problem of its own; the session still shows what is in it", async () => {
    mkdirSync(path.dirname(file.project()), { recursive: true });
    writeFileSync(file.project(), "{ not json");
    const dotfile = path.join(dir, "dotfiles-settings.json");
    put(dotfile, { allow: ["Read"] });
    symlinkSync(dotfile, file.user());
    put(file.local(), { ask: ["Edit"] });
    w.session = answering([
      { behavior: "allow", source: "userSettings", rule: "Read" },
      { behavior: "ask", source: "localSettings", rule: "Edit" },
    ]);
    const got = await rules().list(TASK);
    expect(got.problems).toEqual([
      { path: file.user(), code: "ext-settings-symlink" },
      { path: file.project(), code: "ext-settings-unparsable" },
    ]);
    expect(got.rules.map((r) => [r.source, r.rule, r.path, r.actions])).toEqual([
      ["local", "Edit", file.local(), ["remove"]],
      ["user", "Read", file.user(), []],
    ]);
  });

  test("a plain checkout has one local file, listed once", async () => {
    w.task = { workdir: main, worktreePath: null };
    put(file.local(), { ask: ["Edit"] });
    expect((await rules().list(TASK)).rules.map((r) => [r.source, r.path])).toEqual([["local", file.local()]]);
  });

  test("the worktree of a bare repository: its own local file is the local one", async () => {
    git(["config", "core.bare", "true"], main);
    put(file.worktree(), { ask: ["Edit"] });
    expect((await rules().list(TASK)).rules.map((r) => [r.source, r.path])).toEqual([["local", file.worktree()]]);
    expect((await rules().add(TASK, { behavior: "allow", rule: "Read", scope: "local" })).path).toBe(file.worktree());
  });

  test("a worktree whose repository cannot be told: the place is named as unknown, no file is called unreadable, Claude's own rows have no place, and nothing is written to the worktree instead", async () => {
    put(file.worktree(), { ask: ["Edit"] });
    w.session = answering([{ rule: "Grep", behavior: "allow", source: "localSettings" } as SessionRule]);
    const r = rules({ resolveRepoRoots: async () => "unknown" as const });
    const got = await r.list(TASK);
    expect(got.problems.map((p) => [p.code, path.basename(p.path)])).toEqual([["ext-settings-unknown-location", "settings.local.json"]]);
    expect(got.rules.map((x) => [x.source, x.rule, x.path])).toEqual([["local-worktree", "Edit", file.worktree()], ["local", "Grep", null]]);
    expect((await refusal(r.add(TASK, { behavior: "allow", rule: "Read", scope: "local" }))).code).toBe("not-found");
    expect(permissions(file.worktree())).toEqual({ ask: ["Edit"] });
    expect(log).not.toContain("rule-add local");
  });

  for (const project of ["account", "untrusted", "not-started", "multi-repository"] as const) {
    test(`${project}: only the account's own file, for the list and for a change`, async () => {
      put(file.user(), { allow: ["Read"] });
      put(file.project(), { deny: ["WebFetch"] });
      put(file.local(), { ask: ["Edit"] });
      w.project = project;
      const scope: ExtScope = project === "account" ? { harness: "first" } : TASK;
      expect((await rules().list(scope)).rules.map((r) => r.rule)).toEqual(["Read"]);

      const code = project === "untrusted" ? "ext-not-trusted" : "invalid";
      expect((await refusal(rules().add(scope, { behavior: "allow", rule: "Glob", scope: "local" }))).code).toBe(code);
      expect((await refusal(rules().remove(scope, { behavior: "deny", rule: "WebFetch", source: "project" }))).code).toBe(code);
      expect(permissions(file.project())).toEqual({ deny: ["WebFetch"] });
      expect((await rules().add(scope, { behavior: "allow", rule: "Glob", scope: "user" })).changed).toBe(true);
    });
  }
});

describe("changes", () => {
  test("each scope is added to its own file, and the answer says which, with the undo", async () => {
    const wanted = { user: file.user(), local: file.local(), project: file.project() };
    for (const scope of ["user", "local", "project"] as const) {
      const got = await rules().add(TASK, { behavior: "deny", rule: "Bash(rm *)", scope });
      expect(got).toMatchObject({ ok: true, changed: true, path: wanted[scope], mirrored: true, writeAccount: scope === "user" ? "first" : null });
      expect(permissions(wanted[scope])).toEqual({ deny: ["Bash(rm *)"] });
      await deps().settings.undo(got.backupId!);
      expect(existsSync(wanted[scope])).toBe(false);
    }
    expect(existsSync(file.worktree())).toBe(false);
    expect(log).not.toContain("session");
  });

  test("a rule only in the worktree's local file is removed there (F20)", async () => {
    put(file.local(), { ask: ["Edit"] });
    put(file.worktree(), { ask: ["Edit", "Write"] });
    const got = await rules().remove(TASK, { behavior: "ask", rule: "Write", source: "local-worktree" });
    expect(got).toMatchObject({ changed: true, path: file.worktree() });
    expect(got.backupId).toBeString();
    expect(permissions(file.worktree())).toEqual({ ask: ["Edit"] });
    expect(permissions(file.local())).toEqual({ ask: ["Edit"] });
    expect((await refusal(rules().remove(TASK, { behavior: "ask", rule: "Write", source: "local-worktree" }))).code).toBe("not-found");
    // It is for what is already there, never for a new rule.
    expect((await refusal(rules().add(TASK, { behavior: "ask", rule: "Write", scope: "local-worktree" as never }))).code).toBe("invalid");
  });

  test("a managed, plugin or session rule cannot be removed", async () => {
    for (const source of ["managed", "plugin", "session", "constructor", undefined]) {
      expect((await refusal(rules().remove(TASK, { behavior: "deny", rule: "WebFetch", source: source as never }))).code).toBe("invalid");
    }
    expect(log).toEqual([]);
  });

  test("folders", async () => {
    const added = await rules().addFolder(TASK, { folder: "/extra/docs", scope: "local" });
    expect(added).toMatchObject({ changed: true, path: file.local() });
    expect((await rules().list(TASK)).folders.map((f) => [f.source, f.folder, f.path, f.actions])).toEqual([["local", "/extra/docs", file.local(), ["remove"]]]);
    const removed = await rules().removeFolder(TASK, { folder: "/extra/docs", scope: "local" });
    expect(removed.backupId).toBeString();
    expect((await rules().list(TASK)).folders).toEqual([]);
  });

  test("a * in the server's name: refused for allow with the reason, fine for ask and deny", async () => {
    for (const rule of ["mcp__*", "mcp__git*__search", " mcp__*__get ", "mcp__git*"]) {
      const { code, message } = await refusal(rules().add(TASK, { behavior: "allow", rule, scope: "user" }));
      expect(code).toBe("invalid");
      expect(message).toContain("ignores an allow rule with a * in the server's name");
    }
    for (const rule of ["mcp__git__*", "mcp__git__get_*", "mcp__my-server", "Bash(npm *)"]) {
      expect((await rules().add(TASK, { behavior: "allow", rule, scope: "user" })).changed).toBe(true);
    }
    expect((await rules().add(TASK, { behavior: "deny", rule: "mcp__*", scope: "user" })).changed).toBe(true);
    expect((await rules().add(TASK, { behavior: "ask", rule: "mcp__git*__search", scope: "user" })).changed).toBe(true);
    expect(permissions(file.user()).allow).toEqual(["mcp__git__*", "mcp__git__get_*", "mcp__my-server", "Bash(npm *)"]);
  });

  test("running sessions are told once, with the acting one; a change that changes nothing tells nobody", async () => {
    w.live = [session(async () => null)];
    await rules().add(TASK, { behavior: "allow", rule: "Read", scope: "user" });
    expect(changes).toEqual([{ harnessId: "first", change: { kind: "settings" }, acting: "task-1" }]);
    expect(await rules().add(TASK, { behavior: "allow", rule: "Read", scope: "user" })).toMatchObject({ ok: true, changed: false, backupId: null });
    expect(changes).toHaveLength(1);
  });

  test("a stored change is answered with its undo even when telling the sessions fails", async () => {
    w.afterChange = async () => {
      throw new Error("the host went away");
    };
    const got = await rules().add(TASK, { behavior: "allow", rule: "Read", scope: "user" });
    expect(got).toMatchObject({ changed: true, waiting: 0, held: false });
    expect(got.backupId).toBeString();
  });
});

describe("a backup account of a stack (§7.2)", () => {
  beforeEach(() => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
  });

  test("full mode: the first account's file is listed and changed, and it is copied on", async () => {
    put(file.user("first"), { allow: ["Read"] });
    put(file.user("second"), { allow: ["Read"] });
    expect((await rules().list(TASK)).rules.map((r) => [r.source, r.path])).toEqual([["user", file.user("first")]]);
    const got = await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "user" });
    expect(got).toMatchObject({ path: file.user("first"), mirrored: true, writeAccount: "first" });
  });

  test("safe mode: the change stays on the first account and says so; the backup's own rules are its own, and can be removed", async () => {
    w.stack!.mirrorsSettings = false;
    put(file.user("first"), { allow: ["Read"] });
    put(file.user("second"), { allow: ["Read"], deny: ["WebFetch"] });
    // The session runs with the backup's own file, which the stack's copy never replaces in this mode: all of it is its own.
    w.session = answering([{ behavior: "deny", source: "userSettings", rule: "WebFetch" }]);
    expect((await rules().list(TASK)).rules.map((r) => [r.source, r.sourceLabel, r.rule, r.path, r.actions])).toEqual([
      ["user", "All my projects", "Read", file.user("first"), ["remove"]],
      ["own", "Only Account second", "Read", file.user("second"), ["remove"]],
      ["own", "Only Account second", "WebFetch", file.user("second"), ["remove"]],
    ]);
    const removed = await rules().remove(TASK, { behavior: "deny", rule: "WebFetch", source: "own" });
    expect(removed).toMatchObject({ changed: true, path: file.user("second"), mirrored: false, writeAccount: "second" });
    expect(permissions(file.user("second"))).toEqual({ allow: ["Read"], deny: [] });
    expect(changes.at(-1)).toMatchObject({ harnessId: "second", change: { kind: "settings" } });
    const got = await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "user" });
    expect(got).toMatchObject({ changed: true, path: file.user("first"), mirrored: false, writeAccount: "first" });
    expect(permissions(file.user("first"))).toEqual({ allow: ["Read", "Glob"] });
    expect(permissions(file.user("second"))).toEqual({ allow: ["Read"], deny: [] });
    // A repository's file belongs to no account.
    expect(await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "project" })).toMatchObject({ mirrored: true, writeAccount: null });
  });
});

describe("a backup account's own entries", () => {
  beforeEach(() => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
  });

  test("full mode: what the first account's file lacks is listed as the backup's own, removable there, and never added to", async () => {
    put(file.user("first"), { allow: ["Read"], additionalDirectories: ["/shared"] });
    put(file.user("second"), { allow: ["Read", "Bash(own *)"], additionalDirectories: ["/shared", "/mine"] });
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => [r.source, r.sourceLabel, r.rule, r.path, r.actions])).toEqual([
      ["user", "All my projects", "Read", file.user("first"), ["remove"]],
      ["own", "Only Account second", "Bash(own *)", file.user("second"), ["remove"]],
    ]);
    expect(got.folders.map((f) => [f.source, f.folder])).toEqual([["user", "/shared"], ["own", "/mine"]]);
    expect(await rules().removeFolder(TASK, { folder: "/mine", scope: "own" })).toMatchObject({ changed: true, mirrored: false, writeAccount: "second" });
    expect(await rules().remove(TASK, { behavior: "allow", rule: "Bash(own *)", source: "own" })).toMatchObject({ path: file.user("second") });
    expect(permissions(file.user("second"))).toEqual({ allow: ["Read"], additionalDirectories: ["/shared"] });
    expect(permissions(file.user("first"))).toEqual({ allow: ["Read"], additionalDirectories: ["/shared"] });
    expect(changes.map((c) => c.harnessId)).toEqual(["second", "second"]);
    for (const add of [
      () => rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "own" as never }),
      () => rules().addFolder(TASK, { folder: "/x", scope: "own" as never }),
    ]) expect((await refusal(add())).code).toBe("invalid");
  });

  test("the first account has no rows of its own, and a copy that was not made is not called mirrored", async () => {
    w.harnessId = "first";
    put(file.user("first"), { allow: ["Read"] });
    expect((await rules().list(TASK)).rules.map((r) => r.source)).toEqual(["user"]);
    expect((await refusal(rules().remove(TASK, { behavior: "allow", rule: "Read", source: "own" }))).code).toBe("invalid");
    w.copied = false;
    expect(await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "user" })).toMatchObject({ changed: true, mirrored: false });
  });

  test("a copy that did not work says so; a stack that keeps rules on its first account says nothing more", async () => {
    w.harnessId = "first";
    w.copied = false;
    const failed = await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "user" });
    expect([failed.mirrored, failed.note]).toEqual([false, "Copying it to the stack's other accounts did not work this time, so they do not have it yet."]);
    w.stack!.mirrorsSettings = false;
    const kept = await rules().add(TASK, { behavior: "allow", rule: "Grep", scope: "user" });
    expect([kept.mirrored, kept.note]).toEqual([false, undefined]);
    w.copied = true;
    expect((await rules().add(TASK, { behavior: "allow", rule: "Find", scope: "user" })).note).toBeUndefined();
  });

  test("what the copy kept on another account, and its note, reach the answer", async () => {
    w.harnessId = "first";
    w.copied = false;
    const kept: StackReplacement[] = [{ harnessId: "second", label: "Account second", kind: "rule", text: "allow Bash(own *)" }];
    w.copyOut = { kept, note: "Saved on Account first. Account second keeps its own: allow Bash(own *)." };
    const got = await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "user" });
    expect([got.mirrored, got.kept, got.note]).toEqual([false, kept, "Saved on Account first. Account second keeps its own: allow Bash(own *)."]);
  });

  test("the stack's order changed after the place was read: the answer names the account the edit was made on", async () => {
    w.harnessId = "first";
    const base = deps().settings;
    const r = rules({
      settings: {
        ...base,
        edit: (target: SettingsTarget, op: SettingsEditOp) => {
          // Another window made "second" the first account just before the edit took the lock.
          w.stack = { writeAccount: "second", members: ["second", "first"], mirrorsSettings: true };
          return base.edit(target, op);
        },
      },
    });
    const got = await r.add(TASK, { behavior: "allow", rule: "Glob", scope: "user" });
    expect([got.writeAccount, got.path]).toEqual(["second", file.user("second")]);
    expect(permissions(file.user("second"))).toEqual({ allow: ["Glob"] });
    expect(existsSync(file.user("first"))).toBe(false);
  });
});

describe("a folder whose .claude is where an account keeps its settings", () => {
  test("a task in the home folder: ~/.claude is not this project's, so it is not listed as such and no edit reaches it", async () => {
    const home = process.env.HOME!;
    mkdirSync(home, { recursive: true });
    put(path.join(home, ".claude", "settings.json"), { allow: ["DefaultAccount"] });
    put(file.user(), { allow: ["Read"] });
    w.task = { workdir: home, worktreePath: null };
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => [r.source, r.rule])).toEqual([["user", "Read"]]);
    for (const scope of ["project", "local"] as const) {
      const refused = await refusal(rules().add(TASK, { behavior: "allow", rule: "Glob", scope }));
      expect(refused.code).toBe("invalid");
      expect(refused.message).toContain("where a Claude account keeps its own settings");
    }
    expect((await refusal(rules().remove(TASK, { behavior: "allow", rule: "DefaultAccount", source: "project" }))).code).toBe("invalid");
    expect(permissions(path.join(home, ".claude", "settings.json"))).toEqual({ allow: ["DefaultAccount"] });
    expect(existsSync(path.join(home, ".claude", "settings.local.json"))).toBe(false);
    // Refused before the editor was asked: no edit was tried.
    expect(log.filter((l) => l !== "session")).toEqual([]);
  });

  test("a worktree whose .claude is an account's config folder: that one is left out, the main checkout's local file is still this project's", async () => {
    put(file.project(), { deny: ["WebFetch"] });
    put(file.local(), { ask: ["Edit"] });
    const r = rules({ accountFolders: async () => [path.join(tree, ".claude")] });
    expect((await r.list(TASK)).rules.map((x) => [x.source, x.rule])).toEqual([["local", "Edit"]]);
    expect((await refusal(r.add(TASK, { behavior: "allow", rule: "Glob", scope: "project" }))).code).toBe("invalid");
    expect((await r.add(TASK, { behavior: "allow", rule: "Grep", scope: "local" })).path).toBe(file.local());
    expect(permissions(file.project())).toEqual({ deny: ["WebFetch"] });
  });
});

describe("which files Claude reads for the session's folder", () => {
  test("a task in a sub-folder: the project's file is the folder's own, and its own local file is listed under the main checkout's", async () => {
    const sub = path.join(main, "pkg");
    mkdirSync(sub);
    w.task = { workdir: sub, worktreePath: null };
    put(path.join(main, ".claude", "settings.json"), { allow: ["NotRead"] });
    put(path.join(sub, ".claude", "settings.json"), { deny: ["WebFetch"] });
    put(path.join(sub, ".claude", "settings.local.json"), { ask: ["Edit"] });
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => [r.source, r.rule, r.path])).toEqual([
      ["project", "WebFetch", path.join(sub, ".claude", "settings.json")],
      ["local-worktree", "Edit", path.join(sub, ".claude", "settings.local.json")],
    ]);
    expect(got.context.localInWorktree).toBeUndefined();
    // Not a worktree's file: the sub-folder's own.
    expect(got.rules.map((r) => r.sourceLabel)).toEqual(["Shared with the project", "Only me, this folder"]);
    await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "project" });
    await rules().add(TASK, { behavior: "allow", rule: "Grep", scope: "local" });
    expect(permissions(path.join(sub, ".claude", "settings.json"))).toEqual({ deny: ["WebFetch"], allow: ["Glob"] });
    expect(permissions(file.local())).toEqual({ allow: ["Grep"] });
    expect(permissions(path.join(main, ".claude", "settings.json"))).toEqual({ allow: ["NotRead"] });
  });

  test("a worktree of a repository whose git folder is elsewhere: Claude keeps the local file in the worktree, and the context says so", async () => {
    const repo = path.join(dir, "sep");
    mkdirSync(repo);
    git(["init", "--separate-git-dir", path.join(dir, "sep.git")], repo);
    git(["commit", "--allow-empty", "-m", "init"], repo);
    const wt = path.join(dir, "sep-tree");
    git(["worktree", "add", "-b", "sep-task", wt], repo);
    w.task = { workdir: repo, worktreePath: wt };
    const got = await rules().list(TASK);
    expect(got.context.localInWorktree).toBe(true);
    await rules().add(TASK, { behavior: "allow", rule: "Grep", scope: "local" });
    expect(permissions(path.join(wt, ".claude", "settings.local.json"))).toEqual({ allow: ["Grep"] });
    expect(existsSync(path.join(repo, ".claude"))).toBe(false);
  });

  test("on Windows, or when the main checkout is someone else's, the same: the local file is the worktree's", async () => {
    const { settingsFoldersOf, realSettingsFoldersDeps } = await import("./settings-files.ts");
    const real = realSettingsFoldersDeps(makeConfigRead().resolveRepoRoots);
    for (const platform of [{ ...real.platform, windows: true }, { ...real.platform, uid: (process.getuid?.() ?? 0) + 1 }]) {
      const settingsFolders = (folder: string, worktree: boolean) => settingsFoldersOf(folder, worktree, { ...real, platform });
      const got = await rules({ settingsFolders }).list(TASK);
      expect(got.context.localInWorktree).toBe(true);
      await rules({ settingsFolders }).add(TASK, { behavior: "allow", rule: "Grep", scope: "local" });
      expect(permissions(file.worktree())).toEqual({ allow: ["Grep"] });
      expect(existsSync(file.local())).toBe(false);
      await rules({ settingsFolders }).remove(TASK, { behavior: "allow", rule: "Grep", source: "local" });
    }
  });

  test.skipIf(WIN)("a project file reached through a linked .claude is listed read-only, with the problem named", async () => {
    const shared = path.join(dir, "shared");
    put(path.join(shared, "settings.json"), { deny: ["WebFetch"] });
    symlinkSync(shared, path.join(tree, ".claude"));
    const got = await rules().list(TASK);
    expect(got.rules.map((r) => [r.source, r.rule, r.actions])).toEqual([["project", "WebFetch", []]]);
    expect(got.problems).toEqual([
      { path: file.project(), code: "ext-settings-symlink" },
      { path: file.worktree(), code: "ext-settings-symlink" },
    ]);
    expect((await refusal(rules().remove(TASK, { behavior: "deny", rule: "WebFetch", source: "project" }))).code).toBe("ext-settings-symlink");
  });
});

describe("against the stub", () => {
  test.skipIf(WIN)("the session shows an edit 2.5 s late (F19); the list is right at once, both ways", async () => {
    put(file.user(), { allow: ["Read"] });
    const stub = new StubProc(
      { ...makeStubDirs(dir, "stub"), cwd: tree, configDir: path.join(dir, "first") },
      { args: STREAM_ARGS, env: { ext: { rulesLagMs: 2500 } } },
    );
    stubs.push(stub);
    const answer = async () => (await stub.request("list_permission_rules")).response as unknown as RulesOpResult;
    const inSession = async () => (await answer()).state.rules.map((r) => r.rule);
    w.session = () => session(answer);
    const listed = async () => {
      const got = await rules().list(TASK);
      expect(got.context.answeredBy).toBe("live");
      return got.rules.map((r) => r.rule);
    };
    expect(await inSession()).toEqual(["Read"]);

    await rules().add(TASK, { behavior: "allow", rule: "Glob", scope: "user" });
    await rules().remove(TASK, { behavior: "allow", rule: "Read", source: "user" });
    expect(await listed()).toEqual(["Glob"]);
    // The positive control: the session was still behind when that list was made.
    expect(await inSession()).toEqual(["Read"]);

    const end = Date.now() + 8000;
    while ((await inSession()).join() !== "Glob") {
      if (Date.now() > end) throw new Error("the session never showed the edit");
      await Bun.sleep(20);
    }
    const last = await rules().list(TASK);
    expect(last.rules.map((r) => [r.rule, r.source, r.description])).toEqual([["Glob", "user", "Any use of the Glob tool"]]);
  }, 20_000);
});
