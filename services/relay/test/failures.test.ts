/** Calls between two mailboxes' objects that fail, which happens when Cloudflare moves or restarts one of them. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { randomBytes } from "../../../packages/remote-protocol/src/bytes.ts";
import { mailboxId } from "../../../packages/remote-protocol/src/derive.ts";
import { RelayClient, tag } from "../../../packages/remote-protocol/src/relay-conformance.ts";
import type { RelayFrame } from "../../../packages/remote-protocol/src/relay-frames.ts";
import { startRelay, type LocalRelay } from "./start.ts";

// As in failing-relay.ts, which only workerd can load.
const FAILS_ONCE = 98;
const FAILS_ALWAYS = 99;

let relay: LocalRelay;
beforeAll(async () => {
  relay = await startRelay({ entry: join(import.meta.dir, "failing-relay.ts") });
});
afterAll(() => relay.stop());

const frame = (key: Uint8Array, n: number): RelayFrame => ({ type: "send", mailbox: mailboxId(key), tag: tag(n), payload: new Uint8Array([n]) });
const got = (c: RelayClient) => c.of("deliver").map((d) => d.payload[0]);
/** The phone's connection lives in the shared mailbox, the Mac's in another one. */
const pair = async () => {
  const keys = [randomBytes(32), randomBytes(32)];
  const mac = await RelayClient.join(relay.url, "core", keys);
  const phone = await RelayClient.join(relay.url, "device", [keys[1]!]);
  await mac.until(() => mac.peerPresent === true);
  return { keys, shared: keys[1]!, mac, phone };
};

test("a frame whose delivery fails once arrives, in order", async () => {
  const { shared, mac, phone } = await pair();
  for (const n of [1, FAILS_ONCE, 3]) phone.send(frame(shared, n));
  await mac.until(() => got(mac).length === 3);
  expect(got(mac)).toEqual([1, FAILS_ONCE, 3]);
  expect(mac.closed).toBeNull();
});

test("a frame that can't be delivered is never skipped: the connection is closed, and the next one gets it and what follows", async () => {
  const { keys, shared, mac, phone } = await pair();
  for (const n of [1, FAILS_ALWAYS, 3]) phone.send(frame(shared, n));
  await mac.until(() => mac.closed !== null);
  expect(got(mac)).toEqual([1]);
  expect(mac.of("replaced")).toEqual([]); // it would not connect again after that
  await phone.until(() => phone.peerPresent === false);
  const again = await RelayClient.join(relay.url, "core", keys);
  await again.until(() => got(again).length >= 2);
  expect(got(again).slice(-2)).toEqual([FAILS_ALWAYS, 3]);
}, 15_000);

test("a replaced connection that was not told so learns it from its next frame", async () => {
  const { shared, mac, phone } = await pair();
  const newer = await RelayClient.join(relay.url, "core", [shared]);
  mac.send(frame(shared, 1));
  await mac.until(() => mac.closed !== null);
  expect(mac.of("replaced").map((r) => r.mailbox)).toEqual([mailboxId(shared)]);
  phone.send(frame(shared, 2));
  await newer.until(() => got(newer).length === 1);
  expect(got(phone)).toEqual([]);
});

test("a connection replaced while a delivery to it keeps failing is told so, and does not come back to push the newer one out", async () => {
  const { shared, mac, phone } = await pair();
  phone.send(frame(shared, FAILS_ALWAYS));
  await new Promise((r) => setTimeout(r, 200)); // the relay tries for 1.3 seconds
  const newer = await RelayClient.join(relay.url, "core", [shared]);
  await mac.until(() => mac.closed !== null);
  expect(mac.of("replaced")).toHaveLength(1);
  expect(newer.closed).toBeNull();
  expect(got(newer)).toEqual([FAILS_ALWAYS]);
}, 15_000);
