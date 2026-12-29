/**
 * Where the relay and the push gateway are: a small signed file on the website names them, and nothing else does (no setting, no CLI
 * command, no address in the build). The format and its checks are `packages/remote-protocol/src/remote-config.ts`; the phone app reads the
 * same file. docs/architecture/remote-gateway.md, "The addresses".
 *
 * Development and the e2e suite name a local relay and gateway through `AGETOR_REMOTE_RELAY_URL` and `AGETOR_REMOTE_PUSH_URL`, honoured only
 * outside a release build and only under NODE_ENV=test or AGETOR_E2E_HARNESS_SEAMS=1 (`src/shared/build-flags.ts`).
 */
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fromHex, fromUtf8, utf8 } from "@agetor/remote-protocol/bytes";
import { REMOTE_CONFIG_MAX_BYTES, RemoteConfigError, readRemoteConfig, type RemoteConfig } from "@agetor/remote-protocol/remote-config";
import { RELEASE_BUILD, remoteSeamsAllowed } from "../../shared/build-flags.ts";
import { dataDir } from "../db-path.ts";
import { readTextNoFollow } from "../no-follow.ts";
import { ADDRESS_FILES } from "./address-keys.ts";

/** The website answers `agetor.dev` with a redirect, and redirects are never followed. */
const WEBSITE = "https://www.agetor.dev/.well-known/";

/** Ask again when the copy is older than this, … */
export const FRESH_MS = 24 * 3600_000;
/** … or when the relay can't be reached for this long, because it may have moved, … */
export const UNREACHED_MS = 2 * 60_000;
/** … but never more often than this. */
export const RETRY_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

export interface RemoteAddresses {
  relayUrl(): string | null;
  /** The push gateway's base URL, or null (then pushes are a no-op with a status note). */
  pushUrl(): string | null;
  /** The relay in use first, then the ones before it that a phone with an older file may still be on. */
  relays(): string[];
  /**
   * Ask the website for a newer file, when it is time to. `unreachedSince`: since when the relay can't be reached, or null. `force`: the
   * user is waiting for an address. When the relay is another one now, the caller who made it ask gets the move, and only that one. Never throws.
   */
  refresh(why: { unreachedSince: number | null; force?: boolean }): Promise<{ from: string; to: string } | null>;
}

export interface RemoteAddressesOptions {
  /** Where the last good file is kept. It is checked again when it is read back. */
  copyPath: string;
  url: string;
  publicKeys: readonly string[];
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  log?: (msg: string) => void;
}

interface Copy {
  config: RemoteConfig;
  /** When the website last answered with this file or with one that isn't newer. */
  askedAt: number;
}

