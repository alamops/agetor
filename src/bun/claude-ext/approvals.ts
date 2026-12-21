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
import { isRepository, type RepoLookup } from "../claude-trust.ts";
import { currentGitHelperAuthority } from "../core-spawn.ts";
import type { ClaudeMcpApproval, ClaudeTerminalApproval } from "../db-core/ops/claude-ext.ts";
import { taskDirRealpath } from "../task-dir-fs.ts";
import { strictReasonOf } from "./launch-hold.ts";
import { ExtError, type Approvals, type AskedRepo, type ClassifiedEntry, type ConfigRead, type ExtScope, type ExtSession, type ExtSessions } from "./types.ts";

/** Claude answers `setMcpServers` only when the server connected or 30 s have passed (F29). */
const CONNECT_TIMEOUT_MS = 45_000;
/** The longest name the approval table keeps. */
const NAME_MAX_CHARS = 4096;
/** Answers waiting for a session's turn to end, over all tasks. An approval that is dropped waits for "Apply now" instead. */
const MAX_ASKS = 200;
/** Folders whose last read is kept for `recentMs`. */
const MAX_RECENT_READS = 64;
/** How long what git answered about a folder serves the further reads of one decision (`AskedRepo`). */
const ASKED_MS = 5_000;
/** The server-managed preference holding them. */
const ASKS_KEY = "claudeExt:asks";
/**
 * Before the real path of a folder whose `.git` is broken. No other key starts so: a repository's key and a plain folder's are
 * absolute paths. An answer given while it is broken is never taken for one about the repository, and the other way round.
 * Never for a git that could not say (`RepoLookup`): the answer would be kept under a key nothing looks under again.
 */
const OWN_FOLDER_KEY = "folder:";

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
    /** Every answer for the file and name after the call. */
    adoptTerminalApproval(row: ClaudeTerminalApproval): Promise<ClaudeMcpApproval[]>;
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
}

/**
 * An entry with the fingerprints of its file's server the user rejected, whichever definition the file holds now: another
 * worktree of the repository may run one of them. `also`: the second key of its file (`FileKey`).
 */
type Judged = ClassifiedEntry & { refused: readonly string[]; also?: string };
type Chain = Judged[] | "unknown";

/**
 * What a folder's file is named in the approvals. `also`: for a folder whose `.git` names nothing now, the key it had while git
 * named its repository. Answers are looked up under both. An approval is written under `key` alone, for the folder may have been
 * replaced; a rejection under both, or the server would start again on an older approval once git names the repository.
 */
interface FileKey {
  key: string;
  also?: string;
}

/* ── Pure rules ─────────────────────────────────────────────────────────── */

export function mcpFingerprint(entry: unknown): string {
  return createHash("sha256").update(canonicalMcpDefinition(entry)).digest("hex");
}

/**
 * The table of §3.7, first match, over every answer on record for the file and name: each is about one definition. `adopt`:
 * Claude's own record approves it and Agetor has no answer at all yet. An answer about another definition beats that record,
 * which holds a name only and would approve whatever the file says today.
 */
export function classify(rows: readonly Pick<ClaudeMcpApproval, "decision" | "fingerprint">[], fingerprint: string, own: Decision | null): State | "adopt" {
  const exact = rows.find((r) => r.fingerprint === fingerprint);
  if (exact) return exact.decision;
  if (rows.length > 0) return "pending-changed";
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
  // The host masked its own with the rules of the build it was started by, so both are masked with today's.
  const [runs, file] = [redactMcpConfig(row.config), redactMcpConfig(entry)];
  const part = (c: Record<string, unknown>, key: string): string => canonicalMcpDefinition(c[key] ?? (key === "args" ? [] : null));
  return ["command", "args", "url"].some((key) => part(runs, key) !== part(file, key));
}

function withParents(folder: string): string[] {
  const out = [folder];
  for (let parent = path.dirname(folder); parent !== out[out.length - 1]; parent = path.dirname(parent)) out.push(parent);
  return out;
}

/**
 * Its file's key is not known, so neither is any answer: git could not say which repository the folder belongs to, or the file
 * was written while it was asked about the others.
 */
