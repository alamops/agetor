/**
 * Signing in to an MCP server in the user's own browser (docs/architecture/connections.md#signing-in): OAuth 2.1 with PKCE.
 * The service sends the user back to an address on this computer that listens only while somebody is signing in.
 */
import { randomBytes } from "node:crypto";
import {
  auth, type AuthorizationServerMetadata, extractWWWAuthenticateParams, type OAuthClientProvider, OAuthError, type OAuthDiscoveryState, refreshAuthorization, RegistrationRejectedError,
  type StoredOAuthClientInformation, type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { connectionUrlProblem, SIGN_IN_PORT } from "../../shared/connections.ts";
import type { SavedConnection } from "../db-core/connections.ts";
import { keep, keptOf, type SignIn } from "./secrets.ts";

/** What services show the user when they ask whether to let it in. */
const CLIENT_NAME = "Agetor";
/** How long the user can take before the address stops listening. */
const OPEN_MS = 15 * 60_000;
const PROBE_MS = 20_000;

export class SignInProblem extends Error {}

/** One sign-in that is under way. Nothing of it is kept before it is complete, so one that is given up leaves the old one as it was. */
class Attempt implements OAuthClientProvider {
  readonly key = randomBytes(24).toString("base64url");
  /** Where the user goes. */
  target: URL | null = null;
  tokensGot: StoredOAuthTokens | undefined;
  /** The user changed the connection or signed out meanwhile: what comes back is nobody's. */
  over = false;
  private verifier = "";
  private found: OAuthDiscoveryState | undefined;
  private client: StoredOAuthClientInformation | undefined;
  private resource: string | undefined;

  constructor(readonly connection: SavedConnection, readonly redirectUrl: string, clientSecret: string | undefined) {
    if (connection.clientId) this.client = { client_id: connection.clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) };
  }

  get clientMetadata() {
    return {
      client_name: CLIENT_NAME,
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.connection.scopes ? { scope: this.connection.scopes } : {}),
    };
  }

  sdkLogger = {};
  state = () => this.key;
  clientInformation = () => this.client;
  saveClientInformation(client: StoredOAuthClientInformation): void {
    this.client = client;
  }
  tokens = () => this.tokensGot;
  saveTokens(tokens: StoredOAuthTokens): void {
    this.tokensGot = tokens;
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier = () => this.verifier;
  discoveryState = () => this.found;
  saveDiscoveryState(found: OAuthDiscoveryState): void {
    this.found = found;
  }
  saveResourceUrl(resource: string): void {
    this.resource = resource;
  }
  redirectToAuthorization(url: URL): void {
    this.target = url;
  }

  get signIn(): SignIn | null {
    if (!this.tokensGot || !this.client || !this.found) return null;
    return {
      tokens: this.tokensGot,
      client: this.client,
      server: this.found.authorizationServerUrl,
      ...(this.found.authorizationServerMetadata ? { metadata: this.found.authorizationServerMetadata as AuthorizationServerMetadata } : {}),
      ...(this.resource ? { resource: this.resource } : {}),
    };
  }
}

interface Open {
  attempt: Attempt;
  scope: string | undefined;
  done: (error: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** By their `state`. */
const open = new Map<string, Open>();
/** Those whose user is back, while the service gives out the token. */
const finishing = new Set<Attempt>();
let listener: ReturnType<typeof Bun.serve> | null = null;

const escaped = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function page(title: string, text: string, status = 200): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escaped(title)}</title>`
      + `<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;display:grid;place-content:center;min-height:90vh;margin:0 1.5rem;text-align:center}p{opacity:.7;margin:.25rem 0}h1{font-size:1.25rem;margin:0}</style>`
      + `<h1>${escaped(title)}</h1><p>${escaped(text)}</p>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "referrer-policy": "no-referrer", "cache-control": "no-store" } },
  );
}

async function answer(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method !== "GET" || url.pathname !== "/callback") return new Response(null, { status: 404 });
  const at = open.get(url.searchParams.get("state") ?? "");
  if (!at) return page("Nothing to sign in to", "This sign-in has ended. Start it again in Agetor.", 400);
  const { name } = at.attempt.connection;
  end(at.attempt.key);
  const code = url.searchParams.get("code");
  if (!code) {
    const refused = url.searchParams.get("error") === "access_denied";
    at.done(refused ? "The sign-in was refused in the browser." : "The service ended the sign-in without letting Agetor in.");
    return page(`Not signed in to ${name}`, "You can close this page and try again in Agetor.");
  }
  finishing.add(at.attempt);
  try {
    await auth(at.attempt, { serverUrl: at.attempt.connection.url!, authorizationCode: code, iss: url.searchParams.get("iss") ?? undefined, scope: at.scope });
    const { signIn } = at.attempt;
    if (!signIn) throw new Error("no sign-in came back");
    if (at.attempt.over) return page("Nothing to sign in to", "This connection was changed in Agetor meanwhile. Start again there.", 400);
    keep(at.attempt.connection, { signIn });
  } catch (e) {
    console.warn(`[connections] signing in to ${name} failed:`, e);
    if (!at.attempt.over) at.done(e instanceof OAuthError ? `The service refused the sign-in: ${e.message.slice(0, 200)}` : "The sign-in could not be completed.");
    return page(`Not signed in to ${name}`, "You can close this page and try again in Agetor.");
  } finally {
    finishing.delete(at.attempt);
  }
  at.done(null);
  return page(`Signed in to ${name}`, "You can close this page and go back to Agetor.");
}

