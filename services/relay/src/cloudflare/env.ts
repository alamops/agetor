import type { MailboxObject } from "./mailbox-object.ts";

export interface Env {
  /** One object for each mailbox, named by its id in hex. */
  MAILBOX: DurableObjectNamespace<MailboxObject>;
  /** New connections of one address in a minute. The count is in memory at Cloudflare's edge; the relay writes no address down. */
  CONNECTIONS: RateLimit;
  /** Overrides of `DEFAULT_LIMITS`, as JSON. */
  LIMITS?: string;
}
