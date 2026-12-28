/**
 * One mailbox: a Mac and a phone for one day (docs/specs/remote-relay-contract.md §1 and §2). Who is there, which frames wait for whom,
 * and which frame comes next. No platform code: storage, the clock and the way to a member come from outside.
 *
 * A frame for a side that is away is stored at once. A frame for a side that is there is sent at once and kept in memory until it is
 * acknowledged; it is stored when that takes longer than `storeAfterMs` or when the side leaves. Storing every frame of a live
 * transcript would only cost writes: a frame lost because the relay stopped within those two seconds costs the Mac and the phone their
 * session, and they start a new one.
 */
import type { RelayFrame, RelayRole } from "../../../../packages/remote-protocol/src/relay-frames.ts";
import type { RelayLimits } from "./limits.ts";

/** A connection that joined. `home` is the object that holds its socket, or null when it is this mailbox's own. */
export interface Member {
  home: string | null;
  conn: string;
}

export interface HeldFrame {
  seq: bigint;
  tag: Uint8Array;
  payload: Uint8Array;
  at: number;
}

/** What outlives the memory of a mailbox. */
export interface MailboxStore {
  loadFrames(role: RelayRole): HeldFrame[];
  putFrame(role: RelayRole, frame: HeldFrame): void;
  deleteFrame(role: RelayRole, seq: bigint): void;
  loadMember(role: RelayRole): Member | null;
  saveMember(role: RelayRole, member: Member | null): void;
  loadVolume(): number;
  saveVolume(bytes: number): void;
}

export interface MailboxDeps {
  store: MailboxStore;
  limits: RelayLimits;
  now(): number;
  /** Send frames to a member. It must not throw; a member that turns out to be gone is reported with `leave`. */
  post(member: Member, frames: RelayFrame[]): void;
  /** A newer connection took this member's place: tell it and close it. */
  replace(member: Member): void;
}

export interface Joined {
  /** Frames waiting for the side that joined. */
  queued: number;
  /** What to send it after its `welcome`: whether the other side is there, then the waiting frames in order. */
  frames: RelayFrame[];
}

export type SendResult = "ok" | "full" | "replaced" | "not-joined";

interface Queued extends HeldFrame {
  stored: boolean;
}

const ROLES = ["core", "device"] as const;
const other = (role: RelayRole): RelayRole => (role === "core" ? "device" : "core");
const same = (a: Member | null, b: Member): boolean => a !== null && a.home === b.home && a.conn === b.conn;

/** The volume is stored once for every this many bytes, so an ordinary day never writes it. */
const VOLUME_STEP = 64 * 1024 ** 2;

export class Mailbox {
  private readonly members: Record<RelayRole, Member | null>;
  private readonly queue: Record<RelayRole, Queued[]>;
  private lastSeq: bigint;
  private volume: number;

  constructor(private readonly id: Uint8Array, private readonly deps: MailboxDeps) {
    const { store } = deps;
    const load = (role: RelayRole): Queued[] => store.loadFrames(role).map((f) => ({ ...f, stored: true }));
    this.members = { core: store.loadMember("core"), device: store.loadMember("device") };
    this.queue = { core: load("core"), device: load("device") };
    this.volume = store.loadVolume();
    // Numbers only ever go up, also after the relay restarts or forgets an empty mailbox, because a receiver drops a number it has
    // already taken. The clock gives a fresh start above every earlier one without storing a counter: 2^20 numbers for each millisecond.
    this.lastSeq = BigInt(deps.now()) << 20n;
    for (const role of ROLES) for (const f of this.queue[role]) if (f.seq > this.lastSeq) this.lastSeq = f.seq;
  }

  join(role: RelayRole, member: Member): Joined {
    this.expire();
    const old = this.members[role];
    this.setMember(role, member);
    if (old && !same(old, member)) this.deps.replace(old);
    const peer = this.members[other(role)];
    if (peer) this.deps.post(peer, [{ type: "peer", mailbox: this.id, present: true }]);
    return {
      queued: this.queue[role].length,
      frames: [{ type: "peer", mailbox: this.id, present: peer !== null }, ...this.queue[role].map((f) => this.deliver(f))],
    };
  }

