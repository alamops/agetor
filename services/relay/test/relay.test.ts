/** What only the relay on Cloudflare does: storage, restarts, sleep, mailboxes in other objects, limits on addresses. The contract is in contract.test.ts. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, toHex } from "../../../packages/remote-protocol/src/bytes.ts";
import { mailboxId } from "../../../packages/remote-protocol/src/derive.ts";
import { RelayClient, tag } from "../../../packages/remote-protocol/src/relay-conformance.ts";
import type { RelayFrame } from "../../../packages/remote-protocol/src/relay-frames.ts";
import { startRelay, type LocalRelay } from "./start.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const running: LocalRelay[] = [];
const dirs: string[] = [];
const start = async (opts?: Parameters<typeof startRelay>[0]) => {
  const relay = await startRelay(opts);
  running.push(relay);
  return relay;
};
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "agetor-relay-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const frame = (key: Uint8Array, n: number, payload = new Uint8Array([n])): RelayFrame => ({ type: "send", mailbox: mailboxId(key), tag: tag(n), payload });
const got = (c: RelayClient) => c.of("deliver").map((d) => d.payload[0]);
/** The frames before it were taken. */
const settled = async (c: RelayClient) => {
  const pongs = c.of("pong").length;
  c.send({ type: "ping" });
  await c.until(() => c.of("pong").length > pongs);
};

