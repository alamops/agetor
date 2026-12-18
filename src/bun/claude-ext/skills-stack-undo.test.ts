/**
 * A skill switched from a stack's backup account, and undone, with the real mirror, stacks and settings editor
 * (docs/architecture/claude-extensions.md): the undo leaves both accounts' switches as they were before the change.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext, StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-skills-stack-undo-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");
mkdirSync(process.env.HOME, { recursive: true });

const { makeAccountWrite, withAcceptedReplacements } = await import("./account-write.ts");
const { makeSettingsEdit } = await import("./settings-edit.ts");
const { makeSkills } = await import("./skills.ts");
const { listAgentCapabilities } = await import("../commands.ts");
const { ExtError } = await import("./types.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { harnesses } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");

const restoreHarnesses = snapshotHarnessState();
const warn = spyOn(console, "warn").mockImplementation(() => {});
afterAll(() => {
  warn.mockRestore();
  restoreHarnesses();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

type Switches = Record<string, string>;
let n = 0;

describe.skipIf(process.platform === "win32")("a skill switched from a backup account, and undone", () => {
  /** A stack of two accounts; `switches` writes and reads the `skillOverrides` of one of them. */
  async function pair() {
    const ids = [`first-${++n}`, `backup-${n}`] as const;
    const file = (id: string) => path.join(ROOT, id, "settings.json");
    for (const id of ids) {
      mkdirSync(path.join(ROOT, id));
      harnesses.insert({ id, kind: "claude-code", label: id, home: path.join(ROOT, id), env: {} });
    }
    const write = (id: string, skillOverrides: Switches) => writeFileSync(file(id), `${JSON.stringify({ skillOverrides }, null, 2)}\n`);
    const read = (id: string): Switches | undefined =>
      existsSync(file(id)) ? (JSON.parse(readFileSync(file(id), "utf8")) as { skillOverrides?: Switches }).skillOverrides : undefined;
    const [first, backup] = ids;
    write(first, {});
    const stack = async () => void (await harnessStacks.create({ label: `stack-${n}`, kind: "claude-code", members: [...ids], mirrorMode: "full" }));

    const getHarness = async (id: string) => harnesses.getByIdOrKind(id) as Harness | null;
    const accountWrite = makeAccountWrite();
    const settings = makeSettingsEdit({ accountWrite, getHarness, dataDir: DATA_DIR });
    const skills = makeSkills({
      accountWrite, settings, getHarness, dataDir: DATA_DIR,
      sessions: { get: async () => { throw new ExtError("ext-no-session", "no session"); }, live: () => [], turnOpen: () => false },
      listCapabilities: listAgentCapabilities,
      resolveRepoRoots: async () => null,
      getTask: async () => null,
      afterChange: async () => ({ waiting: 0, held: false }),
      during: (_folder, work) => work(),
      context: async () => ({
        harnessId: backup, harnessLabel: backup, project: "account", scopes: ["user"], answeredBy: "files",
        stack: { writeAccount: first, members: [...ids], mirrorsSettings: true },
      }) as unknown as ExtContext,
    });
    return { first, backup, write, read, stack, set: (state: "on" | "off") => skills.setState({ harness: backup }, "notes", { state, scope: "user" }), undo: settings.undo };
  }

  /** The change, with "Replace" pressed when it asks; `asked` is what it asked about. */
  async function accepting<T>(work: () => Promise<T>): Promise<{ asked: string[]; done: T }> {
    try {
      return { asked: [], done: await withAcceptedReplacements(null, work) };
    } catch (e) {
      if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces") throw e;
      const { accept, replaces } = e.extra as { accept: string; replaces: StackReplacement[] };
      return { asked: replaces.map((r) => `${r.harnessId} ${r.text}`), done: await withAcceptedReplacements(accept, work) };
    }
  }

  test("its own switch, made beside the first account's, is back, and is still its own for the next change", async () => {
    const p = await pair();
    p.write(p.first, { notes: "off" });
    p.write(p.backup, { notes: "name-only", other: "off" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect(done).toMatchObject({ changed: true, mirrored: true });
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{}, { other: "off" }]);
    const undone = await accepting(() => p.undo(done.backupId!));
    expect(undone.asked).toEqual([]);
    expect(undone.done).toMatchObject({ copied: true, stacked: true });
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "name-only", other: "off" }]);
    expect((await accepting(() => p.set("off"))).asked).toEqual([`${p.backup} notes`]);
  }, 60_000);

  test("the switch the change replaced there is back, whether or not the first account had one before", async () => {
    for (const before of [{}, { notes: "user-invocable-only" }] as Switches[]) {
      const p = await pair();
      p.write(p.first, before);
      await p.stack();
      p.write(p.backup, { notes: "name-only" });
      const { asked, done } = await accepting(() => p.set("off"));
      expect(asked).toEqual([`${p.backup} notes`]);
      expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
      const undone = await accepting(() => p.undo(done.backupId!));
      expect(undone.asked).toEqual([]);
      expect([p.read(p.first), p.read(p.backup)], JSON.stringify(before)).toEqual([before, { notes: "name-only" }]);
      expect(undone.done.note).toContain("its own");
    }
  }, 60_000);

  test("one that the backup changed since is asked about like any other entry of its own, and nothing is undone before the answer", async () => {
    const p = await pair();
    p.write(p.first, { notes: "user-invocable-only" });
    await p.stack();
    p.write(p.backup, { notes: "name-only" });
    const { done } = await accepting(() => p.set("off"));
    p.write(p.backup, { notes: "on" });
    await expect(withAcceptedReplacements(null, () => p.undo(done.backupId!))).rejects.toMatchObject({ code: "ext-stack-replaces" });
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "on" }]);
    expect((await accepting(() => p.undo(done.backupId!))).asked).toEqual([`${p.backup} notes`]);
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "user-invocable-only" }, { notes: "user-invocable-only" }]);
  }, 60_000);

  test("the stack's switch, which had replaced its own, is in force there again", async () => {
    const p = await pair();
    await p.stack();
    p.write(p.backup, { notes: "name-only" });
    const off = await accepting(() => p.set("off"));
    expect(off.asked).toEqual([`${p.backup} notes`]);
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
    const { done } = await accepting(() => p.set("on"));
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{}, {}]);
    // The copy gave it its own back, and the switch to "on" took that out as well: both are said.
    expect(done.note).toEndWith(`${p.backup}’s own switch for this skill was then taken out, so the skill is on there.`);
    await accepting(() => p.undo(done.backupId!));
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
  }, 60_000);
});
