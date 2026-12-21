/**
 * account-write.ts guards that code review 5 (R5-S2) found no test for (docs/architecture/claude-extensions.md): each test here
 * fails when its guard is taken out. The copy and the gate are stand-ins; `savedOwn` runs on the real provenance table and the real
 * store of saved originals.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import type { GateRun } from "./account-write.ts";
import type { MirrorReplacement } from "../harness-mirror.ts";
import type { AccountWrite } from "./types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-account-write-guards-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");

const { makeAccountWrite, savedOwn, withAcceptedReplacements } = await import("./account-write.ts");
const { withAccountConfigLock } = await import("../harness-mirror.ts");
const { mirrorProvenance, UNOWNED_STAMP } = await import("../harness-mirror-provenance.ts");
const { keyBackupRef, writeKeyBackups } = await import("../harness-mirror-backup.ts");
const { ExtError } = await import("./types.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const stackOf = (members: string[], mirrorMode: HarnessStack["mirrorMode"] = "full"): HarnessStack => ({
  id: "stack", label: "stack", kind: "claude-code", mirrorMode, createdAt: 0, updatedAt: 0, warnings: [],
  members: members.map((harnessId, position) => ({ harnessId, label: harnessId, position })) as HarnessStack["members"],
});

/** What the mirror reports for a backup's own `permissions` that the copy would replace. */
const ownRules = (allow: string[], harnessId = "backup"): MirrorReplacement => ({
  harnessId, label: harnessId, file: "settings.json", key: "permissions", own: { allow }, next: { allow: ["Read"] }, before: null,
});

let locks = 0;

/** `work`, with the warnings a copy that leaves something out logs kept off the test output. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    warn.mockRestore();
  }
}

/**
 * The module over a stack the test may change. `replaces` answers each dry run of the copy (the gate before a change has no
 * `before`; the gate after it does). The accounts' files are never read: every one is missing.
 */
function setup(stack: HarnessStack, replaces: (s: HarnessStack, gate: GateRun) => MirrorReplacement[]) {
  const log: string[] = [];
  const tag = `guards-${++locks}`;
  const w: { stack: HarnessStack; log: string[]; write: AccountWrite } = {
    stack,
    log,
    write: makeAccountWrite({
      getHarness: async (id) => ({ id, kind: "claude-code", label: id }) as Harness,
      stackOf: async (id) => (w.stack.members.some((m) => m.harnessId === id) ? w.stack : null),
      withLock: (id, fn) => withAccountConfigLock(`${tag}:${id}`, fn),
      mirror: async (s, opts) => {
        log.push(`mirror ${s.members.map((m) => m.harnessId).join(",")}${opts?.targetHarnessId ? ` to ${opts.targetHarnessId}` : ""}`);
        return { copied: [], warnings: [] };
      },
      replacements: async (s, gate = {}) => {
        log.push(`gate ${s.members.map((m) => m.harnessId).join(",")} ${s.mirrorMode}`);
        return replaces(s, gate);
      },
      lexists: async () => false,
      readText: () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      },
    }),
  };
  return w;
}

describe("a change whose account stopped being the stack's first while it ran", () => {
  test("R5-S2a: a change whose account became a backup while it ran is not answered as copied, and nothing is copied from it", async () => {
    const w = setup(stackOf(["first", "backup"]), () => []);
    const out = await w.write.withCopy("first", async () => {
      // The stack is reordered while the change is being made: "first" is a backup now.
      w.stack = stackOf(["backup", "first"]);
      return "stored";
    });
    expect(out).toEqual({
      result: "stored", copied: false, stacked: true, kept: [],
      note: "Saved on first, which is no longer the stack’s first account: the next copy to it may undo this change.",
    });
    // The positive control: the gate before the change ran, so a copy would have been logged the same way.
    expect(w.log).toEqual(["gate first,backup full"]);
  });

  test("R5-S2b: the gate after the change is not run on a stack whose first account is now another one", async () => {
    // A dry run of a copy from the new first account cannot read its files: had it run, the answer would be "could not tell".
    const w = setup(stackOf(["first", "backup"]), (s) => {
      if (s.members[0]?.harnessId !== "first") throw new Error("the new first account's settings cannot be read");
      return [];
    });
    const out = await quietly(() => w.write.withCopy("first", async () => {
      w.stack = stackOf(["backup", "first"]);
      return "stored";
    }));
    expect(out.note).toBe("Saved on first, which is no longer the stack’s first account: the next copy to it may undo this change.");
    expect(out).toMatchObject({ result: "stored", copied: false, stacked: true });
    // One gate, before the change; none after it on the reordered stack.
    expect(w.log).toEqual(["gate first,backup full"]);
  });
});

