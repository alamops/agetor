/**
 * Review 5's R5-S1: a Codex `config.toml` copy that gives many of the account's own entries back, and Restore of many, must check
 * the whole file a bounded number of times, not once per entry (CLAUDE.md: long work on the main thread is a cooperative job). The
 * number of whole-file parses is counted, so the test does not depend on how fast or loaded the machine is.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
/** Every folder this file makes is in here, and goes with it. */
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-toml-cost-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;

let dbm: typeof import("./db.ts");
let mirror: typeof import("./harness-mirror.ts");
let stacks: typeof import("./harness-stacks.ts");
let restoreHarnesses: (() => void) | undefined;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  dbm = await import("./db.ts");
  mirror = await import("./harness-mirror.ts");
  stacks = await import("./harness-stacks.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
});
afterAll(() => {
  restoreHarnesses?.();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

const N = 40;
const PROJECTS = 50;

let seq = 0;
async function pair() {
  const n = ++seq;
  const account = (name: string) => {
    const home = mkdtempSync(path.join(ROOT, `agetor-toml-cost-${name}-`));
    const id = `toml-cost-${name}-${n}`;
    dbm.harnesses.insert({ id, kind: "codex", label: id, home, env: {} } as never);
    const root = path.join(home, ".codex");
    mkdirSync(root, { recursive: true });
    return { id, root };
  };
  const [first, backup] = [account("first"), account("backup")];
  const stack = await stacks.harnessStacks.create({ label: `toml-cost-${n}`, kind: "codex", members: [first.id, backup.id], mirrorMode: "full" });
  return { first, backup, stack };
}

const servers = (who: string) => Array.from({ length: N }, (_, i) => `[mcp_servers.s${i}]\ncommand = "${who}-${i}"\n`).join("\n");
const projects = () => Array.from({ length: PROJECTS }, (_, i) => `[projects."/work/p${i}"]\ntrust_level = "trusted"\n`).join("\n");
const tops = () => Array.from({ length: N }, (_, i) => `t${i} = "stack-${i}"`).join("\n");
const toml = (root: string, text: string) => writeFileSync(path.join(root, "config.toml"), text);
const text = (root: string) => readFileSync(path.join(root, "config.toml"), "utf8");

/** How many times `work` parses a TOML text as a whole. */
async function parses(work: () => Promise<unknown>): Promise<number> {
  const spy = spyOn(Bun.TOML, "parse");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await work();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
    warn.mockRestore();
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("R5-S1: config.toml give-back and Restore check the file a bounded number of times", () => {
  test("R5-S1a/c: the first account drops every server and top-level key: the copy gives them back with a few whole-file checks", async () => {
    const p = await pair();
    // The stack's servers replace the backup's own (saved first), and the stack adds top-level keys of its own.
    toml(p.backup.root, `${servers("own")}\n${projects()}`);
    toml(p.first.root, `${tops()}\n\n${servers("stack")}`);
    await parses(() => mirror.mirrorStack(p.stack, {}));
    expect(text(p.backup.root)).toContain('command = "stack-7"');
    expect(text(p.backup.root)).toContain('t3 = "stack-3"');
    // The first account drops all of them.
    toml(p.first.root, "# nothing\n");
    const count = await parses(() => mirror.mirrorStack(p.stack, {}));
    const after = text(p.backup.root);
    for (let i = 0; i < N; i++) expect(after).toContain(`command = "own-${i}"`);
    expect(after).not.toContain("stack-");
    expect(after).toContain('[projects."/work/p49"]');
    // Was 2 per server given back plus 1 per top-level key removed (well over N); a fixed handful now.
    expect(count).toBeLessThan(N / 2);
  });

  test("R5-S1b: Restore of many saved entries checks the file a few times, not once per entry", async () => {
    const p = await pair();
    toml(p.backup.root, `${servers("own")}\n${projects()}`);
    toml(p.first.root, servers("stack"));
    await parses(() => mirror.mirrorStack(p.stack, {}));
    expect(text(p.backup.root)).toContain('command = "stack-0"');
    let result: Awaited<ReturnType<typeof mirror.restoreMirror>> | undefined;
    const count = await parses(async () => {
      result = await mirror.restoreMirror(p.backup.id);
    });
    const after = text(p.backup.root);
    for (let i = 0; i < N; i++) expect(after).toContain(`command = "own-${i}"`);
    expect(after).not.toContain("stack-");
    expect(result!.restored.length).toBeGreaterThanOrEqual(N);
    expect(count).toBeLessThan(N / 2);
  });

  test("R5-S1: an entry that no longer fits is still found and left saved when the others go back together", async () => {
    const p = await pair();
    toml(p.backup.root, `${servers("own")}`);
    toml(p.first.root, servers("stack"));
    await parses(() => mirror.mirrorStack(p.stack, {}));
    // The backup's user now spells s0 as a dotted key at the top: the saved table no longer fits beside it.
    toml(p.backup.root, `mcp_servers.s0.command = "hand"\n\n${servers("stack").split("\n").slice(3).join("\n")}`);
    const result = await mirror.restoreMirror(p.backup.id);
    const after = text(p.backup.root);
    expect(() => Bun.TOML.parse(after)).not.toThrow();
    for (let i = 1; i < N; i++) expect(after).toContain(`command = "own-${i}"`);
    expect(after).toContain('mcp_servers.s0.command = "hand"');
    expect(result.restored.length).toBeGreaterThan(0);
    // R6-N2: s0 is left saved, not lost and not put back half, and Restore says so; it was not restored.
    expect(result.restored).not.toContain("config.toml:mcp_servers.s0");
    expect(result.warnings).toEqual(["config.toml:mcp_servers.s0: it does not fit into the file as it is now — left alone, the saved original is kept"]);
    const { readKeyBackups } = await import("./harness-mirror-backup.ts");
    expect(Object.keys(await readKeyBackups(p.backup.id, "config.toml"))).toEqual(["mcp_servers.s0"]);
  });
});
