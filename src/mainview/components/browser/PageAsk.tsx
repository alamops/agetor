import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isImeKey } from "@/lib/ime-key";
import { isWritingOutside } from "@/lib/text-entry";
import { cn } from "@/lib/utils";
import type { BrowserAsk } from "../../../shared/browser.ts";

type Choose = Extract<BrowserAsk, { kind: "choose" }>;
type Dialog = Extract<BrowserAsk, { kind: "dialog" }>;

/** The next option that can be picked, from one of them on, or the same when there is none. */
export function nextOption(options: Choose["options"], from: number, by: 1 | -1): number {
  for (let i = from + by; i >= 0 && i < options.length; i += by) if (!options[i]!.disabled) return i;
  return from;
}

/** The options of a list on the page, where the list is. The keyboard stays on the page, whose keys `BrowserPanel` hands over. */
export function PageChoice({ ask, at, onAt, onPick }: { ask: Choose; at: number; onAt: (index: number) => void; onPick: (index: number) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const { x, y, width, height } = ask.rect;
  const [place, setPlace] = useState<React.CSSProperties>({ left: x, top: y + height, minWidth: width, visibility: "hidden" });
  useEffect(() => {
    const el = list.current!;
    const room = el.offsetParent!.getBoundingClientRect();
    const above = y + height + el.offsetHeight > room.height && y > room.height - y - height;
    const maxHeight = Math.max(80, (above ? y : room.height - y - height) - 8);
    setPlace({ left: Math.max(4, Math.min(x, room.width - Math.max(el.offsetWidth, width) - 4)), minWidth: width, maxHeight, ...(above ? { bottom: room.height - y } : { top: y + height }) });
  }, [x, y, width, height]);
  useEffect(() => {
    list.current?.querySelector('[data-at="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at]);
  return (
    <div
      ref={list}
      role="listbox"
      aria-label="Options"
      data-testid="browser-choice"
      style={place}
      className="absolute z-20 max-w-full overflow-y-auto rounded-md border border-border bg-card p-1 text-sm text-card-foreground shadow-lg"
      onMouseDown={(e) => e.preventDefault()}
    >
      {ask.options.map((o, i) => (
        <div key={i}>
          {o.group !== null && o.group !== ask.options[i - 1]?.group && <div className="px-2 pb-0.5 pt-1.5 text-2xs font-medium text-muted-foreground">{o.group}</div>}
          <div
            role="option"
            aria-selected={o.selected}
            aria-disabled={o.disabled || undefined}
            data-at={i === at}
            onMouseMove={() => !o.disabled && onAt(i)}
            onClick={() => !o.disabled && onPick(i)}
            className={cn("cursor-default truncate rounded-sm px-2 py-1", i === at && "bg-accent text-accent-foreground", o.selected && "font-medium", o.disabled && "opacity-50")}
          >
            {o.label || " "}
          </div>
        </div>
      ))}
    </div>
  );
}

const LEAVE = "What you entered on this page may be lost.";

/** What a page asks with `alert`, `confirm` or `prompt`. */
export function PageDialog({ ask, site, onAnswer }: { ask: Dialog; site: string; onAnswer: (accept: boolean, text?: string) => void }) {
  const titleId = useId();
  const [text, setText] = useState(ask.value);
  const card = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // A page asks when it likes, also in the middle of a word: what is typed elsewhere goes on there, and what was typed on
  // the page must not press a button. Only Enter answers.
  useEffect(() => {
    if (!isWritingOutside(card.current!.closest("section"))) (field.current ?? card.current!).focus({ preventScroll: true });
  }, []);
  const leaving = ask.type === "beforeunload";
  const asks = ask.type === "prompt";
  const accept = () => onAnswer(true, asks ? text : undefined);
  return (
    <div className="absolute inset-0 z-20 flex items-start justify-center overflow-y-auto bg-background/50 p-4">
      <div
        ref={card}
        tabIndex={-1}
        role="alertdialog"
        aria-labelledby={titleId}
        data-testid="browser-dialog"
        className="mt-6 w-full max-w-sm outline-none rounded-lg border border-border bg-card p-4 text-card-foreground shadow-xl"
        onKeyDown={(e) => {
          if (isImeKey(e)) return;
          if (e.key === "Escape") onAnswer(false);
          else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) accept();
          else return;
          e.preventDefault();
          e.nativeEvent.stopImmediatePropagation();
        }}
      >
        <h3 id={titleId} className="text-sm font-medium">{leaving ? "Leave this page?" : `${site} says`}</h3>
        <p className="mt-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-sm text-muted-foreground">{leaving ? LEAVE : ask.message}</p>
        {asks && <Input ref={field} className="mt-3" aria-label="Answer" value={text} onChange={(e) => setText(e.target.value)} />}
        <div className="mt-4 flex justify-end gap-2">
          {ask.type !== "alert" && <Button size="sm" variant="outline" onClick={() => onAnswer(false)}>{leaving ? "Stay" : "Cancel"}</Button>}
          <Button size="sm" onClick={accept}>{leaving ? "Leave" : "OK"}</Button>
        </div>
      </div>
    </div>
  );
}