describe("around midnight, when the two sides name different mailboxes first", () => {
  const [day1, day2, day3] = [randomBytes(32), randomBytes(32), randomBytes(32)];

  test("they still meet in the one they share, both ways and in order", async () => {
    const relay = await start();
    const phone = await RelayClient.join(relay.url, "device", [day2, day1]);
    const mac = await RelayClient.join(relay.url, "core", [day3, day2]);
    await phone.until(() => phone.peerPresent === true);
    expect(mac.of("peer").map((p) => [toHex(p.mailbox), p.present])).toEqual([[toHex(mailboxId(day3)), false], [toHex(mailboxId(day2)), true]]);
    for (let i = 0; i < 20; i++) {
      phone.send(frame(day2, i));
      mac.send(frame(day2, 100 + i));
    }
    await mac.until(() => got(mac).length === 20);
    await phone.until(() => got(phone).length === 20);
    expect(got(mac)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(got(phone)).toEqual(Array.from({ length: 20 }, (_, i) => 100 + i));
    mac.close();
    await phone.until(() => phone.peerPresent === false);
  });

  test("a frame left in yesterday's mailbox is counted in the welcome and comes after it", async () => {
    const relay = await start();
    const phone = await RelayClient.join(relay.url, "device", [day1]);
    phone.send(frame(day1, 1));
    await settled(phone);
    const mac = await RelayClient.join(relay.url, "core", [day2, day1]);
    await mac.until(() => got(mac).length === 1);
    expect(mac.of("welcome")[0]!.queued).toBe(1);
    expect(mac.frames[0]!.type).toBe("welcome");
  });

  test("a newer connection replaces an older one whose home is another mailbox", async () => {
    const relay = await start();
    const older = await RelayClient.join(relay.url, "core", [day2, day1]);
    const phone = await RelayClient.join(relay.url, "device", [day2]);
    const newer = await RelayClient.join(relay.url, "core", [day3, day2]);
    await older.until(() => older.closed !== null);
    expect(older.of("replaced").map((r) => toHex(r.mailbox))).toEqual([toHex(mailboxId(day2))]);
    phone.send(frame(day2, 5));
    await newer.until(() => got(newer).length === 1);
  });
});

test("a waiting frame outlives a restart of the relay, and later numbers are higher", async () => {
  const dir = dataDir();
  const key = randomBytes(32);
  const before = await start({ dataDir: dir });
  const phone = await RelayClient.join(before.url, "device", [key]);
  phone.send(frame(key, 1));
  await settled(phone);
  await running.pop()!.stop();

  const after = await start({ dataDir: dir });
  const mac = await RelayClient.join(after.url, "core", [key]);
  await mac.until(() => got(mac).length === 1);
  expect(mac.peerPresent).toBe(false); // the phone's connection did not survive, and is not reported as there
  const again = await RelayClient.join(after.url, "device", [key]);
  again.send(frame(key, 2));
  await mac.until(() => got(mac).length === 2);
  const [one, two] = mac.of("deliver");
  expect(two!.seq > one!.seq).toBe(true);
}, 30_000);

/** The runtime puts an object to sleep that had nothing to do for ten seconds. */
const ASLEEP_MS = 12_000;

test("connections survive the object going to sleep, and it still knows who is there", async () => {
  // Under 64 MB the volume is in memory only, so a mailbox that takes frames again has been asleep.
  const relay = await start({ limits: { mailboxBytes: 2 } });
  const key = randomBytes(32);
  const mac = await RelayClient.join(relay.url, "core", [key]);
  const phone = await RelayClient.join(relay.url, "device", [key]);
  for (const n of [1, 2, 3]) phone.send(frame(key, n));
  await phone.until(() => phone.of("full").length === 1);
  await sleep(ASLEEP_MS);
  phone.send(frame(key, 4));
  mac.send(frame(key, 5));
  await mac.until(() => got(mac).length === 3);
  await phone.until(() => got(phone).length === 1);
  expect(got(mac)).toEqual([1, 2, 4]);
  mac.close();
  await phone.until(() => phone.peerPresent === false);
}, 30_000);

test("the Mac hears that the phone left, though the object slept until then", async () => {
  const relay = await start();
  const pairs = await Promise.all(["closed at once", "closed after a ping"].map(async (how) => {
    const key = randomBytes(32);
    const mac = await RelayClient.join(relay.url, "core", [key]);
    return { how, mac, phone: await RelayClient.join(relay.url, "device", [key]) };
  }));
  await sleep(ASLEEP_MS);
  for (const { how, mac, phone } of pairs) {
    if (how === "closed after a ping") await Promise.all([settled(mac), settled(phone)]);
    expect(mac.peerPresent).toBe(true);
    phone.close();
    await mac.until(() => mac.peerPresent === false);
  }
}, 30_000);

test("the Mac hears that the relay closed an idle phone, though the object slept until then", async () => {
  const relay = await start({ limits: { idleCloseMs: ASLEEP_MS + 2000 } });
  const key = randomBytes(32);
  const phone = await RelayClient.join(relay.url, "device", [key]);
  await sleep(1000);
  const mac = await RelayClient.join(relay.url, "core", [key]);
  await sleep(ASLEEP_MS);
  await phone.until(() => phone.closed !== null);
  await mac.until(() => mac.peerPresent === false);
}, 30_000);

test("a frame nobody fetched is deleted from storage after its time, though nobody came, and a mailbox key is never stored", async () => {
  const dir = dataDir();
  const relay = await start({ dataDir: dir, limits: { retentionMs: 1500 } });
  const key = randomBytes(32);
  const phone = await RelayClient.join(relay.url, "device", [key]);
  const payload = new TextEncoder().encode("ciphertext-of-this-test-only");
  phone.send(frame(key, 1, payload));
  await settled(phone);
  const onDisk = (what: Uint8Array) => {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    return files.some((f) => readFileSync(join(f.parentPath, f.name)).includes(Buffer.from(what)));
  };
  expect(onDisk(payload)).toBe(true);
  expect(onDisk(key)).toBe(false);
  phone.close();
  await sleep(2500);
  expect(onDisk(payload)).toBe(false);
  const mac = await RelayClient.join(relay.url, "core", [key]);
  expect(mac.of("welcome")[0]!.queued).toBe(0);
}, 30_000);

test("a connection without a frame is closed when its time is up, one that pings is not", async () => {
  const relay = await start({ limits: { idleCloseMs: 1500 } });
  const quiet = await RelayClient.join(relay.url, "core", [randomBytes(32)]);
  const busy = await RelayClient.join(relay.url, "core", [randomBytes(32)]);
  // It pings once: workerd shows a close to a client that never sent anything only when the socket goes away.
  const neverSaidHello = new RelayClient(relay.url);
  await neverSaidHello.ready;
  await settled(neverSaidHello);
  for (let i = 0; i < 6; i++) {
    await sleep(500);
    await settled(busy);
  }
  // The relay sends 1001; the client of Bun 1.3 reports it as 1000.
  for (const c of [quiet, neverSaidHello]) expect([1000, 1001]).toContain(c.closed?.code ?? 0);
  expect(busy.closed).toBeNull();
}, 20_000);

test("one address opens only so many connections in a minute", async () => {
  const relay = await start({ connectionsPerMinute: 3 });
  const all = Array.from({ length: 5 }, () => new RelayClient(relay.url));
  const results = await Promise.allSettled(all.map((c) => c.ready));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
});

test("anything but a WebSocket at the relay's addresses is refused, without a word about mailboxes", async () => {
  const relay = await start();
  const http = relay.url.replace("ws:", "http:");
  expect((await fetch(http)).status).toBe(426);
  expect((await fetch(`${http}/v1/${"0".repeat(32)}`)).status).toBe(426);
  for (const path of ["/v1/", `/v1/${"0".repeat(31)}`, `/v1/${"0".repeat(64)}`, "/v2", "/favicon.ico"]) {
    const res = await fetch(http + path);
    expect([path, res.status, await res.text()]).toEqual([path, 404, ""]);
  }
});

test("the relay's code logs nothing", async () => {
  const src = join(import.meta.dir, "../src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  expect(files.length).toBeGreaterThan(5);
  for (const f of files) expect([f, /\bconsole\b/.test(readFileSync(join(src, f), "utf8"))]).toEqual([f, false]);
});
