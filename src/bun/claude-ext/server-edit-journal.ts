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
 * start before it does. The command is a plain child of the core and can outlive it, so whoever would act on a file or drop it
 * does so only once none of them can still run: a start waits for one that runs, then ends it through `endVerified`, and leaves
 * the file for a later start when it cannot tell. A later edit or Remove of the same server does the same before it takes the
 * account's lock (`settleServerEdits`). When it cannot tell, an edit takes the commands over into its own file, which then stays
 * and holds what the edit stored, and a Remove is refused. One that was about to start when the core stopped is not known by any
 * pid: it is waited for as long as a known one, counted from when it was about to start.
 *
 * A Remove and an Add run one command each, which can outlive the core too. They write a file with no entry in it (`old` null,
 * `openServerCommand`): only the trace of the command, for the next change of the server and the next start to wait for. Nothing
 * is ever put back from one, so a start after a Remove that was cut short leaves the server as the command left it, and one after
 * an Add does too. Such a file goes once its command can no longer run. A put back at a start writes its command into the file it
 * puts back, which stays until the entry is stored.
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
import { claudeJsonDirFor } from "../harness-config-root.ts";
import { withAccountConfigLock } from "../harness-mirror.ts";
import { classifyProcess, endVerified, readProcIdRetry, systemProcessTable, type ProcessTable } from "../host/process-tree.ts";
import type { ProcId } from "../host/protocol.ts";
import { isPlainDirBelow, readTextNoFollow } from "../no-follow.ts";
import { taskDirLexists } from "../task-dir-fs.ts";
import { isRepository } from "../claude-trust.ts";
import { makeConfigRead } from "./config-read.ts";
import { realFolderPath, recordedFolderKey, withSettingsPathLock } from "./settings-files.ts";
import type { WatchedCli } from "./claude-cli.ts";
import type { CliFolders, ConfigRead } from "./types.ts";

/** Below the data folder. */
export const SERVER_EDITS_DIR = "claude-ext-server-edits";
const FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
/** A definition Agetor writes is at most 1 MB (`servers.ts`); an old entry stored by hand may be bigger, and over this is refused. */
export const FILE_MAX_BYTES = 3 * 1024 * 1024;
const SCOPES: readonly ExtConfigScope[] = ["user", "local", "project"];
/** An edit runs three commands at most (remove, add, put back), and takes over the ones of earlier changes that may still run; more is not one of ours. */
const COMMANDS_OF_EDIT = 3;
const COMMANDS_MAX = 16;
/** Room for one noted command in a file, and the longest command line a note keeps: a longer one is known by its pid alone. */
const NOTE_MAX_BYTES = 16 * 1024;
const CMD_MAX_BYTES = NOTE_MAX_BYTES - 512;
/** How long a command an edit's last core left running is waited for, before it is ended. `claude mcp …` takes a second or two. */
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

/** The server an edit or a Remove is of. `repo`: the main checkout a local one is filed under, null when that could not be told. */
export interface ServerKey {
  harnessId: string;
  scope: ExtConfigScope;
  cwd: string | undefined;
  repo?: string | null;
  name: string;
  /** Where the account keeps its servers (`serversHomeOf`): two accounts on one folder have one set of them. */
  home?: string;
}

/** The folder of the account's `.claude.json`, which holds its servers. */
export const serversHomeOf = (harness: Parameters<typeof claudeJsonDirFor>[0]): string => path.resolve(claudeJsonDirFor(harness));

/** The keys an account's folder ({@link serversHomeOf}) goes by: as it is configured, and its real path, which a file records. */
const homeKeysOf = (account: string): ReadonlySet<string> => new Set([recordedFolderKey(account), recordedFolderKey(realFolderPath(account))]);

/**
 * Whether the folder a file records is the one an account keeps its servers in, without case where folders are case-blind. Two
 * spellings of one folder are one set of servers: a file holds the real path ({@link recordOf}), and only the account's folder is
 * resolved here. What a file says is compared as text: any program of the user can write one, and a lookup of a path of its
 * choosing would be made under Agetor's own identity.
 */
export const sameServersHome = (recorded: string, account: string): boolean => homeKeysOf(account).has(recordedFolderKey(recorded));

/** One edit under way. `cwd`: the folder the commands ran in, null for `user`. */
export interface ServerEditRecord {
  /** 1: written before `repo` and `commands` were; read with `repo` = `cwd` and no command. */
  version: 1 | 2;
  harnessId: string;
  scope: ExtConfigScope;
  cwd: string | null;
  /**
   * The key the server is filed under: the repository's main checkout for `local`, the folder for `project`, null for `user`, and
   * for a `local` one whose repository could not be told when the edit ran.
   */
  repo: string | null;
  name: string;
  /** Where the account kept its servers then (`ServerKey.home`); absent in older files and for `project`. */
  home?: string;
  /** The whole stored entry before the edit; after one that ended (`ended`), the one stored then. Null: the trace of a Remove's or an Add's command. */
  old: Record<string, unknown> | null;
  /** The edit ended as it should: the file stays only for a command it took over from an earlier change, which may still run. */
  ended?: true;
  /** The process that wrote it. `start` null: it could not be read, so a live pid of that number counts as the writer. */
  writer: { pid: number; start: string | null; cmd: string | null };
  /** Each `claude` command the change started, written before it was waited for. */
  commands: RecordedCommand[];
  /** When a command was about to start whose pid is not written yet; null when none is (absent in older files). */
  spawning?: number | null;
  at: number;
}

/** What a change of a server left behind. Never an entry's content. */
export interface LeftoverEdit {
  /**
   * "edit": one that stopped half way, or was not seen to end; the file holds the old entry. "taken-over": one that ended, with a
   * command of an earlier change that may still run; the file holds what is stored since. "command": the command of a Remove or an
   * Add that was not seen to end; the file holds no entry.
   */
  kind: "edit" | "taken-over" | "command";
  harnessId: string;
  scope: ExtConfigScope;
  name: string;
  file: string;
  /** Where the account kept its servers then, when the file says it: nothing is put back once it keeps them elsewhere. */
  home?: string;
  /** For a local one whose repository could not be told: the folder the change ran in. It may be of another repository than the one asked for. */
  ranIn?: string;
}

/** How long a command an edit left running is waited for before it is ended, and how often it is looked at. Tests only. */
interface WaitDeps {
  commandWaitMs?: number;
  pollMs?: number;
}

