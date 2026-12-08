// T54 review: the line splitter that logs.ts and claude.ts read through.

import { describe, expect, test } from "bun:test";
import { LineSplitter, MAX_LINE_CHARS } from "./lines.ts";

function run(pieces: string[], final = false): string[] {
  const out: string[] = [];
  const s = new LineSplitter();
  for (const p of pieces) s.push(p, (l) => out.push(l));
  if (final) s.finish((l) => out.push(l));
  return out;
}

describe("LineSplitter", () => {
  test("lines that span pieces, and a last line with no newline only at finish", () => {
    expect(run(["a\nb", "c\nd", "\n\ne"])).toEqual(["a", "bc", "d", ""]);
    expect(run(["a\nb", "c\nd", "\n\ne"], true)).toEqual(["a", "bc", "d", "", "e"]);
  });

  test("one enormous line is dropped whole, its neighbours are kept, and memory stays bounded", () => {
    const piece = "x".repeat(1024 * 1024);
    const out: string[] = [];
    const s = new LineSplitter();
    s.push("before\n", (l) => out.push(l));
    let heldMax = 0;
    for (let i = 0; i < 12; i += 1) { s.push(piece, (l) => out.push(l)); heldMax = Math.max(heldMax, s.held()); }
    s.push("tail of the big line\nafter\n", (l) => out.push(l));
    expect(out).toEqual(["before", "after"]);
    expect(heldMax).toBeLessThanOrEqual(MAX_LINE_CHARS);
  });

  test("a long line under the cap still arrives whole, in linear time", () => {
    const piece = "y".repeat(64 * 1024);
    const t0 = performance.now();
    const out = run([...Array.from({ length: 100 }, () => piece), "\n"]);
    expect(out).toHaveLength(1);
    expect(out[0]!.length).toBe(100 * piece.length);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
