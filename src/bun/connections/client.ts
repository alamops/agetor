/**
 * Agetor as the client of the MCP servers the user connected (docs/architecture/connections.md): it reaches one, reads
 * its tools and calls them. One session for each server, whoever uses it, which ends when nobody has for a while.
 */
import { Client, type JsonSchemaValidator, ProtocolError, SdkHttpError, StreamableHTTPClientTransport, type Transport, UnauthorizedError } from "@modelcontextprotocol/client";
import type { Connection, ConnectionState } from "../../shared/connections.ts";
import { connections, op } from "../db-async.ts";
import type { SavedConnection, SavedConnectionTool } from "../db-core/connections.ts";
import { announceConnections } from "../orchestrator.ts";
import { keptOf, secretNames } from "./secrets.ts";
import { renew, SignedOut } from "./sign-in.ts";
import { ProgramTransport } from "./stdio.ts";

/** A session nobody uses for this long is closed, and its program ended. Never one with a call under way. */
const IDLE_MS = 5 * 60_000;
/** A server that says nothing at all when it is asked for its tools. */
const REACH_MS = 45_000;
/** Longest a call may take without a sign of life from the server. */
const CALL_MS = 30 * 60_000;
/** What is kept of a server's tools. */
const MAX_TOOLS = 500;
const DESCRIPTION_CHARS = 8_000;
const SCHEMA_CHARS = 60_000;

interface Session {
  client: Client;
  calls: number;
  idle: ReturnType<typeof setTimeout> | null;
  /** The transport, to say why a program ended. */
  transport: Transport;
}

const sessions = new Map<string, Promise<Session>>();

function transportOf(c: SavedConnection): Transport {
  const kept = keptOf(c.id);
  if (c.command) return new ProgramTransport(c.command, kept.secrets ?? {});
  let used: string | undefined;
  return new StreamableHTTPClientTransport(new URL(c.url!), {
    ...(c.auth === "oauth"
      ? {
          authProvider: {
            token: () => Promise.resolve((used = keptOf(c.id).signIn?.tokens.access_token)),
            onUnauthorized: () => renew(c.id, used),
          },
        }
      : { requestInit: { headers: kept.secrets ?? {} } }),
  });
}

