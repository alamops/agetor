/**
 * Mounted once in `App.tsx` (docs/plans/agetor-whisper.md §4.5). It owns the
 * three window-level pieces of dictation and renders nothing else:
 *
 *   1. `ensureStatus()` on mount, and the one Cmd+D / Escape listener
 *      (`installDictationShortcut`), disposed on unmount. `getTarget` builds a
 *      `DictationTarget` from the focused field's registered `DictateOptions`
 *      (`getDictationFieldOptions`, filled by `Textarea`, `Input` and
 *      `SearchInput`), so Cmd+D carries the field's task id, sink id, project
 *      words and task title just like its mic does.
 *   2. The notice stack: every store notice, with its action button wired to
 *      `runNoticeAction` and a close button wired to `dismissNotice`. Info
 *      notices expire on the store's ttl; errors stay until dismissed.
 *   3. The setup panel, opened when the controller asks for it
 *      (`setupRequested`), which this clears as it opens.
 *   4. The commit probe (`CommitProbe`): a tracked submit counts as settled only
 *      once React has committed the form's own clear or unmount, and the probe,
 *      mounted in the same React root as every form, is what sees that commit
 *      (`lib/dictation/commit-probe.ts`, review 2 R2-M1).
 *
 * The model-download events reach `applyDictationModelEvent` through
 * `App.tsx`'s single app-event handler: no stream is opened here.
 */
import * as React from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { DictationFieldKind } from "../../../shared/dictation.ts";
import { CommitProbe } from "../../lib/dictation/commit-probe.ts";
import { runNoticeAction, type DictationTarget } from "../../lib/dictation/controller.ts";
import { installDictationShortcut } from "../../lib/dictation/shortcut.ts";
import {
  clearDictationSetupRequest,
  dismissNotice,
  ensureStatus,
  getDictationSnapshot,
  subscribeDictation,
  type DictationNotice,
} from "../../lib/dictation/store.ts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { getDictationFieldOptions } from "./DictationMic.tsx";
import { DictationSetup } from "./DictationSetup.tsx";

/** `getTarget` for the shortcut: the focused field's options, or null when the field never registered (no chord then). */
export function dictationTargetFor(
  el: HTMLTextAreaElement | HTMLInputElement,
  kind: DictationFieldKind,
): DictationTarget | null {
  const options = getDictationFieldOptions(el);
  if (!options) return null;
  return {
    el,
    // The element's own mark is what the shortcut matched on; the registered options may carry the same kind.
    kind,
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    ...(options.sinkId !== undefined ? { sinkId: options.sinkId } : {}),
    ...(options.projectWords !== undefined ? { projectWords: options.projectWords } : {}),
    ...(options.taskTitle !== undefined ? { taskTitle: options.taskTitle } : {}),
  };
}

function NoticeCard({ notice }: { notice: DictationNotice }): React.ReactElement {
  const isError = notice.tone === "error";
  return (
    <div
      data-testid="dictation-notice"
      data-tone={notice.tone}
      className={cn(
        "pointer-events-auto flex items-start gap-2 rounded-md border bg-card px-3 py-2 text-xs text-card-foreground shadow-lg",
        isError ? "border-danger/40" : "border-border",
      )}
    >
      <span className={cn("min-w-0 flex-1 break-words", isError && "text-foreground")}>{notice.text}</span>
      {notice.action ? (
        <Button
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2 text-2xs"
          data-testid="dictation-notice-action"
          onClick={() => runNoticeAction(notice)}
        >
          {notice.action.label}
        </Button>
      ) : null}
      <button
        type="button"
        aria-label="Dismiss"
        title="Dismiss"
        data-testid="dictation-notice-dismiss"
        onClick={() => dismissNotice(notice.id)}
        className="-mr-1 flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

// Selectors return a value that is stable between changes, so the timer's per-second store updates never re-render the provider.
const selectNotices = (): readonly DictationNotice[] => getDictationSnapshot().notices;
const selectSetupRequested = (): boolean => getDictationSnapshot().setupRequested;

/** The notice stack. Always mounted, so a polite live region exists before its first message. */
function NoticeHost(): React.ReactElement | null {
  const notices = React.useSyncExternalStore(subscribeDictation, selectNotices, selectNotices);
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      role="status"
      aria-live="polite"
      data-testid="dictation-notices"
      // Above dialogs (z-50); never swallows a click outside the cards.
      className="pointer-events-none fixed inset-x-0 bottom-4 z-[100] mx-auto flex w-full max-w-md flex-col gap-2 px-4"
    >
      {notices.map((n) => (
        <NoticeCard key={n.id} notice={n} />
      ))}
    </div>,
    document.body,
  );
}

export function DictationProvider(): React.ReactElement {
  const setupRequested = React.useSyncExternalStore(subscribeDictation, selectSetupRequested, selectSetupRequested);
  const [setupOpen, setSetupOpen] = React.useState(false);

  React.useEffect(() => {
    void ensureStatus();
    return installDictationShortcut(dictationTargetFor);
  }, []);

  // The controller asked for the panel: open it and take the request back, so the next first click can ask again.
  React.useEffect(() => {
    if (!setupRequested) return;
    setSetupOpen(true);
    clearDictationSetupRequest();
  }, [setupRequested]);

  return (
    <>
      <CommitProbe />
      <NoticeHost />
      <DictationSetup open={setupOpen} onClose={() => setSetupOpen(false)} />
    </>
  );
}
