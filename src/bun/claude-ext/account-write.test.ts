/** account-write.ts (docs/plans/claude-mcp-plugins-parity.md §3.11, §7.2): which account a change is made on, and the copy after it. */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StackReplacement } from "../../shared/claude-ext.ts";
import type { Harness, HarnessStack } from "../../shared/types.ts";
import type { MirrorReplacement, MirrorResult } from "../harness-mirror.ts";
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

const { acceptToken, assertReplacements, describeReplacements, makeAccountWrite, makeStackView, withAcceptedReplacements, withSettingsChange } = await import("./account-write.ts");
const { mirrorStack, withAccountConfigLock } = await import("../harness-mirror.ts");
const { readKeyBackups } = await import("../harness-mirror-backup.ts");
const { ExtError } = await import("./types.ts");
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
function setup(stack: HarnessStack | null, o: { mirrorFails?: boolean; mirrored?: Partial<MirrorResult> } = {}) {
  const log: string[] = [];
  const lockedNow = new Set<string>();
  const w: {
    stack: HarnessStack | null;
    log: string[];
    locked: () => string[];
    write: AccountWrite;
    /** What the gate is told the copy would replace; a function throws. */
    replaces: MirrorReplacement[] | (() => never);
  } = {
    stack,
    log,
    replaces: [],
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
        return { copied: [], warnings: [], ...o.mirrored };
      },
      replacements: async (s) => {
        log.push(`gate ${s.members.map((m) => m.harnessId).join(",")}${lockedNow.size > 0 ? "" : " OUTSIDE THE LOCK"}`);
        return typeof w.replaces === "function" ? w.replaces() : w.replaces;
      },
    }),
  };
  return w;
}

/** What the mirror reports for a backup's own `permissions` that the copy would replace. */
const ownRules = (allow: string[], harnessId = "backup"): MirrorReplacement => ({
  harnessId, label: harnessId, file: "settings.json", key: "permissions", own: { allow }, next: { allow: ["Read"] }, before: null,
});

