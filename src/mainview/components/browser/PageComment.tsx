import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquarePlus } from "lucide-react";
import { toast } from "sonner";
import { REPLY_FIELD_CLASS, ReplyField } from "@/components/kanban/ReplyField";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { modifiersOf, wheelBy } from "@/lib/browser-input";
import { isImeKey } from "@/lib/ime-key";
import { type MessageTarget, NOT_ADDED } from "@/lib/message-target";
import { areaBetween, savePicture, stepOf } from "@/lib/page-comment";
import { placeReplyBox, REPLY_BOX_GAP } from "@/lib/quote-selection";
import { pageCommentDefault, type ReplyAction } from "@/lib/reply-default";
import type { PageFit } from "./PageView";
import type { BrowserClientMessage, BrowserPicked, BrowserRect, BrowserServerMessage, BrowserSpot } from "../../../shared/browser.ts";

const BOX_WIDTH = 340;
/** After the page has scrolled, what is under the pointer is something else. */
const SETTLE_MS = 120;
/** Layers that can be open over the comment; an Escape is theirs first. */
const LAYERS_ABOVE = '[role="dialog"][aria-modal="true"], [data-popover-open]';

interface Point {
  x: number;
  y: number;
}

export interface CommentHandle {
  receive(m: Extract<BrowserServerMessage, { t: "pointed" | "picked" }>): void;
  /** The bubble from the toolbar is over the page, or was let go there. */
  drag(e: { clientX: number; clientY: number }, end: boolean): void;
}

interface Props {
  handle: React.RefObject<CommentHandle | null>;
  target: MessageTarget;
  /** Changes with the size of the page. */
  size: { width: number; height: number };
  /** Where the page is when it has a size of its own; null: it fills the panel. */
  fit: PageFit | null;
  /** On a device: gives its picture as it is now. */
  still: (() => Promise<ImageBitmap>) | null;
  send: (message: BrowserClientMessage) => void;
  onLeave: () => void;
}

/**
 * What lies over a page while the user comments on it: the element under the
 * pointer lights up, and a click, a box drawn around an area or the bubble
 * dropped there opens a box to write in. The page gets none of it but the
 * wheel. Mount it for one page and one round of comments.
 */
