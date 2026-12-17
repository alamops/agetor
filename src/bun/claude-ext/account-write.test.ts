/** account-write.ts (docs/plans/claude-mcp-plugins-parity.md §3.11, §7.2): which account a change is made on, and the copy after it. */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import type { AccountWrite } from "./types.ts";
import { rejectionMessage } from "../rejection-test-util.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-account-write-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude-default");
process.env.CODEX_HOME = path.join(ROOT, "codex");

const { makeAccountWrite, makeStackView } = await import("./account-write.ts");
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

const harness = (id: string): Harness => ({ id, kind: "claude-code", label: id }) as Harness;
const stackOf = (members: string[], mirrorMode: HarnessStack["mirrorMode"] = "full"): HarnessStack => ({
  id: "stack", label: "stack", kind: "claude-code", mirrorMode, createdAt: 0, updatedAt: 0, warnings: [],
  members: members.map((harnessId, position) => ({ harnessId, label: harnessId, position })) as HarnessStack["members"],
});

/** The module over a stack that a test may change, with a log of what ran in which order. */
function setup(stack: HarnessStack | null, o: { mirrorFails?: boolean } = {}) {
  const log: string[] = [];
  const lockedNow = new Set<string>();
  const w: { stack: HarnessStack | null; log: string[]; locked: () => string[]; write: AccountWrite } = {
    stack,
    log,
    locked: () => [...lockedNow],
    write: makeAccountWrite({
      // "claude-code" is how a task names the built-in account.
      getHarness: async (id) => (id === "gone" ? null : harness(id === "claude-code" ? "first" : id)),
      stackOf: async (id) => (w.stack?.members.some((m) => m.harnessId === id) ? w.stack : null),
      withLock: (id, fn) => withAccountConfigLock(`test:${id}`, async () => {
        log.push(`lock ${id}`);
        lockedNow.add(id);
        try {
          return await fn();
        } finally {
          lockedNow.delete(id);
          log.push(`unlock ${id}`);
        }
      }),
      mirror: async (s) => {
        log.push(`mirror ${s.members.map((m) => m.harnessId).join(",")} ${s.mirrorMode}${lockedNow.size > 0 ? " UNDER A LOCK" : ""}`);
        if (o.mirrorFails) throw new Error("disk full");
        return { copied: [], warnings: [] };
      },
    }),
  };
  return w;
}