async function refused(work: Promise<unknown>): Promise<InstanceType<typeof ExtError>> {
  try {
    await work;
  } catch (e) {
    if (e instanceof ExtError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("withAccountWrite", () => {
  test("an account in no stack writes itself, and nothing is copied", async () => {
    const w = setup(null);
    expect(await w.write("alone", async (ctx) => ctx)).toEqual({ writeAccount: "alone", members: ["alone"], mirrorsSettings: true });
    expect(w.log).toEqual(["lock alone", "unlock alone"]);
  });

  for (const asked of ["first", "backup"]) {
    test(`asked on the ${asked} account, the first one is written and gated before and after the change, then copied once after its lock is released`, async () => {
      const w = setup(stackOf(["first", "backup"]));
      const ctx = await w.write(asked, async (c) => {
        w.log.push("change");
        return c;
      });
      expect(ctx).toEqual({ writeAccount: "first", members: ["first", "backup"], mirrorsSettings: true });
      expect(w.log).toEqual(["lock first", "gate first,backup", "change", "gate first,backup", "unlock first", "mirror first,backup full"]);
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
    expect(w.log).toEqual(["lock first", "gate first,backup", "unlock first"]);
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
      replacements: async () => [],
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
      // The kind of error is logged, not its text, which can quote a file.
      const said = warn.mock.calls.flat().join(" ");
      expect(said).toContain("copying a change to the other accounts of a stack failed: Error");
      expect(said).not.toContain("disk full");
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

  test("S9: a change waits for the copy of the one before it, so each copy brings its own change alone, in the order they were made", async () => {
    const order: string[] = [];
    let n = 0;
    const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const reached = Promise.withResolvers<void>();
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async (id) => (id === "other" ? null : stackOf(["first", "backup"])),
      withLock: (id, fn) => withAccountConfigLock(`test:${id}`, fn),
      mirror: async () => {
        const mine = n++;
        order.push(`copy ${mine} begins`);
        reached.resolve();
        await holds[mine]!.promise;
        order.push(`copy ${mine} ends`);
        return { copied: [], warnings: [] };
      },
      replacements: async () => [],
    });
    const one = write("first", async () => void order.push("change 0"));
    await reached.promise;
    const two = write("backup", async () => void order.push("change 1"));
    // Another account's change is not held up: the second one had its chance to run.
    await write("other", async () => {});
    expect(order).toEqual(["change 0", "copy 0 begins"]);
    for (const hold of holds) hold.resolve();
    await Promise.all([one, two]);
    expect(order).toEqual(["change 0", "copy 0 begins", "copy 0 ends", "change 1", "copy 1 begins", "copy 1 ends"]);
  });

  test("S9: a change that failed does not hold up the next one", async () => {
    const w = setup(stackOf(["first", "backup"]));
    const failed = w.write("first", async () => { throw new Error("refused"); }).catch((e: Error) => e.message);
    expect(await w.write("backup", async () => "next")).toBe("next");
    expect(await failed).toBe("refused");
  });

  test("N6: what is logged of a failed copy or gate names the kind of error, not its text", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const secret = "sk-ant-THESECRET";
      const failing = Object.assign(new Error(`cannot parse ${secret}`), { code: "EACCES" });
      const deps = {
        getHarness: async (id: string) => harness(id),
        stackOf: async () => stackOf(["first", "backup"]),
        withLock: <T>(id: string, fn: () => Promise<T>) => withAccountConfigLock(`test:${id}`, fn),
      };
      await makeAccountWrite({ ...deps, replacements: async () => [], mirror: async () => { throw failing; } })("first", async () => {});
      await makeAccountWrite({ ...deps, replacements: async () => [], mirror: async () => ({ copied: [], warnings: [`backup: settings.json: Unexpected token ${secret}`] }) })("first", async () => {});
      await makeAccountWrite({ ...deps, replacements: async () => { throw failing; }, mirror: async () => ({ copied: [], warnings: [] }) })("first", async () => {}).catch(() => {});
      const said = warn.mock.calls.flat().join("\n");
      expect(said).toContain("EACCES");
      expect(said).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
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
    expect(gone.log).toEqual(["lock first", "gate first,backup", "unlock first"]);
  });

  test("an account that was removed is refused before anything runs", async () => {
    const w = setup(null);
    await expect(w.write("gone", async () => {})).rejects.toMatchObject({ code: "not-found" });
    expect(w.log).toEqual([]);
  });
});

describe("what a request started and outlives it", () => {
  /** Runs `later` once the request has answered, as a timer the request set would. */
  const afterwards = <T>(later: () => Promise<T>): { done: Promise<T>; start: () => void } => {
    let start!: () => void;
    const done = new Promise<T>((resolve, reject) => {
      start = () => {
        setTimeout(() => void later().then(resolve, reject), 0);
      };
    });
    return { done, start };
  };

  test("does not take the request's accepted list", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Edit"])];
    const accept = acceptToken(describeReplacements(w.replaces));
    const later = afterwards(() => w.write("backup", async () => "late"));
    expect(await withAcceptedReplacements(accept, async () => {
      later.start();
      return w.write("backup", async () => "now");
    })).toBe("now");
    expect((await refused(later.done)).code).toBe("ext-stack-replaces");
  });

  test("does not skip a gate the request passed", async () => {
    const w = setup(stackOf(["first", "backup"]));
    const later = afterwards(() => w.write("backup", async () => "late"));
    await withAcceptedReplacements(null, async () => {
      await w.write.check("backup");
      later.start();
    });
    // Something of the backup's own came up after the request: the later write is asked about it.
    w.replaces = [ownRules(["Edit"])];
    expect((await refused(later.done)).code).toBe("ext-stack-replaces");
  });

  test("is no settings change", async () => {
    const edits: boolean[] = [];
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup"]),
      withLock: (id, fn) => withAccountConfigLock(`test-later:${id}`, fn),
      mirror: async () => ({ copied: [], warnings: ["x"], leftOut: [{ harnessId: "backup", rel: "skills/notes" }] }),
      replacements: async (_s, gate) => (edits.push(gate?.edit !== undefined), []),
    });
    const later = afterwards(() => write.withCopy("backup", async () => "late"));
    await withSettingsChange((doc) => doc, async () => {
      expect((await write.withCopy("backup", async () => "now")).copied).toBe(true);
      later.start();
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Not judged as the settings change: its gate gets no edit, and what is left out counts in full.
      expect((await later.done).copied).toBe(false);
    } finally {
      warn.mockRestore();
    }
    // Each write is gated before and after its change; the gate after a change judges the files as they are, with no edit.
    expect(edits).toEqual([true, false, false, false]);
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
    const stack = await harnessStacks.create({ label: name, kind: "claude-code", members: homes.map((h) => h.id), mirrorMode });
    return { first: homes[0]!, backup: homes[1]!, stack };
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

describe("what the copy would replace", () => {
  test("a list stops the change before it runs, with the list and its token; nothing is written or copied", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Read", "Bash(make *)"])];
    const err = await refused(withAcceptedReplacements(null, () => w.write("backup", async () => void w.log.push("change"))));
    expect(err.code).toBe("ext-stack-replaces");
    expect(err.message).toBe("Copying this change to the other accounts of the stack would replace 1 entry that only backup has. Nothing was changed.");
    const replaces: StackReplacement[] = [{ harnessId: "backup", label: "backup", kind: "rule", text: "allow Bash(make *)" }];
    expect(err.extra).toEqual({ replaces, accept: acceptToken(replaces) });
    expect(w.log).toEqual(["lock first", "gate first,backup", "unlock first"]);
    // Outside a request nothing is ever accepted.
    expect((await refused(w.write("first", async () => {}))).code).toBe("ext-stack-replaces");
  });

  test("the token lets exactly that list through; a list that grew, or another token, asks again", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Bash(make *)", "Edit"])];
    const asked = await refused(withAcceptedReplacements(null, () => w.write("backup", async () => {})));
    const accept = (asked.extra as { accept: string }).accept;
    expect(await withAcceptedReplacements(accept, () => w.write("backup", async () => "done"))).toBe("done");
    w.replaces = [ownRules(["Bash(make *)", "Edit", "Write"])];
    const again = await refused(withAcceptedReplacements(accept, () => w.write("backup", async () => "done")));
    expect((again.extra as { replaces: StackReplacement[] }).replaces.map((r) => r.text)).toEqual(["allow Bash(make *)", "allow Edit", "allow Write"]);
    for (const bad of ["", "x", "!!!!!!!!!!", `${accept}z`]) {
      expect((await refused(withAcceptedReplacements(bad, () => w.write("backup", async () => {})))).code).toBe("ext-stack-replaces");
    }
  });

  test("no stack, or nothing to replace, asks nothing", async () => {
    const alone = setup(null);
    alone.replaces = [ownRules(["Edit"])];
    expect(await alone.write("alone", async () => "done")).toBe("done");
    expect(alone.log).not.toContain("gate alone");
    const w = setup(stackOf(["first", "backup"]));
    expect(await w.write("backup", async () => "done")).toBe("done");
  });

  test("an answer that could not be had refuses the change: unknown is never nothing", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = () => {
      throw new Error("disk gone");
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const err = await refused(withAcceptedReplacements(null, () => w.write("backup", async () => void w.log.push("change"))));
      expect(err.code).toBe("ext-changed");
      expect(w.log).not.toContain("change");
    } finally {
      warn.mockRestore();
    }
  });

  test("check() asks the same question without a change, and a later write in the request is not asked again halfway", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Edit"])];
    expect((await refused(withAcceptedReplacements(null, () => w.write.check("backup")))).code).toBe("ext-stack-replaces");
    const accept = acceptToken(describeReplacements(w.replaces));
    const done = await withAcceptedReplacements(accept, async () => {
      await w.write.check("backup");
      w.replaces = [ownRules(["Edit", "Write"])];
      return w.write("backup", async () => "done");
    });
    expect(done).toBe("done");
  });

  test("assertReplacements inside the write, after the gate: the second question lists both parts", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Edit"])];
    const skill: StackReplacement = { harnessId: "backup", label: "backup", kind: "skill", text: "notes" };
    const gateOnly = acceptToken(describeReplacements(w.replaces));
    const err = await refused(withAcceptedReplacements(gateOnly, () => w.write("backup", async () => assertReplacements([skill]))));
    const both = (err.extra as { replaces: StackReplacement[] }).replaces;
    expect(both.map((r) => r.text)).toEqual(["allow Edit", "notes"]);
    expect(await withAcceptedReplacements(acceptToken(both), () => w.write("backup", async () => {
      assertReplacements([skill]);
      return "done";
    }))).toBe("done");
  });

  test("the copy counts as made only when the mirror brought everything", async () => {
    const answer = async (mirrored: Partial<MirrorResult> | "fails") => {
      const w = setup(stackOf(["first", "backup"]), mirrored === "fails" ? { mirrorFails: true } : { mirrored });
      return (await w.write.withCopy("backup", async () => "x")).copied;
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await answer({})).toBe(true);
      expect(await answer({ warnings: ["skipped 2 entries (symlink, never-copy cache)"], leftOut: [] })).toBe(true);
      expect(await answer({ warnings: ["settings.json is a symbolic link"], leftOut: [{ harnessId: "backup", rel: "settings.json" }] })).toBe(false);
      expect(await answer({ warnings: [], leftOut: [{ harnessId: "backup", rel: null }] })).toBe(false);
      // A mirror that does not say what it left out: its warnings count.
      expect(await answer({ warnings: ["something"] })).toBe(false);
      expect(await answer("fails")).toBe(false);
      expect((await setup(null).write.withCopy("alone", async () => "x")).copied).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("a settings change counts what the copy left out of settings.json, or of a whole account, and nothing else", async () => {
    const answer = async (leftOut: MirrorResult["leftOut"]) => {
      const w = setup(stackOf(["first", "backup"]), { mirrored: { warnings: ["something was left out"], leftOut } });
      return (await withSettingsChange((doc) => doc, () => w.write.withCopy("backup", async () => "x"))).copied;
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Left out at every copy, and nothing this change wrote: the backup's own skill folder, the plugin cache over its budget.
      expect(await answer([{ harnessId: "backup", rel: "skills/notes" }, { harnessId: "backup", rel: "plugins/cache" }])).toBe(true);
      expect(await answer([{ harnessId: "backup", rel: "skills/notes" }, { harnessId: "backup", rel: "settings.json" }])).toBe(false);
      expect(await answer([{ harnessId: "backup", rel: null }])).toBe(false);
      // A write that does not say which file it changed: everything left out counts.
      const w = setup(stackOf(["first", "backup"]), { mirrored: { warnings: ["x"], leftOut: [{ harnessId: "backup", rel: "skills/notes" }] } });
      expect((await w.write.withCopy("backup", async () => "x")).copied).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("a settings change counts a key left out only when it is a key the change touched", async () => {
    /** The first account's settings as the gate's dry run reads them; null: the run never applies the change. */
    const answer = async (rel: string, first: Record<string, unknown> | null, change: (doc: Record<string, unknown>) => Record<string, unknown> | null) => {
      const write = makeAccountWrite({
        getHarness: async (id) => harness(id),
        stackOf: async () => stackOf(["first", "backup"]),
        withLock: (id, fn) => withAccountConfigLock(`test-keys:${id}`, fn),
        mirror: async () => ({ copied: [], warnings: ["x"], leftOut: [{ harnessId: "backup", rel }] }),
        replacements: async (_s, gate) => {
          if (first) gate?.edit?.["settings.json"]?.(structuredClone(first));
          return [];
        },
      });
      return (await withSettingsChange(change, () => write.withCopy("backup", async () => "x"))).copied;
    };
    const addRule = (doc: Record<string, unknown>) => ({ ...doc, permissions: { allow: ["Read", "Edit"] } });
    const dropBar = (doc: Record<string, unknown>) => ({ ...doc, env: { FOO: "1" } });
    const first = { env: { FOO: "1", BAR: "2" }, permissions: { allow: ["Read"] } };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // A key the backup edited and the first account dropped long ago: left out at every copy, nothing to do with this change.
      expect(await answer("settings.json:env.OLD", first, addRule)).toBe(true);
      expect(await answer("settings.json:permissions", first, addRule)).toBe(false);
      expect(await answer("settings.json:env.BAR", first, dropBar)).toBe(false);
      expect(await answer("settings.json:permissions", first, dropBar)).toBe(true);
      // The gate never saw the change applied: its keys are unknown, and no key left out counts.
      expect(await answer("settings.json:permissions", null, addRule)).toBe(true);
      expect(await answer("settings.json", null, addRule)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32")("with the real mirror, a rule change is copied although the backup kept a key the first account dropped", async () => {
    const homes = ["first", "backup"].map((m) => {
      const home = path.join(ROOT, `kept-key-${m}`);
      mkdirSync(home, { recursive: true });
      harnesses.insert({ id: `kept-key-${m}`, kind: "claude-code", label: m, home, env: {} });
      return { id: `kept-key-${m}`, settings: path.join(home, "settings.json") };
    });
    const [first, backup] = homes as [(typeof homes)[0], (typeof homes)[0]];
    await harnessStacks.create({ label: "kept-key", kind: "claude-code", members: [first.id, backup.id], mirrorMode: "full" });
    const write = makeAccountWrite();
    const save = (doc: Record<string, unknown>) => writeFileSync(first.settings, JSON.stringify(doc));
    await write(first.id, async () => save({ env: { FOO: "1", BAR: "2" } }));
    // The backup edits a copied key, and the first account drops it: the next copy keeps it on the backup and stops copying it.
    writeFileSync(backup.settings, JSON.stringify({ ...JSON.parse(readFileSync(backup.settings, "utf8")), env: { FOO: "1", BAR: "mine" } }));
    save({ env: { FOO: "1" } });

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const addRule = (doc: Record<string, unknown>) => ({ ...doc, permissions: { allow: ["Read"] } });
      const added = await withSettingsChange(addRule, () => write.withCopy(backup.id, async () => save(addRule({ env: { FOO: "1" } }))));
      expect(JSON.parse(readFileSync(backup.settings, "utf8")).permissions).toEqual({ allow: ["Read"] });
      expect(added.copied).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("an accepted list is bound to the values behind it: two hooks that differ only in a masked header are asked about again", () => {
    const hook = (token: string): MirrorReplacement => ({
      harnessId: "backup", label: "backup", file: "settings.json", key: "hooks", before: null, next: {},
      own: { Stop: [{ hooks: [{ type: "http", url: "https://hooks.example/x", headers: { Authorization: `Bearer ${token}` } }] }] },
    });
    const [one, two] = [describeReplacements([hook("FIRST1")]), describeReplacements([hook("SECOND2")])];
    // The person sees the same row.
    expect(one.map((r) => r.text)).toEqual(two.map((r) => r.text));
    expect(acceptToken(one)).not.toBe(acceptToken(two));
    expect(acceptToken(describeReplacements([hook("FIRST1")]))).toBe(acceptToken(one));
    for (const secret of ["FIRST1", "SECOND2"]) expect(acceptToken(one) + acceptToken(two)).not.toContain(secret);
  });

  test("a stack edited after check() is asked about again by the write of the same request", async () => {
    const w = setup(stackOf(["first", "backup"]));
    const err = await refused(withAcceptedReplacements(null, async () => {
      await w.write.check("backup");
      // Another account joins the stack, with something of its own the copy would replace.
      w.stack = stackOf(["first", "backup", "third"]);
      w.replaces = [ownRules(["Edit"], "third")];
      return w.write("backup", async () => "done");
    }));
    expect(err.code).toBe("ext-stack-replaces");
    expect(w.log).not.toContain("UNDER A LOCK");
  });

  test("after the change, an entry nobody accepted keeps the copy from that account and is named, and nothing is asked", async () => {
    const w = setup(stackOf(["first", "backup"]));
    let calls = 0;
    w.replaces = () => {
      calls += 1;
      // The gate before the change found nothing; the change itself created what the backup has of its own.
      return (calls === 1 ? [] : [ownRules(["Edit"])]) as never;
    };
    const done = await withAcceptedReplacements(null, () => w.write.withCopy("backup", async () => "made"));
    expect(done).toEqual({
      result: "made",
      copied: false,
      stacked: true,
      kept: [{ harnessId: "backup", label: "backup", kind: "rule", text: "allow Edit" }],
      // Nothing was asked before the change, so the note says the entry could not be asked about (re-review M2).
      note: "Saved on first. It was not copied to backup, because backup has its own rule allow Edit, which Agetor could only see once the change was made, so nobody was asked.",
    });
    expect(w.log.some((l) => l.startsWith("mirror"))).toBe(false);
  });

  test("after the change, an entry nobody accepted does not cost the stack's other accounts the copy", async () => {
    const targets: unknown[] = [];
    let calls = 0;
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup", "third", "fourth"]),
      withLock: (id, fn) => withAccountConfigLock(`test-only:${id}`, fn),
      mirror: async (_s, opts) => {
        targets.push(opts?.targetHarnessId);
        if (opts?.targetHarnessId === "fourth") throw new Error("disk full");
        return { copied: [], warnings: [], leftOut: [] };
      },
      replacements: async (_s, gate) => {
        if ((calls += 1) === 1) return [];
        // What the held account keeps of its own is not said beside the reason it got nothing.
        gate?.kept?.push({ ...ownRules(["Bash"]), key: "model" });
        return [ownRules(["Edit"])];
      },
      lexists: async () => true,
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const done = await withAcceptedReplacements(null, () => write.withCopy("backup", async () => "made"));
      expect(targets).toEqual(["third", "fourth"]);
      expect(done).toEqual({
        result: "made", copied: false, stacked: true, reached: ["third"],
        kept: [{ harnessId: "backup", label: "backup", kind: "rule", text: "allow Edit" }],
        note: "Saved on first. It was not copied to backup, because backup has its own rule allow Edit, which Agetor could only see once the change was made, so nobody was asked. "
          + "It was not copied to fourth either.",
      });
    } finally {
      warn.mockRestore();
    }
  });

  test("after the change, what the request accepted is not asked about or held again", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Edit"])];
    const token = acceptToken(describeReplacements(w.replaces));
    const done = await withAcceptedReplacements(token, () => w.write.withCopy("backup", async () => "made"));
    expect(done).toEqual({ result: "made", copied: true, stacked: true, kept: [], reached: ["backup"] });
    expect(w.log.filter((l) => l.startsWith("gate"))).toHaveLength(2);
    expect(w.log.at(-1)).toBe("mirror first,backup full");
  });

  test("after the change, a gate that cannot tell holds the copy and says so", async () => {
    const w = setup(stackOf(["first", "backup"]));
    let calls = 0;
    w.replaces = () => {
      calls += 1;
      if (calls === 1) return [] as never;
      throw new Error("disk gone");
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const done = await withAcceptedReplacements(null, () => w.write.withCopy("backup", async () => "made"));
      expect(done).toMatchObject({ result: "made", copied: false, stacked: true, kept: [] });
      expect(done.note).toBe("Saved on first. It was not copied to backup, because Agetor could not tell what the copy would replace there.");
      expect(w.log.some((l) => l.startsWith("mirror"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("the copy brings only what the change touched; a change that says nothing copies everything; one that touches nothing copies nothing", async () => {
    const onlys: (readonly string[] | undefined)[] = [];
    const gates: (readonly string[] | undefined)[] = [];
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup"]),
      withLock: (id, fn) => withAccountConfigLock(`test-only:${id}`, fn),
      mirror: async (_s, opts) => (onlys.push(opts?.only), { copied: [], warnings: [], leftOut: [] }),
      replacements: async (_s, gate) => (gates.push(gate?.only), []),
    });
    await write("backup", async () => {});
    await withSettingsChange((doc) => doc, () => write("backup", async () => {}));
    await write("backup", async () => {}, { predict: { ".claude.json": (doc) => doc } });
    await write("backup", async () => {}, { touched: ["plugins/installed_plugins.json:plugins.p@m", "plugins/cache"] });
    const gatesBefore = gates.length;
    let ran = false;
    const nothing = await write.withCopy("backup", async () => { ran = true; return "made"; }, { touched: [] });
    // A change of nothing an account holds (a repository's own .mcp.json): no gate, no copy, and no stack part in the answer.
    expect(ran).toBe(true);
    expect(nothing).toEqual({ result: "made", copied: true, stacked: false, kept: [] });
    expect(gates.length).toBe(gatesBefore);
    expect(onlys).toEqual([undefined, ["settings.json"], [".claude.json"], ["plugins/installed_plugins.json", "plugins/cache"]]);
  });

  test("what the copy says became of each item is said once per account, apart from what an account kept of its own; an undo's list reaches the copy", async () => {
    const given: unknown[] = [];
    const at = (harnessId: string, rel: string, fate: "absent" | "kept" | "given-back" | "files-gone" | "unreadable") => ({ harnessId, rel, fate });
    const giveBack = [{ harnessId: "backup", file: "settings.json", key: "permissions", original: "0".repeat(64) }];
    const replaced = [{ harnessId: "backup", file: "settings.json", key: "model", original: "1".repeat(64) }];
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup", "third"]),
      withLock: (id, fn) => withAccountConfigLock(`test-only:${id}`, fn),
      mirror: async (_s, opts) => {
        given.push(opts);
        return {
          copied: [], warnings: [], replaced,
          leftOut: [
            { harnessId: "backup", rel: "settings.json:enabledPlugins.p@m" }, { harnessId: "third", rel: "settings.json:enabledPlugins.p@m" },
            { harnessId: "backup", rel: "plugins/cache" }, { harnessId: "backup", rel: "skills/elsewhere" }, { harnessId: "backup", rel: "settings.json:model" },
          ],
          fates: [
            at("backup", "settings.json:enabledPlugins.p@m", "absent"), at("third", "settings.json:enabledPlugins.p@m", "kept"),
            at("backup", "plugins/cache", "absent"), at("backup", "settings.json:permissions", "given-back"),
            at("third", "settings.json:permissions", "unreadable"), at("third", "plugins/installed_plugins.json:plugins.q@m", "files-gone"),
          ],
        };
      },
      replacements: async () => [],
    });
    const done = await write.withCopy("first", async () => "made", { touched: ["settings.json", "plugins/cache"], giveBack });
    expect(given).toEqual([{ only: ["settings.json", "plugins/cache"], giveBack, around: expect.any(Function) }]);
    expect(done).toEqual({
      // Its own switch of one plugin does not take the change itself from an account.
      result: "made", copied: false, stacked: true, replaced, reached: ["third"],
      kept: [{ harnessId: "third", label: "third", kind: "setting", text: "plugin p@m" }],
      note: "Saved on first. third kept its own plugin p@m: the copy left it as it was. backup did not get plugin p@m and the plugins’ files. "
        + "backup has its own permissions back. third did not get its own plugin q@m (install record) back, because the files are gone. "
        + "third did not get its own permissions back, because the saved copy cannot be read.",
    });
  });

  test("an entry the caller takes out itself right after is in nothing the answer says, and its account counts as reached", async () => {
    const mine = (harnessId: string) => ({ harnessId, label: harnessId, file: "settings.json", key: "skillOverrides.notes", own: "off", next: undefined, before: null });
    let others = [mine("backup"), mine("third")];
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup", "third"]),
      withLock: (id, fn) => withAccountConfigLock(`test-only:${id}`, fn),
      mirror: async () => ({ copied: [], warnings: [], leftOut: [] }),
      replacements: async (_stack, gate) => (gate?.kept?.push(...others), []),
    });
    const settled = [{ harnessId: "backup", kind: "skill" as const, text: "notes" }];
    const change = async () => write.withCopy("first", async () => "made", { touched: ["settings.json"], settled });
    const row = { harnessId: "third", label: "third", kind: "skill" as const, text: "notes" };
    expect(await change()).toEqual({
      result: "made", copied: false, stacked: true, kept: [row], reached: ["backup"],
      note: "Saved on first. third kept its own skill notes: the copy left it as it was.",
    });
    others = [mine("backup")];
    expect(await change()).toEqual({ result: "made", copied: true, stacked: true, kept: [], reached: ["backup", "third"] });
  });

  test("a change the first account had already is copied all the same: what is said is who lacked it, and nothing when nobody did", async () => {
    let now: Partial<MirrorResult> = {};
    let gates = 0;
    const write = makeAccountWrite({
      getHarness: async (id) => harness(id),
      stackOf: async () => stackOf(["first", "backup", "third"]),
      withLock: (id, fn) => withAccountConfigLock(`test-only:${id}`, fn),
      mirror: async () => ({ copied: [], warnings: [], leftOut: [], ...now }),
      replacements: async () => ((gates += 1), []),
    });
    let same: "had" | false = "had";
    const copied = async (mirrored: Partial<MirrorResult>) => {
      now = mirrored;
      const { result: _made, ...copy } = await write.withCopy("first", async () => "made", { touched: ["plugins/cache"], unchanged: () => same });
      return copy;
    };
    expect(await copied({})).toEqual({ copied: true, stacked: false, kept: [], reached: ["backup", "third"] });
    expect(await copied({ copied: ["backup:plugins/cache"] })).toEqual({
      copied: true, stacked: true, kept: [], wrote: ["backup"], reached: ["backup", "third"], note: "first had this already. It was copied to backup now.",
    });
    expect(await copied({ copied: ["backup:plugins/cache"], leftOut: [{ harnessId: "third", rel: null }] })).toEqual({
      copied: false, stacked: true, kept: [], wrote: ["backup"], reached: ["backup"],
      note: "first had this already. It was copied to backup now. It was not copied to third.",
    });
    expect(await copied({ leftOut: [{ harnessId: "third", rel: null }] })).toEqual({
      copied: false, stacked: true, kept: [], reached: ["backup"], note: "first had this already. It was not copied to third.",
    });
    // Judged again after it like any other change, for the copy follows.
    expect(gates).toBe(8);
    same = false;
    expect(await copied({ copied: ["backup:plugins/cache"] })).toEqual({ copied: true, stacked: true, kept: [], wrote: ["backup"], reached: ["backup", "third"] });
  });

  test("a change certain to be refused is refused under the lock before the question, and not made", async () => {
    const w = setup(stackOf(["first", "backup"]));
    w.replaces = [ownRules(["Edit"])];
    let made = false;
    const refuses = async (ctx: { writeAccount: string }) => {
      w.log.push(`look at ${ctx.writeAccount}`);
      throw new ExtError("not-found", "not there");
    };
    expect((await refused(withAcceptedReplacements(null, () => w.write.withCopy("backup", async () => void (made = true), { refuses })))).code).toBe("not-found");
    expect(made).toBe(false);
    expect(w.log).toEqual(["lock first", "look at first", "unlock first"]);
  });

  test("a stack that cannot be read after the change: the answer says the copy is not known, never that there was no stack (re-review N2)", async () => {
    for (const failing of [4, 5]) {
      // Calls: where the account is, again under its lock, the gate, the gate after the change, the copy.
      let calls = 0;
      const write = makeAccountWrite({
        getHarness: async (id) => harness(id),
        stackOf: async () => {
          calls += 1;
          if (calls === failing) throw new Error("database busy");
          return stackOf(["first", "backup"]);
        },
        withLock: (id, fn) => withAccountConfigLock(`test-only:${id}`, fn),
        mirror: async () => ({ copied: [], warnings: [], leftOut: [] }),
        replacements: async () => [],
      });
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const done = await withAcceptedReplacements(null, () => write.withCopy("first", async () => "made"));
        expect({ failing, ...done }).toEqual({
          failing, result: "made", copied: false, stacked: true, kept: [],
          note: "Saved on first. It was not copied to the stack’s other accounts, because Agetor could not tell what the copy would replace there.",
        });
      } finally {
        warn.mockRestore();
      }
    }
  });

  test("the list never holds a value: a hook's header and address secrets are masked, a variable is named only", () => {
    const list = describeReplacements([
      {
        harnessId: "backup", label: "Backup", file: "settings.json", key: "hooks", before: null, next: {},
        own: { Stop: [{ matcher: "Bash", hooks: [{ type: "http", url: "https://user:PASSWORD1@hooks.example/x?token=TOKEN2", headers: { Authorization: "Bearer HEADER3" } }] }] },
      },
      { harnessId: "backup", label: "Backup", file: "settings.json", key: "env.API_KEY", own: "ENVVALUE4", next: "other", before: null },
      { harnessId: "backup", label: "Backup", file: ".claude.json", key: "mcpServers.files", own: { command: "x", env: { K: "SERVER5" } }, next: {}, before: null },
      { harnessId: "backup", label: "Backup", file: "settings.json", key: "model", own: "opus", next: "sonnet", before: null },
      // What the first account held before the change goes for every account: it is not the backup's own.
      { harnessId: "backup", label: "Backup", file: "settings.json", key: "env.SAME", own: "a", next: "b", before: { value: "a" } },
    ]);
    expect(list.map((r) => [r.kind, r.text.replace(/https:\S+/, "<url>")])).toEqual([
      ["hook", "Stop Bash: <url>"],
      ["setting", "env API_KEY"],
      ["setting", "MCP server files"],
      ["setting", "model"],
    ]);
    const shown = JSON.stringify(list);
    for (const secret of ["PASSWORD1", "TOKEN2", "HEADER3", "ENVVALUE4", "SERVER5"]) expect(shown).not.toContain(secret);
  });
});

describe("the gate against the real mirror", () => {
  let n = 0;
  async function pair(mirrorMode: HarnessStack["mirrorMode"], first: unknown, backup: unknown) {
    const name = `gate-${++n}-${mirrorMode}`;
    const homes = ["first", "backup"].map((m) => {
      const home = path.join(ROOT, `${name}-${m}`);
      mkdirSync(home, { recursive: true });
      const id = `${name}-${m}`;
      harnesses.insert({ id, kind: "claude-code", label: id, home, env: {} });
      return { id, settings: path.join(home, "settings.json") };
    });
    writeFileSync(homes[0]!.settings, JSON.stringify(first));
    writeFileSync(homes[1]!.settings, JSON.stringify(backup));
    const stack = await harnessStacks.create({ label: name, kind: "claude-code", members: homes.map((h) => h.id), mirrorMode });
    return { first: homes[0]!, backup: homes[1]!, stack };
  }
  const listed = (e: InstanceType<typeof ExtError>) => (e.extra as { replaces: StackReplacement[] }).replaces;
  const BACKUP_OWN = {
    permissions: { allow: ["Read", "Bash(own *)"], additionalDirectories: ["/own"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "own-hook" }] }] },
    env: { SHARED: "backup-value", ONLY_BACKUP: "kept" },
  };

  /** What is saved of the backup's own `settings.json` entries, for Restore and the give-back. */
  const savedKeys = async (id: string) => Object.keys(await readKeyBackups(id, "settings.json")).filter((k) => !k.startsWith("("));
  /** A change that is copied, with the console's warnings of what the copy left out kept quiet. */
  async function quietly<T>(work: () => Promise<T>): Promise<T> {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      return await work();
    } finally {
      warn.mockRestore();
    }
  }

  test.skipIf(process.platform === "win32")("full mode: what only the backup has is kept by a change, unasked and unsaved, and named without a value; the stack's Save replaces it, and it is the stack's then", async () => {
    const firstHooks = { Stop: [{ hooks: [{ type: "command", command: "first-hook" }] }] };
    const { first, backup, stack } = await pair("full", { permissions: { allow: ["Read"] }, hooks: firstHooks, env: { SHARED: "first-value" } }, BACKUP_OWN);
    const write = makeAccountWrite();
    // Design B (owner decisions O11, O17): a change made here asks nothing about a backup's own entry and leaves it as it is.
    const done = await quietly(() => withAcceptedReplacements(null, () => write.withCopy(backup.id, async () => "made")));
    expect(done).toMatchObject({ result: "made", copied: false, stacked: true });
    // A key the copy left whole is named as a key; `env` is merged part by part, so only its part is.
    expect(done.kept.map((r) => [r.harnessId, r.kind, r.text])).toEqual([
      [backup.id, "setting", "permissions"],
      [backup.id, "setting", "hooks"],
      [backup.id, "setting", "env SHARED"],
    ]);
    expect(done.note).toContain(`${backup.id} kept its own`);
    expect(JSON.stringify(done)).not.toContain("backup-value");
    expect(JSON.parse(readFileSync(backup.settings, "utf8"))).toEqual(BACKUP_OWN);
    expect(await savedKeys(backup.id)).toEqual([]);
    // Only the stack's Save replaces it, and saves the backup's own first.
    await quietly(() => mirrorStack(stack, {}));
    const copied = JSON.parse(readFileSync(backup.settings, "utf8"));
    expect(copied.permissions).toEqual({ allow: ["Read"] });
    expect(copied.hooks).toEqual(firstHooks);
    expect(copied.env).toEqual({ SHARED: "first-value", ONLY_BACKUP: "kept" });
    expect((await savedKeys(backup.id)).sort()).toEqual(["env.SHARED", "hooks", "permissions"]);
    // What the Save wrote is the stack's now: the next change asks nothing, also when it changes those entries, and copies them.
    const next = await write.withCopy(backup.id, async () => {
      writeFileSync(first.settings, JSON.stringify({ permissions: { allow: ["Edit"] }, env: { SHARED: "newer" } }));
      return "done";
    });
    expect(next).toMatchObject({ result: "done", copied: true });
    const now = JSON.parse(readFileSync(backup.settings, "utf8"));
    expect([now.permissions, now.env]).toEqual([{ allow: ["Edit"] }, { SHARED: "newer", ONLY_BACKUP: "kept" }]);
  });

  test.skipIf(process.platform === "win32")("safe mode leaves rules and hooks alone, so they are never listed", async () => {
    const { backup } = await pair("safe", { permissions: { allow: ["Read"] } }, { permissions: BACKUP_OWN.permissions, hooks: BACKUP_OWN.hooks });
    expect(await makeAccountWrite()(backup.id, async () => "done")).toBe("done");
    expect(JSON.parse(readFileSync(backup.settings, "utf8")).permissions).toEqual(BACKUP_OWN.permissions);
  });

  test.skipIf(process.platform === "win32")("an account the copy refuses is not listed, and the copy is not counted as made", async () => {
    const { backup } = await pair("full", { permissions: { allow: ["Read"] } }, {});
    const elsewhere = path.join(ROOT, `elsewhere-${n}.json`);
    writeFileSync(elsewhere, JSON.stringify(BACKUP_OWN));
    rmSync(backup.settings);
    symlinkSync(elsewhere, backup.settings);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { copied } = await makeAccountWrite().withCopy(backup.id, async () => {});
      expect(copied).toBe(false);
      expect(JSON.parse(readFileSync(elsewhere, "utf8"))).toEqual(BACKUP_OWN);
    } finally {
      warn.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32")("a change that adds the first rule, or removes one, leaves the backup's own rules as they are and names them", async () => {
    const { makeSettingsEdit } = await import("./settings-edit.ts");
    const { first, backup } = await pair("full", { env: { A: "1" } }, { permissions: { allow: ["Bash(own *)"] } });
    const edit = makeSettingsEdit({ accountWrite: makeAccountWrite(), getHarness: async (id) => harnesses.getByIdOrKind(id), dataDir: DATA_DIR });
    // The copy as it is now touches no `permissions`; the change would make it replace the backup's. Design B: it keeps them, unasked.
    const added = await quietly(() => withAcceptedReplacements(null, () =>
      edit.edit({ kind: "user", harnessId: backup.id }, { kind: "rule-add", behavior: "allow", rule: "Read" })));
    expect(added).toMatchObject({ changed: true, copied: false });
    expect((added.kept ?? []).map((r) => [r.harnessId, r.text])).toEqual([[backup.id, "permissions"]]);
    expect(JSON.parse(readFileSync(first.settings, "utf8")).permissions).toEqual({ allow: ["Read"] });
    expect(JSON.parse(readFileSync(backup.settings, "utf8")).permissions).toEqual({ allow: ["Bash(own *)"] });
    expect(await savedKeys(backup.id)).not.toContain("permissions");
    // A backup with an entry of its own beside the stack's rules: removing one of the stack's two leaves its list as it is too.
    writeFileSync(first.settings, JSON.stringify({ env: { A: "1" }, permissions: { allow: ["Read", "Grep"] } }));
    writeFileSync(backup.settings, JSON.stringify({ env: { A: "1" }, permissions: { allow: ["Read", "Edit"] } }));
    const removed = await quietly(() => withAcceptedReplacements(null, () =>
      edit.edit({ kind: "user", harnessId: backup.id }, { kind: "rule-remove", behavior: "allow", rule: "Read" })));
    expect(removed).toMatchObject({ changed: true, copied: false });
    expect((removed.kept ?? []).map((r) => [r.harnessId, r.text])).toEqual([[backup.id, "permissions"]]);
    expect(JSON.parse(readFileSync(backup.settings, "utf8")).permissions).toEqual({ allow: ["Read", "Edit"] });
    expect(await savedKeys(backup.id)).not.toContain("permissions");
  });

  test.skipIf(process.platform === "win32")("asked before the write, the backup's skill folder is the one question; the copy's part of its own is kept, not asked", async () => {
    const { backup } = await pair("full", { permissions: { allow: ["Read"] } }, { permissions: { allow: ["Bash(own *)"] } });
    const skill: StackReplacement = { harnessId: backup.id, label: backup.id, kind: "skill", text: "notes" };
    const write = makeAccountWrite();
    const work = () => {
      assertReplacements([skill]);
      return write.withCopy(backup.id, async () => "done");
    };
    const err = await refused(withAcceptedReplacements(null, async () => work()));
    // Design B: the merged `permissions` of the backup's own is not part of the question any more.
    expect(listed(err).map((r) => r.text)).toEqual(["notes"]);
    const done = await quietly(() => withAcceptedReplacements((err.extra as { accept: string }).accept, async () => work()));
    expect(done).toMatchObject({ result: "done", copied: false });
    expect(done.kept.map((r) => r.text)).toEqual(["permissions"]);
    expect(JSON.parse(readFileSync(backup.settings, "utf8")).permissions).toEqual({ allow: ["Bash(own *)"] });
    expect(await savedKeys(backup.id)).not.toContain("permissions");
  });
});
