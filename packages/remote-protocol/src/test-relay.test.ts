import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "./bytes.ts";
import { mailboxId } from "./derive.ts";
import { RelayClient, relayConformance, tag } from "./relay-conformance.ts";
import type { RelayRole } from "./relay-frames.ts";
import { startTestRelay, type TestRelay } from "./test-relay.ts";

// What any relay must do is in relay-conformance.ts. The rest of this file needs the test relay's clock, counters and seams.
relayConformance("the local test relay", async () => startTestRelay());

let relay: TestRelay | null = null;
afterEach(() => {
  relay?.stop();
  relay = null;
});

const KEY = randomBytes(32);
const ID = mailboxId(KEY);
const join = (url: string, role: RelayRole) => RelayClient.join(url, role, [KEY]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("test relay", () => {
  test("it keeps only mailbox ids, never keys", async () => {
    relay = startTestRelay();
    const c = await join(relay.url, "core");
    const boxes = relay.mailboxes();
    expect(boxes.map((b) => b.id)).toEqual([Buffer.from(ID).toString("hex")]);
    expect(JSON.stringify(boxes)).not.toContain(Buffer.from(KEY).toString("hex"));
    c.close();
  });

  test("it counts what it replaced and delivered again", async () => {
    relay = startTestRelay();
    const device = await join(relay.url, "device");
    const core = await join(relay.url, "core");
    device.send({ type: "send", mailbox: ID, tag: tag(1), payload: new Uint8Array([1]) });
    await core.until(() => core.of("deliver").length === 1);
    const again = await join(relay.url, "core");
    await again.until(() => again.of("deliver").length === 1);
    expect(relay.stats()).toMatchObject({ replaced: 1, redelivered: 1 });
    again.close();
    device.close();
  });

  test("a restart of the relay's connections keeps the queued frames", async () => {
    relay = startTestRelay();
    const device = await join(relay.url, "device");
    device.send({ type: "send", mailbox: ID, tag: tag(1), payload: new Uint8Array([7]) });
    await sleep(30);
    relay.dropConnections();
    await device.until(() => device.closed !== null);
    const core = await join(relay.url, "core");
    await core.until(() => core.of("deliver").length === 1);
    core.close();
  });

  test("a frame is deleted after the retention time, even if nobody connects", async () => {
    let t = 1_000_000;
    relay = startTestRelay({ now: () => t });
    const device = await join(relay.url, "device");
    device.send({ type: "send", mailbox: ID, tag: tag(1), payload: new Uint8Array([1]) });
    await sleep(30);
    t += 10 * 60 * 1000 - 1;
    relay.sweep();
    expect(relay.mailboxes()[0]!.queuedForCore).toBe(1);
    t += 2;
    relay.sweep();
    expect(relay.mailboxes()[0]!.queuedForCore).toBe(0);
    expect(relay.stats().expired).toBe(1);
    device.close();
  });

  test("throughput: a burst passes three seconds of frames, and the rest is counted as dropped", async () => {
    let t = 5_000_000;
    relay = startTestRelay({ now: () => t, limits: { queueFrames: 10_000 } });
    const device = await join(relay.url, "device");
    for (let i = 0; i < 160; i++) device.send({ type: "send", mailbox: ID, tag: tag(1), payload: new Uint8Array([1]) });
    await sleep(150);
    const s = relay.stats();
    expect(s.droppedRate).toBe(11); // the hello was the first of the 150
    expect(s.maxFramesInOneSecond).toBeGreaterThan(50);
    expect(relay.mailboxes()[0]!.queuedForCore).toBe(149);
    device.close();
  });

  test("throughput: more than 2 MB in ten seconds is dropped, and after a quiet time more is accepted", async () => {
    let t = 7_000_000;
    relay = startTestRelay({ now: () => t, limits: { queueBytes: 100_000_000, queueFrames: 10_000 } });
    const device = await join(relay.url, "device");
    const chunk = new Uint8Array(60 * 1024);
    for (let i = 0; i < 40; i++) {
      device.send({ type: "send", mailbox: ID, tag: tag(1), payload: chunk });
      t += 10;
      await sleep(5);
    }
    await sleep(100);
    expect(relay.stats().droppedRate).toBeGreaterThan(0);
    const before = relay.mailboxes()[0]!.queuedForCore;
    t += 20_000;
    device.send({ type: "send", mailbox: ID, tag: tag(1), payload: new Uint8Array([1]) });
    await sleep(80);
    expect(relay.mailboxes()[0]!.queuedForCore).toBe(before + 1);
    device.close();
  });

  test("an idle connection is closed after five minutes", async () => {
    let t = 1_000;
    relay = startTestRelay({ now: () => t });
    const c = await join(relay.url, "core");
    t += 5 * 60 * 1000 - 1;
    relay.sweep();
    expect(c.closed).toBeNull();
    t += 2;
    relay.sweep();
    await c.until(() => c.closed !== null);
    expect(relay.stats().idleClosed).toBe(1);
  });

  test("a limit override applies", async () => {
    relay = startTestRelay({ limits: { queueFrames: 2 } });
    const device = await join(relay.url, "device");
    for (let i = 0; i < 3; i++) device.send({ type: "send", mailbox: ID, tag: tag(1), payload: new Uint8Array([i]) });
    await device.until(() => device.of("full").length === 1);
    expect(relay.limits.queueFrames).toBe(2);
    device.close();
  });
});
