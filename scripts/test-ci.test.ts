import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { discoverTestFiles, EXCLUSIVE_FILES, FILE_WEIGHT_SECONDS, parseCliArgs, partitionShards, planUnits, watchdogMs, weightOf } from "./test-ci.ts";
import { OPENCODE_SUITE_PARTS } from "../src/bun/opencode-server-test-util.ts";
import { KINDS as ACP_HOST_KINDS } from "../src/bun/orchestrator-acp-host-test-util.ts";

const ROOT_DIR = path.resolve(import.meta.dir, "..");
// Cached: the S40 walk reads every test file and every test-util each one imports, the same utils again for each file, and
// uncached that cost 5.5 s on a loaded CI runner (past the 5 s test limit). The repository does not change during the run.
const readCache = new Map<string, string>();
const read = (file: string): string => {
  const at = path.resolve(ROOT_DIR, file);
  let text = readCache.get(at);
  if (text === undefined) {
    text = readFileSync(at, "utf8");
    readCache.set(at, text);
  }
  return text;
};
const PINNED = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"];
/** What a test names when it starts a host, or points one at something: the launcher, the host seams, the clocks. */
const HOST_SEAM = /AGETOR_HOST_[A-Z]|\blaunchHost\b|__setHostEnvForTest|\bhostEnv:/;
const NAMES_A_SEAM_BUT_STARTS_NO_HOST: Record<string, string> = {
  "src/bun/host/claude-process.test.ts": "builds the launch options and runs the process wrapper in this process",
  "src/bun/host/claude-sdk-mode.test.ts": "drives the mode in this process against a fake query",
  "src/bun/host/socket-server.test.ts": "serves the protocol from this process",
  "src/bun/opencode-server-direct.test.ts": "the same suite as the opencode-server host files with the server as a child of this process",
};
const KIND = "(CLAUDE|CODEX|CURSOR|GEMINI|FX|ANTIGRAVITY|COPILOT|OPENCODE)";

/**
 * Whether `source` can start a host without naming a seam: it starts work, and brings its own agent for some kind, by
 * taking the fake driver away or by pointing the kind's binary at something it built without forcing the fake driver.
 */
function bringsItsOwnAgent(source: string): boolean {
  // Comments, and the restore of a saved value (`if (x === undefined) delete ...; else ...`), take nothing away.
  const code = source.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "").replace(/^.*[=!]==? undefined\b.*\bdelete process\.env.*$/gm, "");
  if (!/\b(startTask|spawnAgent|sendInput|startPipeline\w*|spawn[A-Z]\w*(ViaAcp|OnHost|Ask))\(|\/start\b/.test(code)) return false;
  if (new RegExp(`delete process\\.env\\.AGETOR_${KIND}_DRIVER|AGETOR_${KIND}_DRIVER"?\\s*[:,=]\\s*undefined`).test(code)) return true;
  for (const [, kind, value] of code.matchAll(new RegExp(`AGETOR_${KIND}_BIN(?:"?\\]?\\s*=(?!=)|"?\\s*[:,])\\s*([A-Za-z_][^;,\\n)]*)`, "g"))) {
    if (/^(undefined|saved|prev|original|process\.env)/i.test(value!.trim())) continue;
    if (!new RegExp(`AGETOR_${kind}_DRIVER"?\\]?\\s*[:,=]\\s*"fake"`).test(code)) return true;
  }
  return false;
}

/**
 * Files the walk above finds that start no host (counted with a probe in `launchHost`): a pre-flight, a seam or a fake
 * stands in before one is launched. A file that starts one belongs in `EXCLUSIVE_FILES`, not here.
 */
const BRINGS_AN_AGENT_BUT_STARTS_NO_HOST = [
  "src/bun/agents-copilot.test.ts",
  "src/bun/agents.test.ts",
  "src/bun/copilot-real-binary.test.ts",
  "src/bun/orchestrator-blocked.test.ts",
  "src/bun/orchestrator-boot-lifecycle.test.ts",
  "src/bun/orchestrator-session-harness.test.ts",
];

