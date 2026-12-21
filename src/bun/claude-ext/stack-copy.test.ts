/**
 * The stack gate and the copy after a change made through the extensions manager, with the real mirror, the real stacks and the
 * Claude stub (docs/architecture/claude-extensions.md). In each case the backup holds its own value of the key the change creates
 * or takes away: the question is asked on the first account's files as the change leaves them, and what a backup kept is said.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtChangeResult, ExtContext, StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { claudeStubPath, STUB_MARKETPLACE } from "../fixtures/claude/index.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { ClaudeCli, SettingsEditOp } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "AGETOR_CLAUDE_BIN"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-stack-copy-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
mkdirSync(process.env.HOME, { recursive: true });

const { assertReplacements, makeAccountWrite, makeStackView, withAcceptedReplacements } = await import("./account-write.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { makePlugins } = await import("./plugins.ts");
const { makeClaudeCli } = await import("./claude-cli.ts");
const { ExtError } = await import("./types.ts");
const { mirrorStack, restoreMirror, withAccountConfigLock } = await import("../harness-mirror.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { mirrorProvenance } = await import("../harness-mirror-provenance.ts");
const { readKeyBackups, writeKeyBackups } = await import("../harness-mirror-backup.ts");
// The mirror keeps its saved originals in the folder the process opened first: another test file's, when one ran before this one.
const { db, harnesses, dataDir } = await import("../db.ts");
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

/** The plugins of the manager, as `index.ts` builds them, on the real account write. `cli`: what stands in for the stub's own. */
function pluginsAsked(asked: string, cli: ClaudeCli = makeClaudeCli()) {
  return makePlugins({
    cli,
    accountWrite: makeAccountWrite(),
    lockAccount: withAccountConfigLock,
    afterChange: async () => ({ waiting: 0, held: false }),
    census: { scheduleRefresh: () => {} },
    sessions: { live: () => [] },
    configRead: { resolveRepoRoots: async (folder) => ({ top: folder, main: folder, bare: false }) },
    getTask: async () => null,
    getHarness: async (id) => harnesses.getByIdOrKind(id) as Harness | null,
    isTrusted: async () => true,
    context: async () => ({ harnessId: asked, project: "account", answeredBy: "files", stack: await makeStackView()(asked) }) as ExtContext,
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

/**
 * The keys of `rel` saved as the account's own originals, for Restore and the give-back (not the mirror's own bookkeeping, which
 * is in parentheses). A change made through the manager saves none of them (design B, owner decisions O11 and O17).
 */
const savedKeys = async (a: Account, rel = "settings.json") =>
  Object.keys(await readKeyBackups(a.id, rel)).filter((k) => !k.startsWith("("));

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
  const ownSwitch = (b: Account): StackReplacement => ({ harnessId: b.id, label: b.id, kind: "setting", text: `plugin ${PLUGIN}` });
  const ownRecord = (b: Account): StackReplacement => ({ harnessId: b.id, label: b.id, kind: "setting", text: `plugin ${PLUGIN} (install record)` });
  const keptNote = (first: Account, b: Account, what: string) => `Saved on ${first.id}. ${b.id} kept its own ${what}: the copy left it as it was.`;

  test("switching a plugin on asks nothing and leaves the backup's own switch as it is; the first account has it, and the backup is named", async () => {
    const [first, backup] = [account("on-first"), account("on-backup")];
    await withMarketplace(first, { installed: true });
    // Installed and on by default, with no switch of its own on the first account.
    write(first.settings, { ...read(first.settings), enabledPlugins: {} });
    write(backup.settings, { enabledPlugins: { [PLUGIN]: false } });
    await stack(first, backup);
    const plugins = pluginsAsked(backup.id);
    const done = await quietly(() => withAcceptedReplacements(null, () => plugins.enable({ harness: backup.id }, PLUGIN, { scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: false, kept: [ownSwitch(backup)] });
    expect(done.note).toBe(keptNote(first, backup, `plugin ${PLUGIN}`));
    expect((read(first.settings).enabledPlugins as Json)[PLUGIN]).toBe(true);
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: false });
    expect(await savedKeys(backup)).toEqual([]);
  }, 60_000);

  test("switching a plugin off asks nothing and leaves the backup's own switch on", async () => {
    const [first, backup] = [account("off-first"), account("off-backup")];
    await withMarketplace(first, { installed: true });
    write(first.settings, { ...read(first.settings), enabledPlugins: {} });
    write(backup.settings, { enabledPlugins: { [PLUGIN]: true } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).disable({ harness: backup.id }, PLUGIN, { scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: false, kept: [ownSwitch(backup)] });
    expect((read(first.settings).enabledPlugins as Json)[PLUGIN]).toBe(false);
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: true });
    expect(await savedKeys(backup)).toEqual([]);
  }, 60_000);

  test("an install asks nothing about the backup's own switch of that plugin: the first account has it, the backup keeps its switch", async () => {
    const [first, backup] = [account("install-first"), account("install-backup")];
    await withMarketplace(first);
    write(backup.settings, { enabledPlugins: { [PLUGIN]: false } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: false });
    expect(done.kept).toContainEqual(ownSwitch(backup));
    expect(records(first)).toHaveLength(1);
    expect(read(backup.settings).enabledPlugins).toEqual({ [PLUGIN]: false });
    expect(await savedKeys(backup)).toEqual([]);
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

  test("a backup's own install record of the plugin is kept too, not only its switch: nothing is asked, and it is named", async () => {
    const [first, backup] = [account("record-first"), account("record-backup")];
    await withMarketplace(first, { installed: true });
    const record = path.join(backup.dir, "plugins", "installed_plugins.json");
    mkdirSync(path.dirname(record), { recursive: true });
    write(record, { version: 2, plugins: { [PLUGIN]: [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }] } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => makeAccountWrite().withCopy(backup.id, async () => "made")));
    expect(done).toMatchObject({ result: "made", copied: false });
    expect(done.kept).toContainEqual(ownRecord(backup));
    expect((read(record).plugins as Json)[PLUGIN]).toEqual([expect.objectContaining({ version: "9.9.9" })]);
    expect(await savedKeys(backup, "plugins/installed_plugins.json")).toEqual([]);
  }, 60_000);

  test("an install keeps the backup's own switch and its own install record as two rows, asking nothing; the stack's Save replaces both", async () => {
    const [first, backup] = [account("dup-first"), account("dup-backup")];
    await withMarketplace(first);
    const st = await stack(first, backup);
    await quietly(() => makeAccountWrite()(first.id, async () => {}));
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: false } });
    const record = path.join(backup.dir, "plugins", "installed_plugins.json");
    mkdirSync(path.dirname(record), { recursive: true });
    write(record, { version: 2, plugins: { [PLUGIN]: [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }] } });
    const done = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: PLUGIN, scope: "user" })));
    expect(done).toMatchObject({ ok: true, mirrored: false });
    expect([...(done.kept ?? [])].sort((x, y) => x.text.localeCompare(y.text))).toEqual([ownSwitch(backup), ownRecord(backup)]);
    expect((read(backup.settings).enabledPlugins as Json)[PLUGIN]).toBe(false);
    expect((read(record).plugins as Json)[PLUGIN]).toEqual([expect.objectContaining({ version: "9.9.9" })]);
    // Only the stack's Save replaces them.
    await mirrorAll(st);
    expect([await savedKeys(backup), await savedKeys(backup, "plugins/installed_plugins.json")]).toEqual([[`enabledPlugins.${PLUGIN}`], ["version", `plugins.${PLUGIN}`]]);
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
  test("added with the name of the backup's own marketplace: nothing is asked, the backup keeps its own, and the answer says so", async () => {
    const [first, backup] = [account("add-first"), account("add-backup")];
    const own = { source: { source: "github", repo: "someone/elsewhere" } };
    write(backup.settings, { extraKnownMarketplaces: { [MARKET]: own } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () =>
      pluginsAsked(backup.id).addMarketplace({ harness: backup.id }, { source: STUB_MARKETPLACE, scope: "user" })));
    expect(done).toMatchObject({ ok: true, name: MARKET, mirrored: false });
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `marketplace ${MARKET}` }]);
    // Its name is in the marketplace's own catalog, seen only once the command ran; a change of the manager keeps it either way.
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own marketplace ${MARKET}: the copy left it as it was.`);
    expect(read(backup.settings).extraKnownMarketplaces).toEqual({ [MARKET]: own });
    expect(await savedKeys(backup)).toEqual([]);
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
  test("asks nothing, and leaves the backup's own value of the key it brings back as it is; the answer names it", async () => {
    const [first, backup] = [account("undo-first"), account("undo-backup")];
    write(first.settings, { skillOverrides: { notes: "off" } });
    await stack(first, backup);
    const accountWrite = makeAccountWrite();
    const edit = makeSettingsEdit({ accountWrite, getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
    await quietly(() => accountWrite(first.id, async () => {}));
    // Switched on for the stack, then the backup's own switch.
    const on = await quietly(() => withAcceptedReplacements(null, () => edit.edit({ kind: "user", harnessId: backup.id }, { kind: "skill-state", name: "notes", state: "on" })));
    await withAcceptedReplacements(null, () => edit.edit({ kind: "own", harnessId: backup.id }, { kind: "skill-state", name: "notes", state: "name-only" }));
    const done = await quietly(() => withAcceptedReplacements(null, () => edit.undo(on.backupId!)));
    expect(read(first.settings).skillOverrides).toEqual({ notes: "off" });
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "name-only" });
    expect(done).toMatchObject({ copied: false, stacked: true, kept: [{ harnessId: backup.id, kind: "skill", text: "notes" }] });
    expect(await savedKeys(backup)).toEqual([]);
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

  test("a removal from a list the backup has its own of asks nothing: the gate before and after it agree, the list stays whole, and it is named", async () => {
    const [first, backup] = [account("removal-first"), account("removal-backup")];
    write(first.settings, { permissions: { allow: ["Read", "Grep"] } });
    write(backup.settings, { permissions: { allow: ["Read", "Edit"] } });
    await stack(first, backup);
    const edit = makeSettingsEdit({ accountWrite: makeAccountWrite(), getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
    const done = await quietly(() => withAcceptedReplacements(null, () => edit.edit({ kind: "user", harnessId: backup.id }, { kind: "rule-remove", behavior: "allow", rule: "Read" })));
    expect(done).toMatchObject({ changed: true, copied: false, kept: [{ harnessId: backup.id, kind: "setting", text: "permissions" }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own permissions: the copy left it as it was.`);
    expect([read(first.settings).permissions, read(backup.settings).permissions]).toEqual([{ allow: ["Grep"] }, { allow: ["Read", "Edit"] }]);
    expect(await savedKeys(backup)).toEqual([]);
  }, 60_000);

  test("a removal that leaves the stack none of the setting takes nothing from a backup that has its own: nothing is asked, and it is named", async () => {
    const [first, backup] = [account("emptied-first"), account("emptied-backup")];
    write(first.settings, { permissions: { allow: ["Read"] } });
    write(backup.settings, { permissions: { allow: ["Read", "Edit"] } });
    await stack(first, backup);
    const { asked, done } = await acceptingAll(() => edits().edit({ kind: "user", harnessId: first.id }, { kind: "rule-remove", behavior: "allow", rule: "Read" }));
    expect(asked).toEqual([]);
    expect([read(first.settings).permissions, read(backup.settings).permissions]).toEqual([undefined, { allow: ["Read", "Edit"] }]);
    expect(done).toMatchObject({ changed: true, copied: false, kept: [{ harnessId: backup.id, kind: "setting", text: "permissions" }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own permissions: the copy left it as it was.`);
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

  test("off: the backup's own switch on stays on, unasked, and the first account's switch off is not written beside it; the answer names it", async () => {
    const [first, backup] = [account("sw-off-first"), account("sw-off-backup")];
    write(first.claudeJson, { projects: { [P]: {} } });
    write(backup.claudeJson, { projects: { [P]: { enabledMcpServers: ["x"] } } });
    await stack(first, backup);
    const done = await quietly(() => withAcceptedReplacements(null, () => toggle(backup, first, false)));
    expect(read(first.claudeJson).projects).toEqual({ [P]: { disabledMcpServers: ["x"], enabledMcpServers: [] } });
    // The first account's switch off is not written beside it, and the list it would have been in is not left behind empty (R6-N1).
    expect(read(backup.claudeJson).projects).toEqual({ [P]: { enabledMcpServers: ["x"] } });
    expect(done).toMatchObject({ result: "made", copied: false, stacked: true });
    expect(await savedKeys(backup, ".claude.json")).toEqual([]);
    // What the backup kept is its own switch on, not the first account's off that was not written there.
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `MCP server x switched on in ${P}` }]);
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own MCP server x switched on in ${P}: the copy left it as it was.`);
  }, 60_000);
});

