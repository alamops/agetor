/**
 * `git worktree add` creates the new worktree's `.git/worktrees/<id>/commondir` and fills it a moment later. Any other git
 * command that goes through the repository's worktrees in between (another `worktree add`, `worktree list`, `branch -D`,
 * `fetch`) reads an empty file and gives up: `fatal: failed to read .git/worktrees/<id>/commondir: Undefined error: 0`
 * ("Success" on Linux). `git worktree remove` opens the same window when it deletes that folder. Nothing is wrong with the
 * repository, and the same command works right after.
 *
 * Agetor runs its own adds one at a time (`withRepoWorktreeLock` in worktree.ts), but an agent or the user can run git in the
 * same repository at any time, so the commands that can hit it are also run again.
 */

/**
 * The path and the colon before the system's reason: the words around them are in the user's language. A worktree's folder name
 * never holds a slash, and a branch name never a colon, so a message about a branch called `worktrees/a/commondir` is not this.
 */
const COMMONDIR = /worktrees[\\/][^\\/\n]+[\\/]commondir: /;

/** Whether git failed only because another git command was adding or removing a worktree. */
export function isWorktreeRaceError(stderr: string): boolean {
  return COMMONDIR.test(stderr);
}

/** The wait before each further try. The window is far shorter; a file still empty after these was left by a crash. */
export const WORKTREE_RACE_WAITS_MS: readonly number[] = [50, 150, 400];

/** Run `attempt`, and again while its result says it lost that race. The last result is returned as it is. */
export async function retryWorktreeRace<T>(attempt: () => Promise<T>, stderrOf: (result: T) => string): Promise<T> {
  let result = await attempt();
  for (const wait of WORKTREE_RACE_WAITS_MS) {
    if (!isWorktreeRaceError(stderrOf(result))) break;
    await Bun.sleep(wait);
    result = await attempt();
  }
  return result;
}
