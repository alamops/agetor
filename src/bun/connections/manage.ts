/** Adding, changing and removing the MCP servers the user connected (docs/architecture/connections.md). Only the app does it. */
import { type Connection, type ConnectionInput, connectionProblem, serverOf } from "../../shared/connections.ts";
import { connections, op } from "../db-async.ts";
import type { ConnectionFields } from "../db-core/ops/connection-ops.ts";
import { announceConnections, announceCrew } from "../orchestrator.ts";
import { checkConnection, closeConnection, listConnections } from "./client.ts";
import { forget, keep, keptOf } from "./secrets.ts";
import { beginSignIn, endSignIn, SignInProblem } from "./sign-in.ts";

export type ConnectionAnswer = { connection: Connection } | { error: string; status: 400 | 404 | 409 };

const STATUS = { "not-found": 404, "name-taken": 409, full: 409 } as const;

const fieldsOf = (c: ConnectionInput): ConnectionFields => ({
  name: c.name, service: c.service ?? null, url: c.url ?? null, command: c.command ?? null, auth: c.auth, clientId: c.auth === "oauth" ? (c.clientId ?? null) : null, scopes: c.auth === "oauth" ? (c.scopes ?? null) : null,
});

async function asShown(id: string): Promise<ConnectionAnswer> {
  const connection = (await listConnections()).find((c) => c.id === id);
  return connection ? { connection } : { error: "not found", status: 404 };
}

export async function addConnection(input: Partial<ConnectionInput>): Promise<ConnectionAnswer> {
  const { name, auth } = input;
  if (!name || !auth) return { error: "name and auth required", status: 400 };
  const whole: ConnectionInput = { ...input, name, auth };
  const problem = connectionProblem(whole);
  if (problem) return { error: problem, status: 400 };
  const made = await op("connection.add", [fieldsOf(whole)]);
  if (!made.ok) return { error: made.error, status: STATUS[made.code] };
  const { id } = made.connection;
  if (whole.secrets || whole.clientSecret) keep(made.connection, { secrets: whole.secrets, clientSecret: whole.clientSecret ?? undefined });
  void announceConnections();
  void checkConnection(id);
  return asShown(id);
}

export async function updateConnection(id: string, patch: Partial<ConnectionInput>): Promise<ConnectionAnswer> {
  const before = await connections.get(id);
  if (!before) return { error: "not found", status: 404 };
  const kept = keptOf(before);
  // One or the other: naming one takes the place of what was there.
  const { url, command } = patch.url ? { url: patch.url, command: null } : patch.command ? { url: null, command: patch.command } : before;
  const whole: ConnectionInput = { ...before, ...patch, url, command, secrets: patch.secrets ?? kept.secrets };
  let problem = connectionProblem(whole);
  if (problem) return { error: problem, status: 400 };
  // What was given for one server is never sent to another.
  const other = serverOf({ url: url ?? null, command: command ?? null }) !== serverOf(before);
  const elsewhere = other || whole.auth !== before.auth;
  if (elsewhere) {
    whole.secrets = patch.secrets;
    problem = connectionProblem(whole);
    if (problem) return { error: problem, status: 400 };
  }
  const otherId = whole.auth === "oauth" && (whole.clientId ?? null) !== before.clientId;
  const otherApp = otherId || (whole.auth === "oauth" && patch.clientSecret !== undefined);
  const touched = elsewhere || otherApp || url !== before.url || patch.secrets !== undefined || (whole.scopes ?? null) !== before.scopes;
  const saved = await op("connection.update", [id, fieldsOf(whole), touched, other]);
  if (!saved.ok) return { error: saved.error, status: STATUS[saved.code] };
  if (touched) {
    endSignIn(id);
    keep(saved.connection, {
      secrets: whole.secrets,
      clientSecret: patch.clientSecret === undefined ? (elsewhere || otherId ? undefined : kept.clientSecret) : (patch.clientSecret ?? undefined),
      ...(elsewhere || otherApp ? { signIn: undefined } : {}),
    });
    closeConnection(id);
    void checkConnection(id);
  }
  if (other) for (const crewId of await connections.crewsOf(id)) void announceCrew(crewId);
  void announceConnections();
  return asShown(id);
}

/** Gives the projects that used it, or null. */
export async function removeConnection(id: string): Promise<string[] | null> {
  const used = await op("connection.remove", [id]);
  if (!used) return null;
  endSignIn(id);
  closeConnection(id);
  forget(id);
  void announceConnections();
  return used;
}

/** Where the user goes to sign in. How it went shows in the connection. */
export async function signInTo(id: string): Promise<{ url: string } | { error: string; status: 400 | 404 | 409 }> {
  const c = await connections.get(id);
  if (!c) return { error: "not found", status: 404 };
  if (c.auth !== "oauth" || !c.url) return { error: "there is nothing to sign in to", status: 400 };
  try {
    return await beginSignIn(c, (failed) => void signedIn(id, failed).catch((e) => console.warn("[connections] after a sign-in:", e)));
  } catch (e) {
    if (e instanceof SignInProblem) return { error: e.message, status: 409 };
    throw e;
  }
}

async function signedInTo(id: string): Promise<boolean> {
  const c = await connections.get(id);
  return c !== null && keptOf(c).signIn !== undefined;
}

async function signedIn(id: string, failed: string | null): Promise<void> {
  if (failed === null) {
    closeConnection(id);
    await checkConnection(id);
  } else if (!(await signedInTo(id))) await op("connection.saw", [id, "sign-in", failed]);
  void announceConnections();
}

/** Forget the sign-in here. The service may still list it: the user takes it back there. */
export async function signOutOf(id: string): Promise<ConnectionAnswer> {
  const c = await connections.get(id);
  if (!c) return { error: "not found", status: 404 };
  endSignIn(id);
  keep(c, { signIn: undefined });
  closeConnection(id);
  await checkConnection(id);
  return asShown(id);
}
