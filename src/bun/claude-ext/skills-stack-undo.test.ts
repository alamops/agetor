/**
 * A skill switched from a stack's backup account, and undone, with the real mirror, stacks and settings editor
 * (docs/architecture/claude-extensions.md): the undo leaves both accounts' switches as they were before the change. Design B
 * (owner decisions O11, O17): the copy after a change made here never replaces a backup's own switch, so what an undo can give
 * back is only what the switch on took out itself; a switch of its own that the stack's Save replaced stays saved for the
 * give-back when the first account drops it, and for Restore.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtContext, StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { SettingsEdit } from "./types.ts";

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
const { mirrorStack } = await import("../harness-mirror.ts");
const { readKeyBackups } = await import("../harness-mirror-backup.ts");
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

/**
 * A stack of two accounts, or three; `write` and `read` are the `skillOverrides` of one of them. The skills are asked of `as`
 * (the backup), and `settings` stands in for the editor they use.
 */
async function pair(o: { third?: boolean; as?: "first"; settings?: (real: SettingsEdit) => SettingsEdit } = {}) {
  const ids = [`first-${++n}`, `backup-${n}`, ...(o.third ? [`third-${n}`] : [])] as [string, string, ...string[]];
  const file = (id: string) => path.join(ROOT, id, "settings.json");
  for (const id of ids) {
    mkdirSync(path.join(ROOT, id));
    harnesses.insert({ id, kind: "claude-code", label: id, home: path.join(ROOT, id), env: {} });
  }
  const write = (id: string, skillOverrides: Switches) => writeFileSync(file(id), `${JSON.stringify({ skillOverrides }, null, 2)}\n`);
  const read = (id: string): Switches | undefined =>
    existsSync(file(id)) ? (JSON.parse(readFileSync(file(id), "utf8")) as { skillOverrides?: Switches }).skillOverrides : undefined;
  const [first, backup, third] = ids as [string, string, string];
  const asked = o.as === "first" ? first : backup;
  write(first, {});
  const stack = () => harnessStacks.create({ label: `stack-${n}`, kind: "claude-code", members: [...ids], mirrorMode: "full" });

  const getHarness = async (id: string) => harnesses.getByIdOrKind(id) as Harness | null;
  const accountWrite = makeAccountWrite();
  const real = makeSettingsEdit({ accountWrite, getHarness, dataDir: DATA_DIR });
  const settings = o.settings?.(real) ?? real;
  const skills = makeSkills({
    accountWrite, settings, getHarness, dataDir: DATA_DIR,
    sessions: { get: async () => { throw new ExtError("ext-no-session", "no session"); }, live: () => [], turnOpen: () => false },
    listCapabilities: listAgentCapabilities,
    resolveRepoRoots: async () => "outside" as const,
    getTask: async () => null,
    afterChange: async () => ({ waiting: 0, held: false }),
    during: (_folder, work) => work(),
    context: async () => ({
      harnessId: asked, harnessLabel: asked, project: "account", scopes: ["user"], answeredBy: "files",
      stack: { writeAccount: first, members: [...ids], mirrorsSettings: true },
    }) as unknown as ExtContext,
  });
  return {
    first, backup, third, write, read, stack, undo: real.undo,
    dir: (id: string) => path.join(ROOT, id),
    set: (state: "on" | "off") => skills.setState({ harness: asked }, "notes", { state, scope: "user" }),
    create: (name: string) => skills.create({ harness: asked }, { name, description: "About it", body: "Do it.", scope: "user" }),
  };
}

/** What is saved of an account's own `skillOverrides` as its original, for the give-back and Restore. */
async function saved(id: string): Promise<Record<string, unknown>> {
  const all = await readKeyBackups(id, "settings.json");
  return Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("skillOverrides")));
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