export function createRemoteAddresses(o: RemoteAddressesOptions): RemoteAddresses {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string) => console.warn(m));
  const publicKeys = o.publicKeys.map(fromHex);
  let copy: Copy | null | undefined;
  let file = "";
  let triedAt: number | null = null;
  let asking: Promise<{ from: string; to: string } | null> | null = null;
  let lastProblem = "";

  function held(): Copy | null {
    if (copy !== undefined) return copy;
    copy = null;
    if (publicKeys.length === 0) return null;
    try {
      const kept = JSON.parse(readTextNoFollow(o.copyPath, { maxBytes: 4 * REMOTE_CONFIG_MAX_BYTES })) as { askedAt: number; file: string };
      copy = { config: readRemoteConfig(utf8(kept.file), { publicKeys }), askedAt: Number(kept.askedAt) || 0 };
      file = kept.file;
    } catch {
      // None yet, or not one that this build's keys signed: the website has it.
    }
    return copy;
  }

  function keep(next: Copy, text: string): void {
    copy = next;
    file = text;
    const tmp = `${o.copyPath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ askedAt: next.askedAt, file: text }), { flag: "wx", mode: 0o600 });
      renameSync(tmp, o.copyPath);
    } catch (e) {
      rmSync(tmp, { force: true });
      log(`[agetor] remote: the address file could not be saved: ${String(e)}`);
    }
  }

  /** Once a while a time in the future (the clock was set back) counts as long ago. */
  const within = (since: number, ms: number): boolean => now() >= since && now() - since < ms;

  function due(unreachedSince: number | null): boolean {
    if (triedAt !== null && within(triedAt, RETRY_MS)) return false;
    const have = held();
    return !have || !within(have.askedAt, FRESH_MS) || (unreachedSince !== null && now() - unreachedSince >= UNREACHED_MS);
  }

  async function ask(): Promise<{ from: string; to: string } | null> {
    triedAt = now();
    const before = held();
    try {
      const doFetch = o.fetch ?? fetch;
      const res = await doFetch(o.url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.status !== 200) throw new Error(`the website answered ${res.status}`);
      const bytes = await limited(res);
      const config = readRemoteConfig(bytes, { publicKeys });
      if (before && config.version <= before.config.version) {
        keep({ ...before, askedAt: now() }, file);
        if (config.version < before.config.version) throw new Error(`its version ${config.version} is older than ${before.config.version}`);
        lastProblem = "";
        return null;
      }
      keep({ config, askedAt: now() }, fromUtf8(bytes));
      lastProblem = "";
      if (before && before.config.relayUrl !== config.relayUrl) return { from: before.config.relayUrl, to: config.relayUrl };
    } catch (e) {
      const problem = e instanceof Error ? e.message : String(e);
      if (problem !== lastProblem) log(`[agetor] remote: the address file of the website was not used: ${problem}`);
      lastProblem = problem;
    }
    return null;
  }

  return {
    relayUrl: () => held()?.config.relayUrl ?? null,
    pushUrl: () => held()?.config.pushUrl ?? null,
    relays() {
      const c = held()?.config;
      if (!c) return [];
      return [...new Set([c.relayUrl, ...c.previous.filter((p) => p.until > now()).map((p) => p.relayUrl)])];
    },
    refresh({ unreachedSince, force }) {
      if (publicKeys.length === 0) return Promise.resolve(null);
      if (asking) return asking.then(() => null);
      if (!force && !due(unreachedSince)) return Promise.resolve(null);
      return (asking = ask().finally(() => void (asking = null)));
    },
  };
}

async function limited(res: Response): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > REMOTE_CONFIG_MAX_BYTES) throw new RemoteConfigError("size", "the file is over 8 KB");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

// ── this process's addresses ──────────────────────────────────────────────────────────────────────────────────────────

const LOOPBACK_WS = /^ws:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/.*)?$/;
const WSS = /^wss:\/\/[^\s/]+(?:\/.*)?$/;
const LOOPBACK_HTTP = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/.*)?$/;
const HTTPS = /^https:\/\/[^\s/]+(?:\/.*)?$/;

type Env = Record<string, string | undefined>;

/** The relay that a test named, null for an address it may not name, undefined when none did. */
function relayOverride(env: Env): string | null | undefined {
  // The seam guard is INLINE so a release bundle drops the branch (and its env var name) entirely.
  if (!(typeof __AGETOR_RELEASE_BUILD__ !== "undefined" && __AGETOR_RELEASE_BUILD__) && remoteSeamsAllowed(env) && env.AGETOR_REMOTE_RELAY_URL) {
    const v = env.AGETOR_REMOTE_RELAY_URL;
    return LOOPBACK_WS.test(v) || WSS.test(v) ? v : null;
  }
  return undefined;
}

function pushOverride(env: Env): string | null | undefined {
  if (!(typeof __AGETOR_RELEASE_BUILD__ !== "undefined" && __AGETOR_RELEASE_BUILD__) && remoteSeamsAllowed(env) && env.AGETOR_REMOTE_PUSH_URL) {
    const v = env.AGETOR_REMOTE_PUSH_URL;
    return LOOPBACK_HTTP.test(v) || HTTPS.test(v) ? v : null;
  }
  return undefined;
}

let signed: RemoteAddresses | null = null;
const NONE: RemoteAddresses = { relayUrl: () => null, pushUrl: () => null, relays: () => [], refresh: async () => null };

/** The addresses that this process uses. Where the test seams are allowed no website is ever asked. */
export function remoteAddresses(env: Env = process.env): RemoteAddresses {
  const { name, publicKeys } = ADDRESS_FILES[RELEASE_BUILD ? "production" : "staging"];
  const file = (): RemoteAddresses =>
    remoteSeamsAllowed(env) ? NONE : (signed ??= createRemoteAddresses({ copyPath: path.join(dataDir, name), url: WEBSITE + name, publicKeys }));
  const relay = (): string | null => {
    const named = relayOverride(env);
    return named === undefined ? file().relayUrl() : named;
  };
  return {
    relayUrl: relay,
    pushUrl() {
      const named = pushOverride(env);
      return named === undefined ? file().pushUrl() : named;
    },
    relays: () => (relayOverride(env) === undefined ? file().relays() : [relay()].filter((u) => u !== null)),
    refresh: (why) => file().refresh(why),
  };
}
