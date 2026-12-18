/**
 * The stack gate and the copy after a change made through the extensions manager, with the real mirror, the real stacks and the
 * Claude stub (docs/architecture/claude-extensions.md). In each case the backup holds its own value of the key the change creates
 * or takes away: the question is asked on the first account's files as the change leaves them, and what a backup kept is said.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const { mirrorStack, restoreMirror, withAccountConfigLock } = await import("../harness-mirror.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
// The mirror keeps its saved originals in the folder the process opened first: another test file's, when one ran before this one.
const { harnesses, dataDir } = await import("../db.ts");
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

/* ── Plugins that come with their switch, and what a backup gets back ───── */

const REPORTS = "reports@fixture-market";
const installedFile = (a: Account) => path.join(a.dir, "plugins", "installed_plugins.json");
const knownFile = (a: Account) => path.join(a.dir, "plugins", "known_marketplaces.json");
const records = (a: Account, id = PLUGIN) => ((read(installedFile(a)).plugins as Record<string, Json[]> | undefined) ?? {})[id] ?? [];
const switches = (a: Account) => (read(a.settings).enabledPlugins as Json | undefined) ?? {};
const edits = () => makeSettingsEdit({ accountWrite: makeAccountWrite(), getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
const ruleAdd = (a: Account, rule: string) => edits().edit({ kind: "user", harnessId: a.id }, { kind: "rule-add", behavior: "allow", rule });
const mirrorAll = (st: Awaited<ReturnType<typeof stack>>) => quietly(() => mirrorStack(st, {}));

/** What a terminal does: `claude` run on the account, which no copy follows. */
async function inTerminal(a: Account, ...args: string[]): Promise<void> {
  const done = await makeClaudeCli().run(harnesses.getByIdOrKind(a.id) as Harness, { args: ["plugin", ...args, "--scope", "user", "--json"], cwd: ROOT });
  if (!done.ok) throw new Error(done.message);
}
async function installedInTerminal(a: Account): Promise<void> {
  await inTerminal(a, "marketplace", "add", STUB_MARKETPLACE);
  await inTerminal(a, "install", PLUGIN);
}

/** The change, asked once and then with everything it named accepted. */
async function acceptingAll<T>(work: () => Promise<T>): Promise<{ asked: string[][]; done: T }> {
  return quietly(async () => {
    try {
      return { asked: [], done: await withAcceptedReplacements(null, work) };
    } catch (e) {
      if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces") throw e;
      return { asked: listed(e), done: await withAcceptedReplacements(accept(e), work) };
    }
  });
}

/** A pair whose copy has been made once. */
async function copiedPair(name: string, before?: (first: Account, backup: Account) => Promise<void> | void, mode: "full" | "safe" = "full") {
  const [first, backup] = [account(`${name}-first`), account(`${name}-backup`)];
  write(first.settings, {});
  await before?.(first, backup);
  const st = await harnessStacks.create({ label: `stack-${first.id}`, kind: "claude-code", members: [first.id, backup.id], mirrorMode: mode });
  await mirrorAll(st);
  return { first, backup, st };
}

/** The backup can load the plugin: its record is there, and the folder it names holds the plugin. */
function expectLoadable(a: Account, id = PLUGIN): void {
  expect(records(a, id)).toHaveLength(1);
  const folder = records(a, id)[0]!.installPath as string;
  expect(folder.startsWith(a.dir)).toBe(true);
  expect(existsSync(path.join(folder, ".claude-plugin", "plugin.json"))).toBe(true);
}

describe.skipIf(WIN)("a plugin switched on by a copy comes with its record and files", () => {
  const changes: [string, (a: Account, b: Account) => Promise<unknown>][] = [
    ["a rule", (_a, b) => ruleAdd(b, "Read")],
    ["a hook", (_a, b) => edits().edit({ kind: "user", harnessId: b.id }, { kind: "hook-add", entry: { event: "Stop", matcher: "", config: { type: "command", command: "true" } } })],
    ["a skill switch", (_a, b) => edits().edit({ kind: "user", harnessId: b.id }, { kind: "skill-state", name: "pdf", state: "off" })],
    ["switching another plugin off", (_a, b) => pluginsAsked(b.id).disable({ harness: b.id }, REPORTS, { scope: "user" })],
    ["a plugin's options", (_a, b) => pluginsAsked(b.id).setOptions({ harness: b.id }, REPORTS, { values: { region: "north" } })],
  ];
  for (const [what, change] of changes) {
    for (const mode of ["full", "safe"] as const) {
      test(`${what}, after the plugin was installed in a terminal (${mode} mode)`, async () => {
        const { first, backup } = await copiedPair("with", async (a) => {
          await inTerminal(a, "marketplace", "add", STUB_MARKETPLACE);
          await inTerminal(a, "install", REPORTS);
        }, mode);
        await inTerminal(first, "install", PLUGIN);
        const { asked, done } = await acceptingAll(() => change(first, backup));
        expect(asked).toEqual([]);
        expect(switches(backup)[PLUGIN]).toBe(true);
        expectLoadable(backup);
        // Safe mode copies no rule and no hook, and says so; the plugin is there all the same.
        const copies = mode === "full" || (what !== "a rule" && what !== "a hook");
        expect((done as { copied?: boolean; mirrored?: boolean }).copied ?? (done as { mirrored?: boolean }).mirrored).toBe(copies);
      }, 60_000);
    }
  }

  test("an undo that brings a switch back brings the plugin too", async () => {
    const { first, backup } = await copiedPair("undo-brings");
    await installedInTerminal(first);
    const without = read(first.settings);
    write(first.settings, { ...without, enabledPlugins: { [PLUGIN]: true } });
    const on = await quietly(() => withAcceptedReplacements(null, () => ruleAdd(first, "Read")));
    // As an account whose copy of the plugin was lost again.
    write(installedFile(backup), { version: 2, plugins: {} });
    write(backup.settings, { permissions: read(backup.settings).permissions });
    await acceptingAll(() => edits().undo(on.backupId!));
    expect(switches(backup)[PLUGIN]).toBe(true);
    expectLoadable(backup);
  }, 60_000);

  test("a plugin installed from a marketplace that was added in a terminal brings the marketplace's record", async () => {
    const { first, backup } = await copiedPair("market");
    await inTerminal(first, "marketplace", "add", STUB_MARKETPLACE);
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: true });
    expectLoadable(backup);
    expect(Object.keys(read(knownFile(backup)))).toEqual([MARKET]);
  }, 60_000);

  test("a held install, then a rule whose question is accepted: the switch does not come without the plugin", async () => {
    const { first, backup } = await copiedPair("held", (a) => withMarketplace(a));
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: false } });
    const held = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: "notes", scope: "user" })));
    expect(held).toMatchObject({ ok: true, mirrored: false });
    expect(switches(first)[PLUGIN]).toBe(true);
    const { asked, done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    expect(asked).toEqual([[backup.id, `plugin ${PLUGIN}`]]);
    expect(done).toMatchObject({ copied: true });
    expect(switches(backup)[PLUGIN]).toBe(true);
    expectLoadable(backup);
  }, 60_000);

  test("the backup's own record of that plugin is asked about with its switch; one that keeps its value is not", async () => {
    const { first, backup } = await copiedPair("own-record", (a) => withMarketplace(a));
    await inTerminal(first, "install", PLUGIN);
    const own = [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }];
    mkdirSync(own[0]!.installPath, { recursive: true });
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => ruleAdd(backup, "Read"))));
    expect(listed(asked)).toEqual([[backup.id, `plugin ${PLUGIN} (install record)`]]);
    expect(read(first.settings).permissions).toBeUndefined();
    // Switched on there as on the first account: a rule changes nothing about the plugin, so it asks nothing and leaves the record.
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: true } });
    expect(await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Read")))).toMatchObject({ copied: true });
    expect(records(backup)).toEqual(own);
  }, 60_000);

  test("files that cannot be copied leave the switch out, and the answer says who did not get it", async () => {
    const { first, backup, st } = await copiedPair("unreadable");
    await installedInTerminal(first);
    const folder = records(first)[0]!.installPath as string;
    const locked = path.join(folder, "skills");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      const done = await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Read")));
      expect((read(backup.settings).permissions as Json).allow).toEqual(["Read"]);
      expect(switches(backup)).toEqual({});
      expect(records(backup)).toEqual([]);
      expect(done).toMatchObject({ copied: false });
      expect(done.kept).toBeUndefined();
      expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get plugin ${PLUGIN}.`);
      // The stack's Save copies everything, and keeps to the same rule.
      const all = await mirrorAll(st);
      expect(switches(backup)).toEqual({});
      expect(all.warnings.join("\n")).toContain(PLUGIN);
    } finally {
      chmodSync(locked, 0o755);
    }
    await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Grep")));
    expect(switches(backup)[PLUGIN]).toBe(true);
    expectLoadable(backup);
  }, 60_000);

  test("a marketplace is not declared on a backup without its files", async () => {
    const { first, backup } = await copiedPair("market-files");
    const at = path.join(first.dir, "plugins", "marketplaces", "team");
    mkdirSync(path.join(at, "locked"), { recursive: true });
    writeFileSync(path.join(at, "marketplace.json"), "{}");
    write(knownFile(first), { team: { source: { source: "github", repo: "team/market" }, installLocation: at } });
    write(first.settings, { extraKnownMarketplaces: { team: { source: { source: "github", repo: "team/market" } } } });
    chmodSync(path.join(at, "locked"), 0o000);
    try {
      const done = await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Read")));
      expect(read(backup.settings).extraKnownMarketplaces).toBeUndefined();
      expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get marketplace team.`);
    } finally {
      chmodSync(path.join(at, "locked"), 0o755);
    }
    await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Grep")));
    expect(Object.keys(read(backup.settings).extraKnownMarketplaces as Json)).toEqual(["team"]);
    expect((read(knownFile(backup)).team as Json).installLocation).toBe(path.join(backup.dir, "plugins", "marketplaces", "team"));
    expect(existsSync(path.join(backup.dir, "plugins", "marketplaces", "team", "marketplace.json"))).toBe(true);
  }, 60_000);

  test("a plugin the first account has switched on without a record is copied as it is there: there is nothing to bring", async () => {
    const { first, backup } = await copiedPair("parity");
    write(first.settings, { enabledPlugins: { "tool@builtin": true, "gone@nowhere": true } });
    expect(await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Read")))).toMatchObject({ copied: true });
    expect(switches(backup)).toEqual({ "tool@builtin": true, "gone@nowhere": true });
  }, 60_000);
});

