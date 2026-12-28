/** The relay with calls between its objects that fail, for `failures.test.ts`. The first byte of a frame says how. */
import type { RelayFrame } from "../../../packages/remote-protocol/src/relay-frames.ts";
import { MailboxObject as Real } from "../src/cloudflare/mailbox-object.ts";
import worker from "../src/cloudflare/worker.ts";

const FAILS_ONCE = 98;
const FAILS_ALWAYS = 99;

export class MailboxObject extends Real {
  private failed = false;

  override async deliver(conn: string, frames: RelayFrame[]): Promise<boolean> {
    const first = frames.flatMap((f) => (f.type === "deliver" ? [f.payload[0]] : []));
    if (first.includes(FAILS_ALWAYS)) throw new Error("test");
    if (first.includes(FAILS_ONCE) && !this.failed) {
      this.failed = true;
      throw new Error("test");
    }
    return super.deliver(conn, frames);
  }

  override async evict(): Promise<void> {
    throw new Error("test");
  }
}

export default worker;
