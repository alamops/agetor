// In-memory manager for the interactive terminal tabs of a task or a project.
//
// Each tab is a real PTY spawned via Bun's native terminal support
// (`Bun.spawn` with a `terminal` option, shipped in Bun 1.3.5) — NOT node-pty,
// which loads under Bun but whose libuv-based read loop never delivers data
// here (verified by spike). Bun.Terminal uses openpty(3) directly, so output,
// resize, and raw-mode all work without a native module.
//
// State is intentionally NOT persisted: the PTYs are children of this Bun
// process and die with it, so a durable list would be stale at boot (same
// rationale as `interactions.ts`). The open-tab count is surfaced on the Task
// payload via `countTerminals`, mirroring `pendingInteractionCount`.
//
// Import-cycle note: db.ts imports
// `countTerminals` from here. That is safe ONLY because every cross-module
// access happens inside a function body (never at module top level) — keep it
// that way, exactly like the db.ts ↔ interactions.ts cycle.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import type { Task, TerminalTab } from "../shared/types.ts";
import { crewFileScopes } from "../shared/crew-lead.ts";
import { isMultiRepoTask } from "../shared/multi-repo.ts";
import { crews, tasks } from "./db-async.ts";
import { childEnv } from "./core-spawn.ts";
import { defaultTerminalShellArgv } from "./platform.ts";
import { noteDecorationChanged } from "./task-decoration-rev.ts";
// NOTE: worktree.ts is imported *dynamically* inside createTerminal, not at
// the top level. worktree.ts reads db.ts's `dataDir` at module init; importing
// it statically here would pull that read into db.ts's own init chain (db.ts →
// terminals.ts → worktree.ts → db.ts) and crash with a TDZ "Cannot access 'db'
// before initialization". The `tasks` import above is fine because it's only
// touched inside function bodies (same lazy contract as interactions.ts).

/** Cap per task, and per project, so a runaway loop of "+" clicks can't fork-bomb the box. */
const MAX_TERMINALS = 8;

/** `createTerminal`'s refusal for an archived task (archive closes a task's
 *  terminals and tears its worktree down). Exported for the tests. */
export const ARCHIVED_TERMINAL_ERROR = "task is archived — unarchive it to open a terminal";

/** `createTerminal`'s refusal while a delete (or another teardown) of the task
 *  is in flight. Exported for the tests. */
export const TEARDOWN_TERMINAL_ERROR = "task is being deleted";

/** `createCrewTerminal`'s refusal for an archived project (archiving closes its
 *  terminals). Exported for the tests. */
export const ARCHIVED_CREW_TERMINAL_ERROR = "The project is archived. Unarchive it to open a terminal.";

/** Recent-output ring buffer size. Replayed to a (re)connecting socket so
 *  reopening the sidebar or switching back to a tab restores scrollback
 *  without persisting anything. ~256 KB is plenty for a screen of history. */
const RING_BUFFER_BYTES = 256 * 1024;

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/** Attached to each upgraded WebSocket so the server's ws handlers know which
 *  terminal a socket belongs to. */
export interface TerminalSocketData {
  terminalId: string;
}

type TerminalWebSocket = ServerWebSocket<TerminalSocketData>;

interface Size {
  cols: number;
  rows: number;
}

/** What a phone that shows a terminal hears of it (docs/architecture/phone-terminal.md). */
export interface PhoneScreen {
  data(chunk: Uint8Array): void;
  /** `gone`: the shell ended. `taken`: somebody wants it back at the computer. `replaced`: another phone shows it. Nothing comes after it. */
  end(reason: "gone" | "taken" | "replaced"): void;
}

/** What it can do with it. */
export interface PhoneHold {
  size(): Size;
  /** The output that a panel would get when it connects. */
  recent(): Uint8Array;
  write(data: string): void;
  resize(size: Size): void;
  /** A panel on the computer shows it too, and answers what programs ask their terminal. */
  hasPanel(): boolean;
  release(): void;
}