describe.skipIf(WIN)("what the stack takes back goes back to the backup's own entry", () => {
  test("the undo of a first rule: the backup's own permissions are back, the taken back rule is not in force, and the answer says so", async () => {
    const { first, backup, st } = await copiedPair("first-rule", (_a, b) => write(b.settings, { permissions: { allow: ["Edit"] } }));
    const { asked, done } = await acceptingAll(() => ruleAdd(backup, "Bash(rm *)"));
    expect(asked).toEqual([[backup.id, "allow Edit"]]);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Bash(rm *)"] });
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(first.settings).permissions).toBeUndefined();
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    expect(undone).toMatchObject({ copied: true, stacked: true, kept: [] });
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} has its own permissions back.`);
    // It is the backup's own again: a full copy leaves it, and the next rule asks.
    await mirrorAll(st);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    const again = await quietly(() => refusal(withAcceptedReplacements(null, () => ruleAdd(backup, "Read"))));
    expect(listed(again)).toEqual([[backup.id, "allow Edit"]]);
    expect((await quietly(() => restoreMirror(backup.id))).warnings).toEqual([]);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
  }, 60_000);

  test("a backup that edited the value since keeps it, and only that is called its own", async () => {
    const { first, backup } = await copiedPair("edited", (_a, b) => write(b.settings, { permissions: { allow: ["Edit"] } }));
    const { done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    write(backup.settings, { permissions: { allow: ["Read", "Grep"] } });
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read", "Grep"] });
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own permissions: the copy left it as it was.`);
  }, 60_000);

  test("with no readable original the stack's value goes, and nothing calls it the backup's own", async () => {
    const { first, backup } = await copiedPair("no-original", (_a, b) => write(b.settings, { permissions: { allow: ["Edit"] } }));
    const { done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    rmSync(path.join(dataDir, "mirror-backups", backup.id), { recursive: true });
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(backup.settings).permissions).toBeUndefined();
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} did not get its own permissions back, because the saved copy cannot be read.`);
    expect((await quietly(() => restoreMirror(backup.id))).warnings).toEqual([]);
  }, 60_000);

  test("a server removed after it replaced the backup's own", async () => {
    const own = { command: "own-server", env: { TOKEN: "the backup's" } };
    const local = "/work/repo";
    const { first, backup } = await copiedPair("server", (a, b) => {
      write(a.claudeJson, { mcpServers: {} });
      write(b.claudeJson, { mcpServers: { files: own }, projects: { [local]: { mcpServers: { files: own }, hasTrustDialogAccepted: true } } });
    });
    const stackOwn = { command: "stack-server" };
    const doc = (has: boolean) => (has ? { mcpServers: { files: stackOwn }, projects: { [local]: { mcpServers: { files: stackOwn } } } } : { mcpServers: {}, projects: {} });
    const set = (has: boolean) => makeAccountWrite().withCopy(backup.id, async () => write(first.claudeJson, doc(has)), { predict: { ".claude.json": () => doc(has) } });
    await acceptingAll(() => set(true));
    expect(read(backup.claudeJson).mcpServers).toEqual({ files: stackOwn });
    const { asked, done } = await acceptingAll(() => set(false));
    expect(asked).toEqual([]);
    expect(read(backup.claudeJson)).toEqual({ mcpServers: { files: own }, projects: { [local]: { mcpServers: { files: own }, hasTrustDialogAccepted: true } } });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own MCP server files and MCP server files of ${local} back.`);
    expect(JSON.stringify(done)).not.toContain("the backup's");
  }, 60_000);

  test("a server switched off that the backup had switched on: switched on again, the backup's own switch is back, also after other copies", async () => {
    const P = "/work/repo";
    const { first, backup, st } = await copiedPair("switch", (a, b) => {
      write(a.claudeJson, { projects: { [P]: {} } });
      write(b.claudeJson, { projects: { [P]: { enabledMcpServers: ["x"] } } });
    });
    const set = (off: string[]) => {
      const doc = { projects: { [P]: { disabledMcpServers: off } } };
      return makeAccountWrite().withCopy(backup.id, async () => write(first.claudeJson, doc), { predict: { ".claude.json": () => doc } });
    };
    await acceptingAll(() => set(["x"]));
    expect((read(backup.claudeJson).projects as Json)[P]).toEqual({ enabledMcpServers: [], disabledMcpServers: ["x"] });
    await mirrorAll(st);
    await mirrorAll(st);
    const { done } = await acceptingAll(() => set([]));
    expect((read(backup.claudeJson).projects as Json)[P]).toEqual({ enabledMcpServers: ["x"], disabledMcpServers: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own MCP server x switched on in ${P} back.`);
  }, 60_000);

  test("a skill switched on again after its off replaced the backup's own switch", async () => {
    const { first, backup } = await copiedPair("skill", (_a, b) => write(b.settings, { skillOverrides: { notes: "name-only" } }));
    const set = (state: "on" | "off") => () => edits().edit({ kind: "user", harnessId: first.id }, { kind: "skill-state", name: "notes", state });
    await acceptingAll(set("off"));
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "off" });
    const { done } = await acceptingAll(set("on"));
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "name-only" });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own skill notes back.`);
  }, 60_000);

  async function replacedPlugin(name: string, ownFiles: boolean, switched: boolean) {
    const pair = await copiedPair(name, (a) => withMarketplace(a));
    const { backup } = pair;
    const folder = path.join(backup.dir, "plugins", "cache", "own");
    mkdirSync(folder, { recursive: true });
    const own = [{ scope: "user", installPath: folder, version: "0.9.0" }];
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: switched } });
    if (switched) write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: { version: "0.9.0" } } });
    const { asked } = await acceptingAll(() => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" }));
    expect(asked).toHaveLength(2);
    expect(switches(backup)[PLUGIN]).toBe(true);
    expectLoadable(backup);
    if (!ownFiles) rmSync(folder, { recursive: true });
    const { asked: none, done } = await acceptingAll(() => pluginsAsked(backup.id).uninstall({ harness: backup.id }, PLUGIN, { scope: "user" }));
    expect(none).toEqual([]);
    return { ...pair, own, done };
  }

  test("a plugin uninstalled after it replaced the backup's own: its switch and its record are back", async () => {
    const { first, backup, own, done } = await replacedPlugin("plugin-back", true, true);
    expect(records(backup)).toEqual(own);
    expect(switches(backup)).toEqual({ [PLUGIN]: { version: "0.9.0" } });
    expect(done).toMatchObject({ mirrored: true });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own plugin ${PLUGIN} (install record) and plugin ${PLUGIN} back.`);
  }, 60_000);

  test("without the backup's own files neither its record nor its switch goes back, and the answer says so", async () => {
    const { first, backup, done } = await replacedPlugin("plugin-gone", false, true);
    expect(records(backup)).toEqual([]);
    expect(switches(backup)).toEqual({});
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get its own plugin ${PLUGIN} (install record) and plugin ${PLUGIN} back, because the files are gone.`);
    // Restore puts neither back later.
    await quietly(() => restoreMirror(backup.id));
    expect(records(backup)).toEqual([]);
    expect(switches(backup)).toEqual({});
  }, 60_000);

  test("the backup's own \"off\" goes back without any files: it needs none", async () => {
    const { backup } = await replacedPlugin("plugin-off", false, false);
    expect(records(backup)).toEqual([]);
    expect(switches(backup)).toEqual({ [PLUGIN]: false });
  }, 60_000);

  test("a marketplace removed after it replaced the backup's own: the declaration, the record and the files it had are back", async () => {
    const source = (repo: string) => ({ source: { source: "github", repo } });
    const at = (a: Account) => path.join(a.dir, "plugins", "marketplaces", "team");
    const catalog = (a: Account) => path.join(at(a), "marketplace.json");
    const { first, backup } = await copiedPair("market-back", (_a, b) => {
      mkdirSync(at(b), { recursive: true });
      writeFileSync(catalog(b), "the backup's");
      write(b.settings, { extraKnownMarketplaces: { team: source("own/market") } });
      write(knownFile(b), { team: { ...source("own/market"), installLocation: at(b) } });
    });
    const opts = { touched: ["plugins/known_marketplaces.json", "plugins/marketplaces", "settings.json"] };
    await acceptingAll(() => makeAccountWrite().withCopy(first.id, async () => {
      mkdirSync(at(first), { recursive: true });
      writeFileSync(catalog(first), "the stack's");
      write(first.settings, { extraKnownMarketplaces: { team: source("stack/market") } });
      write(knownFile(first), { team: { ...source("stack/market"), installLocation: at(first) } });
    }, { ...opts, predict: { "settings.json": (d) => ({ ...d, extraKnownMarketplaces: { team: source("stack/market") } }), "plugins/known_marketplaces.json": () => ({ team: { ...source("stack/market"), installLocation: at(backup) } }) } }));
    expect(readFileSync(catalog(backup), "utf8")).toBe("the stack's");
    const { done } = await acceptingAll(() => makeAccountWrite().withCopy(first.id, async () => {
      rmSync(at(first), { recursive: true });
      write(first.settings, {});
      write(knownFile(first), {});
    }, opts));
    expect(read(backup.settings).extraKnownMarketplaces).toEqual({ team: source("own/market") });
    expect(read(knownFile(backup))).toEqual({ team: { ...source("own/market"), installLocation: at(backup) } });
    expect(readFileSync(catalog(backup), "utf8")).toBe("the backup's");
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own marketplace team (record) and marketplace team back.`);
  }, 60_000);

  test("one scope of a plugin uninstalled while another stays: the backup keeps no record of files that went", async () => {
    const { first, backup } = await copiedPair("scopes", (a) => withMarketplace(a, { installed: true }));
    const other = { scope: "project", projectPath: "/work/other", installPath: path.join(first.dir, "plugins", "cache", "other"), version: "1.0.0" };
    mkdirSync(other.installPath, { recursive: true });
    writeFileSync(path.join(other.installPath, "x"), "x");
    write(installedFile(first), { version: 2, plugins: { [PLUGIN]: [...records(first), other] } });
    await acceptingAll(() => makeAccountWrite()(first.id, async () => {}));
    expect(records(backup)).toHaveLength(2);
    await acceptingAll(() => pluginsAsked(backup.id).uninstall({ harness: backup.id }, PLUGIN, { scope: "user" }));
    expect(records(first)).toHaveLength(1);
    expect(records(backup).map((r) => r.scope)).toEqual(["project"]);
  }, 60_000);

  test("a stack in safe mode that still holds the stack's rules from before: the answer does not call them the backup's own", async () => {
    const { first, backup, st } = await copiedPair("safe-left", (_a, b) => write(b.settings, { permissions: { allow: ["Edit"] } }));
    const { done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    await harnessStacks.update(st.id, { mirrorMode: "safe" });
    await mirrorAll((await harnessStacks.getByMember(first.id))!);
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
    expect(undone).toMatchObject({ copied: false, kept: [] });
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} still has the stack’s permissions. Restore brings its own back.`);
  }, 60_000);

  test("a skill the copy cannot bring is not called the backup's own when the backup has none", async () => {
    const { first, backup } = await copiedPair("linked", (a) => {
      mkdirSync(path.join(a.dir, "shared"), { recursive: true });
      symlinkSync(path.join(a.dir, "shared"), path.join(a.dir, "skills"));
    });
    const done = await quietly(() => withAcceptedReplacements(null, () => makeAccountWrite().withCopy(backup.id, async () => {
      mkdirSync(path.join(first.dir, "shared", "notes"), { recursive: true });
      writeFileSync(path.join(first.dir, "shared", "notes", "SKILL.md"), "x");
    }, { touched: ["skills/notes"] })));
    expect(done).toMatchObject({ copied: false, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get skill notes.`);
  }, 60_000);
});

describe.skipIf(WIN)("an undo where the first account keeps a value of the key", () => {
  async function replacedRules(name: string) {
    const { first, backup } = await copiedPair(name, (a) => write(a.settings, { permissions: { allow: ["Read"] }, env: { SHARED: "1" } }));
    // The backup's own, made after the last copy.
    write(backup.settings, { ...read(backup.settings), permissions: { allow: ["Edit"] } });
    const before = read(first.settings);
    const after = { ...before, permissions: { allow: ["Read", "Grep"] } };
    const set = (doc: Json, opts: object = {}) => makeAccountWrite().withCopy(backup.id, async () => write(first.settings, doc), { predict: { "settings.json": () => doc }, ...opts });
    const { asked, done } = await acceptingAll(() => set(after));
    expect(asked).toEqual([[backup.id, "allow Edit"]]);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read", "Grep"] });
    return { first, backup, before, after, set, replaced: done.replaced };
  }

  test("the copy says which of the backup's own entries it replaced, never their values, and the undo gives exactly those back", async () => {
    const { first, backup, before, set, replaced } = await replacedRules("keeps");
    expect(replaced).toEqual([{ harnessId: backup.id, file: "settings.json", key: "permissions", original: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    const { asked, done } = await acceptingAll(() => set(before, { giveBack: JSON.parse(JSON.stringify(replaced)) }));
    expect(asked).toEqual([]);
    expect(read(first.settings).permissions).toEqual({ allow: ["Read"] });
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own permissions back.`);
    // Its own again: the next change asks about it.
    const again = await quietly(() => refusal(withAcceptedReplacements(null, () => ruleAdd(backup, "Glob"))));
    expect(listed(again)).toEqual([[backup.id, "allow Edit"]]);
  }, 60_000);

  test("a plugin of the backup's own that came to be replaced by a rule's copy is back after the rule's undo: its switch and its record", async () => {
    const { first, backup } = await copiedPair("keeps-plugin", (a) => withMarketplace(a));
    await inTerminal(first, "install", PLUGIN);
    const folder = path.join(backup.dir, "plugins", "cache", "own");
    mkdirSync(folder, { recursive: true });
    const own = [{ scope: "user", installPath: folder, version: "0.9.0" }];
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: { version: "0.9.0" } } });
    const before = read(first.settings);
    const set = (doc: Json, opts: object = {}) => makeAccountWrite().withCopy(backup.id, async () => write(first.settings, doc), { predict: { "settings.json": () => doc }, ...opts });
    const { asked, done } = await acceptingAll(() => set({ ...before, permissions: { allow: ["Read"] } }));
    expect(asked).toHaveLength(2);
    expectLoadable(backup);
    expect(done.replaced?.map((x) => x.key).sort()).toEqual([`enabledPlugins.${PLUGIN}`, `plugins.${PLUGIN}`]);
    const undone = await acceptingAll(() => set(before, { giveBack: done.replaced }));
    expect(undone.asked).toEqual([]);
    expect(records(backup)).toEqual(own);
    expect(switches(backup)).toEqual({ [PLUGIN]: { version: "0.9.0" } });
    expect(switches(first)).toEqual({ [PLUGIN]: true });
    expect(undone.done).toMatchObject({ copied: true, kept: [] });
  }, 60_000);

  test("without the list the backup follows the first account, as for any change", async () => {
    const { backup, before, set } = await replacedRules("no-list");
    await acceptingAll(() => set(before));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
  }, 60_000);

  test("an entry the backup changed since is not touched by the list: it is asked about like any other", async () => {
    const { backup, before, set, replaced } = await replacedRules("edited-since");
    write(backup.settings, { ...read(backup.settings), permissions: { allow: ["Write"] } });
    const asked = await quietly(() => refusal(withAcceptedReplacements(null, () => set(before, { giveBack: replaced }))));
    expect(listed(asked)).toEqual([[backup.id, "allow Write"]]);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Write"] });
    // Accepted, it is replaced as the question said, not by what the list would have given back.
    await acceptingAll(() => set(before, { giveBack: replaced }));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
  }, 60_000);

  test("a list that names another original gives nothing back", async () => {
    const { backup, before, set, replaced } = await replacedRules("other-original");
    await acceptingAll(() => set(before, { giveBack: replaced!.map((r) => ({ ...r, original: "0".repeat(64) })) }));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
  }, 60_000);
});

