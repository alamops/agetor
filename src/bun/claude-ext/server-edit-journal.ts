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
 * a file is refused before anything is removed. A file whose folder is gone, whose account went, or whose name a later remove
 * or edit decided, goes. Of several files of one server only the newest counts: each was written while the one before it was
 * stored.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, unlinkSync, type Stats } from "node:fs";
import path from "node:path";
import { mcpSecretValues, type ExtConfigScope } from "../../shared/claude-ext.ts";
import { isValidMcpServerName } from "../../shared/claude-ext-parse.ts";
import type { Harness } from "../../shared/types.ts";
import { atomicWriteFile } from "../harness-file-transfer.ts";
import { withAccountConfigLock } from "../harness-mirror.ts";
import { classifyProcess, readProcIdRetry, systemProcessTable, type ProcessTable } from "../host/process-tree.ts";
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

/** One edit under way. `cwd`: the folder the commands ran in, null for `user`. */
export interface ServerEditRecord {
  version: 1;
  harnessId: string;
  scope: ExtConfigScope;
  cwd: string | null;
  name: string;
  /** The whole stored entry before the edit. */
  old: Record<string, unknown>;
  /** The process that wrote it. `start` null: it could not be read, so a live pid of that number counts as the writer. */
  writer: { pid: number; start: string | null; cmd: string | null };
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

/** Read once per process: the identity a later start compares a file's writer with. */
let selfId: Promise<ProcId | null | "lookup-failed"> | null = null;
function writerOf(table: ProcessTable | undefined): Promise<ServerEditRecord["writer"]> {
  const read = table ? readProcIdRetry(process.pid, table) : (selfId ??= readProcIdRetry(process.pid));
  return read.then(
    (id) => (id && id !== "lookup-failed" ? { pid: id.pid, start: id.start, cmd: id.cmd } : { pid: process.pid, start: null, cmd: null }),
    () => ({ pid: process.pid, start: null, cmd: null }),
  );
}

/**
 * Writes the old entry before an edit removes it. Throws when it cannot be written: the edit must not start then, since nothing
 * would bring the server back if the core stopped between its two commands. `old` is what is stored for the name right now, so
 * what earlier edits of the server left is out of date and goes once this file is written.
 */
export async function openServerEdit(deps: JournalDeps, a: { harnessId: string; scope: ExtConfigScope; cwd: string | undefined; name: string; old: Record<string, unknown> }): Promise<OpenEdit> {
  const record: ServerEditRecord = {
    version: 1,
    harnessId: a.harnessId,
    scope: a.scope,
    cwd: a.cwd ?? null,
    name: a.name,
    old: a.old,
    writer: await writerOf(deps.table),
    at: (deps.now ?? Date.now)(),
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
  return {
    file,
    done: () => {
      underWay.delete(file);
      drop(file);
    },
    left: () => void underWay.delete(file),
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
  if (!isObj(v) || v.version !== 1 || typeof v.harnessId !== "string" || v.harnessId === "") return null;
  if (!SCOPES.includes(v.scope as ExtConfigScope) || typeof v.name !== "string" || !isValidMcpServerName(v.name)) return null;
  // `user` belongs to no folder; the other two only to an absolute one.
  if (v.scope === "user" ? v.cwd !== null : typeof v.cwd !== "string" || !path.isAbsolute(v.cwd)) return null;
  if (!isObj(v.old) || !isObj(v.writer) || !Number.isInteger(v.writer.pid) || (v.writer.pid as number) <= 0) return null;
  const { start, cmd } = v.writer;
  if (!(start === null || typeof start === "string") || !(cmd === null || typeof cmd === "string") || typeof v.at !== "number") return null;
  // The entry itself is not judged: it is what Claude stored, and `claude mcp add-json` decides again whether it takes it back.
  return v as unknown as ServerEditRecord;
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
  const envelope: Envelope | null = record && { version: record.version, harnessId: record.harnessId, scope: record.scope, cwd: record.cwd, name: record.name, writer: record.writer, at: record.at };
  envelopes.set(file, { id, envelope });
  return { ...seen, record: envelope };
}

/** The server a record is of: several files of one key are edits of one server, of which the newest counts. */
const keyOf = (r: Envelope): string => JSON.stringify([r.harnessId, r.scope, r.cwd, r.name]);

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
  /** Something was put back on this account: its sessions and the manager are told (`notices.changed`). */
  onRestored?: (harnessId: string) => void;
  /** Tests only, like the three below. */
  config?: Pick<ConfigRead, "readStoredServer">;
  table?: ProcessTable;
  log?: (line: string) => void;
  /** Whether a folder is there: true, false, or null when it could not be told. */
  folderExists?: (folder: string) => Promise<boolean | null>;
}

/**
 * Edits whose old entry the last start could not put back, of these accounts and, for a repository's or a local server, of one
 * of these folders: one per server, its newest. Not an edit this process still has under way: between its remove and its add the
 * name is missing on purpose.
 */
export function leftoverServerEdits(dataDir: string, harnessIds: readonly string[], folders: readonly string[]): LeftoverEdit[] {
  const all = readAll(dataDir, false);
  const newest = newestOf(all);
  return all.flatMap(({ file, record: r }) => {
    if (!r || newest.get(keyOf(r)) !== file || underWay.has(file) || !harnessIds.includes(r.harnessId)) return [];
    if (r.cwd !== null && !folders.includes(r.cwd)) return [];
    return [{ harnessId: r.harnessId, scope: r.scope, name: r.name, file }];
  });
}

/**
 * The user removed this server, or an edit of it ended as it should: what is stored for the name is what the user decided last,
 * and an old entry an earlier edit left behind must not come back at the next start. Edits still under way keep theirs. How many
 * files went. Never throws.
 */
export function dropServerEdits(dataDir: string, a: { harnessId: string; scope: ExtConfigScope; cwd: string | undefined; name: string }): number {
  const cwd = a.cwd ?? null;
  let dropped = 0;
  for (const { file, record: r } of readAll(dataDir, false)) {
    if (r && !underWay.has(file) && r.harnessId === a.harnessId && r.scope === a.scope && r.cwd === cwd && r.name === a.name) {
      drop(file);
      dropped += 1;
    }
  }
  return dropped;
}

/** The account was removed, and its configuration with it: nothing of it is put back, and its secrets do not wait for the next start. Never throws. */
export function dropHarnessServerEdits(dataDir: string, harnessId: string): void {
  for (const { file, record: r } of readAll(dataDir, false)) if (r?.harnessId === harnessId && !underWay.has(file)) drop(file);
}

/**
 * At the start of a core: each edit that stopped between its two commands. A name that is stored now, as either definition,
 * needs nothing; a missing one gets its old entry back. Of several edits of one server only the newest is looked at: each older
 * one was written while the next one's entry was stored. A file stays when the entry could not be put back, for the next start
 * and for the list, which names it. Never throws.
 */
export async function recoverServerEdits(deps: RecoverDeps): Promise<void> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const config = deps.config ?? makeConfigRead();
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
async function recoverOne(deps: RecoverDeps, config: Pick<ConfigRead, "readStoredServer">, table: ProcessTable, seen: Pick<Seen<ServerEditRecord>, "file" | "id"> & { record: ServerEditRecord }): Promise<boolean> {
  const { file, id, record } = seen;
  const log = deps.log ?? ((line: string) => console.warn(line));
  if (await writerLives(record.writer, table)) return false;
  let restored = false;
  let dropped = false;
  const harness = await deps.getHarness(record.harnessId);
  if (!harness) {
    // The account and its configuration went with it: there is nothing to put the entry back into.
    if (!stillSame(file, id)) return false;
    log(`[agetor:claude-ext] the account of an edit of "${record.name}" that stopped half way no longer exists; its old entry is dropped`);
    drop(file);
    return true;
  }
  const cwd = record.cwd ?? undefined;
  if (cwd !== undefined && (await folderGone(cwd, deps.folderExists ?? taskDirLexists))) {
    // The task and its folder went: nothing is left to put the entry back into, and looking again at every start helps nobody.
    if (!stillSame(file, id)) return false;
    log(`[agetor:claude-ext] the folder of an edit of "${record.name}" that stopped half way no longer exists; its old entry is dropped`);
    drop(file);
    return true;
  }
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
 * Gone for sure: the folder is missing and its parent is there. A folder on a volume that is not mounted now, or under a parent
 * that cannot be read, is not gone: its copy is the only one.
 */
async function folderGone(folder: string, exists: (folder: string) => Promise<boolean | null>): Promise<boolean> {
  if ((await exists(folder)) !== false) return false;
  const parent = path.dirname(folder);
  return parent !== folder && (await exists(parent)) === true;
}