describe("withAccountWrite", () => {
  test("an account in no stack writes itself, and nothing is copied", async () => {
    const w = setup(null);
    expect(await w.write("alone", async (ctx) => ctx)).toEqual({ writeAccount: "alone", members: ["alone"], mirrorsSettings: true });
    expect(w.log).toEqual(["lock alone", "unlock alone"]);
  });

  for (const asked of ["first", "backup"]) {
    test(`asked on the ${asked} account, the first one is written, then copied once after its lock is released`, async () => {
      const w = setup(stackOf(["first", "backup"]));
      const ctx = await w.write(asked, async (c) => {
        w.log.push("change");
        return c;
      });
      expect(ctx).toEqual({ writeAccount: "first", members: ["first", "backup"], mirrorsSettings: true });
      expect(w.log).toEqual(["lock first", "change", "unlock first", "mirror first,backup full"]);
    });
  }

  test("a stack in safe mode says that rules and hooks are not copied", async () => {
    const w = setup(stackOf(["first", "backup"], "safe"));
    expect((await w.write("backup", async (c) => c)).mirrorsSettings).toBe(false);
    expect(w.log.at(-1)).toBe("mirror first,backup safe");
  });

  test("the lock is taken by the account's own id, also when it is named by its kind", async () => {
    const w = setup(null);
    await w.write("claude-code", async () => {});
    expect(w.log).toEqual(["lock first", "unlock first"]);
  });

  test("a change that fails copies nothing, is reported as it is, and leaves the lock free", async () => {
    const w = setup(stackOf(["first", "backup"]));
    expect(await rejectionMessage(w.write("backup", async () => { throw new Error("refused"); }))).toContain("refused");
    expect(w.log).toEqual(["lock first", "unlock first"]);
    expect(await w.write("first", async () => "next")).toBe("next");
  });

  test("the change is answered only after the copy, so whoever tells the sessions afterwards tells them about both", async () => {
    const copying = Promise.withResolvers<void>();
    const copied = Promise.withResolvers<void>();
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup"]),
      withLock: (id, fn) => withAccountConfigLock(`test:${id}`, fn),
      mirror: async () => {
        copying.resolve();
        await copied.promise;
        return { copied: [], warnings: [] };
      },
    });
    let answered = false;
    const change = write("backup", async () => {}).then(() => void (answered = true));
    await copying.promise;
    // The lock is free while the copy runs: another change of the account gets in.
    await withAccountConfigLock("test:first", async () => {});
    expect(answered).toBe(false);
    copied.resolve();
    await change;
    expect(answered).toBe(true);
  });

  test("a copy that fails does not turn a stored change into a failed one", async () => {
    const w = setup(stackOf(["first", "backup"]), { mirrorFails: true });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await w.write("first", async () => "stored")).toBe("stored");
      expect(warn.mock.calls.flat().join(" ")).toContain("disk full");
    } finally {
      warn.mockRestore();
    }
  });

  test("two changes of one stack never overlap, whichever accounts they were asked on", async () => {
    const w = setup(stackOf(["first", "backup"]));
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const one = w.write("first", async () => {
      entered.resolve();
      await gate.promise;
      w.log.push("one done");
    });
    await entered.promise;
    const two = w.write("backup", async () => void w.log.push("two"));
    // A change of another account goes through meanwhile: the second one had every chance to run.
    await w.write("other", async () => {});
    expect(w.log).not.toContain("two");
    gate.resolve();
    await Promise.all([one, two]);
    expect(w.log.indexOf("two")).toBeGreaterThan(w.log.indexOf("one done"));
  });

  test("a stack reordered while the change waited: the new first account is written, under its own lock", async () => {
    const w = setup(stackOf(["first", "backup"]));
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const ahead = w.write("first", async () => {
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;
    const late = w.write("backup", async (c) => [c.writeAccount, ...w.locked()]);
    await w.write("other", async () => {});
    w.stack = stackOf(["backup", "first"]);
    gate.resolve();
    await ahead;
    expect(await late).toEqual(["backup", "backup"]);
  });

  test("a stack that became safe or was removed while the change ran is copied as it is now, or not at all", async () => {
    const safe = setup(stackOf(["first", "backup"]));
    await safe.write("first", async () => void (safe.stack = stackOf(["first", "backup"], "safe")));
    expect(safe.log.at(-1)).toBe("mirror first,backup safe");
    const gone = setup(stackOf(["first", "backup"]));
    await gone.write("first", async () => void (gone.stack = null));
    expect(gone.log).toEqual(["lock first", "unlock first"]);
  });

  test("an account that was removed is refused before anything runs", async () => {
    const w = setup(null);
    await expect(w.write("gone", async () => {})).rejects.toMatchObject({ code: "not-found" });
    expect(w.log).toEqual([]);
  });
});

describe("the stack view", () => {
  test("names the first account, all members and whether settings are copied; null in no stack", async () => {
    const view = (stack: HarnessStack | null) =>
      makeStackView({ getHarness: async (id) => harness(id === "claude-code" ? "backup" : id), stackOf: async (id) => (id === "backup" ? stack : null) });
    expect(await view(stackOf(["first", "backup"]))("claude-code")).toEqual({ writeAccount: "first", members: ["first", "backup"], mirrorsSettings: true });
    expect(await view(stackOf(["first", "backup"], "safe"))("backup")).toMatchObject({ mirrorsSettings: false });
    expect(await view(null)("backup")).toBeNull();
  });
});

describe("with the real stacks and the real mirror", () => {
  async function realStack(name: string, mirrorMode: HarnessStack["mirrorMode"]) {
    const homes = ["first", "backup"].map((m) => {
      const home = path.join(ROOT, `${name}-${m}`);
      mkdirSync(home, { recursive: true });
      const id = `${name}-${m}`;
      harnesses.insert({ id, kind: "claude-code", label: id, home, env: {} });
      return { id, settings: path.join(home, "settings.json") };
    });
    await harnessStacks.create({ label: name, kind: "claude-code", members: homes.map((h) => h.id), mirrorMode });
    return { first: homes[0]!, backup: homes[1]! };
  }
  const change = { skillOverrides: { notes: "off" }, permissions: { allow: ["Bash(ls:*)"] } };

  // The mirror's own tests skip Windows too.
  test.skipIf(process.platform === "win32")("a change asked on the backup is on the first account and copied; safe mode keeps the rules back", async () => {
    for (const mode of ["full", "safe"] as const) {
      const { first, backup } = await realStack(`real-${mode}`, mode);
      await makeAccountWrite()(backup.id, async (ctx) => {
        expect(ctx).toEqual({ writeAccount: first.id, members: [first.id, backup.id], mirrorsSettings: mode === "full" });
        writeFileSync(first.settings, JSON.stringify(change));
      });
      const copied = JSON.parse(readFileSync(backup.settings, "utf8"));
      expect(copied.skillOverrides).toEqual(change.skillOverrides);
      expect(copied.permissions).toEqual(mode === "full" ? change.permissions : undefined);
    }
  });
});
