import { describe, expect, test } from "bun:test";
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
