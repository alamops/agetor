import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "@agetor/remote-protocol/bytes";
import { RelayClient } from "@agetor/remote-protocol/relay-conformance";
import { startTestRelay, type TestRelay } from "@agetor/remote-protocol/test-relay";
import { RelayLinks } from "./relay-links.ts";

const relays: TestRelay[] = [];
let links: RelayLinks | null = null;
afterEach(() => {
  links?.closeAll();
  for (const r of relays.splice(0)) r.stop();
});

async function until(cond: () => boolean): Promise<void> {
  for (const end = Date.now() + 5000; !cond(); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error("timed out");
}

function start() {
  const [first, second] = [startTestRelay(), startTestRelay()];
  relays.push(first, second);
  const key = randomBytes(32);
  const present: boolean[] = [];
  const came: number[] = [];
  links = new RelayLinks({
    backoff: { baseMs: 20, maxMs: 50 },
    handlers: { onDeliver: (_name, d) => void came.push(d.payload[0]!), onPeer: (_name, p) => void present.push(p), onReplaced: () => undefined },
  });
  links.use([second.url, first.url]);
  links.open({ name: "phone", keys: () => [key] });
  const core = (r: TestRelay) => r.mailboxes().some((m) => m.core);
  return { links, first, second, key, present, came, core };
}

test("a phone is there as long as it is on one of the relays", async () => {
  const { links, first, second, key, present, core } = start();
  await until(() => core(first) && core(second) && present.length === 2);
  expect(present).toEqual([false, false]);
  const on = async (r: TestRelay) => {
    const before = present.length;
    const phone = await RelayClient.join(r.url, "device", [key]);
    await until(() => present.length > before);
    return phone;
  };
  const old = await on(first);
  expect(present.at(-1)).toBe(true);
  // It moves: it joins the new relay before the old connection is gone.
  await on(second);
  const before = present.length;
  old.close();
  await until(() => present.length > before);
  expect(present.at(-1)).toBe(true);
  await on(first);
  second.stop(); // the core doesn't hear that a phone left a relay that is gone
  await until(() => links.state("phone") !== "up");
  links.use([first.url]);
  expect(present.at(-1)).toBe(true);
  links.use([]);
  expect(present.at(-1)).toBe(false);
});

test("an answer goes where the session is, anything else to the relay in use, and a closed group is on none", async () => {
  const { links, first, second, key, came, core } = start();
  const [old, current] = await Promise.all([first, second].map((r) => RelayClient.join(r.url, "device", [key])));
  await until(() => core(first) && links.state("phone") === "up");
  const mailbox = old!.of("welcome")[0]!.ids[0]!;
  const [tag, other] = [randomBytes(8), randomBytes(8)];
  old!.send({ type: "send", mailbox, tag, payload: new Uint8Array([1]) });
  await until(() => came.length === 1);
  links.send("phone", null, tag, new Uint8Array([2]));
  links.send("phone", null, other, new Uint8Array([3]));
  await until(() => old!.of("deliver").length + current!.of("deliver").length === 2);
  expect(old!.of("deliver").map((d) => d.payload[0])).toEqual([2]);
  expect(current!.of("deliver").map((d) => d.payload[0])).toEqual([3]);
  links.close("phone");
  await until(() => !core(first) && !core(second));
});