interface TerminalEntry {
  id: string;
  /** Whose it is: a task's, or a project's (`crewId`). The other one is null. */
  taskId: string | null;
  crewId: string | null;
  title: string;
  cwd: string;
  createdAt: number;
  proc: Bun.Subprocess;
  term: Bun.Terminal;
  cols: number;
  rows: number;
  /** Ring of recent output chunks; total length bounded by RING_BUFFER_BYTES. */
  buffer: Uint8Array[];
  bufferBytes: number;
  sockets: Set<TerminalWebSocket>;
  /** The size that the panel wants. While a phone shows the terminal, its size counts. */
  panelSize: Size | null;
  phone: { name: string; screen: PhoneScreen } | null;
  exited: boolean;
  exitCode: number | null;
  /** Workspace subdirectory this shell sits in (multi-repo tasks), or the short
   *  name of the project's folder it was opened in. */
  repoName?: string | null;
}

const terminals = new Map<string, TerminalEntry>();
/** In-flight `createTerminal` reservations per task. Counted against the cap
 *  alongside live terminals so two concurrent creates can't both slip past it
 *  during the async `prepareWorkdir` window. */
const inFlight = new Map<string, number>();
/** Monotonic label counter per task or project, so tab numbers never collide or get
 *  reused after a close (e.g. closing "Terminal 2" then creating won't mint a
 *  second "Terminal 3"). Reset when a task's terminals are all torn down, and
 *  for a project when none is open. */
const labelSeq = new Map<string, number>();

const listeners = new Set<() => void>();

/** Hears that a terminal was opened or is gone. */
export function onTerminalsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function changed(e: TerminalEntry): void {
  // A task shows how many of its terminals are open.
  if (e.taskId) noteDecorationChanged(e.taskId);
  for (const fn of [...listeners]) fn();
}

function toTab(e: TerminalEntry): TerminalTab {
  return {
    id: e.id,
    taskId: e.taskId,
    crewId: e.crewId,
    title: e.title,
    cwd: e.cwd,
    createdAt: e.createdAt,
    ...(e.repoName ? { repoName: e.repoName } : {}),
  };
}

function appendToBuffer(e: TerminalEntry, chunk: Uint8Array): void {
  e.buffer.push(chunk);
  e.bufferBytes += chunk.byteLength;
  while (e.bufferBytes > RING_BUFFER_BYTES && e.buffer.length > 1) {
    const dropped = e.buffer.shift()!;
    e.bufferBytes -= dropped.byteLength;
  }
}

