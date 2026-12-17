/**
 * Which servers of a repository's `.mcp.json` the user approved, and keeping a running session to that answer
 * (docs/plans/claude-mcp-plugins-parity.md §3.7, as changed by E2, E4 and E5 of §11.2).
 *
 * An approval is a file, a server's name and the fingerprint of the whole definition the user saw. Everything else (a new
 * server, a changed one, a file or a repository that could not be read) is not approved. It protects against a repository
 * starting programs by itself, not against an agent, which can already run commands as the user.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import {
  canonicalMcpDefinition,
  redactMcpConfig,
  type CapabilitiesResult,
  type ClaudeExtOpResult,
  type McpServerDefinition,
  type McpStatusRow,
  type PendingServer,
} from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { lookupChild } from "../claude-trust.ts";
import type { ClaudeMcpApproval, ClaudeTerminalApproval } from "../db-core/ops/claude-ext.ts";
import { taskDirLexists, taskDirRealpath } from "../task-dir-fs.ts";
import { ExtError, type Approvals, type ClassifiedEntry, type ConfigRead, type ExtScope, type ExtSession, type ExtSessions } from "./types.ts";

/** Claude answers `setMcpServers` only when the server connected or 30 s have passed (F29). */
const CONNECT_TIMEOUT_MS = 45_000;
/** The longest name the approval table keeps. */
const NAME_MAX_CHARS = 4096;
/** Approvals waiting for a session's turn to end, over all tasks. One that is dropped waits for "Apply now" instead. */
const MAX_ASKS = 200;
/** Folders whose last read is kept for `recentMs`. */
const MAX_RECENT_READS = 64;
/** The server-managed preference holding them. */
const ASKS_KEY = "claudeExt:asks";

type Decision = ClaudeMcpApproval["decision"];
type State = ClassifiedEntry["state"];

export interface ApprovalsDeps {
  config: Pick<ConfigRead, "readProjectMcpChain" | "resolveRepoRoots" | "readClaudeOwnApprovals">;
  /** A getter, because a child session needs a launch hold, which needs this module. */
  sessions(): Pick<ExtSessions, "get" | "turnOpen" | "hasConversation">;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `claudeExt` of `db-async.ts`. */
  store: {
    approvalsFor(fileKeys: string[]): Promise<ClaudeMcpApproval[]>;
    setApproval(row: ClaudeMcpApproval): Promise<void>;
    adoptTerminalApproval(row: ClaudeTerminalApproval): Promise<ClaudeMcpApproval>;
  };
  /** `preferences` of `db-async.ts`. */
  preferences: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<unknown> };
  /** `launch-hold.ts`. */
  holdSwitchedOff(): boolean;
  now?: () => number;
  /** Tests only. */
  io?: Partial<FolderIo>;
}

interface FolderIo {
  taskDirRealpath: typeof taskDirRealpath;
  taskDirLexists: typeof taskDirLexists;
  lookupChild: typeof lookupChild;
}

/** An entry with the answer on record for it, whatever definition that was about. */
type Judged = ClassifiedEntry & { decision: Decision | null };
type Chain = Judged[] | "unknown";

/* ── Pure rules ─────────────────────────────────────────────────────────── */

export function mcpFingerprint(entry: unknown): string {
  return createHash("sha256").update(canonicalMcpDefinition(entry)).digest("hex");
}

/**
 * The table of §3.7, first match. `adopt`: Claude's own record approves it and Agetor has no answer yet. A change of the
 * definition beats that record, which holds a name only and would approve whatever the file says today.
 */
export function classify(row: Pick<ClaudeMcpApproval, "decision" | "fingerprint"> | undefined, fingerprint: string, own: Decision | null): State | "adopt" {
  if (row) return row.fingerprint === fingerprint ? row.decision : "pending-changed";
  if (own === "rejected") return "rejected";
  return own === "approved" ? "adopt" : "pending-new";
}

/** Every name with an entry that is not approved. Claude holds by name, so one unapproved definition holds them all. */
export function heldNames(chain: readonly ClassifiedEntry[]): string[] {
  return [...new Set(chain.filter((e) => e.state !== "approved").map((e) => e.name))];
}

