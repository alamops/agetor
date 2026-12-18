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

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  /**
   * Opt in to voice dictation (docs/plans/agetor-whisper.md §3.8). A field kind
   * (`"title"`) or `{ kind, taskId?, sinkId?, projectWords?, taskTitle? }`; see
   * `DictateProp` in `components/dictation/DictationMic.tsx`. Without it the
   * input renders exactly what it always did. With it the input sits in a
   * `relative` wrapper `div` with a mic inside its right edge, and carries
   * `data-dictation-kind`. Only a plain text input gets a mic: a `type`
   * other than text or search (password, number, email, ...) never does.
   *
   * Never toggle `dictate` between `undefined` and a value: that swaps the bare
   * element for the wrapper and REMOUNTS the field (caret, focus, IME and the
   * ref are lost). A screen that dictates only some of the time passes `null`
   * for "no mic": the wrapper stays, the mic and `data-dictation-kind` go, and
   * the field element keeps its identity.
   *
   * The mic follows the field's own session: while a recording, transcription
   * or retry targets this input its mic (and pill) stays mounted even if the
   * field is disabled or read-only. The room for it (`pr-10`) never depends on
   * `disabled`. `data-dictation-task` names the task the field belongs to.
   */
  dictate?: DictateProp | null;
  /** Outer layout classes (`flex-1`, `w-48`, `col-span-2`, ...) for the wrapper `div` a `dictate` field gets. Ignored without `dictate`. */
  wrapperClassName?: string;
}

const BASE =
  "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, dictate, wrapperClassName, ...props }, ref) =>
    dictate === undefined ? (
      <input type={type} ref={ref} className={cn(BASE, className)} {...props} />
    ) : (
      <DictatedInput
        ref={ref}
        type={type}
        className={className}
        dictate={dictate}
        wrapperClassName={wrapperClassName}
        {...props}
      />
    ),
);
Input.displayName = "Input";

/** The `dictate` branch, split out so a plain `Input` never subscribes to the dictation store. */
const DictatedInput = React.forwardRef<HTMLInputElement, InputProps & { dictate: DictateProp | null }>(
  ({ className, type, dictate, wrapperClassName, ...props }, ref) => {
    // A secret, a number or an address is never dictated, whatever the caller asked for.
    const textual = type === undefined || type === "text" || type === "search";
    const options = textual ? resolveDictate(dictate) : null;
    const available = useDictationAvailable();
    const { elRef, setRef } = useDictationField<HTMLInputElement>(ref, options);
    const sessionMine = useIsDictationSessionTarget(elRef);
    const dictatable = options !== null && available;
    const showMic = dictatable && ((!props.disabled && !props.readOnly) || sessionMine);
    return (
      <div className={cn("relative", wrapperClassName)}>
        <input
          type={type}
          ref={setRef}
          className={cn(BASE, className, dictatable && "pr-10")}
          {...props}
          placeholder={dictatable ? dictationPlaceholder(props.placeholder, !props.disabled && !props.readOnly) : props.placeholder}
          data-dictation-kind={dictatable ? options.kind : undefined}
          data-dictation-task={dictatable ? options.taskId : undefined}
        />
        {showMic ? <DictationMic fieldRef={elRef} options={options} placement="input" /> : null}
      </div>
    );
  },
);
DictatedInput.displayName = "DictatedInput";