export interface JournalDeps extends WaitDeps {
  dataDir: string;
  /** Tests only. */
  table?: ProcessTable;
  now?: () => number;
}

/** How a file is told of the commands of the change it belongs to. */
export interface CommandNotes {
  /**
   * A `claude` command of the change is about to start: written into the file, with the time, before it starts. Its pid, once
   * noted, takes its place. Throws when it cannot be written: the command must not start then; nothing once the change has ended.
   */
  noteSpawning(): Promise<void>;
  /**
   * A `claude` command of the change was started, or its identity read: written into the file before the command is waited for.
   * Throws when it cannot be written; nothing once the change has ended.
   */
  noteCommand(id: { pid: number; start: string | null; cmd: string | null }): Promise<void>;
  /** A command of the change was seen to end: nothing has to ask the system about it any more. */
  noteExit(pid: number): void;
}

/** The command of a Remove or an Add. */
export interface OpenCommand extends CommandNotes {
  /** The change is over, however it ended: the file goes, or stays while its command may still run. Await it before the lock is let go. Never rejects. */
  done(): Promise<void>;
}

export interface OpenEdit extends CommandNotes {
  /** The file with the old entry, for a message that cannot put it back. */
  file: string;
  /**
   * The new entry (`stored`) or, without it, the old one is stored: the file goes. It stays, with what is stored now as the entry
   * to put back, while a command of the edit itself (one stopped, or given up on, whose work was seen done) or one taken over from
   * an earlier edit may still run. Await it before the lock is let go. Never rejects.
   */
  done(stored?: Record<string, unknown>): Promise<void>;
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

/**
 * What an earlier change of a server left could not be read: whether a command of it still runs, or an old entry waits, is not
 * known. Of which server it is neither: a file's name on disk says nothing about it.
 */
export class UnreadServerEdits extends Error {
  constructor(
    /** The file, or the folder of them all. */
    readonly path: string,
  ) {
    super("what earlier changes of a server left could not be read");
    this.name = "UnreadServerEdits";
  }
}

/** Files of this process's changes still under way: the list does not show the moment between their remove and their add as a failure. */
const underWay = new Set<string>();
/** Files of this process's changes that ended: none of their commands is about to start any more, whatever the file says (`spawning`). */
const endedHere = new Set<string>();
/** Files of a removed account whose commands are waited for right now, each as it was then (`idOf`): one wait per file is enough. */
const waitedFor = new Set<string>();

/** Tests only: how many files each of the marks above names. */
export const __journalMarksForTest = (): { underWay: number; endedHere: number; waitedFor: number } =>
  ({ underWay: underWay.size, endedHere: endedHere.size, waitedFor: waitedFor.size });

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
const repoKeyOf = (scope: ExtConfigScope, cwd: string | null, repo: string | null | undefined): string | null =>
  scope === "user" ? null : scope === "project" ? cwd : repo === undefined ? cwd : repo;

/**
 * Runs a change of one server alone among everything Agetor does to it. The account's lock, which the caller holds, is enough for
 * its own servers; a repository's are the folder's, and an edit, a Remove or a put back of another account works on the same file,
 * so those take the file's lock too, always inside the account's.
 */
export function withServerFileLock<T>(scope: ExtConfigScope, cwd: string | null | undefined, work: () => Promise<T>): Promise<T> {
  return scope === "project" && cwd ? withSettingsPathLock(path.join(cwd, ".mcp.json"), work) : work();
}

/**
 * Writes the old entry before an edit removes it. Throws when it cannot be written: the edit must not start then, since nothing
 * would bring the server back if the core stopped between its two commands. `old` is what is stored for the name right now, so
 * what earlier edits of the server left is out of date and goes once this file is written; a command of theirs that may still run
 * is taken over into it. `settled`: what `settleServerEdits` answered a moment ago. Throws as well when what earlier changes left
 * could not be read.
 */
export async function openServerEdit(deps: JournalDeps, a: ServerKey & { old: Record<string, unknown> }, settled?: SettledEdits): Promise<OpenEdit> {
  // The notes hold the wall clock's time, whatever `now` is.
  const earlier = await serverEditsRunning({ ...deps, now: undefined }, a, settled);
  // A file with more is not one of ours to the next start.
  if (earlier.commands.length > COMMANDS_MAX - COMMANDS_OF_EDIT) throw new Error("too many commands of earlier edits may still run");
  const record = await recordOf(deps, a, a.old, earlier);
  const file = await create(deps.dataDir, record);
  try {
    // Put back at a start, an older one would bring back a state from before what is stored now.
    dropServerEdits(deps.dataDir, a);
  } catch {
    // They could be read a moment ago, and of several files of a server only the newest counts.
  }
  const notes = notesOf(deps.dataDir, file, record, earlier);
  return {
    file,
    noteSpawning: notes.noteSpawning,
    noteCommand: notes.noteCommand,
    noteExit: notes.noteExit,
    done: async (stored) => {
      notes.end();
      // A command of its own that was seen to end is in the notes no more (`noteExit`).
      if (record.commands.length === 0 && earlier.spawning === null) {
        underWay.delete(file);
        drop(file);
        // A note written after this would bring the file back.
        await notes.written();
        drop(file);
        return;
      }
      await notes.written();
      try {
        record.commands = await commandsLeft(record.commands, deps, () => null);
        record.spawning = spawnLeftMs(earlier.spawning, { ...deps, now: undefined }) > 0 ? earlier.spawning : null;
        if (record.commands.length === 0 && record.spawning === null) drop(file);
        else {
          if (stored) record.old = stored;
          record.ended = true;
          await write(deps.dataDir, file, record);
        }
      } catch {
        // As it was last written it still names the commands, and an entry to put back.
      }
      underWay.delete(file);
    },
    left: () => {
      notes.end();
      underWay.delete(file);
    },
  };
}

/**
 * Writes the trace of the one command a Remove or an Add is about to run, before it runs. Throws when it cannot be written: the
 * command must not start then. What earlier changes of the server left stays as it is: the caller asks `serverEditsRunning`
 * first, and drops it (`dropServerEdits`) when the user's change makes it out of date.
 */
export async function openServerCommand(deps: JournalDeps, a: ServerKey): Promise<OpenCommand & { file: string }> {
  const record = await recordOf(deps, a, null);
  const file = await create(deps.dataDir, record);
  const notes = notesOf(deps.dataDir, file, record);
  return {
    file,
    noteSpawning: notes.noteSpawning,
    noteCommand: notes.noteCommand,
    noteExit: notes.noteExit,
    done: async () => {
      notes.end();
      await notes.written();
      // One whose end was seen is not asked about; one that was stopped, or given up on, may still run.
      const left = await commandsLeft(record.commands, deps, () => null).catch(() => record.commands);
      if (left.length === 0) drop(file);
      underWay.delete(file);
    },
  };
}

async function recordOf(
  deps: JournalDeps, a: ServerKey, old: ServerEditRecord["old"], earlier: Pick<ServerEditRecord, "commands" | "spawning"> = { commands: [], spawning: null },
): Promise<ServerEditRecord> {
  return {
    version: 2,
    harnessId: a.harnessId,
    scope: a.scope,
    cwd: a.cwd ?? null,
    repo: repoKeyOf(a.scope, a.cwd ?? null, a.repo),
    name: a.name,
    ...(a.home === undefined || a.scope === "project" ? {} : { home: realFolderPath(a.home) }),
    old,
    writer: await writerOf(deps.table),
    commands: earlier.commands,
    spawning: earlier.spawning,
    at: (deps.now ?? Date.now)(),
  };
}

const write = (dataDir: string, file: string, record: ServerEditRecord): Promise<unknown> =>
  atomicWriteFile(file, JSON.stringify(record), { root: dataDir, mode: 0o600 });

/** Writes a record into a file of its own, which is under way from then on. */
async function create(dataDir: string, record: ServerEditRecord): Promise<string> {
  // A file recovery cannot read would bring nothing back: the edit does not start. The notes of its commands need room as well.
  if (Buffer.byteLength(JSON.stringify(record), "utf8") > FILE_MAX_BYTES - COMMANDS_OF_EDIT * NOTE_MAX_BYTES) throw new ServerEditTooBig();
  const dir = folderOf(dataDir);
  // A new name each time: two changes at once, of one server or two, never share a file.
  const file = path.join(dir, `${randomUUID()}.json`);
  underWay.add(file);
  try {
    await write(dataDir, file, record);
    chmodSync(dir, 0o700);
    return file;
  } catch (err) {
    underWay.delete(file);
    drop(file);
    throw err;
  }
}

/** The notes of a change's commands in its file. `earlier`: what it took over from earlier changes, which stays beside them. */
function notesOf(
  dataDir: string, file: string, record: ServerEditRecord,
  earlier: { commands: RecordedCommand[]; spawning: number | null } = { commands: [], spawning: null },
): CommandNotes & { end(): void; written(): Promise<void> } {
  let ended = false;
  /** The commands this change started itself. */
  const own: RecordedCommand[] = [];
  const exited = new Set<number>();
  /** A process of an earlier command's pid that this change started is not that command: it has gone. */
  const noted = (): RecordedCommand[] => [...earlier.commands.filter((c) => !own.some((o) => o.pid === c.pid)), ...own.filter((c) => !exited.has(c.pid))];
  /** One write at a time, in the order the notes came. */
  let writing: Promise<void> = Promise.resolve();
  const note = (change: () => void): Promise<void> => {
    const next = writing.then(async () => {
      if (ended) return;
      change();
      await write(dataDir, file, record);
    });
    writing = next.catch(() => undefined);
    return next;
  };
  return {
    // The wall clock, whatever `now` is: a start compares it with its own clock, and with the start time of a real process.
    noteSpawning: () => note(() => void (record.spawning = Date.now())),
    noteCommand: ({ pid, start, cmd }) => note(() => {
      const id = { pid, start, cmd: cmd !== null && Buffer.byteLength(JSON.stringify(cmd), "utf8") > CMD_MAX_BYTES ? null : cmd };
      const known = own.find((c) => c.pid === id.pid);
      if (known) Object.assign(known, { start: id.start ?? known.start, cmd: id.cmd ?? known.cmd });
      else {
        own.push({ pid: id.pid, start: id.start, cmd: id.cmd, at: Date.now() });
        record.spawning = earlier.spawning;
      }
      record.commands = noted();
    }),
    // Not written by itself: after a crash, a start finds that the process of the pid has gone.
    noteExit: (pid) => {
      exited.add(pid);
      if (!ended) record.commands = noted();
    },
    end: () => {
      ended = true;
      // One taken over from an earlier change may still be about to start.
      if (earlier.spawning === null) endedHere.add(file);
    },
    written: () => writing,
  };
}

function drop(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    // One that is still there keeps what is known of it.
    if (!isMissing(err)) return;
  }
  endedHere.delete(file);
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

const isMissing = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(String((err as NodeJS.ErrnoException)?.code));

/**
 * A file's record as one of ours wrote it, else null. Nothing of what it says is trusted before this. `st`: the file as just
 * looked at. Throws when it could not be read: that says nothing about whose it is.
 */
function parseRecord(file: string, st: Pick<Stats, "size">): ServerEditRecord | null {
  if (st.size > FILE_MAX_BYTES) return null;
  const text = readTextNoFollow(file, { maxBytes: FILE_MAX_BYTES });
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(v) || (v.version !== 1 && v.version !== 2) || typeof v.harnessId !== "string" || v.harnessId === "") return null;
  if (!SCOPES.includes(v.scope as ExtConfigScope) || typeof v.name !== "string" || v.name === "") return null;
  // Claude takes an entry back only under a name it accepts for a new server; what a Remove wrote of any other name holds none.
  if (v.old !== null && !isValidMcpServerName(v.name)) return null;
  // `user` belongs to no folder; the other two only to an absolute one.
  if (v.scope === "user" ? v.cwd !== null : typeof v.cwd !== "string" || !path.isAbsolute(v.cwd)) return null;
  if (!(v.home === undefined || typeof v.home === "string")) return null;
  if (!(isObj(v.old) || (v.old === null && v.version === 2)) || !(v.ended === undefined || v.ended === true)) return null;
  if (!isObj(v.writer) || !Number.isInteger(v.writer.pid) || (v.writer.pid as number) <= 0) return null;
  const { start, cmd } = v.writer;
  if (!(start === null || typeof start === "string") || !(cmd === null || typeof cmd === "string") || typeof v.at !== "number") return null;
  const scope = v.scope as ExtConfigScope;
  const cwd = v.cwd as string | null;
  if (v.version === 1) {
    // Written before the repository and the commands were: the copy of its folder, with no command known to run.
    return { ...(v as unknown as ServerEditRecord), version: 1, repo: repoKeyOf(scope, cwd, undefined), commands: [] };
  }
  const repo = v.repo;
  if (scope === "user" ? repo !== null : scope === "project" ? repo !== cwd : repo !== null && (typeof repo !== "string" || !path.isAbsolute(repo))) return null;
  if (!Array.isArray(v.commands) || v.commands.length > COMMANDS_MAX || !v.commands.every(isRecordedCommand)) return null;
  if (!(v.spawning === undefined || v.spawning === null || (typeof v.spawning === "number" && Number.isFinite(v.spawning)))) return null;
  // The entry itself is not judged: it is what Claude stored, and `claude mcp add-json` decides again whether it takes it back.
  return v as unknown as ServerEditRecord;
}

