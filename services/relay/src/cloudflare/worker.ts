/**
 * The front door of the relay. It hands each WebSocket to the Durable Object of the mailbox named in the address and is then out of the
 * way: the object holds the socket, so an idle connection costs nothing and the Worker does no work per frame.
 *
 * An address without a mailbox is served too, by an object of its own that reaches the mailboxes from there. That costs calls between
 * objects for every frame, which is why the core and the apps name the mailbox.
 *
 * Nothing here is logged: no address, no path, no error text.
 */
import { addressKey } from "./address.ts";
import type { Env } from "./env.ts";

export { MailboxObject } from "./mailbox-object.ts";

const MAILBOX_PATH = /^\/v1\/([0-9a-f]{32})$/;

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    const mailbox = MAILBOX_PATH.exec(pathname)?.[1];
    if (!mailbox && pathname !== "/") return new Response(null, { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Agetor relay", { status: 426, headers: { Upgrade: "websocket" } });
    }
    const { success } = await env.CONNECTIONS.limit({ key: addressKey(request.headers.get("CF-Connecting-IP") ?? "") });
    if (!success) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
    // A new request: the object gets none of the client's headers, so it never sees the address.
    const home = env.MAILBOX.getByName(mailbox ?? `conn:${crypto.randomUUID()}`);
    return home.fetch("https://mailbox/", { headers: { Upgrade: "websocket" } });
  },
} satisfies ExportedHandler<Env>;