describe.skipIf(WIN)("a copy held after the change", () => {
  test("is held for the account with its own entry alone, a prediction that missed it or not, and the note names it; the others have the change", async () => {
    const [first, backup, third] = [account("held-first"), account("held-backup"), account("held-third")];
    write(first.claudeJson, { mcpServers: {} });
    write(backup.claudeJson, { mcpServers: { files: { command: "own-server" } } });
    await stack(first, backup, third);
    const done = await quietly(() => withAcceptedReplacements(null, () => makeAccountWrite().withCopy(backup.id, async () => {
      write(first.claudeJson, { mcpServers: { files: { command: "stack-server" } } });
      return "made";
    }, { predict: { ".claude.json": (doc) => doc } })));
    expect(done).toMatchObject({ copied: false, stacked: true, kept: [{ harnessId: backup.id, label: backup.id, kind: "setting", text: "MCP server files" }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own MCP server files: the copy left it as it was.`);
    expect(await savedKeys(backup, ".claude.json")).toEqual([]);
    expect(read(backup.claudeJson).mcpServers).toEqual({ files: { command: "own-server" } });
    expect(read(third.claudeJson).mcpServers).toEqual({ files: { command: "stack-server" } });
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

  test("a held install, then a rule that leaves the backup's own switch, then the stack's Save: the switch does not come without the plugin", async () => {
    const { first, backup, st } = await copiedPair("held", (a) => withMarketplace(a));
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: false } });
    const held = await quietly(() => withAcceptedReplacements(null, () => pluginsAsked(backup.id).install({ harness: backup.id }, { plugin: "notes", scope: "user" })));
    expect(held).toMatchObject({ ok: true, mirrored: false });
    expect(switches(first)[PLUGIN]).toBe(true);
    const { asked, done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    expect(asked).toEqual([]);
    // The rule, the key the change is about, reaches the backup; its own switch of the plugin stays as it is, and nothing of it is saved.
    expect(done).toMatchObject({ changed: true, copied: true });
    expect((read(backup.settings).permissions as Json).allow).toEqual(["Read"]);
    expect(switches(backup)[PLUGIN]).toBe(false);
    expect(await savedKeys(backup)).toEqual([]);
    // Only the stack's Save replaces the backup's own switch, and it brings the plugin with it.
    await mirrorAll(st);
    expect(switches(backup)[PLUGIN]).toBe(true);
    expectLoadable(backup);
  }, 60_000);

  test("the backup's own record of that plugin is kept, unasked, by a rule's copy, which then leaves the plugin's switch out; one that keeps its value copies", async () => {
    const { first, backup } = await copiedPair("own-record", (a) => withMarketplace(a));
    await inTerminal(first, "install", PLUGIN);
    const own = [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }];
    mkdirSync(own[0]!.installPath, { recursive: true });
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    const { asked, done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    expect(asked).toEqual([]);
    // The plugin's record and files do not come over the backup's own record, so neither does its switch, and the note says so.
    expect(done).toMatchObject({ changed: true, copied: false });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get plugin ${PLUGIN}.`);
    expect((read(backup.settings).permissions as Json).allow).toEqual(["Read"]);
    expect(switches(backup)).toEqual({});
    expect(records(backup)).toEqual(own);
    expect(await savedKeys(backup, "plugins/installed_plugins.json")).toEqual([]);
    // Switched on there as on the first account: a rule changes nothing about the plugin, so it names nothing and leaves the record.
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: true } });
    const next = await quietly(() => withAcceptedReplacements(null, () => ruleAdd(backup, "Grep")));
    expect(next).toMatchObject({ copied: true });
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
  test("the undo of a first rule whose Save replaced the backup's own: its own permissions are back, the taken back rule is not in force, and the answer says so", async () => {
    const { first, backup, st } = await copiedPair("first-rule", (_a, b) => write(b.settings, { permissions: { allow: ["Edit"] } }));
    const { asked, done } = await acceptingAll(() => ruleAdd(backup, "Bash(rm *)"));
    // The rule itself leaves the backup's own permissions as they are; the stack's Save replaces them and saves them first.
    expect(asked).toEqual([]);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    await mirrorAll(st);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Bash(rm *)"] });
    expect(await savedKeys(backup)).toEqual(["permissions"]);
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(first.settings).permissions).toBeUndefined();
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    expect(undone).toMatchObject({ copied: true, stacked: true, kept: [] });
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} has its own permissions back.`);
    // It is the backup's own again: a full copy leaves it, and the next rule leaves it too and names it.
    await mirrorAll(st);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    const again = await acceptingAll(() => ruleAdd(backup, "Read"));
    expect(again.asked).toEqual([]);
    expect(again.done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, kind: "setting", text: "permissions" }] });
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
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
    const { first, backup, st } = await copiedPair("no-original", (_a, b) => write(b.settings, { permissions: { allow: ["Edit"] } }));
    const { done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    // Replaced by the stack's Save, not by the rule (design B).
    await mirrorAll(st);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
    rmSync(path.join(dataDir, "mirror-backups", backup.id), { recursive: true });
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(backup.settings).permissions).toBeUndefined();
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} did not get its own permissions back, because the saved copy cannot be read.`);
    expect((await quietly(() => restoreMirror(backup.id))).warnings).toEqual([]);
  }, 60_000);

  test("a server removed after the stack's Save replaced the backup's own", async () => {
    const own = { command: "own-server", env: { TOKEN: "the backup's" } };
    const local = "/work/repo";
    const { first, backup, st } = await copiedPair("server", (a, b) => {
      write(a.claudeJson, { mcpServers: {} });
      write(b.claudeJson, { mcpServers: { files: own }, projects: { [local]: { mcpServers: { files: own }, hasTrustDialogAccepted: true } } });
    });
    const stackOwn = { command: "stack-server" };
    const doc = (has: boolean) => (has ? { mcpServers: { files: stackOwn }, projects: { [local]: { mcpServers: { files: stackOwn } } } } : { mcpServers: {}, projects: {} });
    const set = (has: boolean) => makeAccountWrite().withCopy(backup.id, async () => write(first.claudeJson, doc(has)), { predict: { ".claude.json": () => doc(has) } });
    // Added on the first account outside the manager; the stack's Save replaces the backup's own and saves it first.
    write(first.claudeJson, doc(true));
    await mirrorAll(st);
    expect(read(backup.claudeJson).mcpServers).toEqual({ files: stackOwn });
    const { asked, done } = await acceptingAll(() => set(false));
    expect(asked).toEqual([]);
    expect(read(backup.claudeJson)).toEqual({ mcpServers: { files: own }, projects: { [local]: { mcpServers: { files: own }, hasTrustDialogAccepted: true } } });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own MCP server files and MCP server files of ${local} back.`);
    expect(JSON.stringify(done)).not.toContain("the backup's");
  }, 60_000);

  test("a server switched off on the stack that the backup had switched on: switched on again, the backup's own switch is back, also after other copies", async () => {
    const P = "/work/repo";
    const { first, backup, st } = await copiedPair("switch", (a, b) => {
      write(a.claudeJson, { projects: { [P]: {} } });
      write(b.claudeJson, { projects: { [P]: { enabledMcpServers: ["x"] } } });
    });
    const set = (off: string[]) => {
      const doc = { projects: { [P]: { disabledMcpServers: off } } };
      return makeAccountWrite().withCopy(backup.id, async () => write(first.claudeJson, doc), { predict: { ".claude.json": () => doc } });
    };
    // Switched off through the manager, the backup's own switch stays; the stack's Save replaces it.
    await acceptingAll(() => set(["x"]));
    // No empty list of the other kind is left behind (R6-N1).
    expect((read(backup.claudeJson).projects as Json)[P]).toEqual({ enabledMcpServers: ["x"] });
    await mirrorAll(st);
    expect((read(backup.claudeJson).projects as Json)[P]).toEqual({ enabledMcpServers: [], disabledMcpServers: ["x"] });
    await mirrorAll(st);
    const { done } = await acceptingAll(() => set([]));
    expect((read(backup.claudeJson).projects as Json)[P]).toEqual({ enabledMcpServers: ["x"], disabledMcpServers: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own MCP server x switched on in ${P} back.`);
  }, 60_000);

  test("a skill switched on again after the stack's Save put its off over the backup's own switch", async () => {
    const { first, backup, st } = await copiedPair("skill", (_a, b) => write(b.settings, { skillOverrides: { notes: "name-only" } }));
    const set = (state: "on" | "off") => () => edits().edit({ kind: "user", harnessId: first.id }, { kind: "skill-state", name: "notes", state });
    const off = await acceptingAll(set("off"));
    expect(off.asked).toEqual([]);
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "name-only" });
    await mirrorAll(st);
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "off" });
    const { done } = await acceptingAll(set("on"));
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "name-only" });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own skill notes back. ${backup.id} still has its own switch for this skill, so it is not on there.`);
    expect(done.copied).toBe(false);
    expect(done.kept).toBeUndefined();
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
    // The install leaves the backup's own switch and record (design B); the stack's Save replaces both and saves them first.
    expect(asked).toEqual([]);
    expect(records(backup)).toEqual(own);
    await mirrorAll(pair.st);
    expect(switches(backup)[PLUGIN]).toBe(true);
    expectLoadable(backup);
    if (!ownFiles) rmSync(folder, { recursive: true });
    const { asked: none, done } = await acceptingAll(() => pluginsAsked(backup.id).uninstall({ harness: backup.id }, PLUGIN, { scope: "user" }));
    expect(none).toEqual([]);
    return { ...pair, own, done };
  }

  test("a plugin uninstalled after the stack's Save replaced the backup's own: its switch and its record are back", async () => {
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

  test("a marketplace removed after the stack's Save replaced the backup's own: the declaration, the record and the files it had are back", async () => {
    const source = (repo: string) => ({ source: { source: "github", repo } });
    const at = (a: Account) => path.join(a.dir, "plugins", "marketplaces", "team");
    const catalog = (a: Account) => path.join(at(a), "marketplace.json");
    const { first, backup, st } = await copiedPair("market-back", (_a, b) => {
      mkdirSync(at(b), { recursive: true });
      writeFileSync(catalog(b), "the backup's");
      write(b.settings, { extraKnownMarketplaces: { team: source("own/market") } });
      write(knownFile(b), { team: { ...source("own/market"), installLocation: at(b) } });
    });
    const opts = { touched: ["plugins/known_marketplaces.json", "plugins/marketplaces", "settings.json"] };
    // Added on the first account outside the manager; the stack's Save replaces the backup's own and saves it first.
    mkdirSync(at(first), { recursive: true });
    writeFileSync(catalog(first), "the stack's");
    write(first.settings, { extraKnownMarketplaces: { team: source("stack/market") } });
    write(knownFile(first), { team: { ...source("stack/market"), installLocation: at(first) } });
    await mirrorAll(st);
    expect(read(backup.settings).extraKnownMarketplaces).toEqual({ team: source("stack/market") });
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
    // The stack's Save in full mode put the rule over the backup's own; a change of the manager would have left it (design B).
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    await mirrorAll(st);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
    await harnessStacks.update(st.id, { mirrorMode: "safe" });
    await mirrorAll((await harnessStacks.getByMember(first.id))!);
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
    expect(undone).toMatchObject({ copied: false, kept: [] });
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} still has the stack’s permissions. Restore brings its own back.`);
  }, 60_000);

  test("a stack switched to safe mode, and an undo after which the first account still has rules: the answer says who keeps the change", async () => {
    const { first, backup, st } = await copiedPair("safe-since", (a) => write(a.settings, { permissions: { allow: ["Grep"] } }));
    const { done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    await harnessStacks.update(st.id, { mirrorMode: "safe" });
    const undone = await quietly(() => withAcceptedReplacements(null, () => edits().undo(done.backupId!)));
    expect([read(first.settings).permissions, read(backup.settings).permissions]).toEqual([{ allow: ["Grep"] }, { allow: ["Grep", "Read"] }]);
    expect(undone).toMatchObject({ copied: false, stacked: true });
    expect(undone.note).toBe(`Undone on ${first.id}. ${backup.id} got this change, and in safe mode the stack copies no rules, folders or hooks, so the undo did not reach it: take the change out there by hand.`);
  }, 60_000);

  test("in safe mode too, the removal of the last rule leaves no empty setting on the first account: back in full mode it would be copied over a backup's own", async () => {
    const { first, backup, st } = await copiedPair("safe-emptied", (a, b) => {
      write(a.settings, { permissions: { allow: ["Read"] }, model: "opus" });
      write(b.settings, { permissions: { allow: ["Edit"] } });
    }, "safe");
    await quietly(() => withAcceptedReplacements(null, () => edits().edit({ kind: "user", harnessId: first.id }, { kind: "rule-remove", behavior: "allow", rule: "Read" })));
    expect(read(first.settings)).toEqual({ model: "opus" });
    await harnessStacks.update(st.id, { mirrorMode: "full" });
    await mirrorAll((await harnessStacks.getByMember(first.id))!);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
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
  /** The backup's own rules, left by a change of the manager (design B), then replaced by the stack's Save, which names them. */
  async function replacedRules(name: string) {
    const { first, backup, st } = await copiedPair(name, (a) => write(a.settings, { permissions: { allow: ["Read"] }, env: { SHARED: "1" } }));
    // The backup's own, made after the last copy.
    write(backup.settings, { ...read(backup.settings), permissions: { allow: ["Edit"] } });
    const before = read(first.settings);
    const after = { ...before, permissions: { allow: ["Read", "Grep"] } };
    const set = (doc: Json, opts: object = {}) => makeAccountWrite().withCopy(backup.id, async () => write(first.settings, doc), { predict: { "settings.json": () => doc }, ...opts });
    const { asked, done } = await acceptingAll(() => set(after));
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: "permissions" }] });
    expect(done.replaced).toBeUndefined();
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    const saved = await mirrorAll(st);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read", "Grep"] });
    return { first, backup, before, after, set, replaced: saved.replaced };
  }

  test("the stack's Save says which of the backup's own entries it replaced, never their values, and a change given that list gives exactly those back", async () => {
    const { first, backup, before, set, replaced } = await replacedRules("keeps");
    expect(replaced).toEqual([{ harnessId: backup.id, file: "settings.json", key: "permissions", original: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(JSON.stringify(replaced)).not.toContain("Edit");
    const { asked, done } = await acceptingAll(() => set(before, { giveBack: JSON.parse(JSON.stringify(replaced)) }));
    expect(asked).toEqual([]);
    expect(read(first.settings).permissions).toEqual({ allow: ["Read"] });
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own permissions back.`);
    // Its own again: the next change leaves it, and names it.
    const again = await acceptingAll(() => ruleAdd(backup, "Glob"));
    expect(again.asked).toEqual([]);
    expect(again.done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: "permissions" }] });
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
  }, 60_000);

  test("a plugin of the backup's own that the stack's Save replaced is back after a change given that list: its switch and its record", async () => {
    const { first, backup, st } = await copiedPair("keeps-plugin", (a) => withMarketplace(a));
    await inTerminal(first, "install", PLUGIN);
    const folder = path.join(backup.dir, "plugins", "cache", "own");
    mkdirSync(folder, { recursive: true });
    const own = [{ scope: "user", installPath: folder, version: "0.9.0" }];
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: { version: "0.9.0" } } });
    const before = read(first.settings);
    const set = (doc: Json, opts: object = {}) => makeAccountWrite().withCopy(backup.id, async () => write(first.settings, doc), { predict: { "settings.json": () => doc }, ...opts });
    const { asked, done } = await acceptingAll(() => set({ ...before, permissions: { allow: ["Read"] } }));
    // The rule's copy leaves both (design B); the stack's Save replaces them.
    expect(asked).toEqual([]);
    expect(done.replaced).toBeUndefined();
    expect([records(backup), switches(backup)]).toEqual([own, { [PLUGIN]: { version: "0.9.0" } }]);
    const saved = await mirrorAll(st);
    expectLoadable(backup);
    // The registry's own `version`, the same as the stack's, is named too: what the backup had set the same itself.
    expect(saved.replaced?.map((x) => x.key).sort()).toEqual([`enabledPlugins.${PLUGIN}`, `plugins.${PLUGIN}`, "version"]);
    const undone = await acceptingAll(() => set(before, { giveBack: saved.replaced }));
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

  test("an entry the backup changed since is not touched by the list: it is the backup's own, kept unasked like any other", async () => {
    const { first, backup, before, set, replaced } = await replacedRules("edited-since");
    write(backup.settings, { ...read(backup.settings), permissions: { allow: ["Write"] } });
    const { asked, done } = await acceptingAll(() => set(before, { giveBack: replaced }));
    expect(asked).toEqual([]);
    expect(read(first.settings).permissions).toEqual({ allow: ["Read"] });
    expect(read(backup.settings).permissions).toEqual({ allow: ["Write"] });
    expect(done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: "permissions" }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own permissions: the copy left it as it was.`);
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

  test("an update that finds nothing newer asks nothing, leaves the backup's own record, and says so", async () => {
    const { first, backup, own } = await newer("update-newer");
    const { asked, done } = await acceptingAll(() => pluginsAsked(backup.id).update({ harness: backup.id }, PLUGIN, { scope: "user" }));
    // A change of the manager never replaces the backup's own record, so there is nothing to ask before `claude` has looked.
    expect(asked).toEqual([]);
    expect(done).toEqual({
      ok: true, waiting: 0, held: false, changed: false, mirrored: false,
      kept: [{ harnessId: backup.id, label: backup.id, kind: "setting", text: `plugin ${PLUGIN} (install record)` }],
      note: `${first.id} had this already. ${backup.id} kept its own plugin ${PLUGIN} (install record): the copy left it as it was.`,
    });
    expect(records(backup)).toEqual(own);
    expect(await savedKeys(backup, "plugins/installed_plugins.json")).toEqual([]);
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

/* ── What belongs to an account alone ───────────────────────────────────── */

describe.skipIf(WIN)("a plugin's secret goes only to an account that has the change, and over its own only when that was agreed", () => {
  const KEY = "apiToken";
  const [THEIRS, OURS] = ["tok-backup-own-1", "tok-of-the-stack-2"];
  const configure = async (a: Account, values: Json) => {
    const done = await makeClaudeCli().run(harnesses.getByIdOrKind(a.id) as Harness, { args: ["plugin", "configure", REPORTS, "--values-stdin", "--json"], stdin: JSON.stringify(values), cwd: ROOT });
    if (!done.ok) throw new Error(done.message);
  };

  /** Accounts of one stack that all have the plugin; each of `own` sets these options in its own terminal afterwards. */
  async function pairWith(name: string, own: Json | null, o: { third?: boolean } = {}) {
    const accounts = ["first", "backup", ...(o.third ? ["third"] : [])].map((role) => account(`${name}-${role}`));
    const [first, backup, third] = accounts as [Account, Account, Account];
    for (const a of accounts) {
      write(a.settings, {});
      await inTerminal(a, "marketplace", "add", STUB_MARKETPLACE);
      await inTerminal(a, "install", REPORTS);
    }
    await mirrorAll(await harnessStacks.create({ label: `stack-${first.id}`, kind: "claude-code", members: accounts.map((a) => a.id), mirrorMode: "full" }));
    if (own) await configure(backup, own);
    return { first, backup, third };
  }

  /** What each account's `claude` was given on stdin from now on. `around` runs in place of a command and may run it. */
  function recorded(asked: Account, around?: (id: string, args: string[], run: () => ReturnType<ClaudeCli["run"]>) => ReturnType<ClaudeCli["run"]>) {
    const real = makeClaudeCli();
    const sent: [string, Json][] = [];
    const plugins = pluginsAsked(asked.id, {
      run: (h, a) => {
        if (a.stdin !== undefined) sent.push([h.id, JSON.parse(a.stdin) as Json]);
        return around ? around(h.id, a.args, () => real.run(h, a)) : real.run(h, a);
      },
    });
    const save = (body: Parameters<typeof plugins.setOptions>[2]) => plugins.setOptions({ harness: asked.id }, REPORTS, body);
    return { save, sentTo: (a: Account) => sent.filter(([id]) => id === a.id).map(([, values]) => values) };
  }
  const notCopied = (a: Account) => ({ harnessId: a.id, label: a.id, message: "The change was not copied to this account, so its secret values were left as they are." });
  /** An account that left the stack got no copy for that reason, and is told that one. */
  const leftTheStack = (a: Account) => ({ ...notCopied(a), message: "This account was not seen in the stack any more, so its secret values were left as they are." });
  const secretRow = (a: Account, what: "replaces" | "deletes") =>
    ({ harnessId: a.id, label: a.id, kind: "setting", text: `API token of ${REPORTS}: a secret value is set there, and this ${what} it. Agetor cannot bring it back.` });

  test("a held copy: the backup's own secret stays, and the answer names the account", async () => {
    const { first, backup } = await pairWith("secret-held", { region: "own", [KEY]: THEIRS });
    const { save, sentTo } = recorded(first);
    const { done } = await acceptingAll(() => save({ values: { region: "north", [KEY]: OURS } }));
    expect(sentTo(first)).toEqual([{ region: "north", [KEY]: OURS }]);
    expect(sentTo(backup)).toEqual([]);
    expect(done).toMatchObject({ ok: true, mirrored: false, kept: [{ text: "pluginConfigs" }], notSaved: [notCopied(backup)] });
    expect(read(backup.settings).pluginConfigs).toEqual({ [REPORTS]: { options: { region: "own" } } });
  }, 60_000);

  test("R6-M1c: a value of the backup's that nobody can tell about, of another setting, does not keep the secret from it", async () => {
    const { first, backup } = await pairWith("secret-unrelated", null);
    // 1.3.0 recorded the backup's attribution whole, and the first account's changed since: the copy leaves it ("cannot tell").
    const st = (await harnessStacks.getByMember(first.id))!;
    write(first.settings, { ...read(first.settings), attribution: { pr: "new" } });
    write(backup.settings, { ...read(backup.settings), attribution: { pr: "p" } });
    await releasedRow(backup, st.id, "settings.json", "attribution", { pr: "p" }, { commit: "own" });
    const { save, sentTo } = recorded(first);
    const { done } = await acceptingAll(() => save({ values: { region: "north", [KEY]: OURS } }));
    expect(read(backup.settings).attribution).toEqual({ pr: "p" });
    expect(sentTo(backup)).toHaveLength(1);
    expect(done).toMatchObject({ ok: true, mirrored: true });
    expect((done as { notSaved?: unknown }).notSaved).toBeUndefined();
  }, 60_000);

  test("a copy that failed: no secret is written on the account it did not reach", async () => {
    const { first, backup } = await pairWith("secret-failed", null);
    const { save, sentTo } = recorded(first, async (id, args, run) => {
      const done = await run();
      // The backup's files cannot be written from here on.
      if (id === first.id && args.includes("--values-stdin")) writeFileSync(backup.settings, "{ broken");
      return done;
    });
    const { done } = await acceptingAll(() => save({ values: { region: "north", [KEY]: OURS } }));
    expect(sentTo(backup)).toEqual([]);
    expect(done).toMatchObject({ ok: true, mirrored: false, notSaved: [notCopied(backup)] });
  }, 60_000);

  test("a copy one of two accounts did not get: that one alone is left out, the other has the secret", async () => {
    const { first, backup, third } = await pairWith("secret-one", null, { third: true });
    const { save, sentTo } = recorded(first, async (id, args, run) => {
      const done = await run();
      if (id === first.id && args.includes("--values-stdin")) writeFileSync(backup.settings, "{ broken");
      return done;
    });
    const { done } = await acceptingAll(() => save({ values: { region: "north", [KEY]: OURS } }));
    expect(sentTo(backup)).toEqual([]);
    expect(sentTo(third)).toEqual([{ [KEY]: OURS }]);
    expect(done).toMatchObject({ ok: true, mirrored: false, notSaved: [notCopied(backup)] });
  }, 60_000);

  /** `then` runs right after the first account has saved. */
  const onceSaved = (first: Account, then: () => Promise<unknown>) => recorded(first, async (id, args, run) => {
    const done = await run();
    if (id === first.id && args.includes("--values-stdin")) await then();
    return done;
  });
  const stackOf = async (a: Account) => (await harnessStacks.getByMember(a.id))!;

  for (const [what, own, body] of [["a save", null, { values: { [KEY]: OURS } }], ["a clear it had agreed to", { [KEY]: THEIRS }, { values: {}, clear: [KEY] }]] as const) {
    test(`${what} leaves an account alone that left the stack meanwhile, and names it; one still in it has the change`, async () => {
      const { first, backup, third } = await pairWith("secret-left", own, { third: true });
      const st = await stackOf(first);
      const { save, sentTo } = onceSaved(first, () => harnessStacks.update(st.id, { members: [first.id, third.id] }));
      const { done } = await acceptingAll(() => save(body as { values: Record<string, string> }));
      expect([sentTo(backup), sentTo(third)]).toEqual([[], sentTo(first)]);
      expect(done.notSaved).toEqual([leftTheStack(backup)]);
    }, 60_000);
  }

  test("an account that leaves the stack while its own options are read gets no secret either", async () => {
    const { first, backup, third } = await pairWith("secret-left-late", null, { third: true });
    const st = await stackOf(first);
    let saved = false;
    const { save, sentTo } = recorded(first, async (id, args, run) => {
      const done = await run();
      if (id === first.id && args.includes("--values-stdin")) saved = true;
      else if (saved && id === backup.id) await harnessStacks.update(st.id, { members: [first.id, third.id] });
      return done;
    });
    const { done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect([sentTo(backup), sentTo(third)]).toEqual([[], [{ [KEY]: OURS }]]);
    expect(done.notSaved).toEqual([{ harnessId: backup.id, label: backup.id, message: "This account was not seen in the stack any more, so its secret values were left as they are." }]);
  }, 60_000);

  test("a stack deleted while the first account saves: no other account gets the secret", async () => {
    const { first, backup } = await pairWith("secret-deleted", { [KEY]: THEIRS });
    const st = await stackOf(first);
    const { save, sentTo } = onceSaved(first, () => harnessStacks.delete(st.id));
    const { done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect(sentTo(backup)).toEqual([]);
    expect(done.notSaved).toEqual([leftTheStack(backup)]);
  }, 60_000);

  test("an account that joined the stack meanwhile gets it, unless it has a secret of its own: nobody was asked about that", async () => {
    for (const own of [null, { [KEY]: THEIRS }]) {
      const { first, backup, third } = await pairWith("secret-joined", null, { third: true });
      if (own) await configure(third, own);
      const st = await stackOf(first);
      await harnessStacks.update(st.id, { members: [first.id, backup.id] });
      const { save, sentTo } = onceSaved(first, () => harnessStacks.update(st.id, { members: [first.id, backup.id, third.id] }));
      const { done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
      expect([sentTo(backup), sentTo(third)]).toEqual([[{ [KEY]: OURS }], own ? [] : [{ [KEY]: OURS }]]);
      expect(done.notSaved?.map((x) => [x.harnessId, x.message])).toEqual(own
        ? [[third.id, "This account has a secret value of its own for API token, and nobody agreed to replace it. Nothing was saved on it."]] : undefined);
    }
  }, 60_000);

  for (const read of [true, false]) {
    test(`a stack put in another order after the question is not followed: the new first account's own secret${read ? "" : ", which could not be looked at,"} stays`, async () => {
      const { first, backup } = await pairWith("secret-order", read ? null : { [KEY]: THEIRS });
      const st = await stackOf(first);
      let once = false;
      const { save, sentTo } = recorded(first, async (id, args, run) => {
        if (once || id !== backup.id || args.includes("--values-stdin")) return run();
        once = true;
        const done = read ? await run() : { ok: false as const, message: "the keychain is locked" };
        if (read) await configure(backup, { [KEY]: THEIRS });
        await harnessStacks.update(st.id, { members: [backup.id, first.id] });
        return done as Awaited<ReturnType<typeof run>>;
      });
      const refused = await quietly(() => refusal(withAcceptedReplacements(null, () => save({ values: { [KEY]: OURS } }))));
      expect(refused.code).toBe("ext-changed");
      expect(once).toBe(true);
      for (const a of [first, backup]) expect(sentTo(a)).toEqual([]);
    }, 60_000);
  }

  test("an account whose version of the plugin keeps the option in plain text is not given the secret", async () => {
    const { first, backup } = await pairWith("secret-plain", null);
    const manifest = path.join(records(backup, REPORTS)[0]!.installPath as string, ".claude-plugin", "plugin.json");
    const plugin = read(manifest) as { userConfig: Record<string, Json> };
    plugin.userConfig[KEY]!.sensitive = false;
    write(manifest, plugin);
    const { save, sentTo } = recorded(first);
    const { done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect(sentTo(first)).toEqual([{ [KEY]: OURS }]);
    expect(sentTo(backup)).toEqual([]);
    expect(readFileSync(backup.settings, "utf8")).not.toContain(OURS);
    expect(done.notSaved).toEqual([{
      harnessId: backup.id, label: backup.id,
      message: "This account’s version of the plugin keeps API token in plain text in its settings file, so Agetor did not change it there.",
    }]);
  }, 60_000);

  for (const [what, body, sent, verb] of [
    ["a save of the secret alone", { values: { [KEY]: OURS } }, { [KEY]: OURS }, "replaces"],
    ["clearing it", { values: {}, clear: [KEY] }, { [KEY]: "" }, "deletes"],
  ] as const) {
    test(`${what} asks before the backup's own one goes, and changes nothing until it is agreed`, async () => {
      const { first, backup } = await pairWith(`secret-${verb}`, { [KEY]: THEIRS });
      const { save, sentTo } = recorded(first);
      const request = () => save(body as { values: Record<string, string> });
      const asked = await quietly(() => refusal(withAcceptedReplacements(null, request)));
      expect(asked.code).toBe("ext-stack-replaces");
      expect((asked.extra as { replaces: StackReplacement[] }).replaces).toEqual([secretRow(backup, verb)] as StackReplacement[]);
      for (const a of [first, backup]) expect(sentTo(a)).toEqual([]);
      expect(JSON.stringify([asked.message, asked.extra])).not.toContain("tok-");
      const done = await quietly(() => withAcceptedReplacements(accept(asked), request));
      expect([sentTo(first), sentTo(backup)]).toEqual([[sent], [sent]]);
      expect(done).toMatchObject({ ok: true, mirrored: true });
      expect(done.notSaved).toBeUndefined();
    }, 60_000);
  }

  test("an account with no secret there is not asked about, and gets it", async () => {
    const { first, backup } = await pairWith("secret-none", null);
    const { save, sentTo } = recorded(backup);
    const { asked, done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect(asked).toEqual([]);
    expect([sentTo(first), sentTo(backup)]).toEqual([[{ [KEY]: OURS }], [{ [KEY]: OURS }]]);
    expect(done.notSaved).toBeUndefined();
  }, 60_000);

  test("a secret set on the backup after the question is not overwritten, and the answer says so", async () => {
    const { first, backup } = await pairWith("secret-since", null);
    const { save, sentTo } = recorded(first, async (id, args, run) => {
      const done = await run();
      if (id === first.id && args.includes("--values-stdin")) await configure(backup, { [KEY]: THEIRS });
      return done;
    });
    const { asked, done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect(asked).toEqual([]);
    expect(sentTo(backup)).toEqual([]);
    expect(done.notSaved).toEqual([{ harnessId: backup.id, label: backup.id, message: "This account has a secret value of its own for API token, and nobody agreed to replace it. Nothing was saved on it." }]);
    expect(JSON.stringify(done)).not.toContain("tok-");
  }, 60_000);

  test("when the backup cannot be looked at, nothing is saved on it and the answer says it could not be told", async () => {
    const { first, backup } = await pairWith("secret-unknown", { [KEY]: THEIRS });
    const { save, sentTo } = recorded(first, (id, args, run) =>
      id === backup.id && args.includes("configure") ? Promise.resolve({ ok: false, exitCode: 1, message: "the keychain is locked" }) : run());
    const { asked, done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect(asked).toEqual([]);
    expect(sentTo(first)).toEqual([{ [KEY]: OURS }]);
    expect(sentTo(backup)).toEqual([]);
    expect(done.notSaved).toEqual([{
      harnessId: backup.id, label: backup.id,
      message: "Agetor could not tell whether this account has secret values of its own for this plugin, so it saved nothing on it. Claude Code said: the keychain is locked",
    }]);
  }, 60_000);

  test("an account that keeps its settings in the first one's folder has the same secret: nothing is asked or saved twice", async () => {
    const { first, backup } = await pairWith("secret-shared", null);
    await configure(first, { [KEY]: THEIRS });
    // A stack is not made of two such accounts, but an account's folder can be changed afterwards.
    db.run("UPDATE harnesses SET home = ? WHERE id = ?", [first.dir, backup.id]);
    const { save, sentTo } = recorded(first);
    const { asked, done } = await acceptingAll(() => save({ values: { [KEY]: OURS } }));
    expect(asked).toEqual([]);
    expect(sentTo(first)).toEqual([{ [KEY]: OURS }]);
    expect(sentTo(backup)).toEqual([]);
    expect(done.notSaved).toBeUndefined();
  }, 60_000);

  test("an option the plugin does not have is refused before anything is asked", async () => {
    const { first } = await pairWith("secret-wrong", { [KEY]: THEIRS });
    const refused = await quietly(() => refusal(withAcceptedReplacements(null, () => recorded(first).save({ values: { [KEY]: OURS, nope: "x" } }))));
    expect(refused).toMatchObject({ code: "invalid", message: `${REPORTS} has no option "nope".` });
  }, 60_000);
});

describe.skipIf(WIN)("a rule, folder or hook removed after it had replaced the backup's own", () => {
  const hook = (command: string) => ({ event: "Stop", matcher: "", config: { type: "command", command } });
  const hooksOf = (...commands: string[]) => ({ Stop: commands.map((command) => ({ hooks: [{ type: "command", command }] })) });
  const on = (a: Account, op: SettingsEditOp) => () => edits().edit({ kind: "user", harnessId: a.id }, op);
  const cases: { what: string; key: "permissions" | "hooks"; own: Json; add: SettingsEditOp; remove: SettingsEditOp; other: Json; left: Json }[] = [
    {
      what: "a rule", key: "permissions", own: { deny: ["Bash(rm *)"] }, other: { allow: ["Grep"] }, left: { allow: ["Grep"] },
      add: { kind: "rule-add", behavior: "allow", rule: "Read" }, remove: { kind: "rule-remove", behavior: "allow", rule: "Read" },
    },
    {
      what: "a folder", key: "permissions", own: { additionalDirectories: ["/work/own"] }, other: { allow: ["Grep"] }, left: { allow: ["Grep"] },
      add: { kind: "folder-add", folder: "/work/stack" }, remove: { kind: "folder-remove", folder: "/work/stack" },
    },
    {
      what: "a hook", key: "hooks", own: hooksOf("own"), other: hooksOf("kept"), left: hooksOf("kept"),
      add: { kind: "hook-add", entry: hook("stack") }, remove: { kind: "hook-remove", expect: hook("stack") },
    },
  ];
  for (const { what, key, own, add, remove, other, left } of cases) {
    test(`${what} the stack's Save had put over it: the first account keeps nothing of the setting, so the backup has its own back and the answer says so; an undo of the removal leaves it`, async () => {
      const { first, backup, st } = await copiedPair("remove", (_a, b) => write(b.settings, { [key]: own }));
      // Added through the manager, it leaves the backup's own (design B); the stack's Save replaces it and saves it first.
      expect((await acceptingAll(on(backup, add))).asked).toEqual([]);
      expect(read(backup.settings)[key]).toEqual(own);
      await mirrorAll(st);
      expect(read(backup.settings)[key]).not.toEqual(own);
      const { asked, done } = await acceptingAll(on(backup, remove));
      expect(asked).toEqual([]);
      expect(read(backup.settings)[key]).toEqual(own);
      expect(key in read(first.settings)).toBe(false);
      expect(done).toMatchObject({ changed: true, copied: true });
      expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} has its own ${key} back.`);
      // Its own again, so the undo puts the stack's back on the first account only, asks nothing, and names the backup's own.
      const undone = await acceptingAll(() => edits().undo(done.backupId!));
      expect(undone.asked).toEqual([]);
      expect(JSON.stringify(read(first.settings)[key])).toContain(what === "a rule" ? "Read" : "stack");
      expect(read(backup.settings)[key]).toEqual(own);
      expect(undone.done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: key }] });
      expect(await savedKeys(backup)).toEqual([]);
    }, 60_000);

    test(`${what}, while the stack has others: the backup's own is not back, and the answer says it is saved and how to get it`, async () => {
      const { first, backup } = await copiedPair("remove-left", (a, b) => {
        write(a.settings, { [key]: other });
        write(b.settings, { [key]: own });
      });
      // The stack was made over the backup's own entry: its value is the stack's, its own is saved.
      await acceptingAll(on(backup, add));
      const { done } = await acceptingAll(on(backup, remove));
      expect(read(first.settings)[key]).toMatchObject(left);
      expect(read(backup.settings)[key]).toEqual(read(first.settings)[key] as Json);
      expect(done.copied).toBe(true);
      expect(done.note).toBe(`${backup.id}’s own ${key} are saved, not back: the stack still has ${key}. Restore in the stack’s settings brings them back.`);
    }, 60_000);
  }

  test("only what the removal emptied goes: an empty list and another setting that were there stay", async () => {
    const removeRead: SettingsEditOp = { kind: "rule-remove", behavior: "allow", rule: "Read" };
    for (const [before, after] of [
      [{ allow: ["Read"], deny: [] }, { deny: [] }],
      [{ allow: ["Read"], defaultMode: "plan" }, { defaultMode: "plan" }],
      [{ allow: ["Read", "Grep"] }, { allow: ["Grep"] }],
    ] as [Json, Json][]) {
      const { first } = await copiedPair("remove-only", (a) => write(a.settings, { permissions: before, model: "opus" }));
      await acceptingAll(on(first, removeRead));
      expect(read(first.settings)).toEqual({ permissions: after, model: "opus" });
    }
  }, 60_000);

  test("nothing is said of an own entry the stack has too, and an account in no stack keeps its empty list", async () => {
    const { backup } = await copiedPair("remove-same", (a, b) => {
      write(a.settings, { permissions: { allow: ["Read", "Grep"] } });
      write(b.settings, { permissions: { allow: ["Grep"] } });
    });
    const { done } = await acceptingAll(on(backup, { kind: "rule-remove", behavior: "allow", rule: "Read" }));
    expect(done.note).toBeUndefined();
    const alone = account("remove-alone");
    write(alone.settings, { permissions: { allow: ["Read"] } });
    await on(alone, { kind: "rule-remove", behavior: "allow", rule: "Read" })();
    expect(read(alone.settings)).toEqual({ permissions: { allow: [] } });
  }, 60_000);
});

describe.skipIf(WIN)("an undo of a change made over the backup's own rules or hooks", () => {
  // Design B: such a change never replaces them, so its undo has nothing to give back; what a Save replaced is given back by the
  // tests of `giveBack` above ("the stack's Save says which of the backup's own entries it replaced…").
  test("leaves the backup its own, before and after, asking nothing; the first account has what it had before", async () => {
    const hook = (command: string) => ({ event: "Stop", matcher: "", config: { type: "command", command } });
    const hooksOf = (command: string) => ({ Stop: [{ hooks: [{ type: "command", command }] }] });
    for (const [key, before, own, op] of [
      ["permissions", { allow: ["Grep"] }, { allow: ["Edit"] }, { kind: "rule-add", behavior: "allow", rule: "Read" }],
      ["permissions", { allow: ["Grep"] }, { additionalDirectories: ["/work/own"] }, { kind: "folder-add", folder: "/work/stack" }],
      ["hooks", hooksOf("first"), hooksOf("own"), { kind: "hook-add", entry: hook("stack") }],
    ] as [string, Json, Json, SettingsEditOp][]) {
      const { first, backup } = await copiedPair("give-back", (a) => write(a.settings, { [key]: before }));
      write(backup.settings, { [key]: own });
      const { asked, done } = await acceptingAll(() => edits().edit({ kind: "user", harnessId: backup.id }, op));
      expect([asked, read(backup.settings)[key]], op.kind).toEqual([[], own]);
      expect(read(first.settings)[key]).not.toEqual(before);
      expect(done, op.kind).toMatchObject({ changed: true, copied: false, kept: [{ harnessId: backup.id, text: key }] });
      const undone = await acceptingAll(() => edits().undo(done.backupId!));
      expect(undone.asked).toEqual([]);
      expect([read(first.settings)[key], read(backup.settings)[key]], op.kind).toEqual([before, own]);
      expect(await savedKeys(backup), op.kind).toEqual([]);
    }
  }, 60_000);
});

/** The row and the saved original that Agetor 1.3.0 leaves: the hash of all `value` had when it copied, and nothing of its parts. */
async function releasedRow(b: Account, stackId: string, rel: string, key: string, value: unknown, saved?: unknown): Promise<void> {
  const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Json)[k])}`).join(",")}}` : JSON.stringify(v);
  const backupRef = saved === undefined ? null : await writeKeyBackups(b.id, rel, { ...(await readKeyBackups(b.id, rel)), [key]: saved });
  await mirrorProvenance.upsert({
    harnessId: b.id, stackId, scope: "key", path: rel, key, valueHash: createHash("sha256").update(canonical(value)).digest("hex"),
    srcMtimeMs: null, srcSize: null, preexisted: saved !== undefined, backupRef, updatedAt: 1,
  });
}

/** One change of the first account's settings through the manager. */
const settingsSet = (first: Account, doc: Json, opts: object = {}) =>
  makeAccountWrite().withCopy(first.id, async () => write(first.settings, doc), { predict: { "settings.json": () => doc }, ...opts });

describe.skipIf(WIN)("a backup that had set the changed value itself", () => {
  const hook = (command: string) => ({ event: "Stop", matcher: "", config: { type: "command", command } });
  const hooksOf = (...groups: string[][]) => ({ Stop: groups.map((g) => ({ hooks: g.map((command) => ({ type: "command", command })) })) });
  type Case = { what: string; key: string; named: string; op: SettingsEditOp; before: unknown; own: unknown; alone: unknown };
  const cases: Case[] = [
    { what: "a rule", key: "permissions", named: "permissions", op: { kind: "rule-add", behavior: "allow", rule: "Read" }, before: { allow: ["Grep"] }, own: { allow: ["Grep", "Read"] }, alone: { allow: ["Read"] } },
    { what: "a deny", key: "permissions", named: "permissions", op: { kind: "rule-add", behavior: "deny", rule: "Read" }, before: { allow: ["Grep"] }, own: { allow: ["Grep"], deny: ["Read"] }, alone: { deny: ["Read"] } },
    { what: "a skill switch", key: "skillOverrides", named: "skill notes", op: { kind: "skill-state", name: "notes", state: "off" }, before: { notes: "name-only" }, own: { notes: "off" }, alone: { notes: "off" } },
    { what: "a hook", key: "hooks", named: "hooks", op: { kind: "hook-add", entry: hook("y") }, before: hooksOf(["x"]), own: hooksOf(["x", "y"]), alone: hooksOf(["y"]) },
  ];
  for (const { what, key, named, op, before, own, alone } of cases) {
    for (const copied of [true, false]) {
      test(`${what}, ${copied ? "over the stack's value" : "where the stack had none"}: the undo leaves it, and says that it was kept, not that it is back`, async () => {
        const { first, backup } = await copiedPair("equal", (a) => write(a.settings, copied ? { [key]: before } : {}));
        const mine = copied ? own : alone;
        write(backup.settings, { [key]: mine });
        const { asked, done } = await acceptingAll(() => edits().edit({ kind: "user", harnessId: first.id }, op));
        expect([asked, done.copied, done.note]).toEqual([[], true, undefined]);
        expect(read(first.settings)[key]).toEqual(mine);
        // Something else the undo's copy brings along does not make it "back".
        write(backup.settings, { ...read(backup.settings), env: { OWN: "1" } });
        const undone = await acceptingAll(() => edits().undo(done.backupId!));
        expect(undone.asked).toEqual([]);
        expect([read(first.settings)[key], read(backup.settings)[key]]).toEqual([copied ? before : undefined, mine]);
        expect(undone.done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: named === "skill notes" ? "notes" : named }] });
        expect(undone.done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own ${named}: the copy left it as it was.`);
      }, 60_000);
    }
  }

  test("a skill switched on again on the stack stays off there, and the answer says so", async () => {
    const { first, backup } = await copiedPair("equal-on", (a) => write(a.settings, { skillOverrides: { notes: "name-only" } }));
    write(backup.settings, { skillOverrides: { notes: "off" } });
    const set = (state: "on" | "off") => acceptingAll(() => edits().edit({ kind: "user", harnessId: first.id }, { kind: "skill-state", name: "notes", state }));
    await set("off");
    const { done } = await set("on");
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "off" });
    expect(done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, kind: "skill", text: "notes" }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own skill notes: the copy left it as it was.`);
  }, 60_000);

  test("an option cleared on the stack that the backup had set itself stays there, and is named; its other options are not", async () => {
    const options = (o: Json) => ({ pluginConfigs: { "x@m": { options: o } } });
    const { first, backup } = await copiedPair("equal-part", (a) => write(a.settings, options({ k: 0, z: 1 })));
    write(backup.settings, options({ k: 1, z: 1, mine: 1 }));
    await acceptingAll(() => settingsSet(first, options({ k: 1, z: 1 })));
    const { done } = await acceptingAll(() => settingsSet(first, options({ z: 1 })));
    expect(read(backup.settings)).toEqual(options({ k: 1, z: 1, mine: 1 }));
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own pluginConfigs: the copy left it as it was.`);
    const z = (await acceptingAll(() => settingsSet(first, options({ y: 1 })))).done;
    expect(read(backup.settings)).toEqual(options({ k: 1, y: 1, mine: 1 }));
    expect(z).toMatchObject({ copied: true, kept: [] });
    expect(z.note).toBeUndefined();
  }, 60_000);

  test("a rule only a third account had lacked: copied to it, with no undo; the backup that had it like the stack has nothing saved, and gets nothing back", async () => {
    const [first, backup, third] = ["first", "backup", "third"].map((role) => account(`equal-third-${role}`)) as [Account, Account, Account];
    write(first.settings, { permissions: { allow: ["Grep"] } });
    await mirrorAll(await stack(first, backup, third));
    for (const a of [first, backup]) write(a.settings, { permissions: { allow: ["Grep", "Read"] } });
    const { asked, done } = await acceptingAll(() => ruleAdd(first, "Read"));
    // Design B records nothing of the backup's own value that is the same as the stack's, so the first account's file is all an
    // undo could change, and it had the rule already: there is no undo.
    expect(asked).toEqual([]);
    expect(done).toEqual({ changed: true, copied: true, backupId: null, note: `${first.id} had this already. It was copied to ${third.id} now.` });
    expect([read(backup.settings).permissions, read(third.settings).permissions]).toEqual([{ allow: ["Grep", "Read"] }, { allow: ["Grep", "Read"] }]);
    expect(await savedKeys(backup)).toEqual([]);
    // When the first account drops the setting, the backup keeps what it had set itself: nothing comes "back".
    const dropped = (await acceptingAll(() => settingsSet(first, {}))).done;
    expect(read(backup.settings).permissions).toEqual({ allow: ["Grep", "Read"] });
    expect(dropped.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own permissions: the copy left it as it was.`);
  }, 60_000);

  test("a backup whose settings file is a link does not get the change: what is in it is not called its own", async () => {
    const { first, backup } = await copiedPair("equal-link", (a) => write(a.settings, { permissions: { allow: ["Grep"] } }));
    renameSync(backup.settings, `${backup.settings}.real`);
    symlinkSync(`${backup.settings}.real`, backup.settings);
    const { disclaimEnabled, getDisclaimSwitch, setDisclaimSwitch } = await import("../disclaim.ts");
    const was = getDisclaimSwitch();
    try {
      // Off: the answer reads an account's file through a link, which the mirror never does.
      setDisclaimSwitch(false);
      expect(disclaimEnabled()).toBe(false);
      const { done } = await acceptingAll(() => settingsSet(first, {}));
      expect(read(backup.settings).permissions).toEqual({ allow: ["Grep"] });
      expect(done).toMatchObject({ copied: false, kept: [], note: `Saved on ${first.id}. ${backup.id} did not get settings.json.` });
    } finally {
      setDisclaimSwitch(was);
    }
  }, 60_000);

  test("S18: a settings file that could not be merged at all is said not to have arrived, not to have been kept", async () => {
    const [first, backup] = [account("broken-first"), account("broken-backup")];
    write(first.settings, {});
    writeFileSync(backup.settings, "{ not json");
    await stack(first, backup);
    const { done } = await acceptingAll(() => settingsSet(first, { permissions: { allow: ["Read"] } }));
    expect(readFileSync(backup.settings, "utf8")).toBe("{ not json");
    expect(done).toMatchObject({ copied: false, kept: [], note: `Saved on ${first.id}. ${backup.id} did not get settings.json.` });
  }, 60_000);

  test("S18: an entry the copy cannot bring is not called the backup's own when the backup has none; one it has is", async () => {
    for (const own of [undefined, { type: "command", command: "mine" }]) {
      const [first, backup] = [account("nocmd-first"), account("nocmd-backup")];
      write(first.settings, {});
      write(backup.settings, own ? { statusLine: own } : {});
      await stack(first, backup);
      // Claude refuses a status line without its command, so the mirror never writes one.
      const { done } = await acceptingAll(() => settingsSet(first, { statusLine: { padding: 1 } }));
      expect(read(backup.settings)).toEqual(own ? { statusLine: own } : {});
      expect(done).toMatchObject({ copied: false });
      expect(done.note).toBe(own
        ? `Saved on ${first.id}. ${backup.id} kept its own statusLine: the copy left it as it was.`
        : `Saved on ${first.id}. ${backup.id} did not get statusLine.`);
      expect(done.reached).toBeUndefined();
    }
  }, 60_000);

  test("S18: an entry of another file that went back to being the same as the stack's is not said to be the backup's own again", async () => {
    const { first, backup } = await copiedPair("gone-back-same", (a, b) => {
      write(b.settings, { env: { X: "same" } });
      write(a.settings, { env: { X: "same" } });
    });
    const server = { mcpServers: { s: { command: "x" } } };
    const { done } = await acceptingAll(() => makeAccountWrite({
      mirror: async (st, opts = {}) => {
        const run = await mirrorStack(st, { ...opts, keepOwn: true });
        // What the mirror says when an account's own value, of a file the change is not about, is its own again.
        return { ...run, fates: [...(run.fates ?? []), { harnessId: backup.id, rel: "settings.json:env.X", fate: "given-back" as const }] };
      },
    }).withCopy(first.id, async () => write(first.claudeJson, server), { predict: { ".claude.json": () => server }, touched: ["settings.json"] }));
    expect(done.note).toBeUndefined();
    expect(done).toMatchObject({ copied: true });
  }, 60_000);

  test("S15: files of something else that came with the copy are not the change", async () => {
    const { first, backup } = await copiedPair("other-files", async (a, b) => {
      await installedInTerminal(a);
      write(b.settings, { env: { X: "same" } });
    });
    // The plugin's files are gone from the backup, which has the variable already: the copy brings the files, and nothing of the change.
    rmSync(path.join(backup.dir, "plugins"), { recursive: true, force: true });
    const { done } = await acceptingAll(() => settingsSet(first, { ...read(first.settings), env: { X: "same" } }));
    expectLoadable(backup);
    expect(done.reached).toEqual([backup.id]);
    expect(done.wrote).toBeUndefined();
  }, 60_000);

  test("S9: what a backup had is looked at when its turn comes: a value somebody else wrote there in between is not this change's", async () => {
    const { first, backup } = await copiedPair("turn");
    const free = Promise.withResolvers<void>();
    // Something else is writing the backup: it sets the very value before the copy's turn.
    const ahead = withAccountConfigLock(backup.id, async () => {
      await free.promise;
      write(backup.settings, { env: { X: "1" } });
    });
    const copying = Promise.withResolvers<void>();
    // The first account has another variable, which this change is not about.
    write(first.settings, { env: { Y: "2" } });
    const next = { env: { X: "1", Y: "2" } };
    const change = acceptingAll(() => makeAccountWrite({
      mirror: async (st, opts = {}) => {
        const run = mirrorStack(st, { ...opts, keepOwn: true });
        copying.resolve();
        return run;
      },
    }).withCopy(first.id, async () => write(first.settings, next), { predict: { "settings.json": () => next } }));
    await copying.promise;
    free.resolve();
    await ahead;
    const { done } = await change;
    expect(read(backup.settings)).toEqual(next);
    expect(done.reached).toEqual([backup.id]);
    expect(done.wrote).toBeUndefined();
  }, 60_000);

  for (const joins of ["joins", "takes another's place"] as const) {
    test(`S17: a backup that ${joins} while the change is made says nothing of what the change touched`, async () => {
      const [first, there, joined] = [account("joined-first"), account("joined-there"), account("joined-new")];
      write(first.settings, { env: { OLD: "stack" }, statusLine: { type: "command", command: "stack" } });
      for (const a of [there, joined]) write(a.settings, { env: { OLD: "mine" } });
      const st = await stack(first, there);
      const doc = { ...read(first.settings), permissions: { allow: ["Read"] } };
      const { done } = await acceptingAll(() => makeAccountWrite().withCopy(first.id, async () => {
        write(first.settings, doc);
        await harnessStacks.update(st.id, { members: joins === "joins" ? [first.id, there.id, joined.id] : [first.id, joined.id] });
      }, { predict: { "settings.json": () => doc } }));
      const others = joins === "joins" ? [there, joined] : [joined];
      for (const a of others) expect(read(a.settings)).toMatchObject({ env: { OLD: "mine" }, permissions: { allow: ["Read"] } });
      // Their own variable has nothing to do with the rule.
      expect(done).toMatchObject({ copied: true, kept: [] });
      expect(done.note).toBeUndefined();
      expect(done.reached).toEqual(others.map((a) => a.id));
    }, 60_000);
  }

  test("a copy that failed for an account says only that, also where the account had the dropped value itself", async () => {
    const { first, backup } = await copiedPair("equal-failed", (a) => write(a.settings, { permissions: { allow: ["Grep"] } }));
    const done = await quietly(() => makeAccountWrite({ mirror: async () => { throw new Error("disk full"); } })
      .withCopy(first.id, async () => write(first.settings, {}), { predict: { "settings.json": () => ({}) } }));
    expect(done).toMatchObject({ copied: false, kept: [], note: `Saved on ${first.id}. It was not copied to ${backup.id}.` });
  }, 60_000);

  test("in safe mode, what an earlier copy wrote there is not called the backup's own when the first account drops a part of it", async () => {
    const { first, backup, st } = await copiedPair("equal-safe", (a) => write(a.settings, { permissions: { allow: ["Grep"], deny: ["Read"] } }));
    await harnessStacks.update(st.id, { mirrorMode: "safe" });
    const { done } = await acceptingAll(() => settingsSet(first, { permissions: { allow: ["Grep"] } }));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Grep"], deny: ["Read"] });
    expect(done.kept).toEqual([]);
    expect(done.note ?? "").not.toContain("its own");
  }, 60_000);

  test("what an undo gives back is not asked about, before the change or after it; without the list it is kept, unasked too", async () => {
    const options = (o: Json) => ({ pluginConfigs: { "x@m": { options: o } } });
    const { first, backup } = await copiedPair("equal-ask", (a) => write(a.settings, options({ k: 0 })));
    write(backup.settings, options({ k: 1, mine: 1 }));
    // The change also brings a part the backup did not have, so its entry is written and the part it had set the same is saved.
    const { done } = await acceptingAll(() => settingsSet(first, options({ k: 1, more: 1 })));
    expect(done.replaced).toEqual([{ harnessId: backup.id, file: "settings.json", key: "pluginConfigs", original: expect.any(String), parts: [["x@m", "options", "k"]] }]);
    expect(read(backup.settings)).toEqual(options({ k: 1, more: 1, mine: 1 }));
    const undone = await quietly(() => withAcceptedReplacements(null, () => settingsSet(first, options({ k: 0 }), { giveBack: JSON.parse(JSON.stringify(done.replaced)) })));
    expect(read(backup.settings)).toEqual(options({ k: 1, mine: 1 }));
    expect(undone.note).toBe(`Saved on ${first.id}. ${backup.id} kept only its own part of pluginConfigs.`);
    // An entry that is right already is not the stack's to take: nothing is saved of it, and the undo needs no list (S16).
    const { first: same, backup: had } = await copiedPair("equal-ask-same", (x) => write(x.settings, options({ k: 0 })));
    write(had.settings, options({ k: 1, mine: 1 }));
    expect((await acceptingAll(() => settingsSet(same, options({ k: 1 })))).done.replaced).toBeUndefined();
    const back = await quietly(() => withAcceptedReplacements(null, () => settingsSet(same, options({ k: 0 }))));
    expect(read(had.settings)).toEqual(options({ k: 1, mine: 1 }));
    expect(back.note).toBe(`Saved on ${same.id}. ${had.id} kept its own pluginConfigs: the copy left it as it was.`);
    // Without the list its own part would be lost: a change of the manager leaves the whole entry instead, and names it (design B).
    const { first: a, backup: b } = await copiedPair("equal-ask-no-list", (x) => write(x.settings, options({ k: 0 })));
    write(b.settings, options({ k: 1, mine: 1 }));
    await acceptingAll(() => settingsSet(a, options({ k: 1 })));
    const noList = await acceptingAll(() => settingsSet(a, options({ k: 0 })));
    expect(noList.asked).toEqual([]);
    expect(read(b.settings)).toEqual(options({ k: 1, mine: 1 }));
    expect(noList.done).toMatchObject({ copied: false, kept: [{ harnessId: b.id, text: "pluginConfigs" }] });
  }, 60_000);

  test("a rule every account has by now, while one cannot be reached: nothing was changed, so there is no undo", async () => {
    const [first, backup, third] = ["first", "backup", "third"].map((role) => account(`equal-had-${role}`)) as [Account, Account, Account];
    write(first.settings, { permissions: { allow: ["Grep"] } });
    await mirrorAll(await stack(first, backup, third));
    for (const a of [first, backup]) write(a.settings, { permissions: { allow: ["Grep", "Read"] } });
    writeFileSync(third.settings, "{ broken");
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(done).toMatchObject({ changed: false, copied: false, backupId: null });
    expect(done.note).toContain(third.id);
  }, 60_000);
});

describe.skipIf(WIN)("a value Agetor 1.3.0 copied, that the backup's user edited since", () => {
  /** The stack as 1.3.0 left it: `has` is what the backup holds, and `saved` what it had before the stack. */
  async function released(name: string, key: string, stackHas: unknown, has: unknown, saved?: unknown) {
    const [first, backup] = [account(`${name}-first`), account(`${name}-backup`)];
    write(first.settings, { [key]: stackHas });
    write(backup.settings, { [key]: has });
    const st = await stack(first, backup);
    await releasedRow(backup, st.id, "settings.json", key, has, saved);
    return { first, backup };
  }
  const line = (o: Json = {}) => ({ type: "command", command: "stack", ...o });

  test("a rule: one it edited, and one it took out, are as the user left them; what cannot be told is said to be", async () => {
    const edited = await released("old-rule", "autoMode", { soft_deny: ["s"] }, { allow: ["edited"], soft_deny: ["s"] }, { allow: ["own"] });
    expect((await acceptingAll(() => ruleAdd(edited.first, "Read"))).done.note).toBeUndefined();
    expect(read(edited.backup.settings).autoMode).toEqual({ allow: ["edited"], soft_deny: ["s"] });
    const gone = await released("old-rule-gone", "autoMode", { soft_deny: ["s"] }, { soft_deny: ["s"] }, { allow: ["own"] });
    const { done } = await acceptingAll(() => ruleAdd(gone.first, "Read"));
    expect(done.note).toBeUndefined();
    await acceptingAll(() => edits().undo(done.backupId!));
    expect(read(gone.backup.settings).autoMode).toEqual({ soft_deny: ["s"] });
    // The first account drops all of it at once: which part is the backup's own is not known any more.
    const unsure = await released("old-rule-unsure", "autoMode", { soft_deny: ["s"] }, { allow: ["edited"], soft_deny: ["s"] }, { allow: ["own"] });
    const dropped = (await acceptingAll(() => settingsSet(unsure.first, {}))).done;
    expect(read(unsure.backup.settings).autoMode).toEqual({ allow: ["edited"], soft_deny: ["s"] });
    expect(dropped).toMatchObject({ copied: false, kept: [] });
    expect(dropped.note).toBe(`Saved on ${unsure.first.id}. ${unsure.backup.id} still has autoMode as before, because Agetor cannot tell what of that is its own.`);
  }, 60_000);

  test("a status line's padding: saved when nothing is left to pad, back with the stack's next one, and kept beside the backup's own command", async () => {
    const { first, backup } = await released("old-line", "statusLine", line(), line({ padding: 3 }));
    const { done } = await acceptingAll(() => settingsSet(first, {}));
    expect(read(backup.settings).statusLine).toBeUndefined();
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. What ${backup.id} had added to statusLine means nothing alone: it is saved, and comes back with the stack’s next one.`);
    await acceptingAll(() => settingsSet(first, { statusLine: line() }));
    expect(read(backup.settings).statusLine).toEqual(line({ padding: 3 }));
    const own = await released("old-line-own", "statusLine", line(), line({ padding: 3 }), line({ command: "own", padding: 1 }));
    const back = (await acceptingAll(() => settingsSet(own.first, {}))).done;
    expect(read(own.backup.settings).statusLine).toEqual(line({ command: "own", padding: 3 }));
    expect(back).toMatchObject({ copied: true, kept: [] });
    expect(back.note).toBe(`Saved on ${own.first.id}. ${own.backup.id} has its own statusLine back.`);
  }, 60_000);

  test("a marketplace's autoUpdate: removed with the marketplace it belongs to, saved, and said to be", async () => {
    const { first, backup, st } = await copiedPair("old-market", (a) => withMarketplace(a));
    const record = { ...(read(knownFile(backup))[MARKET] as Json), autoUpdate: true };
    write(knownFile(backup), { [MARKET]: record });
    await releasedRow(backup, st.id, "plugins/known_marketplaces.json", MARKET, record);
    const { done: added } = await acceptingAll(() => pluginsAsked(first.id).install({ harness: first.id }, { plugin: PLUGIN, scope: "user" }));
    expect(added.note).toBeUndefined();
    expect((read(knownFile(backup))[MARKET] as Json).autoUpdate).toBe(true);
    const { done } = await acceptingAll(() => pluginsAsked(first.id).removeMarketplace({ harness: first.id }, MARKET));
    expect(read(knownFile(backup))).toEqual({});
    expect(done.note).toContain(`What ${backup.id} had added to marketplace ${MARKET} (record) means nothing alone: it is saved, and comes back with the stack’s next one.`);
  }, 60_000);

  test("a member it deleted does not come back: not with the stack's change of another one, its undo, nor once the stack has none", async () => {
    const { first, backup } = await released("old-gone", "attribution", { pr: "p" }, { pr: "p" }, { commit: "own" });
    // The backup holds what 1.3.0 wrote there, recorded whole: what of it is the backup's own cannot be told (1.3.0 renewed the
    // hash over the backup's additions too). Design B leaves it, asks nothing, and does not call it the backup's own; the stack's
    // Save replaces it.
    const changed = await acceptingAll(() => settingsSet(first, { attribution: { pr: "new" } }));
    expect(changed.asked).toEqual([]);
    expect(read(backup.settings).attribution).toEqual({ pr: "p" });
    expect(changed.done).toMatchObject({ copied: false, kept: [] });
    expect(changed.done.note).toBe(`Saved on ${first.id}. ${backup.id} still has attribution as before, because Agetor cannot tell what of that is its own.`);
    const { done } = await acceptingAll(() => settingsSet(first, { attribution: { pr: "p" } }));
    expect(done.note).toBeUndefined();
    expect(read(backup.settings).attribution).toEqual({ pr: "p" });
    await acceptingAll(() => settingsSet(first, {}));
    expect(JSON.stringify(read(backup.settings))).not.toContain("own");
    const pad = await released("old-gone-line", "statusLine", line(), line(), line({ command: "own", padding: 1 }));
    expect((await acceptingAll(() => settingsSet(pad.first, {}))).done.note).toBe(`Saved on ${pad.first.id}. ${pad.backup.id} has its own statusLine back.`);
    expect(read(pad.backup.settings).statusLine).toEqual(line({ command: "own" }));
  }, 60_000);

  test("only what is the backup's own of an edited value is kept, and the answer does not say that nothing went", async () => {
    const { first, backup } = await copiedPair("part-left", (a) => write(a.settings, { attribution: { pr: "p", commit: "c" } }));
    write(backup.settings, { attribution: { pr: "p", commit: "edited" } });
    const { done } = await acceptingAll(() => settingsSet(first, {}));
    expect(read(backup.settings).attribution).toEqual({ commit: "edited" });
    expect(done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: "attribution" }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept only its own part of attribution.`);
  }, 60_000);
});

describe.skipIf(WIN)("what the first account had already", () => {
  test("something else of the file that the copy brought is not the change", async () => {
    const { first, backup } = await copiedPair("had-else", (a) => write(a.settings, { permissions: { allow: ["Read"] } }));
    write(first.settings, { permissions: { allow: ["Read"] }, env: { NEW: "1" } });
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(read(backup.settings).env).toEqual({ NEW: "1" });
    expect(done).toMatchObject({ changed: false, copied: true, backupId: null });
    expect(done.note).toBeUndefined();
  }, 60_000);

  test("what a backup got back because of something else is said, and is not the change either", async () => {
    const { first, backup } = await copiedPair("had-back", (a, b) => {
      write(a.settings, { permissions: { allow: ["Read"] }, env: { X: "stack" } });
      write(b.settings, { env: { X: "own" } });
    });
    write(first.settings, { permissions: { allow: ["Read"] } });
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(read(backup.settings).env).toEqual({ X: "own" });
    expect(done).toMatchObject({ changed: false, note: `${first.id} had this already. ${backup.id} has its own env X back.` });
  }, 60_000);

  test("a rule it lacked: its undo can be made once, the second time it is refused and changes nothing", async () => {
    // A change the first account had has no undo under design B (the tests below), so the undo here is of one it lacked. Its saved
    // original is kept, and the first account's file no longer holds what the edit wrote, so the second undo is refused as such.
    const { first, backup } = await copiedPair("had-undo", (a) => write(a.settings, { permissions: { allow: ["Read"] } }));
    const { asked, done } = await acceptingAll(() => ruleAdd(first, "Grep"));
    expect(asked).toEqual([]);
    expect([read(first.settings).permissions, read(backup.settings).permissions]).toEqual([{ allow: ["Read", "Grep"] }, { allow: ["Read", "Grep"] }]);
    expect((await acceptingAll(() => edits().undo(done.backupId!))).done).toMatchObject({ copied: true });
    expect([read(first.settings).permissions, read(backup.settings).permissions]).toEqual([{ allow: ["Read"] }, { allow: ["Read"] }]);
    expect((await quietly(() => refusal(edits().undo(done.backupId!)))).code).toBe("ext-settings-conflict");
    expect([read(first.settings).permissions, read(backup.settings).permissions]).toEqual([{ allow: ["Read"] }, { allow: ["Read"] }]);
  }, 60_000);

  test("a rule it had, while the backup's file cannot be read: nothing was changed, so there is no undo, and the backup is left as it is", async () => {
    // Design B: a change the first account had has an undo only where its copy put something over a backup's own, which a change
    // of the manager never does now; so an undo whose copy failed has nothing to be made again.
    const { first, backup } = await copiedPair("had-undo-failed", (a) => write(a.settings, { permissions: { allow: ["Read"] } }));
    write(backup.settings, { permissions: { allow: ["Edit"] } });
    const good = readFileSync(backup.settings, "utf8");
    writeFileSync(backup.settings, "{ broken");
    const { asked, done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ changed: false, copied: false, backupId: null });
    expect(done.note).toContain(backup.id);
    expect(readFileSync(backup.settings, "utf8")).toBe("{ broken");
    writeFileSync(backup.settings, good);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
  }, 60_000);

  const others: [string, Json, SettingsEditOp][] = [
    ["a hook", { hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } }, { kind: "hook-add", entry: { event: "Stop", matcher: "", config: { type: "command", command: "x" } } }],
    ["a skill that is on", {}, { kind: "skill-state", name: "notes", state: "on" }],
  ];
  for (const [what, settings, op] of others) {
    test(`${what} it had, while a backup has its own of another setting: the copy leaves that, so nothing is asked, changed or said, and there is no undo`, async () => {
      const { first, backup } = await copiedPair("had-over", (a) => write(a.settings, settings));
      write(first.settings, { ...settings, permissions: { allow: ["Grep"] } });
      write(backup.settings, { ...settings, permissions: { deny: ["Read(.env)"] } });
      const { asked, done } = await acceptingAll(() => edits().edit({ kind: "user", harnessId: first.id }, op));
      expect(asked).toEqual([]);
      expect(read(backup.settings).permissions).toEqual({ deny: ["Read(.env)"] });
      expect(done).toEqual({ changed: false, backupId: null, copied: true });
      expect(await savedKeys(backup)).toEqual([]);
    }, 60_000);
  }
});

describe.skipIf(WIN)("a skill switched on while another account keeps it off", () => {
  const on = (a: Account) => acceptingAll(() => edits().edit({ kind: "user", harnessId: a.id }, { kind: "skill-state", name: "notes", state: "on" }));

  test("the account that has a switch of its own is named, also when the first one had none", async () => {
    const { first, backup } = await copiedPair("skill-own");
    write(backup.settings, { skillOverrides: { notes: "off" } });
    const { done } = await on(first);
    expect(read(backup.settings).skillOverrides).toEqual({ notes: "off" });
    expect(done).toMatchObject({ changed: false, copied: false, kept: [{ harnessId: backup.id, label: backup.id, kind: "skill", text: "notes" }] });
    expect(done.note).toBe(`${backup.id} still has its own switch for this skill, so it is not on there.`);
  }, 60_000);

  test("a switch of its own that says on keeps nothing off", async () => {
    const { first, backup } = await copiedPair("skill-says-on");
    write(backup.settings, { skillOverrides: { notes: "on" } });
    const { done } = await on(first);
    expect(done).toMatchObject({ changed: false, copied: true });
    expect(done.note).toBeUndefined();
  }, 60_000);

  test("one the copy named already is named once, and an account without a switch not at all", async () => {
    const { first, backup } = await copiedPair("skill-named", (a) => write(a.settings, { skillOverrides: { notes: "name-only" } }));
    write(backup.settings, { skillOverrides: { notes: "off" } });
    const { done } = await on(first);
    expect(done).toMatchObject({ copied: false, note: `Saved on ${first.id}. ${backup.id} kept its own skill notes: the copy left it as it was.` });
    expect(done.kept).toHaveLength(1);
    const none = await copiedPair("skill-none", (a) => write(a.settings, { skillOverrides: { notes: "off" } }));
    expect((await on(none.first)).done).toMatchObject({ changed: true, copied: true });
    expect((await on(none.first)).done.note).toBeUndefined();
  }, 60_000);
});

describe.skipIf(WIN)("an undo that cannot reach an account its change reached", () => {
  async function threeWithRule(name: string) {
    const [first, backup, third] = ["first", "backup", "third"].map((role) => account(`${name}-${role}`)) as [Account, Account, Account];
    write(first.settings, {});
    const st = await harnessStacks.create({ label: `stack-${first.id}`, kind: "claude-code", members: [first.id, backup.id, third.id], mirrorMode: "full" });
    await mirrorAll(st);
    const { done } = await acceptingAll(() => ruleAdd(backup, "Bash(rm *)"));
    for (const a of [backup, third]) expect(read(a.settings).permissions).toEqual({ allow: ["Bash(rm *)"] });
    return { first, backup, third, st, id: done.backupId! };
  }
  const said = (first: Account, ...left: Account[]) =>
    `Undone on ${first.id}. ${left.map((a) => a.id).join(" and ")} got this change and ${left.length === 1 ? "is" : "are"} no longer in its stack, so the undo did not reach ${left.length === 1 ? "it" : "them"}: take the change out there by hand.`;

  test("an account that left the stack is named; the ones still in it have the undo", async () => {
    const { first, backup, third, st, id } = await threeWithRule("left");
    await harnessStacks.update(st.id, { members: [first.id, third.id] });
    const { done } = await acceptingAll(() => edits().undo(id));
    expect([first, backup, third].map((a) => read(a.settings).permissions)).toEqual([undefined, { allow: ["Bash(rm *)"] }, undefined]);
    expect(done).toMatchObject({ copied: false, stacked: true });
    expect(done.note).toBe(said(first, backup));
  }, 60_000);

  test("a stack that was deleted: every account the change reached is named", async () => {
    const { first, backup, third, st, id } = await threeWithRule("gone");
    await harnessStacks.delete(st.id);
    const { done } = await acceptingAll(() => edits().undo(id));
    expect(read(first.settings).permissions).toBeUndefined();
    expect(done).toMatchObject({ copied: false, stacked: true });
    expect(done.note).toBe(said(first, backup, third));
  }, 60_000);

  test("a stack in safe mode copies no rules, so nobody is said to have the change", async () => {
    const { first, st } = await copiedPair("left-safe", undefined, "safe");
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    await harnessStacks.delete(st.id);
    const undone = await acceptingAll(() => edits().undo(done.backupId!));
    expect(read(first.settings).permissions).toBeUndefined();
    expect(undone.done).toMatchObject({ copied: true, stacked: false });
    expect(undone.done.note).toBeUndefined();
  }, 60_000);

  test("an account that had set the same itself is not told to take it out", async () => {
    const [first, backup, third] = ["first", "backup", "third"].map((role) => account(`left-equal-${role}`)) as [Account, Account, Account];
    write(first.settings, { permissions: { allow: ["Grep"] } });
    const st = await stack(first, backup, third);
    await mirrorAll(st);
    write(backup.settings, { permissions: { allow: ["Grep", "Read"] } });
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    await harnessStacks.delete(st.id);
    const undone = (await acceptingAll(() => edits().undo(done.backupId!))).done;
    expect(undone.note).toBe(said(first, third));
  }, 60_000);

  test("one that had set the changed value itself, out of the stack now: the undo leaves it, and tells it neither that it got the change nor that something is not back", async () => {
    // Design B: a change of the manager replaces nothing of a backup's own, so nothing of it can be left "not back" by an undo.
    const { first, backup, st } = await copiedPair("left-over", (a) => write(a.settings, { skillOverrides: { notes: "name-only" } }));
    write(backup.settings, { skillOverrides: { notes: "off" } });
    const { asked, done } = await acceptingAll(() => edits().edit({ kind: "user", harnessId: first.id }, { kind: "skill-state", name: "notes", state: "off" }));
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ changed: true, copied: true });
    await harnessStacks.delete(st.id);
    const undone = (await acceptingAll(() => edits().undo(done.backupId!))).done;
    expect([read(first.settings).skillOverrides, read(backup.settings).skillOverrides]).toEqual([{ notes: "name-only" }, { notes: "off" }]);
    expect(undone).toMatchObject({ copied: true, stacked: false, kept: [] });
    expect(undone.note).toBeUndefined();
  }, 60_000);

  test("in safe mode an account with its own skill switch keeps it through the rule and its undo, and is not said to have the rule", async () => {
    const { first, backup } = await copiedPair("over-safe", (a) => write(a.settings, {}), "safe");
    write(first.settings, { permissions: { allow: ["Grep"] }, skillOverrides: { notes: "name-only" } });
    write(backup.settings, { skillOverrides: { notes: "off" } });
    const { asked, done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ changed: true, copied: false });
    expect(read(backup.settings)).toEqual({ skillOverrides: { notes: "off" } });
    const undone = (await acceptingAll(() => edits().undo(done.backupId!))).done;
    expect(read(backup.settings)).toEqual({ skillOverrides: { notes: "off" } });
    expect(undone.copied).toBe(true);
    expect(undone.note ?? "").not.toContain("got this change");
    expect(await savedKeys(backup)).toEqual([]);
  }, 60_000);

  test("an account the change never reached is not named", async () => {
    const { first, backup, st } = await copiedPair("never", (_a, b) => writeFileSync(b.settings, "{ broken"));
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(done.copied).toBe(false);
    await harnessStacks.delete(st.id);
    const undone = await acceptingAll(() => edits().undo(done.backupId!));
    expect(undone.done).toMatchObject({ copied: true, stacked: false });
    expect(undone.done.note).toBeUndefined();
    expect(backup.id).not.toBe(first.id);
  }, 60_000);
});

describe.skipIf(WIN)("a change the first account had already", () => {
  test("a plugin update tried again after its copy failed reaches the backup, and the answer says so", async () => {
    const market = path.join(ROOT, `own-market-${++n}`);
    cpSync(STUB_MARKETPLACE, market, { recursive: true });
    const { first, backup } = await copiedPair("again", async (a) => {
      await inTerminal(a, "marketplace", "add", market);
      await inTerminal(a, "install", PLUGIN);
    });
    const manifest = path.join(market, "plugins", "notes", ".claude-plugin", "plugin.json");
    write(manifest, { ...read(manifest), version: "9.9.9" });
    const good = readFileSync(installedFile(backup), "utf8");
    writeFileSync(installedFile(backup), "{ broken");
    const update = () => pluginsAsked(backup.id).update({ harness: backup.id }, PLUGIN, { scope: "user" });
    expect((await acceptingAll(update)).done).toMatchObject({ changed: true, mirrored: false });
    // Still out of reach: the next try says that too.
    const still = (await acceptingAll(update)).done;
    expect(still).toMatchObject({ changed: false, mirrored: false });
    expect(still.note).toContain(backup.id);
    writeFileSync(installedFile(backup), good);
    expect(records(backup)[0]!.version).toBe("1.0.0");
    const { asked, done } = await acceptingAll(update);
    expect(asked).toEqual([]);
    expect(records(backup)[0]!.version).toBe("9.9.9");
    expect(done).toEqual({ ok: true, waiting: 0, held: false, changed: true, mirrored: true, note: `${first.id} had this already. It was copied to ${backup.id} now.` });
    // Every account has it: nothing is changed any more.
    expect((await acceptingAll(update)).done).toEqual({ ok: true, waiting: 0, held: false, changed: false });
  }, 90_000);

  test("one account's own newer record does not cost the others the update, and stays", async () => {
    const market = path.join(ROOT, `own-market-${++n}`);
    cpSync(STUB_MARKETPLACE, market, { recursive: true });
    const [first, backup, third] = ["first", "backup", "third"].map((role) => account(`again-own-${role}`)) as [Account, Account, Account];
    write(first.settings, {});
    await inTerminal(first, "marketplace", "add", market);
    await inTerminal(first, "install", PLUGIN);
    await mirrorAll(await harnessStacks.create({ label: `stack-${first.id}`, kind: "claude-code", members: [first.id, backup.id, third.id], mirrorMode: "full" }));
    const manifest = path.join(market, "plugins", "notes", ".claude-plugin", "plugin.json");
    write(manifest, { ...read(manifest), version: "9.9.9" });
    await inTerminal(first, "update", PLUGIN);
    const own = records(backup).map((r) => ({ ...r, version: "99.0.0" }));
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    const { done } = await acceptingAll(() => pluginsAsked(first.id).update({ harness: first.id }, PLUGIN, { scope: "user" }));
    expect(records(third)[0]!.version).toBe("9.9.9");
    expect(records(backup)).toEqual(own);
    expect(done).toMatchObject({ changed: true, kept: [{ harnessId: backup.id, label: backup.id, kind: "setting", text: `plugin ${PLUGIN} (install record)` }] });
    // The backup kept its own record, so the note does not say the update was copied to it.
    expect(done.note).toContain(`It was copied to ${third.id} now.`);
  }, 90_000);

  const noOps: [string, (a: Account) => Promise<unknown>, (a: Account) => unknown][] = [
    ["a plugin switched on that is on", (a) => pluginsAsked(a.id).enable({ harness: a.id }, PLUGIN, { scope: "user" }), (a) => switches(a)[PLUGIN]],
    ["a marketplace updated", (a) => pluginsAsked(a.id).updateMarketplace({ harness: a.id }, MARKET), (a) => Object.keys(read(knownFile(a)))],
    ["a rule that is there", (a) => ruleAdd(a, "Read"), (a) => read(a.settings).permissions],
    ["a skill in the state it has", (a) => edits().edit({ kind: "user", harnessId: a.id }, { kind: "skill-state", name: "pdf", state: "off" }), (a) => read(a.settings).skillOverrides],
  ];
  for (const [what, change, holds] of noOps) {
    test(`${what}: an account that lacks it gets it`, async () => {
      const { first, backup } = await copiedPair("noop", async (a) => {
        await withMarketplace(a, { installed: true });
        write(a.settings, { ...read(a.settings), permissions: { allow: ["Read"] }, skillOverrides: { pdf: "off" } });
      });
      const want = holds(first);
      rmSync(backup.settings);
      rmSync(path.join(backup.dir, "plugins"), { recursive: true });
      await acceptingAll(() => change(first));
      expect(holds(backup)).toEqual(want);
    }, 60_000);
  }

  test("a rule the first account has, with the backup's own list: nothing is asked or changed, the list stays and is named, and there is no undo", async () => {
    // Design B: the copy never replaces the backup's own list, so it is not "copied over its own" and nothing is to be undone.
    const { first, backup } = await copiedPair("had-rule", (a) => write(a.settings, { permissions: { allow: ["Read"] } }));
    write(backup.settings, { permissions: { allow: ["Edit"] } });
    const before = readFileSync(first.settings, "utf8");
    const { asked, done } = await acceptingAll(() => ruleAdd(backup, "Read"));
    expect(asked).toEqual([]);
    expect(read(backup.settings).permissions).toEqual({ allow: ["Edit"] });
    expect(done).toMatchObject({ changed: false, copied: false, backupId: null, kept: [{ harnessId: backup.id, kind: "setting", text: "permissions" }] });
    expect(done.note).toBe(`${first.id} had this already. ${backup.id} kept its own permissions: the copy left it as it was.`);
    expect(readFileSync(first.settings, "utf8")).toBe(before);
    expect(await savedKeys(backup)).toEqual([]);
  }, 60_000);

  test("a rule every account has: nothing was changed, and there is no undo", async () => {
    const { first } = await copiedPair("had-all", (a) => write(a.settings, { permissions: { allow: ["Read"] } }));
    expect((await acceptingAll(() => ruleAdd(first, "Read"))).done).toEqual({ changed: false, backupId: null, copied: true });
  }, 60_000);
});

describe.skipIf(WIN)("a refusal that is certain comes before the question", () => {
  test("of an undo of a file edited since, and of an undo on an account that is a backup now", async () => {
    const { first, backup, st } = await copiedPair("certain", (a) => write(a.settings, { permissions: { allow: ["Grep"] } }));
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    write(backup.settings, { permissions: { allow: ["Edit"] } });
    const good = readFileSync(first.settings, "utf8");
    write(first.settings, { permissions: { allow: ["Grep", "Read", "Glob"] } });
    const undo = () => quietly(() => refusal(withAcceptedReplacements(null, () => edits().undo(done.backupId!))));
    expect((await undo()).code).toBe("ext-settings-conflict");
    writeFileSync(first.settings, good);
    await harnessStacks.update(st.id, { members: [backup.id, first.id] });
    expect((await undo()).code).toBe("ext-changed");
  }, 60_000);

  test("of a removal of a rule or hook that is not there, and of a file that is no JSON", async () => {
    const { first, backup } = await copiedPair("certain-edit", (a) => write(a.settings, { permissions: { allow: ["Grep"] } }));
    write(backup.settings, { permissions: { allow: ["Edit"] } });
    const edit = (op: SettingsEditOp) => quietly(() => refusal(withAcceptedReplacements(null, () => edits().edit({ kind: "user", harnessId: backup.id }, op))));
    expect((await edit({ kind: "rule-remove", behavior: "allow", rule: "Nope" })).code).toBe("not-found");
    expect((await edit({ kind: "hook-remove", expect: { event: "Stop", matcher: "", config: { type: "command", command: "x" } } })).code).toBe("not-found");
    writeFileSync(first.settings, '{"permissions": {"allow": ["Grep"]}, "n": 1e999}');
    expect((await edit({ kind: "rule-add", behavior: "allow", rule: "Read" })).code).toBe("ext-settings-unparsable");
  }, 60_000);

  test("of a plugin change in a repository that is not offered there", async () => {
    const { first, backup } = await copiedPair("certain-plugin", (a) => withMarketplace(a, { installed: true }));
    // Each change would ask about the backup's own record of the plugin, or of the marketplace.
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: records(backup).map((r) => ({ ...r, version: "9.9.9" })) } });
    write(knownFile(backup), { [MARKET]: { source: { source: "directory", path: "/work/their-market" }, installLocation: "/work/their-market" } });
    const plugins = pluginsAsked(first.id);
    for (const change of [
      () => plugins.update({ harness: first.id }, PLUGIN, { scope: "project" }),
      () => plugins.install({ harness: first.id }, { plugin: PLUGIN, scope: "local" }),
      () => plugins.addMarketplace({ harness: first.id }, { source: STUB_MARKETPLACE, scope: "project" }),
    ]) {
      expect((await quietly(() => refusal(withAcceptedReplacements(null, change as () => Promise<unknown>)))).code).toBe("invalid");
    }
  }, 60_000);
});

