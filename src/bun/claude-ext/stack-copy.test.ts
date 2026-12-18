/**
 * The stack gate and the copy after a change made through the extensions manager, with the real mirror, the real stacks and the
 * Claude stub (docs/architecture/claude-extensions.md). In each case the backup holds its own value of the key the change creates
 * or takes away: the question is asked on the first account's files as the change leaves them, and what a backup kept is said.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtChangeResult, ExtContext, StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { claudeStubPath, STUB_MARKETPLACE } from "../fixtures/claude/index.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-stack-copy-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { assertReplacements, makeAccountWrite, withAcceptedReplacements } = await import("./account-write.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { makePlugins } = await import("./plugins.ts");
const { makeClaudeCli } = await import("./claude-cli.ts");
const { ExtError } = await import("./types.ts");
const { withAccountConfigLock } = await import("../harness-mirror.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { harnesses } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");

const restoreHarnesses = snapshotHarnessState();
afterAll(() => {
  restoreHarnesses();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const WIN = process.platform === "win32";
const PLUGIN = "notes@fixture-market";
const MARKET = "fixture-market";

type Json = Record<string, unknown>;
const read = (file: string): Json => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : {});
const write = (file: string, doc: Json) => writeFileSync(file, JSON.stringify(doc));

interface Account {
  id: string;
  dir: string;
  settings: string;
  claudeJson: string;
}

let n = 0;
function account(name: string): Account {
  const id = `${name}-${++n}`;
  const dir = path.join(ROOT, id);
  mkdirSync(dir, { recursive: true });
  harnesses.insert({ id, kind: "claude-code", label: id, home: dir, env: {} });
  return { id, dir, settings: path.join(dir, "settings.json"), claudeJson: path.join(dir, ".claude.json") };
}

const stack = (first: Account, ...backups: Account[]) =>
  harnessStacks.create({ label: `stack-${first.id}`, kind: "claude-code", members: [first.id, ...backups.map((b) => b.id)], mirrorMode: "full" });

/** The plugins of the manager, as `index.ts` builds them, on the real account write. */
function pluginsAsked(asked: string) {
  return makePlugins({
    cli: makeClaudeCli(),
    accountWrite: makeAccountWrite(),
    lockAccount: withAccountConfigLock,
    afterChange: async () => ({ waiting: 0, held: false }),
    census: { scheduleRefresh: () => {} },
    sessions: { live: () => [] },
    configRead: { resolveRepoRoots: async (folder) => ({ top: folder, main: folder, bare: false }) },
    getTask: async () => null,
    getHarness: async (id) => harnesses.getByIdOrKind(id) as Harness | null,
    isTrusted: async () => true,
    context: async () => ({ harnessId: asked, project: "account", answeredBy: "files" }) as ExtContext,
  });
}

/** The first account with the fixture marketplace, and `notes` installed when asked: made before the stack, so nothing is copied yet. */
async function withMarketplace(first: Account, o: { installed?: boolean } = {}): Promise<void> {
  const plugins = pluginsAsked(first.id);
  await plugins.addMarketplace({ harness: first.id }, { source: STUB_MARKETPLACE, scope: "user" });
  if (o.installed) await plugins.install({ harness: first.id }, { plugin: PLUGIN, scope: "user" });
}

async function refusal(work: Promise<unknown>): Promise<InstanceType<typeof ExtError>> {
  try {
    await work;
  } catch (e) {
    if (e instanceof ExtError) return e;
    throw e;
  }
  throw new Error("expected a refusal, and the change was made");
}

const listed = (e: InstanceType<typeof ExtError>) => (e.extra as { replaces: StackReplacement[] }).replaces.map((r) => [r.harnessId, r.text]);
const accept = (e: InstanceType<typeof ExtError>) => (e.extra as { accept: string }).accept;

