/**
 * hooks.ts (docs/plans/claude-mcp-plugins-parity.md §3.10, T13d): the Hooks tab over real settings files, the real editor and a
 * real git worktree, with a small fake session and with the Claude stub. Where a scope's files are is tested in rules.test.ts.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXT_MASK, HOOK_EVENT_CATALOG, type ExtContext, type ExtStackView, type HooksOpResult } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { STUB_MARKETPLACE } from "../fixtures/claude/index.ts";
import { makeStubDirs, STREAM_ARGS, StubProc } from "../fixtures/claude/claude-stub-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SettingsTabDeps } from "./rules.ts";
import type { AccountWrite, ExtScope, ExtSession } from "./types.ts";

const WIN = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_DISCLAIM_BIN", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-ext-hooks-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.XDG_CONFIG_HOME = path.join(ROOT, "xdg");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
delete process.env.AGETOR_DISCLAIM_BIN;

const { makeHooks } = await import("./hooks.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { ExtError } = await import("./types.ts");
const { getDisclaimSwitch, setDisclaimSwitch } = await import("../disclaim.ts");
const savedSwitch = getDisclaimSwitch();
setDisclaimSwitch(false);

const stubs: StubProc[] = [];
afterAll(async () => {
  // Before the wait, as in rules.test.ts: a hook that runs into its time limit goes on beside the next file.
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
let w: { harnessId: string; stack: ExtStackView | null; session: (() => ExtSession) | null };
let asked: number;
let n = 0;

beforeEach(() => {
  dir = path.join(ROOT, `case-${++n}`);
  main = path.join(dir, "main");
  tree = path.join(dir, "tree");
  for (const d of [main, path.join(dir, "first"), path.join(dir, "second")]) mkdirSync(d, { recursive: true });
  git(["init"], main);
  git(["commit", "--allow-empty", "-m", "init"], main);
  git(["worktree", "add", "-b", "task", tree], main);
  w = { harnessId: "first", stack: null, session: null };
  asked = 0;
});

const file = {
  user: (account = "first") => path.join(dir, account, "settings.json"),
  project: () => path.join(tree, ".claude", "settings.json"),
  local: () => path.join(main, ".claude", "settings.local.json"),
  worktree: () => path.join(tree, ".claude", "settings.local.json"),
};
type Config = Record<string, unknown>;
const command = (text: string): Config => ({ type: "command", command: text });
function put(to: string, settings: Config): void {
  mkdirSync(path.dirname(to), { recursive: true });
  writeFileSync(to, `${JSON.stringify(settings, null, 2)}\n`);
}
const hooksIn = (of: string) => (JSON.parse(readFileSync(of, "utf8")) as { hooks: Config }).hooks;

const getHarness = async (id: string): Promise<Harness | null> =>
  id === "first" || id === "second" ? ({ id, kind: "claude-code", label: id, home: path.join(dir, id), env: {} } as unknown as Harness) : null;

function hooks() {
  const run = <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) =>
    fn({ writeAccount: w.stack?.writeAccount ?? harnessId, members: w.stack?.members ?? [], mirrorsSettings: w.stack?.mirrorsSettings ?? true });
  const accountWrite: AccountWrite = Object.assign(run, {
    check: async () => {},
    withCopy: async <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>) =>
      ({ result: await run(harnessId, fn), copied: true, stacked: false, kept: [] }),
  });
  const deps: SettingsTabDeps = {
    settings: makeSettingsEdit({ accountWrite, getHarness, dataDir: path.join(dir, "data") }),
    sessions: {
      get: async () => {
        asked++;
        if (!w.session) throw new ExtError("ext-no-session", "no session");
        return w.session();
      },
      live: () => [],
    },
    resolveRepoRoots: makeConfigRead().resolveRepoRoots,
    getTask: async () => ({ workdir: main, worktreePath: tree }),
    getHarness,
    afterChange: async () => ({ waiting: 0, held: false }),
    context: async (): Promise<ExtContext> => ({
      harnessId: w.harnessId,
      harnessLabel: `Account ${w.harnessId}`,
      email: null,
      taskId: "task-1",
      answeredBy: "files",
      project: "listed",
      scopes: ["user", "local", "project"],
      turnOpen: false,
      hasConversation: false,
      claudeVersion: "2.1.350",
      stack: w.stack,
    }),
  };
  return makeHooks(deps);
}

const session = (call: (op: string) => Promise<unknown>, kind: ExtSession["kind"] = "live"): ExtSession => ({
  kind, harnessId: w.harnessId, taskId: "task-1", cwd: tree, repoKey: main, call: (async (op: string) => call(op)) as ExtSession["call"],
});
type SessionHook = HooksOpResult["hooks"][number];
const CATALOG = [{ name: "PreToolUse", summary: "Before tool execution", supportsMatcher: true }, { name: "Stop", summary: "At the end", supportsMatcher: false }];
/** As Claude answers: with hooks off each one is still listed, `events` holds only events that have hooks (F17). */
function answer(list: Partial<SessionHook>[], o: { off?: boolean; catalog?: HooksOpResult["eventCatalog"] } = {}): HooksOpResult {
  const rows = list.map((h): SessionHook => ({
    event: "Stop", matcher: "", source: "userSettings", sourceLabel: "", type: "command", displayText: "", commandText: "", ...h, ...(o.off ? { disabled: true } : {}),
  }));
  const eventCatalog = o.catalog ?? CATALOG;
  return {
    events: eventCatalog.filter((e) => rows.some((r) => r.event === e.name)),
    hooks: rows,
    eventCatalog,
    policy: { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: o.off === true },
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
  test("hooks of every file with their place, and the session's plugin and managed hooks read-only", async () => {
    put(file.user(), { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [command("echo  one\n&& echo two"), { type: "prompt", prompt: "Is it safe?" }] }] } });
    put(file.project(), { hooks: { Stop: [{ hooks: [{ type: "command", command: "/bin/check", args: ["--all", "x"] }] }] } });
    put(file.local(), { hooks: { Stop: [{ hooks: [{ type: "mcp_tool", server: "acme", tool: "notify" }] }] } });
    put(file.worktree(), { hooks: { Stop: [{ hooks: [command("echo tree")] }] } });
    w.session = () => session(async () => answer([
      { source: "userSettings", event: "PreToolUse", matcher: "Bash", commandText: "echo one" },
      { source: "localSettings", commandText: "echo gone a moment ago" },
      { source: "pluginHook", pluginName: "reports", commandText: "true reports" },
      { source: "policySettings", type: "http", displayText: "Audit", commandText: "https://audit.example.invalid/?key=abcd1234" },
    ]));
    const got = await hooks().list(TASK);
    expect(got.hooks.map((h) => [h.source, h.event, h.matcher, h.type, h.text, h.path, h.actions])).toEqual([
      ["user", "PreToolUse", "Bash", "command", "echo one && echo two", file.user(), ["edit", "remove"]],
      ["user", "PreToolUse", "Bash", "prompt", "Is it safe?", file.user(), ["edit", "remove"]],
      ["project", "Stop", "", "command", "/bin/check --all x", file.project(), ["edit", "remove"]],
      ["local", "Stop", "", "mcp_tool", "acme notify", file.local(), ["edit", "remove"]],
      ["local-worktree", "Stop", "", "command", "echo tree", file.worktree(), ["edit", "remove"]],
      ["plugin", "Stop", "", "command", "true reports", null, []],
      ["managed", "Stop", "", "http", `https://audit.example.invalid/?key=${EXT_MASK}`, null, []],
    ]);
    expect(got.hooks[5]!.sourceLabel).toBe("Plugin reports");
    expect(got.context.answeredBy).toBe("live");
  });

  test("header values and address secrets never leave", async () => {
    put(file.user(), { hooks: { Stop: [{ hooks: [{ type: "http", url: "https://user:pw-fixture@hooks.example.invalid/x?sig=sig-fixture", headers: { "X-Auth": "header-fixture" } }] }] } });
    const got = await hooks().list(TASK);
    expect(got.hooks).toHaveLength(1);
    // The user part is masked in place, so an edit sent back with the mask keeps the stored one.
    expect(got.hooks[0]!.config).toEqual({ type: "http", url: `https://${EXT_MASK}@hooks.example.invalid/x?sig=${EXT_MASK}`, headers: { "X-Auth": EXT_MASK } });
    expect(JSON.stringify(got)).not.toContain("-fixture");
  });

  test("the events: the session's catalog, else the static list", async () => {
    w.session = () => session(async () => answer([]));
    expect((await hooks().list(TASK)).events).toEqual(CATALOG);
    w.session = () => session(async () => answer([], { catalog: [] }));
    expect((await hooks().list(TASK)).events).toEqual([...HOOK_EVENT_CATALOG]);
    w.session = null;
    const got = await hooks().list(TASK);
    expect(got.events).toEqual([...HOOK_EVENT_CATALOG]);
    expect(got.context.answeredBy).toBe("files");
  });

  test("hooks switched off: from the files, never from a helper session, which always runs without hooks", async () => {
    put(file.user(), { hooks: { Stop: [{ hooks: [command("echo mine")] }] } });
    w.session = () => session(async () => answer([{ commandText: "echo mine" }], { off: true }), "child");
    const child = await hooks().list(TASK);
    expect([child.hooks.length, child.allDisabled, child.context.answeredBy]).toEqual([1, false, "child"]);

    // The task's own session does know, whatever switched them off.
    w.session = () => session(async () => answer([{ commandText: "echo mine" }], { off: true }));
    expect((await hooks().list(TASK)).allDisabled).toBe(true);

    w.session = null;
    put(file.project(), { disableAllHooks: true });
    expect((await hooks().list(TASK)).allDisabled).toBe(true);
    put(file.local(), { disableAllHooks: false });
    expect((await hooks().list(TASK)).allDisabled).toBe(false);
  });

  for (const [inMain, inWorktree] of [[true, false], [false, true]] as const) {
    test(`hooks switched off: the main checkout's local file (${inMain}) wins over the worktree's own (${inWorktree}), as Claude reads them`, async () => {
      put(file.local(), { disableAllHooks: inMain });
      put(file.worktree(), { disableAllHooks: inWorktree });
      expect((await hooks().list(TASK)).allDisabled).toBe(inMain);
      // One that says nothing leaves it to the other.
      put(file.local(), {});
      expect((await hooks().list(TASK)).allDisabled).toBe(inWorktree);
    });

    test.skipIf(WIN)(`a session with its hooks ${inMain ? "off" : "on"} in the main checkout's local file and ${inWorktree ? "off" : "on"} in its own says what the files say`, async () => {
      put(file.local(), { disableAllHooks: inMain });
      put(file.worktree(), { disableAllHooks: inWorktree });
      const stub = new StubProc({ ...makeStubDirs(dir, "stub"), cwd: tree, configDir: path.join(dir, "first") }, { args: [...STREAM_ARGS] });
      stubs.push(stub);
      const claude = (await stub.request("get_hooks_listing")).response as unknown as HooksOpResult;
      expect(claude.policy?.allDisabled).toBe(inMain);
      expect((await hooks().list(TASK)).allDisabled).toBe(inMain);
    }, 20_000);
  }

  test("hooks switched off in a backup account's own file, which its session goes by: off, also where the first account's says otherwise", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    put(file.user("second"), { disableAllHooks: true });
    expect((await hooks().list(TASK)).allDisabled).toBe(true);
    put(file.user("first"), { disableAllHooks: false });
    expect((await hooks().list(TASK)).allDisabled).toBe(true);
    put(file.user("second"), { disableAllHooks: false });
    put(file.user("first"), { disableAllHooks: true });
    expect((await hooks().list(TASK)).allDisabled).toBe(false);
  });

  test("hooks switched off outside managed settings leave the organization's running, and the answer says how many", async () => {
    const stillRun = async (policy: Record<string, unknown> | undefined, kind: ExtSession["kind"] = "live") => {
      w.session = () => session(async () => ({ ...answer([], { off: true }), ...(policy ? { policy } : {}) }), kind);
      const got = await hooks().list(TASK) as Awaited<ReturnType<ReturnType<typeof hooks>["list"]>> & { managedStillRun?: unknown };
      return got.managedStillRun;
    };
    expect(await stillRun({ disabledByPolicy: false, allDisabled: true, policyHookCount: 2 })).toBe(2);
    expect(await stillRun({ disabledByPolicy: true, allDisabled: true, policyHookCount: 2 })).toBe(0);
    expect(await stillRun({ disabledByPolicy: false, allDisabled: true })).toBeNull();
    expect(await stillRun({ disabledByPolicy: false, allDisabled: false, policyHookCount: 2 })).toBeNull();
    w.session = null;
    put(file.project(), { disableAllHooks: true });
    const fromFiles = await hooks().list(TASK) as { allDisabled: boolean; managedStillRun?: unknown };
    expect([fromFiles.allDisabled, fromFiles.managedStillRun]).toEqual([true, null]);
  });

  test("a policy that lets only managed or plugin hooks run is named", async () => {
    const policyOnly = async (policy: HooksOpResult["policy"]) => {
      w.session = () => session(async () => ({ ...answer([]), policy }));
      return (await hooks().list(TASK)).policyOnly;
    };
    expect(await policyOnly({ managedOnly: true, pluginOnly: false })).toBe("managed");
    expect(await policyOnly({ managedOnly: false, pluginOnly: true })).toBe("plugins");
    expect(await policyOnly({ managedOnly: false, pluginOnly: false })).toBeNull();
    expect(await policyOnly(undefined)).toBeNull();
  });

  test("a file that is not JSON is a problem; the rest is listed", async () => {
    put(file.user(), { hooks: { Stop: [{ hooks: [command("echo mine")] }, "odd", { hooks: "odd" }], Odd: "odd" } });
    mkdirSync(path.dirname(file.local()), { recursive: true });
    writeFileSync(file.local(), "{ not json");
    w.session = () => session(async () => answer([{ source: "localSettings", commandText: "echo unread" }]));
    const got = await hooks().list(TASK);
    expect(got.problems).toEqual([{ path: file.local(), code: "ext-settings-unparsable" }]);
    expect(got.hooks.map((h) => [h.source, h.text, h.path, h.actions])).toEqual([
      ["user", "echo mine", file.user(), ["edit", "remove"]],
      ["local", "echo unread", file.local(), []],
    ]);
  });
});

