/**
 * The old entry of an MCP server while an edit replaces it (docs/architecture/claude-extensions.md). Claude refuses a name that
 * exists (F31), so an edit removes the entry and then stores the new one; a core that stops in between would lose the server.
 * Before the remove, the whole old entry is written to a file of its own in the data folder, and the file goes once the new
 * entry or the old one is stored again. The next start puts back every entry whose name is still missing.
 *
 * The files hold what `.claude.json` or `.mcp.json` held, secrets included: 0600 in a 0700 folder, read no-follow, and never
 * logged or shown. A file that is not exactly one of ours is never acted on.
 *
 * The old entry is kept as it was stored, whatever Claude took then: what is put back is exactly that, so recovery checks only
 * the envelope (account, scope, folder, name, writer) and never what Agetor's own paste parser would accept. An entry too big for
 * a file is refused before anything is removed. A file whose folder is gone, whose account Agetor no longer has, or whose name a
 * later remove or edit decided, goes. Of several files of one server only the newest counts: each was written while the one
 * before it was stored.
 *
 * Whose server a file is follows where Claude keeps it: a user's server is the account's; a local one the account's for the
 * repository, whichever of its worktrees the edit ran in (Claude files it under the main checkout, F13); a repository's own
 * (`.mcp.json`) the folder's, whichever account's edit left it.
 *
 * Each `claude` command an edit starts is written into its file before it is waited for, and the file says when one is about to
 * start before it does. The command is a plain child of the core and can outlive it, so the next start acts on a file only once
 * none of them can still run: it waits for one that runs, then ends it through `endVerified`, and leaves the file for a later
 * start when it cannot tell. One that was about to start when the core stopped is not known by any pid: the start waits as long
 * as it would for a known one, counted from when it was about to start.
 *
 * What a put back of a repository's server writes goes into whatever branch the folder has checked out at that start, which may
 * not be the one the edit ran on: the file does not record the branch.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, unlinkSync, type Stats } from "node:fs";
import path from "node:path";
import { mcpSecretValues, type ExtConfigScope } from "../../shared/claude-ext.ts";
import { isValidMcpServerName } from "../../shared/claude-ext-parse.ts";
import type { Harness } from "../../shared/types.ts";
import { atomicWriteFile } from "../harness-file-transfer.ts";
import { withAccountConfigLock } from "../harness-mirror.ts";
import { classifyProcess, endVerified, readProcIdRetry, systemProcessTable, type ProcessTable } from "../host/process-tree.ts";
import type { ProcId } from "../host/protocol.ts";
import { isPlainDirBelow, readTextNoFollow } from "../no-follow.ts";
import { taskDirLexists } from "../task-dir-fs.ts";
import { makeConfigRead } from "./config-read.ts";
import type { ClaudeCli, CliFolders, ConfigRead } from "./types.ts";

/** Below the data folder. */
export const SERVER_EDITS_DIR = "claude-ext-server-edits";
const FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
/** A definition Agetor writes is at most 1 MB (`servers.ts`); an old entry stored by hand may be bigger, and over this is refused. */
export const FILE_MAX_BYTES = 3 * 1024 * 1024;
const SCOPES: readonly ExtConfigScope[] = ["user", "local", "project"];
/** An edit runs three commands at most (remove, add, put back); more is not one of ours. */
const COMMANDS_MAX = 16;
/** How long a start waits for a command an edit's last core left running, before it ends it. `claude mcp …` takes a second or two. */
const COMMAND_WAIT_MS = 30_000;
const COMMAND_POLL_MS = 250;
/**
 * A command known by its pid only (its identity was not read yet when the core stopped) is that process only if the process of
 * that pid started when the command did: `ps` gives a start time in whole seconds.
 */
const START_SLACK_MS = 2_000;

/** A `claude` command an edit started. `start` and `cmd` null: only its pid was written; `at`: when it was started. */
export interface RecordedCommand {
  pid: number;
  start: string | null;
  cmd: string | null;
  at: number;
}

