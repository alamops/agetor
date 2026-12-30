/**
 * Agetor as the client of the MCP servers the user connected (docs/architecture/connections.md): it reaches one, reads
 * its tools and calls them. One session for each server, whoever uses it, which ends when nobody has for a while.
 */
import {
  Client, type JSONRPCMessage, type JsonSchemaValidator, ProtocolError, SdkHttpError, StreamableHTTPClientTransport, type Transport, type TransportSendOptions, UnauthorizedError,
} from "@modelcontextprotocol/client";
import type { Connection, ConnectionState } from "../../shared/connections.ts";
import { connections, op } from "../db-async.ts";
import type { SavedConnection, SavedConnectionTool } from "../db-core/connections.ts";
import { announceConnections } from "../orchestrator.ts";
import { keptOf, whatIsKept } from "./secrets.ts";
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
}
interface Opened {
  /** What it was opened for: a call for the connection as it is now never goes over the session of what it was. */
  as: string;
  transport: Transport;
  session: Promise<Session>;
}

const sessions = new Map<string, Opened>();

/** Says that an answer will not come. The SDK waits for it until the call is over in any case. */
const BROKEN = "the connection broke before the answer came";

/** The SDK's transport, which says nothing to the one who waits when the stream with the answer ends without one. */
class AddressTransport extends StreamableHTTPClientTransport {
  override send(message: JSONRPCMessage | JSONRPCMessage[], options?: TransportSendOptions): Promise<void> {
    const id = !Array.isArray(message) && "method" in message && "id" in message ? message.id : undefined;
    if (id === undefined) return super.send(message, options);
    // For an answer that was there the client knows no such request any more, and leaves it.
    const onRequestStreamEnd = () => {
      options?.onRequestStreamEnd?.();
      this.onmessage?.({ jsonrpc: "2.0", id, error: { code: -32000, message: BROKEN } });
    };
    return super.send(message, { ...options, onRequestStreamEnd });
  }
}

const bearerOf = (init: RequestInit | undefined): string | undefined => /^Bearer (.+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1];

function transportOf(c: SavedConnection): Transport {
  const { secrets = {} } = keptOf(c);
  if (c.command) return new ProgramTransport(c.command, secrets);
  /** The token each refused request was sent with: another one may have been renewed meanwhile. */
  const refused = new WeakMap<Response, string | undefined>();
  return new AddressTransport(new URL(c.url!), {
    // Without Bun's own limit of some minutes: the limits here are the ones that hold.
    fetch: async (url, init) => {
      const res = await fetch(url, { ...init, timeout: false } as RequestInit);
      if (res.status === 401) refused.set(res, bearerOf(init));
      return res;
    },
    ...(c.auth === "oauth"
      ? {
          authProvider: {
            token: () => Promise.resolve(keptOf(c).signIn?.tokens.access_token),
            onUnauthorized: ({ response }) => renew(c, refused.get(response)),
          },
        }
      : { requestInit: { headers: secrets } }),
  });
}

async function connect(c: SavedConnection, transport: Transport): Promise<Session> {
  const client = new Client(
    { name: "Agetor", version: "2" },
    {
      // Its tools come from anybody: a schema that can't be compiled must not make them useless, and the agent reads the answer itself.
      jsonSchemaValidator: { getValidator: <T>(): JsonSchemaValidator<T> => (input) => ({ valid: true, data: input as T, errorMessage: undefined }) },
      versionNegotiation: { mode: c.url ? "auto" : "legacy" },
      logger: {},
    },
  );
  try {
    await client.connect(transport, { timeout: REACH_MS });
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
  return { client, calls: 0, idle: null };
}

/** End a session, also one that is still being opened. */
async function drop(id: string, which: Opened): Promise<void> {
  if (sessions.get(id) === which) sessions.delete(id);
  const closing = which.transport.close().catch(() => {});
  const session = await which.session.catch(() => null);
  if (session?.idle) clearTimeout(session.idle);
  await session?.client.close().catch(() => {});
  await closing;
}

/** How often a connection was changed. What was found out about it before that no longer counts. */
const changes = new Map<string, number>();

/** It was changed or removed: end its session, and forget the look at it that is under way. */
export function closeConnection(id: string): void {
  changes.set(id, (changes.get(id) ?? 0) + 1);
  checking.delete(id);
  const session = sessions.get(id);
  if (session) void drop(id, session);
}

/** Agetor ends. A program would go on without it. */
export async function closeConnections(): Promise<void> {
  await Promise.all([...sessions].map(([id, session]) => drop(id, session)));
}

async function using<T>(c: SavedConnection, work: (client: Client) => Promise<T>): Promise<T> {
  const as = JSON.stringify([c.url, c.command, c.auth, c.clientId]);
  let mine = sessions.get(c.id);
  if (mine && mine.as !== as) {
    void drop(c.id, mine);
    mine = undefined;
  }
  const old = mine !== undefined;
  if (!mine) {
    const transport = transportOf(c);
    const opened: Opened = { as, transport, session: connect(c, transport) };
    mine = opened;
    sessions.set(c.id, opened);
    const gone = () => sessions.get(c.id) === opened && sessions.delete(c.id);
    opened.session.then((s) => (s.client.onclose = gone), gone);
  }
  const at = mine;
  const session = await at.session;
  if (session.idle) clearTimeout(session.idle);
  session.idle = null;
  session.calls++;
  try {
    return await work(session.client);
  } catch (e) {
    // The server forgot the session, so it did nothing: that is how it says to begin a new one.
    if (old && e instanceof SdkHttpError && e.status === 404) {
      void drop(c.id, at);
      return await using(c, work);
    }
    throw e;
  } finally {
    if (--session.calls === 0) session.idle = setTimeout(() => void drop(c.id, at), IDLE_MS);
  }
}

const oneLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};