function isRecordedCommand(c: unknown): c is RecordedCommand {
  return isObj(c) && Number.isInteger(c.pid) && (c.pid as number) > 1 && typeof c.at === "number"
    && (c.start === null || typeof c.start === "string") && (c.cmd === null || typeof c.cmd === "string");
}

/** A record without its entry. */
type Outline = Omit<ServerEditRecord, "old">;
/** What the list and a drop need of a record: never the old entry, which holds secrets, only whether there is one. */
type Envelope = Outline & { holds: "entry" | "command" };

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
  /** It is there and could not be read, so it may be any server's. Never remembered: the next look reads it again. */
  unread?: true;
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
function readRecord(file: string, full: boolean): Seen<Outline> {
  let st: Stats;
  try {
    st = lstatSync(file);
  } catch (err) {
    return { file, id: null, mtimeMs: isMissing(err) ? 0 : Infinity, record: null, ...(isMissing(err) ? {} : { unread: true as const }) };
  }
  if (!journalFileOk(st)) return { file, id: null, mtimeMs: 0, record: null };
  const id = idOf(st);
  const seen = { file, id, mtimeMs: st.mtimeMs };
  const known = envelopes.get(file);
  if (!full && known?.id === id) return { ...seen, record: known.envelope };
  let record: ServerEditRecord | null;
  try {
    record = parseRecord(file, st);
  } catch (err) {
    return isMissing(err) ? { file, id: null, mtimeMs: 0, record: null } : { ...seen, record: null, unread: true };
  }
  if (full) return { ...seen, record };
  const envelope: Envelope | null = record && {
    version: record.version, harnessId: record.harnessId, scope: record.scope, cwd: record.cwd, repo: record.repo, name: record.name,
    writer: record.writer, commands: record.commands, spawning: record.spawning ?? null, at: record.at,
    ...(record.ended ? { ended: true as const } : {}), ...(record.home === undefined ? {} : { home: record.home }), holds: record.old === null ? "command" : "entry",
  };
  envelopes.set(file, { id, envelope });
  return { ...seen, record: envelope };
}

