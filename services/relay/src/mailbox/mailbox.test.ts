import { describe, expect, test } from "bun:test";
import type { RelayFrame, RelayRole } from "../../../../packages/remote-protocol/src/relay-frames.ts";
import { DEFAULT_LIMITS, parseLimits, type RelayLimits } from "./limits.ts";
import { Mailbox, type HeldFrame, type MailboxStore, type Member } from "./mailbox.ts";
import { RateWindow } from "./rate.ts";

const ID = new Uint8Array(16).fill(7);
const TAG = new Uint8Array(8).fill(1);
const MAC: Member = { home: null, conn: "mac" };
const PHONE: Member = { home: null, conn: "phone" };

class MemoryStore implements MailboxStore {
  frames = { core: new Map<bigint, HeldFrame>(), device: new Map<bigint, HeldFrame>() };
  members: Record<RelayRole, Member | null> = { core: null, device: null };
  volume = 0;
  writes = 0;
  loadFrames = (role: RelayRole) => [...this.frames[role].values()];
  putFrame = (role: RelayRole, f: HeldFrame) => void (this.writes++, this.frames[role].set(f.seq, f));
  deleteFrame = (role: RelayRole, seq: bigint) => void (this.writes++, this.frames[role].delete(seq));
  loadMember = (role: RelayRole) => this.members[role];
  saveMember = (role: RelayRole, m: Member | null) => void (this.members[role] = m);
  loadVolume = () => this.volume;
  saveVolume = (n: number) => void (this.writes++, (this.volume = n));
}

function setup(limits: Partial<RelayLimits> = {}, store = new MemoryStore(), clock = { now: 1_800_000_000_000 }) {
  const sent: Array<{ to: string; frame: RelayFrame }> = [];
  const replaced: string[] = [];
  const open = () => new Mailbox(ID, {
    store,
    limits: { ...DEFAULT_LIMITS, ...limits },
    now: () => clock.now,
    post: (m, frames) => frames.forEach((frame) => sent.push({ to: m.conn, frame })),
    replace: (m) => replaced.push(m.conn),
  });
  const got = (conn: string) => sent.flatMap(({ to, frame }) => (to === conn && frame.type === "deliver" ? [frame.payload[0]!] : []));
  return { box: open(), open, store, clock, sent, replaced, got };
}

const bytes = (n: number, length = 1) => new Uint8Array(length).fill(n);
const waiting = (frames: RelayFrame[]) => frames.flatMap((f) => (f.type === "deliver" ? [f] : []));

describe("a frame for a side that is away", () => {
  test("is stored at once, survives a restart, and comes in order", () => {
    const s = setup();
    s.box.join("device", PHONE);
    s.box.send("device", PHONE, TAG, bytes(1));
    s.box.send("device", PHONE, TAG, bytes(2));
    expect(s.store.frames.core.size).toBe(2);
    const joined = s.open().join("core", MAC);
    expect(joined.queued).toBe(2);
    expect(waiting(joined.frames).map((f) => f.payload[0])).toEqual([1, 2]);
  });

  test("goes after exactly its retention, also from the store", () => {
    const s = setup();
    s.box.join("device", PHONE);
    s.box.send("device", PHONE, TAG, bytes(1));
    expect(s.box.nextExpiry()).toBe(s.clock.now + 600_000);
    s.clock.now += 599_999;
    s.box.expire();
    expect(s.store.frames.core.size).toBe(1);
    s.clock.now += 1;
    s.box.expire();
    expect(s.store.frames.core.size).toBe(0);
    expect(s.box.nextExpiry()).toBeNull();
  });
});