describe.skipIf(WIN)("a backup's own part of a value the stack shares, over several changes", () => {
  test("options the backup saved after a copy stay through three rules and the undo of each, and nothing is asked or said", async () => {
    const stackOwn = { "x@m": { options: { k: 1 } } };
    const own = { "mine@m": { options: { token: "own" } } };
    const { first, backup } = await copiedPair("own-options", (a) => write(a.settings, { pluginConfigs: stackOwn }));
    write(backup.settings, { ...read(backup.settings), pluginConfigs: { ...stackOwn, ...own } });
    const undos: string[] = [];
    for (const rule of ["Read", "Edit", "Write"]) {
      const { asked, done } = await acceptingAll(() => ruleAdd(backup, rule));
      expect([rule, asked, done.copied, done.note]).toEqual([rule, [], true, undefined]);
      expect(read(backup.settings).pluginConfigs).toEqual({ ...stackOwn, ...own });
      undos.push(done.backupId!);
    }
    for (const id of undos.reverse()) {
      await acceptingAll(() => edits().undo(id));
      expect(read(backup.settings).pluginConfigs).toEqual({ ...stackOwn, ...own });
    }
    expect(read(backup.settings).permissions).toBeUndefined();
    expect(read(first.settings)).toEqual({ pluginConfigs: stackOwn });
  }, 60_000);

  test("a marketplace Claude refreshed on the backup is the stack's: removed, it goes, and is not called the backup's own", async () => {
    for (const both of [false, true]) {
      const { first, backup } = await copiedPair("refreshed", (a) => withMarketplace(a));
      const touch = (a: Account, lastUpdated: string) => write(knownFile(a), { [MARKET]: { ...(read(knownFile(a))[MARKET] as Json), lastUpdated } });
      touch(backup, "2030-01-01T00:00:00.000Z");
      if (both) {
        touch(first, "2030-01-02T00:00:00.000Z");
        await acceptingAll(() => makeAccountWrite()(first.id, async () => {}));
      }
      const { asked, done } = await acceptingAll(() => pluginsAsked(first.id).removeMarketplace({ harness: first.id }, MARKET));
      expect([both, asked, done.mirrored, done.kept]).toEqual([both, [], true, undefined]);
      expect(done.note ?? "").not.toContain(backup.id);
      expect(read(knownFile(backup))).toEqual({});
    }
  }, 60_000);

  test("a backup that shares the first account's plugins folder gets the switch of a new plugin, and lacks nothing", async () => {
    const [first, backup] = [account("shared-first"), account("shared-backup")];
    await withMarketplace(first);
    symlinkSync(path.join(first.dir, "plugins"), path.join(backup.dir, "plugins"));
    await stack(first, backup);
    const { asked, done } = await acceptingAll(() => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" }));
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ ok: true, mirrored: true });
    expect(done.note).toBeUndefined();
    expect(switches(backup)).toEqual({ [PLUGIN]: true });
  }, 60_000);
});