/** Concatenate the ring buffer into a single frame for replay on connect. */
function snapshotBuffer(e: TerminalEntry): Uint8Array {
  const out = new Uint8Array(e.bufferBytes);
  let off = 0;
  for (const chunk of e.buffer) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

function broadcast(e: TerminalEntry, data: Uint8Array): void {
  for (const ws of e.sockets) {
    // Bun queues sends; readyState 1 == OPEN. Skip closing/closed sockets.
    if (ws.readyState === 1) ws.sendBinary(data);
  }
}

function tellPanels(e: TerminalEntry, frame: object): void {
  for (const ws of e.sockets) {
    if (ws.readyState === 1) ws.send(JSON.stringify(frame));
  }
}

/** The size that counts, and the phone it is for. */
const sizeFrame = (e: TerminalEntry) => ({ t: "size", cols: e.cols, rows: e.rows, phone: e.phone?.name ?? null });

function applySize(e: TerminalEntry, { cols, rows }: Size): void {
  if (e.exited || (e.cols === cols && e.rows === rows)) return;
  e.cols = cols;
  e.rows = rows;
  e.term.resize(cols, rows);
}

/** Ends what a phone shows of it. */
function dropPhone(e: TerminalEntry, reason: Parameters<PhoneScreen["end"]>[0]): void {
  const { phone } = e;
  e.phone = null;
  phone?.screen.end(reason);
}

/** The size of the panel counts again. */
function backToPanel(e: TerminalEntry): void {
  if (e.sockets.size > 0 && e.panelSize) applySize(e, e.panelSize);
  tellPanels(e, sizeFrame(e));
}

/** Shows a terminal on a phone, in the size of the phone. One phone at a time: a later one takes it over. Null when it is gone. */
export function holdForPhone(id: string, name: string, screen: PhoneScreen): PhoneHold | null {
  const e = terminals.get(id);
  if (!e || e.exited) return null;
  dropPhone(e, "replaced");
  const phone = { name, screen };
  e.phone = phone;
  const mine = () => e.phone === phone && !e.exited;
  tellPanels(e, sizeFrame(e));
  return {
    size: () => ({ cols: e.cols, rows: e.rows }),
    recent: () => snapshotBuffer(e),
    write: (data) => void (mine() && e.term.write(data)),
    resize(size) {
      if (!mine()) return;
      applySize(e, size);
      tellPanels(e, sizeFrame(e));
    },
    hasPanel: () => e.sockets.size > 0,
    release() {
      if (!mine()) return;
      e.phone = null;
      backToPanel(e);
    },
  };
}

/** Somebody at the computer wants it back. */
export function takeFromPhone(id: string): void {
  const e = terminals.get(id);
  if (!e?.phone) return;
  dropPhone(e, "taken");
  backToPanel(e);
}

type TerminalOwner = { taskId: string; crewId: null } | { taskId: null; crewId: string };

/** Start the user's shell in `cwd` and register its tab. Synchronous, so a
 *  teardown that begins after the caller's last check finds the new tab. */
function spawnShell(owner: TerminalOwner, cwd: string, repoName: string | null): TerminalTab {
  const id = randomUUID();
  const shellArgv = defaultTerminalShellArgv();
  // Monotonic label number (never collides, never reused after a close).
  const key = owner.taskId ?? owner.crewId;
  const seq = (labelSeq.get(key) ?? 0) + 1;
  labelSeq.set(key, seq);

  const entry: TerminalEntry = {
    id,
    taskId: owner.taskId,
    crewId: owner.crewId,
    title: `Terminal ${seq}`,
    cwd,
    ...(repoName ? { repoName } : {}),
    createdAt: Date.now(),
    // proc/term filled in immediately after spawn below.
    proc: undefined as unknown as Bun.Subprocess,
    term: undefined as unknown as Bun.Terminal,
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
    buffer: [],
    bufferBytes: 0,
    sockets: new Set(),
    panelSize: null,
    phone: null,
    exited: false,
    exitCode: null,
  };

  // Windows has no login shell: defaultTerminalShellArgv() names cmd.exe (or
  // COMSPEC) with no `-l`; macOS/Linux keep the login shell.
  // spawn-exempt(terminal-tab): the user's own interactive shell stays on Agetor's TCC identity (owner decision D8); it still gets a scrubbed env.
  const proc = Bun.spawn(shellArgv, {
    cwd,
    // Inherit the user's env (minus the master API token); force a sane TERM
    // so colors/cursor work in xterm.
    env: childEnv({ TERM: "xterm-256color" }),
    terminal: {
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      data: (_t, data) => {
        // Copy: Bun may reuse the backing buffer for the next read.
        const chunk = new Uint8Array(data);
        appendToBuffer(entry, chunk);
        broadcast(entry, chunk);
        entry.phone?.screen.data(chunk);
      },
    },
  });
  entry.proc = proc;
  entry.term = proc.terminal!;
  terminals.set(id, entry);
  changed(entry);

  // The PTY `exit` callback reports stream lifecycle, not the child's code;
  // use the real process exit for that, then tear the tab down.
  void proc.exited.then((code) => {
    entry.exited = true;
    entry.exitCode = typeof code === "number" ? code : null;
    tellPanels(entry, { t: "exit", code: entry.exitCode });
    const wasOpen = terminals.delete(id);
    dropPhone(entry, "gone");
    if (wasOpen) changed(entry);
  });

  return toTab(entry);
}

/**
 * Create a new terminal tab for a task. Resolves the working directory via
 * `prepareWorkdir` — which MATERIALIZES the worktree for a worktree-isolation
 * task that hasn't one yet — and persists the resulting branch/worktreePath
 * back onto the task so a later agent run reuses the same isolated dir
 * (mirrors `orchestrator.startTask`).
 *
 * A terminal never changes the worktree's checkout (D1): an existing worktree
 * opens exactly as it is, even when it has drifted off `task.branch` — a
 * `git checkout` here could fail on the user's uncommitted edits (the old
 * "could not be switched" error) or silently switch the branch under a live
 * agent. Opening one is a last-seen-checkout refresh point instead: the live
 * branch is recorded as `task.checkoutBranch` so the board and CLI can show
 * where the worktree really is.
 *
 * Like every other restore point (`unarchiveTask`, `sendInput`'s restore,
 * `startTask`, the boot sweep) it first waits out any archive/delete teardown
 * still queued for the task, then refuses an archived task outright — the
 * archived freeze: archive tears the worktree down and closes its terminals,
 * so opening one would either reuse a directory that is about to vanish or
 * re-create the worktree of an archived task. Unarchive it first. The same
 * check runs again right before the spawn, since an archive or delete can
 * start while `prepareWorkdir` runs; a worktree this open materialized in
 * that window is handed to `discardRefusedWorktree` instead of being leaked.
 */
export async function createTerminal(
  taskId: string,
  opts?: { repo?: string | null },
): Promise<TerminalTab | { error: string; notFound?: boolean }> {
  if (!(await tasks.get(taskId))) return { error: "task not found", notFound: true };

  const pending = inFlight.get(taskId) ?? 0;
  if (countTerminals(taskId) + pending >= MAX_TERMINALS) {
    return { error: `terminal limit reached (${MAX_TERMINALS} per task)` };
  }
  // Reserve the slot for the whole async setup so concurrent creates can't both
  // pass the cap check during the `prepareWorkdir` await (the live count below
  // doesn't move until the spawn lands).
  inFlight.set(taskId, pending + 1);
  try {
    // Dynamic imports — see the top-of-file note on the db.ts ↔ worktree.ts
    // cycle; orchestrator.ts imports this module statically.
    const { prepareTaskWorkdir, pinMissingRepositoryBaseRefs, resolveRef } = await import("./worktree.ts");
    const {
      discardRefusedWorktree,
      isTaskTearingDown,
      noteRestoredCheckout,
      pendingTeardown,
    } = await import("./orchestrator.ts");
    /** The task as it stands right now, or why a terminal can't open on it. */
    const current = async (): Promise<{ task: Task } | { error: string; notFound?: boolean }> => {
      const t = await tasks.get(taskId);
      if (!t) return { error: "task not found", notFound: true };
      if (t.archivedAt != null) return { error: ARCHIVED_TERMINAL_ERROR };
      if (isTaskTearingDown(taskId)) return { error: TEARDOWN_TERMINAL_ERROR };
      return { task: t };
    };
    // Serialize against a deferred archive/delete teardown before touching
    // the worktree, then judge the task as it stands once that settled.
    await pendingTeardown(taskId);
    const before = await current();
    if ("error" in before) return before;
    const { task } = before;

    const multiRepo = isMultiRepoTask(task);
    // Every repository checkout of a multi row exists. A workspace root
    // without them is not a usable worktree: prepareWorkdir would re-create
    // the missing ones.
    const allRepositoryCheckoutsExist = multiRepo
      && task.repositories!.every((r) => !!r.worktreePath && existsSync(r.worktreePath));

    // Refuse an unknown `repo` before anything is prepared: a typo must not
    // materialize every worktree of the task first. Repository names are fixed
    // at create time, so the row's own names are the ones the prepared set
    // will carry. A single-repository task has no per-repository terminals and
    // ignores `repo`, as it always has.
    if (multiRepo && opts?.repo && !task.repositories!.some((r) => r.name === opts.repo)) {
      return { error: `unknown repository "${opts.repo}"` };
    }

    // A worktree-isolated pipeline step shares its parent's worktree (D2):
    // re-materializing a missing one here would give this ONE step a private
    // checkout at its own path. Same refusal as startTask / sendInput — only
    // the pipeline task's own Run/Retry restores the shared worktree. For a
    // multi-repository step the shared worktree is the workspace root AND
    // every repository checkout beneath it.
    if (
      task.pipelineParentId
      && task.isolation === "worktree"
      && (
        !task.worktreePath
        || !existsSync(task.worktreePath)
        || (multiRepo && !allRepositoryCheckoutsExist)
      )
    ) {
      const noun = task.helperOfTaskId ? "helper task" : "step task";
      return { error: `${noun}'s worktree is missing — run the pipeline task instead` };
    }
    // Same reuse condition as prepareWorkdir's: anything else materializes
    // (creates or re-attaches) the worktree in this call.
    const hadWorktree = multiRepo
      ? allRepositoryCheckoutsExist
      : !!task.worktreePath && !!task.branch && existsSync(task.worktreePath);
    const prepared = await prepareTaskWorkdir(task);
    if ("error" in prepared) return { error: prepared.error };

    // Lazy-pin baseRef and persist worktree fields, exactly as startTask does,
    // so the terminal and any future agent run share one branch/worktree.
    // A multi row has no scalar baseRef: pin each missing entry against its
    // own repository before persisting the materialized set.
    if (!multiRepo && !task.baseRef && prepared.worktreePath) {
      const sha = await resolveRef(task.workdir, "HEAD");
      if (sha) await tasks.update(taskId, { baseRef: sha });
    }
    if (multiRepo && prepared.repositories) {
      prepared.repositories = await pinMissingRepositoryBaseRefs(prepared.repositories);
    }
    if (
      prepared.worktreePath
      && (task.worktreePath !== prepared.worktreePath || task.branch !== prepared.branch)
    ) {
      await tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });
    }
    if (multiRepo && prepared.repositories) {
      await tasks.setRepositories(taskId, prepared.repositories);
    }

    // Default cwd is the workspace root; `repo` opens the shell inside one
    // repository's worktree instead.
    let spawnCwd = prepared.cwd;
    let repoName: string | null = null;
    if (multiRepo && opts?.repo) {
      const entry = prepared.repositories?.find((r) => r.name === opts.repo);
      if (!entry?.worktreePath) return { error: `unknown repository "${opts.repo}"` };
      spawnCwd = entry.worktreePath;
      repoName = entry.name;
    }
    // An archive or delete can land while `prepareWorkdir` runs (both start
    // synchronously — a delete's teardown is queued, or marked in progress,
    // before its first await). Its teardown has already closed this task's
    // terminals, or will before removing the worktree, so a shell spawned
    // now would outlive it in a dying directory. Everything from this check
    // to `terminals.set` below is synchronous, so a teardown that starts
    // after it finds the new tab and kills it.
    //
    // The fields above are still persisted on purpose: the archive/delete
    // teardown re-reads the row and removes whatever path it finds. If the
    // prepare materialized the worktree, it may also have done so after that
    // teardown already ran, so queue a cleanup behind it as well.
    const after = await current();
    if ("error" in after) {
      if (!hadWorktree && prepared.worktreePath) {
        void discardRefusedWorktree(task, {
          worktreePath: prepared.worktreePath,
          branch: prepared.branch,
          // A multi task's workspace root is not itself a git checkout; hand
          // over every materialized entry so each repository is cleaned up in
          // its own repo (branch plan included).
          ...(multiRepo && prepared.repositories ? { repositories: prepared.repositories } : {}),
        });
      }
      return after;
    }
    // Record the live checkout (an unknown read records nothing, so a
    // transient git failure can't erase the recorded drifted branch) and
    // surface a re-attach `warning` — a terminal open may be the first thing
    // to restore a missing worktree, and later prepares take the reuse path.
    await noteRestoredCheckout(taskId, prepared);

    return spawnShell({ taskId, crewId: null }, spawnCwd, repoName);
  } finally {
    const cur = inFlight.get(taskId) ?? 1;
    if (cur <= 1) inFlight.delete(taskId);
    else inFlight.set(taskId, cur - 1);
  }
}

