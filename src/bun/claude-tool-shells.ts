/**
 * Process-level liveness of the shells a claude REPL runs its Bash tool in
 * (docs/architecture/harness-claude-code.md § Idle hibernation and live tool
 * shells).
 *
 * Claude Code runs every Bash tool call, the main agent's and every
 * subagent's, as a direct child of the `claude` process:
 * `<shell> -c 'source <configDir>/shell-snapshots/snapshot-….sh … eval …'`,
 * with its stdout and stderr pointed at
 * `<tmp>/claude-<uid>/<cwd-slug>/<session>/tasks/<id>.output` for as long as
 * it lives. That holds for a foreground call too (verified live on claude
 * 2.1.3xx); for a `run_in_background` call `<id>` is its `backgroundTaskId`.
 *
 * The transcript gives no reliable "still running" signal for a quiet shell:
 * a command that writes to its own log (`cmd > run.log`) leaves the `.output`
 * file empty for its whole life, and a subagent blocked on a long foreground
 * command writes nothing to its transcript. The process table does. Three
 * callers ask it before acting on a guess:
 *
 *  - the bg-shell ceiling in `claude-subagents.ts` (`checkBgShellCeiling`)
 *    re-arms instead of inferring completion while the shell still holds its
 *    `.output` file open;
 *  - the subagent staleness backstop in `claude-subagents.ts` (`checkStale`)
 *    re-arms a subagent whose transcript ends on an unanswered foreground
 *    `Bash` call while claude still runs a foreground tool shell;
 *  - the idle-session reaper (`reapIdleSessions` in `orchestrator.ts`) never
 *    kills a session whose claude still has a live tool shell, since killing
 *    the session kills that shell with it.
 *
 * Read-only: `ps` and `lsof` through `coreSpawn`, bounded by a timeout, never
 * a signal. A probe that can't tell (no pane, `ps` failed or timed out)
 * returns `null` and each caller keeps its previous behavior.
 *
 * Imports nothing from `claude-tmux.ts`: `claude-subagents.ts` imports this
 * module, and `claude-tmux.ts` imports `claude-subagents.ts`, so a static
 * import back would close a cycle that changes module evaluation order and
 * stalled the subagent watcher in a full `bun test` run. `claude-tmux.ts`
 * registers its pane lookup instead (`setClaudePanePidResolver`).
 */
import { coreSpawn } from "./core-spawn.ts";

/** What the process table says about one claude REPL's tool shells. */
export interface ToolShellProbe {
  /** Direct children of the claude process that are Bash-tool shells. */
  toolShellPids: number[];
  /** Ids whose `tasks/<id>.output` file a direct child of the claude process
   *  still holds open: every tool shell still running, foreground or
   *  background (a background shell's id is its `backgroundTaskId`). */
  liveOutputIds: Set<string>;
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

const PROBE_TIMEOUT_MS = 5_000;
let psBin = "/bin/ps";
let lsofBin = "/usr/sbin/lsof";

/** The marker of a claude Bash-tool shell's command line: every tool call
 *  sources the session's shell snapshot first. MCP servers and other claude
 *  children never carry it. */
const TOOL_SHELL_MARKER = /\/shell-snapshots\/snapshot-/;

/** A claude background-task output file, capturing its id. */
const TASK_OUTPUT_PATH = /\/tasks\/([^/]+)\.output$/;

export function isToolShellCommand(command: string): boolean {
  return TOOL_SHELL_MARKER.test(command);
}

/** Parse `ps -axo pid=,ppid=,command=`. Lines that don't parse are skipped. */
export function parsePsTable(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]!.trim() });
  }
  return rows;
}

/** The background-task ids named by the `n` (file name) records of
 *  `lsof -F n` output. */
export function parseLsofTaskOutputs(stdout: string): Set<string> {
  const ids = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("n")) continue;
    const m = TASK_OUTPUT_PATH.exec(line.slice(1).trim());
    if (m) ids.add(m[1]!);
  }
  return ids;
}

