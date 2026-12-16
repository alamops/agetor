/**
 * Pure model for the confirm-on-quit dialog (docs/specs/session-survival.md,
 * "Quit"; docs/plans/agent-host-claude-sdk.md T63). `App.tsx` receives a
 * `quit_request` AppEvent when Cmd+Q / window close lands while tasks are
 * running; this turns it into the dialog's title, body, notes and buttons so
 * the wording is unit-testable.
 *
 * With tasks running the dialog offers two choices and Cancel, whatever the
 * way the quit started ("Quit Agetor Completely" shows the same choices; its
 * only difference is that it also stops the background core):
 *
 *   keep   "Quit and keep tasks running"  the default; the agent hosts keep working
 *   stop   "Stop all tasks and quit"      every host this copy started stops
 *   cancel "Cancel"                       nothing changes
 */
import type { AppEvent } from "../../shared/types.ts";
import type { ForceQuitTasks } from "./api.ts";

export type QuitRequestEvent = Extract<AppEvent, { type: "quit_request" }>;

export type QuitDialogAction = "keep" | "stop" | "cancel";

/** The spec's button words, verbatim. */
export const QUIT_KEEP_LABEL = "Quit and keep tasks running";
export const QUIT_STOP_LABEL = "Stop all tasks and quit";
export const QUIT_CANCEL_LABEL = "Cancel";

/** What each choice does, as the spec's table words it. */
export const QUIT_KEEP_DESCRIPTION =
  "Agent hosts keep working. On the next start, live turns reconnect and finished ones load their result.";
export const QUIT_STOP_DESCRIPTION =
  "Every agent host started by this copy of Agetor stops, background work included. Runs are marked cancelled, queued messages move to the backlog tray, and pipelines wait for a retry.";

/** Shown when no background core will be left running (the spec: "With no background core, the dialog adds"). */
export const QUIT_NO_CORE_NOTE = "Queued messages and next pipeline steps will wait until you reopen Agetor.";
/** Shown for "Quit Agetor Completely": the same choices, plus the core stops. */
export const QUIT_COMPLETELY_NOTE = "Quitting completely also stops the background core until your next login.";

export interface QuitDialogModel {
  title: string;
  /** The sentence above the choices: how many tasks are running. */
  body: string;
  /** Up to three running task titles, comma-joined with a trailing ellipsis
   *  when more are running; `null` when the event carried none. */
  titlesPreview: string | null;
  /** Extra sentences under the choices (empty when nothing applies). */
  notes: string[];
  /** The buttons, in the order they are drawn. Keep is first and the default. */
  actions: QuitDialogAction[];
  /** Button text per action. */
  labels: Record<QuitDialogAction, string>;
  /** What the dialog says each of the two quit choices does. */
  descriptions: Record<Exclude<QuitDialogAction, "cancel">, string>;
}

export function quitTitlesPreview(titles: readonly string[]): string | null {
  if (titles.length === 0) return null;
  return titles.slice(0, 3).join(", ") + (titles.length > 3 ? ", …" : "");
}

/** The `tasks` value `POST /app/force-quit` takes for a button, or `null` for Cancel (nothing is sent). */
export function forceQuitTasksFor(action: QuitDialogAction): ForceQuitTasks | null {
  if (action === "keep") return "keep";
  if (action === "stop") return "stop";
  return null;
}

export function quitDialogModel(ev: QuitRequestEvent): QuitDialogModel {
  const n = ev.runningRunCount;
  const noun = n === 1 ? "task is" : "tasks are";
  const notes: string[] = [];
  if (ev.completely) notes.push(QUIT_COMPLETELY_NOTE);
  // A quit that leaves no background core behind: either the user asked for it, or no login item will take over.
  if (ev.completely || !ev.backgroundArmed) notes.push(QUIT_NO_CORE_NOTE);
  return {
    title: ev.completely ? "Quit Agetor completely?" : "Quit Agetor?",
    body: `${n} ${noun} still running.`,
    titlesPreview: quitTitlesPreview(ev.runningTaskTitles),
    notes,
    actions: ["keep", "stop", "cancel"],
    labels: { keep: QUIT_KEEP_LABEL, stop: QUIT_STOP_LABEL, cancel: QUIT_CANCEL_LABEL },
    descriptions: { keep: QUIT_KEEP_DESCRIPTION, stop: QUIT_STOP_DESCRIPTION },
  };
}