/** One edit under way. `cwd`: the folder the commands ran in, null for `user`. */
export interface ServerEditRecord {
  /** 1: written before `repo` and `commands` were; read with `repo` = `cwd` and no command. */
  version: 1 | 2;
  harnessId: string;
  scope: ExtConfigScope;
  cwd: string | null;
  /** The key the server is filed under: the repository's main checkout for `local`, the folder for `project`, null for `user`. */
  repo: string | null;
  name: string;
  /** The whole stored entry before the edit. */
  old: Record<string, unknown>;
  /** The process that wrote it. `start` null: it could not be read, so a live pid of that number counts as the writer. */
  writer: { pid: number; start: string | null; cmd: string | null };
  /** Each `claude` command the edit started, written before it was waited for. */
  commands: RecordedCommand[];
  /** When a command was about to start whose pid is not written yet; null when none is (absent in older files). */
  spawning?: number | null;
  at: number;
}

/** An entry the last start could not put back. Never its content. */
export interface LeftoverEdit {
  harnessId: string;
  scope: ExtConfigScope;
  name: string;
  /** The file with the old entry. */
  file: string;
}

export interface JournalDeps {
  dataDir: string;
  /** Tests only. */
  table?: ProcessTable;
  now?: () => number;
}

export interface OpenEdit {
  /** The file with the old entry, for a message that cannot put it back. */
  file: string;
  /**
   * A `claude` command of the edit is about to start: written into the file, with the time, before it starts. Its pid, once
   * noted, takes its place. Throws when it cannot be written: the command must not start then; nothing once the edit has ended.
   */
  noteSpawning(): Promise<void>;
  /**
   * A `claude` command of the edit was started, or its identity read: written into the file before the command is waited for.
   * Throws when it cannot be written; nothing once the edit has ended.
   */
  noteCommand(id: { pid: number; start: string | null; cmd: string | null }): Promise<void>;
  /** The new entry or the old one is stored: the file goes. Never throws. */
  done(): void;
  /** The edit ended without knowing what is stored: the file stays, and from now on the list shows it as left over. Never throws. */
  left(): void;
}

/** The old entry is bigger than a file recovery reads (`FILE_MAX_BYTES`): the edit must not start. */
export class ServerEditTooBig extends Error {
  constructor() {
    super("the old entry is too big to keep");
    this.name = "ServerEditTooBig";
  }
}

/** Files of this process's edits still under way: the list does not show the moment between their remove and their add as a failure. */
const underWay = new Set<string>();

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const folderOf = (dataDir: string): string => path.join(dataDir, SERVER_EDITS_DIR);

/**
 * The identity a later start compares a file's writer with, read once per process table: a read that failed or found nothing is
 * not kept, so the next edit asks again.
 */
const selfIds = new WeakMap<object, Promise<ProcId | null | "lookup-failed">>();
const SYSTEM_TABLE = {};
function writerOf(table: ProcessTable | undefined): Promise<ServerEditRecord["writer"]> {
  const key = table ?? SYSTEM_TABLE;
  let read = selfIds.get(key);
  if (!read) {
    const asked = readProcIdRetry(process.pid, table ?? systemProcessTable());
    selfIds.set(key, (read = asked));
    const forget = (): void => void (selfIds.get(key) === asked && selfIds.delete(key));
    asked.then((id) => (id && id !== "lookup-failed" ? undefined : forget()), forget);
  }
  return read.then(
    (id) => (id && id !== "lookup-failed" ? { pid: id.pid, start: id.start, cmd: id.cmd } : { pid: process.pid, start: null, cmd: null }),
    () => ({ pid: process.pid, start: null, cmd: null }),
  );
}

/** The key a server of this scope is filed under (`ServerEditRecord.repo`). */
const repoKeyOf = (scope: ExtConfigScope, cwd: string | null, repo: string | undefined): string | null =>
  scope === "user" ? null : scope === "project" ? cwd : (repo ?? cwd);

/**
 * Writes the old entry before an edit removes it. Throws when it cannot be written: the edit must not start then, since nothing
 * would bring the server back if the core stopped between its two commands. `old` is what is stored for the name right now, so
 * what earlier edits of the server left is out of date and goes once this file is written.
 */
