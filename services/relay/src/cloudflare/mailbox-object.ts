/**
 * The Durable Object of one mailbox, and the home of the connections that named it in their address.
 *
 * A connection joins up to four mailboxes (today's and yesterday's, because of midnight). Its socket lives in one object, its home; the
 * other mailboxes are other objects, which it reaches with calls (`join`, `send`, `ack`, `leave`) and which call back (`deliver`,
 * `evict`). Such a call never waits for a call in the other direction, so two objects can't wait for each other.
 *
 * Sockets are accepted with hibernation: while nobody sends anything the object is out of memory and costs nothing, and the sockets stay
 * open. What a connection needs after that is in its attachment; the frames of one connection are handled one after another.
 */
import { DurableObject } from "cloudflare:workers";
import { fromHex, toHex } from "../../../../packages/remote-protocol/src/bytes.ts";
import { mailboxId } from "../../../../packages/remote-protocol/src/derive.ts";
import { decodeFrame, encodeFrame, type RelayFrame, type RelayRole } from "../../../../packages/remote-protocol/src/relay-frames.ts";
import { parseLimits, type RelayLimits } from "../mailbox/limits.ts";
import { Mailbox, type Joined, type Member, type SendResult } from "../mailbox/mailbox.ts";
import { RelayRate } from "../../../../packages/remote-protocol/src/relay-rate.ts";
import type { Env } from "./env.ts";
import { mailboxStore } from "./store.ts";

/** Kept with the socket while the object is out of memory. */
interface Connection {
  /** A random name for this connection. */
  conn: string;
  role: RelayRole | null;
  /** The mailboxes it has joined, in hex. */
  joined: string[];
  lastFrameAt: number;
  /** The relay closed it; what still arrives is ignored. */
  closed: boolean;
}

const ROLES = ["core", "device"] as const;

const CLOSE = { normal: 1000, idle: 1001, tooLarge: 1009, failed: 1011, malformed: 4400, helloFirst: 4401, wrongWay: 4402, notJoined: 4403 } as const;

/** How often a mailbox asks whether a connection in another object is still there. */
const CHECK_REMOTE_MS = 60 * 60 * 1000;

/** A call to another object can fail while that object restarts: when to try again. */
const RETRY_MS = [50, 250, 1000];

async function retrying<T>(task: () => Promise<T>): Promise<T> {
  for (const ms of RETRY_MS) {
    try {
      return await task();
    } catch {
      await scheduler.wait(ms);
    }
  }
  return task();
}