export const unjudged = (chain: readonly ClassifiedEntry[]): boolean => chain.some((e) => e.fileKey === null);

export const NO_REPOSITORY = "git could not say which repository this folder belongs to, so Agetor cannot tell which of its servers you approved.";
const UNREADABLE = "A .mcp.json in this folder or one above it could not be read, so Agetor cannot tell which of its servers you approved.";

/* ── The module ─────────────────────────────────────────────────────────── */

/** An answer the user gave in a live session, kept until that session has caught up, also over a core restart. */
interface Ask {
  task: string;
  name: string;
  fingerprint: string;
  /** A definition of before may run in the session, also where its status row cannot show the difference. */
  reconnect: boolean;
  /** The user rejected the server in this session: its live copy goes, whichever definition it runs. */
  rejected?: true;
}

export function makeApprovals(deps: ApprovalsDeps): Approvals {
  const io: FolderIo = { taskDirRealpath, ...deps.io };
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

  /** `fresh`: git was asked just now. An answer used again is about the folder as it was then. */
  async function repositoryOf(cwd: string, taskId: string | undefined, asked: AskedRepo): Promise<{ repo: RepoLookup; fresh: boolean }> {
    const age = asked.at === undefined ? -1 : now() - asked.at;
    if (asked.repo !== undefined && age >= 0 && age < ASKED_MS) return { repo: asked.repo, fresh: false };
    asked.repo = await deps.config.resolveRepoRoots(cwd, { known: true, evenBroken: true, taskId });
    asked.at = now();
    return { repo: asked.repo, fresh: true };
  }

  /**
   * The key of each folder's file. A folder of the repository is named after its main checkout, so an answer follows the
   * repository into every task; any other goes by its real path, and one whose `.git` is broken by `OWN_FOLDER_KEY` and its real
   * path. Null: not known, so nothing can be decided on. `named`: the folders whose servers Claude's own record of approvals, which
   * holds names only, may be believed for. The record is this repository's (or, outside one, this folder's): of a file above it,
   * which other repositories read too, it cannot say which server of the name was approved, and an answer kept there would count
   * in all of them.
   */
  async function fileKeys(cwd: string, folders: readonly string[], taskId: string | undefined, asked: AskedRepo): Promise<{ keys: Map<string, FileKey | null>; main: string | null; named: ReadonlySet<string> }> {
    const { repo, fresh } = await repositoryOf(cwd, taskId, asked);
    // Taken for "not in a repository", a failure of git would lose the user's rejections and bind their approvals to the wrong file.
    if (repo === "unknown") return { keys: new Map(folders.map((f) => [f, null])), main: null, named: new Set() };
    const roots = isRepository(repo) ? repo : null;
    // Of a `.git` that names no repository this folder is a checkout of, Claude's record cannot say for which repository it
    // holds a name, so it is not believed. Nor of a repository git named before and not now, be it seconds ago in this decision:
    // the folder may have been replaced, and a name approved for the one is then another server in the other. An answer about
    // the exact definition still counts, and what the first read of a decision took over is one.
    const believed = fresh && (roots === null ? repo === "outside" : roots.recalled === undefined);
    const broken = repo === "broken" || roots?.recalled === "broken";
    const pathInRepo = (folder: string): string | null => {
      const below = roots ? path.relative(roots.top, folder) : "..";
      return roots && below !== ".." && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below) ? path.join(roots.main, below) : null;
    };
    const named = new Set(believed ? folders.filter((f) => (roots ? pathInRepo(f) !== null : path.relative(cwd, f) === "")) : []);
    const keys = await Promise.all(
      folders.map(async (folder): Promise<[string, FileKey | null]> => {
        const inRepo = pathInRepo(folder);
        if (inRepo !== null && !broken) return [folder, { key: inRepo }];
        const real = await io.taskDirRealpath(folder);
        if (real === null) return [folder, null];
        return [folder, broken ? { key: OWN_FOLDER_KEY + real, ...(roots ? { also: inRepo ?? real } : {}) } : { key: real }];
      }),
    );
    return { keys: new Map(keys), main: roots?.main ?? null, named };
  }

  /** The servers of the folder's files, as they are now. */
  async function readEntries(cwd: string): Promise<Pick<Judged, "folder" | "name" | "entry" | "fingerprint">[] | "unknown"> {
    const files = await deps.config.readProjectMcpChain(cwd);
    if (files === "unknown") return "unknown";
    const found = files.flatMap((f) => Object.entries(f.servers).map(([name, entry]) => ({ folder: f.folder, name, entry, fingerprint: mcpFingerprint(entry) })));
    // It can be neither held by name nor answered about, so its file counts as one Agetor cannot read.
    return found.some((e) => !usableName(e.name)) ? "unknown" : found;
  }

  /**
   * The files are read twice. The first read says what git and the records are asked about, which takes a while; what is decided
   * on is the second, after every wait, or a server written into a file meanwhile would start with nobody having seen it. What
   * only the second read finds was asked about nowhere, so it is never approved here.
   */
  async function judge(cwd: string, harness: Harness, taskId?: string, asked: AskedRepo = {}): Promise<Chain> {
    const found = await readEntries(cwd);
    if (found === "unknown") return "unknown";
    if (found.length === 0) return [];

    const { keys, main, named } = await fileKeys(cwd, [...new Set(found.map((e) => e.folder))], taskId, asked);
    const rowKey = (fileKey: string, name: string): string => JSON.stringify([fileKey, name]);
    const known = [...new Set([...keys.values()].flatMap((k) => (k === null ? [] : k.also === undefined ? [k.key] : [k.key, k.also])))];
    /** Every answer of a key and name, one per definition answered about. */
    const rows = new Map<string, ClaudeMcpApproval[]>();
    for (const r of known.length > 0 ? await deps.store.approvalsFor(known) : []) {
      const key = rowKey(r.fileKey, r.serverName);
      rows.set(key, [...(rows.get(key) ?? []), r]);
    }
    /** The same for a file. Of two about one definition, under its two keys, the last one given counts, and a rejection before an approval. */
    const rowsOf = (e: { folder: string; name: string }): ClaudeMcpApproval[] => {
      const of = keys.get(e.folder);
      const under = (key: string | undefined) => (key === undefined ? [] : (rows.get(rowKey(key, e.name)) ?? []));
      const last = new Map<string, ClaudeMcpApproval>();
      for (const r of [...under(of?.key), ...under(of?.also)]) {
        const other = last.get(r.fingerprint);
        if (!other || r.decidedAt > other.decidedAt || (r.decidedAt === other.decidedAt && r.decision === "rejected")) last.set(r.fingerprint, r);
      }
      return [...last.values()];
    };
    // Claude's record is asked for only where Agetor has no answer. `enableAllProjectMcpServers` in the user's own settings is
    // left out on purpose: it approves servers nobody has looked at, so those are asked about once.
    const own = found.some((e) => keys.get(e.folder) && rowsOf(e).length === 0)
      ? await deps.config.readClaudeOwnApprovals(harness, { main, cwd })
      : { approved: new Set<string>(), rejected: new Set<string>() };
    const ownDecision = ({ folder, name }: { folder: string; name: string }): Decision | null =>
      own.rejected.has(name) ? "rejected" : named.has(folder) && own.approved.has(name) ? "approved" : null;

    for (const e of found) {
      const fileKey = keys.get(e.folder)?.key;
      if (fileKey === undefined || classify(rowsOf(e), e.fingerprint, ownDecision(e)) !== "adopt") continue;
      // What stands may be another caller's answer, about this definition or another.
      rows.set(rowKey(fileKey, e.name), await deps.store.adoptTerminalApproval({ fileKey, serverName: e.name, fingerprint: e.fingerprint, decidedAt: now() }).finally(dropReads));
    }

    const last = await readEntries(cwd);
    if (last === "unknown") return "unknown";
    // Nothing below waits.
    return last.map((e): Judged => {
      const answers = rowsOf(e);
      const state = classify(answers, e.fingerprint, ownDecision(e));
      const of = keys.get(e.folder);
      return { ...e, fileKey: of?.key ?? null, also: of?.also, state: state === "adopt" ? "pending-new" : state, refused: answers.filter((r) => r.decision === "rejected").map((r) => r.fingerprint) };
    });
  }

  interface Read {
    chain: Promise<Chain>;
    /** Null while it is under way. */
    endedAt: number | null;
  }
  const reads = new Map<string, Read>();
  /** Per Git authority: what git answered the app about a folder on an external volume answers no other caller. */
  const readKey = (cwd: string, harness: Harness): string => JSON.stringify([harness.id, cwd, currentGitHelperAuthority()]);
  /** After an answer was written: a read that began before it does not know it. */
  const dropReads = (): void => reads.clear();

  /** Reads the chain now, and keeps the result for a caller that takes a recent one. Nothing is kept of one that could not tell. */
  async function readChain(cwd: string, harness: Harness, taskId?: string, asked?: AskedRepo): Promise<Chain> {
    const key = readKey(cwd, harness);
    const read: Read = { chain: judge(cwd, harness, taskId, asked), endedAt: null };
    reads.delete(key);
    reads.set(key, read);
    if (reads.size > MAX_RECENT_READS) reads.delete(reads.keys().next().value!);
    let chain: Chain = "unknown";
    try {
      return (chain = await read.chain);
    } finally {
      read.endedAt = now();
      if ((chain === "unknown" || unjudged(chain)) && reads.get(key) === read) reads.delete(key);
    }
  }

  function recentChain(cwd: string, harness: Harness, recentMs: number, taskId?: string): Promise<Chain> {
    const read = reads.get(readKey(cwd, harness));
    const age = read === undefined ? Infinity : read.endedAt === null ? 0 : now() - read.endedAt;
    return read !== undefined && age >= 0 && age < recentMs ? read.chain : readChain(cwd, harness, taskId);
  }

  async function chainOf(s: ExtSession): Promise<Chain> {
    const harness = await deps.getHarness(s.harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return readChain(s.cwd, harness, s.taskId);
  }

  /* ── approvals a live session still has to catch up with ── */

  async function readAsks(): Promise<Ask[]> {
    const text = await deps.preferences.get(ASKS_KEY);
    try {
      const list: unknown = JSON.parse(text ?? "[]");
      return Array.isArray(list)
        ? list.filter((a): a is Ask => isObj(a) && typeof a.task === "string" && typeof a.name === "string" && typeof a.fingerprint === "string" && (a.rejected === undefined || a.rejected === true))
        : [];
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

  /** What a running session holds now. */
  const holdOf = (caps: CapabilitiesResult): string[] => caps.hold ?? caps.launch.disabledMcpjsonServers;

  /** What the session says of itself. Asked before the files are read (`chainOf`): they may change while it answers. */
  const askSession = (s: ExtSession) => Promise.all([s.call<CapabilitiesResult>("capabilities"), s.call<ClaudeExtOpResult<"status">>("status")]);

  /**
   * Sends the hold when the session has another one. Needed before anything is started by name: a name still held from before
   * its approval answers "Server not found", and one that is not held yet would start the file's unapproved copy.
   */
  async function ensureHold(s: ExtSession, caps: CapabilitiesResult, list: string[]): Promise<void> {
    if (deps.holdSwitchedOff() || sameNames(list, holdOf(caps))) return;
    await s.call("hold", { disabledMcpjsonServers: list });
  }

  /** Whether `name` may be started in this session now, after sending the hold that goes with it. */
  async function mayStart(s: ExtSession, name: string): Promise<true | string> {
    const [caps, rows] = await askSession(s);
    const chain = await chainOf(s);
    // Not even for a server that is the user's own: which definition the name gives cannot be told.
    if (chain === "unknown") return UNREADABLE;
    const noKeys = unjudged(chain);
    if (chain.some((e) => e.name === name && e.state !== "approved")) {
      // The user's own server of that name runs while the project's is held, and the hold keeps it that way.
      const row = rows.find((r) => r.name === name);
      const usersOwn = row?.scope === "user" || row?.scope === "local";
      const held = !deps.holdSwitchedOff() && (!noKeys || holdOf(caps).includes(name));
      if (!usersOwn || !held) return noKeys ? `${NO_REPOSITORY} Try again.` : `The definition of "${name}" in this repository's .mcp.json is not approved. Look at it and approve it first.`;
    }
    // Which of the files' servers are approved is not known then, and a hold that names them all would switch those off. What the
    // session holds already stays held, and the name is in none of the files or among those.
    if (!noKeys) await ensureHold(s, caps, holdList(chain, caps.dynamic.map((d) => d.name)));
    return true;
  }

  /* ── reconcile ── */

  /**
   * Compares what should run with what the host says runs, and sends the difference. Nothing is remembered between two calls
   * but the asks. `only`: the answer just given, whose server alone is looked at; the others approved meanwhile keep waiting
   * for "Apply now". The host sends Claude its whole set of live servers each time (F6), and that set is what runs now plus or
   * minus this one.
   */
  async function reconcile(s: ExtSession, userAsked: boolean, only?: Ask): Promise<{ waiting: string[] }> {
    const sessions = deps.sessions();
    if (sessions.turnOpen(s)) return { waiting: [] };
    const live = s.kind === "live" && s.taskId !== undefined;
    const stored = live ? (await readAsks()).filter((a) => a.task === s.taskId) : [];
    const [caps, rows] = await askSession(s);
    const chain = await chainOf(s);
    // A file that cannot be read, or one of a repository git could not name, says nothing about what runs already, and every
    // answer still to be carried out is kept for the next time.
    if (chain === "unknown" || unjudged(chain)) return { waiting: [] };
    const asks = only === undefined ? stored : live ? stored.filter((a) => a.name === only.name) : [only];
    const ours = (name: string): boolean => only === undefined || name === only.name;
    const askOf = (e: Judged): Ask | undefined => asks.find((a) => a.rejected !== true && a.name === e.name && a.fingerprint === e.fingerprint);
    /** The answer the ask was about still stands in the files read. */
    const holds = (a: Ask): boolean =>
      chain.some((e) => e.name === a.name && e.fingerprint === a.fingerprint && e.state === (a.rejected === true ? "rejected" : "approved"));
    const atOnce = userAsked || !sessions.hasConversation(s);

    const dynamic = new Map(caps.dynamic.map((d) => [d.name, d.fingerprint]));
    const statusOf = new Map(rows.map((r) => [r.name, r]));
    const failures: unknown[] = [];
    /** Asks that could not be carried out now: kept for the next time. */
    const left = new Set<Ask>();
    const waiting: string[] = [];
    /** One change, in steps. The turn is asked about before each: one that has opened meanwhile stops them all; a failure stops only its own. */
    const send = async (steps: (() => Promise<unknown>)[]): Promise<boolean> => {
      try {
        for (const step of steps) {
          if (sessions.turnOpen(s)) return false;
          await step();
        }
        return true;
      } catch (err) {
        failures.push(err);
        return false;
      }
    };

    for (const [name, runs] of [...dynamic]) {
      if (!ours(name)) continue;
      const entries = chain.filter((e) => e.name === name);
      // Taken away only when the definition it runs is a rejected one, its name left the files, or the user rejected it in this
      // session. A definition that changed since, or that another worktree of the repository was answered about, leaves the
      // copy that runs alone: that one is approved.
      const away = entries.length === 0 || entries.some((e) => e.refused.includes(runs)) || asks.some((a) => a.rejected === true && a.name === name && holds(a));
      if (!away) continue;
      if (await send([() => s.call("dynamic-remove", { name })])) dynamic.delete(name);
    }

    for (const e of chain) {
      if (!ours(e.name) || caps.launch.strict || e.state !== "approved" || !connectsLive(chain, e)) continue;
      const ask = askOf(e);
      const row = statusOf.get(e.name);
      let change: (() => Promise<unknown>)[] | null = null;
      if (row?.scope === "project") {
        // Claude loaded it. One it was told to hold at launch cannot be reconnected on this session (F5), and neither can one
        // that is switched off: switching it on starts what the file says by then.
        if (row.status !== "disabled" && (ask?.reconnect || runsAnother(row, e.entry)) && !caps.launch.disabledMcpjsonServers.includes(e.name)) {
          change = [
            () => ensureHold(s, caps, holdList(chain, dynamic.keys())),
            () => s.call("reconnect", { name: e.name }, { timeoutMs: CONNECT_TIMEOUT_MS }).catch((err: unknown) => {
              // Sent, whether the new definition connected, did not, or has yet to: its status row tells the next time.
              // Taken for a failure, a slow server would be started again at every idle.
              if (!(err instanceof ExtError && (err.code === "ext-claude-failed" || err.code === "ext-not-confirmed"))) throw err;
            }),
          ];
        }
      } else if (row === undefined || row.scope === "user" || dynamic.has(e.name)) {
        // Any other scope (`local`, managed, a pipeline step's own) comes before the project's for Claude too.
        if (row === undefined || dynamic.get(e.name) !== e.fingerprint) {
          const args = { name: e.name, definition: e.entry as McpServerDefinition, fingerprint: e.fingerprint };
          change = [async () => {
            await s.call("dynamic-add", args, { timeoutMs: CONNECT_TIMEOUT_MS });
            dynamic.set(e.name, e.fingerprint);
          }];
        }
      }
      if (change === null) continue;
      if ((atOnce || ask) && (await send(change))) continue;
      waiting.push(JSON.stringify([e.name, e.fingerprint]));
      if (ask) left.add(ask);
    }

    // An approval only when it is in the chain read above: it may have been written since, and its turn is the next. A
    // rejection once its live copy is gone, or when it no longer stands.
    const done = new Set(asks.filter((a) => (a.rejected === true ? !holds(a) || !dynamic.has(a.name) : !left.has(a) && holds(a))).map((a) => JSON.stringify(a)));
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
    const ask: Ask = decision === "approved"
      ? { task: task ?? "", name: a.name, fingerprint: a.fingerprint, reconnect: entry.state === "pending-changed" || entry.state === "rejected" }
      : { task: task ?? "", name: a.name, fingerprint: a.fingerprint, reconnect: false, rejected: true };
    if (task !== undefined) {
      // Before the answer, so a core that ends in between still knows which session to carry it out in.
      await editAsks((list) => [...list.filter((x) => x.task !== task || x.name !== a.name), ask]);
    }
    const row = { serverName: a.name, fingerprint: a.fingerprint, decision, source: "agetor" as const, decidedAt: now() };
    // The repository's first: it counts for the folder too, so a core that ends in between has lost nothing.
    for (const fileKey of decision === "rejected" && entry.also !== undefined ? [entry.also, entry.fileKey] : [entry.fileKey]) {
      await deps.store.setApproval({ ...row, fileKey }).finally(dropReads);
    }
    try {
      await inTurn(keyOf(s), () => reconcile(s, true, ask));
    } catch (err) {
      // The answer stands, and the session catches up at its next idle or the next launch does: it may have ended, be busy,
      // or be from an older build.
      if (!(err instanceof ExtError)) throw err;
    }
  }

  return {
    forgetRecent: dropReads,

    async chainFor(cwd, harness, o) {
      const chain = await (o?.recentMs === undefined ? readChain(cwd, harness, o?.taskId, o?.asked) : recentChain(cwd, harness, o.recentMs, o.taskId));
      return chain === "unknown" ? chain : chain.map(({ refused: _refused, also: _also, ...e }) => e);
    },
    approve: (scope, a) => answer(scope, a, "approved"),
    reject: (scope, a) => answer(scope, a, "rejected"),
    reconcileSession: (s, o) => inTurn(keyOf(s), () => reconcile(s, o.userAsked)),

    guardSession: (s) => inTurn(keyOf(s), async () => {
      if (deps.holdSwitchedOff()) return;
      const caps = await s.call<CapabilitiesResult>("capabilities");
      const chain = await chainOf(s);
      if (chain === "unknown") throw new ExtError("ext-not-trusted", `${UNREADABLE} Nothing was reloaded.`);
      if (unjudged(chain)) throw new ExtError("ext-not-trusted", `${NO_REPOSITORY} Nothing was reloaded; try again.`);
      if (caps.launch.strict) {
        throw new ExtError("ext-not-trusted", strictReasonOf(caps.launch) === null
          // Nothing Agetor did, and a restart would start it the same way.
          ? "This account's own arguments start Claude without project servers, so a reload cannot load them."
          : "This session was started with no MCP servers. Use \"Restart session\" to load them.");
      }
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