/** What went wrong, for the user, and whether signing in would help. */
function troubleOf(c: SavedConnection, e: unknown): { state: ConnectionState; problem: string | null } {
  const status = e instanceof SdkHttpError ? e.status : undefined;
  if (e instanceof SignedOut || e instanceof UnauthorizedError || status === 401) {
    return c.auth === "oauth" ? { state: "sign-in", problem: null } : { state: "failed", problem: c.auth === "key" ? "It doesn't accept the key." : "It asks for a sign-in or a key." };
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

const checking = new Map<string, Promise<SavedConnection | null>>();

/** Reach it and read its tools. What came of it is saved, never thrown. Null: there is no such connection. */
export function checkConnection(id: string): Promise<SavedConnection | null> {
  const open = checking.get(id);
  if (open) return open;
  const change = changes.get(id) ?? 0;
  const saw = async (state: ConnectionState, problem: string | null, tools?: SavedConnectionTool[]): Promise<void> => {
    if ((changes.get(id) ?? 0) === change && (await op("connection.saw", [id, state, problem, tools]))) void announceConnections();
  };
  const look = async (): Promise<SavedConnection | null> => {
    const c = await connections.get(id);
    if (!c) return null;
    try {
      if (c.auth === "oauth" && !keptOf(c).signIn) await saw("sign-in", null);
      else {
        // Without a cursor the SDK reads every page.
        const { tools } = await using(c, (client) => client.listTools(undefined, { timeout: REACH_MS, cacheMode: "refresh" }));
        await saw("ready", null, tools.slice(0, MAX_TOOLS).map(savedTool));
      }
    } catch (e) {
      const { state, problem } = troubleOf(c, e);
      await saw(state, problem);
    }
    return connections.get(id);
  };
  const mine = look()
    .catch((e: unknown) => {
      console.warn("[connections] a look at an MCP server failed:", e);
      return null;
    })
    .finally(() => checking.get(id) === mine && checking.delete(id));
  checking.set(id, mine);
  return mine;
}

/** The message is Agetor's, for the agent. `words` are the server's own, for whoever hands them on to mark as such. */
export class CallFailed extends Error {
  constructor(message: string, readonly words: string | null = null) {
    super(message);
  }
}

/** Call one of its tools. Throws a {@link CallFailed} with words for the agent. */
export async function callConnection(c: SavedConnection, tool: string, args: Record<string, unknown>): Promise<{ content: unknown[]; structured?: unknown; isError: boolean }> {
  try {
    const got = await using(c, (client) => client.callTool({ name: tool, arguments: args }, { timeout: CALL_MS, resetTimeoutOnProgress: true, onprogress: () => {} }));
    return { content: got.content ?? [], structured: got.structuredContent, isError: got.isError === true };
  } catch (e) {
    if (e instanceof ProtocolError && !e.message.includes(BROKEN)) throw new CallFailed(`${c.name} refused it`, e.message.slice(0, 4_000));
    const { state, problem } = troubleOf(c, e);
    if (state === "sign-in") {
      if (await op("connection.saw", [c.id, state, problem])) void announceConnections();
      throw new CallFailed(`Not done: the user has to sign in to ${c.name} again, in the project's Setup`);
    }
    console.warn(`[connections] a call of ${c.name} failed:`, e);
    throw new CallFailed(`The connection to ${c.name} failed, and whether it was done is not known`);
  }
}

/** As the app gets them. */
export async function listConnections(): Promise<Connection[]> {
  const kept = whatIsKept();
  return (await connections.list()).map((c) => ({ ...c, secrets: [], clientSecret: false, ...kept.get(c.id), tools: c.tools.map(({ name, description, reads }) => ({ name, description: description.slice(0, 300), reads })) }));
}
