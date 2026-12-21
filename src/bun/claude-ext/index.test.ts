/**
 * index.ts (docs/plans/claude-mcp-plugins-parity.md §3.18): the modules of the manager with their real dependencies, against the
 * database, real `ext-session` children, one real agent host and the Claude stub. What each module decides is tested beside it.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AppEvent } from "../../shared/types.ts";
import { setupClaudeSdkSuite } from "../claude-sdk-driver-test-util.ts";
import { readStubCommands, seedStubExt } from "../fixtures/claude/index.ts";

const WINDOWS_SKIP = process.platform === "win32";

const { ROOT, DATA, readStubLog, pidAlive, orchestrator, registry, until, workdir, idleTask } = await setupClaudeSdkSuite(() => import("../db.ts"));
const { db, harnesses, claudeExt: store, preferences, tasks } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { snapshotTestTasks } = await import("../test-data-dir.ts");
const { subscribeAppEvents } = await import("../quit-guard.ts");
const { claudeExtCensusKey } = await import("../db-core/ops/claude-ext.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { amendBackup } = await import("./settings-files.ts");
const { openServerEdit, SERVER_EDITS_DIR, serversHomeOf } = await import("./server-edit-journal.ts");
const {
  claudeExtAccountSwitchedOff, claudeExtCloseForTask, claudeExtForgetHarness, claudeExtLaunchHold, claudeExtSessionIdle, claudeExtSessionLaunched, claudeExtTaskChanged, getClaudeExt,
} = await import("./index.ts");
const ext = getClaudeExt();

const restoreHarnesses = snapshotHarnessState();
const restoreTasks = snapshotTestTasks(db);
const accounts: string[] = [];
afterAll(async () => {
  for (const id of accounts) await ext.sessions.closeForHarness(id);
  restoreTasks();
  restoreHarnesses();
});

/** An account with a folder and a stub log of its own. */
function account(id: string): { home: string; claudePids: () => number[] } {
  const home = path.join(ROOT, id);
  const log = path.join(ROOT, `${id}.log`);
  mkdirSync(home);
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: `${id}@example.invalid` } }));
  seedStubExt(home, {});
  harnesses.insert({ id, kind: "claude-code", label: `Account ${id}`, home, env: { CLAUDE_STUB_LOG: log } });
  accounts.push(id);
  // The sessions only: `claude mcp …` and `claude --version` are no helper sessions.
  return { home, claudePids: () => readStubLog(log).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [e.pid] : [])) };
}

async function taskOn(agent: string, folder: string): Promise<string> {
  const made = await orchestrator.createTask({ title: "t", prompt: "p", agent, workdir: folder, isolation: "none" });
  if ("error" in made) throw new Error(made.error);
  return made.task.id;
}

/** The manager's app events from `work` on, until `enough`. */
async function eventsDuring(work: () => void, enough: (seen: AppEvent[]) => boolean): Promise<AppEvent[]> {
  const seen: AppEvent[] = [];
  const stop = subscribeAppEvents((e) => void (e.type === "claude_ext_changed" && seen.push(e)));
  try {
    work();
    // Longer than a host that left no state counts as starting (`STARTING_GRACE_MS`).
    await until(async () => enough(seen), 45_000, "the app to be told");
    return seen;
  } finally {
    stop();
  }
}

