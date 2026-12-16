// Every test under `scripts/` must parse. `tsc` does not include `scripts/` and the unit-test runner (`scripts/test-ci.ts`) only
// discovers `src/`, so a badly resolved merge left `scripts/verify-release.test.ts` unparseable while typecheck and every unit shard
// stayed green (review B2). This file lives under `src/` so that the unit shards run it.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");

/** The parse error of one TypeScript source, or null. */
function parseProblem(source: string): string | null {
  try {
    new Bun.Transpiler({ loader: "ts" }).scan(source);
    return null;
  } catch (e) {
    const many = (e as { errors?: unknown[] }).errors;
    return (many?.length ? many : [e]).map((x) => String((x as { message?: string }).message ?? x)).join("; ");
  }
}

describe("scripts/**/*.test.ts parse", () => {
  const files = [...new Bun.Glob("scripts/**/*.test.ts").scanSync(REPO_ROOT)].sort();

  test("the walk finds the script tests, the nested one included", () => {
    expect(files).toContain("scripts/verify-release.test.ts");
    expect(files).toContain("scripts/qa/packaged-host.test.ts");
    expect(files.length).toBeGreaterThanOrEqual(9);
  });

  test("each one parses", () => {
    const broken = files.flatMap((file) => {
      const problem = parseProblem(readFileSync(join(REPO_ROOT, file), "utf8"));
      return problem === null ? [] : [`${file}: ${problem}`];
    });
    expect(broken).toEqual([]);
  });

  test("the check can fail: an import list run into the next import and an unclosed describe are each reported", () => {
    expect(parseProblem('import {\n  a,\nimport { b } from "c";\n} from "d";')).not.toBeNull();
    expect(parseProblem('describe("a", () => {\n  test("b", () => {});\n')).not.toBeNull();
    expect(parseProblem('import { join } from "node:path";\ndescribe("a", () => { join("b"); });')).toBeNull();
  });
});
