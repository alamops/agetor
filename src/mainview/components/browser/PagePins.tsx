import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isImeKey } from "@/lib/ime-key";
import { pinSpots } from "@/lib/page-pins";
import type { BrowserPin } from "../../../shared/browser.ts";
import type { PageFit } from "./PageView";

const CARD_WIDTH = 288;
const GAP = 8;

interface Props {
  pins: BrowserPin[];
  /** The page's size in its own pixels. */
  page: { width: number; height: number };
  fit: PageFit | null;
  onRemove: (id: string) => void;
}

/** What agents pinned on the page, each at the corner of its element (docs/architecture/browser.md#pinned-comments). */
export function PagePins({ pins, page, fit, onRemove }: Props) {
  const [open, setOpen] = useState<string | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const shown = pins.find((p) => p.id === open) ?? null;
  const spots = pinSpots(pins, page, fit);
  const buttonOf = (id: string) => layer.current?.querySelector<HTMLElement>(`[data-pin="${id}"]`);

  const close = () => {
    if (card.current?.contains(document.activeElement)) buttonOf(open!)?.focus({ preventScroll: true });
    setOpen(null);
  };
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!shown) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeKey(e)) return;
      e.preventDefault();
      latest.current();
    };
    const onDown = (e: MouseEvent) => {
      const at = e.target as Node;
      if (!card.current?.contains(at) && !layer.current?.contains(at)) latest.current();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [shown === null]);

  const spot = shown && spots.get(shown.id);
  const around = shown && layer.current?.getBoundingClientRect();
  return (
    <div ref={layer} data-testid="page-pins" className="pointer-events-none absolute inset-0 overflow-hidden">
      {shown && spot && (
        <div aria-hidden className="absolute rounded-sm outline outline-2 outline-info" style={spot.box} />
      )}
      {pins.map((p) => (
        <button
          key={p.id}
          type="button"
          data-pin={p.id}
          data-testid="page-pin"
          aria-label={`Comment ${p.n} by ${p.by}, on ${p.what}`}
          aria-expanded={p.id === open}
          className="pointer-events-auto absolute flex size-6 items-center justify-center rounded-full rounded-bl-none border border-background bg-info text-2xs font-semibold tabular-nums text-info-foreground shadow-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
          style={spots.get(p.id)!.pin}
          onClick={() => setOpen(p.id === open ? null : p.id)}
        >
          {p.n}
        </button>
      ))}
      {shown && spot && around && createPortal(
        <div
          ref={card}
          role="group"
          aria-label={`Comment ${shown.n}`}
          data-popover-open=""
          data-testid="page-pin-card"
          className="fixed z-50 max-h-72 overflow-y-auto rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-md"
          style={placeCard(around, spot.pin)}
        >
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Bot className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate"><span className="font-medium text-foreground">{shown.by}</span> on {shown.what}</span>
            <Button size="icon" variant="ghost" className="ml-auto size-6 shrink-0" aria-label="Close" onClick={close}><X className="size-3.5" /></Button>
          </div>
          <p className="mt-1.5 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{shown.text}</p>
          <div className="mt-2 flex items-center gap-2">
            <span className="min-w-0 truncate text-2xs text-muted-foreground">{shown.with ? `${shown.with} is on it` : "Goes to the next step"}</span>
            {!shown.with && <Button size="sm" variant="outline" className="ml-auto h-7" onClick={() => { onRemove(shown.id); setOpen(null); }}>Remove</Button>}
          </div>
        </div>,
        // In the window it belongs to that dialog, which leaves it the Escape and takes Tab to it.
        layer.current?.closest('[role="dialog"]')?.firstElementChild ?? document.body,
      )}
    </div>
  );
}

/** Beside its pin, inside the window. */
function placeCard(around: DOMRect, pin: { left: number; top: number }): React.CSSProperties {
  const [x, y] = [around.left + pin.left, around.top + pin.top];
  const width = Math.min(CARD_WIDTH, window.innerWidth - 2 * GAP);
  const left = Math.max(GAP, Math.min(x, window.innerWidth - width - GAP));
  return y + 24 + GAP > window.innerHeight * 0.6 ? { left, width, bottom: window.innerHeight - y + GAP } : { left, width, top: y + 24 + GAP };
}