/**
 * The server a record is of: several files of one key are edits of one server, of which the newest counts. A local server is the
 * account's for the repository (for the folder, when the repository could not be told), a repository's own the folder's alone.
 * An account is the folder it keeps its servers in, where the file says it. `repo`: the repository, where a start has worked it out.
 */
const keyOf = (r: Outline, repo: string | null = r.repo): string => {
  const account = r.home === undefined ? r.harnessId : recordedFolderKey(r.home);
  return JSON.stringify(r.scope === "project" ? ["project", r.cwd, r.name] : [account, r.scope, r.scope === "user" ? null : (repo ?? r.cwd), r.name]);
};

/**
 * Every file of ours with its record, oldest edit first. Two edits in the same millisecond are told apart by when their file
 * was written, and only then by its random name. Throws `UnreadServerEdits` when the folder is there and could not be listed.
 */
function readAll(dataDir: string, full: true): Seen<ServerEditRecord>[];
function readAll(dataDir: string, full: false): Seen<Envelope>[];
function readAll(dataDir: string, full: boolean): Seen<Outline>[] {
  const files = listFiles(dataDir);
  const dir = folderOf(dataDir);
  const there = new Set(files);
  for (const known of [envelopes, endedHere]) for (const file of known.keys()) if (path.dirname(file) === dir && !there.has(file)) known.delete(file);
  const all = files.map((file) => (full ? readRecord(file, true) : readRecord(file, false)));
  return all.sort((a, b) => (a.record?.at ?? 0) - (b.record?.at ?? 0) || a.mtimeMs - b.mtimeMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The newest file with an entry of each server, by `keyOf`: a trace of a command says nothing about what was stored. */
function newestOf<R extends Outline>(all: Seen<R>[], holdsEntry: (record: R) => boolean, keyIn: (file: string, record: R) => string = (_f, r) => keyOf(r)): Map<string, string> {
  const newest = new Map<string, string>();
  // Oldest first: the last one of a key is its newest.
  for (const { file, record } of all) if (record && holdsEntry(record)) newest.set(keyIn(file, record), file);
  return newest;
}

function listFiles(dataDir: string): string[] {
  const dir = folderOf(dataDir);
  try {
    lstatSync(dir);
    if (!isPlainDirBelow(dataDir, dir)) return [];
    return readdirSync(dir).filter((n) => FILE_RE.test(n)).sort().map((n) => path.join(dir, n));
  } catch (err) {
    if (isMissing(err)) return [];
    throw new UnreadServerEdits(dir);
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

export interface RecoverDeps extends WaitDeps {
  dataDir: string;
  cli: WatchedCli & CliFolders;
  getHarness(id: string): Promise<Harness | null | undefined>;
  /**
   * Every account (`harnesses.list()`): an edit of an account that no longer exists is put back through another Claude account that
   * keeps its servers in the same folder. Required: leaving it out would drop such a copy as nobody's (R7-N3).
   */
  accounts: () => Promise<readonly Harness[]>;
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
  now?: () => number;
}

/**
 * What changes of servers left behind (`LeftoverEdit.kind`): of the files with an entry one per server, its newest. A user's server of these accounts; a
 * local one of these accounts and of one of these repositories (`repos`, keys Claude files a repository's servers under) or
 * folders, and one whose repository could not be told in any folder (`ranIn`): no other list would show it; a repository's own of
 * one of these folders, whichever account's edit left it. A user's or local server is of an account when that account wrote it, or
 * keeps its servers in the folder it was written in (`ShownAccount.home`), whether or not the account that wrote it still exists:
 * two accounts on one folder have one set of servers (R4-S16, R7-S1). Not a change this process still has under way: between its
 * remove and its add the name is missing on purpose. A file that cannot be read now is left out: a later look shows it.
 */
export function leftoverServerEdits(dataDir: string, accounts: readonly ShownAccount[], folders: readonly string[], repos: readonly string[] = []): LeftoverEdit[] {
  let all: Seen<Envelope>[];
  try {
    all = readAll(dataDir, false);
  } catch {
    return [];
  }
  const newest = newestOf(all, (r) => r.holds === "entry");
  // Resolved once for the whole list, which is read on every poll of the manager.
  const shown = accounts.map((a) => ({ id: a.id, keys: a.home === null || all.length === 0 ? null : homeKeysOf(a.home) }));
  const ofShown = (r: Envelope): boolean =>
    shown.some((a) => a.id === r.harnessId || (a.keys !== null && r.home !== undefined && a.keys.has(recordedFolderKey(r.home))));
  return all.flatMap(({ file, record: r }) => {
    if (!r || (r.holds === "entry" && newest.get(keyOf(r)) !== file) || underWay.has(file)) return [];
    const here = r.scope === "project"
      ? r.cwd !== null && folders.includes(r.cwd)
      : ofShown(r) && (r.scope === "user" || [...folders, ...repos].includes(r.repo!) || folders.includes(r.cwd!));
    const anywhere = !here && r.scope === "local" && r.repo === null && r.holds === "entry" && folders.length > 0 && ofShown(r);
    if (!here && !anywhere) return [];
    return [{
      kind: r.holds === "command" ? "command" : r.ended ? "taken-over" : "edit", harnessId: r.harnessId, scope: r.scope, name: r.name, file,
      ...(r.home === undefined ? {} : { home: r.home }), ...(anywhere ? { ranIn: r.cwd! } : {}),
    }];
  });
}

/** An account a window shows servers of. `home`: where it keeps them ({@link serversHomeOf}); null lists only what it wrote itself. */
export interface ShownAccount {
  id: string;
  home: string | null;
}

/**
 * Whether a record is of the server `a` names (`keyOf`); a local one also when it ran in the same folder, as a file from before
 * `repo` was written did. An account's own copies stay its own when its folder was changed, and another account that keeps its
 * servers in the same folder changes the same ones. `homes`: the keys of that folder (`homeKeysOf`), null when none was given.
 */
function sameServer(r: Envelope, a: ServerKey, homes: ReadonlySet<string> | null): boolean {
  if (r.scope !== a.scope || r.name !== a.name) return false;
  const cwd = a.cwd ?? null;
  if (r.scope === "project") return r.cwd === cwd;
  if (r.harnessId !== a.harnessId && (r.home === undefined || homes === null || !homes.has(recordedFolderKey(r.home)))) return false;
  return r.scope === "user" || (r.repo !== null && r.repo === repoKeyOf("local", cwd, a.repo)) || r.cwd === cwd;
}

/**
 * The files earlier changes of a server left, of which no command can still run, by what each was when it was looked at (`idOf`).
 */
export type SettledEdits = ReadonlySet<string>;

/**
 * `repoUnknown`: the files of a local server of that name whose repository could not be told count as well, whichever folder their
 * change ran in, for a Remove of one the list shows (`LeftoverEdit.ranIn`): waited for, asked about and dropped as this server's own.
 */
export interface WhichEdits {
  repoUnknown?: boolean;
}

/**
 * What earlier changes left of this server; not one this process still has under way. Throws `UnreadServerEdits` when a file could
 * not be read: it may be this server's, and taken for nothing, its old entry would come back at a start after a Remove.
 */
function leftOf(dataDir: string, a: ServerKey, o: WhichEdits = {}): (Seen<Envelope> & { record: Envelope })[] {
  const all = readAll(dataDir, false).filter((s) => !underWay.has(s.file));
  const unread = all.find((s) => s.unread);
  if (unread) throw new UnreadServerEdits(unread.file);
  const homes = a.home === undefined || all.length === 0 ? null : homeKeysOf(a.home);
  const anywhere = (r: Envelope): boolean =>
    o.repoUnknown === true && a.scope === "local" && r.repo === null && r.cwd !== null && sameServer(r, { ...a, cwd: r.cwd }, homes);
  return all.filter((s): s is Seen<Envelope> & { record: Envelope } => s.record !== null && (sameServer(s.record, a, homes) || anywhere(s.record)));
}

/** Whether a command of this file was about to start when its core stopped. A file of an edit that ended in this process has none. */
const spawningOf = (s: { file: string; record: Envelope }): number | null => (endedHere.has(s.file) ? null : (s.record.spawning ?? null));

/**
 * Before a change of a server: waits until no command of its earlier changes can still run, and ends one that takes
 * longer than such a command gets from its own start (`commandWaitMs`), through `endVerified`. The user has decided about the
 * server again, so what such a command would still do is out of date. Call it before the account's lock is taken: it may take
 * that long. The files it could settle are the answer; nothing is dropped here. Never rejects: what could not be read settles
 * nothing, and the change is refused where it asks again (`serverEditsRunning`).
 */
export async function settleServerEdits(deps: JournalDeps, a: ServerKey, o: WhichEdits = {}): Promise<SettledEdits> {
  const settled = new Set<string>();
  let left: ReturnType<typeof leftOf>;
  try {
    left = leftOf(deps.dataDir, a, o);
  } catch {
    return settled;
  }
  await Promise.all(left.map(async (seen) => {
    await sleep(spawnLeftMs(spawningOf(seen), deps));
    const running = await commandsLeft(seen.record.commands, deps, (c) => leftMs(c.at, deps)).catch(() => seen.record.commands);
    if (running.length === 0 && seen.id !== null) settled.add(seen.id);
  }));
  return settled;
}

/** What of a server's earlier changes may still run right now, without waiting for it. `settled`: the files looked at before. Throws `UnreadServerEdits`. */
export async function serverEditsRunning(
  deps: JournalDeps, a: ServerKey, settled: SettledEdits = new Set(), o: WhichEdits = {},
): Promise<{ commands: RecordedCommand[]; spawning: number | null }> {
  const open = leftOf(deps.dataDir, a, o).filter((s) => s.id === null || !settled.has(s.id));
  const commands = await commandsLeft(open.flatMap((s) => s.record.commands), deps, () => null);
  const now = (deps.now ?? Date.now)();
  // Not later than now: a stamp of a clock that was set back since would be waited for again and again.
  const spawning = open.map(spawningOf).filter((at): at is number => spawnLeftMs(at, deps) > 0).map((at) => Math.min(at, now));
  return { commands, spawning: spawning.length > 0 ? Math.max(...spawning) : null };
}

/**
 * What is stored for this server is what the user decided last, and an old entry an earlier edit left behind must not come back
 * at the next start. Changes still under way keep theirs. Ask `serverEditsRunning` first, about the same files (`o`): a file whose
 * command may still run is the only trace of it. How many files with an entry went. Throws `UnreadServerEdits`, with nothing dropped.
 */
export function dropServerEdits(dataDir: string, a: ServerKey, o: WhichEdits = {}): number {
  const left = leftOf(dataDir, a, o);
  for (const { file } of left) drop(file);
  return left.filter((l) => l.record.holds === "entry").length;
}

/**
 * The account was removed from Agetor: nothing would put its servers back any more (its own folder stays as it was, Agetor no
 * longer runs it), so the copies only it had go now, secrets included. Only a file whose command may still run stays until that
 * one has ended, or for the next start, which drops it then. Three kinds wait for the next start instead, secrets included: a
 * repository's own server's copy, which is the folder's and goes back with another Claude account; one of a folder another account
 * keeps its servers in (`others`, see `dropEditsOf`), which goes back through that account; and one such copy kept earlier for an
 * account removed since, which this removal leaves as another account's (`dropEditsOf` looks at the removed account's own files
 * alone), and which that start drops when no account keeps its servers in that folder any more (R7-N1). A put back or an edit of
 * the account that is under way may write its file again, so they are looked at once more when it has let go of the account's
 * lock. Never throws.
 */
export function dropHarnessServerEdits(
  dataDir: string, harnessId: string,
  over: Omit<JournalDeps, "dataDir"> & Pick<RecoverDeps, "lockAccount"> & { others: readonly string[] | null },
): void {
  const { lockAccount = withAccountConfigLock, others, ...rest } = over;
  const deps: JournalDeps = { dataDir, ...rest };
  dropEditsOf(deps, harnessId, others);
  void lockAccount(harnessId, async () => dropEditsOf(deps, harnessId, others)).catch(() => undefined);
}

/**
 * `others`: where the remaining Claude accounts keep their servers ({@link serversHomeOf}); null when that could not be told. An
 * account's user or local copy of a folder another account still uses is that one's too: it stays for the next start, which puts
 * it back through that account (R4-S16's rule, R6-S4). Not knowing keeps every copy that names its folder.
 */
function dropEditsOf(deps: JournalDeps, harnessId: string, others: readonly string[] | null): void {
  let all: Seen<Envelope>[];
  try {
    all = readAll(deps.dataDir, false);
  } catch {
    // The next start finds an account it does not know, and drops them then.
    return;
  }
  const inUse = others === null ? null : others.map(homeKeysOf);
  for (const { file, id, record } of all) {
    if (record?.harnessId !== harnessId || record.scope === "project" || underWay.has(file)) continue;
    const { home } = record;
    if (home !== undefined && (inUse === null || inUse.some((keys) => keys.has(recordedFolderKey(home))))) continue;
    const spawnMs = spawnLeftMs(spawningOf({ file, record }), deps);
    if (record.commands.length === 0 && spawnMs === 0) {
      drop(file);
      continue;
    }
    // The removal looks twice: a file written again in between is another one, whose commands nobody waits for yet.
    const wait = `${file}\0${id}`;
    if (waitedFor.has(wait)) continue;
    waitedFor.add(wait);
    void (async () => {
      await sleep(spawnMs);
      if ((await commandsLeft(record.commands, deps, (c) => leftMs(c.at, deps))).length === 0 && stillSame(file, id)) drop(file);
    })().catch(() => undefined).finally(() => waitedFor.delete(wait));
  }
}

/**
 * At the start of a core. First the traces of a Remove's and an Add's command: one whose command can no longer run, waited for
 * and ended like an edit's, goes, and nothing is put back for it. Then each edit that stopped between its two commands. A name that is stored now, as either definition,
 * needs nothing; a missing one gets its old entry back. Of several edits of one server only the newest is looked at: each older
 * one was written while the next one's entry was stored. A file stays when the entry could not be put back, for the next start
 * and for the list, which names it. Never throws.
 */
export async function recoverServerEdits(deps: RecoverDeps): Promise<void> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const given = deps.config ?? makeConfigRead();
  const config = { readStoredServer: given.readStoredServer, resolveRepoRoots: given.resolveRepoRoots ?? makeConfigRead().resolveRepoRoots };
  try {
    const all = readAll(deps.dataDir, true);
    // Of one server, a file that knows the repository and one that could not tell it have one key: else each would be its newest.
    const repos = await reposOf(all, config, deps.folderExists ?? taskDirLexists);
    const keyIn = (file: string, r: ServerEditRecord): string => keyOf(r, repos.get(file) ?? r.repo);
    const newest = newestOf(all, (r) => r.old !== null, keyIn);
    const settled = new Set<string>();
    /** Servers with a Remove's or an Add's command that may still run: what is stored says nothing yet. */
    const waiting = new Set<string>();
    /** The newest file that could not be read: what is older than it may be out of date by it. */
    const unread = all.reduce((at, s) => (s.unread ? Math.max(at, s.mtimeMs) : at), -Infinity);
    await Promise.all(all.map(async ({ file, id, record }) => {
      if (record === null || record.old !== null) return;
      if (await commandsOver(deps, record, file, log).catch(() => false)) {
        if (stillSame(file, id)) drop(file);
      } else waiting.add(keyIn(file, record));
    }));
    for (const { file, id, mtimeMs, record, unread: failed } of all) {
      if (failed) {
        log(`[agetor:claude-ext] ${path.basename(file)} in ${SERVER_EDITS_DIR} could not be read; the next start looks again`);
        continue;
      }
      if (!record) {
        log(`[agetor:claude-ext] ${path.basename(file)} in ${SERVER_EDITS_DIR} is not one of Agetor's server edits: left alone`);
        continue;
      }
      const { old } = record;
      const key = keyIn(file, record);
      if (old === null || newest.get(key) !== file || waiting.has(key)) continue;
      if (mtimeMs <= unread) {
        log(`[agetor:claude-ext] the old entry of "${record.name}" is not put back now, for a newer file of a server change could not be read; it stays in ${file}`);
        continue;
      }
      const done = await recoverOne(deps, config, { file, id, record: { ...record, old }, repo: repos.has(file) ? repos.get(file) : record.repo }).catch((err: unknown) => {
        log(`[agetor:claude-ext] the server "${record.name}" could not be put back after an edit that stopped half way (${err instanceof Error ? err.name : "unknown error"}); its old entry stays in ${file}`);
        return false;
      });
      if (done) settled.add(key);
    }
    // The newest one of their server is settled: what they hold is older than what is stored. One that went meanwhile, or is
    // another file now, is not the one read.
    for (const { file, id, record } of all) if (record && record.old !== null && settled.has(keyIn(file, record)) && newest.get(keyIn(file, record)) !== file && stillSame(file, id)) drop(file);
  } catch (err) {
    log(`[agetor:claude-ext] server edits that stopped half way were not looked at: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}

/**
 * Whether no command of a file can still run, once each had its time and was ended after that. False also while the process that
 * wrote the file runs: it is that one's.
 */
async function commandsOver(deps: RecoverDeps, record: ServerEditRecord, file: string, log: (line: string) => void): Promise<boolean> {
  if (await writerLives(record.writer, deps.table ?? systemProcessTable())) return false;
  // A command that was about to start when its core stopped has no pid written: it may run, and may still change what is stored.
  await sleep(spawnLeftMs(record.spawning ?? null, deps));
  if ((await commandsLeft(record.commands, deps, (c) => leftMs(c.at, deps))).length === 0) return true;
  log(record.old === null
    ? `[agetor:claude-ext] a command that adds or removes the server "${record.name}" may still run, and could not be ended; the next start looks again (${file})`
    : `[agetor:claude-ext] a command of an edit of "${record.name}" that stopped half way may still run, and could not be ended; its old entry stays in ${file}, and the next start looks again`);
  return false;
}

/**
 * True when this start settled the server: the entry is stored, was put back, or has nothing left to go back into. False when it
 * is not settled, and when the file went or became another since it was read: a Remove or an edit decided the name meanwhile,
 * and the old entry in hand is out of date.
 */
async function recoverOne(
  deps: RecoverDeps, config: Pick<ConfigRead, "readStoredServer">,
  /** `repo`: what `reposOf` says of it; undefined when that is not known. */
  seen: Pick<Seen<ServerEditRecord>, "file" | "id"> & { record: ServerEditRecord & { old: Record<string, unknown> }; repo: string | null | undefined },
): Promise<boolean> {
  const { file, id, record, repo } = seen;
  const log = deps.log ?? ((line: string) => console.warn(line));
  // What is stored says nothing while a command of the edit may still change it.
  if (!(await commandsOver(deps, record, file, log))) return false;
  let restored = false;
  let dropped = false;
  // A repository's own server belongs to no account: another Claude account can put it back. So can an account that keeps its
  // servers in the folder of the one that went (R6-S4): they are its servers too.
  const sharing = async (home: string): Promise<Harness | null | "unknown"> => {
    try {
      const all = await deps.accounts();
      return all.find((h) => h.kind === "claude-code" && h.id !== record.harnessId && sameServersHome(home, serversHomeOf(h))) ?? null;
    } catch {
      return "unknown";
    }
  };
  let harness = (await deps.getHarness(record.harnessId)) ?? (record.scope === "project" ? await deps.getHarness("claude-code") : null);
  if (!harness && record.home !== undefined) {
    const other = await sharing(record.home);
    if (other === "unknown") {
      log(`[agetor:claude-ext] the account of an edit of "${record.name}" that stopped half way no longer exists, and the accounts that may share its folder could not be listed; its old entry stays in ${file}`);
      return false;
    }
    harness = other;
  }
  if (!harness) {
    // Agetor no longer runs that account: nothing would put the entry back into its configuration.
    if (!stillSame(file, id)) return false;
    log(`[agetor:claude-ext] the account of an edit of "${record.name}" that stopped half way no longer exists; its old entry is dropped`);
    drop(file);
    return true;
  }
  if (record.home !== undefined && !sameServersHome(record.home, serversHomeOf(harness))) {
    // What is missing there is missing there: in the folder the account has now, the entry would be a server nobody added.
    log(`[agetor:claude-ext] the account of an edit of "${record.name}" that stopped half way keeps its servers in another folder now; its old entry stays in ${file}`);
    return false;
  }
  const exists = deps.folderExists ?? taskDirLexists;
  if (repo === undefined) {
    log(`[agetor:claude-ext] the repository of an edit of "${record.name}" that stopped half way cannot be told, for the folder it ran in is gone or git could not say it; its old entry stays in ${file}`);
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
  await (deps.lockAccount ?? withAccountConfigLock)(harness.id, () => withServerFileLock(record.scope, cwd, () => deps.cli.during(cwd, async () => {
    // The file was read before this lock. Meanwhile a Remove of the leftover may have dropped it, or an edit that started may have
    // dropped it for its own, both under this lock: the entry in hand would bring back what the user decided against.
    if (!stillSame(file, id)) {
      log(`[agetor:claude-ext] the server "${record.name}" was removed or changed while this start looked at it; it is left as it is`);
      return;
    }
    // From here on this put back writes the file, so nobody else drops it: a removal of the account asks again once the lock is free.
    underWay.add(file);
    // Under the repository of the edit, never one asked for again: git may not say it now, and the entry would look missing.
    const stored = (): Promise<unknown> => config.readStoredServer(harness, record.scope, record.name, cwd, record.scope === "local" ? home : undefined);
    if ((await stored()) !== null) {
      drop(file);
      dropped = true;
      return;
    }
    // This core's command now, which can outlive it as the edit's could: the file is told of it like of those.
    const notes = notesOf(deps.dataDir, file, { ...record, version: 2, repo, writer: await writerOf(deps.table), commands: [], spawning: null });
    const res = await deps.cli.run(harness, {
      beforeSpawn: notes.noteSpawning,
      onSpawn: notes.noteCommand,
      onExit: notes.noteExit,
      args: ["mcp", "add-json", record.name, "-", "--scope", record.scope],
      stdin: JSON.stringify(record.old),
      ...(cwd === undefined ? {} : { cwd }),
      secrets: mcpSecretValues(record.old),
      restores: true,
    }).finally(async () => {
      notes.end();
      await notes.written();
    });
    // Stopped before it answered: a stored name tells it was done, since that command can only add. A missing one tells nothing
    // yet, for the stopped command may still store it: the file stays, and the next start looks again.
    if (res.ok || (await stored()) !== null) {
      log(`[agetor:claude-ext] the server "${record.name}" was put back as it was before an edit that stopped half way; a sign-in or client secret it had must be given again`);
      drop(file);
      restored = dropped = true;
      return;
    }
    log(res.unknown
      ? `[agetor:claude-ext] putting back the server "${record.name}" after an edit that stopped half way did not end in sight, so whether it is back is not known; its old entry stays in ${file}, and the next start looks again`
      : `[agetor:claude-ext] the server "${record.name}" could not be put back after an edit that stopped half way; its old entry stays in ${file}`);
  }).finally(() => void underWay.delete(file))));
  if (restored) deps.onRestored?.(harness.id);
  return dropped;
}

/**
 * The key a record's server is filed under (`ServerEditRecord.repo`). A file from before it was written (version 1), or of an edit
 * that could not tell it, holds only the folder the edit ran in: a local server's repository is worked out from it as an edit does
 * now, and is not known (undefined) when that folder is gone or cannot be looked at, or git cannot say it, for then the file would
 * be judged by a folder its entry never lived in. The list shows such a copy in every task of the account (`LeftoverEdit.ranIn`).
 */
async function repoOfRecord(
  record: ServerEditRecord, config: Pick<ConfigRead, "resolveRepoRoots">, exists: (folder: string) => Promise<boolean | null>,
): Promise<string | null | undefined> {
  if (record.scope !== "local" || record.cwd === null || (record.version !== 1 && record.repo !== null)) return record.repo;
  if ((await exists(record.cwd)) !== true) return undefined;
  const repo = await config.resolveRepoRoots(record.cwd, { known: true }).catch(() => "unknown" as const);
  if (repo === "unknown") return undefined;
  // Not in a repository: Claude files it under the folder itself.
  return isRepository(repo) ? repo.main : record.cwd;
}

/**
 * The repository of each local file that does not say it (`repoOfRecord`), by file; undefined where it cannot be told. A file that
 * does say it, of a change in the same folder, says it for the others of that folder too, also once the folder is gone.
 */
async function reposOf(
  all: readonly Seen<ServerEditRecord>[], config: Pick<ConfigRead, "resolveRepoRoots">, exists: (folder: string) => Promise<boolean | null>,
): Promise<Map<string, string | null | undefined>> {
  const records = all.flatMap(({ file, record }) => (record?.scope === "local" ? [{ file, record }] : []));
  const says = (r: ServerEditRecord): boolean => r.version !== 1 && r.repo !== null;
  const byFolder = new Map(records.filter((r) => says(r.record)).map((r) => [r.record.cwd, r.record.repo]));
  const asked = new Map<string | null, Promise<string | null | undefined>>();
  const repos = new Map<string, string | null | undefined>();
  await Promise.all(records.filter((r) => !says(r.record)).map(async ({ file, record }) => {
    const known = byFolder.get(record.cwd);
    if (known === undefined && !asked.has(record.cwd)) asked.set(record.cwd, repoOfRecord(record, config, exists).catch(() => undefined));
    repos.set(file, known ?? (await asked.get(record.cwd)));
  }));
  return repos;
}

const sleep = (ms: number): Promise<void> => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * What is left of the time a command gets (`commandWaitMs`) that was started at `at`. Never more than that time from now: a clock
 * that was set back since would otherwise make the wait as long as the step back.
 */
function leftMs(at: number, deps: WaitDeps & { now?: () => number }): number {
  const wait = deps.commandWaitMs ?? COMMAND_WAIT_MS;
  return Math.min(wait, Math.max(0, at + wait - (deps.now ?? Date.now)()));
}

/**
 * How long a command that was about to start (`spawning`) may still run: as long as a known one gets, counted from then. Its pid
 * was never written, so nothing tells whether it runs, and nothing may be signalled.
 */
const spawnLeftMs = (spawning: number | null, deps: WaitDeps & { now?: () => number }): number => (spawning === null ? 0 : leftMs(spawning, deps));

/**
 * The commands that may still run once each had `waitOf` to end by itself and, after that, was ended through `endVerified`; with
 * `waitOf` null they are only looked at. One that is still there, or cannot be told, is in the answer: only a process whose pid,
 * start time and command line all match is ever signalled, so one known by its pid alone, or one that cannot be looked at, is
 * left alone. The wait is counted by the steady clock, which nobody sets.
 */
async function commandsLeft(
  commands: readonly RecordedCommand[], deps: WaitDeps & { table?: ProcessTable }, waitOf: (c: RecordedCommand) => number | null,
): Promise<RecordedCommand[]> {
  const table = deps.table ?? systemProcessTable();
  const poll = deps.pollMs ?? COMMAND_POLL_MS;
  const mayRun = await Promise.all(commands.map(async (c) => {
    const wait = waitOf(c);
    const deadline = performance.now() + (wait ?? 0);
    let seen = await lookAtCommand(c, table);
    while (seen.kind !== "gone" && performance.now() < deadline) {
      await sleep(poll);
      seen = await lookAtCommand(c, table);
    }
    if (seen.kind === "gone") return false;
    if (seen.kind !== "runs" || wait === null) return true;
    // A `claude mcp` command an edit of the core ran is no work of an agent's, so the rule that no clock ends such work
    // (docs/architecture/agent-host.md) does not hold it; `CliLifecycle.settle` in claude-cli.ts ends one at a quit the same way.
    const ended = await endVerified(seen.id, { table, pollMs: poll, unverifiedWaitMs: poll });
    return ended.kind !== "gone" && ended.kind !== "ended" && ended.kind !== "went-by-itself";
  }));
  return commands.filter((_, i) => mayRun[i]);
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
