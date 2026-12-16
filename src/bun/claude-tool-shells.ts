/**
 * How to recognise the shell a claude session runs its Bash tool in
 * (docs/architecture/harness-claude-code.md § Idle host exit, background work
 * and live tool shells).
 *
 * Claude Code runs every Bash tool call, the main agent's and every
 * subagent's, as a direct child of the `claude` process:
 * `<shell> -c 'source <configDir>/shell-snapshots/snapshot-….sh … eval …'`.
 * `isToolShellCommand` is what the follower of an earlier build's sessions
 * (`legacy-tmux/`) uses to recognise one in the process table. Nothing else
 * reads the process table: a Claude run on the SDK agent host has no terminal
 * to look in, and its background work is decided by the host's task list, so
 * the subagent watcher never asks "is a tool shell still alive".
 */

/** The marker of a claude Bash-tool shell's command line: every tool call
 *  sources the session's shell snapshot first. MCP servers and other claude
 *  children never carry it. */
const TOOL_SHELL_MARKER = /\/shell-snapshots\/snapshot-/;

export function isToolShellCommand(command: string): boolean {
  return TOOL_SHELL_MARKER.test(command);
}