describe.skipIf(process.platform === "win32")("a skill switched from a backup account, and undone", () => {
  test("its own switch, made beside the first account's, is back, and is still its own for the next change, which keeps it", async () => {
    const p = await pair();
    p.write(p.first, { notes: "off" });
    p.write(p.backup, { notes: "name-only", other: "off" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect(done).toMatchObject({ changed: true, mirrored: true });
    expect([p.read(p.first), p.read(p.backup)]).toEqual([undefined, { other: "off" }]);
    const undone = await accepting(() => p.undo(done.backupId!));
    expect(undone.asked).toEqual([]);
    expect(undone.done).toMatchObject({ copied: true, stacked: true });
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "name-only", other: "off" }]);
    // Its own still: the next change leaves it as it is, unasked (design B), names it, and saves nothing of it.
    const next = await accepting(() => p.set("off"));
    expect(next.asked).toEqual([]);
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "name-only", other: "off" }]);
    expect(next.done).toMatchObject({ mirrored: false, kept: [{ harnessId: p.backup, kind: "skill", text: "notes" }] });
    expect(await saved(p.backup)).toEqual({});
  }, 60_000);

  test("switched on for a backup while a third account keeps its own switch: that one is named, and not every account has it", async () => {
    const p = await pair({ third: true });
    p.write(p.backup, { notes: "off" });
    p.write(p.third, { notes: "name-only" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect([p.read(p.backup)?.notes, p.read(p.third)?.notes]).toEqual([undefined, "name-only"]);
    expect(done).toMatchObject({ changed: true, mirrored: false, kept: [{ harnessId: p.third, kind: "skill", text: "notes" }] });
    expect(done.note).toBe(`${p.third} still has its own switch for this skill, so it is not on there.`);
  }, 60_000);

  test("the change leaves the backup's own switch as it is, unasked, whether or not the first account had one before, and so does its undo", async () => {
    for (const before of [{}, { notes: "user-invocable-only" }] as Switches[]) {
      const p = await pair();
      p.write(p.first, before);
      await p.stack();
      p.write(p.backup, { notes: "name-only" });
      const { asked, done } = await accepting(() => p.set("off"));
      // Design B: the copy keeps the backup's own switch, so the undo has nothing of its to give back.
      expect(asked).toEqual([]);
      expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "name-only" }]);
      expect(done, JSON.stringify(before)).toMatchObject({ changed: true, mirrored: false, kept: [{ harnessId: p.backup, kind: "skill", text: "notes" }] });
      expect(await saved(p.backup)).toEqual({});
      const undone = await accepting(() => p.undo(done.backupId!));
      expect(undone.asked).toEqual([]);
      expect([p.read(p.first), p.read(p.backup)], JSON.stringify(before)).toEqual([before, { notes: "name-only" }]);
      expect(await saved(p.backup)).toEqual({});
    }
  }, 60_000);

  test("a switch of its own that the stack's Save replaced stays saved through a change and its undo, and is back once the first account drops the switch", async () => {
    const p = await pair();
    p.write(p.first, { notes: "user-invocable-only" });
    p.write(p.backup, { notes: "name-only" });
    const stack = await p.stack();
    await mirrorStack(stack, {});
    expect(p.read(p.backup)).toEqual({ notes: "user-invocable-only" });
    const keptBefore = await saved(p.backup);
    expect(keptBefore).toEqual({ "skillOverrides.notes": "name-only" });
    // What the Save wrote is the stack's: a change follows it there, unasked, and its undo puts the stack's switch back.
    const { asked, done } = await accepting(() => p.set("off"));
    expect(asked).toEqual([]);
    expect(done).toMatchObject({ changed: true, mirrored: true });
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
    expect((await accepting(() => p.undo(done.backupId!))).asked).toEqual([]);
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "user-invocable-only" }, { notes: "user-invocable-only" }]);
    expect(await saved(p.backup)).toEqual(keptBefore);
    // The first account drops the switch: the next copy gives the backup its own back.
    p.write(p.first, {});
    await mirrorStack(stack, {});
    expect(p.read(p.backup)).toEqual({ notes: "name-only" });
  }, 60_000);

  test("one that the backup changed since is its own like any other entry of its own: the undo keeps it, unasked, and saves nothing of it", async () => {
    const p = await pair();
    p.write(p.first, { notes: "user-invocable-only" });
    p.write(p.backup, { notes: "name-only" });
    const stack = await p.stack();
    await mirrorStack(stack, {});
    const keptBefore = await saved(p.backup);
    const { done } = await accepting(() => p.set("off"));
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
    p.write(p.backup, { notes: "on" });
    // Design B: the undo's copy is a change made here, so it is not asked about and leaves the backup's switch as it is.
    const undone = await accepting(() => p.undo(done.backupId!));
    expect(undone.asked).toEqual([]);
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "user-invocable-only" }, { notes: "on" }]);
    expect(undone.done).toMatchObject({ copied: false, kept: [{ harnessId: p.backup, kind: "skill", text: "notes" }] });
    expect(await saved(p.backup)).toEqual(keptBefore);
  }, 60_000);

  test("the stack's switch, which the stack's Save had put over its own, is in force there again", async () => {
    const p = await pair();
    p.write(p.first, { notes: "off" });
    p.write(p.backup, { notes: "name-only" });
    // Design B: only the stack's Save replaces the backup's own switch; a change made here would keep it.
    await mirrorStack(await p.stack(), {});
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
    const { done } = await accepting(() => p.set("on"));
    expect([p.read(p.first), p.read(p.backup)]).toEqual([undefined, {}]);
    // The copy gave it its own back, and the switch to "on" took that out as well: only the end is said.
    expect(done.note).toEndWith(`${p.backup}’s own switch for this skill was then taken out, so the skill is on there.`);
    await accepting(() => p.undo(done.backupId!));
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "off" }]);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("what a skill's switch answers of the accounts' own", () => {
  test("a switch of its own that is taken out is not said to be kept: the answer says what the account holds at the end", async () => {
    for (const own of ["name-only", "off", "on"]) {
      const p = await pair();
      p.write(p.first, { notes: "off" });
      p.write(p.backup, { notes: own });
      await p.stack();
      const { done } = await accepting(() => p.set("on"));
      expect([p.read(p.first)?.notes, p.read(p.backup)?.notes], own).toEqual([undefined, undefined]);
      expect(done, own).toMatchObject({ changed: true, mirrored: true });
      expect({ kept: done.kept, note: done.note }, own).toEqual({ kept: undefined, note: undefined });
    }
  }, 60_000);

  test("another account that keeps its own is still named, and only that one", async () => {
    const p = await pair({ third: true });
    p.write(p.first, { notes: "off" });
    p.write(p.backup, { notes: "name-only" });
    p.write(p.third, { notes: "name-only" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect([p.read(p.backup)?.notes, p.read(p.third)?.notes]).toEqual([undefined, "name-only"]);
    expect(done).toMatchObject({ changed: true, mirrored: false, kept: [{ harnessId: p.third }] });
    expect(done.kept).toHaveLength(1);
    expect(done.note).toContain(`${p.third} kept its own`);
    expect(done.note).not.toContain(p.backup);
  }, 60_000);

  test("its own switch cannot be taken out: the answer says that it is still there", async () => {
    const p = await pair({
      settings: (real) => ({ ...real, edit: async (target, op) => {
        if (target.kind === "own") throw new Error("the disk is full");
        return real.edit(target, op);
      } }),
    });
    p.write(p.first, { notes: "off" });
    p.write(p.backup, { notes: "name-only" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect(p.read(p.backup)?.notes).toBe("name-only");
    expect(done).toMatchObject({ changed: true, mirrored: false, kept: [{ harnessId: p.backup }] });
    expect(done.note).toContain(`${p.backup}’s own switch for this skill could not be taken out, so it is still in force there.`);
  }, 60_000);

  test("the backup has left the stack: its own switch is given back there all the same, so it is not said to have kept the change", async () => {
    const p = await pair();
    p.write(p.first, { notes: "off" });
    p.write(p.backup, { notes: "name-only" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect(p.read(p.backup)).toEqual({});
    await harnessStacks.delete((await harnessStacks.getByMember(p.first))!.id);
    const undone = (await accepting(() => p.undo(done.backupId!))).done;
    expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "name-only" }]);
    expect(undone).toMatchObject({ copied: true });
    expect(undone.note).toBeUndefined();
  }, 60_000);

  test("the backup's settings cannot be read once the copy is made: the answer says that it cannot tell, not that the switch is there", async () => {
    let copied = false;
    const p = await pair({
      settings: (real) => ({
        ...real,
        edit: async (target, op) => {
          const done = await real.edit(target, op);
          copied = true;
          return done;
        },
        read: async (target) => (copied && target.kind === "own" ? { ...(await real.read(target)), json: null } : real.read(target)),
      }),
    });
    p.write(p.first, { notes: "off" });
    await p.stack();
    const { done } = await accepting(() => p.set("on"));
    expect(done).toMatchObject({ changed: true, mirrored: false });
    expect(done.note).toBe(`${p.backup}’s settings could not be read, so Agetor cannot tell whether it has this switch.`);
  }, 60_000);

  for (const as of ["first", undefined] as const) {
    test(`a state the first account has already, and another's own switch (asked of ${as ?? "the backup"}): nothing is asked or replaced, and it is named`, async () => {
      const p = await pair({ as });
      p.write(p.first, { notes: "off" });
      await p.stack();
      p.write(p.backup, { notes: "name-only" });
      // Design B: the copy keeps the backup's own switch, so there is nothing to agree to and nothing for an undo to give back.
      const { asked, done } = await accepting(() => p.set("off"));
      expect(asked).toEqual([]);
      expect([p.read(p.first), p.read(p.backup)]).toEqual([{ notes: "off" }, { notes: "name-only" }]);
      expect(done).toMatchObject({ changed: false, backupId: null, mirrored: false, kept: [{ harnessId: p.backup, kind: "skill", text: "notes" }] });
      expect(done.note).toBe(`${p.first} had this already. ${p.backup} kept its own skill notes: the copy left it as it was.`);
      expect(await saved(p.backup)).toEqual({});
    }, 60_000);
  }
});

describe.skipIf(process.platform === "win32")("a new skill, and a backup whose skills folder is a link", () => {
  test("an account that has no skill of the name did not get it; one that has kept its own", async () => {
    const p = await pair({ as: "first" });
    const elsewhere = path.join(ROOT, `their-skills-${n}`);
    mkdirSync(path.join(elsewhere, "mine"), { recursive: true });
    writeFileSync(path.join(elsewhere, "mine", "SKILL.md"), "the backup's own");
    symlinkSync(elsewhere, path.join(p.dir(p.backup), "skills"));
    await p.stack();
    const lacks = (await accepting(() => p.create("fresh"))).done;
    expect(existsSync(path.join(elsewhere, "fresh"))).toBe(false);
    expect(lacks).toMatchObject({ ok: true, mirrored: false });
    expect(lacks.kept).toBeUndefined();
    expect(lacks.note).toBe(`Saved on ${p.first}. ${p.backup} did not get skill fresh.`);
    const has = (await accepting(() => p.create("mine"))).done;
    expect(has).toMatchObject({ mirrored: false, kept: [{ harnessId: p.backup, kind: "skill", text: "mine" }] });
    expect(has.note).toContain(`${p.backup} kept its own skill mine`);
  }, 60_000);

  test("a backup whose folder of that skill is a link keeps its own, and it is said once", async () => {
    const p = await pair({ as: "first" });
    const theirs = path.join(ROOT, `their-skill-${n}`);
    mkdirSync(theirs);
    writeFileSync(path.join(theirs, "SKILL.md"), "the backup's own, kept elsewhere");
    mkdirSync(path.join(p.dir(p.backup), "skills"));
    symlinkSync(theirs, path.join(p.dir(p.backup), "skills", "mine"));
    await p.stack();
    const { done } = await accepting(() => p.create("mine"));
    expect(readFileSync(path.join(theirs, "SKILL.md"), "utf8")).toBe("the backup's own, kept elsewhere");
    expect(done).toMatchObject({ mirrored: false, kept: [{ harnessId: p.backup, kind: "skill", text: "mine" }] });
    expect(done.note).toBe(`Saved on ${p.first}. ${p.backup} kept its own skill mine: the copy left it as it was.`);
  }, 60_000);
});
