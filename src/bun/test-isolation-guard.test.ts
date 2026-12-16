/**
 * Guard: a test file must not leave process-wide state behind (S60). `bun test` runs every file of a batch in one
 * process, so a pin that is never put back is read by whichever files CI happens to put after it: a leaked
 * CLAUDE_CONFIG_DIR made every later file's built-in Claude account read as logged out, and the batch failed while
 * each of its files passed alone.
 *
 * The scan is of top-level (column 0) assignments to the three home variables, which is where the leaks were. A file
 * that assigns one takes it through `snapshotTestEnv` (`test-data-dir.ts`) and runs the returned function (a
 * hand-written snapshot map with its restoring loop counts too).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = path.resolve(import.meta.dir, "..");
const HOME_KEYS = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

/** The names a list expression holds: a literal, or a constant declared in the same file. */
function listOf(source: string, expr: string): string {
  if (expr.startsWith("[")) return expr;
  return new RegExp(`\\bconst ${expr} = (\\[[^\\]]*\\])`).exec(source)?.[1] ?? "";
}

const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$|\s\/\/ .*$/gm, "");

/** The variables `source` snapshots AND puts back: `const restore = snapshotTestEnv(list)` with `restore` used again, or
 *  a hand-written `const saved = new Map(list.map((k) => [k, process.env[k]]))` walked by a `for … of saved`. */
