/**
 * plugins.ts (docs/plans/claude-mcp-plugins-parity.md §3.9, §3.11) through the real `ClaudeCli` against the Claude stub, whose
 * JSON is what `claude` 2.1.350 printed (F22, F23). Answers the stub never gives come from a small fake `ClaudeCli`.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext, ExtProjectAccess, PluginOptionValue } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { claudeStubPath, readStubCommands, seedStubExt, STUB_MARKETPLACE } from "../fixtures/claude/index.ts";
import { rejectionOf } from "../rejection-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { Plugins, PluginsDeps } from "./plugins.ts";
import type { AccountWrite, AccountWriteOptions, ClaudeCli, CopyOutcome, ExtSession } from "./types.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-claude-plugins-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { makePlugins } = await import("./plugins.ts");
const { withAcceptedReplacements } = await import("./account-write.ts");
const { ExtError } = await import("./types.ts");
const { makeClaudeCli } = await import("./claude-cli.ts");
const { extProbeCwd } = await import("../discovery/probe-cwd.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const MARKET = "fixture-market";

/** An account write of a test: the plain call, with the other two ways in made of it. `copy`: what its copy did, none by default. */
function accountWriteOf(write: (harnessId: string, fn: Parameters<AccountWrite>[1]) => Promise<unknown>, copy: () => CopyOutcome = () => ({ copied: true, stacked: false, kept: [] })): AccountWrite {
  return Object.assign(write, {
    check: async () => {},
    withCopy: async (harnessId: string, fn: Parameters<AccountWrite>[1]) => ({ result: await write(harnessId, fn), ...copy() }),
  }) as AccountWrite;
}
let n = 0;

interface Setup {
  project?: ExtProjectAccess;
  trusted?: boolean;
  /** The account is a backup of `first`. */
  backup?: boolean;
  members?: string[];
  /** What the mirror of a stack does: the plugin folder and the settings, never a stored secret. */
  mirror?: (from: string, to: string) => void;
  cli?: ClaudeCli;
  afterChange?: PluginsDeps["afterChange"];
  /** What the copy to the stack's other accounts did. */
  copy?: CopyOutcome;
}

/** One account (and the first one of its stack), one task in a folder of its own, and everything around `plugins.ts` recorded. */
function setup(o: Setup = {}) {
  const id = (n += 1);
  const account = (name: string): { harness: Harness; dir: string } => {
    const dir = path.join(ROOT, `${name}-${id}`);
    mkdirSync(dir);
    return { dir, harness: { id: `${name}-${id}`, kind: "claude-code", label: name, home: dir } as Harness };
  };
  const asked = account("asked");
  const first = o.backup ? account("first") : asked;
  const cwd = path.join(ROOT, `repo-${id}`);
  mkdirSync(path.join(cwd, ".git"), { recursive: true });
  const task = { id: `t${id}`, agent: asked.harness.id, workdir: cwd, worktreePath: null } as Task;
  const live = { kind: "live", harnessId: asked.harness.id, taskId: task.id } as ExtSession;
  const events: unknown[] = [];
  const cli = o.cli ?? makeClaudeCli();
  const members = () => o.members ?? (o.backup ? [first.harness.id, asked.harness.id] : [asked.harness.id]);
  const plugins = makePlugins({
    cli: {
      run: async (harness, a) => {
        events.push(["claude", harness.id, a.args.slice(0, 3).join(" ")]);
        return cli.run(harness, a);
      },
    },
    accountWrite: accountWriteOf(async (harnessId, fn) => {
      events.push(["lock", harnessId]);
      const value = await fn({ writeAccount: first.harness.id, members: members(), mirrorsSettings: true });
      o.mirror?.(first.dir, asked.dir);
      events.push(["mirrored"]);
      return value;
    }, () => o.copy ?? { copied: true, stacked: false, kept: [], reached: members().filter((m) => m !== first.harness.id) }),
    lockAccount: async (harnessId, fn) => {
      events.push(["lock-other", harnessId]);
      return fn();
    },
    afterChange: async (harnessId, change, acting) => {
      events.push(["afterChange", harnessId, change, acting?.taskId ?? null]);
      return o.afterChange ? o.afterChange(harnessId, change, acting) : { waiting: 2, held: true };
    },
    census: { scheduleRefresh: (harnessId) => void events.push(["census", harnessId]) },
    sessions: { live: () => [{ ...live, taskId: "another" }, live] },
    configRead: { resolveRepoRoots: async (folder) => ({ top: folder, main: folder, bare: false }) },
    getTask: async (t) => (t === task.id ? task : null),
    getHarness: async (h) => [asked, first].find((a) => a.harness.id === h)?.harness ?? null,
    isTrusted: async () => o.trusted ?? true,
    context: async (scope) => ({
      harnessId: asked.harness.id, project: "task" in scope ? (o.project ?? "listed") : "account", answeredBy: "live",
      ...(o.backup ? { stack: { writeAccount: first.harness.id, members: o.members ?? [first.harness.id, asked.harness.id], mirrorsSettings: true } } : {}),
    }) as ExtContext,
  });
  const argvs = (dir = first.dir): string[][] => readStubCommands(dir).map((c) => c.argv);
  return { plugins, events, cwd, asked, first, argvs, task: { task: task.id }, harness: { harness: asked.harness.id } };
}
type Env = ReturnType<typeof setup>;

/** The change, with "Replace" pressed when it asks before another account's own value goes. */
async function agreed<T>(work: () => Promise<T>): Promise<T> {
  const e = await rejectionOf(withAcceptedReplacements(null, work));
  expect(e).toMatchObject({ code: "ext-stack-replaces" });
  return withAcceptedReplacements((e as InstanceType<typeof ExtError>).extra!.accept as string, work);
}

const addMarket = (s: Env, source = STUB_MARKETPLACE) => s.plugins.addMarketplace(s.harness, { source, scope: "user" });
const installed = async (s: Env, scope: { task: string } | { harness: string } = s.harness) =>
  (await s.plugins.list(scope)).installed.filter((r) => r.marketplace !== "builtin");

/** A copy of the fixture marketplace whose catalog a test can change. */
type CatalogEdit = (plugins: Record<string, unknown>[]) => void;
function ownMarket(change: CatalogEdit): { folder: string; edit: (fn: CatalogEdit) => void } {
  const folder = path.join(ROOT, `market-${(n += 1)}`);
  cpSync(STUB_MARKETPLACE, folder, { recursive: true });
  const file = path.join(folder, ".claude-plugin", "marketplace.json");
  const edit = (fn: CatalogEdit): void => {
    const json = JSON.parse(readFileSync(file, "utf8"));
    fn(json.plugins);
    writeFileSync(file, JSON.stringify(json));
  };
  edit(change);
  return { folder, edit };
}

const ran = (result: object) => ({ ok: true, exitCode: 0, message: "", ...result });
const refused = (json: object) => ({ ok: false, exitCode: 1, json, message: "Claude's own words" });

