/**
 * skills.ts (docs/plans/claude-mcp-plugins-parity.md §3.10, §3.13, §7.4, T13c): the Skills tab over real files, the real settings
 * editor, the real project discovery, a real git worktree and a real clone (over a stand-in for ssh). The session is a small fake
 * with the answers of F17. What touches a task's folder runs with the disclaim switch off and on.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext, ExtProjectAccess, ExtStackView, SkillImportFile, SkillsOpResult } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SkillsDeps } from "./skills.ts";
import type { AccountWrite, ExtChange, ExtScope, ExtSession } from "./types.ts";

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

const { checkGitAddress, makeSkills, readSkillHeader } = await import("./skills.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { listAgentCapabilities } = await import("../commands.ts");
const { ExtError } = await import("./types.ts");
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
};
let changes: { harnessId: string; change: ExtChange; acting: string | undefined }[];
let capabilityCalls: (string | null)[];
let sessionOps: string[];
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
  w = { project: "listed", harnessId: "first", stack: null, session: null, turnOpen: false, now: 1_000_000 };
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

function skills(over: Partial<SkillsDeps> = {}) {
  const accountWrite: AccountWrite = (harnessId, fn) =>
    fn({ writeAccount: w.stack?.writeAccount ?? harnessId, members: w.stack?.members ?? [], mirrorsSettings: w.stack?.mirrorsSettings ?? true });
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

  test("without a session the state is the files', the nearest one first, and a broken file is named and skipped", async () => {
    for (const name of ["a", "b", "c", "d"]) put(path.join(userSkill(name), "SKILL.md"), skillMd(name, name));
    switches(settingsFile.user(), { a: "off", b: "off", c: "name-only", d: "nonsense" });
    switches(settingsFile.local(), { a: "name-only", b: "name-only" });
    switches(settingsFile.worktree(), { a: "user-invocable-only" });
    put(settingsFile.project(), "{ not json");
    const got = await skills().list(TASK);
    expect(got.skills.map((s) => [s.name, s.state, s.stateScope])).toEqual([
      ["a", "user-invocable-only", "local"], ["b", "name-only", "local"], ["c", "name-only", "user"], ["d", "on", "user"],
    ]);
    expect(got.problems).toEqual([{ path: settingsFile.project(), code: "ext-settings-unparsable" }]);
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

  test("an entry in the worktree's own local file, which wins, is changed too", async () => {
    switches(settingsFile.local(), { shared: "off" });
    switches(settingsFile.worktree(), { shared: "off", other: "off" });
    const done = await skills().setState(TASK, "shared", { state: "on", scope: "local" });
    expect(done.path).toBe(settingsFile.worktree());
    expect(stored(settingsFile.local())?.shared).toBeUndefined();
    expect(stored(settingsFile.worktree())).toEqual({ other: "off" });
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

  test("a backup account's change is stored on the first account and said to be copied, also in safe mode", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: false };
    const done = await skills().setState(TASK, "mine", { state: "off", scope: "user" });
    expect(done).toMatchObject({ writeAccount: "first", mirrored: true });
    expect(stored(settingsFile.user("first"))).toEqual({ mine: "off" });
    expect(existsSync(settingsFile.user("second"))).toBe(false);
  });
});

describe("creating a skill", () => {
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
    expect(shown.skills).toEqual([{ name: "my-skill", description: "x" }]);
    expect(shown.files.map((f) => f.path)).toEqual(["SKILL.md"]);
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

  test("a link inside a skill, to a file, a folder or itself outside, refuses the whole preview", async () => {
    for (const to of [put(path.join(dir, "secret.txt"), "secret"), dir, "../README.md"]) {
      rmSync(source, { recursive: true, force: true });
      fillSource();
      symlinkSync(to, path.join(source, "good", "link"));
      const no = await refusal(skills().previewImport(ACCOUNT, { path: source }));
      expect(no.code).toBe("invalid");
      expect(no.message).toContain("good/link is a symbolic link");
      expect(kept()).toEqual([]);
    }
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

  test("a folder Agetor may only read part of is not shown as if it were all", async () => {
    if (WIN || process.getuid?.() === 0) return;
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
      expect(shown.skills).toEqual([{ name: "good", description: "From git" }]);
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
});