export async function openServerEdit(
  deps: JournalDeps,
  a: { harnessId: string; scope: ExtConfigScope; cwd: string | undefined; repo?: string; name: string; old: Record<string, unknown> },
): Promise<OpenEdit> {
  const now = deps.now ?? Date.now;
  const record: ServerEditRecord = {
    version: 2,
    harnessId: a.harnessId,
    scope: a.scope,
    cwd: a.cwd ?? null,
    repo: repoKeyOf(a.scope, a.cwd ?? null, a.repo),
    name: a.name,
    old: a.old,
    writer: await writerOf(deps.table),
    commands: [],
    at: now(),
  };
  const text = JSON.stringify(record);
  // A file recovery cannot read would bring nothing back: the edit does not start.
  if (Buffer.byteLength(text, "utf8") > FILE_MAX_BYTES) throw new ServerEditTooBig();
  const dir = folderOf(deps.dataDir);
  // A new name each time: two edits at once, of one server or two, never share a file.
  const file = path.join(dir, `${randomUUID()}.json`);
  underWay.add(file);
  try {
    await atomicWriteFile(file, text, { root: deps.dataDir, mode: 0o600 });
    chmodSync(dir, 0o700);
  } catch (err) {
    underWay.delete(file);
    drop(file);
    throw err;
  }
  // Put back at a start, an older one would bring back a state from before what is stored now.
  dropServerEdits(deps.dataDir, a);
  let ended = false;
  /** One write at a time, in the order the notes came. */
  let writing: Promise<void> = Promise.resolve();
  const note = (change: () => void): Promise<void> => {
    const next = writing.then(async () => {
      if (ended) return;
      change();
      await atomicWriteFile(file, JSON.stringify(record), { root: deps.dataDir, mode: 0o600 });
    });
    writing = next.catch(() => undefined);
    return next;
  };
  return {
    file,
    // The wall clock, whatever `now` is: a start compares it with its own clock, and with the start time of a real process.
    noteSpawning: () => note(() => void (record.spawning = Date.now())),
    noteCommand: (id) => note(() => {
      const known = record.commands.find((c) => c.pid === id.pid);
      if (known) Object.assign(known, { start: id.start ?? known.start, cmd: id.cmd ?? known.cmd });
      else {
        record.commands.push({ pid: id.pid, start: id.start, cmd: id.cmd, at: Date.now() });
        record.spawning = null;
      }
    }),
    done: () => {
      ended = true;
      underWay.delete(file);
      drop(file);
      // A note written after this would bring the file back.
      void writing.then(() => drop(file));
    },
    left: () => {
      ended = true;
      underWay.delete(file);
    },
  };
}