function restoredNames(text: string): string {
  // A restore that only a comment names puts nothing back (N35).
  const source = withoutComments(text);
  let names = "";
  for (const [, restore, list] of source.matchAll(/\bconst (\w+) = snapshotTestEnv\(\s*(\[[^\]]*\]|\w+)/g)) {
    if ([...source.matchAll(new RegExp(`\\b${restore}\\b`, "g"))].length > 1) names += listOf(source, list!);
  }
  for (const [, saved, list] of source.matchAll(/\bconst (\w+) = new Map\(\s*(\[[^\]]*\]|\w+)\.map\(\(k\) => \[k, process\.env\[k\]\]/g)) {
    if (new RegExp(`for \\(const \\[\\w+, \\w+\\] of ${saved}\\b`).test(source)) names += listOf(source, list!);
  }
  return names;
}

/** The home variables `source` assigns at top level and never puts back. */
export function unrestoredHomePins(source: string): string[] {
  const restored = restoredNames(source);
  return HOME_KEYS.filter(
    (k) => new RegExp(`^process\\.env(\\.${k}|\\[["']${k}["']\\])\\s*(\\?\\?)?=(?!=)`, "m").test(source) && !restored.includes(`"${k}"`),
  );
}

/** Whether an `afterAll` of `source` deletes every task, not the ones its file added: written there, or a function it is handed. */
export function hasBlanketTaskCleanup(source: string): boolean {
  const lines = source.split("\n");
  return lines.some((line, i) => {
    if (!/DELETE FROM tasks;?[`"']/.test(line)) return false;
    for (let j = i; j >= 0; j--) {
      const helper = /\bfunction (\w+)|\bconst (\w+) = (?:async )?\([^()]*\)[^=;]*=>/.exec(lines[j]!);
      const name = helper?.[1] ?? helper?.[2];
      if (name) return new RegExp(`\\bafterAll\\(\\s*(?:(?:async )?\\(\\)\\s*=>\\s*(?:\\{\\s*)?(?:await )?)?${name}\\b`).test(source);
      const hook = /\b(afterAll|afterEach|beforeAll|beforeEach|test)\b/.exec(lines[j]!);
      if (hook) return hook[1] === "afterAll";
    }
    return false;
  });
}

/** Test files and their helpers: what shares one `bun test` process. */
const scanned = (): string[] => ["**/*.test.{ts,tsx}", "**/*-test-util.ts"].flatMap((g) => [...new Bun.Glob(g).scanSync({ cwd: SRC })]).sort();

describe("test files put their home pins back", () => {
  test("no test file leaves HOME, CLAUDE_CONFIG_DIR or CODEX_HOME pinned for the files after it", () => {
    const files = scanned();
    expect(files.length).toBeGreaterThan(500); // the walk is not vacuous
    expect(files.some((f) => f.endsWith("-test-util.ts"))).toBe(true); // a helper pins for whoever imports it (N35)
    const offenders = files.flatMap((rel) => {
      const left = unrestoredHomePins(readFileSync(path.join(SRC, rel), "utf8"));
      return left.length > 0 ? [`${rel}: ${left.join(", ")}`] : [];
    });
    expect(offenders, `take these through snapshotTestEnv and restore them in afterAll: ${offenders.join("; ")}`).toEqual([]);
  });

  test("no afterAll deletes every task: a file drops the rows it added (`snapshotTestTasks`, N34)", () => {
    const offenders = scanned().filter((rel) => !rel.endsWith("test-isolation-guard.test.ts") && hasBlanketTaskCleanup(readFileSync(path.join(SRC, rel), "utf8")));
    expect(offenders).toEqual([]);
    expect(hasBlanketTaskCleanup(`afterAll(async () => { db.run("DELETE FROM tasks"); });`)).toBe(true);
    expect(hasBlanketTaskCleanup(`afterAll(() => {\n  db.run("DELETE FROM tasks WHERE id = ?", [id]);\n});`)).toBe(false);
    expect(hasBlanketTaskCleanup(`beforeEach(() => {\n  db.run("DELETE FROM tasks");\n});`)).toBe(false);
    expect(hasBlanketTaskCleanup(`afterAll(() => {\n  db.run("DELETE FROM tasks;");\n});`)).toBe(true);
    expect(hasBlanketTaskCleanup(`const wipe = () => {\n  db.run("DELETE FROM tasks");\n};\nafterAll(wipe);`)).toBe(true);
    expect(hasBlanketTaskCleanup(`function wipe(): void {\n  db.run("DELETE FROM tasks");\n}\nafterAll(wipe);`)).toBe(true);
    expect(hasBlanketTaskCleanup(`const wipe = () => db.run("DELETE FROM tasks");\nbeforeEach(wipe);`)).toBe(false);
  });

  test("a restore named only in a comment puts nothing back (N35)", () => {
    const pin = `const restore = snapshotTestEnv(["HOME"]);\nprocess.env.HOME = root;\n`;
    expect(unrestoredHomePins(`${pin}// restore is run elsewhere\n`)).toEqual(["HOME"]);
    expect(unrestoredHomePins(`${pin}/* restore() */\n`)).toEqual(["HOME"]);
    expect(unrestoredHomePins(`${pin}afterAll(restore);\n`)).toEqual([]);
  });

  test("the detector sees a missing snapshot, a missing key and an unused restore", () => {
    const pin = `process.env.HOME = root;\nprocess.env["CODEX_HOME"] = root;\n`;
    expect(unrestoredHomePins(pin)).toEqual(["HOME", "CODEX_HOME"]);
    expect(unrestoredHomePins(`const restore = snapshotTestEnv(["HOME"]);\n${pin}afterAll(restore);\n`)).toEqual(["CODEX_HOME"]);
    expect(unrestoredHomePins(`const restore = snapshotTestEnv(["HOME", "CODEX_HOME"]);\n${pin}`)).toEqual(["HOME", "CODEX_HOME"]);
    expect(unrestoredHomePins(`const restore = snapshotTestEnv(["HOME", "CODEX_HOME"]);\n${pin}afterAll(restore);\n`)).toEqual([]);
    expect(unrestoredHomePins(`const KEYS = ["HOME", "CODEX_HOME"];\nconst restore = snapshotTestEnv(KEYS);\n${pin}restore();\n`)).toEqual([]);
    const byHand = `const saved = new Map(["HOME", "CODEX_HOME"].map((k) => [k, process.env[k]]));\n${pin}`;
    expect(unrestoredHomePins(byHand)).toEqual(["HOME", "CODEX_HOME"]);
    expect(unrestoredHomePins(`${byHand}afterAll(() => { for (const [k, v] of saved) put(k, v); });\n`)).toEqual([]);
    expect(unrestoredHomePins(`  process.env.HOME = inside;\nif (process.env.HOME === root) {}\n`)).toEqual([]);
  });
});

/** A test that talks to a real agent host: one that imports the host's client, launcher or test helpers, or a suite built on them. */
const TALKS_TO_HOSTS = /["'](?:\.{1,2}\/)*(?:(?:host\/)?(?:client|launcher|host-test-util|opencode-server-test-util)|fixtures\/claude\/index)\.ts["']|\bstartHostProcess\b/;

/** Lines of `source` that await through bun's `.rejects` or `.resolves`, however the chain is wrapped; comments excluded. */
export function nestedLoopAwaits(source: string): number[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(/\)\s*\.(?:rejects|resolves)\b/g)].map((m) => code.slice(0, m.index).split("\n").length);
}

describe("tests that talk to real hosts never await through bun's .rejects or .resolves (B3d, N36)", () => {
  // Bun 1.3.10 runs the event loop from inside the matcher; connects made in that nested loop segfaulted a later one.
  test("none of them does", () => {
    const uses = scanned().flatMap((rel) => {
      const source = readFileSync(path.join(SRC, rel), "utf8");
      if (rel.endsWith("test-isolation-guard.test.ts") || !TALKS_TO_HOSTS.test(source)) return [];
      return nestedLoopAwaits(source).map((line) => `${rel}:${line}`);
    });
    expect(uses).toEqual([]);
  });

  test("a suite that runs hosts through the Claude stub is one of them (N36)", () => {
    for (const rel of ["bun/claude-trust.it.test.ts", "bun/orchestrator-claude-session-fresh.test.ts"]) {
      expect({ rel, scanned: TALKS_TO_HOSTS.test(readFileSync(path.join(SRC, rel), "utf8")) }).toEqual({ rel, scanned: true });
    }
  });

  test("the detector sees a wrapped chain and ignores a comment", () => {
    expect(nestedLoopAwaits("await expect(p)\n  .rejects.toThrow();")).toEqual([1]);
    expect(nestedLoopAwaits("await expect(\n  p,\n).resolves.toBe(1);")).toEqual([3]);
    expect(nestedLoopAwaits("// expect(p).rejects\n/* expect(p).resolves */")).toEqual([]);
  });
});

// A host run inside the test process sets the process-wide disclaim switch from its launch (`host/pipe-mode.ts`).
/** Whether `source` runs a host inside the test process and never puts the disclaim switch back. */
export function leavesDisclaimSwitch(text: string): boolean {
  const source = withoutComments(text);
  return /\bstartHost\(/.test(source) && /from "[^"]*host\/main\.ts"|import\("\.\/main\.ts"\)|from "\.\/main\.ts"/.test(source) && !/\brestoreDisclaimSwitch\(\)/.test(source);
}

// A host run inside the test process sets the process-wide disclaim switch from its launch (`host/pipe-mode.ts`).
describe("a file that runs a host in-process puts the disclaim switch back (S60)", () => {
  test("each of them does", () => {
    const offenders = scanned().filter((rel) => !rel.endsWith("test-isolation-guard.test.ts") && leavesDisclaimSwitch(readFileSync(path.join(SRC, rel), "utf8")));
    expect(offenders).toEqual([]);
  });

  test("a restore that is commented out puts nothing back (N45)", () => {
    const run = `import { startHost } from "./main.ts";\nawait startHost(dir, id);\n`;
    expect(leavesDisclaimSwitch(`${run}// restoreDisclaimSwitch()\n`)).toBe(true);
    expect(leavesDisclaimSwitch(`${run}/* restoreDisclaimSwitch() */\n`)).toBe(true);
    expect(leavesDisclaimSwitch(`${run}afterAll(() => restoreDisclaimSwitch());\n`)).toBe(false);
  });
});

// S61: the unit limit that applies is `watchdogMs`, which `scripts/test-ci.test.ts` checks the timing table against. A
// `runUnit` that computed its own would leave that check about nothing.
describe("the CI runner times each unit by the limit its table is checked against (S61, N45)", () => {
  test("runUnit asks watchdogMs", () => {
    const runner = readFileSync(path.resolve(SRC, "../scripts/test-ci.ts"), "utf8");
    const body = runner.slice(runner.indexOf("async function runUnit("));
    expect(body.slice(0, body.indexOf("Bun.spawn("))).toMatch(/const timeoutMs = watchdogMs\(unit, unitTimeoutMs\);/);
  });
});
