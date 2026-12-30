/**
 * What is secret about the MCP servers the user connected (docs/architecture/connections.md#where-the-sign-ins-are): pasted
 * keys, variables and sign-ins, in one 0600 file in the data folder. No route gives them back, and no agent gets them.
 */
import { renameSync } from "node:fs";
import path from "node:path";
import type { AuthorizationServerMetadata, StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { registerLogSecret } from "../core-log.ts";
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

export function keptOf(id: string): Kept {
  const all = readAll();
  const kept = Object.hasOwn(all, id) ? all[id]! : {};
  register(kept);
  return kept;
}

/** The names of what is kept for each of them. */
export function secretNames(): Map<string, string[]> {
  return new Map(Object.entries(readAll()).map(([id, k]) => [id, Object.keys(k.secrets ?? {})]));
}

/** A key that is undefined is taken away. Reading and writing is one step, so two of them never lose one. */
export function keep(id: string, change: Kept): void {
  register(change);
  const all = readAll();
  all[id] = { ...(Object.hasOwn(all, id) ? all[id] : {}), ...change };
  writePrivateFile(FILE, JSON.stringify(all));
}

export function forget(id: string): void {
  const all = readAll();
  if (!Object.hasOwn(all, id)) return;
  delete all[id];
  writePrivateFile(FILE, JSON.stringify(all));
}
