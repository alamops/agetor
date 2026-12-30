/**
 * What is secret about the MCP servers the user connected (docs/architecture/connections.md#where-the-sign-ins-are): pasted
 * keys, variables and sign-ins, in one 0600 file in the data folder. No route gives them back, and no agent gets them.
 */
import { renameSync } from "node:fs";
import path from "node:path";
import type { AuthorizationServerMetadata, StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { type Connection, serverOf } from "../../shared/connections.ts";
import { registerLogSecret } from "../core-log.ts";
import type { SavedConnection } from "../db-core/connections.ts";
import { dataDir } from "../db-path.ts";
import { readTextNoFollow } from "../no-follow.ts";
import { writePrivateFile } from "../pipeline-mcp-registration.ts";

/** A sign-in in the browser, with all it takes to renew it. */
export interface SignIn {
  tokens: StoredOAuthTokens;
  client: StoredOAuthClientInformation;
  server: string;
  metadata?: AuthorizationServerMetadata;
  resource?: string;
}

export interface Kept {
  /** Whose it is (`serverOf`). It is never read for another one. */
  server?: string;
  /** Headers, or the variables of a program. */
  secrets?: Record<string, string>;
  clientSecret?: string;
  signIn?: SignIn;
}

const FILE = path.join(dataDir, "connections.json");
const MAX_BYTES = 8 * 1024 * 1024;

function readAll(): Record<string, Kept> {
  let text: string;
  try {
    text = readTextNoFollow(FILE, { maxBytes: MAX_BYTES });
  } catch (err) {
    // Any other failure must not end in a file that has lost the sign-ins.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  try {
    const all: unknown = JSON.parse(text);
    if (all !== null && typeof all === "object" && !Array.isArray(all)) return all as Record<string, Kept>;
  } catch {
    // Said below.
  }
  // Put aside, or nobody could sign in again.
  console.warn("[connections] the file with the sign-ins is damaged and was put aside");
  renameSync(FILE, `${FILE}.damaged`);
  return {};
}

function register(kept: Kept): void {
  for (const value of Object.values(kept.secrets ?? {})) {
    registerLogSecret(value);
    registerLogSecret(/^(?:Bearer|Basic) (.+)$/.exec(value)?.[1]);
  }
  for (const value of [kept.clientSecret, kept.signIn?.tokens.access_token, kept.signIn?.tokens.refresh_token, kept.signIn?.client.client_secret]) registerLogSecret(value);
}

/** What is kept for this server. Nothing, when the connection pointed somewhere else as it was given. */
export function keptOf(c: Pick<SavedConnection, "id" | "url" | "command">): Kept {
  const all = readAll();
  const kept = Object.hasOwn(all, c.id) ? all[c.id]! : {};
  register(kept);
  return kept.server === serverOf(c) ? kept : {};
}

/** What may be said of what is kept for each of them: that it is there. */
export function whatIsKept(): Map<string, Pick<Connection, "secrets" | "clientSecret">> {
  return new Map(Object.entries(readAll()).map(([id, k]) => [id, { secrets: Object.keys(k.secrets ?? {}), clientSecret: k.clientSecret !== undefined }]));
}

/** A key that is undefined is taken away, and all that was another server's. Reading and writing is one step, so two of them never lose one. */
export function keep(c: Pick<SavedConnection, "id" | "url" | "command">, change: Omit<Kept, "server">): void {
  register(change);
  const all = readAll();
  const server = serverOf(c);
  const before = Object.hasOwn(all, c.id) && all[c.id]!.server === server ? all[c.id] : {};
  all[c.id] = { ...before, ...change, server };
  writePrivateFile(FILE, JSON.stringify(all));
}

export function forget(id: string): void {
  const all = readAll();
  if (!Object.hasOwn(all, id)) return;
  delete all[id];
  writePrivateFile(FILE, JSON.stringify(all));
}