function end(key: string): void {
  const at = open.get(key);
  if (!at) return;
  clearTimeout(at.timer);
  open.delete(key);
  if (open.size > 0) return;
  // The page that says how it went is still on its way.
  void listener?.stop();
  listener = null;
}

/** `fixed`: the address was registered at the service by hand, so it has to be that one. */
function listen(fixed: boolean): number {
  if (listener && (!fixed || listener.port === SIGN_IN_PORT)) return listener.port!;
  if (listener) throw new SignInProblem("Another sign-in is open. Finish that one first.");
  for (const port of fixed ? [SIGN_IN_PORT] : [SIGN_IN_PORT, 0]) {
    try {
      listener = Bun.serve({ hostname: "127.0.0.1", port, fetch: answer });
      return listener.port!;
    } catch (e) {
      if (!fixed && port !== 0) continue;
      console.warn("[connections] can't listen for the sign-in:", e);
    }
  }
  throw new SignInProblem(`Another program uses port ${SIGN_IN_PORT} of this computer, which the sign-in needs.`);
}

/** What the server says about how to sign in: every one answers this without knowing us. */
async function challengeOf(url: string): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_MS),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: CLIENT_NAME, version: "2" } } }),
    });
    void res.body?.cancel().catch(() => {});
    return res.status === 401 ? extractWWWAuthenticateParams(res) : {};
  } catch {
    return {};
  }
}

/** Begin one. The user goes to `url`; `done` is called once, unless they never come back. Throws a {@link SignInProblem}. */
export async function beginSignIn(connection: SavedConnection, done: (error: string | null) => void): Promise<{ url: string }> {
  for (const [key, at] of open) if (at.attempt.connection.id === connection.id) end(key);
  const challenge = await challengeOf(connection.url!);
  const scope = connection.scopes ?? challenge.scope;
  const port = listen(connection.clientId !== null);
  const attempt = new Attempt(connection, `http://localhost:${port}/callback`, keptOf(connection).clientSecret);
  open.set(attempt.key, { attempt, scope, done, timer: setTimeout(() => end(attempt.key), OPEN_MS) });
  try {
    await auth(attempt, { serverUrl: connection.url!, scope, resourceMetadataUrl: challenge.resourceMetadataUrl });
    if (!attempt.target || connectionUrlProblem(attempt.target.href)) throw new SignInProblem("The service gave no address to sign in at.");
    return { url: attempt.target.href };
  } catch (e) {
    end(attempt.key);
    if (e instanceof SignInProblem) throw e;
    console.warn(`[connections] can't sign in to ${connection.name}:`, e);
    if (e instanceof RegistrationRejectedError || (e instanceof Error && /dynamic client registration/i.test(e.message))) {
      throw new SignInProblem("This service doesn't let an app in that it doesn't know. Register one there by hand and give its client ID, or use a key instead.");
    }
    throw new SignInProblem(`The sign-in could not begin: ${(e as Error).message.slice(0, 300)}`);
  }
}

export function endSignIn(connectionId: string): void {
  for (const [key, at] of open) if (at.attempt.connection.id === connectionId) end(key);
  for (const attempt of finishing) if (attempt.connection.id === connectionId) attempt.over = true;
}

/** The service no longer lets us in, and only the user can change that. */
export class SignedOut extends Error {}

const renewing = new Map<string, Promise<void>>();

/** Get a new token after `used` was refused. One at a time: a service can take a token back that renews twice. */
export function renew(c: SavedConnection, used: string | undefined): Promise<void> {
  const { id } = c;
  const mine = (renewing.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const { signIn } = keptOf(c);
    if (signIn && signIn.tokens.access_token !== used) return;
    if (!signIn?.tokens.refresh_token) throw new SignedOut();
    let tokens: StoredOAuthTokens;
    try {
      tokens = await refreshAuthorization(signIn.server, { metadata: signIn.metadata, clientInformation: signIn.client, refreshToken: signIn.tokens.refresh_token, resource: signIn.resource });
    } catch (e) {
      // Anything else may pass: the sign-in is still good.
      if (e instanceof OAuthError && ["invalid_grant", "invalid_client", "unauthorized_client"].includes(e.code)) throw new SignedOut();
      throw e;
    }
    // The user may have signed in anew meanwhile.
    if (keptOf(c).signIn?.tokens.access_token === used) keep(c, { signIn: { ...signIn, tokens: { ...signIn.tokens, ...tokens } } });
  });
  renewing.set(id, mine);
  void mine.catch(() => {}).finally(() => renewing.get(id) === mine && renewing.delete(id));
  return mine;
}
