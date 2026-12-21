/** What the tabs of the extensions manager say and do the same way. */
import { useEffect, useRef, type Ref } from "react";
import { toast, type ExternalToast } from "sonner";
import type { ExtChangeResult, StackReplacement } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { api, ClaudeExtApiError } from "@/lib/api";
import { isClaudeExtDeclined } from "@/lib/claude-ext-store";
import { ApiTransitError, ApiUnreachableError } from "@/lib/net-retry";
import { cn } from "@/lib/utils";

/** Keys of `runClaudeExtAction` that more than one tab uses, so an action under way is busy in all of them. */
export const RELOAD_KEY = "reload";
export const APPLY_KEY = "apply";
export const RESTART_KEY = "restart";

/** A busy button keeps the focus, so it is `aria-disabled` and its handler refuses the click. */
export const BUSY_BUTTON_CLASS = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

/** Text the core passed on, which a file or another program may have written. Its line breaks stay. */
export const freeText = (text: string): string => text.split("\n").map((line) => escapeControlChars(line, true)).join("\n");

/** Why something could not be read. Nothing was changed, so an answer that was lost leaves nothing to look at. */
export const readErrorText = (e: unknown): string =>
  e instanceof ApiTransitError ? "The connection was lost before the answer came. Try again." : errorText(e);

/** Why a change failed, in the core's words. A request that got no answer has none: its own message is for developers. */
export function errorText(e: unknown): string {
  if (e instanceof ApiUnreachableError) return "Agetor’s background process does not answer. Restart Agetor, then try again.";
  if (e instanceof ApiTransitError) return "The connection was lost before the answer came. Look at the list before you try again.";
  return freeText(e instanceof Error ? e.message : String(e)) || "Agetor was given no reason.";
}

/**
 * Nobody knows whether the change was made: its answer was lost, the core lost track of it, or the `claude` command ran and
 * nobody saw how it ended (the core then says it "may have been made").
 */
const isUnknownOutcome = (e: unknown): boolean =>
  e instanceof ApiTransitError
  || (e instanceof ClaudeExtApiError && (e.code === "ext-not-confirmed" || (e.code === "ext-claude-failed" && /may have been made/i.test(e.message))));

/** What a change was about, for when nobody knows whether it was made. */
export interface ChangeSubject {
  /** What was changed, ready to show: "The allow rule Bash(git *)". */
  what: string;
  /** What was done to it: "added". */
  done: string;
}

/** Text of a file or of the user put in a sentence: what hides or reorders characters written out, and a long one cut. */
export function subjectText(text: string, max = 80): string {
  const shown = escapeControlChars(text);
  return shown.length > max ? `${shown.slice(0, max - 1)}…` : shown;
}

/** "The allow rule Bash(git *) may or may not have been added." */
const unknownOutcome = ({ what, done }: ChangeSubject): string => `${what} may or may not have been ${done}.`;

/**
 * The heading over a change that failed; what only read keeps its own heading. An answer that was lost says nothing about the
 * change, so it is not called "not done": it names what was being changed, when `subject` says it.
 */
export const failureTitle = (title: string, e: unknown, subject?: ChangeSubject): string =>
  isUnknownOutcome(e) ? (subject ? unknownOutcome(subject) : "Agetor does not know whether this was done") : title;

/** The settings file a refusal is about, for "Show file". */
export function settingsFileOf(e: unknown): string | null {
  if (!(e instanceof ClaudeExtApiError)) return null;
  const about = e.extra("ext-settings-unparsable") ?? e.extra("ext-settings-symlink") ?? e.extra("ext-settings-conflict");
  return about?.path ?? null;
}

/** What a change's answer says beside the change itself. `mirrored` and `kept` come only with a change a stack copies. */
export type ChangeLeft = Pick<ExtChangeResult, "note" | "held" | "waiting"> & Partial<Pick<ExtChangeResult, "mirrored" | "kept">>;

const KEPT_KIND: Record<StackReplacement["kind"], string> = { rule: "rule", folder: "folder", hook: "hook", setting: "setting", skill: "skill" };

/** "Backup kept its own rule deny Bash(rm:*)." Null when no account kept anything. */
export function keptText(kept: readonly StackReplacement[] | undefined): string | null {
  if (!kept || kept.length === 0) return null;
  const own = kept.map((k) => `${escapeControlChars(k.label)} kept its own ${KEPT_KIND[k.kind]} ${subjectText(k.text)}`);
  return `${own.length > 3 ? `${own.slice(0, 3).join("; ")}; and ${own.length - 3} more` : own.join("; ")}.`;
}

/**
 * What the stack's other accounts did not get (`mirrored: false`). The core's `note` says it, in the core's words, and is shown
 * as it is; these words are for an answer that came without one. Null when every account has the change, or no stack copies it.
 */