describe.skipIf(AGETOR_WINDOWS_SKIP)("the list", () => {
  test("installed, available and marketplaces, with what may be done with each row", async () => {
    const s = setup();
    await addMarket(s);
    expect(await s.plugins.install(s.harness, { plugin: `reports@${MARKET}`, scope: "user" })).toMatchObject({ ok: true, id: `reports@${MARKET}`, needsOptions: true });
    expect(await s.plugins.install(s.harness, { plugin: `notes@${MARKET}`, scope: "user" })).toMatchObject({ needsOptions: false });
    await s.plugins.disable(s.harness, `notes@${MARKET}`, { scope: "user" });
    const list = await s.plugins.list(s.harness);
    expect(list.context).toMatchObject({ harnessId: s.asked.harness.id, answeredBy: "files" });
    expect(list.installed).toEqual([
      { id: `reports@${MARKET}`, name: "reports", marketplace: MARKET, version: "1.0.0", scope: "user", enabled: true, actions: ["disable", "options", "update", "uninstall"] },
      { id: `notes@${MARKET}`, name: "notes", marketplace: MARKET, version: "1.0.0", scope: "user", enabled: false, actions: ["enable", "update", "uninstall"] },
      // E7: built-in plugins can be switched and configured, nothing else.
      { id: "cc-plugin-agents-md@builtin", name: "AGENTS.md", marketplace: "builtin", version: null, scope: "user", enabled: true, description: "AGENTS.md as project instructions", actions: ["disable", "options"] },
      { id: "cc-plugin-verbs@builtin", name: "Spinner verbs", marketplace: "builtin", version: null, scope: "user", enabled: true, description: "The words beside the spinner", actions: ["disable"] },
    ]);
    expect(list.available.map((r) => r.id)).toEqual([`tickets@${MARKET}`, `built@${MARKET}`]);
    expect(list.available[1]).toEqual({ id: `built@${MARKET}`, name: "built", marketplace: MARKET, description: "Installed by running a command" });
    expect(list.marketplaces).toEqual([{ name: MARKET, source: STUB_MARKETPLACE, actions: ["update", "remove"] }]);
  }, 30_000);

  test("a plugin of one repository is listed from a trusted task there only, and is installed in that folder", async () => {
    const s = setup();
    await addMarket(s);
    await s.plugins.install(s.task, { plugin: `notes@${MARKET}`, scope: "project" });
    expect(readStubCommands(s.first.dir).at(-1)).toMatchObject({ cwd: s.cwd, argv: ["plugin", "install", `notes@${MARKET}`, "--scope", "project", "--json"] });
    expect(existsSync(path.join(s.cwd, ".claude", "settings.json"))).toBe(true);
    expect(await installed(s, s.task)).toMatchObject([{ id: `notes@${MARKET}`, scope: "project" }]);
    expect(readStubCommands(s.first.dir).at(-1)!.cwd).toBe(s.cwd);
    expect(await installed(s)).toEqual([]);
    expect(readStubCommands(s.first.dir).at(-1)!.cwd).toBe(realpathSync(extProbeCwd()));
    // A row of another repository: `claude` lists it everywhere.
    mkdirSync(path.join(s.cwd, "sub", ".git"), { recursive: true });
    const elsewhere = makePlugins({ ...noDeps(s), cli: makeClaudeCli() });
    expect((await elsewhere.list(s.task)).installed.filter((r) => r.marketplace !== "builtin")).toEqual([]);
  }, 30_000);

  test("an answer that is not the measured shape, and a claude that fails, are errors and not an empty list", async () => {
    for (const json of [[], { installed: [] }, undefined]) {
      const s = setup({ cli: { run: async () => ran({ json }) } });
      expect(await rejectionOf(s.plugins.list(s.harness))).toMatchObject({ code: "ext-claude-failed" });
    }
    const s = setup();
    seedStubExt(s.asked.dir, { knobs: { cliFail: { "plugin marketplace list": "the catalog is broken" } } });
    expect(await rejectionOf(s.plugins.list(s.harness))).toMatchObject({ code: "ext-claude-failed", message: "the catalog is broken" });
  }, 20_000);

  test("addresses lose their credentials, a managed row has no action, and only named fields are passed on", async () => {
    const s = setup({
      cli: {
        run: async (_h, a) =>
          ran({
            json: a.args.includes("marketplace")
              ? [
                  { name: "one", source: "git", url: "https://user:pass-1234@git.example.invalid/m.git?token=abcd-1234", installLocation: "/x" },
                  { name: "two", source: "github", repo: "acme/market", lastUpdated: "2026-01-02T00:00:00.000Z" },
                  { nothing: true },
                ]
              : { installed: [{ id: "a@one", scope: "managed", enabled: true, hasUserConfig: true, installPath: "/secret/path", errors: ["no\u001b[31m file", "API_TOKEN=abcd-1234 refused"] }, {}], available: [{ name: "no id" }] },
          }),
      },
    });
    const list = await s.plugins.list(s.harness);
    expect(list.marketplaces).toMatchObject([
      { name: "one", source: "https://•••@git.example.invalid/m.git?token=•••" },
      { name: "two", source: "acme/market", updatedAt: Date.UTC(2026, 0, 2) },
    ]);
    expect(list.installed).toEqual([{ id: "a@one", name: "a", marketplace: "one", version: null, scope: "managed", enabled: true, error: "no file\nAPI_TOKEN=••• refused", actions: [] }]);
    expect(list.available).toEqual([]);
    expect(JSON.stringify(list)).not.toMatch(/1234|secret/);
  });
});

describe("what a change says it will write on the account", () => {
  const ID = `notes@${MARKET}`;
  const INSTALLED = "plugins/installed_plugins.json";
  const KNOWN = "plugins/known_marketplaces.json";
  /** The options of the account write `work` makes, which is then not made. */
  async function written(work: (p: Plugins, s: Env) => Promise<unknown>): Promise<{ opts: AccountWriteOptions; cwd: string }> {
    const s = setup();
    let opts: AccountWriteOptions | undefined;
    const accountWrite = Object.assign(async () => Promise.reject(new Error("not here")), {
      check: async () => {},
      withCopy: async (_id: string, _fn: unknown, o?: AccountWriteOptions) => {
        opts = o;
        throw new Error("stop");
      },
    }) as unknown as AccountWrite;
    const plugins = makePlugins({
      ...noDeps(s), accountWrite, cli: makeClaudeCli(),
      context: async () => ({ harnessId: s.asked.harness.id, project: "listed", answeredBy: "live" }) as ExtContext,
      configRead: { resolveRepoRoots: async (folder) => ({ top: folder, main: "/work/main", bare: false }) },
      getTask: async () => ({ id: "t", agent: s.asked.harness.id, workdir: s.cwd, worktreePath: null }) as Task,
    });
    await work(plugins, s).catch(() => {});
    return { opts: opts!, cwd: s.cwd };
  }
  const user = { scope: "user", installPath: "/x/1", version: "1" };
  const of = (projectPath: string) => ({ scope: "project", projectPath, installPath: "/x/2", version: "1" });

  test("an uninstall takes one record: the scope's, and in a repository that repository's", async () => {
    const uninstall = (scope: "user" | "project") => written((p, s) => p.uninstall(scope === "user" ? s.harness : s.task, ID, { scope }));
    const fromUser = (await uninstall("user")).opts.predict![INSTALLED]!;
    expect(fromUser({ version: 2, plugins: { [ID]: [user, of("/work/other")] } })).toEqual({ version: 2, plugins: { [ID]: [of("/work/other")] } });
    expect(fromUser({ version: 2, plugins: { [ID]: [user] } })).toEqual({ version: 2, plugins: {} });
    expect(fromUser({ version: 2, plugins: {} })).toBeNull();
    const { opts, cwd } = await uninstall("project");
    const fromRepository = opts.predict![INSTALLED]!;
    expect(fromRepository({ plugins: { [ID]: [user, of("/work/other"), of(cwd), of("/work/main")] } })).toEqual({ plugins: { [ID]: [user, of("/work/other"), of("/work/main")] } });
    expect(fromRepository({ plugins: { [ID]: [of("/work/other"), of("/work/main")] } })).toEqual({ plugins: { [ID]: [of("/work/other")] } });
    expect(fromRepository({ plugins: { [ID]: [of("/work/other")] } })).toBeNull();
    expect(opts.predict!["settings.json"]).toBeUndefined();
    // What plugins keep for themselves is nobody's change.
    expect(opts.touched).toEqual([INSTALLED, "plugins/cache", `${INSTALLED}:plugins.${ID}`]);
  });

  test("an install in a repository writes that repository's record, beside the others", async () => {
    const { opts, cwd } = await written((p, s) => p.install(s.task, { plugin: ID, scope: "project" }));
    expect(opts.predict![INSTALLED]!({ plugins: { [ID]: [user, of("/work/other"), of(cwd)] } }))
      .toEqual({ plugins: { [ID]: [user, of("/work/other"), { scope: "project", projectPath: cwd, predicted: true }] } });
  });

  test("a marketplace removed takes its record, and the records of its plugins in every scope", async () => {
    const { opts } = await written((p, s) => p.removeMarketplace(s.harness, MARKET));
    const left = { "other@elsewhere": [user] };
    expect(opts.predict![INSTALLED]!({ version: 2, plugins: { [ID]: [user, of("/work/other")], ...left } })).toEqual({ version: 2, plugins: left });
    expect(opts.predict![KNOWN]!({ [MARKET]: { installLocation: "/x" }, elsewhere: {} })).toEqual({ elsewhere: {} });
  });
});

