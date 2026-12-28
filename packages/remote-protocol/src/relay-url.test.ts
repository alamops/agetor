import { expect, test } from "bun:test";
import { relaySocketUrl } from "./relay-url.ts";

const id = Uint8Array.from({ length: 16 }, (_, i) => i);

test("the first mailbox id follows the relay's address, with or without a slash at its end", () => {
  const want = "wss://relay.example/v1/000102030405060708090a0b0c0d0e0f";
  expect(relaySocketUrl("wss://relay.example", id)).toBe(want);
  expect(relaySocketUrl("wss://relay.example/", id)).toBe(want);
  expect(relaySocketUrl("ws://127.0.0.1:4000/base/", id)).toBe("ws://127.0.0.1:4000/base/v1/000102030405060708090a0b0c0d0e0f");
});

test("a mailbox key is refused, so it can never end up in an address", () => {
  expect(() => relaySocketUrl("wss://relay.example", new Uint8Array(32))).toThrow(RangeError);
});