/**
 * Create a new terminal tab for a project, in one of its folders as it is on
 * disk (`folder` is a path of `crew.folders`; without it the first one). The
 * project's orchestrator has no part in it: it need not exist, or be on.
 *
 * The folder is not looked at first: the core does not touch the user's
 * folders in its own process (docs/architecture/security.md), and a shell that
 * can't start there says so.
 */
export async function createCrewTerminal(
  crewId: string,
  opts?: { folder?: string | null },
): Promise<TerminalTab | { error: string; notFound?: boolean }> {
  const crew = await crews.get(crewId);
  // Nothing below waits, so archiving or deleting the project finds this tab.
  if (!crew) return { error: "project not found", notFound: true };
  if (crew.archivedAt !== null) return { error: ARCHIVED_CREW_TERMINAL_ERROR };
  const scopes = crewFileScopes(crew.folders);
  const scope = opts?.folder ? scopes.find((s) => s.dir === opts.folder) : scopes[0];
  if (!scope) {
    return { error: opts?.folder ? `The project has no folder "${opts.folder}".` : "The project has no folders. Add one in Setup." };
  }
  const open = listCrewTerminals(crewId).length;
  if (open >= MAX_TERMINALS) return { error: `terminal limit reached (${MAX_TERMINALS} per project)` };
  if (open === 0) labelSeq.delete(crewId);
  try {
    return spawnShell({ taskId: null, crewId }, scope.dir, scope.name);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    // The system names the shell when it is the folder that is missing.
    const why = code === "ENOENT" || code === "ENOTDIR" ? "Is the folder still there?" : e instanceof Error ? e.message : String(e);
    return { error: `Could not open a terminal in ${scope.dir}. ${why}` };
  }
}

