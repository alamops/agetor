import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { discoverTestFiles, EXCLUSIVE_FILES, parseCliArgs, partitionShards, planUnits, weightOf } from "./test-ci.ts";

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

  test("every real-host test file that starts hosts from this process is exclusive and pins HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and the data folder (S40)", () => {
    const realHostFiles = [
      "src/bun/claude-sdk-driver.test.ts",
      "src/bun/orchestrator-acp-host.test.ts",
      "src/bun/orchestrator-oneshot-host.test.ts",
      "src/bun/orchestrator-stop-all.test.ts",
      "src/bun/subagent-stop-route.test.ts",
      "src/bun/fx-acp-host.test.ts",
      "src/bun/antigravity-acp-host.test.ts",
      "src/bun/codex-exec.test.ts",
      "src/bun/acp-host-transport.test.ts",
    ];
    for (const f of realHostFiles) {
      expect(EXCLUSIVE_FILES.has(f), `${f} is not in EXCLUSIVE_FILES`).toBe(true);
      const src = readFileSync(path.resolve(import.meta.dir, "..", f), "utf8");
      for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]) {
        // either `process.env.KEY = <a folder of this file's>` or the tuple loop `for (const [k, d] of [["KEY", "folder"], ...]) process.env[k] = ...`
        expect(new RegExp(`process\\.env\\.${key}\\s*=|\\["${key}",\\s*"[a-z]+"\\]`).test(src), `${f} does not pin ${key}`).toBe(true);
      }
    }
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
