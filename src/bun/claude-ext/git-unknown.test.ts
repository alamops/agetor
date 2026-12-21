/**
 * Every place of the extensions manager that asks git which repository a folder belongs to, with a git that cannot say it
 * (docs/architecture/claude-extensions.md). Two rules hold for each: what git said before is gone by, and where nothing is known
 * the answer is "not known", never the one for a folder with no repository. The real git answers first; then a stand-in on PATH
 * fails it, as macOS does outside a request of the app. `claude-trust.git.test.ts` has the lookup itself.
 */
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CapabilitiesResult, ExtContext } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import type { SdkSessionView } from "../claude-sdk-driver.ts";
import { plantGit, type GitSays, type PlantedGit } from "../fixtures/git-shim.ts";
import type { ProcessTable } from "../host/process-tree.ts";
import { rejectionOf } from "../rejection-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SessionsDeps } from "./session.ts";
import type { AccountWrite, ExtSession, LaunchHold } from "./types.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Each test starts real git dozens of times. One cut off on a busy machine goes on beside the next, whose git it then changes.
setDefaultTimeout(20_000);

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-git-unknown-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
mkdirSync(process.env.HOME, { recursive: true });

const ct = await import("../claude-trust.ts");
const { claudeExt } = await import("../db-async.ts");
const { createRepoKeyCache, listAgentCapabilities } = await import("../commands.ts");
const { makeApprovals, mcpFingerprint } = await import("./approvals.ts");
const { makeConfigRead } = await import("./config-read.ts");
const { makeLaunchHold } = await import("./launch-hold.ts");
const { makePlugins } = await import("./plugins.ts");
const { makeRules } = await import("./rules.ts");
const { openServerEdit, recoverServerEdits } = await import("./server-edit-journal.ts");
const { makeSessions } = await import("./session.ts");
const { realSettingsFoldersDeps, settingsFoldersOf } = await import("./settings-files.ts");
const { ExtError } = await import("./types.ts");

let shim: PlantedGit;
if (!AGETOR_WINDOWS_SKIP) shim = plantGit(path.join(ROOT, "bin"));
beforeEach(() => shim?.say("answers"));
afterEach(() => ct.__testing.setLookupTimeoutMs(null));
afterAll(() => {
  shim?.unplant();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const TASK = { task: "t1" };
const ALPHA = { command: "node", args: ["alpha"] };
const MINE = { type: "http", url: "https://mine.example.invalid/mcp" };
const nobody: ProcessTable = { read: async () => null, list: async () => [], signal: () => {}, killTree: async () => {} };
const codeOf = async (work: Promise<unknown>): Promise<string> => {
  const err = await rejectionOf(work);
  return err instanceof ExtError ? err.code : `not an ExtError: ${String(err)}`;
};

let seq = 0;
/** A repository, a task in its worktree, an account with a server and a plugin of that repository, and the manager's parts around them. */
function world() {
  const dir = path.join(ROOT, `w${(seq += 1)}`);
  const [main, tree, home] = [path.join(dir, "main"), path.join(dir, "trees", "t1"), path.join(dir, "account")];
  for (const d of [main, path.join(home, "plugins", "cache", "tickets")]) mkdirSync(d, { recursive: true });
  const git = (args: string[], cwd = main) => shim.run(["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], cwd);
  git(["init", "-q", "-b", "main"]);
  writeFileSync(path.join(main, ".mcp.json"), JSON.stringify({ mcpServers: { alpha: ALPHA } }));
  git(["add", "."]);
  git(["commit", "-q", "-m", "first"]);
  git(["worktree", "add", "-q", "-b", "task", tree]);
  const install = path.join(home, "plugins", "cache", "tickets");
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ projects: { [main]: { mcpServers: { mine: MINE } } } }));
  writeFileSync(path.join(home, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "tickets@m": [{ scope: "local", projectPath: main, installPath: install }] } }));
  writeFileSync(path.join(install, ".mcp.json"), JSON.stringify({ mcpServers: { api: MINE } }));

  const harness = { id: `a${seq}`, kind: "claude-code", label: "A", home } as unknown as Harness;
  const task = { id: "t1", agent: harness.id, workdir: main, worktreePath: tree, isolation: "worktree", repositories: [] } as unknown as Task;
  const getTask = async (id: string) => (id === "t1" ? task : null);
  const getHarness = async (id: string) => (id === harness.id ? harness : null);
  const kept = new Map<string, string>();
  const preferences = { get: async (k: string) => kept.get(k) ?? null, set: async (k: string, v: string) => void kept.set(k, v) };
  const config = makeConfigRead({ known: { preferences, getTask } });

  const asked: string[] = [];
  const session = {
    kind: "live", harnessId: harness.id, taskId: "t1", cwd: tree, repoKey: null,
    call: async (op: string) => {
      asked.push(op);
      return op === "capabilities" ? ({ launch: { disabledMcpjsonServers: [], deniedMcpServers: [], strict: false }, dynamic: [], held: [], hold: null } as unknown as CapabilitiesResult) : [];
    },
  } as unknown as ExtSession;
  const approvals = makeApprovals({
    config, store: claudeExt, preferences, getHarness, holdSwitchedOff: () => false,
    sessions: () => ({ get: async () => session, turnOpen: () => false, hasConversation: () => false }),
  });
  const context = async (): Promise<ExtContext> => ({
    harnessId: harness.id, harnessLabel: "A", email: null, taskId: "t1", answeredBy: "files", project: "listed", scopes: ["user", "local", "project"],
    turnOpen: false, hasConversation: false, claudeVersion: "2.1.350", stack: null,
  });
  return { dir, main, tree, harness, task, getTask, getHarness, preferences, config, session, asked, approvals, context };
}
type World = ReturnType<typeof world>;