describe("changes", () => {
  test("add to each scope's file", async () => {
    const wanted = { user: file.user(), local: file.local(), project: file.project() };
    for (const scope of ["user", "local", "project"] as const) {
      const got = await hooks().add(TASK, { event: "PreToolUse", matcher: "Bash", config: command("echo new"), scope });
      expect(got).toMatchObject({ ok: true, changed: true, path: wanted[scope], writeAccount: scope === "user" ? "first" : null });
      expect(got.backupId).toBeString();
      expect(hooksIn(wanted[scope])).toEqual({ PreToolUse: [{ matcher: "Bash", hooks: [command("echo new")] }] });
    }
  });

  test("an event that is not in the catalog is refused: the session's, else the static one", async () => {
    const add = (event: string) => hooks().add(TASK, { event, matcher: "", config: command("true"), scope: "user" });
    expect((await refusal(add("BeforeLunch"))).code).toBe("invalid");
    expect((await add("SessionEnd")).changed).toBe(true);
    // This `claude` does not know SessionEnd, and knows one this build has never heard of.
    w.session = () => session(async () => answer([], { catalog: [...CATALOG, { name: "BrandNew", summary: "", supportsMatcher: false }] }));
    const { code, message } = await refusal(add("SessionEnd"));
    expect([code, message]).toEqual(["invalid", 'Claude has no hook event called "SessionEnd"']);
    expect((await add("BrandNew")).changed).toBe(true);
    expect(Object.keys(hooksIn(file.user()))).toEqual(["SessionEnd", "BrandNew"]);

    // Moving a hook to an unknown event is refused too; changing one that is already under it is not.
    const stored = { event: "SessionEnd", matcher: "", config: command("true") };
    expect((await refusal(hooks().update(TASK, { source: "user", expect: stored, next: { ...stored, event: "BeforeLunch" } }))).code).toBe("invalid");
    expect((await hooks().update(TASK, { source: "user", expect: stored, next: { ...stored, config: command("false") } })).changed).toBe(true);
  });

  test("a hook with nothing to run, or with a mask and no stored value, is refused before anything is asked", async () => {
    const add = (config: unknown) => refusal(hooks().add(TASK, { event: "Stop", matcher: "", config: config as Config, scope: "user" }));
    for (const config of [null, "text", { type: "command" }, command(" "), { type: "http" }, { type: "mcp_tool", server: "acme" }]) {
      expect((await add(config)).code).toBe("invalid");
    }
    const masked = await add({ type: "http", url: "https://hooks.example.invalid/x", headers: { "X-Auth": EXT_MASK } });
    expect(masked).toEqual({ code: "invalid", message: "There is no stored value to keep for headers.X-Auth. Type the value." });
    expect(asked).toBe(0);
  });

  test("an update sent back masked keeps the stored secrets", async () => {
    const stored = { type: "http", url: "https://hooks.example.invalid/x?sig=sig-fixture", headers: { "X-Auth": "header-fixture" } };
    put(file.user(), { hooks: { Stop: [{ hooks: [command("echo other"), stored] }] } });
    const row = (await hooks().list(TASK)).hooks[1]!;
    const expectRow = { event: row.event, matcher: row.matcher, config: row.config };
    const got = await hooks().update(TASK, { source: "user", expect: expectRow, next: { ...expectRow, config: { ...row.config, timeout: 5 } } });
    expect(got).toMatchObject({ changed: true, path: file.user() });
    expect(hooksIn(file.user())).toEqual({ Stop: [{ hooks: [command("echo other"), { ...stored, timeout: 5 }] }] });

    // A header that was never stored has nothing behind its mask.
    const now = { ...expectRow, config: { ...row.config, timeout: 5 } };
    const next = { ...now, config: { ...now.config, headers: { "X-New": EXT_MASK } } };
    expect((await refusal(hooks().update(TASK, { source: "user", expect: now, next }))).code).toBe("invalid");
    expect(readFileSync(file.user(), "utf8")).not.toContain(EXT_MASK);
  });

  test("a hook that changed underneath is refused, and so is one that is gone", async () => {
    put(file.user(), { hooks: { Stop: [{ hooks: [command("echo now")] }] } });
    const before = readFileSync(file.user(), "utf8");
    const seen = { event: "Stop", matcher: "", config: command("echo before") };
    expect((await refusal(hooks().update(TASK, { source: "user", expect: seen, next: { ...seen, config: command("echo next") } }))).code).toBe("ext-changed");
    expect((await refusal(hooks().remove(TASK, { source: "user", expect: seen }))).code).toBe("ext-changed");
    expect((await refusal(hooks().remove(TASK, { source: "user", expect: { ...seen, matcher: "Bash" } }))).code).toBe("not-found");
    expect((await refusal(hooks().remove(TASK, { source: "local", expect: seen }))).code).toBe("not-found");
    expect(readFileSync(file.user(), "utf8")).toBe(before);
  });

  test("two hooks that differ only in a hidden value: neither is taken for the other", async () => {
    const http = (secret: string) => ({ type: "http", url: "https://hooks.example.invalid/x", headers: { "X-Auth": secret } });
    put(file.user(), { hooks: { Stop: [{ hooks: [http("fixture-one"), http("fixture-two")] }] } });
    const before = readFileSync(file.user(), "utf8");
    const row = (await hooks().list(TASK)).hooks[0]!;
    const shown = { event: row.event, matcher: row.matcher, config: row.config };
    const { code, message } = await refusal(hooks().remove(TASK, { source: "user", expect: shown }));
    expect(code).toBe("invalid");
    expect(message).not.toContain("fixture-");
    expect(readFileSync(file.user(), "utf8")).toBe(before);
  });

  test("remove, also from the worktree's own local file; a plugin's or managed hook cannot be", async () => {
    put(file.local(), { hooks: { Stop: [{ hooks: [command("echo same")] }] } });
    put(file.worktree(), { hooks: { Stop: [{ hooks: [command("echo same")] }] } });
    const shown = { event: "Stop", matcher: "", config: command("echo same") };
    const got = await hooks().remove(TASK, { source: "local-worktree", expect: shown });
    expect(got).toMatchObject({ changed: true, path: file.worktree() });
    expect(got.backupId).toBeString();
    expect(hooksIn(file.worktree())).toEqual({});
    expect(hooksIn(file.local())).toEqual({ Stop: [{ hooks: [command("echo same")] }] });
    for (const source of ["plugin", "managed", "session"]) {
      expect((await refusal(hooks().remove(TASK, { source: source as never, expect: shown }))).code).toBe("invalid");
    }
  });

  test("on a backup in a safe-mode stack the hook is looked up and changed on the first account; its own are changed in its own file", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: false };
    put(file.user("first"), { hooks: { Stop: [{ hooks: [command("echo first")] }] } });
    put(file.user("second"), { hooks: { Stop: [{ hooks: [command("echo second")] }] } });
    expect((await hooks().list(TASK)).hooks.map((h) => [h.source, h.sourceLabel, h.text, h.path, h.actions])).toEqual([
      ["user", "All my projects", "echo first", file.user("first"), ["edit", "remove"]],
      ["own", "Only Account second", "echo second", file.user("second"), ["edit", "remove"]],
    ]);
    const seen = { event: "Stop", matcher: "", config: command("echo first") };
    const got = await hooks().update(TASK, { source: "user", expect: seen, next: { ...seen, config: command("echo changed") } });
    expect(got).toMatchObject({ changed: true, path: file.user("first"), mirrored: false, writeAccount: "first" });
    expect(hooksIn(file.user("second"))).toEqual({ Stop: [{ hooks: [command("echo second")] }] });
    const own = { event: "Stop", matcher: "", config: command("echo second") };
    const changed = await hooks().update(TASK, { source: "own", expect: own, next: { ...own, config: command("echo own") } });
    expect(changed).toMatchObject({ changed: true, path: file.user("second"), mirrored: false, writeAccount: "second" });
    expect(hooksIn(file.user("second"))).toEqual({ Stop: [{ hooks: [command("echo own")] }] });
    await hooks().remove(TASK, { source: "own", expect: { ...own, config: command("echo own") } });
    expect(hooksIn(file.user("second"))).toEqual({});
    expect(hooksIn(file.user("first"))).toEqual({ Stop: [{ hooks: [command("echo changed")] }] });
    expect((await refusal(hooks().add(TASK, { ...own, scope: "own" as never }))).code).toBe("invalid");
  });

  test("on a backup in a full-mode stack only the hooks the first account's file lacks are its own", async () => {
    w.harnessId = "second";
    w.stack = { writeAccount: "first", members: ["first", "second"], mirrorsSettings: true };
    put(file.user("first"), { hooks: { Stop: [{ hooks: [command("echo shared")] }] } });
    put(file.user("second"), { hooks: { Stop: [{ hooks: [command("echo shared"), command("echo mine")] }] } });
    expect((await hooks().list(TASK)).hooks.map((h) => [h.source, h.text, h.path])).toEqual([
      ["user", "echo shared", file.user("first")],
      ["own", "echo mine", file.user("second")],
    ]);
  });
});