export function listTerminals(taskId: string): TerminalTab[] {
  return tabsWhere((e) => e.taskId === taskId);
}

export function listCrewTerminals(crewId: string): TerminalTab[] {
  return tabsWhere((e) => e.crewId === crewId);
}

function tabsWhere(mine: (e: TerminalEntry) => boolean): TerminalTab[] {
  const out: TerminalTab[] = [];
  for (const e of terminals.values()) {
    if (mine(e)) out.push(toTab(e));
  }
  out.sort((a, b) => a.createdAt - b.createdAt);
  return out;
}

export function countTerminals(taskId: string): number {
  let n = 0;
  for (const e of terminals.values()) if (e.taskId === taskId) n++;
  return n;
}

/** Grouped counts of open terminals across every task in one pass over the
 *  in-memory map — used by `tasks.list()` so the 2s `/tasks` poll does a
 *  single scan instead of calling `countTerminals` per task row. */
export function terminalCountsByTask(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of terminals.values()) {
    if (e.taskId) counts.set(e.taskId, (counts.get(e.taskId) ?? 0) + 1);
  }
  return counts;
}

export function getTerminal(id: string): TerminalTab | null {
  const e = terminals.get(id);
  return e ? toTab(e) : null;
}

export function writeTerminal(id: string, data: string | Uint8Array): boolean {
  const e = terminals.get(id);
  if (!e || e.exited) return false;
  e.term.write(data);
  return true;
}