describe.skipIf(WIN)("an entry is asked about only when part of it would be lost", () => {
  test("options saved while the backup has options of another plugin: copied, and the backup keeps both, also the second time", async () => {
    const { first, backup } = await copiedPair("options", async (a) => {
      await withMarketplace(a);
      await pluginsAsked(a.id).install({ harness: a.id }, { plugin: REPORTS, scope: "user" });
    });
    const other = { options: { x: "1" } };
    write(backup.settings, { ...read(backup.settings), pluginConfigs: { "other@market": other } });
    const save = (region: string) => withAcceptedReplacements(null, () => pluginsAsked(backup.id).setOptions({ harness: backup.id }, REPORTS, { values: { region } }));
    expect(await quietly(() => save("north"))).toMatchObject({ ok: true, mirrored: true });
    expect(read(backup.settings).pluginConfigs).toEqual({ ...(read(first.settings).pluginConfigs as Json), "other@market": other });
    expect(await quietly(() => save("south"))).toMatchObject({ ok: true, mirrored: true });
    expect(read(backup.settings).pluginConfigs).toEqual({ ...(read(first.settings).pluginConfigs as Json), "other@market": other });
  }, 60_000);

  test("options of the same plugin that the backup set otherwise would be lost: they are held back", async () => {
    const { backup } = await copiedPair("same-options", async (a) => {
      await withMarketplace(a);
      await pluginsAsked(a.id).install({ harness: a.id }, { plugin: REPORTS, scope: "user" });
    });
    const own = { [REPORTS]: { options: { region: "own" } } };
    write(backup.settings, { ...read(backup.settings), pluginConfigs: own });
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).setOptions({ harness: backup.id }, REPORTS, { values: { region: "north" } })));
    expect(done).toMatchObject({ ok: true, mirrored: false, kept: [{ text: "pluginConfigs" }] });
    expect(read(backup.settings).pluginConfigs).toEqual(own);
  }, 60_000);

  test("an install while the backup has the plugin for another project only asks nothing, and that record stays", async () => {
    const { backup } = await copiedPair("other-project", (a) => withMarketplace(a));
    const own = { scope: "project", projectPath: "/work/other", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "1.0.0" };
    mkdirSync(path.join(backup.dir, "plugins"), { recursive: true });
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: [own] } });
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: true });
    expect(records(backup)).toHaveLength(2);
    expect(records(backup)).toContainEqual(own);
  }, 60_000);
});

