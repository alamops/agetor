import * as React from "react";
import { Search, X } from "lucide-react";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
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

export interface SearchInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> {
  value: string;
  onValueChange: (next: string) => void;
  /** `data-testid` on the `<input>`; the clear button gets `<testId>-clear`. */
  testId?: string;
  /** Extra classes on the bordered wrapper. */
  wrapperClassName?: string;
  /**
   * Opt in to voice dictation (docs/plans/agetor-whisper.md §3.8): `"search"`
   * or `{ kind, ... }` (`DictateProp`, `components/dictation/DictationMic.tsx`).
   * The mic is the last item of the bordered wrapper, after the clear button;
   * the input carries `data-dictation-kind`. Without it the box renders exactly
   * what it always did.
   *
   * Never toggle `dictate` between `undefined` and a value: that swaps the
   * component type and REMOUNTS the input (caret, focus, IME and the ref are
   * lost). A screen that dictates only some of the time passes `null` for "no
   * mic": the same tree stays, the mic and `data-dictation-kind` go, and the
   * input element keeps its identity.
   *
   * While a recording, transcription or retry targets this box its mic (and
   * pill) stays mounted even if the box is disabled or read-only.
   */
  dictate?: DictateProp | null;
}

/**
 * A search box: magnifier, text field and a clear (×) button that shows only
 * while there is text. Clearing empties the field and puts focus back in it,
 * so the full list is one click away.
 */
export const SearchInput = React.forwardRef<HTMLInputElement, SearchInputProps>(({ dictate, ...props }, ref) =>
  dictate === undefined ? (
    <SearchInputView ref={ref} {...props} />
  ) : (
    <DictatedSearchInput ref={ref} dictate={dictate} {...props} />
  ),
);
SearchInput.displayName = "SearchInput";

/** The `dictate` branch, split out so a plain `SearchInput` never subscribes to the dictation store. */
const DictatedSearchInput = React.forwardRef<HTMLInputElement, Omit<SearchInputProps, "dictate"> & { dictate: DictateProp | null }>(
  ({ dictate, ...props }, ref) => {
    const options = resolveDictate(dictate);
    const available = useDictationAvailable();
    const { elRef, setRef } = useDictationField<HTMLInputElement>(ref, options);
    const sessionMine = useIsDictationSessionTarget(elRef);
    const dictatable = options !== null && available;
    const showMic = dictatable && ((!props.disabled && !props.readOnly) || sessionMine);
    return (
      <SearchInputView
        ref={setRef}
        {...props}
        placeholder={dictatable ? dictationPlaceholder(props.placeholder, !props.disabled && !props.readOnly) : props.placeholder}
        data-dictation-kind={dictatable ? options.kind : undefined}
        data-dictation-task={dictatable ? options.taskId : undefined}
        trailing={showMic ? <DictationMic fieldRef={elRef} options={options} placement="inline" /> : null}
      />
    );
  },
);
DictatedSearchInput.displayName = "DictatedSearchInput";

interface SearchInputViewProps extends Omit<SearchInputProps, "dictate"> {
  /** The dictation mic, when there is one: it takes the right edge the clear button otherwise pulls toward. */
  trailing?: React.ReactNode;
}

const SearchInputView = React.forwardRef<HTMLInputElement, SearchInputViewProps>(
  ({ value, onValueChange, testId, wrapperClassName, className, trailing, "aria-label": ariaLabel, ...props }, ref) => {
    const innerRef = React.useRef<HTMLInputElement>(null);
    React.useImperativeHandle(ref, () => innerRef.current as HTMLInputElement);
    return (
      <div
        className={cn(
          "flex h-9 items-center gap-2 rounded-md border border-input bg-background px-3 focus-within:ring-1 focus-within:ring-ring",
          wrapperClassName,
        )}
      >
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          ref={innerRef}
          type="text"
          data-testid={testId}
          {...IDENTIFIER_INPUT_PROPS}
          {...props}
          aria-label={ariaLabel}
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
          className={cn(
            "h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
            className,
          )}
        />
        {value ? (
          <button
            type="button"
            data-testid={testId ? `${testId}-clear` : undefined}
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              onValueChange("");
              innerRef.current?.focus();
            }}
            className={`${trailing ? "" : "-mr-1.5 "}flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring`}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
        {trailing ?? null}
      </div>
    );
  },
);
SearchInputView.displayName = "SearchInputView";
