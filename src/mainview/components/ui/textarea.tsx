import * as React from "react";
import { cn } from "@/lib/utils";
import { useIsDictationSessionTarget } from "../../lib/dictation/store.ts";
import {
  DictationMic,
  resolveDictate,
  dictationPlaceholder,
  useDictationAvailable,
  useDictationField,
  type DictateProp,
} from "../dictation/DictationMic.tsx";

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  /**
   * Opt in to voice dictation (docs/plans/agetor-whisper.md §3.8). A field kind
   * (`"prose"`) or `{ kind, taskId?, sinkId?, projectWords?, taskTitle? }`; see
   * `DictateProp` in `components/dictation/DictationMic.tsx`. Without it the
   * textarea renders exactly what it always did. With it the textarea sits in a
   * `relative` wrapper `div` with a mic bottom-right, and carries
   * `data-dictation-kind`.
   *
   * Never toggle `dictate` between `undefined` and a value: that swaps the bare
   * element for the wrapper and REMOUNTS the field (caret, focus, IME and the
   * ref are lost). A screen that dictates only some of the time passes `null`
   * for "no mic": the wrapper stays, the mic and `data-dictation-kind` go, and
   * the field element keeps its identity.
   *
   * The mic follows the field's own session, not only the field's state: while a
   * recording, transcription or retry targets this textarea the mic (and its
   * pill) stays mounted even if the field is disabled or read-only (a send in
   * flight), so the user can still see and stop the microphone. The room for it
   * (`pr-10`) never depends on `disabled`, so the box does not re-wrap on a send.
   * `data-dictation-task` names the task a run panel composer shows, so a late
   * transcript never lands in a box that has moved on to another task.
   */
  dictate?: DictateProp | null;
  /** Outer layout classes (`flex-1`, `h-full`, `col-span-2`, ...) for the wrapper `div` a `dictate` field gets. Ignored without `dictate`. */
  wrapperClassName?: string;
}

const BASE =
  "flex min-h-[80px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, dictate, wrapperClassName, ...props }, ref) =>
    dictate === undefined ? (
      <textarea ref={ref} className={cn(BASE, className)} {...props} />
    ) : (
      <DictatedTextarea ref={ref} className={className} dictate={dictate} wrapperClassName={wrapperClassName} {...props} />
    ),
);
Textarea.displayName = "Textarea";

/** The `dictate` branch, split out so a plain `Textarea` never subscribes to the dictation store. */
const DictatedTextarea = React.forwardRef<HTMLTextAreaElement, TextareaProps & { dictate: DictateProp | null }>(
  ({ className, dictate, wrapperClassName, ...props }, ref) => {
    const options = resolveDictate(dictate);
    const available = useDictationAvailable();
    const { elRef, setRef } = useDictationField<HTMLTextAreaElement>(ref, options);
    const sessionMine = useIsDictationSessionTarget(elRef);
    const dictatable = options !== null && available;
    const showMic = dictatable && ((!props.disabled && !props.readOnly) || sessionMine);
    const resizable = !/(^|\s)resize-none(\s|$)/.test(className ?? "");
    return (
      <div className={cn("relative", wrapperClassName)}>
        <textarea
          ref={setRef}
          className={cn(BASE, className, dictatable && "pr-10")}
          {...props}
          placeholder={dictatable ? dictationPlaceholder(props.placeholder, !props.disabled && !props.readOnly) : props.placeholder}
          data-dictation-kind={dictatable ? options.kind : undefined}
          data-dictation-task={dictatable ? options.taskId : undefined}
        />
        {showMic ? (
          <DictationMic fieldRef={elRef} options={options} placement={resizable ? "textarea-resizable" : "textarea"} />
        ) : null}
      </div>
    );
  },
);
DictatedTextarea.displayName = "DictatedTextarea";
