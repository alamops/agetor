// The trusted-repositories ops (docs/plans/agent-host-claude-sdk.md, 7.3,
// migration 102). `trusted_repositories` holds the paths where the user already
// allowed Claude to run, plus the ones migration 102 filled from the tasks that
// already ran Claude. Paths are stored exactly as given: the real-path
// normalisation (a worktree resolves to its main checkout, a symlink to its
// target) belongs to `claude-trust.ts`, which looks a path up under every form
// it knows and adds the normalised one with `add`. Nothing here treats an
// unknown path as trusted.
//
// Every op runs whole inside the database worker. `makeTrustApi` is the typed
// facade `db.ts` (synchronous) and `db-async.ts` (Promises) expose.

import path from "node:path";
import { defineOp, type OpDef } from "./define.ts";
import type { Wrapped } from "./queued-inputs.ts";

export interface TrustedRepository {
  path: string;
  /** How it got here: `migration`, or what the writer of `add` passed. */
  source: string;
  createdAt: number;
}

/** The longest path or source kept (a path longer than any filesystem allows
 *  is a bug in the caller, not something to store). */
const MAX_FIELD_LENGTH = 4096;

function checkField(kind: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_FIELD_LENGTH || value.includes("\0")) {
    throw new Error(`trust: ${kind} must be a non-empty string of at most ${MAX_FIELD_LENGTH} characters`);
  }
  return value;
}

/** A path `add` accepts: absolute, no `..` segment, no trailing separator
 *  (except a filesystem root). Anything else is a caller bug, and trusting it
 *  would grant a folder the user never saw. */
function checkTrustPath(value: unknown): string {
  const p = checkField("path", value);
  if (!path.isAbsolute(p)) throw new Error("trust: path must be absolute");
  if (p.split(/[\\/]/).includes("..")) throw new Error("trust: path must not contain '..' segments");
  if (/[\\/]$/.test(p) && path.parse(p).root !== p) throw new Error("trust: path must not end with a separator");
  return p;
}

/** A lookup key: any non-empty string within bounds. A malformed one is just
 *  never trusted; a lookup never throws on it. */
function lookupKey(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH && !value.includes("\0") ? value : null;
}

export const trustOps = {
  /** Every trusted path, oldest first. */
  "trust.list": defineOp({
    tx: false,
    run: ({ conn }): TrustedRepository[] =>
      conn
        .query<{ path: string; source: string; created_at: number }, []>(
          `SELECT path, source, created_at FROM trusted_repositories ORDER BY created_at, path`,
        )
        .all()
        .map((r) => ({ path: r.path, source: r.source, createdAt: r.created_at })),
  }),

  /** Whether this exact path is trusted. A malformed path is not. */
  "trust.has": defineOp({
    tx: false,
    run: ({ conn }, p: string): boolean => {
      const key = lookupKey(p);
      if (key === null) return false;
      // `!= null`: a driver that answers "no row" with undefined must not read as a hit.
      return conn.query<{ n: number }, [string]>(`SELECT 1 AS n FROM trusted_repositories WHERE path = ?`).get(key) != null;
    },
  }),

  /** The paths of `paths` that are not trusted, in the order given, each once:
   *  one hop for the "several repositories, some new" card. A malformed path
   *  counts as missing. */
  "trust.missing": defineOp({
    tx: false,
    run: ({ conn }, paths: string[]): string[] => {
      const has = conn.query<{ n: number }, [string]>(`SELECT 1 AS n FROM trusted_repositories WHERE path = ?`);
      const seen = new Set<string>();
      const missing: string[] = [];
      for (const p of paths) {
        const key = lookupKey(p);
        const name = key ?? String(p);
        if (seen.has(name)) continue;
        seen.add(name);
        if (key === null || !has.get(key)) missing.push(name);
      }
      return missing;
    },
  }),

  /** The paths of `paths` that a migration row (`source = 'migration'`) trusts, in the order given, each once. Only
   *  such a row holds a path "as a task held it" (not normalised), so only it may vouch for a folder by that stored
   *  form; a row the user's answer or a run wrote holds a real path and vouches for that path alone. */
  "trust.migrated": defineOp({
    tx: false,
    run: ({ conn }, paths: string[]): string[] => {
      const row = conn.query<{ n: number }, [string]>(`SELECT 1 AS n FROM trusted_repositories WHERE path = ? AND source = 'migration'`);
      const seen = new Set<string>();
      const out: string[] = [];
      for (const p of paths) {
        const key = lookupKey(p);
        if (key === null || seen.has(key)) continue;
        seen.add(key);
        if (row.get(key)) out.push(key);
      }
      return out;
    },
  }),

  /**
   * Trust `paths`, recording `source`. A path already trusted keeps its row
   * (its first source and time). A path must be absolute, with no `..` segment
   * and no trailing separator. One invalid path rejects the whole call and
   * adds nothing. Returns the paths that were new.
   */
  "trust.add": defineOp({
    tx: true,
    run: ({ conn }, paths: string[], source: string): string[] => {
      const src = checkField("source", source);
      const checked = [...new Set(paths.map((p) => checkTrustPath(p)))];
      const added: string[] = [];
      const now = Date.now();
      for (const path of checked) {
        const { changes } = conn.run(
          `INSERT OR IGNORE INTO trusted_repositories (path, source, created_at) VALUES (?, ?, ?)`,
          [path, src, now],
        );
        if (changes > 0) added.push(path);
      }
      return added;
    },
  }),
};

type Ops = typeof trustOps;
type OpName = keyof Ops;
type OpArgs<K extends OpName> = Ops[K] extends OpDef<infer A, unknown> ? A : never;
type OpResult<K extends OpName> = Ops[K] extends OpDef<never[], infer R> ? R : never;

/** How a facade runs one op of `trustOps`. */
export type TrustCall<M extends "sync" | "async"> = <K extends OpName>(name: K, args: OpArgs<K>) => Wrapped<M, OpResult<K>>;

/** The typed surface callers use: `trust.list()`, `trust.add(paths, source)`, `trust.has(path)`. */
export function makeTrustApi<M extends "sync" | "async">(call: TrustCall<M>) {
  return {
    list: () => call("trust.list", []),
    has: (path: string) => call("trust.has", [path]),
    missing: (paths: string[]) => call("trust.missing", [paths]),
    migrated: (paths: string[]) => call("trust.migrated", [paths]),
    add: (paths: string[], source: string) => call("trust.add", [paths, source]),
  };
}

export type TrustApi<M extends "sync" | "async"> = ReturnType<typeof makeTrustApi<M>>;