  /** Nothing happens when a newer connection already has the place. */
  leave(role: RelayRole, member: Member): void {
    if (!same(this.members[role], member)) return;
    this.setMember(role, null);
    for (const f of this.queue[role]) this.store(role, f);
    const peer = this.members[other(role)];
    if (peer) this.deps.post(peer, [{ type: "peer", mailbox: this.id, present: false }]);
  }

  /**
   * Take a frame for the other side. `full`: it was dropped, and nothing older was. `replaced`: another connection has this place.
   * `not-joined`: nobody has it, so this one was taken out and may join again.
   */
  send(role: RelayRole, member: Member, tag: Uint8Array, payload: Uint8Array): SendResult {
    if (!same(this.members[role], member)) return this.members[role] ? "replaced" : "not-joined";
    this.expire();
    const { limits } = this.deps;
    const to = other(role);
    const waiting = this.queue[to];
    const bytes = waiting.reduce((n, f) => n + f.payload.length, 0);
    if (waiting.length >= limits.queueFrames || bytes + payload.length > limits.queueBytes || this.volume + payload.length > limits.mailboxBytes) {
      return "full";
    }
    this.count(payload.length);
    const frame: Queued = { seq: ++this.lastSeq, tag, payload, at: this.deps.now(), stored: false };
    waiting.push(frame);
    const peer = this.members[to];
    if (peer) this.deps.post(peer, [this.deliver(frame)]);
    else this.store(to, frame);
    return "ok";
  }

  /** Every frame up to `seq` arrived. */
  ack(role: RelayRole, member: Member, seq: bigint): void {
    if (same(this.members[role], member)) this.drop(role, (f) => f.seq <= seq);
  }

  /** Store the frames that have waited too long for their acknowledgement. True while there are more in memory only. */
  storeLate(): boolean {
    const before = this.deps.now() - this.deps.limits.storeAfterMs;
    for (const role of ROLES) for (const f of this.queue[role]) if (f.at <= before) this.store(role, f);
    return this.hasUnstored();
  }

  hasUnstored(): boolean {
    return ROLES.some((role) => this.queue[role].some((f) => !f.stored));
  }

  /** Delete the frames that waited their full time. */
  expire(): void {
    const before = this.deps.now() - this.deps.limits.retentionMs;
    for (const role of ROLES) this.drop(role, (f) => f.at <= before);
  }

  /** When the oldest waiting frame has to go, or null when none waits. */
  nextExpiry(): number | null {
    const oldest = ROLES.flatMap((role) => this.queue[role].slice(0, 1)).map((f) => f.at);
    return oldest.length ? Math.min(...oldest) + this.deps.limits.retentionMs : null;
  }

  member(role: RelayRole): Member | null {
    return this.members[role];
  }

  /** False once it left or was replaced. */
  has(member: Member): boolean {
    return ROLES.some((role) => same(this.members[role], member));
  }

  /** Nobody is there and nothing waits, so nothing about this mailbox needs to be kept. */
  isEmpty(): boolean {
    return ROLES.every((role) => this.members[role] === null && this.queue[role].length === 0);
  }

  private setMember(role: RelayRole, member: Member | null): void {
    this.members[role] = member;
    this.deps.store.saveMember(role, member);
  }

  private deliver(f: HeldFrame): RelayFrame {
    return { type: "deliver", mailbox: this.id, seq: f.seq, tag: f.tag, payload: f.payload };
  }

  private store(role: RelayRole, f: Queued): void {
    if (f.stored) return;
    this.deps.store.putFrame(role, { seq: f.seq, tag: f.tag, payload: f.payload, at: f.at });
    f.stored = true;
  }

  private drop(role: RelayRole, gone: (f: Queued) => boolean): void {
    this.queue[role] = this.queue[role].filter((f) => {
      if (!gone(f)) return true;
      if (f.stored) this.deps.store.deleteFrame(role, f.seq);
      return false;
    });
  }

  private count(bytes: number): void {
    const steps = Math.floor(this.volume / VOLUME_STEP);
    this.volume += bytes;
    if (Math.floor(this.volume / VOLUME_STEP) > steps) this.deps.store.saveVolume(this.volume);
  }
}