/** The deps of a second `makePlugins` on the same account, with another task folder. */
function noDeps(s: Env): Omit<PluginsDeps, "cli"> {
  return {
    accountWrite: accountWriteOf(() => Promise.reject(new Error("not here"))),
    lockAccount: () => Promise.reject(new Error("not here")),
    afterChange: () => Promise.reject(new Error("not here")),
    census: { scheduleRefresh: () => {} },
    sessions: { live: () => [] },
    configRead: { resolveRepoRoots: async () => "outside" as const },
    getTask: async (id) => ({ id, workdir: s.cwd, worktreePath: path.join(s.cwd, "sub") }) as Task,
    getHarness: async () => s.asked.harness,
    isTrusted: async () => true,
    context: async () => ({ harnessId: s.asked.harness.id, project: "listed" }) as ExtContext,
  };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("install and update that run a command (F23)", () => {
  test("the command comes back with its hash and nothing ran; that hash installs it; -y is never passed", async () => {
    const s = setup();
    await addMarket(s);
    const ask = (await rejectionOf(s.plugins.install(s.harness, { plugin: `built@${MARKET}`, scope: "user" }))) as Error & { extra: { command: string; hash: string } };
    const { command, hash } = ask.extra;
    expect(ask).toMatchObject({ code: "ext-confirm-command", status: 409 });
    expect(command).toBe('echo "$PWD/plugins/built"');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(ask.message).toContain(`built@${MARKET} is installed by running a command`);
    expect(ask.message).not.toContain("not the one you confirmed");
    expect(await installed(s)).toEqual([]);
    // A refusal changed nothing: no mirror, no other session, no duplicate check.
    expect(s.events.filter((e) => (e as string[])[0] === "afterChange")).toHaveLength(1);

    expect(await s.plugins.install(s.harness, { plugin: `built@${MARKET}`, scope: "user", acceptCommand: hash })).toMatchObject({ ok: true, id: `built@${MARKET}` });
    expect(s.argvs()).toContainEqual(["plugin", "install", `built@${MARKET}`, "--scope", "user", "--json", "--accept-command", hash]);
    expect(await installed(s)).toMatchObject([{ id: `built@${MARKET}` }]);
    await s.plugins.uninstall(s.harness, `built@${MARKET}`, { scope: "user" });
    expect(s.argvs().flat().filter((a) => a === "-y" || a === "--yes")).toEqual([]);
  }, 30_000);

  test("a command that changed since it was confirmed is shown again with its new hash, for an update too", async () => {
    const market = ownMarket(() => {});
    const s = setup();
    await addMarket(s, market.folder);
    const asked = async (p: Promise<unknown>) => (await rejectionOf(p)) as { code: string; message: string; extra: { command: string; hash: string } };
    const old = await asked(s.plugins.install(s.harness, { plugin: `built@${MARKET}`, scope: "user" }));
    market.edit((plugins) => (plugins.find((p) => p.name === "built")!.source = { source: "command", command: 'echo "$PWD/plugins/built"; true' }));
    const again = await asked(s.plugins.install(s.harness, { plugin: `built@${MARKET}`, scope: "user", acceptCommand: old.extra.hash }));
    expect(again).toMatchObject({ code: "ext-confirm-command", extra: { command: 'echo "$PWD/plugins/built"; true' } });
    expect(again.message).toContain("not the one you confirmed");
    expect(again.extra.hash).not.toBe(old.extra.hash);
    await s.plugins.install(s.harness, { plugin: `built@${MARKET}`, scope: "user", acceptCommand: again.extra.hash });

    market.edit((plugins) => (plugins.find((p) => p.name === "built")!.source = { source: "command", command: 'echo "$PWD/plugins/built"; echo "$PWD/plugins/notes"' }));
    const update = await asked(s.plugins.update(s.harness, `built@${MARKET}`, { scope: "user" }));
    expect(update.code).toBe("ext-confirm-command");
    await s.plugins.update(s.harness, `built@${MARKET}`, { scope: "user", acceptCommand: update.extra.hash });
    expect(s.argvs().at(-1)).toEqual(["plugin", "update", `built@${MARKET}`, "--scope", "user", "--json", "--accept-command", update.extra.hash]);
  }, 30_000);

  test("the helper command of a plugin's archive is asked about the same way", async () => {
    const market = ownMarket((plugins) => plugins.push({ name: "packed", source: { source: "archive", url: "https://archive.example.invalid/p.zip" }, headersHelper: "print-headers" }));
    const s = setup();
    await addMarket(s, market.folder);
    const ask = await rejectionOf(s.plugins.install(s.harness, { plugin: `packed@${MARKET}`, scope: "user" }));
    expect(ask).toMatchObject({ code: "ext-confirm-command", extra: { command: "print-headers" } });
    expect((ask as Error).message).toContain("downloaded with the help of a command");
  }, 20_000);

  const hash = "a".repeat(64);
  const good = { failureCode: "command_source_refused", shownCommand: { kind: "command_source", pluginId: "a@m", command: "run me", sha256: hash } };
  const cases: [string, object, string | undefined][] = [
    ["another failureCode", { ...good, failureCode: "folder_review" }, undefined],
    ["a kind of the other failureCode", { ...good, shownCommand: { ...good.shownCommand, kind: "entry_helper" } }, undefined],
    ["no command", { ...good, shownCommand: { ...good.shownCommand, command: undefined } }, undefined],
    ["a hash that is none", { ...good, shownCommand: { ...good.shownCommand, sha256: "-y" } }, undefined],
    ["no shownCommand", { failureCode: good.failureCode }, undefined],
    ["the hash that was just accepted", good, hash],
  ];
  test("an answer with any other shape is a failure with Claude's message", async () => {
    const control = setup({ cli: { run: async () => refused(good) } });
    expect(await rejectionOf(control.plugins.install(control.harness, { plugin: "a@m", scope: "user" }))).toMatchObject({ code: "ext-confirm-command", extra: { command: "run me", hash } });
    for (const [name, json, acceptCommand] of cases) {
      const s = setup({ cli: { run: async () => refused(json) } });
      const err = await rejectionOf(s.plugins.install(s.harness, { plugin: "a@m", scope: "user", acceptCommand }));
      expect({ name, code: (err as { code: string }).code, message: (err as Error).message }).toEqual({ name, code: "ext-claude-failed", message: "Claude's own words" });
    }
    // The same hash in capitals is the same command (review 9, S22).
    const loud = setup({ cli: { run: async () => refused({ ...good, shownCommand: { ...good.shownCommand, sha256: hash.toUpperCase() } }) } });
    expect(await rejectionOf(loud.plugins.install(loud.harness, { plugin: "a@m", scope: "user", acceptCommand: hash }))).toMatchObject({ code: "ext-claude-failed" });
    // Only an install and an update take a confirmation, so nothing else may ask for one.
    expect(await rejectionOf(control.plugins.enable(control.harness, "a@m", { scope: "user" }))).toMatchObject({ code: "ext-claude-failed" });
    expect(await rejectionOf(control.plugins.enable(control.harness, "a@m", { scope: "user", acceptCommand: hash }))).toMatchObject({ code: "invalid" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a change", () => {
  test("runs on the first account of a stack under its lock, then the mirror, the sessions, and the duplicate check of every account", async () => {
    const s = setup({ backup: true });
    expect(await s.plugins.addMarketplace(s.task, { source: STUB_MARKETPLACE, scope: "user" })).toEqual({ ok: true, waiting: 2, held: true, name: MARKET });
    const [asked, first] = [s.asked.harness.id, s.first.harness.id];
    expect(s.events).toEqual([
      ["lock", asked],
      ["claude", first, "plugin marketplace add"],
      ["mirrored"],
      ["afterChange", asked, { kind: "config" }, s.task.task],
      ["census", asked],
      ["census", first],
    ]);
    // A question is about the account that was asked.
    await s.plugins.list(s.harness);
    expect(s.argvs(s.asked.dir)).toHaveLength(2);
    expect(s.argvs()).toHaveLength(1);
  }, 20_000);

  test("every one goes through the lock and then the sessions, and names the scope it was given", async () => {
    const s = setup({ cli: { run: async (_h, a) => ran({ json: a.args[1] === "configure" ? { schema: { region: { type: "string" } }, inputs: {}, configured: [] } : {} }) } });
    const at = { scope: "local" as const };
    const all: [() => Promise<unknown>, string][] = [
      [() => s.plugins.install(s.task, { plugin: "a@m", ...at }), "plugin install a@m"],
      [() => s.plugins.update(s.task, "a@m", at), "plugin update a@m"],
      [() => s.plugins.enable(s.task, "a@m", at), "plugin enable a@m"],
      [() => s.plugins.disable(s.task, "a@m", at), "plugin disable a@m"],
      [() => s.plugins.uninstall(s.task, "a@m", at), "plugin uninstall a@m"],
      [() => s.plugins.setOptions(s.task, "a@m", { values: { region: "north" } }), "plugin configure a@m"],
      [() => s.plugins.addMarketplace(s.task, { source: "acme/market", ...at }), "plugin marketplace add"],
      [() => s.plugins.removeMarketplace(s.task, "m"), "plugin marketplace remove"],
      [() => s.plugins.updateMarketplace(s.task, "m"), "plugin marketplace update"],
    ];
    for (const [run, command] of all) {
      s.events.length = 0;
      expect(await run()).toMatchObject({ ok: true, waiting: 2, held: true });
      const kinds = (s.events as string[][]).map((e) => e[0]);
      expect(kinds.filter((k) => k !== "claude")).toEqual(["lock", "mirrored", "afterChange", "census"]);
      expect(s.events).toContainEqual(["claude", s.asked.harness.id, command]);
      expect(kinds.lastIndexOf("claude")).toBeLessThan(kinds.indexOf("mirrored"));
    }
  });

  test("update, enable, disable and uninstall in the scope the plugin is installed in; another scope is Claude's refusal", async () => {
    const s = setup();
    await addMarket(s);
    await s.plugins.install(s.task, { plugin: `notes@${MARKET}`, scope: "local" });
    const before = s.events.length;
    expect(await rejectionOf(s.plugins.disable(s.task, `notes@${MARKET}`, { scope: "user" }))).toMatchObject({ code: "ext-claude-failed", message: `Plugin "notes@${MARKET}" is not installed` });
    expect((s.events.slice(before) as string[][]).map((e) => e[0])).toEqual(["lock", "claude"]);
    for (const act of ["update", "disable"] as const) await s.plugins[act](s.task, `notes@${MARKET}`, { scope: "local" });
    expect(await installed(s, s.task)).toMatchObject([{ scope: "local", enabled: false, actions: ["enable", "update", "uninstall"] }]);
    await s.plugins.enable(s.task, `notes@${MARKET}`, { scope: "local" });
    expect(await installed(s, s.task)).toMatchObject([{ scope: "local", enabled: true }]);
    await s.plugins.uninstall(s.task, `notes@${MARKET}`, { scope: "local" });
    expect(await installed(s, s.task)).toEqual([]);
  }, 40_000);

  test("a session that cannot be told does not turn a stored change into a failure", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const s = setup({ afterChange: () => Promise.reject(new Error("gone")) });
      expect(await addMarket(s)).toEqual({ ok: true, name: MARKET, waiting: 1, held: false });
      expect(s.events.at(-1)).toEqual(["census", s.asked.harness.id]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  }, 20_000);

  test("a repository's scope is refused where there is no trusted repository, and claude does not start", async () => {
    const install = { plugin: "a@m", scope: "project" as const };
    const cases: [Setup, string][] = [
      [{ project: "not-started" }, "invalid"],
      [{ project: "multi-repository" }, "invalid"],
      [{ project: "untrusted" }, "ext-not-trusted"],
      [{ trusted: false }, "ext-not-trusted"],
    ];
    for (const [o, code] of cases) {
      const s = setup(o);
      expect(await rejectionOf(s.plugins.install(s.task, install))).toMatchObject({ code });
      expect(s.argvs()).toEqual([]);
      // "All my projects" needs none of that, and runs in the neutral folder.
      await s.plugins.addMarketplace(s.task, { source: STUB_MARKETPLACE, scope: "user" });
      expect(readStubCommands(s.first.dir)[0]!.cwd).toBe(realpathSync(extProbeCwd()));
    }
    const s = setup();
    expect(await rejectionOf(s.plugins.install(s.harness, install))).toMatchObject({ code: "invalid" });
    expect(s.argvs()).toEqual([]);
  }, 30_000);

  test("what would reach claude as an option, and what a built-in plugin cannot do, is refused before anything runs", async () => {
    const s = setup();
    const user = { scope: "user" as const };
    const calls = [
      () => s.plugins.install(s.harness, { plugin: "--yes", ...user }),
      () => s.plugins.install(s.harness, { plugin: " ", ...user }),
      () => s.plugins.install(s.harness, { plugin: "a@m", ...user, acceptCommand: "-y" }),
      () => s.plugins.install(s.harness, { plugin: "a@m", scope: "managed" as "user" }),
      () => s.plugins.install(s.harness, { plugin: "a@builtin", ...user }),
      () => s.plugins.update(s.harness, "a@builtin", user),
      () => s.plugins.uninstall(s.harness, "a@builtin", user),
      () => s.plugins.details(s.harness, "-h"),
      () => s.plugins.options(s.harness, "a\u0000b"),
      () => s.plugins.removeMarketplace(s.harness, "--all"),
      () => s.plugins.addMarketplace(s.harness, { source: "--scope=project", ...user }),
      () => s.plugins.addMarketplace(s.harness, { source: "../market", ...user }),
    ];
    for (const call of calls) expect(await rejectionOf(call())).toMatchObject({ code: "invalid" });
    expect(s.events).toEqual([]);
  });

  test("a built-in plugin is switched like any other", async () => {
    const s = setup({ cli: { run: async () => ran({ json: {} }) } });
    expect(await s.plugins.disable(s.harness, "a@builtin", { scope: "user" })).toMatchObject({ ok: true });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("marketplaces", () => {
  test("add, update and remove; a refused address is Claude's message", async () => {
    const s = setup();
    expect(await addMarket(s)).toMatchObject({ name: MARKET });
    await s.plugins.updateMarketplace(s.harness, MARKET);
    await s.plugins.removeMarketplace(s.harness, MARKET);
    expect((await s.plugins.list(s.harness)).marketplaces).toEqual([]);
    expect(await rejectionOf(addMarket(s, "acme/nowhere"))).toMatchObject({ code: "ext-claude-failed", message: expect.stringContaining("could not reach acme/nowhere") });
    expect(await rejectionOf(s.plugins.updateMarketplace(s.harness, MARKET))).toMatchObject({ code: "ext-claude-failed", message: expect.stringContaining("not found") });
  }, 30_000);

  test("one that was added for a repository leaves its settings when it is removed from a task there", async () => {
    for (const [scope, file] of [["project", "settings.json"], ["local", "settings.local.json"]] as const) {
      const s = setup();
      const declared = () => Object.keys(JSON.parse(readFileSync(path.join(s.cwd, ".claude", file), "utf8")).extraKnownMarketplaces);
      await s.plugins.addMarketplace(s.task, { source: STUB_MARKETPLACE, scope });
      expect(declared()).toEqual([MARKET]);
      expect((await s.plugins.removeMarketplace(s.task, MARKET)).note).toBeUndefined();
      expect(declared()).toEqual([]);
    }
    // Not in a folder nobody trusted.
    const s = setup({ trusted: false });
    await s.plugins.addMarketplace(s.task, { source: STUB_MARKETPLACE, scope: "user" });
    expect((await s.plugins.removeMarketplace(s.task, MARKET)).note).toContain("still does");
    expect(readStubCommands(s.first.dir).at(-1)!.cwd).toBe(realpathSync(extProbeCwd()));
  }, 30_000);

  test("an address with a credential in it never becomes an argument; the ones without pass as they are", async () => {
    const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`.slice(0, 40);
    const seen: string[] = [];
    const s = setup({ cli: { run: async (_h, a) => (seen.push(a.args[3]!), ran({ json: {} })) } });
    const withSecret = [
      "https://user:pass@git.example.invalid/m.git",
      "https://tok-1234@git.example.invalid/m.git",
      "ssh://git:pass@git.example.invalid/m.git",
      "user:pass@git.example.invalid/m.git",
      "https://git.example.invalid/m.json?access=1&private_token=abcd",
      "https://git.example.invalid/m.json?sig=abcd",
      // A password with a character an address would have to encode, and a token where no rule of names finds it (review 9, S4).
      "https://user:pa/ss@git.example.invalid/m.git",
      "https://user:pa?ss@git.example.invalid/m.git",
      "git+https://user:pass@git.example.invalid/m.git",
      `ssh://git@git.example.invalid/${TOKEN}/m.git`,
      `ssh://git@git.example.invalid/m.git#private_token=${TOKEN}`,
      `ssh://git@git.example.invalid/m.git?code=${TOKEN}`,
      `https://git.example.invalid/${TOKEN}/m.git`,
    ];
    for (const source of withSecret) {
      const err = await rejectionOf(addMarket(s, source));
      expect([source, (err as Error).constructor.name, (err as { code?: string }).code]).toEqual([source, "ExtError", "invalid"]);
      expect((err as Error).message).not.toMatch(/pass@|tok-1234|abcd|pa[/?]|ss@/);
      expect((err as Error).message).not.toContain(TOKEN);
    }
    expect(seen).toEqual([]);
    const without = [
      "acme/market",
      "https://git.example.invalid/m.git#release-1",
      "https://git.example.invalid/m.json?raw=1&author=me",
      "git@git.example.invalid:acme/m.git",
      "ssh://git@git.example.invalid/acme/m.git",
      "/Users/a@b/my market",
    ];
    for (const source of without) await addMarket(s, source);
    await addMarket(s, "~/market");
    expect(seen).toEqual([...without, path.join(homedir(), "market")]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("options", () => {
  const SECRET = "hunter"; // one short plain word: what the general redaction leaves in a message
  const REPORTS = `reports@${MARKET}`;
  async function withReports(): Promise<Env> {
    const s = setup();
    await addMarket(s);
    await s.plugins.install(s.harness, { plugin: REPORTS, scope: "user" });
    return s;
  }

  test("values go in on stdin; a sensitive one comes back in no answer and is in no argument", async () => {
    const s = await withReports();
    const region = { key: "region", label: "Region", description: "Where the reports are kept", type: "string", required: true, sensitive: false };
    const token = { key: "apiToken", label: "API token", description: "Used to read the reports", type: "string", required: false, sensitive: true };
    expect(await s.plugins.options(s.harness, REPORTS)).toEqual({ id: REPORTS, options: [{ ...region, configured: false }, { ...token, configured: false }] } as never);
    const saved = await s.plugins.setOptions(s.harness, REPORTS, { values: { region: "north", apiToken: SECRET } });
    const after = await s.plugins.options(s.harness, REPORTS);
    expect(after).toEqual({ id: REPORTS, options: [{ ...region, configured: true, value: "north" }, { ...token, configured: true }] } as never);
    expect(JSON.stringify([saved, after, s.argvs()])).not.toContain(SECRET);
    const save = readStubCommands(s.first.dir).find((c) => c.argv.includes("--values-stdin"))!;
    expect(save).toMatchObject({ argv: ["plugin", "configure", REPORTS, "--values-stdin", "--json"], stdin: true });
    // One that is left out keeps its value.
    await s.plugins.setOptions(s.harness, REPORTS, { values: { region: "south" } });
    expect((await s.plugins.options(s.harness, REPORTS)).options).toMatchObject([{ value: "south" }, { configured: true }]);
  }, 40_000);

  const mirror = (from: string, to: string): void => {
    for (const part of ["plugins", "settings.json"]) cpSync(path.join(from, part), path.join(to, part), { recursive: true });
  };
  /** A backup account of a stack that has the plugin through the mirror. */
  async function stacked(o: Setup = {}): Promise<Env> {
    const s = setup({ backup: true, mirror, ...o });
    await addMarket(s);
    await s.plugins.install(s.harness, { plugin: REPORTS, scope: "user" });
    s.events.length = 0;
    return s;
  }
  const saves = (dir: string) => readStubCommands(dir).filter((c) => c.argv.includes("--values-stdin"));
  const stateOf = async (s: Env) => (await s.plugins.options(s.harness, REPORTS)).options.map((o) => [o.key, o.configured, o.value]);

  test("in a stack a sensitive value is saved on every account, after the mirror and before any session is told", async () => {
    const sent: [string, unknown][] = [];
    const real = makeClaudeCli();
    const s = await stacked({ cli: { run: (h, a) => (a.stdin !== undefined && sent.push([h.id, JSON.parse(a.stdin)]), real.run(h, a)) } });
    const [asked, first] = [s.asked.harness.id, s.first.harness.id];
    const saved = await s.plugins.setOptions(s.harness, REPORTS, { values: { region: "north", apiToken: "tok-abcd-1234" } });
    expect(saved).toEqual({ ok: true, waiting: 2, held: true });
    expect(sent).toEqual([[first, { region: "north", apiToken: "tok-abcd-1234" }], [asked, { apiToken: "tok-abcd-1234" }]]);
    // Each is looked at before anything changes, and the other account once more right before its secret is saved.
    expect((s.events as string[][]).map((e) => e.slice(0, 2).join(" "))).toEqual([
      `claude ${first}`, `claude ${asked}`, `lock ${asked}`, `claude ${first}`, "mirrored", `lock-other ${asked}`, `claude ${asked}`, `claude ${asked}`, `afterChange ${asked}`, `census ${asked}`, `census ${first}`,
    ]);
    // The account that was asked says what it has itself.
    expect(await stateOf(s)).toEqual([["region", true, "north"], ["apiToken", true, undefined]]);
    // Nothing secret: the mirror carries it. Clearing a secret is for every account again.
    await s.plugins.setOptions(s.harness, REPORTS, { values: { region: "south" } });
    expect(saves(s.asked.dir)).toHaveLength(1);
    await agreed(() => s.plugins.setOptions(s.harness, REPORTS, { values: { apiToken: "" } }));
    expect(sent.slice(-2)).toEqual([[first, { apiToken: "" }], [asked, { apiToken: "" }]]);
  }, 40_000);

  test("an account that does not take it is named, the others still get it, and the secret is in no argument, log or answer", async () => {
    const logged = (["log", "warn", "error", "info", "debug"] as const).map((m) => spyOn(console, m).mockImplementation(() => {}));
    try {
      const members: string[] = [];
      const s = await stacked({ members });
      members.push(s.first.harness.id, "gone", s.asked.harness.id);
      for (const apiToken of ["tok-abcd-1234", SECRET]) {
        seedStubExt(s.asked.dir, {});
        const answer = await s.plugins.setOptions(s.harness, REPORTS, { values: { apiToken } });
        expect(answer.notSaved).toEqual([{ harnessId: "gone", label: "gone", message: "That account no longer exists." }]);
        expect(await stateOf(s)).toContainEqual(["apiToken", true, undefined]);

        seedStubExt(s.asked.dir, { knobs: { cliFail: { [`plugin configure ${REPORTS} --values-stdin`]: `the keychain is locked for ${apiToken}` } } });
        const failed = await s.plugins.setOptions(s.harness, REPORTS, { values: { apiToken } });
        expect(failed).toMatchObject({ ok: true, waiting: 2 });
        expect(failed.notSaved).toHaveLength(2);
        expect(failed.notSaved![1]).toMatchObject({ harnessId: s.asked.harness.id, label: "asked" });
        expect(failed.notSaved![1]!.message).toContain(apiToken === SECRET ? "repeats a secret" : "the keychain is locked for •••");
        // The truth about this account, not about the first one.
        expect(await stateOf(s)).toContainEqual(["apiToken", false, undefined]);
        const all = JSON.stringify([answer, failed, readStubCommands(s.asked.dir), readStubCommands(s.first.dir), logged.map((l) => l.mock.calls)]);
        expect(all).not.toContain(apiToken);
      }
      expect(saves(s.first.dir)).toHaveLength(4);
    } finally {
      for (const l of logged) l.mockRestore();
    }
  }, 40_000);

  test("when the first account refuses, no other one is asked", async () => {
    const s = await stacked();
    seedStubExt(s.first.dir, { knobs: { cliFail: { [`plugin configure ${REPORTS} --values-stdin`]: "no" } } });
    expect(await rejectionOf(s.plugins.setOptions(s.harness, REPORTS, { values: { apiToken: SECRET } }))).toMatchObject({ code: "ext-claude-failed" });
    expect(saves(s.first.dir)).toHaveLength(1);
    expect(saves(s.asked.dir)).toEqual([]);
  }, 30_000);

  test("a failed save repeats no sensitive value, whatever it looks like", async () => {
    const s = await withReports();
    const read = (message: string) => {
      const real = makeClaudeCli();
      return makePlugins({
        ...noDeps(s),
        cli: {
          run: async (h, a) => {
            if (!a.args.includes("--values-stdin")) return real.run(h, a);
            seedStubExt(s.asked.dir, { knobs: { cliFail: { "plugin configure": message } } });
            return real.run(h, a).finally(() => seedStubExt(s.asked.dir, {}));
          },
        },
        accountWrite: accountWriteOf((id, fn) => fn({ writeAccount: id, members: [id], mirrorsSettings: true })),
      });
    };
    const set = (message: string, apiToken: string) => rejectionOf(read(message).setOptions(s.harness, REPORTS, { values: { region: "north", apiToken } }));
    const plain = (await set(`bad value ${SECRET} given`, SECRET)) as Error;
    expect(plain).toMatchObject({ code: "ext-claude-failed" });
    expect(plain.message).not.toContain(SECRET);
    const long = (await set("token tok-abcd-1234 refused", "tok-abcd-1234")) as Error;
    expect(long.message).toBe("token ••• refused");
    expect(await set("the disk is full", SECRET)).toMatchObject({ code: "ext-claude-failed", message: "the disk is full" });
  }, 40_000);

  test("an option the plugin does not have, a mask, several lines and a list are refused, and no message repeats the value", async () => {
    const s = await withReports();
    const before = s.argvs().length;
    const bad: Record<string, PluginOptionValue>[] = [{ apiToken: "•••" }, { apiToken: "val-1\nval-2" }, { apiToken: ["val-1"] }, { apiToken: Number.NaN }, {}];
    for (const values of bad) {
      const err = await rejectionOf(s.plugins.setOptions(s.harness, REPORTS, { values }));
      expect(err).toMatchObject({ code: "invalid" });
      expect((err as Error).message).not.toContain("val-1");
    }
    expect(s.argvs()).toHaveLength(before);
    const unknown = await rejectionOf(s.plugins.setOptions(s.harness, REPORTS, { values: { apiTokn: "val-1", region: "x" } }));
    expect(unknown).toMatchObject({ code: "invalid", message: `${REPORTS} has no option "apiTokn".` });
    expect(s.argvs().filter((a) => a.includes("--values-stdin"))).toEqual([]);
  }, 30_000);

  test("numbers and switches are sent as text and come back typed; a sensitive default is not shown", async () => {
    const sent: (string | undefined)[] = [];
    const schema = {
      count: { type: "number", title: "Count", default: 3 },
      on: { type: "boolean" },
      level: { type: "string", options: ["low", "high"], multiple: true },
      key: { type: "string", sensitive: true, default: "built-in-key" },
    };
    const s = setup({
      cli: {
        run: async (_h, a) => {
          sent.push(a.stdin);
          return ran({ json: a.stdin === undefined ? { schema, inputs: { count: "7", on: "false", level: "low", key: "leaked" }, configured: ["count", "on", "key"] } : {} });
        },
      },
    });
    const { options } = await s.plugins.options(s.harness, "a@m");
    expect(options).toEqual([
      { key: "count", label: "Count", type: "number", required: false, sensitive: false, configured: true, value: 7, default: 3 },
      { key: "on", label: "on", type: "boolean", required: false, sensitive: false, configured: true, value: false },
      { key: "level", label: "level", type: "string", required: false, sensitive: false, configured: false, choices: ["low", "high"] },
      { key: "key", label: "key", type: "string", required: false, sensitive: true, configured: true },
    ]);
    await s.plugins.setOptions(s.harness, "a@m", { values: { count: 5, on: true, level: "low" } });
    expect(JSON.parse(sent.at(-1)!)).toEqual({ count: "5", on: "true", level: "low" });
  });

  test("an install asks for options only when a required one has no value", async () => {
    const install = async (field: object, configured: string[] = []) => {
      const s = setup({ cli: { run: async (_h, a) => ran({ json: a.args[1] === "install" ? { pluginId: "a@m", unsetOptionCount: 1 } : { schema: { x: { type: "string", ...field } }, inputs: {}, configured } }) } });
      return (await s.plugins.install(s.harness, { plugin: "a", scope: "user" })).needsOptions;
    };
    expect(await install({ required: true })).toBe(true);
    expect(await install({})).toBe(false);
    expect(await install({ required: true, default: "x" })).toBe(false);
    expect(await install({ required: true }, ["x"])).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("details", () => {
  test("Claude's text for an installed plugin; for one that is not, what the catalog says; with the source of both", async () => {
    const s = setup();
    await addMarket(s);
    await s.plugins.install(s.harness, { plugin: `notes@${MARKET}`, scope: "user" });
    const notes = await s.plugins.details(s.harness, `notes@${MARKET}`);
    expect(notes).toMatchObject({ id: `notes@${MARKET}`, source: STUB_MARKETPLACE });
    expect(notes.text).toContain("Version: 1.0.0");
    expect(s.argvs().filter((a) => a[1] === "details")).toEqual([["plugin", "details", `notes@${MARKET}`]]);
    // The marketplace's own description is a field of its own, to be quoted as its words, never among what Agetor found.
    expect((await s.plugins.details(s.harness, `tickets@${MARKET}`)) as unknown).toEqual({
      id: `tickets@${MARKET}`,
      text: `tickets@${MARKET}`,
      description: "An HTTP MCP server with the address a connector can have too",
      source: `${STUB_MARKETPLACE} (./plugins/tickets)`,
    });
    // The command an install will run is its source.
    expect((await s.plugins.details(s.harness, `built@${MARKET}`)).source).toBe('echo "$PWD/plugins/built"');
    expect(await s.plugins.details(s.harness, "cc-plugin-verbs@builtin")).toMatchObject({ description: expect.stringContaining("The words beside the spinner"), source: "Built in" });
    expect(await rejectionOf(s.plugins.details(s.harness, `nothing@${MARKET}`))).toMatchObject({ code: "ext-claude-failed", message: expect.stringContaining("not installed") });
  }, 40_000);

  test("a list that cannot be read does not hide the text", async () => {
    const s = setup({ cli: { run: async (_h, a) => (a.args[1] === "details" ? { ok: true, exitCode: 0, message: "the text, cut", text: "the text, whole" } : refused({})) } });
    expect(await s.plugins.details(s.harness, "a@m")).toEqual({ id: "a@m", text: "the text, whole", source: null });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("plugins of other repositories", () => {
  test("are listed apart with their folder, and removing their marketplace passes on what Claude says it uninstalled", async () => {
    const s = setup();
    await addMarket(s);
    await s.plugins.install(s.task, { plugin: `notes@${MARKET}`, scope: "project" });
    // Asked of the account, the repository's install is elsewhere: no action on it works from here.
    const list = await s.plugins.list(s.harness);
    expect(list.installed.filter((r) => r.marketplace !== "builtin")).toEqual([]);
    expect(list.elsewhere).toEqual([{ id: `notes@${MARKET}`, marketplace: MARKET, scope: "project", folder: s.cwd }]);
    // From a task there, it is here.
    expect((await s.plugins.list(s.task)).elsewhere).toEqual([]);
    const removed = await s.plugins.removeMarketplace(s.harness, MARKET);
    expect(removed.note).toContain(`Also uninstalled 1 plugin from this marketplace:\n  notes@${MARKET}`);
    expect((await s.plugins.list(s.harness)).elsewhere).toEqual([]);
  }, 40_000);

  test("Claude's own lines after the first are the note; a removal that took nothing along has none", async () => {
    const answer = (message: string) => {
      const s = setup({ cli: { run: async () => ran({ json: {}, message }) } });
      return s.plugins.removeMarketplace(s.task, "m");
    };
    expect((await answer("Successfully removed marketplace: m")).note).toBeUndefined();
    const said = await answer("Successfully removed marketplace: m\nAlso uninstalled 2 plugins from this marketplace:\n  a@m\n  b@m");
    expect(said.note).toBe("Also uninstalled 2 plugins from this marketplace:\n  a@m\n  b@m");
    // Where Claude breaks its lines is not measured: an answer of one line still passes on what it says it uninstalled.
    const oneLine = await answer("Successfully removed marketplace: m. Also uninstalled 1 plugin from this marketplace: a@m");
    expect(oneLine.note).toBe("Also uninstalled 1 plugin from this marketplace: a@m");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what the copy to the stack's other accounts did (R2-S2)", () => {
  const kept = [{ harnessId: "backup", label: "Backup", kind: "setting" as const, text: "plugin p@m" }];
  const held: CopyOutcome = { copied: false, stacked: true, kept, note: "Saved on First. It was not copied to Backup." };

  test("every change answers it: mirrored, what an account kept of its own, and the sentence", async () => {
    const s = setup({ copy: held, cli: { run: async () => ran({ json: { pluginId: "p@m" }, message: "Successfully removed marketplace: m\nAlso uninstalled 1 plugin from this marketplace:\n  p@m" }) } });
    for (const answer of [
      await s.plugins.enable(s.harness, "p@m", { scope: "user" }),
      await s.plugins.uninstall(s.harness, "p@m", { scope: "user" }),
      await s.plugins.install(s.harness, { plugin: "p@m", scope: "user" }),
      await s.plugins.addMarketplace(s.harness, { source: "/somewhere", scope: "user" }),
      await s.plugins.updateMarketplace(s.harness, "m"),
    ]) expect(answer).toMatchObject({ ok: true, mirrored: false, kept, note: held.note });
    // Claude's own words come first, the copy's sentence after them.
    const removed = await s.plugins.removeMarketplace(s.harness, "m");
    expect(removed.note).toStartWith("Also uninstalled 1 plugin from this marketplace:\n  p@m\n\n");
    expect(removed.note).toEndWith(`\n\n${held.note}`);
    expect(removed.mirrored).toBe(false);
  });

  test("a copy that brought everything says mirrored: true; with no stack, nothing is said", async () => {
    const stacked = setup({ copy: { copied: true, stacked: true, kept: [] }, cli: { run: async () => ran({ json: {} }) } });
    expect(await stacked.plugins.enable(stacked.harness, "p@m", { scope: "user" })).toEqual({ ok: true, waiting: 2, held: true, mirrored: true });
    const alone = setup({ cli: { run: async () => ran({ json: {} }) } });
    expect(await alone.plugins.enable(alone.harness, "p@m", { scope: "user" })).toEqual({ ok: true, waiting: 2, held: true });
  });

  test("a change whose end nobody saw adds the copy's sentence to its error", async () => {
    const s = setup({ copy: held, cli: { run: async () => ({ ok: false, exitCode: -1, message: "Claude Code did not finish within 120 seconds and was stopped. The change may have been made: check before you try again." }) } });
    const err = await rejectionOf(s.plugins.enable(s.harness, "p@m", { scope: "user" }));
    expect((err as Error).message).toContain(`If it was made: ${held.note}`);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a command whose end nobody saw", () => {
  const stopped = { ok: false, exitCode: -1, message: "Claude Code did not finish within 120 seconds and was stopped. The change may have been made: check before you try again." };
  const closed = { ok: false, exitCode: -1, message: "The task was closed before Claude Code had finished, so it was stopped." };
  const tooLong = { ok: false, exitCode: 0, message: "Claude Code printed more than Agetor reads, so its answer is not known." };

  test("is followed up as a change that may have been made, and the answer says so", async () => {
    for (const res of [stopped, closed, tooLong]) {
      const s = setup({ backup: true, cli: { run: async () => res } });
      const err = await rejectionOf(s.plugins.install(s.harness, { plugin: "a@m", scope: "user" }));
      expect(err).toMatchObject({ code: "ext-claude-failed", message: expect.stringContaining("The change may have been made") });
      expect((s.events as string[][]).map((e) => e[0])).toEqual(["lock", "claude", "mirrored", "afterChange", "census", "census"]);
    }
  });

  test("but one that could not start, or that Claude refused, changed nothing and nobody is told", async () => {
    for (const res of [{ ok: false, exitCode: -1, message: "Claude Code could not be started: no such file" }, refused({})]) {
      const s = setup({ cli: { run: async () => res } });
      expect(await rejectionOf(s.plugins.install(s.harness, { plugin: "a@m", scope: "user" }))).toMatchObject({ code: "ext-claude-failed" });
      expect((s.events as string[][]).map((e) => e[0])).toEqual(["lock", "claude"]);
    }
  });

  test("a secret option whose save was not seen to end is not sent to the other accounts", async () => {
    const s = setup({
      backup: true,
      cli: { run: async (_h, a) => (a.stdin === undefined ? ran({ json: { schema: { key: { type: "string", sensitive: true } }, inputs: {}, configured: [] } }) : stopped) },
    });
    expect(await rejectionOf(s.plugins.setOptions(s.harness, "a@m", { values: { key: "tok-abcd-1234" } }))).toMatchObject({ code: "ext-claude-failed" });
    expect((s.events as string[][]).map((e) => e[0])).not.toContain("lock-other");
  });

  test("a secret option whose save was not seen to end says which accounts of the stack did not get it, and how to give it", async () => {
    const schema = ran({ json: { schema: { key: { type: "string", sensitive: true }, plain: { type: "string" } }, inputs: {}, configured: [] } });
    const run: ClaudeCli["run"] = async (_h, a) => (a.stdin === undefined ? schema : stopped);
    const messageOf = async (s: Env, values: Record<string, string>) => ((await rejectionOf(s.plugins.setOptions(s.harness, "a@m", { values }))) as Error).message;
    // `asked` is the backup account here, labelled with its name.
    const stacked = await messageOf(setup({ backup: true, cli: { run } }), { key: "tok-abcd-1234" });
    expect(stacked).toContain("The change may have been made");
    expect(stacked).toContain("The stack's other accounts (asked) were not given the secret values. Save them again to give them these values.");
    expect(stacked).not.toContain("tok-abcd-1234");
    expect(await messageOf(setup({ backup: true, cli: { run } }), { key: "" }))
      .toContain("The stack's other accounts (asked) still have the secret values you cleared. Clear them again to clear them there too.");
    // Nothing secret: the mirror carries it. One account alone: there is no other one.
    expect(await messageOf(setup({ backup: true, cli: { run } }), { plain: "north" })).not.toContain("other accounts");
    expect(await messageOf(setup({ cli: { run } }), { key: "tok-abcd-1234" })).not.toContain("other accounts");
  });

  test("options whose save was not seen to end are followed up as a change that may have been made", async () => {
    const schema = ran({ json: { schema: { key: { type: "string" } }, inputs: {}, configured: [] } });
    for (const res of [stopped, closed, tooLong]) {
      const s = setup({ cli: { run: async (_h, a) => (a.stdin === undefined ? schema : res) } });
      const err = await rejectionOf(s.plugins.setOptions(s.harness, "a@m", { values: { key: "plain" } }));
      expect(err).toMatchObject({ code: "ext-claude-failed", message: expect.stringContaining("The change may have been made") });
      expect((s.events as string[][]).map((e) => e[0])).toEqual(["claude", "lock", "claude", "mirrored", "afterChange", "census"]);
    }
  });

  test("a question whose answer nobody saw changed nothing: it never says a change may have been made, and nobody is told", async () => {
    for (const res of [stopped, closed, tooLong]) {
      const s = setup({ cli: { run: async () => res } });
      for (const asked of [s.plugins.list(s.harness), s.plugins.options(s.harness, "a@m"), s.plugins.details(s.harness, "a@m")]) {
        const err = (await rejectionOf(asked)) as Error & { code?: string };
        expect([err.code, err.message.includes("Nothing was changed; try again."), err.message.includes("may have been made")])
          .toEqual(["ext-claude-failed", true, false]);
      }
      // The save's own read of the options, before anything is locked or saved: nothing follows.
      s.events.length = 0;
      const err = await rejectionOf(s.plugins.setOptions(s.harness, "a@m", { values: { key: "plain" } }));
      expect((err as Error).message).not.toContain("may have been made");
      expect((s.events as string[][]).map((e) => e[0])).toEqual(["claude"]);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("an update", () => {
  test("says when nothing was newer, and then tells no session; a newer version is changed: true", async () => {
    const market = ownMarket(() => {});
    const s = setup();
    await addMarket(s, market.folder);
    await s.plugins.install(s.harness, { plugin: `notes@${MARKET}`, scope: "user" });
    s.events.length = 0;
    expect(await s.plugins.update(s.harness, `notes@${MARKET}`, { scope: "user" })).toEqual({ ok: true, waiting: 0, held: false, changed: false });
    expect((s.events as string[][]).map((e) => e[0])).toEqual(["lock", "claude", "mirrored"]);
    const manifest = path.join(market.folder, "plugins", "notes", ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "2.0.0" }));
    expect(await s.plugins.update(s.harness, `notes@${MARKET}`, { scope: "user" })).toEqual({ ok: true, waiting: 2, held: true, changed: true });
  }, 40_000);

  test("the answer of claude 2.1.352 when nothing was newer, already_up_to_date, changes nothing too", async () => {
    const s = setup({ cli: { run: async () => ran({ json: { updateOutcome: "already_up_to_date" } }) } });
    expect(await s.plugins.update(s.harness, "a@m", { scope: "user" })).toEqual({ ok: true, waiting: 0, held: false, changed: false });
    expect((s.events as string[][]).map((e) => e[0])).toEqual(["lock", "claude", "mirrored"]);
  });

  test("an answer that does not say leaves it unknown", async () => {
    const s = setup({ cli: { run: async () => ran({ json: { updateOutcome: "something new" } }) } });
    expect(await s.plugins.update(s.harness, "a@m", { scope: "user" })).toEqual({ ok: true, waiting: 2, held: true });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("clearing options", () => {
  const REPORTS = `reports@${MARKET}`;
  const SECRET = "tok-abcd-1234";

  test("clear takes a saved value away, a secret one too, on every account; a required one cleared is named in the answer", async () => {
    const sent: [string, unknown][] = [];
    const real = makeClaudeCli();
    const mirror = (from: string, to: string): void => {
      for (const part of ["plugins", "settings.json"]) cpSync(path.join(from, part), path.join(to, part), { recursive: true });
    };
    const s = setup({ backup: true, mirror, cli: { run: (h, a) => (a.stdin !== undefined && sent.push([h.id, JSON.parse(a.stdin)]), real.run(h, a)) } });
    await addMarket(s);
    await s.plugins.install(s.harness, { plugin: REPORTS, scope: "user" });
    await s.plugins.setOptions(s.harness, REPORTS, { values: { region: "north", apiToken: SECRET } });
    sent.length = 0;
    const [asked, first] = [s.asked.harness.id, s.first.harness.id];
    const done = await agreed(() => s.plugins.setOptions(s.harness, REPORTS, { values: {}, clear: ["apiToken", "region"] }));
    expect(sent).toEqual([[first, { apiToken: "", region: "" }], [asked, { apiToken: "" }]]);
    expect(done).toEqual({ ok: true, waiting: 2, held: true, note: `${REPORTS} needs "Region" to work. Set it again before you use it.` });
    expect(JSON.stringify(done)).not.toContain(SECRET);
    // Without values at all.
    expect(await s.plugins.setOptions(s.harness, REPORTS, { clear: ["apiToken"] } as never)).toMatchObject({ ok: true });
  }, 40_000);

  test("an option both set and cleared, one the plugin does not have, and a clear that is no list are refused before anything is saved", async () => {
    const s = setup({ cli: { run: async (_h, a) => ran({ json: a.stdin === undefined ? { schema: { region: { type: "string" }, key: { type: "string" } }, inputs: {}, configured: [] } : {} }) } });
    const cases: [object, string][] = [
      [{ values: { region: "x" }, clear: ["region"] }, 'An option cannot be set and cleared at once: "region".'],
      [{ values: {}, clear: ["nope"] }, 'a@m has no option "nope".'],
      [{ values: {}, clear: "region" }, "clear must be a list of option names."],
      [{ values: {}, clear: [3] }, "clear must be a list of option names."],
      [{ values: {}, clear: [] }, "There is no option to change."],
    ];
    for (const [body, message] of cases) expect(await rejectionOf(s.plugins.setOptions(s.harness, "a@m", body as never))).toMatchObject({ code: "invalid", message });
    expect(s.events.filter((e) => (e as string[])[0] === "claude" && JSON.stringify(e).includes("configure")).length).toBeLessThanOrEqual(1);
  });
});
