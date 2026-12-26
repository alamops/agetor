import { describe, expect, test } from "bun:test";
import { countResults, parseWebTestAsk, rowsOf, testTitleOf, type WebTestResult, type WebTestSuite } from "./web-tests.ts";

const result = (r: Partial<WebTestResult>): WebTestResult => ({
  id: "1", config: "e2e.config.ts", file: "tests/a.e2e.ts", line: 3, title: ["cart", "adds"], target: "web", status: "passed", at: 0, ms: 1, steps: [], error: null, url: null, size: null, picture: null, video: null, ...r,
});

test("the title of a test comes from the line it begins on", () => {
  expect(testTitleOf(`  test('adds an item', async ({ app }) => {`)).toBe("adds an item");
  expect(testTitleOf(`it.only("it's \\"in\\"", () => {})`)).toBe(`it's "in"`);
  expect(testTitleOf("test.skip(`has ${n}`, () => {})")).toBe("has ${n}");
  for (const line of ["test.describe('cart', () => {", "  await test.step('x', f)", "test.setup('login', f)", "test.describe.serial('x', f)", "testing('x')", "test(name, f)"]) expect(testTitleOf(line)).toBeNull();
});

describe("rowsOf", () => {
  const suite: WebTestSuite = {
    config: "e2e.config.ts",
    tests: [{ file: "tests/a.e2e.ts", line: 5, title: "adds" }, { file: "tests/a.e2e.ts", line: 9, title: "removes" }, { file: "tests/a.e2e.ts", line: 14, title: "size ${s}" }],
  };
  const rows = (...results: WebTestResult[]) => rowsOf(suite, results).flatMap((f) => f.rows).map((r) => [r.test?.title ?? null, r.results.map((x) => x.id)]);

  test("a test is found again by its title when it moved", () => {
    expect(rows(result({ line: 3 }))).toEqual([["adds", ["1"]], ["removes", []], ["size ${s}", []]]);
  });
  test("one made in a loop has all its results, and one on two targets both", () => {
    expect(rows(result({ line: 14, title: ["size S"] }), result({ id: "2", line: 14, title: ["size L"] }), result({ id: "3", line: 5, target: "phone" }))).toEqual([["adds", ["3"]], ["removes", []], ["size ${s}", ["1", "2"]]]);
  });
  test("what is not in the file any more is not shown, and what the file does not name is", () => {
    expect(rows(result({ line: 9, title: ["was here"] }), result({ id: "2", file: "tests/gone.e2e.ts" }), result({ id: "3", config: "other/e2e.config.ts" }), result({ id: "4", line: 20, title: ["generated"] }))).toEqual([["adds", []], ["removes", []], ["size ${s}", []], [null, ["4"]]]);
  });
});

test("results are counted as a person would", () => {
  expect(countResults([result({}), result({ status: "flaky" }), result({ status: "timed-out" }), result({ status: "skipped" })])).toEqual({ passed: 2, failed: 1, skipped: 1 });
});

test("a run names a config and files, or nothing", () => {
  expect(parseWebTestAsk({ config: "e2e.config.ts" })).toEqual({ config: "e2e.config.ts", only: null });
  expect(parseWebTestAsk({ config: "e2e.config.ts", only: [{ file: "a", line: 3, x: 1 }, { file: "b" }] })).toEqual({ config: "e2e.config.ts", only: [{ file: "a", line: 3 }, { file: "b" }] });
  for (const bad of [null, {}, { config: "" }, { config: "a", only: [] }, { config: "a", only: [{ file: 1 }] }, { config: "a", only: [{ file: "a", line: 0 }] }]) expect(parseWebTestAsk(bad)).toBeNull();
});
