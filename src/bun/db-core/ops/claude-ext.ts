// The Claude extensions ops (docs/plans/claude-mcp-plugins-parity.md, 3.7, 3.12
// and 3.16, migrations 106 and 107).
//
// `claude_mcp_approvals` holds the user's answers about the servers of one
// `.mcp.json` file, one per definition they answered about (its fingerprint).
// Two worktrees of one repository share the file's key and may run different
// definitions of a server, so an answer about one definition never replaces an
// answer about another. Nothing here compares fingerprints: a row says what was
// answered, and `claude-ext/approvals.ts` picks the row of the definition the
// file holds now. Rows are never pruned (migration 107 says why).
// `claude_ext_seen_servers` holds which servers have connected on an account.
//
// Every op runs whole inside the database worker. `makeClaudeExtApi` is the typed
// facade `db.ts` (synchronous) and `db-async.ts` (Promises) expose.

import { defineOp, type OpDef } from "./define.ts";
import type { Wrapped } from "./queued-inputs.ts";

export interface ClaudeMcpApproval {
  /** The folder of the `.mcp.json`, in the form every worktree of its repository shares. */
  fileKey: string;
  serverName: string;
  /** Of the definition the user answered about. */
  fingerprint: string;
  decision: "approved" | "rejected";
  /** `agetor`: answered here. `terminal`: adopted from Claude's own record. */
  source: "agetor" | "terminal";
  decidedAt: number;
}

/** What `adoptTerminalApproval` records. The decision and the source are fixed. */
export type ClaudeTerminalApproval = Pick<ClaudeMcpApproval, "fileKey" | "serverName" | "fingerprint" | "decidedAt">;

export interface ClaudeSeenServer {
  /** The repository of the session that saw it connect, or "" outside any. */
  scopeKey: string;
  serverName: string;
  lastConnectedAt: number;
}

/** The server-managed preference holding an account's connector census (plan 3.8). `forgetHarness` deletes it. */
export function claudeExtCensusKey(harnessId: string): string {
  return `claudeExt:census:${harnessId}`;
}

/** The longest key or name kept (as `trust.ts`). */
const MAX_FIELD_LENGTH = 4096;

function isField(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH && !value.includes("\0");
}

function checkField(kind: string, value: unknown): string {
  if (!isField(value)) throw new Error(`claudeExt: ${kind} must be a non-empty string of at most ${MAX_FIELD_LENGTH} characters`);
  return value;
}

/** A scope key, where "" is a real value (no repository). */
function checkScopeKey(value: unknown): string {
  return value === "" ? "" : checkField("scopeKey", value);
}

function checkTime(kind: string, value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`claudeExt: ${kind} must be a time in milliseconds`);
  return value as number;
}

interface ApprovalDbRow {
  file_key: string;
  server_name: string;
  fingerprint: string;
  decision: ClaudeMcpApproval["decision"];
  source: ClaudeMcpApproval["source"];
  decided_at: number;
}

const APPROVAL_COLUMNS = `file_key, server_name, fingerprint, decision, source, decided_at`;

function toApproval(r: ApprovalDbRow): ClaudeMcpApproval {
  return {
    fileKey: r.file_key,
    serverName: r.server_name,
    fingerprint: r.fingerprint,
    decision: r.decision,
    source: r.source,
    decidedAt: r.decided_at,
  };
}

interface SeenDbRow {
  scope_key: string;
  server_name: string;
  last_connected_at: number;
}