export class MailboxObject extends DurableObject<Env> {
  private readonly name: string;
  private readonly limits: RelayLimits;
  private loadedBox: Mailbox | null = null;
  private readonly rates = new Map<string, RelayRate>();
  /** The work of each connection that has not finished: its next frame waits for it. */
  private readonly work = new Map<string, Promise<void>>();
  /** Connections whose `hello` is being answered. Frames for them wait, so `welcome` is first. */
  private readonly greeting = new Map<string, Promise<void>>();
  /** Calls to the home of a member in another object, in order. */
  private readonly outbox = new Map<string, Promise<void>>();
  private storeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The alarm that is set, null for none, undefined while it has not been looked up. */
  private alarmAt: number | null | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.name = ctx.id.name ?? "";
    this.limits = parseLimits(env.LIMITS);
  }

  // ── connections whose home is this object ──────────────────────────────────────────────────────────────────────────────

  override async fetch(): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    const conn = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [conn]);
    this.save(server, { conn, role: null, joined: [], lastFrameAt: Date.now(), closed: false });
    await this.arm();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.inOrder(ws, () => this.receive(ws, message));
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.inOrder(ws, () => this.close(ws, code, reason));
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.inOrder(ws, () => this.close(ws, CLOSE.failed, "error"));
  }

  private async inOrder(ws: WebSocket, task: () => void | Promise<void>): Promise<void> {
    const { conn } = this.connection(ws);
    const before = this.work.get(conn);
    const run = (async () => {
      await before;
      try {
        await task();
      } catch {
        // No detail leaves the relay. The client connects again and what was not acknowledged comes again.
        await this.close(ws, CLOSE.failed, "relay error");
      }
    })();
    this.work.set(conn, run);
    await run;
    if (this.work.get(conn) === run) this.work.delete(conn);
  }

  private async receive(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const c = this.connection(ws);
    if (c.closed) return;
    if (typeof message === "string") return this.close(ws, CLOSE.malformed, "binary only");
    if (message.byteLength > this.limits.maxFrameBytes) return this.close(ws, CLOSE.tooLarge, "frame too large");
    let frame: RelayFrame;
    try {
      frame = decodeFrame(new Uint8Array(message));
    } catch {
      return this.close(ws, CLOSE.malformed, "malformed frame");
    }
    const now = Date.now();
    this.save(ws, { ...c, lastFrameAt: now });
    let rate = this.rates.get(c.conn);
    if (!rate) this.rates.set(c.conn, (rate = new RelayRate(this.limits)));
    if (!rate.allow(message.byteLength, now)) return;

    switch (frame.type) {
      case "ping":
        return this.put(ws, [{ type: "pong" }]);
      case "pong":
        return;
      case "hello":
        return c.role ? undefined : this.hello(ws, frame.role, frame.keys);
      case "send":
      case "ack": {
        if (!c.role) return this.close(ws, CLOSE.helloFirst, "hello first");
        const id = toHex(frame.mailbox);
        if (!c.joined.includes(id)) return this.close(ws, CLOSE.notJoined, "not joined");
        const box = id === this.name ? this : this.env.MAILBOX.getByName(id);
        const member = { home: id === this.name ? null : this.name, conn: c.conn };
        if (frame.type === "ack") return void (await box.ack(c.role, member, frame.seq));
        switch (await box.send(c.role, member, frame.tag, frame.payload)) {
          case "ok":
            return;
          case "full":
            return this.put(ws, [{ type: "full", mailbox: frame.mailbox }]);
          case "replaced": // the call that says so is still on its way, or failed
            return this.replaced(ws, id);
          case "not-joined":
            return this.close(ws, CLOSE.notJoined, "not joined");
        }
      }
      default:
        return this.close(ws, c.role ? CLOSE.wrongWay : CLOSE.helloFirst, c.role ? "unexpected frame" : "hello first");
    }
  }

  /** The keys are hashed here and never kept. */
  private async hello(ws: WebSocket, role: RelayRole, keys: Uint8Array[]): Promise<void> {
    const ids = keys.map((key) => mailboxId(key));
    const names = [...new Set(ids.map(toHex))];
    const { conn } = this.connection(ws);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.greeting.set(conn, promise);
    try {
      const joined = new Map<string, Joined>();
      // Written before the calls, so a close in between leaves every one of them.
      this.save(ws, { ...this.connection(ws), role, joined: names });
      await Promise.all(names.filter((n) => n !== this.name).map(async (n) => {
        joined.set(n, await this.env.MAILBOX.getByName(n).join(role, { home: this.name, conn }));
      }));
      // Last, with nothing awaited from here on: this mailbox sends to the socket directly, and `welcome` has to be first.
      if (names.includes(this.name)) joined.set(this.name, this.box.join(role, { home: null, conn }));
      const all = names.map((n) => joined.get(n)!);
      this.put(ws, [{ type: "welcome", ids, queued: all.reduce((n, j) => n + j.queued, 0) }, ...all.flatMap((j) => j.frames)]);
    } finally {
      this.greeting.delete(conn);
      resolve();
    }
    this.watchUnstored();
  }

  /** Leave every mailbox and close the socket. Safe to call again. */
  private async close(ws: WebSocket, code: number, reason: string): Promise<void> {
    const c = this.connection(ws);
    const { conn, role, joined } = c;
    this.save(ws, { ...c, joined: [], closed: true });
    this.rates.delete(conn);
    try {
      // 1005 and 1006 say that no code came; they can't be sent.
      ws.close(code === 1005 || code === 1006 ? CLOSE.normal : code, reason);
    } catch {
      /* already closed */
    }
    if (role) {
      // One that fails is noticed there: a frame for this connection finds it gone, and so does the hourly check.
      await Promise.allSettled(joined.map((id) => id === this.name
        ? this.leave(role, { home: null, conn })
        : retrying(() => this.env.MAILBOX.getByName(id).leave(role, { home: this.name, conn }))));
    }
    await this.arm();
  }

  private put(ws: WebSocket, frames: RelayFrame[]): void {
    try {
      for (const f of frames) ws.send(encodeFrame(f));
    } catch {
      /* the socket is gone; its close event leaves the mailboxes */
    }
  }

  private connection(ws: WebSocket): Connection {
    return ws.deserializeAttachment() as Connection;
  }

  private save(ws: WebSocket, c: Connection): void {
    ws.serializeAttachment(c);
  }

  private socket(conn: string): WebSocket | null {
    return this.ctx.getWebSockets(conn).find((ws) => !this.connection(ws).closed) ?? null;
  }

  // ── calls from a mailbox to the home of a member ───────────────────────────────────────────────────────────────────────

  /** False when that connection is gone. */
  async deliver(conn: string, frames: RelayFrame[]): Promise<boolean> {
    await this.greeting.get(conn);
    const ws = this.socket(conn);
    if (ws) this.put(ws, frames);
    return ws !== null;
  }

  /** A newer connection took its place in `mailbox`: tell it, and close it. */
  async evict(conn: string, mailbox: string): Promise<void> {
    await this.greeting.get(conn);
    const ws = this.socket(conn);
    if (ws) await this.replaced(ws, mailbox);
  }

  /** A mailbox could not reach it and took it out: close it, so it connects again and gets what waits. */
  async drop(conn: string): Promise<void> {
    await this.greeting.get(conn);
    const ws = this.socket(conn);
    if (ws) await this.close(ws, CLOSE.failed, "relay error");
  }

  private async replaced(ws: WebSocket, mailbox: string): Promise<void> {
    this.put(ws, [{ type: "replaced", mailbox: fromHex(mailbox) }]);
    await this.close(ws, CLOSE.normal, "replaced");
  }

  has(conn: string): boolean {
    return this.socket(conn) !== null;
  }

  // ── this mailbox ───────────────────────────────────────────────────────────────────────────────────────────────────────

  async join(role: RelayRole, member: Member): Promise<Joined> {
    const joined = this.box.join(role, member);
    this.watchUnstored();
    await this.arm();
    return joined;
  }

  async send(role: RelayRole, member: Member, tag: Uint8Array, payload: Uint8Array): Promise<SendResult> {
    const result = this.box.send(role, member, tag, payload);
    if (this.box.hasUnstored()) this.watchUnstored();
    else if (result === "ok") await this.arm();
    return result;
  }

  ack(role: RelayRole, member: Member, seq: bigint): void {
    this.box.ack(role, member, seq);
  }

  async leave(role: RelayRole, member: Member): Promise<void> {
    this.box.leave(role, member);
    await this.arm();
  }

  private get box(): Mailbox {
    if (this.loadedBox) return this.loadedBox;
    const box = this.loadedBox = new Mailbox(fromHex(this.name), {
      store: mailboxStore(this.ctx.storage.kv),
      limits: this.limits,
      now: Date.now,
      post: (member, frames) => {
        const { home, conn } = member;
        if (home === null) {
          const ws = this.socket(conn);
          if (ws) this.put(ws, frames);
        } else this.call(conn, () => this.deliverTo(member, home, frames));
      },
      replace: ({ home, conn }) => {
        if (home !== null) this.call(conn, () => retrying(() => this.env.MAILBOX.getByName(home).evict(conn, this.name)));
        else this.ctx.waitUntil(this.evict(conn, this.name));
      },
    });
    // A connection of this object that ended while the mailbox was not in memory is still written down as there: tell the other side.
    for (const role of ROLES) {
      const member = box.member(role);
      if (member?.home === null && !this.socket(member.conn)) box.leave(role, member);
    }
    return box;
  }

  /** A frame that can't be delivered must not be skipped: the acknowledgement of the next one would count for it too. */
  private async deliverTo(member: Member, home: string, frames: RelayFrame[]): Promise<void> {
    if (!this.box.has(member)) return; // taken out, or replaced: what waits comes with the next `welcome`
    const { conn } = member;
    let reached = false;
    let there = false;
    try {
      // Tried again, a frame may arrive twice, with the same number.
      there = await retrying(() => this.env.MAILBOX.getByName(home).deliver(conn, frames));
      reached = true;
    } catch {
      /* below */
    }
    // Replaced while it was tried: closing it here, without `replaced`, would make it connect again and push the newer one out.
    if (there || !this.box.has(member)) return;
    for (const role of ROLES) this.box.leave(role, member);
    await this.arm();
    if (!reached) await retrying(() => this.env.MAILBOX.getByName(home).drop(conn));
  }

  /** Calls to one connection's home go out one after another, and nobody waits for them. */
  private call(conn: string, task: () => Promise<void>): void {
    const before = this.outbox.get(conn);
    const run = (async () => {
      await before;
      try {
        await task();
      } catch {
        /* its home can't be reached; if the connection is still open, the next `send` on it is refused and closes it */
      }
    })();
    this.outbox.set(conn, run);
    this.ctx.waitUntil(run.then(() => {
      if (this.outbox.get(conn) === run) this.outbox.delete(conn);
    }));
  }

  /** Store what is not acknowledged in time. The timer also keeps the object in memory until every frame is stored or acknowledged. */
  private watchUnstored(): void {
    if (this.storeTimer || !this.loadedBox?.hasUnstored()) return;
    this.storeTimer = setTimeout(() => {
      this.storeTimer = null;
      this.box.storeLate();
      this.watchUnstored();
      this.ctx.waitUntil(this.arm());
    }, this.limits.storeAfterMs);
  }

  // ── the alarm ──────────────────────────────────────────────────────────────────────────────────────────────────────────

  override async alarm(): Promise<void> {
    this.alarmAt = null;
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const c = this.connection(ws);
      if (!c.closed && now - c.lastFrameAt >= this.limits.idleCloseMs) await this.inOrder(ws, () => this.close(ws, CLOSE.idle, "idle"));
    }
    if (this.isMailbox) {
      this.box.expire();
      for (const role of ROLES) {
        const member = this.box.member(role);
        if (!member?.home) continue;
        const { home, conn } = member;
        // Not knowing is not gone: it is asked again in an hour.
        const there = await retrying(async () => await this.env.MAILBOX.getByName(home).has(conn)).catch(() => true);
        if (!there) this.box.leave(role, member);
      }
    }
    await this.arm();
  }

  /** Set the alarm for whatever comes first, or delete everything this object ever wrote when there is nothing left to wait for. */
  private async arm(): Promise<void> {
    const times: number[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const c = this.connection(ws);
      if (!c.closed) times.push(c.lastFrameAt + this.limits.idleCloseMs);
    }
    if (this.isMailbox) {
      const expiry = this.box.nextExpiry();
      if (expiry !== null) times.push(expiry);
      if (this.box.member("core")?.home || this.box.member("device")?.home) times.push(Date.now() + CHECK_REMOTE_MS);
    }
    if (times.length === 0) {
      await this.ctx.storage.deleteAll();
      this.alarmAt = null;
      return;
    }
    const at = Math.min(...times);
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    if (this.alarmAt === null || at < this.alarmAt) {
      this.alarmAt = at;
      await this.ctx.storage.setAlarm(at);
    }
  }

  /** False for the home of connections that named no mailbox. */
  private get isMailbox(): boolean {
    return !this.name.startsWith("conn:");
  }
}
