/**
 * What the process table says about the shells a claude session runs its Bash
 * tool in (docs/architecture/harness-claude-code.md § Idle hibernation and
 * live tool shells).
 *
 * Claude Code runs every Bash tool call, the main agent's and every
 * subagent's, as a direct child of the `claude` process:
 * `<shell> -c 'source <configDir>/shell-snapshots/snapshot-….sh … eval …'`,
 * with its stdout and stderr pointed at
 * `<tmp>/claude-<uid>/<cwd-slug>/<session>/tasks/<id>.output` for as long as
 * it lives.
 *
 * The transcript gives no reliable "still running" signal for a quiet shell,
 * so two callers in `claude-subagents.ts` ask the probe before acting on a
 * guess:
 *
 *  - the bg-shell ceiling (`checkBgShellCeiling`) re-arms instead of inferring
 *    completion while the shell still holds its `.output` file open;
 *  - the subagent staleness backstop (`checkStale`) re-arms a subagent whose
 *    transcript ends on an unanswered foreground `Bash` call while claude
 *    still runs a foreground tool shell.
 *
 * A probe that can't tell answers `null` and each caller keeps its previous
 * behavior. Nothing in production knows which pid a task's claude has (a
 * Claude run on the SDK agent host has no terminal to look in), so the
 * default probe always answers `null`; `__testing.setProbe` installs one for
 * the tests of those two callers. `isToolShellCommand` is what the follower of
 * an earlier build's sessions (`legacy-tmux/`) uses to recognise a tool shell.
 */

/** What the process table says about one claude session's tool shells. */
export interface ToolShellProbe {
  /** Direct children of the claude process that are Bash-tool shells. */
  toolShellPids: number[];
  /** Ids whose `tasks/<id>.output` file a direct child of the claude process
   *  still holds open: every tool shell still running, foreground or
   *  background (a background shell's id is its `backgroundTaskId`). */
  liveOutputIds: Set<string>;
}

/** The marker of a claude Bash-tool shell's command line: every tool call
 *  sources the session's shell snapshot first. MCP servers and other claude
 *  children never carry it. */
const TOOL_SHELL_MARKER = /\/shell-snapshots\/snapshot-/;

export function isToolShellCommand(command: string): boolean {
  return TOOL_SHELL_MARKER.test(command);
}

type Probe = (taskId: string) => Promise<ToolShellProbe | null>;

/** No pid is known for a task's claude process here, so the probe can't tell. */
async function defaultProbe(_taskId: string): Promise<ToolShellProbe | null> {
  return null;
}

let probeImpl: Probe = defaultProbe;

/** Probe the tool shells of the claude process of `taskId`.
 *  `null` when the probe can't tell. */
export function probeClaudeToolShells(taskId: string): Promise<ToolShellProbe | null> {
  return probeImpl(taskId);
}

/** True when the probe saw a live tool shell or a background shell still
 *  holding its output file. */
export function hasLiveToolShells(probe: ToolShellProbe | null): boolean {
  return probe !== null && (probe.toolShellPids.length > 0 || probe.liveOutputIds.size > 0);
}

export const __testing = {
  /** Replace the probe (null restores the real one). */
  setProbe(p: Probe | null): void {
    probeImpl = p ?? defaultProbe;
  },
};
