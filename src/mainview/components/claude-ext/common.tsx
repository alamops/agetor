/** What the tabs of the extensions manager say and do the same way. */
import { useEffect, useRef, type Ref } from "react";
import { toast } from "sonner";
import type { ExtChangeResult } from "../../../shared/claude-ext.ts";
import { escapeControlChars } from "../../../shared/terminal-text.ts";
import { api, ClaudeExtApiError } from "@/lib/api";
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

/** The heading over a change that failed; what only read keeps its own heading. An answer that was lost says nothing about the change, so it is not called "not done". */
export const failureTitle = (title: string, e: unknown): string =>
  e instanceof ApiTransitError || (e instanceof ClaudeExtApiError && e.code === "ext-not-confirmed")
    ? "Agetor does not know whether this was done"
    : title;

/** The settings file a refusal is about, for "Show file". */
export function settingsFileOf(e: unknown): string | null {
  if (!(e instanceof ClaudeExtApiError)) return null;
  const about = e.extra("ext-settings-unparsable") ?? e.extra("ext-settings-symlink") ?? e.extra("ext-settings-conflict");
  return about?.path ?? null;
}

/** What is left to know or to do after a change that was made; undefined when nothing is. */
export function leftToDo({ note, held, waiting }: Pick<ExtChangeResult, "note" | "held" | "waiting">): string | undefined {
  const parts = [
    note ? freeText(note) : null,
    held ? "This session has not taken it yet: choose “Apply now” in Servers or Plugins." : waiting > 0 ? "It applies in this session when this turn ends." : null,
  ].filter((p) => p !== null);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export interface FailurePorts {
  toast: Pick<typeof toast, "error">;
  reveal(path: string): Promise<{ revealed: boolean }>;
}
const appFailurePorts: FailurePorts = { toast, reveal: (path) => api.revealPath({ path }) };

/** An action failed and no form is there to show it. It stays until it was read. */
export function toastFailure(title: string, e: unknown, ports: FailurePorts = appFailurePorts): void {
  const file = settingsFileOf(e);
  ports.toast.error(failureTitle(title, e), {
    description: <span className="whitespace-pre-line break-words">{errorText(e)}</span>,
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