/** Whether `source` runs helper sessions of the extensions manager (a child of the host command) on the Claude stub. */
const startsExtSessions = (source: string): boolean => /\bmakeSessions\(|"ext-session"/.test(source) && /\bclaudeStubPath\(/.test(source);

/** The integration tests of the extensions manager (docs/plans/claude-mcp-plugins-parity.md §5), by name: each is whole flows on the stub. */
const CLAUDE_EXT_IT = /^src\/bun\/claude-ext\/it-[^/]+\.test\.ts$|^src\/cli\/commands\/claude-ext\.it\.test\.ts$/;

/** `file` and every `*-test-util.ts` it imports, directly or through another one. */
function withTestUtils(file: string, seen = new Set<string>()): string[] {
  seen.add(file);
  for (const m of read(file).matchAll(/(?:from|import\()\s*"(\.{1,2}\/[^"]*test-util\.ts)"/g)) {
    const util = path.posix.join(path.posix.dirname(file), m[1]!);
    if (!seen.has(util)) withTestUtils(util, seen);
  }
  return [...seen];
}

/**
 * The variables of `PINNED` that `source` gives a folder of its own: assigned a path built here (`mkdtemp`, `join`,
 * `resolve`, or a const holding one), one by one or in a `for (const [k, d] of [["KEY", "name"], ...])` loop.
 * Assigning a saved value back (a restore) is not a pin, and neither is a commented-out line.
 */
function pinsOf(source: string): Set<string> {
  const code = source.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
  const isFolder = (value: string, depth = 0): boolean => {
    if (/\b(mkdtempSync|join|resolve)\(/.test(value)) return true;
    if (depth > 4 || !/^\w+$/.test(value)) return false;
    const declared = new RegExp(`\\b(?:const|let) ${value}(?:: string)? = ([^;\\n]+)`).exec(code);
    return declared !== null && isFolder(declared[1]!.trim(), depth + 1);
  };
  const pins = new Set<string>();
  for (const key of PINNED) {
    const values = code.matchAll(new RegExp(`process\\.env(?:\\.${key}|\\["${key}"\\])\\s*=(?!=)\\s*([^;\\n]+)`, "g"));
    if ([...values].some((m) => isFolder(m[1]!.trim()))) pins.add(key);
  }
  const loops = /for \(const \[(\w+), \w+\] of \[(\[.*?\])\](?: as const)?\)\s*\{?\s*process\.env\[\1\]\s*=\s*([^;\n]+)/g;
  for (const [, , tuples, value] of code.matchAll(loops)) {
    if (!isFolder(value!.trim())) continue;
    for (const [, key] of tuples!.matchAll(/\["(\w+)",/g)) if (PINNED.includes(key!)) pins.add(key!);
  }
  return pins;
}

describe("scripts/test-ci sharding & planning", () => {
  test("partitionShards covers every discovered src/ test file exactly once", () => {
    const all = discoverTestFiles();
    expect(all.length).toBeGreaterThan(500);
    for (const total of [1, 2, 4, 5]) {
      const shards = partitionShards(all, total);
      expect(shards).toHaveLength(total);
      const flattened = shards.flat();
      expect(flattened.length).toBe(all.length);
      expect(new Set(flattened).size).toBe(all.length);
      expect([...flattened].sort()).toEqual(all);
    }
  });

  test("partitionShards balances total weight tightly across 4 shards and spreads exclusive files", () => {
    const all = discoverTestFiles();
    const shards = partitionShards(all, 4);
    const loads = shards.map((s) => s.reduce((sum, f) => sum + weightOf(f), 0));
    const maxLoad = Math.max(...loads);
    const minLoad = Math.min(...loads);
    expect(maxLoad - minLoad).toBeLessThan(15);

    for (const s of shards) {
      const exCount = s.filter((f) => EXCLUSIVE_FILES.has(f)).length;
      expect(exCount).toBeLessThanOrEqual(Math.ceil(EXCLUSIVE_FILES.size / 4));
    }
  });

  test("every test file that starts real hosts is exclusive and pins HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and the data folder (S40)", () => {
    const marked = discoverTestFiles().filter((f) => withTestUtils(f).some((x) => HOST_SEAM.test(read(x))));
    // A stale entry below is a hole: each one must still be a file the walk finds (and, for an unmarked one, still unmarked).
    for (const f of Object.keys(NAMES_A_SEAM_BUT_STARTS_NO_HOST)) expect(marked, `${f} no longer names a host seam`).toContain(f);
    const own = discoverTestFiles().filter((f) => !f.endsWith("test-ci.test.ts") && bringsItsOwnAgent(read(f)));
    for (const f of BRINGS_AN_AGENT_BUT_STARTS_NO_HOST) expect(own, `${f} brings no agent any more`).toContain(f);
    const extSessions = discoverTestFiles().filter((f) => !f.endsWith("test-ci.test.ts") && startsExtSessions(read(f)));
    expect(extSessions).toContain("src/bun/claude-ext/session.test.ts"); // it names no host seam: only this walk finds it
    const starters = [...new Set([
      ...extSessions,
      ...discoverTestFiles().filter((f) => CLAUDE_EXT_IT.test(f)),
      ...marked.filter((f) => !(f in NAMES_A_SEAM_BUT_STARTS_NO_HOST)),
      ...own.filter((f) => !BRINGS_AN_AGENT_BUT_STARTS_NO_HOST.includes(f)),
    ])];
    expect(starters.length).toBeGreaterThan(40);

    const problems = starters.flatMap((f) => {
      const pinned = new Set(withTestUtils(f).flatMap((x) => [...pinsOf(read(x))]));
      const missing = PINNED.filter((key) => !pinned.has(key));
      return [
        ...(EXCLUSIVE_FILES.has(f) ? [] : [`${f} is not in EXCLUSIVE_FILES`]),
        ...(missing.length === 0 ? [] : [`${f} does not pin ${missing.join(", ")}`]),
      ];
    });
    expect(problems).toEqual([]);
    // The walk reads every test file and its utils: 6.5 s once on a loaded macOS runner even with the read cache.
  }, 30_000);

  // Nothing has been timed on a runner: each unit has to fit its watchdog on one three times slower than the machine the
  // weights were measured on.
  test("every unit fits its watchdog three times over (S61)", () => {
    const limit = Number(/--unit-timeout-ms (\d+)/.exec(read(".github/workflows/ci.yml"))![1]);
    const { parallel, exclusive } = planUnits(discoverTestFiles(), parseCliArgs(["--shard", "1/1", "--unit-timeout-ms", String(limit)]));
    const tight = [...parallel, ...exclusive].filter((u) => u.estimatedS * 3 * 1000 > watchdogMs(u, limit)).map((u) => `${u.label}: ${u.estimatedS} s of ${watchdogMs(u, limit) / 1000} s`);
    expect(tight).toEqual([]);
  });

  // An unlisted file counts as 0.4 s, so the check above would pass whatever it takes.
  test("every integration test of the extensions manager has a measured weight", () => {
    expect(discoverTestFiles().filter((f) => CLAUDE_EXT_IT.test(f) && FILE_WEIGHT_SECONDS[f] === undefined)).toEqual([]);
  });

  // The suite is split across entry files (S61): a part no file asks for would silently run nowhere.
  test("every part of the OpenCode host suite is run by exactly one test file", () => {
    const claimed = discoverTestFiles().flatMap((f) =>
      [...read(f).matchAll(/setupOpencodeServerSuite\("host", \[([^\]]*)\]\)/g)].flatMap((call) => [...call[1]!.matchAll(/"(\w+)"/g)].map((part) => part[1]!)),
    );
    expect(claimed.sort()).toEqual([...OPENCODE_SUITE_PARTS].sort());
  });

  test("every kind of the ACP host suite is run by exactly one test file", () => {
    const claimed = discoverTestFiles().flatMap((f) => [...read(f).matchAll(/^describeKind\("(\w+)"\);/gm)].map((call) => call[1]!));
    expect(claimed.sort()).toEqual(ACP_HOST_KINDS.map((k) => k.kind).sort());
  });

  test("the S40 walk finds a new file that names no seam (N20)", () => {
    const stub = 'process.env.AGETOR_CODEX_BIN = stubPath;\nawait startTask(id);';
    expect(bringsItsOwnAgent(stub)).toBe(true);
    expect(bringsItsOwnAgent('delete process.env.AGETOR_CURSOR_DRIVER;\nspawnAgent(a);')).toBe(true);
    expect(bringsItsOwnAgent('setEnv("AGETOR_FX_DRIVER", undefined);\nawait fetch(`${base}/tasks/${id}/start`);')).toBe(true);
    expect(bringsItsOwnAgent(`process.env.AGETOR_CODEX_DRIVER = "fake";\n${stub}`)).toBe(false);
    expect(bringsItsOwnAgent("if (saved === undefined) delete process.env.AGETOR_CODEX_DRIVER;\nawait startTask(id);")).toBe(false);
    expect(bringsItsOwnAgent('process.env.AGETOR_CODEX_BIN = "/bin/echo";\nawait startTask(id);')).toBe(false);
  });

  test("the S40 check can fail: putting a saved value back is not a pin", () => {
    const restoresOnly = [
      "const savedHome = process.env.HOME;",
      "process.env.HOME = savedHome;",
      "process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;",
      "for (const [k, v] of Object.entries(saved)) process.env[k] = v;",
      'const restore = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);',
      '// process.env.CODEX_HOME = path.join(ROOT, "codex");',
    ].join("\n");
    expect([...pinsOf(restoresOnly)]).toEqual([]);

    const pins = [
      'const ROOT = mkdtempSync("/tmp/x-");',
      'const CONFIG = path.join(ROOT, "claude");',
      'process.env.HOME = path.join(ROOT, "home");',
      "process.env.CLAUDE_CONFIG_DIR = CONFIG;",
      "process.env.AGETOR_DATA_DIR = ROOT;",
      'for (const [k, d] of [["CODEX_HOME", "codex"]] as const) {',
      "  process.env[k] = path.join(ROOT, d);",
      "}",
    ].join("\n");
    expect([...pinsOf(pins)].sort()).toEqual([...PINNED].sort());
  });

  test("planUnits keeps every file, isolates slow/exclusive files, and respects batch limits", () => {
    const all = discoverTestFiles();
    const shard = partitionShards(all, 4)[0]!;
    const { parallel, exclusive } = planUnits(shard, { batchSize: 16, batchWeightS: 12, soloThresholdS: 8 });
    const scheduled = [...parallel, ...exclusive].flatMap((u) => u.files);
    expect(scheduled.sort()).toEqual([...shard].sort());

    for (const u of exclusive) {
      expect(u.files).toHaveLength(1);
      expect(EXCLUSIVE_FILES.has(u.files[0]!)).toBe(true);
    }
    for (const u of parallel) {
      expect(u.exclusive).toBe(false);
      if (u.files.length > 1) {
        expect(u.files.length).toBeLessThanOrEqual(16);
        expect(u.estimatedS).toBeLessThanOrEqual(12.01);
      }
    }
  });

  test("parseCliArgs validates shard bounds and worker counts", () => {
    expect(parseCliArgs([], 6)).toMatchObject({ shardIndex: 1, shardTotal: 1, workers: 6, dryRun: false });
    expect(parseCliArgs(["--shard", "2/4", "--workers", "3", "--dry-run"], 6)).toMatchObject({
      shardIndex: 2,
      shardTotal: 4,
      workers: 3,
      dryRun: true,
    });
    expect(() => parseCliArgs(["--shard", "5/4"])).toThrow();
    expect(() => parseCliArgs(["--shard", "0/4"])).toThrow();
    expect(() => parseCliArgs(["--workers", "0"])).toThrow();
    expect(() => parseCliArgs(["--bogus"])).toThrow();
  });
});

// ------------------------------------------------------------------------------------------------ the workflow itself
//
// R-B1: `scripts/build-dictation.test.ts` throws under CI=true on an arm64 Mac when vendor/dictation/agetor-dictation is missing,
// and vendor/ is gitignored. So the `native` job must build the helper before it runs `test:scripts`, or the job (and the required
// `check` behind it) is red on every pull request.

type WorkflowStep = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> };
type WorkflowJob = { "timeout-minutes"?: number; steps?: WorkflowStep[] };

const CI_YML = path.resolve(import.meta.dir, "..", ".github", "workflows", "ci.yml");

/** What is wrong with the `native` job of a workflow, as one line per problem (empty: nothing). */
function nativeJobProblems(yamlText: string): string[] {
  const doc = Bun.YAML.parse(yamlText) as { jobs?: Record<string, WorkflowJob> };
  const job = doc.jobs?.native;
  if (!job) return ["the workflow has no `native` job"];
  const steps = job.steps ?? [];
  const problems: string[] = [];
  const indexOfRun = (needle: string) => steps.findIndex((s) => typeof s.run === "string" && s.run.includes(needle));
  const build = indexOfRun("vendor:dictation");
  const scripts = indexOfRun("test:scripts");
  if (scripts < 0) problems.push("no step runs `test:scripts`");
  if (build < 0) problems.push("no step runs `bun run vendor:dictation`");
  else if (scripts >= 0 && build > scripts) problems.push("`vendor:dictation` runs after `test:scripts`");
  const cacheIdx = steps.findIndex(
    (s) => s.uses?.startsWith("actions/cache@") && String(s.with?.path ?? "").includes(".cache/dictation-build") && String(s.with?.path ?? "").includes("vendor/dictation"),
  );
  if (cacheIdx < 0) problems.push("no actions/cache step holds .cache/dictation-build and vendor/dictation");
  else {
    const key = String(steps[cacheIdx]!.with?.key ?? "");
    if (!key.includes("hashFiles(") || !key.includes("scripts/build-dictation.ts") || !key.includes("native/dictation/**")) problems.push("the dictation cache key does not hash scripts/build-dictation.ts and native/dictation/**");
    if (build >= 0 && cacheIdx > build) problems.push("the dictation cache is restored after the build step");
  }
  // R6-N2: the policy test compares `kNonSpeechTokens` with the whisper.cpp checkout the build step leaves in .cache/dictation-build, so
  // it must run in this job, after the build (no other job has the checkout, and it skips loudly without it).
  const policy = indexOfRun("native-symbols.test.ts");
  if (policy < 0) problems.push("no step runs src/bun/dictation/native-symbols.test.ts");
  else if (build >= 0 && policy < build) problems.push("native-symbols.test.ts runs before the dictation build");
  if (!steps.some((s) => typeof s.run === "string" && s.run.includes("command -v cmake") && s.run.includes("brew install cmake"))) problems.push("no step makes sure cmake is installed");
  if ((job["timeout-minutes"] ?? 0) < 20) problems.push(`timeout-minutes is ${job["timeout-minutes"]}: a cold whisper.cpp build needs more than that`);
  for (const s of steps) if (s.uses && !/@[0-9a-f]{40}(\s|$)/.test(s.uses)) problems.push(`${s.uses} is not pinned to a commit SHA`);
  return problems;
}

describe("the CI workflow: the native job builds the dictation helper before test:scripts", () => {
  const text = readFileSync(CI_YML, "utf8");

  test("the native job has the dictation build, its cache, cmake and a timeout that fits a cold build", () => {
    expect(nativeJobProblems(text)).toEqual([]);
  });

  const BUILD_STEP = /\n {6}# scripts\/build-dictation\.test\.ts fails under CI=true[\s\S]*?(?=\n {6}- name: Build-script tests)/;

  test("the check can fail: no build step, a build step after test:scripts, a short timeout and a key that ignores the sources are each reported", () => {
    const withoutBuild = text.replace(BUILD_STEP, "");
    expect(withoutBuild).not.toBe(text);
    expect(nativeJobProblems(withoutBuild)).toContain("no step runs `bun run vendor:dictation`");

    const lateBuild = withoutBuild.replace("run: bun run test:scripts", "run: bun run test:scripts\n      - name: late\n        run: bun run vendor:dictation");
    expect(nativeJobProblems(lateBuild)).toContain("`vendor:dictation` runs after `test:scripts`");

    const withoutPolicy = text.replace(/\n {6}- name: Dictation symbol policy[\s\S]*?(?=\n {6}# The key helper's Swift side)/, "");
    expect(withoutPolicy).not.toBe(text);
    expect(nativeJobProblems(withoutPolicy)).toContain("no step runs src/bun/dictation/native-symbols.test.ts");

    const shortTimeout = text.replace(/timeout-minutes: 30/, () => "timeout-minutes: 10");
    expect(shortTimeout).not.toBe(text);
    expect(nativeJobProblems(shortTimeout)).toContain("timeout-minutes is 10: a cold whisper.cpp build needs more than that");

    const fixedKey = text.replace(/key: dictation-[^\n]*\n/, () => "key: dictation-fixed\n");
    expect(fixedKey).not.toBe(text);
    expect(nativeJobProblems(fixedKey)).toContain("the dictation cache key does not hash scripts/build-dictation.ts and native/dictation/**");

    const at = text.indexOf("\n  native:");
    const unpinned = text.slice(0, at) + text.slice(at).replace(/actions\/cache@[0-9a-f]{40}/, () => "actions/cache@v6");
    expect(unpinned).not.toBe(text);
    expect(nativeJobProblems(unpinned)).toContain("actions/cache@v6 is not pinned to a commit SHA");
  });
});