describe("a frame for a side that is there", () => {
  const live = (limits?: Partial<RelayLimits>) => {
    const s = setup(limits);
    s.box.join("core", MAC);
    s.box.join("device", PHONE);
    return s;
  };

  test("is never stored when it is acknowledged in time", () => {
    const s = live();
    for (let i = 0; i < 50; i++) {
      s.box.send("core", MAC, TAG, bytes(i));
      const last = s.sent.at(-1)!.frame;
      s.box.ack("device", PHONE, last.type === "deliver" ? last.seq : 0n);
    }
    expect(s.got("phone")).toHaveLength(50);
    expect(s.box.storeLate()).toBe(false);
    expect(s.store.writes).toBe(0);
  });

  test("is stored when the acknowledgement takes too long, and deleted when it comes", () => {
    const s = live();
    s.box.send("core", MAC, TAG, bytes(1));
    s.clock.now += 1999;
    s.box.send("core", MAC, TAG, bytes(2));
    s.clock.now += 1;
    expect(s.box.storeLate()).toBe(true);
    expect([...s.store.frames.device.values()].map((f) => f.payload[0])).toEqual([1]);
    s.box.ack("device", PHONE, [...s.store.frames.device.keys()][0]!);
    expect(s.store.frames.device.size).toBe(0);
    expect(s.box.hasUnstored()).toBe(true);
  });

  test("is stored when its side leaves, and comes again with the same number", () => {
    const s = live();
    s.box.send("core", MAC, TAG, bytes(1));
    const first = s.sent.at(-1)!.frame;
    s.box.leave("device", PHONE);
    expect(s.store.frames.device.size).toBe(1);
    expect(waiting(s.open().join("device", { home: null, conn: "again" }).frames)).toEqual([first as never]);
  });

  test("counts for the limits of the queue until it is acknowledged, and a full queue keeps what it has", () => {
    const s = live({ queueFrames: 2, queueBytes: 100 });
    expect(s.box.send("core", MAC, TAG, bytes(1, 60))).toBe("ok");
    expect(s.box.send("core", MAC, TAG, bytes(2, 41))).toBe("full");
    expect(s.box.send("core", MAC, TAG, bytes(3, 40))).toBe("ok");
    expect(s.box.send("core", MAC, TAG, bytes(4, 0))).toBe("full");
    expect(s.got("phone")).toEqual([1, 3]);
    expect(s.box.send("device", PHONE, TAG, bytes(5, 60))).toBe("ok"); // the other direction has a queue of its own
  });
});

test("numbers rise after a restart that found nothing stored, and after the clock was set back while frames waited", () => {
  const s = setup();
  s.box.join("device", PHONE);
  s.box.send("device", PHONE, TAG, bytes(1));
  const [first] = [...s.store.frames.core.keys()];
  s.clock.now -= 60_000;
  const later = s.open();
  later.join("device", PHONE);
  later.send("device", PHONE, TAG, bytes(2));
  const [, second] = [...s.store.frames.core.keys()];
  expect(second! > first!).toBe(true);

  const fresh = setup({}, new MemoryStore(), { now: s.clock.now + 60_001 });
  fresh.box.join("device", PHONE);
  fresh.box.send("device", PHONE, TAG, bytes(3));
  expect([...fresh.store.frames.core.keys()][0]! > second!).toBe(true);
});

test("a replaced connection can't send, acknowledge or take the new one's place away", () => {
  const s = setup();
  const newer: Member = { home: "elsewhere", conn: "newer" };
  s.box.join("device", PHONE);
  s.box.send("device", PHONE, TAG, bytes(1));
  s.box.join("core", MAC);
  s.box.join("core", newer);
  expect(s.replaced).toEqual(["mac"]);
  expect(s.box.send("core", MAC, TAG, bytes(2))).toBe("not-joined");
  s.box.ack("core", MAC, 2n ** 63n);
  expect(s.store.frames.core.size).toBe(1);
  s.box.leave("core", MAC);
  expect(s.box.member("core")).toEqual(newer);
});

test("a mailbox passes on its daily volume and no more, and remembers it", () => {
  const MB = 1024 ** 2;
  const s = setup({ mailboxBytes: 130 * MB, queueBytes: 200 * MB });
  s.box.join("device", PHONE);
  expect(s.box.send("device", PHONE, TAG, bytes(1, 70 * MB))).toBe("ok");
  expect(s.store.volume).toBe(70 * MB);
  const later = s.open();
  expect(later.send("device", PHONE, TAG, bytes(1, 61 * MB))).toBe("full");
  expect(later.send("device", PHONE, TAG, bytes(1, 60 * MB))).toBe("ok");
});

test("the rate limit allows 50 frames a second and 2 MB in ten seconds, and a flood never gets more through", () => {
  const frames = new RateWindow(DEFAULT_LIMITS);
  const passed = Array.from({ length: 60 }, () => frames.allow(10, 1000)).filter(Boolean);
  expect(passed).toHaveLength(50);
  expect(frames.allow(10, 1900)).toBe(false);
  expect(frames.allow(10, 3000)).toBe(true);

  const size = new RateWindow(DEFAULT_LIMITS);
  expect(size.allow(2 * 1024 * 1024, 0)).toBe(true);
  expect(size.allow(1, 10_000)).toBe(false);
  expect(size.allow(1, 20_001)).toBe(true);
});

test("a deployment overrides the limits it names, and a mistake in them fails", () => {
  expect(parseLimits(undefined)).toEqual(DEFAULT_LIMITS);
  expect(parseLimits('{"queueFrames": 8}')).toEqual({ ...DEFAULT_LIMITS, queueFrames: 8 });
  for (const bad of ['{"queueFrame": 8}', '{"queueFrames": 0}', '{"queueFrames": "8"}', "[]", "null", "{"]) expect(() => parseLimits(bad)).toThrow();
});