export const claudeExtOps = {
  /** Every answer recorded for these files, by file, name and definition (the
   *  primary key's order). The keys travel as one JSON parameter, so their number
   *  never meets SQLite's placeholder limit. */
  "claudeExt.approvalsFor": defineOp({
    tx: false,
    run: ({ conn }, fileKeys: string[]): ClaudeMcpApproval[] => {
      const keys = [...new Set(fileKeys.filter(isField))];
      if (keys.length === 0) return [];
      return conn
        .query<ApprovalDbRow, [string]>(
          `SELECT ${APPROVAL_COLUMNS} FROM claude_mcp_approvals
            WHERE file_key IN (SELECT value FROM json_each(?))
            ORDER BY file_key, server_name, fingerprint`,
        )
        .all(JSON.stringify(keys))
        .map(toApproval);
    },
  }),

  /** Record the user's answer, replacing only an earlier answer about the same
   *  definition of that server in that file. */
  "claudeExt.setApproval": defineOp({
    tx: false,
    run: ({ conn }, row: ClaudeMcpApproval): void => {
      conn.run(
        `INSERT INTO claude_mcp_approvals (${APPROVAL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (file_key, server_name, fingerprint) DO UPDATE SET
           decision = excluded.decision, source = excluded.source, decided_at = excluded.decided_at`,
        [
          checkField("fileKey", row.fileKey),
          checkField("serverName", row.serverName),
          checkField("fingerprint", row.fingerprint),
          row.decision,
          row.source,
          checkTime("decidedAt", row.decidedAt),
        ],
      );
    },
  }),

  /**
   * Record an approval found in Claude's own record, only when there is no answer
   * at all for that file and name, about any definition. Claude's record holds a
   * name and no definition, so it cannot say whether it is about the definition a
   * person here answered about or another one: believing it next to any answer of
   * ours could approve a definition that person refused. The cost of not adopting
   * is one more question; the cost of a wrong adoption is a program started.
   *
   * Returns every answer for the file and name after the call, an earlier or
   * concurrent one included, so the caller reads the result and never assumes
   * its own row was written.
   */
  "claudeExt.adoptTerminalApproval": defineOp({
    tx: true,
    run: ({ conn }, row: ClaudeTerminalApproval): ClaudeMcpApproval[] => {
      const fileKey = checkField("fileKey", row.fileKey);
      const serverName = checkField("serverName", row.serverName);
      const fingerprint = checkField("fingerprint", row.fingerprint);
      const decidedAt = checkTime("decidedAt", row.decidedAt);
      // Not INSERT OR IGNORE: that would also swallow a failed CHECK or NOT NULL.
      // The op is a transaction, so the NOT EXISTS and the insert see one state.
      conn.run(
        `INSERT INTO claude_mcp_approvals (${APPROVAL_COLUMNS})
         SELECT ?, ?, ?, 'approved', 'terminal', ?
          WHERE NOT EXISTS (SELECT 1 FROM claude_mcp_approvals WHERE file_key = ? AND server_name = ?)`,
        [fileKey, serverName, fingerprint, decidedAt, fileKey, serverName],
      );
      const stored = conn
        .query<ApprovalDbRow, [string, string]>(
          `SELECT ${APPROVAL_COLUMNS} FROM claude_mcp_approvals WHERE file_key = ? AND server_name = ? ORDER BY fingerprint`,
        )
        .all(fileKey, serverName);
      if (stored.length === 0) throw new Error("claudeExt: the approval is missing right after its insert");
      return stored.map(toApproval);
    },
  }),

  /** The servers that have connected on an account: every scope, or only
   *  `scopeKey` ("" is the scope outside any repository, not "every scope"). */
  "claudeExt.seen": defineOp({
    tx: false,
    run: ({ conn }, harnessId: string, scopeKey?: string): ClaudeSeenServer[] => {
      const columns = `scope_key, server_name, last_connected_at`;
      const rows =
        scopeKey === undefined
          ? conn
              .query<SeenDbRow, [string]>(
                `SELECT ${columns} FROM claude_ext_seen_servers WHERE harness_id = ? ORDER BY scope_key, server_name`,
              )
              .all(harnessId)
          : conn
              .query<SeenDbRow, [string, string]>(
                `SELECT ${columns} FROM claude_ext_seen_servers WHERE harness_id = ? AND scope_key = ? ORDER BY server_name`,
              )
              .all(harnessId, scopeKey);
      return rows.map((r) => ({ scopeKey: r.scope_key, serverName: r.server_name, lastConnectedAt: r.last_connected_at }));
    },
  }),

  /** Record that `names` were connected at `at`. A read that arrives late never
   *  moves a time back. A name that cannot be stored is left out, so one odd name
   *  in a repository's file does not lose the others. */
  "claudeExt.markSeen": defineOp({
    tx: true,
    run: ({ conn }, harnessId: string, scopeKey: string, names: string[], at: number): void => {
      const harness = checkField("harnessId", harnessId);
      const scope = checkScopeKey(scopeKey);
      const time = checkTime("at", at);
      for (const name of new Set(names.filter(isField))) {
        conn.run(
          `INSERT INTO claude_ext_seen_servers (harness_id, scope_key, server_name, last_connected_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (harness_id, scope_key, server_name) DO UPDATE SET
             last_connected_at = MAX(last_connected_at, excluded.last_connected_at)`,
          [harness, scope, name, time],
        );
      }
    },
  }),

  /** Drop what is kept for a removed account: its seen servers and its census.
   *  Approvals stay, they belong to the file. Returns how many seen rows went. */
  "claudeExt.forgetHarness": defineOp({
    tx: true,
    run: ({ conn, modules }, harnessId: string): number => {
      const { changes } = conn.run(`DELETE FROM claude_ext_seen_servers WHERE harness_id = ?`, [harnessId]);
      modules.preferences.delete(claudeExtCensusKey(harnessId));
      return changes;
    },
  }),
};

type Ops = typeof claudeExtOps;
type OpName = keyof Ops;
type OpArgs<K extends OpName> = Ops[K] extends OpDef<infer A, unknown> ? A : never;
type OpResult<K extends OpName> = Ops[K] extends OpDef<never[], infer R> ? R : never;

/** How a facade runs one op of `claudeExtOps`. */
export type ClaudeExtCall<M extends "sync" | "async"> = <K extends OpName>(name: K, args: OpArgs<K>) => Wrapped<M, OpResult<K>>;

/** The typed surface callers use: `claudeExt.approvalsFor(keys)`, `claudeExt.markSeen(…)`. */
export function makeClaudeExtApi<M extends "sync" | "async">(call: ClaudeExtCall<M>) {
  return {
    approvalsFor: (fileKeys: string[]) => call("claudeExt.approvalsFor", [fileKeys]),
    setApproval: (row: ClaudeMcpApproval) => call("claudeExt.setApproval", [row]),
    adoptTerminalApproval: (row: ClaudeTerminalApproval) => call("claudeExt.adoptTerminalApproval", [row]),
    seen: (harnessId: string, scopeKey?: string) => call("claudeExt.seen", [harnessId, scopeKey]),
    markSeen: (harnessId: string, scopeKey: string, names: string[], at: number) =>
      call("claudeExt.markSeen", [harnessId, scopeKey, names, at]),
    forgetHarness: (harnessId: string) => call("claudeExt.forgetHarness", [harnessId]),
  };
}

export type ClaudeExtApi<M extends "sync" | "async"> = ReturnType<typeof makeClaudeExtApi<M>>;
