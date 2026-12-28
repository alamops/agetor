/**
 * What every relay must do (docs/specs/remote-relay-contract.md §1 and §2), seen only from the outside: WebSocket clients and frames, no
 * access to the relay's insides or clock. The local test relay runs it (`test-relay.test.ts`), and the production relay runs the same
 * suite, so the core and the phones are tested against a relay that behaves like the real one.
 *
 * Each test uses fresh random keys, so it can run against a relay that keeps its mailboxes. Test code only: it imports `bun:test`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "./bytes.ts";
import { MAX_RELAY_FRAME_BYTES, RELAY_BURST_SECONDS, RELAY_FRAMES_PER_SECOND, RELAY_QUEUE_FRAMES } from "./constants.ts";
import { mailboxId } from "./derive.ts";
import { decodeFrame, encodeFrame, type RelayFrame, type RelayRole } from "./relay-frames.ts";
import { relaySocketUrl } from "./relay-url.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const tag = (n: number): Uint8Array => new Uint8Array(8).fill(n);

/** A bare WebSocket that speaks frames and remembers what it got. */
export class RelayClient {
  frames: RelayFrame[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly ready: Promise<void>;
  private readonly ws: WebSocket;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = "arraybuffer";
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("relay socket error"));
    });
    this.ready.catch(() => undefined);
    this.ws.onmessage = (e) => this.frames.push(decodeFrame(new Uint8Array(e.data as ArrayBuffer)));
    this.ws.onclose = (e) => (this.closed = { code: e.code, reason: e.reason });
  }

  /** Opens the relay's address the way the core and the phones do, and joins. `bare` leaves the mailbox id out of the address. */
  static async join(relay: string, role: RelayRole, keys: Uint8Array[], opts: { bare?: boolean } = {}): Promise<RelayClient> {
    const c = new RelayClient(opts.bare ? relay : relaySocketUrl(relay, mailboxId(keys[0]!)));
    await c.ready;
    c.send({ type: "hello", role, keys });
    await c.until(() => c.of("welcome").length === 1);
    return c;
  }

  send(f: RelayFrame): void {
    this.ws.send(encodeFrame(f));
  }

  sendRaw(b: Uint8Array | string): void {
    this.ws.send(b);
  }

  close(): void {
    this.ws.close();
  }

  of<T extends RelayFrame["type"]>(type: T): Array<Extract<RelayFrame, { type: T }>> {
    return this.frames.filter((f) => f.type === type) as Array<Extract<RelayFrame, { type: T }>>;
  }

  /** Whether the other side is there, by the last word of the relay. */
  get peerPresent(): boolean | undefined {
    return this.of("peer").at(-1)?.present;
  }

  async until(pred: () => boolean, ms = 5000): Promise<void> {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out waiting; frames: ${this.frames.map((f) => f.type).join(",")}; closed: ${JSON.stringify(this.closed)}`);
      await sleep(5);
    }
  }
}

/** Declares the suite for one relay. `start` runs once; every test shares that relay. `bare`: every client leaves the mailbox id out of the address. */
export function relayConformance(name: string, start: () => Promise<{ url: string; stop(): void | Promise<void> }>, opts: { bare?: boolean } = {}): void {
  describe(`relay contract: ${name}`, () => {
    let relay: Awaited<ReturnType<typeof start>>;
    beforeAll(async () => {
      relay = await start();
    }, 60_000);
    afterAll(async () => {
      await relay?.stop();
    });

    const box = () => {
      const key = randomBytes(32);
      const id = mailboxId(key);
      return {
        key, id,
        join: (role: RelayRole) => RelayClient.join(relay.url, role, [key], opts),
        frame: (n: number, payload: Uint8Array = new Uint8Array([n])): RelayFrame => ({ type: "send", mailbox: id, tag: tag(n), payload }),
      };
    };
    const firstBytes = (c: RelayClient) => c.of("deliver").map((d) => d.payload[0]);

    test("welcome names the joined ids in order, and each side learns when the other comes and goes", async () => {
      const [a, b] = [randomBytes(32), randomBytes(32)];
      const core = await RelayClient.join(relay.url, "core", [a, b], opts);
      expect(core.of("welcome")[0]!.ids).toEqual([mailboxId(a), mailboxId(b)]);
      expect(core.of("welcome")[0]!.queued).toBe(0);
      const device = await RelayClient.join(relay.url, "device", [a], opts);
      await core.until(() => core.peerPresent === true);
      await device.until(() => device.peerPresent === true);
      expect(core.of("peer").at(-1)!.mailbox).toEqual(mailboxId(a));
      device.close();
      await core.until(() => core.peerPresent === false);
      core.close();
    });

    test("a newer connection of a role replaces the older, which is told and closed", async () => {
      const m = box();
      const core = await m.join("core");
      const first = await m.join("device");
      const second = await m.join("device");
      await first.until(() => first.of("replaced").length === 1 && first.closed !== null);
      core.send(m.frame(1));
      await second.until(() => second.of("deliver").length === 1);
      expect(second.closed).toBeNull();
      expect(core.peerPresent).toBe(true);
      core.close();
      second.close();
    });

    test("frames pass both ways, in order, unchanged, each way with its own rising sequence", async () => {
      const m = box();
      const core = await m.join("core");
      const device = await m.join("device");
      const payload = randomBytes(65_535);
      for (let i = 1; i <= 5; i++) device.send(m.frame(i));
      core.send(m.frame(7, payload));
      await core.until(() => core.of("deliver").length === 5);
      await device.until(() => device.of("deliver").length === 1);
      expect(firstBytes(core)).toEqual([1, 2, 3, 4, 5]);
      const seqs = core.of("deliver").map((d) => d.seq);
      expect(seqs.every((s, i) => i === 0 || s > seqs[i - 1]!)).toBe(true);
      const got = device.of("deliver")[0]!;
      expect(got.tag).toEqual(tag(7));
      expect(got.mailbox).toEqual(m.id);
      expect(Buffer.from(got.payload).equals(Buffer.from(payload))).toBe(true);
      core.close();
      device.close();
    });

    test("a frame never reaches another mailbox", async () => {
      const [m, other] = [box(), box()];
      const device = await m.join("device");
      const stranger = await other.join("core");
      const core = await m.join("core");
      device.send(m.frame(1));
      await core.until(() => core.of("deliver").length === 1);
      await sleep(50);
      expect(stranger.of("deliver")).toEqual([]);
      for (const c of [device, stranger, core]) c.close();
    });

    test("a frame for an absent side is held and delivered when it joins", async () => {
      const m = box();
      const device = await m.join("device");
      device.send(m.frame(9));
      device.send({ type: "ping" });
      await device.until(() => device.of("pong").length === 1); // the frame before it was taken
      const core = await m.join("core");
      expect(core.of("welcome")[0]!.queued).toBe(1);
      await core.until(() => core.of("deliver").length === 1);
      expect(firstBytes(core)).toEqual([9]);
      core.close();
      device.close();
    });

    test("at least once: a frame that was not acknowledged comes again after a reconnect, an acknowledged one does not", async () => {
      const m = box();
      const device = await m.join("device");
      const core = await m.join("core");
      device.send(m.frame(1));
      device.send(m.frame(2));
      await core.until(() => core.of("deliver").length === 2);
      core.send({ type: "ack", mailbox: m.id, seq: core.of("deliver")[0]!.seq });
      core.send({ type: "ping" });
      await core.until(() => core.of("pong").length === 1);
      core.close();
      await device.until(() => device.peerPresent === false);
      const again = await m.join("core");
      await again.until(() => again.of("deliver").length === 1);
      await sleep(50);
      expect(firstBytes(again)).toEqual([2]);
      again.close();
      device.close();
    });

    test("a full queue (64 frames) answers full, drops the new frame and keeps the old ones", async () => {
      const m = box();
      const device = await m.join("device");
      const half = RELAY_QUEUE_FRAMES / 2;
      for (let i = 0; i < half; i++) device.send(m.frame(i));
      await sleep(1100); // under the limit of frames a second
      for (let i = half; i < RELAY_QUEUE_FRAMES + 3; i++) device.send(m.frame(i));
      await device.until(() => device.of("full").length === 3);
      expect(device.of("full")[0]!.mailbox).toEqual(m.id);
      const core = await m.join("core");
      await core.until(() => core.of("deliver").length === RELAY_QUEUE_FRAMES);
      expect(firstBytes(core)).toEqual(Array.from({ length: RELAY_QUEUE_FRAMES }, (_, i) => i));
      core.close();
      device.close();
    }, 20_000);

    test("a queue holds 256 KB, then answers full", async () => {
      const m = box();
      const device = await m.join("device");
      const big = new Uint8Array(60 * 1024);
      for (let i = 0; i < 5; i++) device.send(m.frame(i, big));
      await device.until(() => device.of("full").length === 1);
      const core = await m.join("core");
      expect(core.of("welcome")[0]!.queued).toBe(4);
      core.close();
      device.close();
    });

    test("a burst of three seconds of frames passes, what is over it is dropped, and the connection stays", async () => {
      const c = await box().join("core");
      const burst = RELAY_FRAMES_PER_SECOND * RELAY_BURST_SECONDS;
      for (let i = 0; i < burst * 3; i++) c.send({ type: "ping" });
      await sleep(1500);
      const pongs = c.of("pong").length;
      expect(pongs).toBeGreaterThanOrEqual(burst - 1); // its hello counts too
      expect(pongs).toBeLessThan(burst * 2);
      c.send({ type: "ping" });
      await c.until(() => c.of("pong").length > pongs);
      expect(c.closed).toBeNull();
      c.close();
    }, 20_000);

    test("a ping is answered with a pong", async () => {
      const c = await box().join("core");
      c.send({ type: "ping" });
      await c.until(() => c.of("pong").length === 1);
      c.close();
    });

    test("what breaks the protocol closes the connection, with the code that says why", async () => {
      const m = box();
      const before = new RelayClient(relay.url);
      await before.ready;
      before.send(m.frame(1));
      await before.until(() => before.closed !== null);
      expect(before.closed!.code).toBe(4401);

      const malformed = new RelayClient(relay.url);
      await malformed.ready;
      malformed.sendRaw(new Uint8Array([9, 9, 9]));
      await malformed.until(() => malformed.closed !== null);
      expect(malformed.closed!.code).toBe(4400);

      const text = new RelayClient(relay.url);
      await text.ready;
      text.sendRaw("hello");
      await text.until(() => text.closed !== null);
      expect(text.closed!.code).toBe(4400);

      const notJoined = await m.join("core");
      notJoined.send(box().frame(1));
      await notJoined.until(() => notJoined.closed !== null);
      expect(notJoined.closed!.code).toBe(4403);

      const wrongWay = await m.join("core");
      wrongWay.send({ type: "peer", mailbox: m.id, present: true });
      await wrongWay.until(() => wrongWay.closed !== null);
      expect(wrongWay.closed!.code).toBe(4402);
    });

    test("a frame over 66 KB closes the connection", async () => {
      const c = await box().join("core");
      c.sendRaw(new Uint8Array(MAX_RELAY_FRAME_BYTES + 10).fill(1));
      await c.until(() => c.closed !== null);
      // Some servers refuse it below the protocol (1006) instead of closing with "too big" (1009).
      expect([1006, 1009]).toContain(c.closed!.code);
    });
  });
}