describe("an account left out of the copy", () => {
  test("R5-S2d: an account left out of the copy, for an entry nobody accepted, is not also listed with what it still has of the stack's", async () => {
    // "backup" has an own rule that only the gate after the change sees, so it is left out. Both backups still hold an env value an
    // earlier copy wrote, which Restore can give back: only "third", which the copy goes to, is told about it.
    const stale = (harnessId: string): MirrorReplacement => ({
      harnessId, label: harnessId, file: "settings.json", key: "env.FOO", own: "stack's", next: undefined, before: null, stacks: { restorable: true },
    });
    const w = setup(stackOf(["first", "backup", "third"]), (_s, gate) => {
      if (!gate.before) return [];
      gate.kept?.push(stale("backup"), stale("third"));
      return [ownRules(["Edit"])];
    });
    const out = await quietly(() => withAcceptedReplacements(null, () => w.write.withCopy("first", async () => "stored")));
    expect(w.log).toEqual(["gate first,backup,third full", "gate first,backup,third full", "mirror first,backup,third to third"]);
    expect(out).toMatchObject({ result: "stored", copied: false, stacked: true });
    expect(out.kept.map((r) => `${r.harnessId} ${r.kind} ${r.text}`)).toEqual(["backup rule allow Edit"]);
    expect(out.note).toBe(
      "Saved on first. It was not copied to backup, because backup has its own rule allow Edit, which Agetor could only see once the change was made, so nobody was asked."
      + " third still has the stack’s env FOO. Restore brings its own back.",
    );
  });
});

describe("a question answered for one mode of the stack", () => {
  test("R5-S2m: a gate passed while the stack was in safe mode is asked again in the same request once the stack copies in full", async () => {
    // Safe mode copies no rules, so nothing of the backup's would be replaced; in full mode its own rules would be.
    const w = setup(stackOf(["first", "backup"], "safe"), (s) => (s.mirrorMode === "full" ? [ownRules(["Edit"])] : []));
    let ran = false;
    const error = await withAcceptedReplacements(null, async () => {
      await w.write.check("backup");
      w.stack = stackOf(["first", "backup"], "full");
      await w.write("backup", async () => void (ran = true));
    }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ExtError);
    expect(error).toMatchObject({ code: "ext-stack-replaces", extra: { replaces: [{ harnessId: "backup", kind: "rule", text: "allow Edit" }] } });
    expect(ran).toBe(false);
    expect(w.log).toEqual(["gate first,backup safe", "gate first,backup full"]);
  });
});

describe("what a backup has saved of its own", () => {
  const row = (harnessId: string, stamp: number) => ({
    harnessId, stackId: "stack", scope: "key" as const, path: "settings.json", key: "permissions", valueHash: "h",
    srcMtimeMs: stamp, srcSize: stamp, preexisted: true, backupRef: keyBackupRef(harnessId, "settings.json"), updatedAt: 1,
  });

  test("R5-S2c: a value the mirror only points at (an un-owned restore pointer row) is never called the backup's own saved entry", async () => {
    // Both have the same saved original, with a rule the stack does not have; only the owned row is the mirror's replacement.
    for (const id of ["guards-owned", "guards-unowned"]) await writeKeyBackups(id, "settings.json", { permissions: { allow: ["Own"] } });
    await mirrorProvenance.upsert(row("guards-owned", 1000));
    await mirrorProvenance.upsert(row("guards-unowned", UNOWNED_STAMP));
    expect(await savedOwn(["guards-owned", "guards-unowned"], "permissions", { allow: ["Read"] })).toEqual(["guards-owned"]);
  });
});