function drop(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * Whether a file may be one of ours: a plain file only this user may read. Windows reports 0666 for every file and has no uid,
 * so there only the kind is checked, as `stateFileModeOk` (opencode-server.ts) does. `platform` and `uid` are test seams.
 */
export function journalFileOk(
  st: Pick<Stats, "isFile" | "mode" | "uid">,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): boolean {
  if (!st.isFile()) return false;
  if (platform === "win32") return true;
  return (st.mode & 0o077) === 0 && (uid === undefined || st.uid === uid);
}

/** A file's record as one of ours wrote it, else null. Nothing of what it says is trusted before this. */
function parseRecord(file: string): ServerEditRecord | null {
  let v: unknown;
  try {
    v = JSON.parse(readTextNoFollow(file, { maxBytes: FILE_MAX_BYTES }));
  } catch {
    return null;
  }
  if (!isObj(v) || (v.version !== 1 && v.version !== 2) || typeof v.harnessId !== "string" || v.harnessId === "") return null;
  if (!SCOPES.includes(v.scope as ExtConfigScope) || typeof v.name !== "string" || !isValidMcpServerName(v.name)) return null;
  // `user` belongs to no folder; the other two only to an absolute one.
  if (v.scope === "user" ? v.cwd !== null : typeof v.cwd !== "string" || !path.isAbsolute(v.cwd)) return null;
  if (!isObj(v.old) || !isObj(v.writer) || !Number.isInteger(v.writer.pid) || (v.writer.pid as number) <= 0) return null;
  const { start, cmd } = v.writer;
  if (!(start === null || typeof start === "string") || !(cmd === null || typeof cmd === "string") || typeof v.at !== "number") return null;
  const scope = v.scope as ExtConfigScope;
  const cwd = v.cwd as string | null;
  if (v.version === 1) {
    // Written before the repository and the commands were: the copy of its folder, with no command known to run.
    return { ...(v as unknown as ServerEditRecord), version: 1, repo: repoKeyOf(scope, cwd, undefined), commands: [] };
  }
  const repo = v.repo;
  if (scope === "user" ? repo !== null : scope === "project" ? repo !== cwd : typeof repo !== "string" || !path.isAbsolute(repo)) return null;
  if (!Array.isArray(v.commands) || v.commands.length > COMMANDS_MAX || !v.commands.every(isRecordedCommand)) return null;
  if (!(v.spawning === undefined || v.spawning === null || (typeof v.spawning === "number" && Number.isFinite(v.spawning)))) return null;
  // The entry itself is not judged: it is what Claude stored, and `claude mcp add-json` decides again whether it takes it back.
  return v as unknown as ServerEditRecord;
}

function isRecordedCommand(c: unknown): c is RecordedCommand {
  return isObj(c) && Number.isInteger(c.pid) && (c.pid as number) > 1 && typeof c.at === "number"
    && (c.start === null || typeof c.start === "string") && (c.cmd === null || typeof c.cmd === "string");
}

/** What the list and a drop need of a record: never the old entry, which holds secrets. */
type Envelope = Omit<ServerEditRecord, "old">;

/**
 * Envelopes already read, by file, with the file's identity then. The list is read on every poll of the manager, and a file may
 * be 3 MB, so one is parsed again only once it changed. Files that went are forgotten at the next read of the folder.
 */
const envelopes = new Map<string, { id: string; envelope: Envelope | null }>();

/** A file as one read of the folder saw it. `id`: which file it was then (`idOf`), null when it was not there or not one of ours. */
interface Seen<R> {
  file: string;
  id: string | null;
  mtimeMs: number;
  record: R | null;
}

/** The same name holds the same file, unchanged, only while this is: an edit writes each file once, under a new name. */
const idOf = (st: Stats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;

/** Whether `file` is still the file that was read as `id`, looked at without following a link. */
function stillSame(file: string, id: string | null): boolean {
  if (id === null) return false;
  try {
    const st = lstatSync(file);
    return journalFileOk(st) && idOf(st) === id;
  } catch {
    return false;
  }
}

/** A file's envelope, or null when the file is not one of ours. `full`: the whole record, read from the file each time. */
function readRecord(file: string, full: true): Seen<ServerEditRecord>;
function readRecord(file: string, full: false): Seen<Envelope>;
function readRecord(file: string, full: boolean): Seen<Envelope> {
  let st: Stats;
  try {
    st = lstatSync(file);
  } catch {
    return { file, id: null, mtimeMs: 0, record: null };
  }
  if (!journalFileOk(st)) return { file, id: null, mtimeMs: 0, record: null };
  const id = idOf(st);
  const seen = { file, id, mtimeMs: st.mtimeMs };
  if (full) return { ...seen, record: parseRecord(file) };
  const known = envelopes.get(file);
  if (known?.id === id) return { ...seen, record: known.envelope };
  const record = parseRecord(file);
  const envelope: Envelope | null = record && {
    version: record.version, harnessId: record.harnessId, scope: record.scope, cwd: record.cwd, repo: record.repo, name: record.name,
    writer: record.writer, commands: record.commands, spawning: record.spawning ?? null, at: record.at,
  };
  envelopes.set(file, { id, envelope });
  return { ...seen, record: envelope };
}

/**
 * The server a record is of: several files of one key are edits of one server, of which the newest counts. A local server is the
 * account's for the repository, a repository's own the folder's alone.
 */
const keyOf = (r: Envelope): string =>
  JSON.stringify(r.scope === "user" ? [r.harnessId, "user", r.name] : r.scope === "local" ? [r.harnessId, "local", r.repo, r.name] : ["project", r.cwd, r.name]);

/**
 * Every file of ours with its record, oldest edit first. Two edits in the same millisecond are told apart by when their file
 * was written, and only then by its random name.
 */
function readAll(dataDir: string, full: true): Seen<ServerEditRecord>[];
function readAll(dataDir: string, full: false): Seen<Envelope>[];
function readAll(dataDir: string, full: boolean): Seen<Envelope>[] {
  const files = listFiles(dataDir);
  const dir = folderOf(dataDir);
  const there = new Set(files);
  for (const known of envelopes.keys()) if (path.dirname(known) === dir && !there.has(known)) envelopes.delete(known);
  const all = files.map((file) => (full ? readRecord(file, true) : readRecord(file, false)));
  return all.sort((a, b) => (a.record?.at ?? 0) - (b.record?.at ?? 0) || a.mtimeMs - b.mtimeMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The newest file of each server, by `keyOf`. */
function newestOf(all: Seen<Envelope>[]): Map<string, string> {
  const newest = new Map<string, string>();
  // Oldest first: the last one of a key is its newest.
  for (const { file, record } of all) if (record) newest.set(keyOf(record), file);
  return newest;
}

function listFiles(dataDir: string): string[] {
  const dir = folderOf(dataDir);
  if (!isPlainDirBelow(dataDir, dir)) return [];
  try {
    return readdirSync(dir).filter((n) => FILE_RE.test(n)).sort().map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/** Whether the process that wrote a file may still be finishing its edit: then the file is its own to remove. */
async function writerLives(writer: ServerEditRecord["writer"], table: ProcessTable): Promise<boolean> {
  const now = await table.read(writer.pid).catch(() => "lookup-failed" as const);
  if (now === "lookup-failed") return true;
  if (now === null) return false;
  // Not checkable: a process of that number may be the writer.
  if (writer.start === null || writer.cmd === null) return true;
  const seen = classifyProcess({ pid: writer.pid, start: writer.start, cmd: writer.cmd }, now);
  return seen !== "gone" && seen !== "reused";
}

export interface RecoverDeps {
  dataDir: string;
  cli: ClaudeCli & CliFolders;
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** The put back writes the account's configuration, as an edit does, under its lock: `withAccountConfigLock` unless a test gives one. */
  lockAccount?: <T>(harnessId: string, work: () => Promise<T>) => Promise<T>;
  /** Something was put back on this account: its sessions and the manager are told. */
  onRestored?: (harnessId: string) => void;
  /** Tests only, like the ones below. `resolveRepoRoots` by default `makeConfigRead`'s. */
  config?: Pick<ConfigRead, "readStoredServer"> & Partial<Pick<ConfigRead, "resolveRepoRoots">>;
  table?: ProcessTable;
  log?: (line: string) => void;
  /** Whether a folder is there: true, false, or null when it could not be told. */
  folderExists?: (folder: string) => Promise<boolean | null>;
  /** How long a command an edit left running is waited for before it is ended, and how often it is looked at. */
  commandWaitMs?: number;
  pollMs?: number;
  now?: () => number;
}

/**
 * Edits whose old entry the last start could not put back: one per server, its newest. A user's server of these accounts; a
 * local one of these accounts and of one of these repositories (`repos`, keys Claude files a repository's servers under) or
 * folders; a repository's own of one of these folders, whichever account's edit left it. Not an edit this process still has
 * under way: between its remove and its add the name is missing on purpose.
 */
export function leftoverServerEdits(dataDir: string, harnessIds: readonly string[], folders: readonly string[], repos: readonly string[] = []): LeftoverEdit[] {
  const all = readAll(dataDir, false);
  const newest = newestOf(all);
  return all.flatMap(({ file, record: r }) => {
    if (!r || newest.get(keyOf(r)) !== file || underWay.has(file)) return [];
    const ours = r.scope === "project"
      ? r.cwd !== null && folders.includes(r.cwd)
      : harnessIds.includes(r.harnessId) && (r.scope === "user" || [...folders, ...repos].includes(r.repo!) || folders.includes(r.cwd!));
    return ours ? [{ harnessId: r.harnessId, scope: r.scope, name: r.name, file }] : [];
  });
}

/** Whether a record is of the server `a` names (`keyOf`); a local one also when it ran in the same folder, as a file from before `repo` was written did. */
function sameServer(r: Envelope, a: { harnessId: string; scope: ExtConfigScope; cwd: string | undefined; repo?: string; name: string }): boolean {
  if (r.scope !== a.scope || r.name !== a.name) return false;
  const cwd = a.cwd ?? null;
  if (r.scope === "project") return r.cwd === cwd;
  if (r.harnessId !== a.harnessId) return false;
  return r.scope === "user" || r.repo === repoKeyOf("local", cwd, a.repo) || r.cwd === cwd;
}

/**
 * The user removed this server, or an edit of it ended as it should: what is stored for the name is what the user decided last,
 * and an old entry an earlier edit left behind must not come back at the next start. Edits still under way keep theirs. How many
 * files went. Never throws.
 */
export function dropServerEdits(dataDir: string, a: { harnessId: string; scope: ExtConfigScope; cwd: string | undefined; repo?: string; name: string }): number {
  let dropped = 0;
  for (const { file, record: r } of readAll(dataDir, false)) {
    if (r && !underWay.has(file) && sameServer(r, a)) {
      drop(file);
      dropped += 1;
    }
  }
  return dropped;
}

/**
 * The account was removed from Agetor: nothing would put its servers back any more (its own folder stays as it was, Agetor no
 * longer runs it), and their secrets do not wait for a start. A repository's own server is the folder's, so its copy stays for
 * the next start, which puts it back with another Claude account. Never throws.
 */
export function dropHarnessServerEdits(dataDir: string, harnessId: string): void {
  for (const { file, record: r } of readAll(dataDir, false)) if (r?.harnessId === harnessId && r.scope !== "project" && !underWay.has(file)) drop(file);
}

/**
 * At the start of a core: each edit that stopped between its two commands. A name that is stored now, as either definition,
 * needs nothing; a missing one gets its old entry back. Of several edits of one server only the newest is looked at: each older
 * one was written while the next one's entry was stored. A file stays when the entry could not be put back, for the next start
 * and for the list, which names it. Never throws.
 */
export async function recoverServerEdits(deps: RecoverDeps): Promise<void> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const given = deps.config ?? makeConfigRead();
  const config = { readStoredServer: given.readStoredServer, resolveRepoRoots: given.resolveRepoRoots ?? makeConfigRead().resolveRepoRoots };
  const table = deps.table ?? systemProcessTable();
  try {
    const all = readAll(deps.dataDir, true);
    const newest = newestOf(all);
    const settled = new Set<string>();
    for (const { file, id, record } of all) {
      if (!record) {
        log(`[agetor:claude-ext] ${path.basename(file)} in ${SERVER_EDITS_DIR} is not one of Agetor's server edits: left alone`);
        continue;
      }
      if (newest.get(keyOf(record)) !== file) continue;
      const done = await recoverOne(deps, config, table, { file, id, record }).catch((err: unknown) => {
        log(`[agetor:claude-ext] the server "${record.name}" could not be put back after an edit that stopped half way (${err instanceof Error ? err.name : "unknown error"}); its old entry stays in ${file}`);
        return false;
      });
      if (done) settled.add(keyOf(record));
    }
    // The newest one of their server is settled: what they hold is older than what is stored. One that went meanwhile, or is
    // another file now, is not the one read.
    for (const { file, id, record } of all) if (record && settled.has(keyOf(record)) && newest.get(keyOf(record)) !== file && stillSame(file, id)) drop(file);
  } catch (err) {
    log(`[agetor:claude-ext] server edits that stopped half way were not looked at: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}

/**
 * True when this start settled the server: the entry is stored, was put back, or has nothing left to go back into. False when it
 * is not settled, and when the file went or became another since it was read: a Remove or an edit decided the name meanwhile,
 * and the old entry in hand is out of date.
 */
async function recoverOne(
  deps: RecoverDeps, config: Pick<ConfigRead, "readStoredServer" | "resolveRepoRoots">, table: ProcessTable,
  seen: Pick<Seen<ServerEditRecord>, "file" | "id"> & { record: ServerEditRecord },
): Promise<boolean> {
  const { file, id, record } = seen;
  const log = deps.log ?? ((line: string) => console.warn(line));
  if (await writerLives(record.writer, table)) return false;
  // A command that was about to start when its core stopped has no pid written: it may run, and may still change what is stored.
  await spawnWindowOver(record, deps);
  // What is stored says nothing while a command of the edit may still change it.
  if (!(await commandsEnded(record.commands, table, deps))) {
    log(`[agetor:claude-ext] a command of an edit of "${record.name}" that stopped half way may still run, and could not be ended; its old entry stays in ${file}, and the next start looks again`);
    return false;
  }
  let restored = false;
  let dropped = false;
  // A repository's own server belongs to no account: another Claude account can put it back.
  const harness = (await deps.getHarness(record.harnessId)) ?? (record.scope === "project" ? await deps.getHarness("claude-code") : null);
  if (!harness) {
    // Agetor no longer runs that account: nothing would put the entry back into its configuration.
    if (!stillSame(file, id)) return false;
    log(`[agetor:claude-ext] the account of an edit of "${record.name}" that stopped half way no longer exists; its old entry is dropped`);
    drop(file);
    return true;
  }
  const exists = deps.folderExists ?? taskDirLexists;
  const repo = await repoOfRecord(record, config, exists);
  if (repo === undefined) {
    log(`[agetor:claude-ext] the repository of an older edit of "${record.name}" that stopped half way cannot be told, for the folder it ran in is gone; its old entry stays in ${file}`);
    return false;
  }
  // A local server lives under the repository's main checkout, whichever worktree the edit ran in: gone only with it.
  const home = repo ?? undefined;
  if (home !== undefined && (await folderGone(home, exists))) {
    // The task and its folder went: nothing is left to put the entry back into, and looking again at every start helps nobody.
    if (!stillSame(file, id)) return false;
    log(`[agetor:claude-ext] the folder of an edit of "${record.name}" that stopped half way no longer exists; its old entry is dropped`);
    drop(file);
    return true;
  }
  // The folder the edit ran in, or the repository's main checkout when that worktree is gone.
  const cwd = record.cwd === null ? undefined : record.scope === "local" && repo !== record.cwd && (await exists(record.cwd)) === false ? repo! : record.cwd;
  await (deps.lockAccount ?? withAccountConfigLock)(harness.id, () => deps.cli.during(cwd, async () => {
    // The file was read before this lock. Meanwhile a Remove of the leftover may have dropped it, or an edit that started may have
    // dropped it for its own, both under this lock: the entry in hand would bring back what the user decided against.
    if (!stillSame(file, id)) {
      log(`[agetor:claude-ext] the server "${record.name}" was removed or changed while this start looked at it; it is left as it is`);
      return;
    }
    if ((await config.readStoredServer(harness, record.scope, record.name, cwd)) !== null) {
      drop(file);
      dropped = true;
      return;
    }
    const res = await deps.cli.run(harness, {
      args: ["mcp", "add-json", record.name, "-", "--scope", record.scope],
      stdin: JSON.stringify(record.old),
      ...(cwd === undefined ? {} : { cwd }),
      secrets: mcpSecretValues(record.old),
      restores: true,
    });
    // Stopped before it answered: a stored name tells it was done, since that command can only add. A missing one tells nothing
    // yet, for the stopped command may still store it: the file stays, and the next start looks again.
    if (res.ok || (await config.readStoredServer(harness, record.scope, record.name, cwd)) !== null) {
      log(`[agetor:claude-ext] the server "${record.name}" was put back as it was before an edit that stopped half way; a sign-in or client secret it had must be given again`);
      drop(file);
      restored = dropped = true;
      return;
    }
    log(res.unknown
      ? `[agetor:claude-ext] putting back the server "${record.name}" after an edit that stopped half way did not end in sight, so whether it is back is not known; its old entry stays in ${file}, and the next start looks again`
      : `[agetor:claude-ext] the server "${record.name}" could not be put back after an edit that stopped half way; its old entry stays in ${file}`);
  }));
  if (restored) deps.onRestored?.(harness.id);
  return dropped;
}

/**
 * The key a record's server is filed under (`ServerEditRecord.repo`). A file from before it was written (version 1) holds only the
 * folder the edit ran in: a local server's repository is worked out from it as an edit does now, and is not known (undefined)
 * when that folder is gone or cannot be looked at, for then the file would be judged by a folder its entry never lived in.
 */
async function repoOfRecord(
  record: ServerEditRecord, config: Pick<ConfigRead, "resolveRepoRoots">, exists: (folder: string) => Promise<boolean | null>,
): Promise<string | null | undefined> {
  if (record.version !== 1 || record.scope !== "local" || record.cwd === null) return record.repo;
  if ((await exists(record.cwd)) !== true) return undefined;
  const roots = await config.resolveRepoRoots(record.cwd).then((r) => r, () => undefined);
  if (roots === undefined) return undefined;
  // Not in a repository: Claude files it under the folder itself.
  return roots?.main ?? record.cwd;
}

/**
 * Waits until a command the record says was about to start (`spawning`) has had as long as a known one gets (`commandWaitMs`),
 * counted from then: its pid was never written, so nothing tells whether it runs, and nothing may be signalled.
 */
async function spawnWindowOver(record: ServerEditRecord, deps: Pick<RecoverDeps, "commandWaitMs" | "pollMs" | "now">): Promise<void> {
  if (typeof record.spawning !== "number") return;
  const now = deps.now ?? Date.now;
  const until = record.spawning + (deps.commandWaitMs ?? COMMAND_WAIT_MS);
  for (let left = until - now(); left > 0; left = until - now()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, deps.pollMs ?? COMMAND_POLL_MS)));
  }
}

/**
 * True once no command an edit started can still run: each is gone, went while it was waited for (`commandWaitMs`), or was
 * ended through `endVerified`. False when one is still there or cannot be told: only a process whose pid, start time and command
 * line all match is ever signalled, so one known by its pid alone, or one that cannot be looked at, is left alone.
 */
async function commandsEnded(commands: readonly RecordedCommand[], table: ProcessTable, deps: Pick<RecoverDeps, "commandWaitMs" | "pollMs" | "now">): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const poll = deps.pollMs ?? COMMAND_POLL_MS;
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  for (const c of commands) {
    const deadline = now() + (deps.commandWaitMs ?? COMMAND_WAIT_MS);
    let seen = await lookAtCommand(c, table);
    while (seen.kind !== "gone" && now() < deadline) {
      await sleep(poll);
      seen = await lookAtCommand(c, table);
    }
    if (seen.kind === "gone") continue;
    if (seen.kind !== "runs") return false;
    // A `claude mcp` command an edit of the core ran is no work of an agent's, so the rule that no clock ends such work
    // (docs/architecture/agent-host.md) does not hold it; `CliLifecycle.settle` in claude-cli.ts ends one at a quit the same way.
    const ended = await endVerified(seen.id, { table, pollMs: poll, unverifiedWaitMs: poll });
    if (ended.kind !== "gone" && ended.kind !== "ended" && ended.kind !== "went-by-itself") return false;
  }
  return true;
}

/**
 * "gone": no process of it is left; "runs": it is there, with the identity it can be ended by; "unsure": the lookup failed, or the
 * process may be another one.
 */
async function lookAtCommand(c: RecordedCommand, table: ProcessTable): Promise<{ kind: "gone" | "unsure" } | { kind: "runs"; id: ProcId }> {
  const now = await table.read(c.pid).catch(() => "lookup-failed" as const);
  if (now === "lookup-failed") return { kind: "unsure" };
  if (now === null) return { kind: "gone" };
  if (c.start !== null && c.cmd !== null) {
    const seen = classifyProcess({ pid: c.pid, start: c.start, cmd: c.cmd }, now);
    if (seen === "gone" || seen === "reused") return { kind: "gone" };
    if (seen === "match") return { kind: "runs", id: { pid: c.pid, start: c.start, cmd: c.cmd } };
    // Read while the disclaim helper was replacing itself by the command: the same process, under the command's own line now.
    if (seen === "cmd-differs" && helperOf(c.cmd, now.cmd)) return { kind: "runs", id: { pid: c.pid, start: c.start, cmd: now.cmd } };
    return { kind: "unsure" };
  }
  // Known by its pid only: a process of that pid that did not start when the command did is another one.
  const started = Date.parse(now.start);
  if (Number.isFinite(started) && Math.abs(started - c.at) > START_SLACK_MS) return { kind: "gone" };
  return { kind: "unsure" };
}

/** Whether `recorded` is the disclaim helper's command line for `cmd`: the helper's path, then the command's own line. */
function helperOf(recorded: string, cmd: string): boolean {
  if (cmd === "" || !recorded.endsWith(` ${cmd}`)) return false;
  return path.basename(recorded.slice(0, recorded.length - cmd.length - 1)) === "disclaim";
}

/**
 * Gone for sure: the folder is missing and its parent is there. A folder on a volume that is not mounted now, or under a parent
 * that cannot be read, is not gone: its copy is the only one.
 */
async function folderGone(folder: string, exists: (folder: string) => Promise<boolean | null>): Promise<boolean> {
  if ((await exists(folder)) !== false) return false;
  const parent = path.dirname(folder);
  return parent !== folder && (await exists(parent)) === true;
}