/** The copy's warnings are not what these tests look at. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    warn.mockRestore();
  }
}

describe.skipIf(WIN)("a plugin change on a stack, with the backup's own value of its key", () => {
  test("switching a plugin on asks before the backup's own switch is replaced; accepted, every account has it", async () => {
    const [first, backup] = [account("on-first"), account("on-backup")];
    await withMarketplace(first, { installed: true });
    // Installed and on by default, with no switch of its own on the first account.
    write(first.settings, { ...read(first.settings), enabledPlugins: {} });
    write(backup.settings, { enabledPlugins: { [PLUGIN]: false } });
    await stack(first, backup);
    const plugins = pluginsAsked(backup.id);
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => plugins.enable({ harness: backup.id }, PLUGIN, { scope: "user" }))));
    expect(asked.code).toBe("ext-stack-replaces");
    expect(listed(asked)).toContainEqual([backup.id, `plugin ${PLUGIN}`]);
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: false });
    expect(read(first.settings).enabledPlugins).toEqual({});
    const done = await quietly(() => withAcceptedReplacements(accept(asked), () => plugins.enable({ harness: backup.id }, PLUGIN, { scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: true });
    expect((read(backup.settings).enabledPlugins as Json)[PLUGIN]).toBe(true);
  }, 60_000);

  test("switching a plugin off asks before the backup's own switch is replaced", async () => {
    const [first, backup] = [account("off-first"), account("off-backup")];
    await withMarketplace(first, { installed: true });
    write(first.settings, { ...read(first.settings), enabledPlugins: {} });
    write(backup.settings, { enabledPlugins: { [PLUGIN]: true } });
    await stack(first, backup);
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => pluginsAsked(backup.id).disable({ harness: backup.id }, PLUGIN, { scope: "user" }))));
    expect(listed(asked)).toContainEqual([backup.id, `plugin ${PLUGIN}`]);
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: true });
  }, 60_000);

  test("an install asks before the backup's own switch of that plugin is replaced, and nothing is installed", async () => {
    const [first, backup] = [account("install-first"), account("install-backup")];
    await withMarketplace(first);
    write(backup.settings, { enabledPlugins: { [PLUGIN]: false } });
    await stack(first, backup);
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" }))));
    expect(listed(asked)).toContainEqual([backup.id, `plugin ${PLUGIN}`]);
    expect(read(path.join(first.dir, "plugins", "installed_plugins.json")).plugins ?? {}).toEqual({});
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: false });
  }, 60_000);

  test("an uninstall asks nothing about the backup's own switch, keeps it, and says so", async () => {
    const [first, backup] = [account("uninstall-first"), account("uninstall-backup")];
    await withMarketplace(first, { installed: true });
    await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    expect((read(backup.settings).enabledPlugins as Json)[PLUGIN]).toBe(true);
    // The backup switches the plugin off on its own.
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: false } });
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).uninstall({ harness: backup.id }, PLUGIN, { scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: false });
    expect((done as ExtChangeResult).kept).toContainEqual({ harnessId: backup.id, label: backup.id, kind: "setting", text: `plugin ${PLUGIN}` });
    expect((done as ExtChangeResult).note).toContain(`${backup.id} kept its own plugin ${PLUGIN}`);
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: false });
  }, 60_000);

  test("a backup's own install record of the plugin is asked about too, not only its switch", async () => {
    const [first, backup] = [account("record-first"), account("record-backup")];
    await withMarketplace(first, { installed: true });
    const record = path.join(backup.dir, "plugins", "installed_plugins.json");
    mkdirSync(path.dirname(record), { recursive: true });
    write(record, { version: 2, plugins: { [PLUGIN]: [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }] } });
    await stack(first, backup);
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => makeAccountWrite()(backup.id, async () => {}))));
    expect(listed(asked)).toContainEqual([backup.id, `plugin ${PLUGIN} (install record)`]);
    expect((read(record).plugins as Json)[PLUGIN]).toEqual([expect.objectContaining({ version: "9.9.9" })]);
  }, 60_000);

  test("an install accepted once is copied: the backup's own switch and its own install record are two rows, both asked first", async () => {
    const [first, backup] = [account("dup-first"), account("dup-backup")];
    await withMarketplace(first);
    await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: false } });
    const record = path.join(backup.dir, "plugins", "installed_plugins.json");
    mkdirSync(path.dirname(record), { recursive: true });
    write(record, { version: 2, plugins: { [PLUGIN]: [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }] } });
    const install = () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" });
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, install)));
    expect(listed(asked).sort()).toEqual([[backup.id, `plugin ${PLUGIN}`], [backup.id, `plugin ${PLUGIN} (install record)`]]);
    const done = await quietly(() => withAcceptedReplacements(accept(asked), install));
    expect(done).toMatchObject({ ok: true, mirrored: true });
    expect(done.note).toBeUndefined();
    expect((read(backup.settings).enabledPlugins as Json)[PLUGIN]).toBe(true);
    expect((read(record).plugins as Json)[PLUGIN]).not.toEqual([expect.objectContaining({ version: "9.9.9" })]);
  }, 60_000);

  test("a plugin switched off by its bare name: the copy brings the account's settings, so the backup is switched off too", async () => {
    const [first, backup] = [account("bare-first"), account("bare-backup")];
    await withMarketplace(first, { installed: true });
    await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    expect((read(backup.settings).enabledPlugins as Json)[PLUGIN]).toBe(true);
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).disable({ harness: backup.id }, "notes", { scope: "user" })));
    expect((read(first.settings).enabledPlugins as Json)[PLUGIN]).toBe(false);
    expect((read(backup.settings).enabledPlugins as Json)[PLUGIN]).toBe(false);
    expect(done).toMatchObject({ ok: true, mirrored: true });
  }, 60_000);
});

describe.skipIf(WIN)("a marketplace change on a stack", () => {
  test("added with the name of the backup's own marketplace: the copy is held, the backup keeps it, and the answer says so", async () => {
    const [first, backup] = [account("add-first"), account("add-backup")];
    const own = { source: { source: "github", repo: "someone/elsewhere" } };
    write(backup.settings, { extraKnownMarketplaces: { [MARKET]: own } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () =>
      pluginsAsked(backup.id).addMarketplace({ harness: backup.id }, { source: STUB_MARKETPLACE, scope: "user" })));
    expect(done).toMatchObject({ ok: true, name: MARKET, mirrored: false });
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `marketplace ${MARKET}` }]);
    // Its name is in the marketplace's own catalog: nothing could ask about it before the command ran.
    expect(done.note).toBe(`Saved on ${first.id}. It was not copied to ${backup.id}, because ${backup.id} has its own marketplace ${MARKET}, which Agetor could only see once the change was made, so nobody was asked.`);
    expect(read(backup.settings).extraKnownMarketplaces).toEqual({ [MARKET]: own });
    expect(Object.keys(read(first.settings).extraKnownMarketplaces as Json)).toEqual([MARKET]);
  }, 60_000);

  test("removed while the backup edited its copy of it: nothing is asked, the backup keeps it, and the answer says so", async () => {
    const [first, backup] = [account("remove-first"), account("remove-backup")];
    await withMarketplace(first);
    await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    const copied = (read(backup.settings).extraKnownMarketplaces as Json)[MARKET] as Json;
    write(backup.settings, { ...read(backup.settings), extraKnownMarketplaces: { [MARKET]: { ...copied, autoUpdate: true } } });
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).removeMarketplace({ harness: backup.id }, MARKET)));
    expect(done).toMatchObject({ ok: true, mirrored: false });
    expect(done.kept).toContainEqual({ harnessId: backup.id, label: backup.id, kind: "setting", text: `marketplace ${MARKET}` });
    expect(((read(backup.settings).extraKnownMarketplaces as Json)[MARKET] as Json).autoUpdate).toBe(true);
  }, 60_000);
});

describe.skipIf(WIN)("an undo on a stack", () => {
  test("asks before the backup's own value of the key it brings back is replaced", async () => {
    const [first, backup] = [account("undo-first"), account("undo-backup")];
    write(first.settings, { skillOverrides: { notes: "off" } });
    await stack(first, backup);
    const accountWrite = makeAccountWrite();
    const edit = makeSettingsEdit({ accountWrite, getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
    await quietly(() => accountWrite(first.id, async () => {}));
    // Switched on for the stack, then the backup's own switch.
    const on = await quietly(() => withAcceptedReplacements(null, () => edit.edit({ kind: "user", harnessId: backup.id }, { kind: "skill-state", name: "notes", state: "on" })));
    await withAcceptedReplacements(null, () => edit.edit({ kind: "own", harnessId: backup.id }, { kind: "skill-state", name: "notes", state: "name-only" }));
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => edit.undo(on.backupId!))));
    expect(listed(asked)).toEqual([[backup.id, "notes"]]);
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "name-only" });
    expect(read(first.settings).skillOverrides ?? {}).toEqual({});
    const done = await quietly(() => withAcceptedReplacements(accept(asked), () => edit.undo(on.backupId!)));
    expect(done).toMatchObject({ copied: true, stacked: true });
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "off" });
  }, 60_000);
});

describe.skipIf(WIN)("what the copy after a change brings", () => {
  test("a rule added from the backup does not replace the backup's own CLAUDE.md", async () => {
    const [first, backup] = [account("memory-first"), account("memory-backup")];
    writeFileSync(path.join(first.dir, "CLAUDE.md"), "stack memory\n");
    write(first.settings, {});
    await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    // Claude on the backup remembers something there.
    writeFileSync(path.join(backup.dir, "CLAUDE.md"), "stack memory\n- the backup's own memory\n");
    const edit = makeSettingsEdit({ accountWrite: makeAccountWrite(), getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
    const done = await quietly(() => withAcceptedReplacements(null, () => edit.edit({ kind: "user", harnessId: backup.id }, { kind: "rule-add", behavior: "allow", rule: "Read" })));
    expect(done).toMatchObject({ changed: true, copied: true });
    expect(readFileSync(path.join(backup.dir, "CLAUDE.md"), "utf8")).toBe("stack memory\n- the backup's own memory\n");
    expect((read(backup.settings).permissions as Json).allow).toEqual(["Read"]);
  }, 60_000);

  test("an accepted removal is copied: the gate after it judges what the change took away as the one before it did", async () => {
    const [first, backup] = [account("removal-first"), account("removal-backup")];
    write(first.settings, { permissions: { allow: ["Read"] } });
    write(backup.settings, { permissions: { allow: ["Read", "Edit"] } });
    await stack(first, backup);
    const edit = makeSettingsEdit({ accountWrite: makeAccountWrite(), getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
    const remove = () => edit.edit({ kind: "user", harnessId: backup.id }, { kind: "rule-remove", behavior: "allow", rule: "Read" });
    // "Read" goes for every account: only the backup's own "Edit" is asked about.
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, remove)));
    expect(listed(asked)).toEqual([[backup.id, "allow Edit"]]);
    const done = await quietly(() => withAcceptedReplacements(accept(asked), remove));
    expect(done).toMatchObject({ changed: true, copied: true });
    expect(done.kept).toBeUndefined();
    expect(read(backup.settings).permissions).toEqual({ allow: [] });
  }, 60_000);

  test("a change whose prediction missed a key is held after it is made: the backup keeps its own entry, and it is named", async () => {
    const [first, backup] = [account("missed-first"), account("missed-backup")];
    const own = { command: "own-server", env: { TOKEN: "the backup's" } };
    write(first.claudeJson, { mcpServers: {} });
    write(backup.claudeJson, { mcpServers: { files: own } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => makeAccountWrite().withCopy(backup.id, async () => {
      write(first.claudeJson, { mcpServers: { files: { command: "stack-server" } } });
      return "made";
    }, { predict: { ".claude.json": (doc) => ({ ...doc, mcpServers: { other: { command: "x" } } }) } })));
    expect(done).toMatchObject({ result: "made", copied: false, kept: [{ harnessId: backup.id, label: backup.id, kind: "setting", text: "MCP server files" }] });
    expect(read(backup.claudeJson).mcpServers).toEqual({ files: own });
    expect(JSON.stringify(done)).not.toContain("the backup's");
  }, 60_000);
});

describe.skipIf(WIN)("the question and the copy cover the same files (re-review)", () => {
  test("a skill's install asks only about the backup's own skill, not the settings the copy does not bring, and one answer lets it in", async () => {
    const [first, backup] = [account("skill-first"), account("skill-backup")];
    write(first.settings, { env: { X: "a" } });
    await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    write(backup.settings, { ...read(backup.settings), env: { X: "backup-own" } });
    const copy = { touched: ["skills/notes"] };
    const theirs: StackReplacement[] = [{ harnessId: backup.id, label: backup.id, kind: "skill", text: "notes" }];
    const aw = makeAccountWrite();
    // As `askOnce` and `installForStack` (skills.ts) ask and write.
    const install = () => withAcceptedReplacements(accepted, async () => {
      try {
        assertReplacements(theirs, copy);
      } catch (e) {
        if (!(e instanceof ExtError)) throw e;
      }
      await aw.check(backup.id, copy);
      assertReplacements(theirs, copy);
      return aw.withCopy(backup.id, async () => {
        mkdirSync(path.join(first.dir, "skills", "notes"), { recursive: true });
        writeFileSync(path.join(first.dir, "skills", "notes", "SKILL.md"), "the stack's notes\n");
      }, copy);
    });
    let accepted: string | null = null;
    const asked = await quietly(() => refusal(install()));
    expect(listed(asked)).toEqual([[backup.id, "notes"]]);
    accepted = accept(asked);
    expect(await quietly(install)).toMatchObject({ copied: true, stacked: true, kept: [] });
    expect(readFileSync(path.join(backup.dir, "skills", "notes", "SKILL.md"), "utf8")).toBe("the stack's notes\n");
    expect((read(backup.settings).env as Json).X).toBe("backup-own");
  }, 60_000);

  test("a change of nothing on the account asks nothing and copies nothing, and the answer says nothing of a copy", async () => {
    const [first, backup] = [account("none-first"), account("none-backup")];
    write(first.settings, { env: { X: "a" } });
    write(backup.settings, { env: { X: "backup-own" } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => makeAccountWrite().withCopy(backup.id, async () => {
      write(first.settings, { env: { X: "a", Y: "b" } });
      return "made";
    }, { touched: [] })));
    expect(done).toEqual({ result: "made", copied: true, stacked: false, kept: [] });
    expect(read(backup.settings)).toEqual({ env: { X: "backup-own" } });
  }, 60_000);
});

describe.skipIf(WIN)("a server switch on a stack, with the backup's own switch of that server", () => {
  const P = "/work/repo";
  /** What Claude does to the first account's `.claude.json` when a server is switched for the repository (servers.ts). */
  const switched = (enabled: boolean) => (doc: Json): Json => {
    const projects = { ...(doc.projects as Json | undefined) };
    const project = { ...(projects[P] as Json | undefined) };
    const off = ((project.disabledMcpServers as string[] | undefined) ?? []).filter((n) => n !== "x");
    project.disabledMcpServers = enabled ? off : [...off, "x"];
    if (!enabled) project.enabledMcpServers = ((project.enabledMcpServers as string[] | undefined) ?? []).filter((n) => n !== "x");
    projects[P] = project;
    return { ...doc, projects };
  };
  const toggle = (asked: Account, first: Account, enabled: boolean) => {
    const opts = { predict: { ".claude.json": switched(enabled) } };
    return makeAccountWrite().withCopy(asked.id, async () => {
      write(first.claudeJson, switched(enabled)(read(first.claudeJson)));
      return "made";
    }, opts);
  };

  test("on: the backup that has it switched off of its own keeps it off, and the answer names it", async () => {
    const [first, backup] = [account("sw-on-first"), account("sw-on-backup")];
    write(first.claudeJson, { projects: { [P]: { disabledMcpServers: ["x"] } } });
    write(backup.claudeJson, { projects: { [P]: { disabledMcpServers: ["x"] } } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => toggle(backup, first, true)));
    expect(read(first.claudeJson).projects).toEqual({ [P]: { disabledMcpServers: [] } });
    expect(read(backup.claudeJson).projects).toEqual({ [P]: { disabledMcpServers: ["x"] } });
    expect(done).toMatchObject({ result: "made", copied: false, stacked: true });
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `MCP server x switched off in ${P}` }]);
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own MCP server x switched off in ${P}: the copy left it as it was.`);
  }, 60_000);

  test("off: the backup's own switch on, which the copy takes away, is asked about first; accepted, it is copied", async () => {
    const [first, backup] = [account("sw-off-first"), account("sw-off-backup")];
    write(first.claudeJson, { projects: { [P]: {} } });
    write(backup.claudeJson, { projects: { [P]: { enabledMcpServers: ["x"] } } });
    await stack(first, backup);
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => toggle(backup, first, false))));
    expect(listed(asked)).toEqual([[backup.id, `MCP server x switched on in ${P}`]]);
    expect(read(first.claudeJson).projects).toEqual({ [P]: {} });
    const done = await quietly(() => withAcceptedReplacements(accept(asked), () => toggle(backup, first, false)));
    expect(done).toMatchObject({ result: "made", copied: true });
    const there = (read(backup.claudeJson).projects as Json)[P] as Json;
    expect(there.disabledMcpServers).toEqual(["x"]);
    expect(there.enabledMcpServers ?? []).toEqual([]);
  }, 60_000);
});

describe.skipIf(WIN)("a copy held after the change", () => {
  test("is held for the whole stack, and the note names every account that did not get the change", async () => {
    const [first, backup, third] = [account("held-first"), account("held-backup"), account("held-third")];
    write(first.claudeJson, { mcpServers: {} });
    write(backup.claudeJson, { mcpServers: { files: { command: "own-server" } } });
    await stack(first, backup, third);
    const done = await quietly(() => withAcceptedReplacements(null, () => makeAccountWrite().withCopy(backup.id, async () => {
      write(first.claudeJson, { mcpServers: { files: { command: "stack-server" } } });
      return "made";
    }, { predict: { ".claude.json": (doc) => doc } })));
    expect(done).toMatchObject({ copied: false, stacked: true });
    expect(done.note).toBe(
      `Saved on ${first.id}. It was not copied to ${backup.id} and ${third.id}, because ${backup.id} has its own MCP server files, `
      + "which Agetor could only see once the change was made, so nobody was asked.",
    );
    expect(existsSync(third.claudeJson)).toBe(false);
  }, 60_000);

  test("a list that grew between the question and the change made after it holds the copy instead of refusing what is already made", async () => {
    const [first, backup] = [account("race-first"), account("race-backup")];
    write(first.claudeJson, { mcpServers: {} });
    write(backup.claudeJson, { mcpServers: {} });
    await stack(first, backup);
    const aw = makeAccountWrite();
    const opts = { predict: { ".claude.json": (doc: Json) => ({ ...doc, mcpServers: { files: { command: "stack-server" } } }) } };
    const done = await quietly(() => withAcceptedReplacements(null, async () => {
      await aw.check(backup.id, opts);
      // As a server switch is made in the session after its question and before its account write (servers.ts `toggle`).
      write(first.claudeJson, { mcpServers: { files: { command: "stack-server" } } });
      write(backup.claudeJson, { mcpServers: { files: { command: "own-server" } } });
      return aw.withCopy(backup.id, async () => "made", opts);
    }));
    expect(done).toMatchObject({ result: "made", copied: false, stacked: true, kept: [{ harnessId: backup.id, label: backup.id, kind: "setting", text: "MCP server files" }] });
    expect(read(backup.claudeJson).mcpServers).toEqual({ files: { command: "own-server" } });
  }, 60_000);
});
