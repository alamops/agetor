// The row ids of the ACP drivers carry the host ordinal of the run (S12). Pure functions: no host, no database.
import { describe, expect, test } from "bun:test";
import { AntigravityRowIds, antigravityRowLineUuid } from "./antigravity-events.ts";
import { FxRowIds, fxRowLineUuid } from "./fx-events.ts";

describe("ACP row ids and the host ordinal (S12)", () => {
  test("the first host's ids are exactly what an earlier build wrote, so a log replayed from before still dedupes", () => {
    expect(antigravityRowLineUuid("assistant", "run-1", 12, 0)).toBe("assistant:run-1:12:0");
    expect(antigravityRowLineUuid("status", "run-1", 3, 1, 1)).toBe("status:run-1:3:1");
    expect(fxRowLineUuid("status", "run-1", 3, 0)).toBe("status:run-1:3:0");
    expect(new AntigravityRowIds("run-1").next("stderr", 4)).toBe("stderr:run-1:4:0");
    expect(new FxRowIds("run-1").next("assistant", 4)).toBe("assistant:run-1:4:0");
  });

  test("a second host's ids differ from the first host's for the same record number", () => {
    const first = new AntigravityRowIds("run-1", 1);
    const second = new AntigravityRowIds("run-1", 2);
    expect(second.next("status", 3)).toBe("status:run-1:h2:3:0");
    expect(second.next("status", 3)).not.toBe(first.next("status", 3));
    expect(new FxRowIds("run-1", 2).next("status", 3)).toBe("status:run-1:h2:3:0");
    expect(new FxRowIds("run-1", 3).next("status", 3)).toBe("status:run-1:h3:3:0");
  });

  test("an ordinal that is not above 1 or not an integer leaves the id as it was", () => {
    for (const bad of [0, -1, 1, 1.5, Number.NaN]) expect(fxRowLineUuid("status", "r", 1, 0, bad)).toBe("status:r:1:0");
  });
});