/** A process of its own with a fresh module registry: nothing of this file is loaded there. */
function startFresh(name: string, code: string, env: Record<string, string> = {}) {
  const dir = path.join(ROOT, `fresh-${name}`);
  mkdirSync(path.join(dir, "home"), { recursive: true });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|AGETOR_)/.test(k)));
  return Bun.spawn([process.execPath, "-e", code], {
    cwd: path.join(import.meta.dir, "../../.."),
    env: {
      ...inherited, NODE_ENV: "test", HOME: path.join(dir, "home"), CODEX_HOME: path.join(dir, "codex"), CLAUDE_CONFIG_DIR: path.join(dir, "claude"),
      AGETOR_DATA_DIR: path.join(dir, "data"), AGETOR_HARNESS_AUTO_ENABLE: "0", AGETOR_CLAUDE_BIN: process.env.AGETOR_CLAUDE_BIN!, ...env,
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
}
const INDEX = JSON.stringify(path.join(import.meta.dir, "index.ts"));
const AGENTS = JSON.stringify(path.join(import.meta.dir, "../agents.ts"));

async function outcome(proc: ReturnType<typeof startFresh>): Promise<{ code: number; out: string; err: string }> {
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe("loading", () => {
  const FOLDER = JSON.stringify(ROOT);
  const use = `
    const h = { id: "claude-code", kind: "claude-code", label: "C", home: null, bin: null, env: {} };
    const hold = await index.claudeExtLaunchHold({ harness: h, cwd: ${FOLDER}, claudeVersion: "2.1.350", census: "none" });
    console.log(JSON.stringify({ hold, same: index.getClaudeExt() === index.getClaudeExt(), bin: agents.resolveBin(h) }));
    process.exit(0);`;

  test.each([
    ["agents.ts", `const agents = await import(${AGENTS}); const index = await import(${INDEX});`],
    ["index.ts", `const index = await import(${INDEX}); const agents = await import(${AGENTS});`],
  ])("%s first: both load, and the services are built once", async (name, load) => {
    const { code, out, err } = await outcome(startFresh(name, load + use));
    expect({ code, err: code === 0 ? "" : err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(out)).toEqual({ hold: { settings: {}, strict: false, pending: [] }, same: true, bin: process.env.AGETOR_CLAUDE_BIN });
  }, 30_000);

  test("the kill switch holds nothing and is logged once", async () => {
    const { code, out, err } = await outcome(startFresh("off", `
      const index = await import(${INDEX});
      const a = { harness: { id: "claude-code", kind: "claude-code", label: "C", home: null, bin: null, env: {} }, cwd: ${FOLDER}, claudeVersion: null, census: "run" };
      console.log(JSON.stringify([await index.claudeExtLaunchHold(a), await index.claudeExtLaunchHold(a)]));
      process.exit(0);`, { AGETOR_CLAUDE_EXT_HOLD: "0" }));
    expect(code).toBe(0);
    const off = { settings: {}, strict: false, pending: [], reason: "switched-off" };
    expect(JSON.parse(out)).toEqual([off, off]);
    expect(err.split("AGETOR_CLAUDE_EXT_HOLD is off")).toHaveLength(2);
  }, 30_000);
});

describe.skipIf(WINDOWS_SKIP)("an account, through a real child", () => {
  test("context, list, add and list again: the new server is there, its secret only in Claude's file", async () => {
    const { home, claudePids } = account("ext-a");
    const scope = { harness: "ext-a" };
    expect(await ext.context(scope)).toMatchObject({ harnessId: "ext-a", email: "ext-a@example.invalid", project: "account", scopes: ["user"], stack: null });
    expect(claudePids()).toEqual([]);

    const first = await ext.servers.list(scope);
    expect(first).toMatchObject({ context: { answeredBy: "child", claudeVersion: "2.1.350" }, servers: [], strict: null, holdOff: false });
    expect(claudePids()).toHaveLength(1);

    const secret = "Bearer not-a-real-secret";
    const added = await ext.servers.add(scope, {
      scope: "user",
      name: "notes",
      definition: { type: "http", url: "https://notes.example.invalid/mcp", headers: { Authorization: secret } },
    });
    expect(added).toMatchObject({ ok: true, added: ["notes"], failed: [] });
    expect(JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers.notes.headers.Authorization).toBe(secret);
    expect(readStubCommands(home).map((c) => c.argv)).toEqual([["mcp", "add-json", "notes", "-", "--scope", "user"]]);

    let listed = await ext.servers.list(scope);
    await until(async () => (listed = await ext.servers.list(scope)).servers[0]?.status === "connected", 15_000, "the server to connect");
    expect(listed.servers.map((s) => [s.name, s.scope])).toEqual([["notes", "user"]]);
    expect(JSON.stringify(listed)).not.toContain(secret);
    // The same read recorded it, so a later failure is worth a notice.
    expect(store.seen("ext-a").map((s) => s.serverName)).toEqual(["notes"]);
    // The other tabs, on the same account.
    expect((await ext.skills.list(scope)).context.harnessId).toBe("ext-a");
    expect((await ext.rules.list(scope)).context.harnessId).toBe("ext-a");
    expect((await ext.hooks.list(scope)).context.harnessId).toBe("ext-a");
    expect((await ext.plugins.list(scope)).context.harnessId).toBe("ext-a");
    expect(await ext.account.get(scope)).toMatchObject({ harnessId: "ext-a", claudeVersion: "2.1.350", signIn: "none" });
  }, 60_000);

  test("a removed account leaves no process, no record of its servers and no census", async () => {
    const { claudePids } = account("ext-gone");
    await (await ext.sessions.accountChild("ext-gone")).call("capabilities");
    expect(claudePids().filter(pidAlive)).toHaveLength(1);
    store.markSeen("ext-gone", "", ["notes"], 1);
    preferences.set(claudeExtCensusKey("ext-gone"), "{}");
    // An edit of its server stopped half way: the copy holds the entry's secrets.
    const edit = async (harnessId: string) => {
      const e = await openServerEdit({ dataDir: DATA }, { harnessId, scope: "user", cwd: undefined, name: "notes", old: { url: "https://notes.example.invalid", headers: { Authorization: "Bearer not-a-real-secret" } } });
      e.left();
      return path.basename(e.file);
    };
    await edit("ext-gone");
    const other = await edit("ext-a");
    const copies = (): string[] => readdirSync(path.join(DATA, SERVER_EDITS_DIR)).filter((f) => f.endsWith(".json"));
    db.run("DELETE FROM harnesses WHERE id = 'ext-gone'");
    // Its open sign-ins end with it, a server's and the account's own (S12).
    const ended: string[] = [];
    const spies = (["servers", "account"] as const).map((part) => spyOn(ext[part], "forgetHarness").mockImplementation((id) => void ended.push(`${part} ${id}`)));
    await claudeExtForgetHarness("ext-gone").finally(() => spies.forEach((s) => s.mockRestore()));
    expect(ended).toEqual(["servers ext-gone", "account ext-gone"]);
    expect(claudePids().filter(pidAlive)).toEqual([]);
    expect(store.seen("ext-gone")).toEqual([]);
    expect(preferences.get(claudeExtCensusKey("ext-gone"))).toBeNull();
    expect(copies()).toEqual([other]);
    rmSync(path.join(DATA, SERVER_EDITS_DIR, other));
    // The row is gone by then: what is left behind is no reason to report the removal as failed.
    const close = spyOn(ext.sessions, "closeForHarness").mockRejectedValueOnce(new Error("boom"));
    try {
      await claudeExtForgetHarness("ext-gone");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  }, 60_000);

  describe("the copies of settings files a removed account leaves", () => {
    const backups = path.join(DATA, "claude-ext-backups");
    const saved = (): string[] => readdirSync(backups, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(path.join(e.parentPath, e.name), "utf8"));
    const holding = (secret: string) => saved().filter((t) => t.includes(secret)).length;
    const ruleAdd = (id: string, rule: string) => ext.settings.edit({ kind: "user", harnessId: id }, { kind: "rule-add", behavior: "allow", rule });
    const remove = async (id: string) => {
      db.run("DELETE FROM harnesses WHERE id = ?", [id]);
      await claudeExtForgetHarness(id);
    };

    test("the copies of its own file are deleted, and those of another account's and of a project's stay", async () => {
      const [gone, stays] = [account("ext-copies-gone"), account("ext-copies-stay")];
      const project = workdir("copies");
      for (const [home, token] of [[gone.home, "tok-gone-1"], [stays.home, "tok-stays-1"], [path.join(project, ".claude"), "tok-project-1"]] as const) {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "settings.json"), JSON.stringify({ env: { SERVICE_TOKEN: token } }));
      }
      const { backupId } = await ruleAdd("ext-copies-gone", "Read");
      await ruleAdd("ext-copies-gone", "Grep");
      await ext.settings.edit({ kind: "own", harnessId: "ext-copies-gone" }, { kind: "rule-remove", behavior: "allow", rule: "Grep" });
      await ruleAdd("ext-copies-stay", "Read");
      await ext.settings.edit({ kind: "project", folder: project }, { kind: "rule-add", behavior: "allow", rule: "Read" });
      expect([holding("tok-gone-1"), holding("tok-stays-1"), holding("tok-project-1")]).toEqual([3, 1, 1]);
      await remove("ext-copies-gone");
      expect([holding("tok-gone-1"), holding("tok-stays-1"), holding("tok-project-1")]).toEqual([0, 1, 1]);
      expect(await ext.settings.undo(backupId!).then(() => "undone", (err: unknown) => err)).toMatchObject({ code: "not-found" });
      // The account's own file is the person's.
      expect(existsSync(path.join(gone.home, "settings.json"))).toBe(true);
    }, 60_000);

    test("they stay while another account keeps its settings in the same folder, and its undo works", async () => {
      const { home } = account("ext-copies-one");
      harnesses.insert({ id: "ext-copies-same", kind: "claude-code", label: "Same folder", home, env: {} });
      accounts.push("ext-copies-same");
      writeFileSync(path.join(home, "settings.json"), JSON.stringify({ env: { SERVICE_TOKEN: "tok-shared-1" } }));
      await ruleAdd("ext-copies-one", "Read");
      const { backupId } = await ruleAdd("ext-copies-same", "Grep");
      await remove("ext-copies-one");
      expect(holding("tok-shared-1")).toBe(2);
      await ext.settings.undo(backupId!);
      expect(JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8")).permissions.allow).toEqual(["Read"]);
      await remove("ext-copies-same");
      expect(holding("tok-shared-1")).toBe(0);
    }, 60_000);

    test("they stay for a folder another account keeps its settings in, though it saved none there, and for an account that moved to another folder", async () => {
      const { home } = account("ext-copies-had");
      harnesses.insert({ id: "ext-copies-here", kind: "claude-code", label: "Same folder", home, env: {} });
      const moved = account("ext-copies-moved");
      accounts.push("ext-copies-here");
      for (const [dir, token] of [[home, "tok-had-1"], [moved.home, "tok-moved-1"]] as const) writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: { SERVICE_TOKEN: token } }));
      await ruleAdd("ext-copies-had", "Read");
      await ruleAdd("ext-copies-moved", "Read");
      db.run("UPDATE harnesses SET home = ? WHERE id = 'ext-copies-moved'", [path.join(ROOT, "moved-to")]);
      await remove("ext-copies-had");
      expect([holding("tok-had-1"), holding("tok-moved-1")]).toEqual([1, 1]);
      await remove("ext-copies-moved");
      expect([holding("tok-had-1"), holding("tok-moved-1")]).toEqual([1, 0]);
    }, 60_000);

    test("one that cannot be read as a copy goes with the others of that file, and a folder that cannot be emptied keeps nothing from ending", async () => {
      const { home } = account("ext-copies-stuck");
      writeFileSync(path.join(home, "settings.json"), JSON.stringify({ env: { SERVICE_TOKEN: "tok-stuck-1" } }));
      const { backupId } = await ruleAdd("ext-copies-stuck", "Read");
      const dir = path.join(backups, backupId!.slice(0, 32));
      writeFileSync(path.join(dir, "1600000000000.json"), '{"cut short": "tok-stuck-1');
      chmodSync(dir, 0o500);
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await remove("ext-copies-stuck");
        expect(holding("tok-stuck-1")).toBe(2);
        expect(warn.mock.calls.length).toBeGreaterThan(0);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("tok-stuck-1");
        chmodSync(dir, 0o700);
        await claudeExtForgetHarness("ext-copies-stuck");
        expect(holding("tok-stuck-1")).toBe(0);
        expect(existsSync(dir)).toBe(false);
      } finally {
        warn.mockRestore();
        if (existsSync(dir)) chmodSync(dir, 0o700);
      }
    }, 60_000);
  });

  test("accountsOf names the whole stack and reads no file; accountsOfBackup names the accounts an undo writes to; switching one off ends its helper session", async () => {
    const { home, claudePids } = account("ext-s1");
    account("ext-s2");
    const stack = await harnessStacks.create({ label: "s", kind: "claude-code", members: ["ext-s1", "ext-s2"] });
    try {
      const task = await taskOn("ext-s2", workdir("stack"));
      for (const scope of [{ harness: "ext-s2" }, { task }]) expect(await ext.accountsOf(scope)).toEqual({ harnessId: "ext-s2", accounts: ["ext-s1", "ext-s2"] });
      expect(await ext.accountsOf({ harness: "ext-a" })).toEqual({ harnessId: "ext-a", accounts: ["ext-a"] });
      // The task was moved while its session on the other account still runs.
      const live = spyOn(ext.sessions, "live").mockReturnValue([{ kind: "live", taskId: task, harnessId: "ext-a" } as never]);
      expect(await ext.accountsOf({ task })).toEqual({ harnessId: "ext-a", accounts: ["ext-a"] });
      live.mockRestore();
      const codex = await taskOn("codex", workdir("codex-scope"));
      for (const [scope, code] of [[{ task: "gone" }, "not-found"], [{ harness: "gone" }, "not-found"], [{ harness: "codex" }, "invalid"], [{ task: codex }, "invalid"]] as const) {
        expect(await ext.accountsOf(scope).then(() => null, (e: { code?: string }) => e.code), JSON.stringify(scope)).toBe(code);
      }

      const { backupId } = await ext.rules.add({ harness: "ext-s2" }, { behavior: "allow", rule: "Bash(ls)", scope: "user" });
      expect(ext.accountsOfBackup(backupId!)).toEqual(["ext-s1"]);
      // A switch of its own that the same change took out of a backup account is given back there.
      await amendBackup(DATA, backupId!, { own: { harnessId: "ext-s2", name: "notes", value: "off" }, replaced: [{ harnessId: "ext-s3", file: "settings.json", key: "permissions", original: "x" }] });
      expect(ext.accountsOfBackup(backupId!)).toEqual(["ext-s1", "ext-s2", "ext-s3"]);
      const inRepository = await ext.rules.add({ task }, { behavior: "allow", rule: "Bash(ls)", scope: "project" });
      expect(ext.accountsOfBackup(inRepository.backupId!)).toEqual([]);
      expect(() => ext.accountsOfBackup("../x")).toThrow("not the id");
      expect(readFileSync(path.join(home, "settings.json"), "utf8")).toContain("Bash(ls)");

      await (await ext.sessions.accountChild("ext-s1")).call("capabilities");
      const pids = claudePids().filter(pidAlive);
      expect(pids).not.toEqual([]);
      claudeExtAccountSwitchedOff("ext-s1");
      await until(async () => !pids.some(pidAlive), 15_000, "the helper session to leave");
    } finally {
      await harnessStacks.delete(stack.id);
    }
  }, 60_000);

  test("a core that is killed takes its helper sessions along: nothing has to be closed on quit", async () => {
    const log = path.join(ROOT, "killed.log");
    const core = startFresh("killed", `
      const index = await import(${INDEX});
      const { harnesses } = await import(${JSON.stringify(path.join(import.meta.dir, "../db.ts"))});
      harnesses.insert({ id: "ext-k", kind: "claude-code", label: "K", home: process.env.CLAUDE_CONFIG_DIR, env: { CLAUDE_STUB_LOG: ${JSON.stringify(log)} } });
      const child = await index.getClaudeExt().sessions.accountChild("ext-k");
      await child.call("capabilities");
      setInterval(() => {}, 1000);`);
    const claude = (): number => readStubLog(log).flatMap((e) => (e.dir === "argv" ? [e.pid] : []))[0] ?? 0;
    await until(async () => readStubLog(log).some((e) => e.dir === "out"), 30_000, "the helper session's claude to answer");
    const helper = Number(Bun.spawnSync(["/bin/ps", "-o", "ppid=", "-p", String(claude())]).stdout.toString());
    expect([pidAlive(claude()), pidAlive(helper)]).toEqual([true, true]);
    expect(helper).not.toBe(core.pid);
    // This test's own child.
    core.kill("SIGKILL");
    await core.exited;
    await until(async () => !pidAlive(claude()) && !pidAlive(helper), 15_000, "the helper session and its claude to leave");
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("a task", () => {
  test("its overview starts nothing; its repository's server is held at a launch, shown, approved and then allowed", async () => {
    const { claudePids } = account("ext-t");
    const folder = workdir("repo"); // trusted
    writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { "repo-tool": { command: "npx", args: ["tool"] } } }));
    const task = await taskOn("ext-t", folder);
    const scope = { task };
    expect(await ext.notices.overview(task)).toMatchObject({ session: "none", supported: true, waitingChanges: 0, asks: [] });
    expect(claudePids()).toEqual([]);

    // No version is given, so the account's own `claude` is asked for it.
    const launch = { harness: harnesses.get("ext-t")!, cwd: folder, claudeVersion: null, taskId: task, census: "run" as const };
    expect(await claudeExtLaunchHold(launch)).toMatchObject({ settings: { disabledMcpjsonServers: ["repo-tool"] }, strict: false, pending: [{ name: "repo-tool" }] });

    const { context, servers } = await ext.servers.list(scope);
    expect(context).toMatchObject({ project: "listed", scopes: ["user", "local", "project"], taskId: task });
    expect(servers.map((s) => [s.name, s.status])).toEqual([["repo-tool", "held-new"]]);
    const { folder: shownFolder, fingerprint } = servers[0]!.project!;
    expect(await ext.servers.approve(scope, "repo-tool", { folder: shownFolder, fingerprint })).toMatchObject({ ok: true });
    expect(await claudeExtLaunchHold(launch)).toEqual({ settings: {}, strict: false, pending: [] });

    // The folder of a task may be removed right after this.
    const pids = claudePids();
    expect(pids.some(pidAlive)).toBe(true);
    await claudeExtCloseForTask(task, Promise.resolve());
    expect(pids.filter(pidAlive)).toEqual([]);
  }, 60_000);

  test("a launch waits for an interrupted server edit, and one that does not end in time starts with no server at all", async () => {
    const { __setClaudeExtRecoveryForTest } = await import("./index.ts");
    account("ext-rec");
    const launch = { harness: harnesses.get("ext-rec")!, cwd: workdir("rec"), claudeVersion: "2.1.350", census: "none" as const };
    try {
      __setClaudeExtRecoveryForTest(new Promise<void>(() => {}), 50);
      expect(await claudeExtLaunchHold(launch)).toEqual({ settings: {}, strict: true, pending: [], reason: "error" });
      let finish = (): void => {};
      __setClaudeExtRecoveryForTest(new Promise<void>((r) => (finish = r)), 5_000);
      const held = claudeExtLaunchHold(launch);
      setTimeout(finish, 20);
      expect((await held).strict).toBe(false);
    } finally {
      __setClaudeExtRecoveryForTest(null);
    }
  });

  test("a helper session of the manager waits for an interrupted server edit too, and one that does not end in time starts with no server at all", async () => {
    const { __setClaudeExtRecoveryForTest } = await import("./index.ts");
    account("ext-rec-child");
    const launched = async () => {
      const caps = await (await ext.sessions.accountChild("ext-rec-child")).call<{ launch: { strict: boolean; reason?: string } }>("capabilities");
      await ext.sessions.closeForHarness("ext-rec-child");
      return caps.launch;
    };
    try {
      __setClaudeExtRecoveryForTest(new Promise<void>(() => {}), 50);
      expect(await launched()).toMatchObject({ strict: true, reason: "error" });
      let finish = (): void => {};
      __setClaudeExtRecoveryForTest(new Promise<void>((r) => (finish = r)), 15_000);
      setTimeout(finish, 20);
      expect((await launched()).strict).toBe(false);
    } finally {
      __setClaudeExtRecoveryForTest(null);
    }
  }, 60_000);

  test("once the recovery has ended a launch waits for nothing, and a wait that ended leaves no timer behind", async () => {
    const { __setClaudeExtRecoveryForTest } = await import("./index.ts");
    account("ext-rec-timer");
    const launch = { harness: harnesses.get("ext-rec-timer")!, cwd: workdir("rec-timer"), claudeVersion: "2.1.350", census: "none" as const };
    // Long enough to tell this wait's timer from any other.
    const WAIT = 61_234;
    const sleep = spyOn(Bun, "sleep");
    const set = spyOn(globalThis, "setTimeout");
    const clear = spyOn(globalThis, "clearTimeout");
    const waits = (): number => sleep.mock.calls.filter(([ms]) => ms === WAIT).length + set.mock.calls.filter(([, ms]) => ms === WAIT).length;
    try {
      let finish = (): void => {};
      __setClaudeExtRecoveryForTest(new Promise<void>((r) => (finish = r)), WAIT);
      const held = claudeExtLaunchHold(launch);
      await until(async () => waits() === 1, 5_000, "the launch to wait");
      finish();
      expect((await held).strict).toBe(false);
      expect((await claudeExtLaunchHold(launch)).strict).toBe(false);
      expect(waits()).toBe(1);
      const timer: unknown = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === WAIT)]?.value;
      expect(clear.mock.calls.some(([t]) => t === timer)).toBe(true);
    } finally {
      sleep.mockRestore();
      set.mockRestore();
      clear.mockRestore();
      __setClaudeExtRecoveryForTest(null);
    }
  });

  test("a server an interrupted edit left out is put back at boot, and the account's running sessions are told, not only its windows", async () => {
    const { __setClaudeExtRecoveryForTest, claudeExtRecoverAtBoot } = await import("./index.ts");
    const { home } = account("ext-rec-back");
    const old = { type: "http", url: "https://back.example.invalid/mcp" };
    const e = await openServerEdit({ dataDir: DATA }, { harnessId: "ext-rec-back", scope: "user", cwd: undefined, name: "back", old });
    e.left();
    // The core that wrote it has ended: a process of ours that is gone by now stands for it.
    const gone = Bun.spawn(["/bin/sh", "-c", "exit 0"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await gone.exited;
    const record = JSON.parse(readFileSync(e.file, "utf8")) as { writer: unknown };
    writeFileSync(e.file, JSON.stringify({ ...record, writer: { pid: gone.pid, start: null, cmd: null } }), { mode: 0o600 });
    const told = spyOn(ext.propagate, "afterChange");
    try {
      __setClaudeExtRecoveryForTest(null);
      await claudeExtRecoverAtBoot();
      expect((JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")) as { mcpServers?: Record<string, unknown> }).mcpServers?.back).toMatchObject(old);
      await until(async () => told.mock.calls.some(([id]) => id === "ext-rec-back"), 10_000, "the sessions to be told");
      expect(told.mock.calls.find(([id]) => id === "ext-rec-back")?.[1]).toEqual({ kind: "config" });
    } finally {
      told.mockRestore();
      __setClaudeExtRecoveryForTest(null);
    }
  }, 30_000);

  test("R6-S4: removing one of two accounts that share a folder keeps an interrupted edit's copy, and the next start puts it back through the other", async () => {
    const { __setClaudeExtRecoveryForTest, claudeExtRecoverAtBoot } = await import("./index.ts");
    const { home } = account("ext-share-b");
    harnesses.insert({ id: "ext-share-a", kind: "claude-code", label: "Account ext-share-a", home, env: {} });
    const a = harnesses.getByIdOrKind("ext-share-a")!;
    const old = { type: "http", url: "https://shared.example.invalid/mcp" };
    const e = await openServerEdit({ dataDir: DATA }, { harnessId: "ext-share-a", scope: "user", cwd: undefined, name: "shared", home: serversHomeOf(a), old });
    e.left();
    // The core that wrote it has ended.
    const gone = Bun.spawn(["/bin/sh", "-c", "exit 0"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await gone.exited;
    const record = JSON.parse(readFileSync(e.file, "utf8")) as { writer: unknown };
    writeFileSync(e.file, JSON.stringify({ ...record, writer: { pid: gone.pid, start: null, cmd: null } }), { mode: 0o600 });
    db.run("DELETE FROM harnesses WHERE id = 'ext-share-a'");
    await claudeExtForgetHarness("ext-share-a");
    // B keeps its servers in the same folder: the copy is its too.
    expect(existsSync(e.file)).toBe(true);
    try {
      __setClaudeExtRecoveryForTest(null);
      await claudeExtRecoverAtBoot();
      expect((JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")) as { mcpServers?: Record<string, unknown> }).mcpServers?.shared).toMatchObject(old);
      expect(existsSync(e.file)).toBe(false);
    } finally {
      __setClaudeExtRecoveryForTest(null);
    }
  }, 30_000);

  /** An interrupted edit's copy of a user server of the account `id`, which keeps its servers in `home`. */
  const leftCopy = async (id: string, home: string): Promise<string> => {
    const e = await openServerEdit({ dataDir: DATA }, { harnessId: id, scope: "user", cwd: undefined, name: "kept", home, old: { type: "http", url: "https://kept.example.invalid/mcp" } });
    e.left();
    return e.file;
  };

  test("R7-S2a: when the accounts cannot be listed at a removal, the copy of an edit stays, as one another account may share; once they can, it goes", async () => {
    const { home } = account("ext-unlisted");
    const file = await leftCopy("ext-unlisted", serversHomeOf(harnesses.getByIdOrKind("ext-unlisted")!));
    db.run("DELETE FROM harnesses WHERE id = 'ext-unlisted'");
    const list = spyOn(harnesses, "list").mockImplementationOnce(() => {
      throw new Error("the database worker restarts");
    });
    try {
      await claudeExtForgetHarness("ext-unlisted");
      expect(list).toHaveBeenCalled();
    } finally {
      list.mockRestore();
    }
    expect(existsSync(file)).toBe(true);
    // Nobody else keeps servers in that folder: a removal that can list the accounts drops it.
    await claudeExtForgetHarness("ext-unlisted");
    expect([existsSync(file), existsSync(home)]).toEqual([false, true]);
  });

  test("R7-S2b: an account of another kind in the removed account's folder does not keep its copy", async () => {
    const { home } = account("ext-alone");
    const mine = serversHomeOf(harnesses.getByIdOrKind("ext-alone")!);
    harnesses.insert({ id: "ext-codex-there", kind: "codex", label: "Codex there", home, env: {} });
    try {
      // The other kind's row names the same folder, so only its kind tells it apart.
      expect(serversHomeOf(harnesses.getByIdOrKind("ext-codex-there")!)).toBe(mine);
      const file = await leftCopy("ext-alone", mine);
      db.run("DELETE FROM harnesses WHERE id = 'ext-alone'");
      await claudeExtForgetHarness("ext-alone");
      expect(existsSync(file)).toBe(false);
    } finally {
      db.run("DELETE FROM harnesses WHERE id = 'ext-codex-there'");
    }
  });

  test("a launch that cannot be judged starts no server at all", async () => {
    expect(await claudeExtLaunchHold(null as never)).toEqual({ settings: {}, strict: true, pending: [], reason: "error" });
  });

  test("with a live session its host answers, and the app is told of what changed, the session's end included", async () => {
    const t = await idleTask("ext-live");
    const mine = (e: AppEvent): boolean => e.type === "claude_ext_changed" && e.taskId === t.id;
    expect(await ext.context({ task: t.id })).toMatchObject({ harnessId: "claude-code", answeredBy: "live", hasConversation: true, turnOpen: false, project: "listed" });
    expect((await ext.servers.list({ task: t.id })).context.answeredBy).toBe("live");
    expect(await ext.notices.overview(t.id)).toMatchObject({ session: "live", supported: true, waitingChanges: 0 });
    await ext.propagate.sessionIdle(t.id);

    // The session ends, which sends no `sessionIdle`: the driver's `sessionEnded` tells the app.
    const told = await eventsDuring(() => void registry.stopHost(DATA, t.hostId, { force: true }), (seen) => seen.some(mine));
    expect(ext.sessions.live().every((s) => s.taskId !== t.id)).toBe(true);
    expect(told.filter(mine)).toEqual([{ type: "claude_ext_changed", harnessId: "claude-code", taskId: t.id }]);
    expect((await ext.notices.overview(t.id)).session).toBe("none");
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe("the hooks of the driver", () => {
  test("claudeExtTaskChanged says nothing for another agent's task or one that is gone", async () => {
    const codex = await taskOn("codex", workdir("codex"));
    const claude = await taskOn("claude-code", workdir("claude"));
    const changed = spyOn(ext.notices, "changed").mockImplementation(() => {});
    try {
      claudeExtTaskChanged(codex);
      claudeExtTaskChanged("gone");
      claudeExtTaskChanged(claude);
      // Each takes the same two reads, in order, so the first two have had theirs by the time the last one tells.
      await until(async () => changed.mock.calls.length > 0, 5_000, "the Claude task to be told");
      expect(changed.mock.calls).toEqual([["claude-code", claude]]);
    } finally {
      changed.mockRestore();
    }
  });

  test("closing a task ends the commands in its worktree; a folder that is the user's own is left alone", async () => {
    const calls: unknown[][] = [];
    const spy = spyOn(getClaudeExt(), "closeFolder").mockImplementation(async (...args) => void calls.push(args));
    try {
      const task = await taskOn("claude-code", workdir("closing"));
      const done = Promise.resolve();
      await claudeExtCloseForTask(task, done);
      expect(calls).toEqual([]);
      const tree = workdir("closing-tree");
      tasks.update(task, { worktreePath: tree });
      await claudeExtCloseForTask(task, done);
      expect(calls).toEqual([[tree, done]]);
      // A pipeline's step stands in its parent's worktree, which goes on without it.
      const step = randomUUID();
      tasks.insert({ ...tasks.get(task)!, id: step, pipelineParentId: task, pipelineStepId: "s1" });
      await claudeExtCloseForTask(step, done);
      expect(calls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("an idle session is caught up and its notices compared; a launch reaches both before the call returns; one failing breaks nothing", async () => {
    const claude = await taskOn("claude-code", workdir("hooks"));
    const { promise: teardown, reject: failTeardown } = Promise.withResolvers<void>();
    const calls: string[] = [];
    const spies = [
      spyOn(ext.notices, "changed").mockImplementation((harnessId, taskId) => void calls.push(`changed ${harnessId} ${taskId === claude}`)),
      spyOn(ext.notices, "sessionLaunched").mockImplementation(() => void calls.push("notices launched")),
      spyOn(ext.notices, "forgetTask").mockImplementation(() => void calls.push("notices forget")),
      spyOn(ext.propagate, "sessionIdle").mockImplementation(async () => {
        calls.push("idle");
        throw new Error("boom");
      }),
      spyOn(ext.propagate, "sessionLaunched").mockImplementation(() => void calls.push("propagate launched")),
      spyOn(ext.propagate, "forgetTask").mockImplementation(() => void calls.push("propagate forget")),
      spyOn(ext.sessions, "closeForTask").mockImplementation(async (...args: unknown[]) => {
        calls.push(`close ${args[0] === claude} ${args[1] === teardown}`);
        throw new Error("boom");
      }),
    ];
    try {
      claudeExtSessionLaunched(claude);
      expect(calls.splice(0)).toEqual(["propagate launched", "notices launched"]);
      claudeExtSessionIdle(claude);
      await until(async () => calls.length === 2, 5_000, "both to be told");
      expect(calls.splice(0).sort()).toEqual(["changed claude-code true", "idle"]);
      await claudeExtCloseForTask(claude, teardown);
      expect(calls.splice(0)).toEqual(["close true true", "propagate forget", "notices forget"]);
      // What the task said while its processes were ending is forgotten too, also when the teardown failed.
      failTeardown(new Error("boom"));
      await teardown.catch(() => {});
      expect(calls).toEqual(["propagate forget", "notices forget"]);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