export function PageComment({ handle, target, size, fit, still, send, onLeave }: Props) {
  const scale = fit?.scale ?? 1;
  const page = still ? "screen" : "page";
  /** Its picture when it was picked. What is on a device can change while the user writes. */
  const taken = useRef<Promise<ImageBitmap> | null>(null);
  const [asked, setAsked] = useState(false);
  const layer = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [pointed, setPointed] = useState<BrowserSpot | null>(null);
  const [picked, setPicked] = useState<BrowserPicked | null>(null);
  const [drawing, setDrawing] = useState<BrowserRect | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const pressed = useRef<Point | null>(null);
  const last = useRef<Point | null>(null);
  const frame = useRef(0);
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);

  const at = (e: { clientX: number; clientY: number }): Point => {
    const r = layer.current!.getBoundingClientRect();
    return { x: Math.round((e.clientX - r.left) / scale), y: Math.round((e.clientY - r.top) / scale) };
  };
  const inside = ({ x, y }: Point) => x >= 0 && y >= 0 && x < size.width && y < size.height;
  const point = (p: Point) => {
    last.current = p;
    frame.current ||= requestAnimationFrame(() => {
      frame.current = 0;
      if (last.current) send({ t: "point", ...last.current });
    });
  };
  const pick = (on: Point | BrowserRect | null) => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    clearTimeout(settle.current);
    setAsked(true);
    send({ t: "pick", on });
  };
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    clearTimeout(settle.current);
  }, []);

  useImperativeHandle(handle, () => ({
    receive(m) {
      if (m.t === "pointed") return setPointed(m.at);
      setAsked(false);
      setPicked(m.picked);
      setPointed(null);
      taken.current = m.picked && still ? still() : null;
      taken.current?.catch(() => {});
      if (!m.picked) toast(`That is gone from the ${page}. Pick it again.`);
    },
    drag(e, end) {
      const p = at(e);
      if (!inside(p)) return end ? onLeave() : setPointed(null);
      if (end) pick(p);
      else point(p);
    },
  }));

  // The keys are for what is pointed at, and then for the comment.
  useEffect(() => layer.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    if (picked) field.current?.focus({ preventScroll: true });
  }, [picked]);

  const again = () => {
    setPicked(null);
    setText("");
    layer.current?.focus({ preventScroll: true });
  };
  const onEscape = useRef(() => {});
  onEscape.current = picked ? again : onLeave;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeKey(e) || document.querySelector(LAYERS_ABOVE)) return;
      e.preventDefault();
      onEscape.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isImeKey(e) || busy) return;
    if (e.key === "Enter" && !picked && pointed) {
      e.preventDefault();
      return pick(null);
    }
    const to = stepOf(e);
    // With words in the box, the arrows move in them.
    if (text) return;
    if (to) {
      e.preventDefault();
      if (picked || pointed) send({ t: "step", to });
      else point({ x: Math.round(size.width / 2), y: Math.round(size.height / 2) });
      if (picked) pick(null);
    }
  };

  const deliver = async (action: ReplyAction) => {
    if (!picked || busy) return;
    setBusy(true);
    try {
      const reply = { id: crypto.randomUUID(), quote: picked.spot.what, text: text.trim(), page: { ...picked.spot, picture: await savePicture(picked, await taken.current?.catch(() => null)) } };
      if (action === "send" && target.canSendNow) {
        if (await target.send(reply)) onLeave();
        else toast.error("The comment was not sent. The conversation says why.", { description: reply.text });
      } else {
        // For the next one.
        if (target.add(reply)) again();
        else toast.error(NOT_ADDED, { description: reply.text });
      }
    } catch (e) {
      toast.error("Couldn't send the comment", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  // The wheel still scrolls the page. React's own listener could not keep it from the app.
  const now = useRef({ send, picked, point, height: size.height });
  now.current = { send, picked, point, height: size.height };
  useEffect(() => {
    const el = layer.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (now.current.picked) return;
      const p = at(e);
      now.current.send({ t: "wheel", ...p, ...wheelBy(e, now.current.height), modifiers: modifiersOf(e) });
      setPointed(null);
      clearTimeout(settle.current);
      settle.current = setTimeout(() => now.current.point(p), SETTLE_MS);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Beside what it is about, over the page. Its box is in the document's body, because the panel has a transform.
  const [place, setPlace] = useState<React.CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (!picked) return setPlace(null);
    const over = layer.current!.getBoundingClientRect();
    const { x, y, width: w, height: h } = scaled(picked.rect, scale);
    // A phone can be narrower than the box.
    const around = layer.current!.offsetParent!.getBoundingClientRect();
    const width = Math.min(BOX_WIDTH, around.width - 2 * REPLY_BOX_GAP);
    const { left, ...rest } = placeReplyBox({
      selection: { top: over.top + y, bottom: over.top + y + h, left: over.left + x, right: over.left + x + w }, container: around, width, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    });
    setPlace({ ...rest, width, left: Math.max(around.left + REPLY_BOX_GAP, Math.min(left, around.right - width - REPLY_BOX_GAP)) });
  }, [picked, size, scale]);

  const lit = drawing ? { rect: drawing, what: "" } : picked ? { rect: picked.rect, what: picked.spot.what } : pointed;
  return (
    <>
      <div
        ref={layer}
        tabIndex={0}
        role="application"
        aria-label={`Comment on the ${page}. The arrow keys move to the part around, inside or beside. Enter picks it. Escape leaves.`}
        data-testid="page-comment"
        data-quote-open=""
        style={fit ? { left: fit.left, top: fit.top, width: size.width * scale, height: size.height * scale } : { inset: 0 }}
        className="absolute cursor-crosshair touch-none select-none overflow-hidden outline-none ring-inset ring-info focus-visible:ring-1"
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (e.button !== 0 || busy) return;
          pressed.current = at(e);
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (pressed.current) setDrawing(areaBetween(pressed.current, at(e)));
          else if (!picked) point(at(e));
        }}
        onPointerLeave={() => {
          last.current = null;
          if (!pressed.current) setPointed(null);
        }}
        onPointerUp={(e) => {
          const from = pressed.current;
          pressed.current = null;
          setDrawing(null);
          if (from) pick(areaBetween(from, at(e)) ?? at(e));
        }}
        onPointerCancel={() => {
          pressed.current = null;
          setDrawing(null);
        }}
      >
        {lit && <Lit what={lit.what} rect={scaled(lit.rect, scale)} below={picked !== null && !drawing && place?.bottom !== undefined} />}
        {!lit && <p className="pointer-events-none absolute inset-x-0 bottom-3 mx-auto w-fit max-w-[90%] rounded-md border border-border bg-card px-2.5 py-1 text-xs text-card-foreground shadow-md">{asked ? "Reading the screen…" : `Click a part of the ${page}, or draw a box around an area`}</p>}
      </div>
      {picked && createPortal(
        <div data-quote-open="" data-dictation-scope="" data-testid="page-comment-box" className={`fixed z-50 ${REPLY_FIELD_CLASS}`} style={place ?? { opacity: 0, width: BOX_WIDTH }} onKeyDown={onKeyDown}>
          <ReplyField
            text={text}
            onText={setText}
            fieldRef={field}
            label={`Comment on ${picked.spot.what}`}
            placeholder="Write a comment"
            preference={pageCommentDefault}
            disabled={busy || target.disabled}
            canSendNow={target.canSendNow}
            projectWords={target.projectWords}
            onDeliver={(action) => void deliver(action)}
          />
        </div>,
        document.body,
      )}
    </>
  );
}

