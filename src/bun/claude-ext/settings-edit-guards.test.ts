/**
 * settings-edit.ts guards that code review 5 (R5-S2) found no test for (docs/architecture/claude-extensions.md): each test here
 * fails when its guard is taken out. Real files in temporary folders; the account write and its copy are a stand-in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import type { AccountWrite, AccountWriteOptions } from "./types.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-settings-edit-guards-")));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");

const { makeSettingsEdit } = await import("./settings-edit.ts");
const { amendBackup, loadBackup, saveBackup, textHash } = await import("./settings-files.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

type Ctx = { writeAccount: string; members: string[]; mirrorsSettings: boolean };

const ACCOUNTS = ["first", "backup", "third"] as const;
const home = (id: string) => path.join(ROOT, id);
const settingsOf = (id: string) => path.join(home(id), "settings.json");
const harness = (id: string): Harness | null =>
  (ACCOUNTS as readonly string[]).includes(id) ? ({ id, kind: "claude-code", label: id, home: home(id), env: {} } as unknown as Harness) : null;
const read = (id: string): unknown => JSON.parse(readFileSync(settingsOf(id), "utf8"));
const write = (id: string, doc: unknown) => writeFileSync(settingsOf(id), `${JSON.stringify(doc, null, 2)}\n`);

/** The stack as the account write sees it now: "first" is its first account, and `members` are still in it. */
let members: string[] = [];
/** What the copy after the next change answers: whether it reached every account. */
let copiedNext = true;
const accountWrite: AccountWrite = Object.assign(
  async <T>(_harnessId: string, fn: (ctx: Ctx) => Promise<T>) => fn({ writeAccount: "first", members, mirrorsSettings: true }),
  {
    check: async () => {},
    withCopy: async <T>(_harnessId: string, fn: (ctx: Ctx) => Promise<T>, opts?: AccountWriteOptions) => {
      const ctx = { writeAccount: "first", members, mirrorsSettings: true };
      await opts?.refuses?.(ctx);
      return { result: await fn(ctx), copied: copiedNext, stacked: true, kept: [] };
    },
  },
);

describe("the undo of a skill switch that took a backup's own switch out", () => {
  test("R5-S2i: the account whose own switch the undo gives back is not also named as one the undo did not reach, nor as one whose own was not put back", async () => {
    for (const id of ACCOUNTS) mkdirSync(home(id), { recursive: true });
    write("first", { skillOverrides: { notes: "off" } });
    // The backup's own switch was taken out with the change; it and "third" got the change from the stack's copy, over a value
    // of their own.
    write("backup", {});
    write("third", {});
    const edit = makeSettingsEdit({ accountWrite, getHarness: async (id) => harness(id), dataDir: DATA_DIR });
    members = ["first", "backup", "third"];
    const { backupId } = await edit.edit({ kind: "user", harnessId: "first" }, { kind: "skill-state", name: "notes", state: "on" });
    expect(read("first")).toEqual({});
    await amendBackup(DATA_DIR, backupId!, { own: { harnessId: "backup", name: "notes", value: "name-only" }, reached: ["backup", "third"], overwrote: ["backup", "third"] });

    // Both have left the stack since.
    members = ["first"];
    const undone = await edit.undo(backupId!);

    // The backup has its own switch back wherever it is now, so only "third" is told to take the change out by hand, and that its own
    // was not put back.
    expect(read("first")).toEqual({ skillOverrides: { notes: "off" } });
    expect(read("backup")).toEqual({ skillOverrides: { notes: "name-only" } });
    expect(undone).toEqual({
      copied: false, stacked: true, kept: [],
      note: "Undone on first. third got this change and is no longer in its stack, so the undo did not reach it: take the change out there by hand."
        + " What the copy of this change had replaced of third’s own was not put back: it is no longer in the stack.",
    });
  });
});

describe("the undo of a change the first account had already", () => {
  test("R6-S1c: its saved original stays while the undo's copy did not reach every account, so it can be made again; once it did, it goes", async () => {
    for (const id of ACCOUNTS) mkdirSync(home(id), { recursive: true });
    const edit = makeSettingsEdit({ accountWrite, getHarness: async (id) => harness(id), dataDir: DATA_DIR });
    members = ["first", "backup"];
    // The way back of a change "first" had already (`saveUnchanged`): its file as it is, which still fits the undo.
    write("first", { permissions: { allow: ["Read"] } });
    const text = readFileSync(settingsOf("first"), "utf8");
    const saved = () => saveBackup(DATA_DIR, { target: { kind: "user", harnessId: "first" }, path: settingsOf("first"), before: text, wrote: textHash(text) });

    const failed = await saved();
    copiedNext = false;
    try {
      expect((await edit.undo(failed)).copied).toBe(false);
    } finally {
      copiedNext = true;
    }
    // Still there: another undo copies it again.
    expect(loadBackup(DATA_DIR, failed).before).toBe(text);
    expect((await edit.undo(failed)).copied).toBe(true);
    // Positive control: an undo whose copy reached every account drops it.
    expect(() => loadBackup(DATA_DIR, failed)).toThrow("no longer saved");
    expect(read("first")).toEqual({ permissions: { allow: ["Read"] } });
  });
});