/*
 * R6-M1 (review 6): an account counts as not having the change only for an entry the change is about: a key the change names, or,
 * for a kept own server switch (fate `own`), the first account's opposite switch it contradicts. Every other kept or "cannot tell"
 * entry says nothing about this change. A grid of the fates (own, unsure, no fate, absent) × (about the change, unrelated); in each
 * cell the answer's `copied`, what it names, `reached` and `wrote`.
 */
describe.skipIf(WIN)("R6-M1: what an account kept counts against a change only when the change is about it", () => {
  const P = "/work/grid";
  /** What Claude does to the first account's `.claude.json` when a server of the repository is switched (servers.ts). */
  const switched = (name: string, enabled: boolean) => (doc: Json): Json => {
    const projects = { ...(doc.projects as Json | undefined) };
    const project = { ...(projects[P] as Json | undefined) };
    const off = ((project.disabledMcpServers as string[] | undefined) ?? []).filter((n) => n !== name);
    project.disabledMcpServers = enabled ? off : [...off, name];
    if (!enabled) project.enabledMcpServers = ((project.enabledMcpServers as string[] | undefined) ?? []).filter((n) => n !== name);
    projects[P] = project;
    return { ...doc, projects };
  };
  const toggle = (first: Account, name: string, enabled: boolean) => acceptingAll(() =>
    makeAccountWrite().withCopy(first.id, async () => write(first.claudeJson, switched(name, enabled)(read(first.claudeJson))), {
      predict: { ".claude.json": switched(name, enabled) },
    }));
  const projectOf = (a: Account) => (read(a.claudeJson).projects as Json)[P] as Json;
  const reachedOf = (done: { reached?: string[]; wrote?: string[] }) => ({ reached: done.reached ?? [], wrote: done.wrote ?? [] });

  /** B switched `x` on in P itself; A switches it off through the manager: B keeps its own switch (fate `own`). */
  async function ownSwitch(name: string) {
    const [first, backup] = [account(`${name}-first`), account(`${name}-backup`)];
    write(first.claudeJson, { projects: { [P]: {} } });
    write(backup.claudeJson, { projects: { [P]: { enabledMcpServers: ["x"] } } });
    const st = await stack(first, backup);
    const { asked, done } = await toggle(first, "x", false);
    return { first, backup, st, asked, done };
  }

  test("own, about the change: the backup keeps its switch, is named, and is not said to have the change", async () => {
    const { first, backup, asked, done } = await ownSwitch("grid-own-about");
    expect(asked).toEqual([]);
    expect(projectOf(backup).enabledMcpServers).toEqual(["x"]);
    expect(done).toMatchObject({ copied: false, stacked: true });
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `MCP server x switched on in ${P}` }]);
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own MCP server x switched on in ${P}: the copy left it as it was.`);
    expect(reachedOf(done)).toEqual({ reached: [], wrote: [] });
  }, 60_000);

  test("own, unrelated (P1): another server switched off reaches the backup, which is said to have it; its own switch is not named", async () => {
    const { first, backup } = await ownSwitch("grid-own-other");
    const { asked, done } = await toggle(first, "y", false);
    expect(asked).toEqual([]);
    // The backup got the change, and still has its own switch of x.
    expect(projectOf(backup)).toEqual({ enabledMcpServers: ["x"], disabledMcpServers: ["y"] });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBeUndefined();
    expect(reachedOf(done)).toEqual({ reached: [backup.id], wrote: [backup.id] });
  }, 60_000);

  test("R6-N1: a kept own switch leaves no empty list of the other kind behind on the backup", async () => {
    const { backup } = await ownSwitch("grid-own-list");
    expect(projectOf(backup)).toEqual({ enabledMcpServers: ["x"] });
  }, 60_000);

  test("R6-N1: a list of that kind the backup had, empty, stays as it was", async () => {
    const [first, backup] = [account("grid-own-had-first"), account("grid-own-had-backup")];
    write(first.claudeJson, { projects: { [P]: {} } });
    write(backup.claudeJson, { projects: { [P]: { enabledMcpServers: ["x"], disabledMcpServers: [] } } });
    await stack(first, backup);
    await toggle(first, "x", false);
    expect(projectOf(backup)).toEqual({ enabledMcpServers: ["x"], disabledMcpServers: [] });
  }, 60_000);

  // N7: which of the two switches the change is about is told by the mirror, not read out of a name that can hold anything.
  for (const [what, folder, name] of [
    ["an ordinary name", P, "x"],
    ["a folder named as the lists are", "/a.disabledMcpServers.b", "x"],
    ["a server named as the lists are", P, "a.disabledMcpServers.b"],
  ] as const) {
    test(`N7: a kept own switch counts against the change that is its opposite: ${what}`, async () => {
      const [first, backup] = [account("grid-names-first"), account("grid-names-backup")];
      write(first.claudeJson, { projects: { [folder]: {} } });
      write(backup.claudeJson, { projects: { [folder]: { enabledMcpServers: [name] } } });
      const st = await stack(first, backup);
      const off = (doc: Json): Json => ({ ...doc, projects: { [folder]: { disabledMcpServers: [name] } } });
      const { done } = await acceptingAll(() => makeAccountWrite().withCopy(first.id, async () => write(first.claudeJson, off(read(first.claudeJson))), { predict: { ".claude.json": off } }));
      expect(read(backup.claudeJson)).toEqual({ projects: { [folder]: { enabledMcpServers: [name] } } });
      expect(done).toMatchObject({ copied: false, stacked: true });
      expect(reachedOf(done)).toEqual({ reached: [], wrote: [] });
      const { fates } = await quietly(() => mirrorStack(st, { only: [".claude.json"], keepOwn: true }));
      expect(fates).toEqual([{
        harnessId: backup.id, fate: "own", rel: `.claude.json:projects.${folder}.enabledMcpServers.${name}`, insteadOf: `.claude.json:projects.${folder}.disabledMcpServers.${name}`,
      }]);
    }, 60_000);
  }

  test("R6-S1a (P4): the backup's own switch, turned the other way by hand later, stays through the next manager change of it", async () => {
    const { first, backup } = await ownSwitch("grid-own-later");
    // The backup's user switches x off by hand. Nothing of the first account's opposite switch was recorded as the mirror's there.
    write(backup.claudeJson, { projects: { [P]: { disabledMcpServers: ["x"] } } });
    expect(await savedKeys(backup, ".claude.json")).toEqual([]);
    const { asked, done } = await toggle(first, "x", true);
    expect(asked).toEqual([]);
    expect(projectOf(backup).disabledMcpServers).toEqual(["x"]);
    expect(done).toMatchObject({ copied: false });
    expect(done.kept).toEqual([{ harnessId: backup.id, label: backup.id, kind: "setting", text: `MCP server x switched off in ${P}` }]);
    expect(reachedOf(done).reached).toEqual([]);
  }, 60_000);

  /** 1.3.0 recorded B's `attribution` whole: what of it is B's own cannot be told (fate `unsure` once A's differs). */
  async function oldRecord(name: string) {
    const [first, backup] = [account(`${name}-first`), account(`${name}-backup`)];
    write(first.settings, { attribution: { pr: "p" } });
    write(backup.settings, { attribution: { pr: "p" } });
    const st = await stack(first, backup);
    await releasedRow(backup, st.id, "settings.json", "attribution", { pr: "p" }, { commit: "own" });
    return { first, backup };
  }

  test("unsure, about the change: the backup keeps the value, and the answer says it cannot tell", async () => {
    const { first, backup } = await oldRecord("grid-unsure-about");
    const { asked, done } = await acceptingAll(() => settingsSet(first, { attribution: { pr: "new" } }));
    expect(asked).toEqual([]);
    expect(read(backup.settings).attribution).toEqual({ pr: "p" });
    expect(done).toMatchObject({ copied: false, kept: [] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} still has attribution as before, because Agetor cannot tell what of that is its own.`);
    expect(reachedOf(done)).toEqual({ reached: [], wrote: [] });
  }, 60_000);

  test("unsure, unrelated (P2): a rule reaches the backup, which is said to have it; the value nobody can tell about is not named", async () => {
    const { first, backup } = await oldRecord("grid-unsure-other");
    // A's attribution changed outside the manager; the copy of the rule leaves B's as it is.
    write(first.settings, { attribution: { pr: "new" } });
    const { asked, done } = await acceptingAll(() => settingsSet(first, { attribution: { pr: "new" }, permissions: { allow: ["Read"] } }));
    expect(asked).toEqual([]);
    expect(read(backup.settings)).toEqual({ attribution: { pr: "p" }, permissions: { allow: ["Read"] } });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBeUndefined();
    expect(reachedOf(done)).toEqual({ reached: [backup.id], wrote: [backup.id] });
  }, 60_000);

  test("unsure, unrelated, through the rule editor: the undo knows the backup got the change, and no note names the value", async () => {
    const { first, backup } = await oldRecord("grid-unsure-edit");
    write(first.settings, { attribution: { pr: "new" } });
    const { done } = await acceptingAll(() => ruleAdd(first, "Read"));
    expect(read(backup.settings).permissions).toEqual({ allow: ["Read"] });
    expect(done).toMatchObject({ changed: true, copied: true });
    expect(done.note).toBeUndefined();
    const { loadBackup } = await import("./settings-files.ts");
    expect(loadBackup(DATA_DIR, done.backupId!).reached).toEqual([backup.id]);
  }, 60_000);

  /** B has an env variable of its own that A has none of (a kept entry with no fate when A sets one). */
  async function ownEnv(name: string) {
    const [first, backup] = [account(`${name}-first`), account(`${name}-backup`)];
    write(first.settings, {});
    write(backup.settings, { env: { SHARED: "mine" } });
    await stack(first, backup);
    return { first, backup };
  }

  test("no fate, about the change: the backup keeps its own value, is named, and is not said to have the change", async () => {
    const { first, backup } = await ownEnv("grid-kept-about");
    const { asked, done } = await acceptingAll(() => settingsSet(first, { env: { SHARED: "stack" } }));
    expect(asked).toEqual([]);
    expect(read(backup.settings).env).toEqual({ SHARED: "mine" });
    expect(done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, text: "env SHARED" }] });
    expect(reachedOf(done)).toEqual({ reached: [], wrote: [] });
  }, 60_000);

  test("no fate, unrelated: a rule reaches the backup, which keeps its own value unnamed", async () => {
    const { first, backup } = await ownEnv("grid-kept-other");
    write(first.settings, { env: { SHARED: "stack" } });
    const { asked, done } = await acceptingAll(() => settingsSet(first, { env: { SHARED: "stack" }, permissions: { allow: ["Read"] } }));
    expect(asked).toEqual([]);
    expect(read(backup.settings)).toEqual({ env: { SHARED: "mine" }, permissions: { allow: ["Read"] } });
    expect(done).toMatchObject({ copied: true, kept: [] });
    expect(done.note).toBeUndefined();
    expect(reachedOf(done)).toEqual({ reached: [backup.id], wrote: [backup.id] });
  }, 60_000);

  /** A has a plugin installed in a terminal whose files cannot be copied: B cannot be given its switch (fate `absent`). */
  async function lockedPlugin(name: string, work: (first: Account, backup: Account) => Promise<unknown>) {
    const { first, backup } = await copiedPair(name);
    await installedInTerminal(first);
    const locked = path.join(records(first)[0]!.installPath as string, "skills");
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0o000);
    try {
      return { first, backup, done: (await work(first, backup)) as { copied: boolean; kept: StackReplacement[]; note?: string; reached?: string[]; wrote?: string[] } };
    } finally {
      chmodSync(locked, 0o755);
    }
  }

  test("kept, unrelated: a backup's own switch of a plugin it cannot be given is still named, and the rule reaches it", async () => {
    const { first, backup } = await copiedPair("grid-kept-switch", (a) => withMarketplace(a));
    await inTerminal(first, "install", PLUGIN);
    // The backup's own record keeps the plugin's files from coming, and it has its own switch of it, off.
    const own = [{ scope: "user", installPath: path.join(backup.dir, "plugins", "cache", "own"), version: "9.9.9" }];
    mkdirSync(own[0]!.installPath, { recursive: true });
    write(installedFile(backup), { version: 2, plugins: { [PLUGIN]: own } });
    write(backup.settings, { ...read(backup.settings), enabledPlugins: { [PLUGIN]: false } });
    const { done } = await acceptingAll(() => settingsSet(first, { ...read(first.settings), permissions: { allow: ["Read"] } }));
    expect(done).toMatchObject({ copied: false, kept: [{ harnessId: backup.id, label: backup.id, kind: "setting", text: `plugin ${PLUGIN}` }] });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} kept its own plugin ${PLUGIN}: the copy left it as it was.`);
    expect(reachedOf(done)).toEqual({ reached: [backup.id], wrote: [backup.id] });
    expect((read(backup.settings).permissions as Json).allow).toEqual(["Read"]);
    expect(switches(backup)).toEqual({ [PLUGIN]: false });
  }, 60_000);

  test("absent, about the change: the plugin switched on is not given to the backup, which is not said to have the change", async () => {
    const { first, backup, done } = await lockedPlugin("grid-absent-about", async (a) => {
      // The switch is off on A by hand, and the change switches it on.
      write(a.settings, { ...read(a.settings), enabledPlugins: { [PLUGIN]: false } });
      return (await acceptingAll(() => settingsSet(a, { ...read(a.settings), enabledPlugins: { [PLUGIN]: true } }))).done;
    });
    expect(switches(backup)).toEqual({});
    expect(done).toMatchObject({ copied: false });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get plugin ${PLUGIN}.`);
    expect(reachedOf(done).reached).toEqual([]);
  }, 60_000);

  test("absent, unrelated: a rule reaches the backup, which is said to have it, and the plugin it lacks is still named", async () => {
    const { first, backup, done } = await lockedPlugin("grid-absent-other", async (a) =>
      (await acceptingAll(() => settingsSet(a, { ...read(a.settings), permissions: { allow: ["Read"] } }))).done);
    expect((read(backup.settings).permissions as Json).allow).toEqual(["Read"]);
    expect(switches(backup)).toEqual({});
    expect(done).toMatchObject({ copied: false });
    expect(done.note).toBe(`Saved on ${first.id}. ${backup.id} did not get plugin ${PLUGIN}.`);
    expect(reachedOf(done)).toEqual({ reached: [backup.id], wrote: [backup.id] });
  }, 60_000);
});