async function connect(c: SavedConnection): Promise<Session> {
  const transport = transportOf(c);
  const client = new Client(
    { name: "Agetor", version: "2" },
    {
      // Its tools come from anybody: a schema that can't be compiled must not make them useless, and the agent reads the answer itself.
      jsonSchemaValidator: { getValidator: <T>(): JsonSchemaValidator<T> => (input) => ({ valid: true, data: input as T, errorMessage: undefined }) },
      versionNegotiation: { mode: c.url ? "auto" : "legacy" },
      logger: {},
    },
  );
  const session: Session = { client, transport, calls: 0, idle: null };
  try {
    await client.connect(transport, { timeout: REACH_MS });
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
  return session;
}

function drop(id: string, which: Promise<Session>): void {
  if (sessions.get(id) === which) sessions.delete(id);
  void which.then((s) => {
    if (s.idle) clearTimeout(s.idle);
    return s.client.close();
  }).catch(() => {});
}

/** Close its session: it was changed or removed. */
export function closeConnection(id: string): void {
  const session = sessions.get(id);
  if (session) drop(id, session);
}

async function using<T>(c: SavedConnection, work: (client: Client) => Promise<T>): Promise<T> {
  const old = sessions.get(c.id);
  const mine = old ?? connect(c);
  if (!old) {
    sessions.set(c.id, mine);
    mine.then((s) => (s.client.onclose = () => sessions.get(c.id) === mine && sessions.delete(c.id)), () => sessions.get(c.id) === mine && sessions.delete(c.id));
  }
  const session = await mine;
  if (session.idle) clearTimeout(session.idle);
  session.idle = null;
  session.calls++;
  try {
    return await work(session.client);
  } catch (e) {
    // The server forgot the session, so it did nothing: that is how it says to begin a new one.
    if (old && e instanceof SdkHttpError && e.status === 404) {
      drop(c.id, mine);
      return await using(c, work);
    }
    throw e;
  } finally {
    if (--session.calls === 0) session.idle = setTimeout(() => drop(c.id, mine), IDLE_MS);
  }
}

const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** What went wrong, for the user, and whether signing in would help. */
function troubleOf(c: SavedConnection, e: unknown): { state: ConnectionState; problem: string } {
  const status = e instanceof SdkHttpError ? e.status : undefined;
  if (e instanceof SignedOut || e instanceof UnauthorizedError || status === 401) {
    return c.auth === "oauth" ? { state: "sign-in", problem: "Sign in to use it." } : { state: "failed", problem: c.auth === "key" ? "It doesn't accept the key." : "It asks for a sign-in or a key." };
  }
  if (status === 403) return { state: "failed", problem: "It refuses access. The account or the key may not be allowed to use it." };
  if (status === 404 || status === 405) return { state: "failed", problem: "There is no MCP server at this address." };
  if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { state: "failed", problem: `The program ${c.command?.[0] ?? ""} was not found.` };
  return { state: "failed", problem: oneLine((e as Error)?.message || "It can't be reached.", 300) };
}

function savedTool(raw: { name: string; title?: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }): SavedConnectionTool {
  const schema = (raw.inputSchema ?? { type: "object" }) as Record<string, unknown>;
  return {
    name: raw.name,
    description: (raw.description ?? raw.title ?? "").slice(0, DESCRIPTION_CHARS),
    reads: raw.annotations?.readOnlyHint === true,
    schema: JSON.stringify(schema).length > SCHEMA_CHARS ? { type: "object", description: "Too long to show." } : schema,
  };
}

async function saw(id: string, state: ConnectionState, problem: string | null, tools?: SavedConnectionTool[]): Promise<void> {
  if (await op("connection.saw", [id, state, problem, tools])) void announceConnections();
}

const checking = new Map<string, Promise<SavedConnection | null>>();

/** Reach it and read its tools. What came of it is saved, never thrown. */
export function checkConnection(id: string): Promise<SavedConnection | null> {
  const open = checking.get(id);
  if (open) return open;
  const mine = (async () => {
    const c = await connections.get(id);
    if (!c) return null;
    if (c.auth === "oauth" && !keptOf(id).signIn) await saw(id, "sign-in", "Sign in to use it.");
    else {
      try {
        // Without a cursor the SDK reads every page.
        const { tools } = await using(c, (client) => client.listTools(undefined, { timeout: REACH_MS, cacheMode: "refresh" }));
        await saw(id, "ready", null, tools.slice(0, MAX_TOOLS).map(savedTool));
      } catch (e) {
        const { state, problem } = troubleOf(c, e);
        await saw(id, state, problem);
      }
    }
    return connections.get(id);
  })().finally(() => checking.delete(id));
  checking.set(id, mine);
  return mine;
}

export class CallFailed extends Error {}

/** Call one of its tools. Throws a {@link CallFailed} with words for the agent. */
export async function callConnection(c: SavedConnection, tool: string, args: Record<string, unknown>): Promise<{ content: unknown[]; structured?: unknown; isError: boolean }> {
  try {
    const got = await using(c, (client) => client.callTool({ name: tool, arguments: args }, { timeout: CALL_MS, resetTimeoutOnProgress: true, onprogress: () => {} }));
    return { content: got.content ?? [], structured: got.structuredContent, isError: got.isError === true };
  } catch (e) {
    if (e instanceof ProtocolError) throw new CallFailed(`the service answered: ${oneLine(e.message, 2_000)}`);
    const trouble = troubleOf(c, e);
    if (trouble.state === "sign-in") {
      await saw(c.id, trouble.state, trouble.problem);
      throw new CallFailed(`the user has to sign in to ${c.name} again, in the project's Setup`);
    }
    throw new CallFailed(`${trouble.problem.replace(/\.$/, "")}. Whether it was done is not known`);
  }
}

/** As the app gets them. */
export async function listConnections(): Promise<Connection[]> {
  const names = secretNames();
  return (await connections.list()).map((c) => ({ ...c, secrets: names.get(c.id) ?? [], tools: c.tools.map(({ name, description, reads }) => ({ name, description: description.slice(0, 300), reads })) }));
}