describe.skipIf(WIN)("a plugin command that replaces nothing asks nothing", () => {
  /** A backup that updated its copy of the plugin itself. */
  async function newer(name: string) {
    const pair = await copiedPair(name, (a) => withMarketplace(a, { installed: true }));
    const own = records(pair.backup).map((r) => ({ ...r, version: "9.9.9" }));
    write(installedFile(pair.backup), { version: 2, plugins: { [PLUGIN]: own } });
    return { ...pair, own };
  }

  test("an uninstall: the backup keeps the record it updated itself", async () => {
    const { first, backup, own } = await newer("uninstall-newer");
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).uninstall({ harness: backup.id }, PLUGIN, { scope: "user" })));
    expect(records(first)).toEqual([]);
    expect(records(backup)).toEqual(own);
    expect(done).toMatchObject({ ok: true, mirrored: false });
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `plugin ${PLUGIN} (install record)` }]);
  }, 60_000);

  test("a marketplace removed with its plugins: neither of the backup's own records is asked about", async () => {
    const { backup, own } = await newer("remove-newer");
    const known = { [MARKET]: { ...(read(knownFile(backup))[MARKET] as Json), autoUpdate: true } };
    write(knownFile(backup), known);
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).removeMarketplace({ harness: backup.id }, MARKET)));
    expect(done).toMatchObject({ ok: true, mirrored: false });
    expect(read(knownFile(backup))).toEqual(known);
    expect(records(backup)).toEqual(own);
    expect((done.kept ?? []).map((k) => k.text).sort()).toEqual([`marketplace ${MARKET} (record)`, `plugin ${PLUGIN} (install record)`]);
  }, 60_000);

  test("an update that finds nothing newer copies nothing, also when its question was accepted", async () => {
    const { backup, own } = await newer("update-newer");
    const { asked, done } = await acceptingAll(() => pluginsAsked(backup.id).update({ harness: backup.id }, PLUGIN, { scope: "user" }));
    // Whether there is something newer is known only once `claude` has looked.
    expect(asked).toEqual([[backup.id, `plugin ${PLUGIN} (install record)`]]);
    expect(done).toEqual({ ok: true, waiting: 0, held: false, changed: false });
    expect(records(backup)).toEqual(own);
  }, 60_000);

  test("another plugin's data on the backup stays as it is", async () => {
    const data = (a: Account) => path.join(a.dir, "plugins", "data", "other-market", "state.json");
    const { first, backup, st } = await copiedPair("data", async (a) => {
      await withMarketplace(a);
      mkdirSync(path.dirname(data(a)), { recursive: true });
      writeFileSync(data(a), "the first account's");
    });
    expect(readFileSync(data(backup), "utf8")).toBe("the first account's");
    writeFileSync(data(backup), "the backup's own, newer");
    const plugins = pluginsAsked(backup.id);
    const steps = [
      () => plugins.install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" }),
      () => plugins.update({ harness: backup.id }, PLUGIN, { scope: "user" }),
      () => plugins.uninstall({ harness: backup.id }, PLUGIN, { scope: "user" }),
      () => plugins.removeMarketplace({ harness: backup.id }, MARKET),
    ];
    for (const step of steps) {
      await acceptingAll<unknown>(step);
      expect(readFileSync(data(backup), "utf8")).toBe("the backup's own, newer");
    }
    // The stack's Save says it copies everything.
    await mirrorAll(st);
    expect(readFileSync(data(backup), "utf8")).toBe("the first account's");
    expect(first.id).not.toBe(backup.id);
  }, 60_000);
});