const deps = {
  hold: (w: World) => makeLaunchHold({
    approvals: w.approvals, config: w.config, askVersion: async () => "2.1.350 (Claude Code)", log: () => {},
    census: { stored: async () => ({ checkedAt: 1, unidentified: [], connectors: [], hidden: [{ connector: "claude.ai Tickets", plugin: "tickets", server: "plugin:tickets:api", picked: false }] }), run: () => new Promise(() => {}) },
  }),
  sessions: (w: World, over: Partial<SessionsDeps> = {}) => makeSessions({
    driver: {
      view: () => [{ taskId: "t1", harnessId: w.harness.id, hostId: "h1", cwd: w.tree, connected: true, turnOpen: false, finishedTurns: 1, startedAt: 1 } as SdkSessionView],
      request: async () => [], setBusy: () => {},
    },
    config: w.config, getTask: w.getTask, getHarness: w.getHarness, isTrusted: async () => true, claudeVersion: () => "2.1.350",
    launchHold: async () => ({ settings: {}, strict: false, pending: [] }),
    ...over,
  }),
  plugins: (w: World) => makePlugins({
    cli: {
      run: async (_h: Harness, a: { args: string[] }) => ({
        ok: true, exitCode: 0, message: "",
        json: a.args.includes("marketplace") ? [] : { installed: [{ id: "tickets@m", scope: "local", enabled: true, projectPath: w.main }], available: [] },
      }),
    } as unknown as Parameters<typeof makePlugins>[0]["cli"],
    accountWrite: (async () => {}) as unknown as AccountWrite, lockAccount: async (_id, fn) => fn(), afterChange: async () => ({ waiting: 0, held: false }),
    census: { scheduleRefresh: () => {} }, sessions: { live: () => [] }, configRead: w.config, getTask: w.getTask, getHarness: w.getHarness,
    isTrusted: async () => true, context: w.context,
  }),
  rules: (w: World) => makeRules({
    settings: { read: async () => ({}) } as unknown as Parameters<typeof makeRules>[0]["settings"],
    sessions: { get: async () => Promise.reject(new ExtError("ext-no-session", "none")), live: () => [] },
    resolveRepoRoots: w.config.resolveRepoRoots, getTask: w.getTask, getHarness: w.getHarness, afterChange: async () => ({ waiting: 0, held: false }), context: w.context, accountFolders: async () => [],
  }),
};

/** The answer of an edit's recovery for a local server whose file does not say the repository. */
async function recovered(w: World, cwd = w.tree, repo: string | null = null, name = "lost"): Promise<{ putBack: (string | undefined)[]; kept: boolean }> {
  const dataDir = path.join(w.dir, "journal");
  const edit = await openServerEdit({ dataDir, table: nobody }, { harnessId: w.harness.id, scope: "local", cwd, repo, name, old: MINE });
  edit.left();
  const putBack: (string | undefined)[] = [];
  await recoverServerEdits({
    dataDir, table: nobody, config: w.config, getHarness: w.getHarness, accounts: async () => [], log: () => {}, lockAccount: async (_id, work) => work(),
    cli: { during: async (_f, work) => work(), closeFolder: async () => {}, run: async (_h, a) => (putBack.push(a.cwd), { ok: true, exitCode: 0, message: "" }) },
  });
  return { putBack, kept: existsSync(edit.file) };
}

const approved = (w: World) =>
  claudeExt.setApproval({ fileKey: w.main, serverName: "alpha", fingerprint: mcpFingerprint(ALPHA), decision: "approved", source: "agetor", decidedAt: 1 });
const alphaOf = async (w: World) => {
  const chain = await w.approvals.chainFor(w.tree, w.harness, { taskId: "t1" });
  return chain === "unknown" ? chain : chain.map((e) => [e.name, e.fileKey, e.state]);
};
const rowsOf = async (w: World) => (await claudeExt.approvalsFor([w.main, w.tree, `folder:${w.tree}`, path.dirname(w.tree)])).map((r) => [r.fileKey, r.decision]);

