import { expect, test } from "bun:test";
import { inRange, parseRange } from "./ranges.ts";

test("an address is in its range and not in another", () => {
  for (const [address, range, expected] of [
    ["203.0.113.9", "203.0.113.0/24", true],
    ["203.0.114.9", "203.0.113.0/24", false],
    ["203.0.113.9", "203.0.113.9", true],
    ["203.0.113.8", "203.0.113.9", false],
    ["8.8.8.8", "0.0.0.0/0", true],
    ["2001:db8:1::5", "2001:db8::/32", true],
    ["2001:DB8:0:0:0:0:0:1", "2001:db8::1", true],
    ["2001:db9::", "2001:db8::/32", false],
    ["::1", "0.0.0.0/0", false],
    ["203.0.113.9", "::/0", false],
    ["", "0.0.0.0/0", false],
  ] as const) {
    expect([address, range, inRange(address, parseRange(range)!)]).toEqual([address, range, expected]);
  }
});

test("what is not a range is refused", () => {
  for (const bad of ["", "203.0.113", "203.0.113.256", "203.0.113.0/33", "203.0.113.0/", "203.0.113.0/24/1", "2001:db8::/129", "1::2::3", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8::", "g::1", "example.com"]) {
    expect([bad, parseRange(bad)]).toEqual([bad, null]);
  }
});