describe("against the stub", () => {
  test.skipIf(WIN)("a helper session with its hooks off still gives the plugin's hook, the catalog and its events (F17)", async () => {
    put(file.user(), { hooks: { Stop: [{ hooks: [command("true mine")] }] } });
    const stub = new StubProc(
      { ...makeStubDirs(dir, "stub"), cwd: tree, configDir: path.join(dir, "first") },
      { args: [...STREAM_ARGS, "--settings", JSON.stringify({ disableAllHooks: true }), "--plugin-dir", path.join(STUB_MARKETPLACE, "plugins", "reports")] },
    );
    stubs.push(stub);
    w.session = () => session(async () => (await stub.request("get_hooks_listing")).response, "child");
    const got = await hooks().list(TASK);
    expect(got.context.answeredBy).toBe("child");
    expect(got.hooks.map((h) => [h.source, h.text, h.actions])).toEqual([
      ["user", "true mine", ["edit", "remove"]],
      ["plugin", "true reports-hook", []],
    ]);
    expect(got.allDisabled).toBe(false);
    expect(got.events).toHaveLength(35);
    expect(got.events.find((e) => e.name === "Stop")).toEqual({ name: "Stop", summary: "Right before Claude concludes its response", supportsMatcher: false });
    expect((await hooks().add(TASK, { event: "TeammateIdle", matcher: "", config: command("true"), scope: "local" })).changed).toBe(true);
    expect((await refusal(hooks().add(TASK, { event: "BeforeLunch", matcher: "", config: command("true"), scope: "local" }))).code).toBe("invalid");
  }, 20_000);
});
