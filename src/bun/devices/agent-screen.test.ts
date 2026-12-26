import { expect, test } from "bun:test";
import { linesOf, middleOf, readScreen, shownAs } from "./agent-screen.ts";

/** An iPhone on its side, as agent-device tells of it: what holds the parts is called like one of them. */
const screenOf = (generation: number, down = 0) => readScreen({
  refsGeneration: generation, appBundleId: "com.acme.shop",
  nodes: [
    { ref: "e1", kind: "application", label: "Shop", depth: 0, rect: { x: 0, y: 0, width: 852, height: 393 } },
    { ref: "e2", kind: "other", label: "Pay $54.00", depth: 1, rect: { x: 0, y: 0, width: 852, height: 393 } },
    { ref: `e${3 + down}`, kind: "text-field", placeholder: "Name", depth: 2, rect: { x: 60, y: 80, width: 700, height: 44 } },
    { ref: `e${4 + down}`, kind: "button", label: "Pay $54.00", identifier: "pay", depth: 2, rect: { x: 100, y: 200, width: 401, height: 50 } },
    { ref: "e8", kind: "button", label: "Remove", depth: 2, rect: { x: 1, y: 1, width: 2, height: 2 } },
    { ref: "e9", kind: "button", label: "Remove", depth: 2, rect: { x: 5, y: 5, width: 2, height: 2 } },
  ],
});

test("a part is found again by what the agent was shown of it, if only one is called that", () => {
  const [before, now] = [screenOf(1), screenOf(2, 2)];
  expect(linesOf(before)).toContain('    - text-field "Name" [e3]');
  expect(shownAs("Name", before, now)).toBe("@e5-s2");
  expect(shownAs("e3", before, now)).toBe("@e5-s2");
  for (const on of ["e4", "id=pay", "Pay $54.00"]) {
    expect(shownAs(on, before, now)).toBe("@e6-s2");
    expect(middleOf(on, before, now)).toEqual(["301", "225"]);
  }
  for (const on of ["Remove", "Refund", "e99", "id=refund"]) {
    expect(shownAs(on, before, now)).toBeNull();
    expect(middleOf(on, before, now)).toBeNull();
  }
});