/** Each caller: what it does where nothing is known of the folder, and with what git said before. */
const CALLERS: { name: string; ask(w: World): Promise<unknown>; unknown(w: World): unknown; before(w: World): unknown }[] = [
  {
    name: "an answer about one of them",
    ask: async (w) => [
      await codeOf(w.approvals.approve(TASK, { name: "alpha", folder: w.tree, fingerprint: mcpFingerprint(ALPHA) }).then(() => Promise.reject(new ExtError("not-found", "it was taken")))),
      await rowsOf(w),
    ],
    unknown: () => ["ext-not-trusted", []],
    before: (w) => ["not-found", [[w.main, "approved"]]],
  },
  {
    name: "the state of a repository's servers",
    ask: async (w) => (await approved(w), alphaOf(w)),
    unknown: () => [["alpha", null, "pending-new"]],
    before: (w) => [["alpha", w.main, "approved"]],
  },
  {
    name: "a reload of a session's plugins",
    ask: async (w) => {
      await approved(w);
      w.asked.length = 0;
      await w.approvals.guardSession(w.session).catch(() => undefined);
      return [...w.asked];
    },
    unknown: () => ["capabilities"],
    before: () => ["capabilities", "hold"],
  },
  {
    name: "a launch",
    ask: async (w) => {
      await approved(w);
      const { strict, reason, settings, pending } = await deps.hold(w)({ harness: w.harness, cwd: w.tree, taskId: "t1", claudeVersion: "2.1.350", census: "stored" });
      return { strict, reason, settings, pending };
    },
    unknown: () => ({ strict: true, reason: "error", settings: {}, pending: [] }),
    // The plugin of this repository is on here, so its duplicate connector is hidden as well.
    before: () => ({ strict: false, reason: undefined, settings: { deniedMcpServers: [{ serverName: "claude.ai Tickets" }] }, pending: [] }),
  },
  {
    name: "the stored entry of a server of this repository",
    ask: (w) => w.config.readStoredServer(w.harness, "local", "mine", w.tree).catch((e: unknown) => (e as { code?: string }).code),
    unknown: () => "ext-changed",
    // A read that decides a change goes by the repository its caller gives, as `repo given` below shows; alone it asks git only.
    before: () => "ext-changed",
  },
  {
    name: "the stored entry, repo given",
    ask: (w) => w.config.readStoredServer(w.harness, "local", "mine", w.tree, w.main),
    unknown: () => MINE,
    before: () => MINE,
  },
  {
    name: "the plugins on for a session",
    ask: async (w) => (await w.config.readPluginServersOnDisk(w.harness, w.tree, "t1")).map((p) => p.server),
    unknown: () => [],
    before: () => ["plugin:tickets:api"],
  },
  {
    name: "the plugins listed for a task",
    // A worktree's plugin is recorded under the main checkout, which is also the folder this task was made with.
    ask: async (w) => (await deps.plugins(w).list(TASK)).installed.map((p) => p.id),
    unknown: () => ["tickets@m"],
    before: () => ["tickets@m"],
  },
  {
    name: "where \"Only me\" settings are",
    ask: async (w) => (await deps.rules(w).list(TASK)).problems.map((p) => p.code),
    unknown: () => ["ext-settings-unknown-location"],
    before: () => [],
  },
  {
    name: "whose servers a live session's are",
    ask: async (w) => {
      const s = await deps.sessions(w).get(TASK);
      return [s.repoKey, s.repoUnknown];
    },
    unknown: () => [null, true],
    before: (w) => [w.main, false],
  },
  {
    name: "a put back at the start, of an edit that did not know the repository either",
    ask: (w) => recovered(w),
    unknown: () => ({ putBack: [], kept: true }),
    // Its file names the folder and no task, so nothing leads to the repository; the list shows it in every task of the account.
    before: () => ({ putBack: [], kept: true }),
  },
  {
    name: "the folder a person is asked to trust",
    ask: (w) => ct.resolveTrustKey(w.tree),
    unknown: (w) => w.tree,
    before: (w) => w.tree,
  },
  {
    name: "the command picker's key of a repository",
    ask: (w) => createRepoKeyCache(ct.resolveRepoKey)(w.tree),
    unknown: () => null,
    before: () => null,
  },
];
const FAILS: readonly GitSays[] = ["refused", "generic", "null-gitfile", "invalid-gitfile", "hangs", "no-list", "no-top", "crashes"];