export function notMirroredText({ mirrored, kept, note }: Pick<ChangeLeft, "mirrored" | "kept" | "note">): string | null {
  if (mirrored !== false || note) return null;
  return ["It was not copied to every account of the stack.", keptText(kept)].filter((p) => p !== null).join(" ");
}

/** What is left to know or to do after a change that was made; undefined when nothing is. */
export function leftToDo(result: ChangeLeft): string | undefined {
  const { note, held, waiting } = result;
  const parts = [
    note ? freeText(note) : null,
    notMirroredText(result),
    held ? "This session has not taken it yet: choose “Apply now” in Servers or Plugins." : waiting > 0 ? "It applies in this session when this turn ends." : null,
  ].filter((p) => p !== null);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * How a change that was made is told. A note, or a copy that did not reach every account of the stack, is a warning that stays
 * until it is closed: it says something the user has to know.
 */
export function changeToast(result: ChangeLeft): { kind: "success" | "warning"; description?: string; duration?: number } {
  const description = leftToDo(result);
  const warn = Boolean(result.note) || result.mirrored === false;
  return { kind: warn ? "warning" : "success", ...(description === undefined ? {} : { description }), ...(warn ? { duration: Infinity } : {}) };
}

/** A toast's text with its line breaks: sonner draws a plain string on one line. */
export const toastText = (text: string) => <span className="whitespace-pre-line break-words">{text}</span>;

/**
 * Says a change was made, what running sessions still have to do with it, and what is left for the user to know (`changeToast`).
 * Every tab tells its changes with this, so that none calls a change done that was done in part. `options` add a button.
 */
export function reportChange(title: string, result: ChangeLeft, options: Pick<ExternalToast, "action"> = {}): void {
  const { kind, description, ...rest } = changeToast(result);
  toast[kind](title, { ...rest, ...(description === undefined ? {} : { description: toastText(description) }), ...options });
}

export interface FailurePorts {
  toast: Pick<typeof toast, "error">;
  reveal(path: string): Promise<{ revealed: boolean }>;
}
const appFailurePorts: FailurePorts = { toast, reveal: (path) => api.revealPath({ path }) };

/**
 * An action failed and no form is there to show it. It stays until it was read. `subject` names it when nobody knows the outcome.
 * An action the user called off at the question about the stack's other accounts did not fail: nothing is said.
 */
export function toastFailure(title: string, e: unknown, ports: FailurePorts = appFailurePorts, subject?: ChangeSubject): void {
  if (isClaudeExtDeclined(e)) return;
  const file = settingsFileOf(e);
  ports.toast.error(failureTitle(title, e, subject), {
    description: toastText(errorText(e)),
    duration: Infinity,
    ...(file === null ? {} : { action: { label: "Show file", onClick: () => void revealPath(file, ports) } }),
  });
}

/** Shows a file or folder in the system's file manager. */
export async function revealPath(
  path: string,
  ports: FailurePorts = appFailurePorts,
): Promise<void> {
  let why = "The system did not open its folder.";
  try {
    if ((await ports.reveal(path)).revealed) return;
  } catch (e) {
    why = readErrorText(e);
  }
  ports.toast.error("Could not show it", { description: `${escapeControlChars(path)}: ${why}` });
}

/** A change outlives the form that asked for it; what ends while the form is gone is told by a toast. */
export function useMountedRef(): { readonly current: boolean } {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** Beyond this, the box says how long the text is: it does not show all of it without scrolling. */
const LONG_LINES = 8;
const LONG_CHARS = 600;

/**
 * Text others wrote, exactly: whole, scrollable, its line breaks kept and every other character that hides or reorders
 * text written out. Runs of spaces wrap too, so nothing can be pushed out of sight to the side.
 */
export function ExactText({ text, label, strict, className, testId, focusRef }: {
  text: string;
  /** Names the region: it can be focused, to scroll it with the keyboard. */
  label: string;
  /** A command: a tab or a joiner is written out as well, and a long one says so. */
  strict?: boolean;
  className?: string;
  testId?: string;
  focusRef?: Ref<HTMLPreElement>;
}) {
  const lines = text.split("\n");
  const shown = lines.map((l) => (strict ? escapeControlChars(l) : escapeControlChars(l.replace(/\r$/, "").replaceAll("\t", "    "), true))).join("\n");
  const long = strict && (lines.length > LONG_LINES || text.length > LONG_CHARS);
  return (
    <div className="space-y-1">
      <pre
        ref={focusRef}
        role="region"
        aria-label={label}
        tabIndex={0}
        data-testid={testId}
        className={cn(
          "max-h-48 overflow-auto whitespace-break-spaces break-all rounded-md border border-border bg-muted/40 p-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        {shown}
      </pre>
      {long ? (
        <p className="text-2xs text-warning">
          {lines.length === 1 ? `This is one line of ${text.length} characters.` : `This has ${lines.length} lines and ${text.length} characters.`} Scroll to read all of it.
        </p>
      ) : null}
    </div>
  );
}