interface Bounded {
  code: number | null;
  stdout: string;
}

async function runBounded(argv: string[]): Promise<Bounded> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = coreSpawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" }) as Bun.Subprocess<"ignore", "pipe", "ignore">;
  } catch {
    return { code: null, stdout: "" };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Bounded>((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolve({ code: null, stdout: "" });
    }, PROBE_TIMEOUT_MS);
  });
  const done = (async (): Promise<Bounded> => {
    const stdout = await new Response(proc.stdout).text();
    return { code: await proc.exited, stdout };
  })();
  try {
    return await Promise.race([done, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe the tool shells of the process `claudePid`. `null` when `ps` fails or
 * times out. A failed `lsof` (or one that finds nothing, which also exits 1)
 * leaves `liveOutputIds` empty while `toolShellPids` still reports
 * what `ps` saw.
 */
export async function probeToolShellsOfPid(claudePid: number): Promise<ToolShellProbe | null> {
  const ps = await runBounded([psBin, "-axo", "pid=,ppid=,command="]);
  if (ps.code !== 0) return null;
  const children = parsePsTable(ps.stdout).filter((r) => r.ppid === claudePid);
  const toolShellPids = children.filter((r) => isToolShellCommand(r.command)).map((r) => r.pid);
  let liveOutputIds = new Set<string>();
  if (children.length > 0) {
    // `-a` ANDs the selections; `-w` drops warnings; `-d 1,2` restricts to
    // stdout/stderr (where Claude redirects `tasks/<id>.output`), avoiding
    // scanning hundreds of sockets, dylibs and open files on MCP servers;
    // `-F n` prints one `n<path>` record per open file.
    const lsof = await runBounded([lsofBin, "-w", "-a", "-d", "1,2", "-p", children.map((r) => r.pid).join(","), "-F", "n"]);
    liveOutputIds = parseLsofTaskOutputs(lsof.stdout);
  }
  return { toolShellPids, liveOutputIds };
}

type Probe = (taskId: string) => Promise<ToolShellProbe | null>;
type PanePidResolver = (taskId: string) => Promise<number | null>;

/** The pid of the claude REPL in a task's tmux session, set by
 *  `claude-tmux.ts` at load. `null` until then: the probe can't tell. */
let panePidResolver: PanePidResolver | null = null;

/** Called once by `claude-tmux.ts` at module load. */
export function setClaudePanePidResolver(fn: PanePidResolver | null): void {
  panePidResolver = fn;
}

async function defaultProbe(taskId: string): Promise<ToolShellProbe | null> {
  if (!panePidResolver) return null;
  const pid = await panePidResolver(taskId);
  if (pid === null) return null;
  return probeToolShellsOfPid(pid);
}

let probeImpl: Probe = defaultProbe;

/** Probe the tool shells of the claude REPL in `taskId`'s tmux session.
 *  `null` when the session has no pane or the process table can't be read. */
export function probeClaudeToolShells(taskId: string): Promise<ToolShellProbe | null> {
  return probeImpl(taskId);
}

/** True when the probe saw a live tool shell or a background shell still
 *  holding its output file. */
export function hasLiveToolShells(probe: ToolShellProbe | null): boolean {
  return probe !== null && (probe.toolShellPids.length > 0 || probe.liveOutputIds.size > 0);
}

export const __testing = {
  /** The registered pane resolver, so a test can restore it. */
  panePidResolver(): PanePidResolver | null {
    return panePidResolver;
  },
  /** Replace the probe (null restores the real one). */
  setProbe(p: Probe | null): void {
    probeImpl = p ?? defaultProbe;
  },
  /** Replace the `ps` / `lsof` binaries (null restores the system ones). */
  setBins(bins: { ps?: string | null; lsof?: string | null }): void {
    if (bins.ps !== undefined) psBin = bins.ps ?? "/bin/ps";
    if (bins.lsof !== undefined) lsofBin = bins.lsof ?? "/usr/sbin/lsof";
  },
};
