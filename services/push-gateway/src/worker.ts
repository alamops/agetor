/**
 * The push gateway: a phone registers its push token, its Mac sends sealed pushes to that registration, and Apple gets them with one of
 * three fixed texts (docs/specs/push-gateway-contract.md). It can't read a push, and a Mac is only an address to it.
 *
 * Nothing here is logged: no address, no reference, no error text.
 */
import { fromHex, randomBytes, toHex } from "../../../packages/remote-protocol/src/bytes.ts";
import { canonicalBytes } from "../../../packages/remote-protocol/src/canonical-json.ts";
import { REQUEST_MAC_HEADER, type RequestStamp } from "../../../packages/remote-protocol/src/push-gateway.ts";
import { addressKey } from "../../relay/src/cloudflare/address.ts";
import { sendToApple } from "./apns.ts";
import { ConfigError, readConfig, type Config } from "./config.ts";
import type { Env } from "./env.ts";
import { inRange } from "./ranges.ts";
import { readPush, readRegister, readReplaceToken, readUnregister } from "./requests.ts";
import { Store, type StoredRegistration } from "./store.ts";
import type { Registration } from "./vault.ts";

/** How far a request's clock may be off. */
const CLOCK_MS = 5 * 60_000;

const refuse = (status: number, code: string, headers?: HeadersInit) => Response.json({ code }, { status, headers });
const malformed = () => refuse(400, "malformed");
const badProof = () => refuse(401, "bad-proof");
/** There is no such registration, or not any more: the phone has to register again. */
const gone = () => refuse(410, "gone");
const limited = () => refuse(429, "limited", { "retry-after": "60" });
const paused = () => refuse(503, "paused", { "retry-after": "600" });
const notDelivered = () => refuse(502, "not-delivered");

let current: { settings: string; config: Config } | undefined;

/** Cloudflare may give a running Worker new settings without starting it anew, so they are compared each time. */
async function configFor(env: Env): Promise<Config> {
  const settings = JSON.stringify(Object.entries(env).filter(([, value]) => typeof value === "string"));
  if (current?.settings !== settings) current = { settings, config: await readConfig(env) };
  return current.config;
}

interface Proven {
  stored: StoredRegistration;
  registration: Registration;
}

class Gateway {
  private readonly store: Store;

  constructor(
    private readonly env: Env,
    private readonly config: Config,
  ) {
    this.store = new Store(env.DB);
  }

  async handle(request: Request): Promise<Response> {
    const address = request.headers.get("CF-Connecting-IP") ?? "";
    const now = Date.now();
    if (this.config.switches.blocked.some((b) => now < b.until && inRange(address, b.range))) return refuse(403, "blocked");
    if (!(await this.env.REQUESTS.limit({ key: addressKey(address) })).success) return limited();

    const { pathname } = new URL(request.url);
    const route = `${request.method} ${pathname}`;
    if (route === "GET /") {
      return (await this.store.isReady()) ? new Response("Agetor push gateway") : new Response("the database has no tables: apply the migrations", { status: 500 });
    }
    if (route === "POST /v1/push") return this.push(request);
    if (route === "POST /v1/register") return this.register(request, address);
    const pushRef = /^\/v1\/register\/([0-9a-f]{32})$/.exec(pathname)?.[1];
    if (pushRef && request.method === "PUT") return this.replaceToken(request, pushRef);
    if (pushRef && request.method === "DELETE") return this.unregister(request, pushRef);
    return new Response(null, { status: 404 });
  }

  private async register(request: Request, address: string): Promise<Response> {
    if (this.config.switches.pauseRegistrations) return paused();
    // A /48 for IPv6, where other requests count by /64: whoever has a /48 has 65,536 of those, and a registration takes space for 90 days.
    const network = addressKey(address).split(":").slice(0, 3).join(":");
    if (!(await this.env.REGISTRATIONS.limit({ key: network })).success) return limited();
    const token = await readRegister(request);
    if (!token) return malformed();
    const { vault, limits } = this.config;
    const pushRef = toHex(randomBytes(16));
    const sendKey = randomBytes(32);
    await this.store.add(pushRef, await vault.seal(pushRef, { ...token, sendKey }), vault.tags(token.token), limits, Date.now());
    return Response.json({ push_ref: pushRef, send_key: toHex(sendKey) }, { status: 201 });
  }

  private async replaceToken(request: Request, pushRef: string): Promise<Response> {
    const body = await readReplaceToken(request);
    if (body?.push_ref !== pushRef) return malformed();
    const proven = await this.prove(request, body);
    if (proven instanceof Response) return proven;
    const { platform, environment, token } = body;
    const { vault, limits } = this.config;
    const sealed = await vault.seal(pushRef, { platform, environment, token, sendKey: proven.registration.sendKey });
    // It fails when the schedule encrypted the registration anew just now, or it was deleted: the phone asks again and gets the answer.
    return (await this.store.replace(pushRef, proven.stored, sealed, vault.tags(token), limits, Date.now()))
      ? new Response(null, { status: 204 })
      : refuse(503, "try-again", { "retry-after": "1" });
  }

  private async unregister(request: Request, pushRef: string): Promise<Response> {
    const body = await readUnregister(request);
    if (body?.push_ref !== pushRef) return malformed();
    const proven = await this.prove(request, body);
    if (proven instanceof Response) return proven;
    await this.store.remove(pushRef);
    return new Response(null, { status: 204 });
  }

  private async push(request: Request): Promise<Response> {
    if (this.config.switches.pausePushes) return paused();
    const push = await readPush(request);
    if (!push) return malformed();
    const proven = await this.prove(request, push);
    if (proven instanceof Response) return proven;
    if (!(await this.store.countPush(push.push_ref, this.config.limits, Date.now()))) return limited();
    const outcome = await sendToApple(this.config, proven.registration, push);
    if (outcome === "accepted") return new Response(null, { status: 202 });
    // A phone that replaced its token meanwhile keeps its registration.
    const dead = outcome === "dead" && (await this.store.removeUnchanged(push.push_ref, proven.stored));
    return dead ? gone() : notDelivered();
  }

  /** The registration that the request names, if the request was made with its send key, just now and for the first time. */
  private async prove(request: Request, body: { push_ref: string } & RequestStamp): Promise<Proven | Response> {
    const stored = await this.store.get(body.push_ref);
    if (!stored) return gone();
    const registration = await this.config.vault.unseal(body.push_ref, stored);
    const mac = request.headers.get(REQUEST_MAC_HEADER) ?? "";
    if (!/^[0-9a-f]{64}$/.test(mac)) return badProof();
    const key = await crypto.subtle.importKey("raw", registration.sendKey, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    // `verify` compares in constant time.
    if (!(await crypto.subtle.verify("HMAC", key, fromHex(mac), canonicalBytes(body)))) return badProof();
    const now = Date.now();
    if (Math.abs(now - body.ts) > CLOCK_MS) return badProof();
    // A clock that is five minutes ahead makes a request that is good for ten.
    if (!(await this.store.useNonce(body.push_ref, body.nonce, now + 2 * CLOCK_MS))) return badProof();
    return { stored, registration };
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await new Gateway(env, await configFor(env)).handle(request);
    } catch (e) {
      return new Response(e instanceof ConfigError ? e.message : null, { status: 500 });
    }
  },

  async scheduled(_event, env): Promise<void> {
    const { limits, vault } = await configFor(env);
    const store = new Store(env.DB);
    await store.deleteOld(limits, Date.now());
    await store.reencrypt(vault);
  },
} satisfies ExportedHandler<Env>;