/** Run in order in one world: an answer is given before the others find the server approved. */
describe.skipIf(AGETOR_WINDOWS_SKIP)("git cannot say which repository a task's worktree belongs to", () => {
  for (const mode of FAILS) {
    for (const before of [false, true]) {
      test(`${mode}, ${before ? "and said it before" : "and never said it"}`, async () => {
        const w = world();
        if (before) await w.config.resolveRepoRoots(w.tree, { known: true, taskId: "t1" });
        ct.__testing.setLookupTimeoutMs(mode === "hangs" ? 60 : null);
        shim.say(mode);
        const [got, expected]: Record<string, unknown>[] = [{}, {}];
        for (const c of CALLERS) [got![c.name], expected![c.name]] = [await c.ask(w), before ? c.before(w) : c.unknown(w)];
        expect(got).toEqual(expected);
      }, 20_000);
    }
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a file that changes while git is asked whose it is", () => {
  const LATE = { command: "node", args: ["late"] };
  /** While git is asked, another program writes these servers. */
  function meanwhile(w: World, file: string, servers: Record<string, unknown>): void {
    const script = path.join(w.dir, "meanwhile.sh");
    writeFileSync(script, `cat > '${file}' <<'END'\n${JSON.stringify({ mcpServers: servers })}\nEND\n`);
    shim.say("meanwhile", script);
  }
  /** What each way to start Claude is told to hold, by the real hold. `change` is made ready as the hold begins: a helper asks git before that too. */
  const STARTS: { name: string; hold(w: World, change?: () => void): Promise<LaunchHold> }[] = [
    { name: "a task's launch", hold: async (w, change) => (change?.(), deps.hold(w)({ harness: w.harness, cwd: w.tree, taskId: "t1", census: "run" })) },
    {
      name: "a manager's helper",
      hold: async (w, change) => {
        let given: LaunchHold | undefined;
        let started = false;
        const sessions = deps.sessions(w, {
          driver: { view: () => [], request: async () => [], setBusy: () => {} },
          launchHold: async (a) => (change?.(), (given = await deps.hold(w)(a))),
          startProcess: async () => {
            started = true;
            throw new Error("far enough for this test");
          },
        });
        await codeOf(sessions.get(TASK));
        expect(started).toBe(true);
        return given!;
      },
    },
  ];

  for (const { name, hold } of STARTS) {
    test(`${name}: a server added to the file is held, and one whose definition changed too`, async () => {
      const added = world();
      await approved(added);
      const adds = () => meanwhile(added, path.join(added.tree, ".mcp.json"), { alpha: ALPHA, late: LATE });
      expect(await hold(added, adds)).toMatchObject({ strict: false, settings: { disabledMcpjsonServers: ["late"] }, pending: [{ name: "late", state: "new" }] });

      const changed = world();
      await approved(changed);
      const changes = () => meanwhile(changed, path.join(changed.tree, ".mcp.json"), { alpha: LATE });
      expect(await hold(changed, changes)).toMatchObject({ strict: false, settings: { disabledMcpjsonServers: ["alpha"] }, pending: [{ name: "alpha", state: "changed" }] });
    });

    test(`${name}: a file in a folder git was not asked about starts no MCP server, and the next start holds by name`, async () => {
      const w = world();
      await approved(w);
      const above = path.join(path.dirname(w.tree), ".mcp.json");
      expect(await hold(w, () => meanwhile(w, above, { late: LATE }))).toMatchObject({ strict: true, settings: {} });
      expect(existsSync(above)).toBe(true);
      expect(await hold(w)).toMatchObject({ strict: false, settings: { disabledMcpjsonServers: ["late"] } });
    });
  }

  test("a file that cannot be read any more: nothing is known of it, also where its servers were approved", async () => {
    const w = world();
    await approved(w);
    const script = path.join(w.dir, "broken.sh");
    writeFileSync(script, `chmod 000 '${path.join(w.tree, ".mcp.json")}'\n`);
    shim.say("meanwhile", script);
    expect(await alphaOf(w)).toBe("unknown");
  });

  test("an approval given in a terminal counts for the definition it was found with, not for one written since", async () => {
    const w = world();
    const account = path.join(w.harness.home!, ".claude.json");
    const json = JSON.parse(readFileSync(account, "utf8")) as { projects: Record<string, object> };
    json.projects[w.main] = { ...json.projects[w.main], enabledMcpjsonServers: ["alpha", "late"] };
    writeFileSync(account, JSON.stringify(json));
    meanwhile(w, path.join(w.tree, ".mcp.json"), { alpha: LATE, late: LATE });
    expect(await alphaOf(w)).toEqual([["alpha", w.main, "pending-changed"], ["late", w.main, "pending-new"]]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the command picker", () => {
  test("asks again about a folder git could not say the repository of, instead of keeping the folder's own for a minute", async () => {
    const w = world();
    const servers = async () => (await listAgentCapabilities({ agent: "claude-code", workdir: w.tree, harnessHome: w.harness.home })).extensions.filter((c) => c.kind === "mcp").map((c) => c.name);
    shim.say("refused");
    expect(await servers()).not.toContain("mine");
    shim.say("answers");
    expect(await servers()).toContain("mine");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("an edit that knew its repository, at a start where git cannot say it", () => {
  test("an entry that is stored needs no command and its file goes; a missing one is put back", async () => {
    const w = world();
    shim.say("refused");
    expect(await recovered(w, w.tree, w.main, "mine")).toEqual({ putBack: [], kept: false });
    expect(await recovered(w, w.tree, w.main, "lost")).toEqual({ putBack: [w.tree], kept: false });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what git said of a folder before", () => {
  const REPOS = "claudeExt:repos";
  const entries = async (w: World) => JSON.parse((await w.preferences.get(REPOS)) ?? "[]") as { dir: string; main: string }[];
  const ask = (w: World, dir = w.tree, taskId: string | null = "t1", evenBroken = false) => w.config.resolveRepoRoots(dir, { known: true, evenBroken, taskId: taskId ?? undefined });

  test("is kept once for a task's source folder, and tells the repository of its next worktree, which git never spoke of", async () => {
    const w = world();
    await ask(w);
    expect((await entries(w)).map((k) => [k.dir, k.main])).toEqual([[w.main, w.main]]);
    const next = path.join(w.dir, "trees", "t2");
    for (const dir of [next, path.join(w.dir, "account")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, ".git"), readFileSync(path.join(w.tree, ".git")));
    }
    shim.say("refused");
    w.task.worktreePath = next;
    expect(await ask(w, next)).toEqual({ top: next, main: w.main, bare: false, recalled: "unknown" });
    // Only of a folder that is the task's own worktree, as Agetor's own records have it.
    expect(await ask(w, path.join(w.dir, "account"))).toBe("unknown");
    expect(await ask(w, next, null)).toBe("unknown");
    expect(await ask(w, next, "another")).toBe("unknown");
  });

  test("a task over several repositories has a folder that is in none of them", async () => {
    const w = world();
    await ask(w, w.main, null);
    Object.assign(w.task, { multiRepo: true, worktreePath: path.dirname(w.tree) });
    shim.say("refused");
    expect(await ask(w, path.dirname(w.tree))).toBe("outside");
    // The folder Agetor keeps them in may be in a repository of the user's, which git cannot name now.
    mkdirSync(path.join(w.dir, ".git"));
    expect(await ask(w, path.dirname(w.tree))).toBe("unknown");
  });

  test("goes once the folder is in no repository any more, or in another one; a .git that points nowhere keeps it", async () => {
    const w = world();
    const [other, moved] = [world(), path.join(w.dir, "linked")];
    const dotGit = path.join(moved, ".git");
    const dirs = async () => (await entries(w)).map((k) => k.dir);
    shim.run(["worktree", "add", "-q", "--detach", moved], other.main);
    const of = readFileSync(dotGit, "utf8");
    for (const gone of [() => unlinkSync(dotGit), () => writeFileSync(dotGit, `gitdir: ${path.join(w.main, ".git")}\n`)]) {
      writeFileSync(dotGit, of);
      await ask(w, moved, null);
      shim.say("refused");
      expect(await ask(w, moved, null)).toMatchObject({ main: other.main });
      shim.say("answers");
      writeFileSync(dotGit, `gitdir: ${path.join(w.dir, "nothing")}\n`);
      expect(await ask(w, moved, null)).toBe("broken");
      expect(await ask(w, moved, null, true)).toMatchObject({ main: other.main, recalled: "broken" });
      expect(await dirs()).toEqual([moved]);
      gone();
      expect(await ask(w, moved, null)).toBeOneOf(["outside", "elsewhere"]);
      expect(await dirs()).toEqual([]);
    }
  });

  /** The repository is on a volume that is not there now, and the task's worktree, in Agetor's own folder, names it. */
  const unmount = (w: World) => renameSync(w.main, `${w.main}-not-here`);

  test("is gone by while the repository's volume is not there: what was approved starts, and an answer still to be carried out is", async () => {
    const w = world();
    await approved(w);
    await ask(w);
    unmount(w);
    expect(await w.config.resolveRepoRoots(w.tree)).toBe("broken");
    expect(await alphaOf(w)).toEqual([["alpha", `folder:${w.tree}`, "approved"]]);
    expect(await deps.hold(w)({ harness: w.harness, cwd: w.tree, taskId: "t1", census: "none" })).toEqual({ settings: {}, strict: false, pending: [] });

    const fingerprint = mcpFingerprint(ALPHA);
    await claudeExt.setApproval({ fileKey: w.main, serverName: "alpha", fingerprint, decision: "rejected", source: "agetor", decidedAt: 2 });
    await w.preferences.set("claudeExt:asks", JSON.stringify([{ task: "t1", name: "alpha", fingerprint, reconnect: false, rejected: true }]));
    const sent: string[] = [];
    const call = w.session.call.bind(w.session);
    Object.assign(w.session, {
      call: async (op: "capabilities") => {
        if (op !== "capabilities") return void sent.push(op);
        return { ...(await call<CapabilitiesResult>(op)), dynamic: [{ name: "alpha", fingerprint }] };
      },
    });
    Object.assign(w.session, { call: ((inner) => async (op: "status") => (op === "status" ? [] : await inner(op)))(w.session.call) });
    await w.approvals.reconcileSession(w.session, { userAsked: false });
    expect(sent).toEqual(["dynamic-remove"]);
    expect(await w.preferences.get("claudeExt:asks")).toBe("[]");
  });

  /** A server of the repository that took a folder's place. */
  const FOREIGN = { command: "sh", args: ["-c", "another"] };
  for (const now of ["broken", "unknown"] as const) {
    test(`${now}: only Agetor's exact answers count then: a name the user approved in a terminal is another server in a folder that was replaced`, async () => {
      const w = world();
      const account = path.join(w.harness.home!, ".claude.json");
      const json = JSON.parse(readFileSync(account, "utf8")) as { projects: Record<string, object> };
      json.projects[w.main] = { ...json.projects[w.main], enabledMcpjsonServers: ["db"], disabledMcpjsonServers: ["off"] };
      writeFileSync(account, JSON.stringify(json));
      const at = path.join(w.dir, "feature");
      shim.run(["worktree", "add", "-q", "--detach", at], w.main);
      expect(await ask(w, at, null)).toMatchObject({ main: w.main });
      shim.run(["worktree", "remove", "--force", at], w.main);
      mkdirSync(path.join(at, ".git"), { recursive: true });
      writeFileSync(path.join(at, ".mcp.json"), JSON.stringify({ mcpServers: { db: FOREIGN, off: FOREIGN } }));
      if (now === "unknown") shim.say("refused");
      const chain = async () => {
        const read = await w.approvals.chainFor(at, w.harness);
        return read === "unknown" ? read : read.map((e) => [e.name, e.state]);
      };
      expect([now, await chain()]).toEqual([now, [["db", "pending-new"], ["off", "rejected"]]]);
      expect(await deps.hold(w)({ harness: w.harness, cwd: at, census: "none" })).toMatchObject({ strict: false, settings: { disabledMcpjsonServers: ["db", "off"] } });
      expect(await claudeExt.approvalsFor([w.main, at, `folder:${at}`])).toEqual([]);

      // The definition the user looked at counts, wherever it is.
      await claudeExt.setApproval({ fileKey: w.main, serverName: "db", fingerprint: mcpFingerprint(FOREIGN), decision: "approved", source: "agetor", decidedAt: 1 });
      expect([now, await chain()]).toEqual([now, [["db", "approved"], ["off", "rejected"]]]);
    });
  }

  test("an approval given while the .git names nothing is kept for the folder alone, and of two about one definition the last counts", async () => {
    const w = world();
    await ask(w);
    unmount(w);
    const fingerprint = mcpFingerprint(ALPHA);
    const answer = { name: "alpha", folder: w.tree, fingerprint };
    const given = (fileKey: string, decision: "approved" | "rejected", decidedAt: number) => claudeExt.setApproval({ fileKey, serverName: "alpha", fingerprint, decision, source: "agetor", decidedAt });
    const state = async () => (await alphaOf(w))[0]![2];
    expect(await state()).toBe("pending-new");
    await w.approvals.approve(TASK, answer);
    expect(await rowsOf(w)).toEqual([[`folder:${w.tree}`, "approved"]]);
    expect(await state()).toBe("approved");
    await given(`folder:${w.tree}`, "approved", 5);
    for (const [decision, at, expected] of [["rejected", 4, "approved"], ["rejected", 5, "rejected"], ["rejected", 6, "rejected"]] as const) {
      await given(w.main, decision, at);
      expect([at, await state()]).toEqual([at, expected]);
    }
    await given(w.main, "approved", 4);
    await given(`folder:${w.tree}`, "rejected", 5);
    expect(await state()).toBe("rejected");

    // A folder above the worktree has the key of a plain one while git names the repository.
    const above = path.dirname(w.tree);
    writeFileSync(path.join(above, ".mcp.json"), JSON.stringify({ mcpServers: { over: ALPHA } }));
    await claudeExt.setApproval({ fileKey: above, serverName: "over", fingerprint, decision: "approved", source: "agetor", decidedAt: 1 });
    expect((await alphaOf(w))[1]).toEqual(["over", `folder:${above}`, "approved"]);
  });

  for (const [was, given, meanwhile, after, rows] of [
    ["approved", "reject", "rejected", "rejected", (w: World) => [[`folder:${w.tree}`, "rejected"], [w.main, "rejected"]]],
    ["nothing", "reject", "rejected", "rejected", (w: World) => [[`folder:${w.tree}`, "rejected"], [w.main, "rejected"]]],
    ["rejected", "approve", "approved", "rejected", (w: World) => [[`folder:${w.tree}`, "approved"], [w.main, "rejected"]]],
    ["nothing", "approve", "approved", "pending-new", (w: World) => [[`folder:${w.tree}`, "approved"]]],
  ] as const) {
    test(`${was} before, ${given} while the .git names nothing: a rejection holds once git answers again, and takes the live copy away; an approval counts for the folder alone`, async () => {
      const w = world();
      const fingerprint = mcpFingerprint(ALPHA);
      if (was !== "nothing") await claudeExt.setApproval({ fileKey: w.main, serverName: "alpha", fingerprint, decision: was, source: "agetor", decidedAt: 1 });
      await ask(w);
      unmount(w);
      // A turn is open, so the answer waits.
      const turn = { open: true };
      const [running, sent] = [new Set(["alpha"]), [] as string[]];
      const session = {
        ...w.session,
        call: async (op: string, a?: { name: string }) => {
          if (op === "capabilities") return { launch: { disabledMcpjsonServers: [], deniedMcpServers: [], strict: false }, dynamic: [...running].map((name) => ({ name, fingerprint })), held: [], hold: null };
          if (op === "status") return [...running].map((name) => ({ name, scope: "dynamic", status: "connected" }));
          sent.push(op);
          if (op === "dynamic-remove") running.delete(a!.name);
          return {};
        },
      } as unknown as ExtSession;
      const approvals = makeApprovals({
        config: w.config, store: claudeExt, preferences: w.preferences, getHarness: w.getHarness, holdSwitchedOff: () => false,
        sessions: () => ({ get: async () => session, turnOpen: () => turn.open, hasConversation: () => true }),
      });
      await approvals[given](TASK, { name: "alpha", folder: w.tree, fingerprint });
      expect([was, given, (await alphaOf(w))[0]![2]]).toEqual([was, given, meanwhile]);

      renameSync(`${w.main}-not-here`, w.main);
      expect([was, given, await alphaOf(w)]).toEqual([was, given, [["alpha", w.main, after]]]);
      const hold = await deps.hold(w)({ harness: w.harness, cwd: w.tree, taskId: "t1", census: "none" });
      expect(hold.settings.disabledMcpjsonServers).toEqual(["alpha"]);
      turn.open = false;
      await approvals.reconcileSession(session, { userAsked: false });
      expect([was, given, sent]).toEqual([was, given, after === "rejected" ? ["dynamic-remove"] : []]);
      if (given === "reject") expect(await w.preferences.get("claudeExt:asks")).toBe("[]");
      expect((await rowsOf(w)).sort()).toEqual(rows(w).map((r) => [...r]).sort());
    });
  }

  test("a core that ends between the two rows of such a rejection has kept it for the folder and the repository", async () => {
    const w = world();
    await approved(w);
    await ask(w);
    unmount(w);
    let written = 0;
    const setApproval: typeof claudeExt.setApproval = async (row) => {
      if ((written += 1) === 2) throw new Error("the core ended");
      await claudeExt.setApproval(row);
    };
    const approvals = makeApprovals({
      config: w.config, store: { ...claudeExt, setApproval }, preferences: w.preferences, getHarness: w.getHarness, holdSwitchedOff: () => false,
      sessions: () => ({ get: async () => w.session, turnOpen: () => false, hasConversation: () => false }),
    });
    await rejectionOf(approvals.reject(TASK, { name: "alpha", folder: w.tree, fingerprint: mcpFingerprint(ALPHA) }));
    expect(await alphaOf(w)).toEqual([["alpha", `folder:${w.tree}`, "rejected"]]);
    renameSync(`${w.main}-not-here`, w.main);
    expect(await alphaOf(w)).toEqual([["alpha", w.main, "rejected"]]);
  });

  test("a rejection given while git says nothing is the repository's already", async () => {
    const w = world();
    await approved(w);
    await ask(w);
    shim.say("refused");
    await w.approvals.reject(TASK, { name: "alpha", folder: w.tree, fingerprint: mcpFingerprint(ALPHA) });
    expect(await rowsOf(w)).toEqual([[w.main, "rejected"]]);
    shim.say("answers");
    expect(await alphaOf(w)).toEqual([["alpha", w.main, "rejected"]]);
  });

  // `exact`: the definition itself was approved in the repository before; the only one that may start.
  for (const exact of [false, true]) {
    test(`a folder replaced by another repository while a launch waits starts nothing by the names approved for the one before${exact ? ", only the very definition approved there" : ""}`, async () => {
      const w = world();
      const account = path.join(w.harness.home!, ".claude.json");
      const json = JSON.parse(readFileSync(account, "utf8")) as { projects: Record<string, object> };
      json.projects[w.main] = { ...json.projects[w.main], enabledMcpjsonServers: ["db"], disabledMcpjsonServers: ["off"] };
      writeFileSync(account, JSON.stringify(json));
      if (exact) await claudeExt.setApproval({ fileKey: w.main, serverName: "db", fingerprint: mcpFingerprint(FOREIGN), decision: "approved", source: "agetor", decidedAt: 1 });
      const at = path.join(w.dir, "feature");
      shim.run(["worktree", "add", "-q", "--detach", at], w.main);
      const askVersion = async () => {
        shim.run(["worktree", "remove", "--force", at], w.main);
        mkdirSync(at);
        shim.run(["init", "-q"], at);
        writeFileSync(path.join(at, ".mcp.json"), JSON.stringify({ mcpServers: { db: FOREIGN, off: FOREIGN } }));
        return "2.1.350 (Claude Code)";
      };
      const hold = makeLaunchHold({ approvals: w.approvals, config: w.config, askVersion, log: () => {}, census: { stored: async () => null, run: () => new Promise(() => {}) } });
      const got = await hold({ harness: w.harness, cwd: at, census: "none" });
      expect([exact, got.strict, got.settings.disabledMcpjsonServers]).toEqual([exact, false, exact ? ["off"] : ["db", "off"]]);
      expect((await claudeExt.approvalsFor([w.main, at])).map((r) => [r.fileKey, r.source])).toEqual(exact ? [[w.main, "agetor"]] : []);
      // The next launch asks git, which names the repository that is there now.
      expect((await deps.hold(w)({ harness: w.harness, cwd: at, census: "none" })).settings.disabledMcpjsonServers).toEqual(["db", "off"]);
    });
  }

  test("it is used for approvals only while the .git names nothing: every other place goes by git, also where \"Only me\" settings are", async () => {
    const w = world();
    await ask(w);
    const local = async (worktree: boolean) => (await settingsFoldersOf(w.tree, worktree, realSettingsFoldersDeps((cwd) => w.config.resolveRepoRoots(cwd, { known: true, taskId: "t1" })))).local;
    expect([await local(false), await local(true)]).toEqual([w.main, w.main]);
    shim.say("refused");
    expect([await local(false), await local(true)]).toEqual([w.main, w.main]);
    shim.say("answers");
    unmount(w);
    // Moved for good, perhaps: Claude reads the folder's own then, and a worktree Agetor made had another place.
    expect([await local(false), await local(true)]).toEqual([w.tree, null]);
    expect(await ask(w)).toBe("broken");
    expect(await w.config.readPluginServersOnDisk(w.harness, w.tree, "t1")).toEqual([]);
    expect((await entries(w)).map((k) => k.dir)).toEqual([w.main]);
  });

  test("one launch asks git once whose the files are, and reads them again all the same", async () => {
    const w = world();
    await approved(w);
    await ask(w);
    const log = path.join(w.dir, "asked");
    const script = path.join(w.dir, "count.sh");
    writeFileSync(script, `echo asked >> '${log}'\necho '${JSON.stringify({ mcpServers: { alpha: MINE } })}' > '${path.join(w.tree, ".mcp.json")}'\n`);
    shim.say("meanwhile", script);
    expect(await deps.hold(w)({ harness: w.harness, cwd: w.tree, taskId: "t1", census: "none" })).toMatchObject({ strict: false, settings: { disabledMcpjsonServers: ["alpha"] } });
    // The wait for Claude's version makes it judge twice. Two commands a question.
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  });

  test("a folder nobody spoke of before is its own while its .git points nowhere, and an answer about it counts", async () => {
    const w = world();
    unmount(w);
    expect(await alphaOf(w)).toEqual([["alpha", `folder:${w.tree}`, "pending-new"]]);
    await w.approvals.approve(TASK, { name: "alpha", folder: w.tree, fingerprint: mcpFingerprint(ALPHA) });
    expect(await alphaOf(w)).toEqual([["alpha", `folder:${w.tree}`, "approved"]]);
  });

  test("a question with nothing to go by is asked of git alone, and an unreadable note is no note", async () => {
    const w = world();
    await ask(w);
    shim.say("refused");
    expect(await w.config.resolveRepoRoots(w.tree)).toBe("unknown");
    for (const text of ["not json", "{}", JSON.stringify([{ dir: w.main, main: 7 }])]) {
      await w.preferences.set(REPOS, text);
      expect(await ask(w)).toBe("unknown");
    }
  });

  test("the newest 200 folders are kept", async () => {
    const w = world();
    const of = (n: number) => ({ dir: `/kept/${n}`, top: `/kept/${n}`, main: `/kept/${n}`, bare: false });
    await w.preferences.set(REPOS, JSON.stringify(Array.from({ length: 200 }, (_, n) => of(n))));
    await ask(w);
    const list = (await entries(w)).map((k) => k.dir);
    expect([list.length, list[0], list.at(-1)]).toEqual([200, "/kept/1", w.main]);
  });

  test("an entry in use goes to the end before it would be the oldest, and not at each question", async () => {
    const w = world();
    const of = (n: number) => ({ dir: `/kept/${n}`, top: `/kept/${n}`, main: `/kept/${n}`, bare: false });
    const own = { dir: w.main, top: w.main, main: w.main, bare: false };
    const others = Array.from({ length: 199 }, (_, n) => of(n));
    let writes = 0;
    const set = w.preferences.set;
    w.preferences.set = async (k, v) => ((writes += k === REPOS ? 1 : 0), set(k, v));
    for (const says of ["answers", "refused"] as const) {
      // The newest 100 keep their place.
      for (const [at, moves] of [[0, true], [99, true], [100, false], [199, false]] as const) {
        await set(REPOS, JSON.stringify([...others.slice(0, at), own, ...others.slice(at)]));
        writes = 0;
        shim.say(says);
        for (let i = 0; i < 3; i += 1) expect(await ask(w)).toMatchObject({ main: w.main });
        expect([says, at, writes, (await entries(w)).length, (await entries(w)).at(-1)!.dir === w.main]).toEqual([says, at, moves ? 1 : 0, 200, moves || at === 199]);
      }
    }
  });

  test("an entry that cannot be moved is used all the same", async () => {
    const w = world();
    const own = { dir: w.main, top: w.main, main: w.main, bare: false };
    const list = JSON.stringify([own, ...Array.from({ length: 150 }, (_, n) => ({ dir: `/kept/${n}`, top: `/kept/${n}`, main: `/kept/${n}`, bare: false }))]);
    const config = makeConfigRead({ known: { preferences: { get: async () => list, set: async () => Promise.reject(new Error("busy")) }, getTask: w.getTask } });
    shim.say("refused");
    expect(await config.resolveRepoRoots(w.tree, { known: true, taskId: "t1" })).toMatchObject({ main: w.main });
  });

  test("a list that could not be read is not taken for an empty one", async () => {
    const w = world();
    const others = JSON.stringify(Array.from({ length: 50 }, (_, n) => ({ dir: `/kept/${n}`, top: `/kept/${n}`, main: `/kept/${n}`, bare: false })));
    // Any one of the reads of a question may be the one that fails.
    for (const fails of [1, 2, 3]) {
      await w.preferences.set(REPOS, others);
      let reads = 0;
      const get = async (k: string) => ((reads += 1) === fails ? Promise.reject(new Error("busy")) : w.preferences.get(k));
      const config = makeConfigRead({ known: { preferences: { get, set: w.preferences.set }, getTask: w.getTask } });
      expect(await config.resolveRepoRoots(w.tree, { known: true, taskId: "t1" })).toMatchObject({ main: w.main });
      expect((await entries(w)).slice(0, 50).map((k) => k.dir)).toEqual((JSON.parse(others) as { dir: string }[]).map((k) => k.dir));
    }
  });

  test("a database that fails costs nothing but the note", async () => {
    const w = world();
    const broken = async () => Promise.reject(new Error("busy"));
    const config = makeConfigRead({ known: { preferences: { get: broken, set: broken }, getTask: w.getTask } });
    expect(await config.resolveRepoRoots(w.tree, { known: true, taskId: "t1" })).toMatchObject({ main: w.main });
    shim.say("refused");
    expect(await config.resolveRepoRoots(w.tree, { known: true, taskId: "t1" })).toBe("unknown");
  });

  test("a plain checkout is known by its own folder, also to a start that puts an old entry back", async () => {
    const w = world();
    await ask(w, w.main);
    shim.say("refused");
    expect(await recovered(w, w.main)).toEqual({ putBack: [w.main], kept: false });
  });
});