export function resizeTerminal(id: string, cols: number, rows: number): boolean {
  const e = terminals.get(id);
  if (!e || e.exited) return false;
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) return false;
  e.panelSize = { cols: Math.floor(cols), rows: Math.floor(rows) };
  if (!e.phone) applySize(e, e.panelSize);
  return true;
}

/** Explicit close (tab X button, or a phone). Kills the shell and drops the tab. */
export function closeTerminal(id: string): boolean {
  const e = terminals.get(id);
  if (!e) return false;
  tellPanels(e, { t: "exit", code: null });
  for (const ws of e.sockets) {
    if (ws.readyState === 1) ws.close();
  }
  e.sockets.clear();
  try { e.term.close(); } catch { /* already closed */ }
  try { e.proc.kill(); } catch { /* already exited */ }
  terminals.delete(id);
  dropPhone(e, "gone");
  changed(e);
  return true;
}

/** Tear down every terminal for a task. Called from `deleteTask` BEFORE the
 *  worktree is removed so no shell is still holding the directory open.
 *  Awaits the shells' actual exit (bounded) so the subsequent
 *  `git worktree remove` isn't racing a process still cwd'd inside it. */
export async function killTerminalsForTask(taskId: string): Promise<void> {
  const exits: Promise<number>[] = [];
  for (const e of [...terminals.values()]) {
    if (e.taskId !== taskId) continue;
    exits.push(e.proc.exited);
    closeTerminal(e.id);
  }
  labelSeq.delete(taskId);
  inFlight.delete(taskId);
  // Never block delete indefinitely if a shell ignores the signal.
  if (exits.length) await Promise.race([Promise.all(exits), Bun.sleep(2000)]);
}

/** Close every terminal of a project that was archived or deleted. Its folders
 *  stay, so nothing waits for the shells to exit. */
export function closeTerminalsOfCrew(crewId: string): void {
  for (const tab of listCrewTerminals(crewId)) closeTerminal(tab.id);
  labelSeq.delete(crewId);
}

/** Attach a WebSocket to a terminal: replay recent output, then stream live. */
export function attachSocket(id: string, ws: TerminalWebSocket): boolean {
  const e = terminals.get(id);
  if (!e) return false;
  e.sockets.add(ws);
  // Before the output, which was written for this size.
  if (e.phone) ws.send(JSON.stringify(sizeFrame(e)));
  if (e.bufferBytes > 0) ws.sendBinary(snapshotBuffer(e));
  if (e.exited) ws.send(JSON.stringify({ t: "exit", code: e.exitCode }));
  return true;
}

export function detachSocket(id: string, ws: TerminalWebSocket): void {
  terminals.get(id)?.sockets.delete(ws);
}
