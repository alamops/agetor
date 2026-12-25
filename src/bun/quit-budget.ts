// The time budget of a quit, in one place with no imports, so the cap of the whole quit sequence is DERIVED from the
// steps it runs and cannot drift from them (a cap below their sum cut "Stop all and quit" short and quit anyway).
//
// The steps, in the order `index.ts` runs them (`runQuitSequence`: the effects, then the drain):
//
//   freeze        the follow-ups a freeze moved to the trays are written before the worker closes   QUIT_FREEZE_WAIT_MS
//   extensions    an edit of the Claude extensions manager under way ends (no new one starts);    QUIT_CLAUDE_EXT_MS
//                 started with the freeze, beside it, the gateway and dictation, so it adds nothing to their sum
//   gateway       the Companion's sessions end and the relay link closes                            QUIT_GATEWAY_STOP_MS
//   dictation     model downloads stop and the dictation helper closes; beside it, Agetor's browser   QUIT_DICTATION_MS
//   tasks         `applyQuitTasks`: a keeping pass, and the "Stop all" that may follow it            QUIT_KEEP_PASS_MAX_MS
//                 (Stop all with its own bound, then the old build's sessions)                       + QUIT_TASKS_MAX_MS
//   drain         flush core.log, close the database worker                                         QUIT_DRAIN_MAX_MS
//
// A "Stop all" chosen late runs inside the drain instead of the tasks step; it runs once either way, so the sum holds.
//
// Each step is bounded on its own, so a wedged one costs its bound and the next still runs; the cap only has to be
// the sum, the point at which the quit goes on regardless.

/** "Stop all and quit" waits at most this long for the agents to answer; a host that did not is ended by force, verified. */
export const STOP_ALL_WAIT_MS = 2_000;
/** The whole of "Stop all": its own wait plus the forced end and the writes that follow, then the quit goes on. */
export const QUIT_STOP_ALL_MAX_MS = STOP_ALL_WAIT_MS + 2_500;
/** Ending the old build's sessions. */
export const QUIT_LEGACY_MAX_MS = 3_000;
/** What `applyQuitTasks` can take at most: Stop all, then the old build's sessions. */
export const QUIT_TASKS_MAX_MS = QUIT_STOP_ALL_MAX_MS + QUIT_LEGACY_MAX_MS;
/** The wait for the backlog writes a launch freeze starts, before the database worker is closed. */
export const QUIT_FREEZE_WAIT_MS = 3_000;
/** The wait for the Companion gateway to end its sessions and close the relay link. */
export const QUIT_GATEWAY_STOP_MS = 1_000;
/** Ceiling on the quit drain: the log flush plus the worker close. */
export const QUIT_DRAIN_MAX_MS = 5_000;
/** The wait for voice dictation to close (a helper slower than this is killed by its own timer, or sees EOF when the core goes). */
export const QUIT_DICTATION_MS = 2_000;
/**
 * The wait for an edit of the Claude extensions manager that is under way: a server's entry taken out and not yet stored again
 * is two `claude mcp` commands of a second or two each. Shorter than `FOLDER_WAIT_MS` (10 s), which waits for every command in
 * a task's folder: here only an edit halfway is worth the wait, and the recovery file puts back one cut short. It begins with
 * the freeze and runs beside the freeze, gateway and dictation steps, so while it is no longer than those three together it
 * adds nothing to the cap (`quit-budget.test.ts`). The headless core starts it at the same moment of its shutdown, and at the
 * start of a hand-off, where the launch wait (8 s) covers it. Ending a command that still runs is part of it (`settle` in
 * `claude-ext/claude-cli.ts` keeps the last second for that), also one that ignores the first signal.
 */
export const QUIT_CLAUDE_EXT_MS = 5_000;
/** Asking the idle Claude sessions to end on a quit that keeps the tasks (the hosts acknowledge; the working ones go on). */
export const QUIT_IDLE_RELEASE_MAX_MS = 1_500;
/** A keeping pass of `applyQuitTasks`: the idle Claude sessions are asked to end, then the old build's sessions. A "Stop
 *  all" asked for during it follows. */
export const QUIT_KEEP_PASS_MAX_MS = QUIT_IDLE_RELEASE_MAX_MS + QUIT_LEGACY_MAX_MS;
/** The effects of a quit (everything before the drain), all bounded steps one after the other. */
export const QUIT_EFFECTS_MAX_MS =
  QUIT_FREEZE_WAIT_MS + QUIT_GATEWAY_STOP_MS + QUIT_DICTATION_MS + QUIT_KEEP_PASS_MAX_MS + QUIT_TASKS_MAX_MS;
/** Ceiling on the whole desktop quit sequence: the quit effects plus the drain. */
export const QUIT_SEQUENCE_MAX_MS = QUIT_EFFECTS_MAX_MS + QUIT_DRAIN_MAX_MS;