/** From the measure of the page to that of the panel. */
const scaled = (r: BrowserRect, by: number): BrowserRect => ({ x: r.x * by, y: r.y * by, width: r.width * by, height: r.height * by });

/** What is meant. `below`: the box to write in is above it, where its name would be. */
function Lit({ rect, what, below }: { rect: BrowserRect; what: string; below: boolean }) {
  const label = below ? { top: "calc(100% + 4px)" } : rect.y > 24 ? { bottom: "calc(100% + 4px)" } : { top: Math.max(4, 4 - rect.y) };
  return (
    <div aria-hidden={what === ""} data-testid="page-comment-spot" className="pointer-events-none absolute rounded-sm bg-info/15 outline outline-2 outline-info" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}>
      {what && (
        <span role="status" className="absolute left-0 max-w-64 truncate rounded-sm bg-info px-1.5 py-0.5 text-3xs font-medium text-info-foreground" style={label}>
          {what}
        </span>
      )}
    </div>
  );
}

/** Press it, or drag the bubble from it to the page. */
export function CommentButton({ on, page, blocked, onToggle, onDrag }: { on: boolean; page: "page" | "screen"; blocked: string | null; onToggle: () => void; onDrag: (e: PointerEvent, end: boolean) => void }) {
  const [bubble, setBubble] = useState<Point | null>(null);
  const from = useRef<Point | null>(null);
  const dragged = useRef(false);
  const drag = useRef(onDrag);
  drag.current = onDrag;
  const moving = useRef<AbortController | null>(null);
  useEffect(() => () => moving.current?.abort(), []);
  const onPointerDown = (e: React.PointerEvent) => {
    dragged.current = false;
    if (e.button !== 0 || blocked) return;
    from.current = { x: e.clientX, y: e.clientY };
    const { signal } = (moving.current = new AbortController());
    const end = (ev: PointerEvent) => {
      moving.current?.abort();
      setBubble(null);
      if (dragged.current) drag.current(ev, true);
    };
    window.addEventListener("pointermove", (ev) => {
      if (!dragged.current && !areaBetween(from.current!, { x: ev.clientX, y: ev.clientY })) return;
      dragged.current = true;
      setBubble({ x: ev.clientX, y: ev.clientY });
      drag.current(ev, false);
    }, { signal });
    window.addEventListener("pointerup", end, { signal });
    window.addEventListener("pointercancel", end, { signal });
  };
  return (
    <>
      <Tooltip label={blocked ?? `Comment on the ${page}. Press it, or drag it onto something.`}>
        <Button
          size="icon"
          variant={on ? "secondary" : "ghost"}
          className="size-7 shrink-0 touch-none"
          aria-label={`Comment on the ${page}`}
          aria-pressed={on}
          data-testid="page-comment-button"
          blocked={blocked !== null}
          onPointerDown={onPointerDown}
          onClick={() => {
            if (!dragged.current) onToggle();
            dragged.current = false;
          }}
        >
          <MessageSquarePlus className="size-3.5" />
        </Button>
      </Tooltip>
      {bubble && createPortal(
        <div aria-hidden className="pointer-events-none fixed z-50 flex size-7 -translate-x-1 -translate-y-7 items-center justify-center rounded-full rounded-bl-none bg-info text-info-foreground shadow-lg" style={{ left: bubble.x, top: bubble.y }}>
          <MessageSquarePlus className="size-3.5" />
        </div>,
        document.body,
      )}
    </>
  );
}
