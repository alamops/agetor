import { useEffect } from "react";
import { Mic, MicOff } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Tooltip } from "@/components/ui/tooltip";
import { SYSTEM_DICTATION_HINT, useDictation } from "@/lib/dictation";

/**
 * A microphone toggle for a chat composer (lib/dictation.ts). Each final
 * phrase goes to `onText`; words still being recognised show beside the
 * button. Where the webview has no speech API the button explains how to use
 * macOS Dictation instead. Nothing is sent: the text only lands in the box.
 */
export function DictationButton({
  onText,
  disabled,
  className,
  testId = "dictation-button",
}: {
  onText: (text: string) => void;
  disabled?: boolean;
  className?: string;
  testId?: string;
}) {
  const d = useDictation(onText);

  // A disabled composer (a send in flight) ends dictation.
  const { listening, stop } = d;
  useEffect(() => {
    if (disabled && listening) stop();
  }, [disabled, listening, stop]);

  useEffect(() => {
    if (d.error) toast.error(d.error);
  }, [d.error]);

  const label = !d.supported
    ? "Dictation (macOS)"
    : d.listening
      ? "Stop dictation"
      : "Dictate";

  return (
    <div className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {d.listening && d.interim && (
        <span
          aria-live="polite"
          data-testid={`${testId}-interim`}
          className="max-w-[12rem] truncate text-2xs italic text-muted-foreground"
        >
          {d.interim}
        </span>
      )}
      <Tooltip label={d.supported ? `${label} — speech is typed into the box; nothing is sent until you press Send` : SYSTEM_DICTATION_HINT} side="top" align="end">
        <button
          type="button"
          data-testid={testId}
          aria-label={label}
          aria-pressed={d.listening}
          disabled={disabled}
          onClick={() => {
            if (!d.supported) {
              toast(SYSTEM_DICTATION_HINT);
              return;
            }
            d.toggle();
          }}
          className={cn(
            "inline-flex size-8 shrink-0 items-center justify-center rounded-full border transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
            d.listening
              ? "animate-pulse border-danger bg-danger/10 text-danger"
              : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          {d.listening ? <MicOff className="size-4" aria-hidden /> : <Mic className="size-4" aria-hidden />}
        </button>
      </Tooltip>
    </div>
  );
}
