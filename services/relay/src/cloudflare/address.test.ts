import { expect, test } from "bun:test";
import { addressKey } from "./address.ts";

test("an IPv4 address counts alone, an IPv6 address with its /64", () => {
  expect(addressKey("192.0.2.7")).toBe("192.0.2.7");
  expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
  expect(addressKey("2001:0DB8:0001:0002::1")).toBe("2001:db8:1:2");
  expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0");
  expect(addressKey("2001:db8::")).toBe("2001:db8:0:0");
  expect(addressKey("::1")).toBe("0:0:0:0");
});
