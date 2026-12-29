/**
 * The relays this core is on. Almost always that is one. After a move (`relay-config.ts`) it is also the relay before it until a given date,
 * because a phone that has not read the new address yet still dials the old one.
 *
 * Every mailbox group is joined on every relay. A phone is on one of them at a time, so an answer goes out where the session's last frame
 * came in. Everything else reads like one `RelayLink`.
 */
import { toHex } from "@agetor/remote-protocol/bytes";
import { RelayLink, type LinkState, type MailboxSpec, type RelayLinkHandlers, type RelayLinkOptions } from "./relay-link.ts";

export interface RelayLinksHandlers extends Omit<RelayLinkHandlers, "onPeer" | "onReplaced" | "onFull"> {
  /** Whether the phone is there, on any relay. */
  onPeer(name: string, present: boolean): void;
  onReplaced(name: string): void;
}

export interface RelayLinksOptions extends Omit<RelayLinkOptions, "url" | "handlers"> {
  handlers: RelayLinksHandlers;
}

/** Sessions whose relay is remembered. A frame of an older one goes out on the current relay. */
const TAGS_KEPT = 256;

interface Relay {
  link: RelayLink;
  /** The groups whose phone is here. */
  present: Set<string>;
}

export class RelayLinks {
  private readonly relays = new Map<string, Relay>();
  private readonly specs = new Map<string, MailboxSpec>();
  /** Session tag to the relay its last frame came from, the most recent at the end. */
  private readonly cameFrom = new Map<string, Relay>();
  private current: Relay | null = null;

  constructor(private readonly opts: RelayLinksOptions) {}

  /** Be on exactly these relays, the one in use first. */
  use(urls: string[]): void {
    for (const url of urls) {
      if (this.relays.has(url)) continue;
      const relay = this.connect(url);
      this.relays.set(url, relay);
      for (const spec of this.specs.values()) relay.link.open(spec);
    }
    this.current = this.relays.get(urls[0] ?? "") ?? null;
    for (const [url, relay] of [...this.relays]) {
      if (urls.includes(url)) continue;
      this.relays.delete(url);
      const were = [...relay.present]; // closing forgets them
      relay.link.closeAll();
      for (const [tag, from] of [...this.cameFrom]) if (from === relay) this.cameFrom.delete(tag);
      for (const name of were) if (!this.isPresent(name)) this.opts.handlers.onPeer(name, false);
    }
  }

  open(spec: MailboxSpec): void {
    this.specs.set(spec.name, spec);
    for (const { link } of this.relays.values()) link.open(spec);
  }

  close(name: string): void {
    this.specs.delete(name);
    for (const { link, present } of this.relays.values()) {
      link.close(name);
      present.delete(name);
    }
  }

  /** Nothing reconnects afterwards. */
  closeAll(): void {
    for (const { link } of this.relays.values()) link.closeAll();
    this.relays.clear();
    this.specs.clear();
    this.cameFrom.clear();
    this.current = null;
  }

  has(name: string): boolean {
    return this.specs.has(name);
  }

  names(): string[] {
    return [...this.specs.keys()];
  }

  /** Of the relay in use: a move is over for this Mac when it is up there. */
  state(name: string): LinkState {
    return this.current?.link.state(name) ?? "down";
  }

  send(name: string, mailbox: Uint8Array | null, tag: Uint8Array, payload: Uint8Array, opts?: { priority?: boolean; last?: boolean }): boolean {
    const relay = this.cameFrom.get(toHex(tag)) ?? this.current;
    return relay?.link.send(name, mailbox, tag, payload, opts) ?? false;
  }

  queuedBytes(name: string): number {
    let bytes = 0;
    for (const { link } of this.relays.values()) bytes += link.queuedBytes(name);
    return bytes;
  }

  private isPresent(name: string): boolean {
    return [...this.relays.values()].some((r) => r.present.has(name));
  }

  private connect(url: string): Relay {
    const h = this.opts.handlers;
    const relay: Relay = {
      present: new Set(),
      link: new RelayLink({
        ...this.opts,
        url,
        handlers: {
          onDeliver: (name, frame) => {
            const tag = toHex(frame.tag);
            this.cameFrom.delete(tag);
            this.cameFrom.set(tag, relay);
            if (this.cameFrom.size > TAGS_KEPT) this.cameFrom.delete(this.cameFrom.keys().next().value!);
            return h.onDeliver(name, frame);
          },
          onPeer: (name, _mailbox, present) => {
            if (present) relay.present.add(name);
            else relay.present.delete(name);
            h.onPeer(name, this.isPresent(name));
          },
          onReplaced: (name) => h.onReplaced(name),
          onState: (name, state) => {
            // A connection that is gone can't say that the phone left. It says who is there when it is back.
            if (state !== "up") relay.present.delete(name);
            h.onState?.(name, state);
          },
          ...(h.isStaleTag ? { isStaleTag: h.isStaleTag } : {}),
        },
      }),
    };
    return relay;
  }
}