/** A definition Claude takes as it is. It lists no row for another one, which would then look as if it had still to be sent. */
function isDefinition(entry: unknown): entry is McpServerDefinition {
  if (!isObj(entry)) return false;
  const type = entry.type ?? "stdio";
  if (type === "stdio") return typeof entry.command === "string" && entry.command !== "";
  return (type === "http" || type === "sse" || type === "ws") && typeof entry.url === "string" && URL.canParse(entry.url);
}

/** Whether an approved entry can join a running session: one file defines it, and no `${…}` Claude would leave as text (F29). */
export function connectsLive(chain: readonly ClassifiedEntry[], e: ClassifiedEntry): boolean {
  return isDefinition(e.entry) && chain.filter((x) => x.name === e.name).length === 1 && !canonicalMcpDefinition(e.entry).includes("${");
}

/** The entries the user has not answered about, as the overview and a launch show them. */
export function pendingServers(chain: readonly ClassifiedEntry[]): PendingServer[] {
  return chain.flatMap((e) =>
    e.state === "pending-new" || e.state === "pending-changed"
      ? [{ name: e.name, folder: e.folder, entry: e.entry, fingerprint: e.fingerprint, state: e.state === "pending-new" ? ("new" as const) : ("changed" as const), liveConnect: connectsLive(chain, e) }]
      : []);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A name that can be held, stored and shown. */
const usableName = (name: unknown): name is string => typeof name === "string" && name !== "" && name.length <= NAME_MAX_CHARS && !name.includes("\0");

const sameNames = (a: readonly string[], b: readonly string[]): boolean => {
  const [x, y] = [new Set(a), new Set(b)];
  return x.size === y.size && [...x].every((n) => y.has(n));
};

/**
 * Whether a loaded server runs another definition than the file's. Only what a status row shows is compared: a changed header
 * or environment value is not visible there.
 */
function runsAnother(row: McpStatusRow, entry: unknown): boolean {
  if (!row.config) return false;
  const [runs, file] = [row.config, redactMcpConfig(entry)];
  const part = (c: Record<string, unknown>, key: string): string => canonicalMcpDefinition(c[key] ?? (key === "args" ? [] : null));
  return ["command", "args", "url"].some((key) => part(runs, key) !== part(file, key));
}

function withParents(folder: string): string[] {
  const out = [folder];
  for (let parent = path.dirname(folder); parent !== out[out.length - 1]; parent = path.dirname(parent)) out.push(parent);
  return out;
}

const UNREADABLE = "A .mcp.json in this folder or one above it could not be read, so Agetor cannot tell which of its servers you approved.";

/* ── The module ─────────────────────────────────────────────────────────── */

/** An approval the user gave in a live session, kept until that session has caught up, also over a core restart. */
interface Ask {
  task: string;
  name: string;
  fingerprint: string;
  /** A definition of before may run in the session, also where its status row cannot show the difference. */
  reconnect: boolean;
}

export function makeApprovals(deps: ApprovalsDeps): Approvals {
  const io: FolderIo = { taskDirRealpath, taskDirLexists, lookupChild, ...deps.io };
  const now = deps.now ?? Date.now;

  /* ── one at a time ── */

  const tails = new Map<unknown, Promise<unknown>>();
  /** Runs `fn` after what `key` already runs. Everything below that changes a session is in its turn: each hold replaces the one before. */
  function inTurn<T>(key: unknown, fn: () => Promise<T>): Promise<T> {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {}).finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    tails.set(key, tail);
    return run;
  }
  const keyOf = (s: ExtSession): unknown => (s.kind === "live" && s.taskId !== undefined ? s.taskId : s);

  /* ── the chain ── */

  /**
   * The key of each folder's file. A folder of the repository is named after its main checkout, so an answer follows the
   * repository into every task; any other goes by its real path. Null: not known, so nothing can be decided on.
   * `named`: Claude's own record, which holds names only, may be believed.
   */
  async function fileKeys(cwd: string, folders: readonly string[]): Promise<{ keys: Map<string, string | null>; main: string | null; named: boolean }> {
    const roots = await deps.config.resolveRepoRoots(cwd);
    let named = true;
    if (roots === null) {
      // "Not in a repository" and "git could not say" look the same. A failure taken for the first would lose the user's
      // rejections and bind their approvals to the wrong file.
      const real = await io.taskDirRealpath(cwd);
      const marks = real === null ? [null] : await Promise.all(withParents(real).map((dir) => io.taskDirLexists(path.join(dir, ".git"))));
      if (!marks.every((m) => m === false)) {
        // git answers, and this is no worktree of the repository it names: a submodule, or a `.git` that points elsewhere.
        if ((await io.lookupChild(["git", "rev-parse", "--show-toplevel"], cwd)) === null) {
          return { keys: new Map(folders.map((f) => [f, null])), main: null, named: false };
        }
        named = false;
      }
    }
    const keys = await Promise.all(
      folders.map(async (folder): Promise<[string, string | null]> => {
        if (roots) {
          const below = path.relative(roots.top, folder);
          if (below !== ".." && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below)) return [folder, path.join(roots.main, below)];
        }
        return [folder, await io.taskDirRealpath(folder)];
      }),
    );
    return { keys: new Map(keys), main: roots?.main ?? null, named };
  }

  async function judge(cwd: string, harness: Harness): Promise<Chain> {
    const files = await deps.config.readProjectMcpChain(cwd);
    if (files === "unknown") return "unknown";
    const found = files.flatMap((f) => Object.entries(f.servers).map(([name, entry]) => ({ folder: f.folder, name, entry, fingerprint: mcpFingerprint(entry) })));
    if (found.length === 0) return [];
    // It can be neither held by name nor answered about, so its file counts as one Agetor cannot read.
    if (found.some((e) => !usableName(e.name))) return "unknown";

    const { keys, main, named } = await fileKeys(cwd, [...new Set(found.map((e) => e.folder))]);
    const rowKey = (fileKey: string, name: string): string => JSON.stringify([fileKey, name]);
    const known = [...new Set([...keys.values()].filter((k): k is string => k !== null))];
    const rows = new Map((known.length > 0 ? await deps.store.approvalsFor(known) : []).map((r) => [rowKey(r.fileKey, r.serverName), r]));
    const rowOf = (e: { folder: string; name: string }): ClaudeMcpApproval | undefined => {
      const key = keys.get(e.folder);
      return key ? rows.get(rowKey(key, e.name)) : undefined;
    };
    // Claude's record is asked for only where Agetor has no answer. `enableAllProjectMcpServers` in the user's own settings is
    // left out on purpose: it approves servers nobody has looked at, so those are asked about once.
    const own = found.some((e) => keys.get(e.folder) && !rowOf(e))
      ? await deps.config.readClaudeOwnApprovals(harness, { main, cwd })
      : { approved: new Set<string>(), rejected: new Set<string>() };
    const ownDecision = (name: string): Decision | null => (own.rejected.has(name) ? "rejected" : named && own.approved.has(name) ? "approved" : null);

    const out: Judged[] = [];
    for (const e of found) {
      const fileKey = keys.get(e.folder) ?? null;
      if (fileKey === null) {
        out.push({ ...e, fileKey, state: "pending-new", decision: null });
        continue;
      }
      let row = rowOf(e);
      let state = classify(row, e.fingerprint, ownDecision(e.name));
      if (state === "adopt") {
        // The row that stands may be another caller's, with another answer or definition.
        row = await deps.store.adoptTerminalApproval({ fileKey, serverName: e.name, fingerprint: e.fingerprint, decidedAt: now() }).finally(dropReads);
        rows.set(rowKey(fileKey, e.name), row);
        state = classify(row, e.fingerprint, null) as State;
      }
      out.push({ ...e, fileKey, state, decision: row?.decision ?? null });
    }
    return out;
  }

  interface Read {
    chain: Promise<Chain>;
    /** Null while it is under way. */
    endedAt: number | null;
  }
  const reads = new Map<string, Read>();
  const readKey = (cwd: string, harness: Harness): string => JSON.stringify([harness.id, cwd]);
  /** After an answer was written: a read that began before it does not know it. */
  const dropReads = (): void => reads.clear();

  /** Reads the chain now, and keeps the result for a caller that takes a recent one. A failure or an unreadable file is not kept. */
  async function readChain(cwd: string, harness: Harness): Promise<Chain> {
    const key = readKey(cwd, harness);
    const read: Read = { chain: judge(cwd, harness), endedAt: null };
    reads.delete(key);
    reads.set(key, read);
    if (reads.size > MAX_RECENT_READS) reads.delete(reads.keys().next().value!);
    let chain: Chain = "unknown";
    try {
      return (chain = await read.chain);
    } finally {
      read.endedAt = now();
      if (chain === "unknown" && reads.get(key) === read) reads.delete(key);
    }
  }

  function recentChain(cwd: string, harness: Harness, recentMs: number): Promise<Chain> {
    const read = reads.get(readKey(cwd, harness));
    const age = read === undefined ? Infinity : read.endedAt === null ? 0 : now() - read.endedAt;
    return read !== undefined && age >= 0 && age < recentMs ? read.chain : readChain(cwd, harness);
  }

  async function chainOf(s: ExtSession): Promise<Chain> {
    const harness = await deps.getHarness(s.harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return readChain(s.cwd, harness);
  }

  /* ── approvals a live session still has to catch up with ── */

  async function readAsks(): Promise<Ask[]> {
    const text = await deps.preferences.get(ASKS_KEY);
    try {
      const list: unknown = JSON.parse(text ?? "[]");
      return Array.isArray(list) ? list.filter((a): a is Ask => isObj(a) && typeof a.task === "string" && typeof a.name === "string" && typeof a.fingerprint === "string") : [];
    } catch {
      return [];
    }
  }
  const editAsks = (edit: (list: Ask[]) => Ask[]): Promise<void> =>
    inTurn(ASKS_KEY, async () => {
      const before = await readAsks();
      const after = edit(before).slice(-MAX_ASKS);
      if (JSON.stringify(after) !== JSON.stringify(before)) await deps.preferences.set(ASKS_KEY, JSON.stringify(after));
    });

  /* ── the hold of a running session ── */

  /** What a running session must hold. Each call replaces Claude's list, so it is always the whole of it: the live copies too, or a reload would start the file's. */
  const holdList = (chain: Judged[], dynamic: Iterable<string>): string[] => [...new Set([...heldNames(chain), ...dynamic])];

  /**
   * Sends the hold when the session has another one. Needed before anything is started by name: a name still held from before
   * its approval answers "Server not found", and one that is not held yet would start the file's unapproved copy.
   */
  async function ensureHold(s: ExtSession, caps: CapabilitiesResult, list: string[]): Promise<void> {
    if (deps.holdSwitchedOff() || sameNames(list, caps.hold ?? caps.launch.disabledMcpjsonServers)) return;
    await s.call("hold", { disabledMcpjsonServers: list });
  }

  /** Whether `name` may be started in this session now, after sending the hold that goes with it. */
  async function mayStart(s: ExtSession, name: string): Promise<true | string> {
    const chain = await chainOf(s);
    // Not even for a server that is the user's own: which definition the name gives cannot be told.
    if (chain === "unknown") return UNREADABLE;
    const caps = await s.call<CapabilitiesResult>("capabilities");
    if (chain.some((e) => e.name === name && e.state !== "approved")) {
      // The user's own server of that name runs while the project's is held, and the hold keeps it that way.
      const row = (await s.call<ClaudeExtOpResult<"status">>("status")).find((r) => r.name === name);
      const usersOwn = row?.scope === "user" || row?.scope === "local";
      if (!usersOwn || deps.holdSwitchedOff()) return `The definition of "${name}" in this repository's .mcp.json is not approved. Look at it and approve it first.`;
    }
    await ensureHold(s, caps, holdList(chain, caps.dynamic.map((d) => d.name)));
    return true;
  }

  /* ── reconcile ── */

  /** Compares what should run with what the host says runs, and sends the difference. Nothing is remembered between two calls but the asks. */
  async function reconcile(s: ExtSession, userAsked: boolean): Promise<{ waiting: string[] }> {
    const sessions = deps.sessions();
    if (sessions.turnOpen(s)) return { waiting: [] };
    const [caps, rows, chain] = await Promise.all([s.call<CapabilitiesResult>("capabilities"), s.call<ClaudeExtOpResult<"status">>("status"), chainOf(s)]);
    // A file that cannot be read says nothing about what runs already.
    if (chain === "unknown") return { waiting: [] };
    const asks = s.kind === "live" && s.taskId !== undefined ? (await readAsks()).filter((a) => a.task === s.taskId) : [];
    const askOf = (e: Judged): Ask | undefined => asks.find((a) => a.name === e.name && a.fingerprint === e.fingerprint);
    const atOnce = userAsked || !sessions.hasConversation(s);

    const dynamic = new Map(caps.dynamic.map((d) => [d.name, d.fingerprint]));
    const statusOf = new Map(rows.map((r) => [r.name, r]));
    const failures: unknown[] = [];
    /** Asks that could not be carried out now: kept for the next time. */
    const left = new Set<Ask>();
    const waiting: string[] = [];
    /** One change. A turn that has opened meanwhile stops them all; a failure stops only its own. */
    const send = async (change: () => Promise<unknown>): Promise<boolean> => {
      if (sessions.turnOpen(s)) return false;
      try {
        await change();
        return true;
      } catch (err) {
        failures.push(err);
        return false;
      }
    };

    for (const name of [...dynamic.keys()]) {
      const entries = chain.filter((e) => e.name === name);
      // A changed entry is left alone: the copy that runs is the approved one.
      if (entries.length > 0 && !entries.some((e) => e.decision === "rejected")) continue;
      if (await send(() => s.call("dynamic-remove", { name }))) dynamic.delete(name);
    }

    for (const e of chain) {
      if (caps.launch.strict || e.state !== "approved" || !connectsLive(chain, e)) continue;
      const ask = askOf(e);
      const row = statusOf.get(e.name);
      let change: (() => Promise<unknown>) | null = null;
      if (row?.scope === "project") {
        // Claude loaded it. One it was told to hold at launch cannot be reconnected on this session (F5), and neither can one
        // that is switched off: switching it on starts what the file says by then.
        if (row.status !== "disabled" && (ask?.reconnect || runsAnother(row, e.entry)) && !caps.launch.disabledMcpjsonServers.includes(e.name)) {
          change = async () => {
            await ensureHold(s, caps, holdList(chain, dynamic.keys()));
            await s.call("reconnect", { name: e.name }, { timeoutMs: CONNECT_TIMEOUT_MS }).catch((err: unknown) => {
              // Sent, whether the new definition connected, did not, or has yet to: its status row tells the next time.
              // Taken for a failure, a slow server would be started again at every idle.
              if (!(err instanceof ExtError && (err.code === "ext-claude-failed" || err.code === "ext-not-confirmed"))) throw err;
            });
          };
        }
      } else if (row === undefined || row.scope === "user" || dynamic.has(e.name)) {
        // Any other scope (`local`, managed, a pipeline step's own) comes before the project's for Claude too.
        if (row === undefined || dynamic.get(e.name) !== e.fingerprint) {
          const args = { name: e.name, definition: e.entry as McpServerDefinition, fingerprint: e.fingerprint };
          change = async () => {
            await s.call("dynamic-add", args, { timeoutMs: CONNECT_TIMEOUT_MS });
            dynamic.set(e.name, e.fingerprint);
          };
        }
      }
      if (change === null) continue;
      if ((atOnce || ask) && (await send(change))) continue;
      waiting.push(JSON.stringify([e.name, e.fingerprint]));
      if (ask) left.add(ask);
    }

    // Only one whose approval is in the chain read above: it may have been written since, and its turn is the next.
    const approved = (a: Ask): boolean => chain.some((e) => e.state === "approved" && e.name === a.name && e.fingerprint === a.fingerprint);
    const done = new Set(asks.filter((a) => !left.has(a) && approved(a)).map((a) => JSON.stringify(a)));
    if (done.size > 0) {
      await editAsks((list) => list.filter((a) => !done.has(JSON.stringify(a))));
    }
    if (failures.length > 0) throw failures[0];
    return { waiting };
  }

  /* ── approve and reject ── */

  async function answer(scope: ExtScope, a: { name: string; folder: string; fingerprint: string }, decision: Decision): Promise<void> {
    if (!usableName(a.name)) throw new ExtError("invalid", "This server has no name that can be kept");
    const s = await deps.sessions().get(scope);
    const chain = await chainOf(s);
    if (chain === "unknown") throw new ExtError("ext-not-trusted", UNREADABLE);
    const entry = chain.find((e) => e.name === a.name && e.folder === a.folder);
    if (!entry) throw new ExtError("not-found", `No .mcp.json in that folder defines "${a.name}" any more`);
    if (entry.fingerprint !== a.fingerprint) throw new ExtError("ext-changed", `The definition of "${a.name}" has changed since you saw it. Look at it again.`);
    if (entry.fileKey === null) throw new ExtError("ext-not-trusted", "git could not say which repository this folder belongs to, so your answer has nothing to be kept under. Try again.");

    const task = s.kind === "live" ? s.taskId : undefined;
    if (task !== undefined) {
      // Before the answer, so a core that ends in between still knows which session to connect it in.
      const old = entry.state === "pending-changed" || entry.state === "rejected";
      const ask: Ask = { task, name: a.name, fingerprint: a.fingerprint, reconnect: old };
      await editAsks((list) => [...list.filter((x) => x.task !== task || x.name !== a.name), ...(decision === "approved" ? [ask] : [])]);
    }
    await deps.store.setApproval({ fileKey: entry.fileKey, serverName: a.name, fingerprint: a.fingerprint, decision, source: "agetor", decidedAt: now() }).finally(dropReads);
    try {
      await inTurn(keyOf(s), () => reconcile(s, true));
    } catch (err) {
      // The answer stands, and the session catches up at its next idle or the next launch does: it may have ended, be busy,
      // or be from an older build.
      if (!(err instanceof ExtError)) throw err;
    }
  }

  return {
    forgetRecent: dropReads,

    async chainFor(cwd, harness, o) {
      const chain = await (o?.recentMs === undefined ? readChain(cwd, harness) : recentChain(cwd, harness, o.recentMs));
      return chain === "unknown" ? chain : chain.map(({ decision: _decision, ...e }) => e);
    },
    approve: (scope, a) => answer(scope, a, "approved"),
    reject: (scope, a) => answer(scope, a, "rejected"),
    reconcileSession: (s, o) => inTurn(keyOf(s), () => reconcile(s, o.userAsked)),

    guardSession: (s) => inTurn(keyOf(s), async () => {
      if (deps.holdSwitchedOff()) return;
      const [caps, chain] = await Promise.all([s.call<CapabilitiesResult>("capabilities"), chainOf(s)]);
      if (chain === "unknown") throw new ExtError("ext-not-trusted", `${UNREADABLE} Nothing was reloaded.`);
      if (caps.launch.strict) throw new ExtError("ext-not-trusted", "This session was started with no MCP servers. Use \"Restart session\" to load them.");
      await s.call("hold", { disabledMcpjsonServers: holdList(chain, caps.dynamic.map((d) => d.name)) });
    }),

    guardedReconnect: (s, name) => inTurn(keyOf(s), async () => {
      const may = await mayStart(s, name);
      if (may !== true) throw new ExtError(may === UNREADABLE ? "ext-not-trusted" : "ext-changed", may);
      await s.call("reconnect", { name }, { timeoutMs: CONNECT_TIMEOUT_MS });
    }),

    mayEnable: (s, name) => inTurn(keyOf(s), async () => (await mayStart(s, name)) === true),
  };
}
