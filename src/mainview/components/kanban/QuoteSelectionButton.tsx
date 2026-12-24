import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, ChevronDown, TextQuote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { Textarea } from "@/components/ui/textarea";
import { finishDictationForSubmit } from "@/lib/dictation/controller";
import { isDictationSessionElement, useIsDictationSessionTarget } from "@/lib/dictation/store";
import { isImeKey } from "@/lib/ime-key";
import { isMacPlatform } from "@/lib/platform";
import { formatQuote, placeReplyBox, REPLY_BOX_GAP } from "@/lib/quote-selection";
import { chooseReplyDefault, useReplyDefault, type ReplyAction } from "@/lib/reply-default";
import { cn } from "@/lib/utils";
import type { QuotedReply } from "../../../shared/types.ts";

/** The box's width, less in a window too narrow for it. */
const BOX_WIDTH = 340;
/** The field scrolls once its text is taller than this (about five lines). */
const FIELD_MAX_HEIGHT = 120;
/** The registered name of the painted selection (`::highlight(agetor-reply)`, index.css). */
const HIGHLIGHT = "agetor-reply";
/** Layers that can be open over the box; an Escape is theirs first. */
const LAYERS_ABOVE = '[role="dialog"][aria-modal="true"], [data-popover-open]';
const ACTION_LABEL: Record<ReplyAction, string> = { add: "Add to message", send: "Send now" };

type Position = ReturnType<typeof placeReplyBox> & { width: number };

/** The selected text and where it is. The range follows the document, not the live selection. */
interface Selected {
  text: string;
  range: Range;
}

interface Props {
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** A send or a save is in flight: the box does not open, and an open one keeps its text but adds and sends nothing. */
  disabled?: boolean;
  /** The conversation is out of view (another tab of the panel, the panel closing): the box is too, with its text kept. */
  hidden?: boolean;
  /** Whether a message can go to the agent now. While it can't, a reply can only be added to the message. */
  canSendNow: boolean;
  /** Expected words for dictating a reply. */
  projectWords?: string[];
  /** Put the quote alone in the message box. */
  onQuote: (quoted: string) => void;
  /** Keep the reply above the message box, to go out with the message. */
  onAddReply: (reply: QuotedReply) => void;
  /** Send the reply to the agent now. Resolves to whether it went; the box stays open when it did not. */
  onSendReply: (reply: QuotedReply) => Promise<boolean>;
}

/** Whether `node` lives inside `container` — Range.commonAncestorContainer
 *  can be a text node, so this walks up through `parentNode` rather than
 *  relying on `Element.contains`. */
function isNodeInside(node: Node | null, container: HTMLElement): boolean {
  let el: Node | null = node;
  while (el) {
    if (el === container) return true;
    el = el.parentNode;
  }
  return false;
}

/** The selection, when there is one worth quoting: at least one range, not
 *  collapsed, some non-whitespace text, and both its anchor and focus nodes
 *  inside `container`. */
function readSelected(container: HTMLElement): Selected | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const text = sel.toString();
  if (text.trim() === "") return null;
  if (!isNodeInside(sel.anchorNode, container) || !isNodeInside(sel.focusNode, container)) return null;
  return { text, range: sel.getRangeAt(0).cloneRange() };
}

/** Paint `range` as selected, or nothing. A webview without custom highlights just shows no paint. */
function paintSelected(range: Range | null): void {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
  if (range) CSS.highlights.set(HIGHLIGHT, new Highlight(range));
  else CSS.highlights.delete(HIGHLIGHT);
}

/**
 * The reply box: floats beside a text selection inside `containerRef` (the
 * run panel's messages viewport), with a field to write or dictate a reply
 * about the selected text. Enter and the send button add the reply to the
 * message or send it at once, whichever is the default; Cmd/Ctrl+Enter and
 * the menu do the other. The button of the empty box quotes the selection
 * into the message box with no reply.
 *
 * Two states:
 *
 * - **Following** the live selection: nothing is focused, so Cmd+C still
 *   copies, and the box goes away with the selection.
 * - **Held**, from the moment its field is used. Focusing a field takes the
 *   selection away, so the box keeps the text and its range, paints the range
 *   as selected, and stays until the reply is delivered, Escape is pressed,
 *   or something else is clicked while it is empty. Written text is never
 *   dropped by a click or a new selection.
 *
 * The position is worked out imperatively (`selectionchange`, `resize`,
 * capture-phase `scroll`, the container's own size), at most once a frame, so
 * no selection state goes through the message stream's render path.
 */
export function QuoteSelectionButton({ containerRef, disabled = false, hidden = false, canSendNow, projectWords, onQuote, onAddReply, onSendReply }: Props) {
  const [position, setPosition] = useState<Position | null>(null);
  const [text, setText] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const dictating = useIsDictationSessionTarget(fieldRef);
  const preferred = useReplyDefault();
  const defaultAction: ReplyAction = canSendNow ? preferred : "add";

  /** The selection the box was last placed for. */
  const selectedRef = useRef<Selected | null>(null);
  const heldRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  // Mirrors `position !== null`, readable inside the listeners.
  const visibleRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  // Read by the listeners without re-adding them on every send.
  const blockedRef = useRef(disabled || hidden);
  blockedRef.current = disabled || hidden;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  const close = useCallback(() => {
    selectedRef.current = null;
    heldRef.current = false;
    visibleRef.current = false;
    paintSelected(null);
    setPosition(null);
    setText("");
    setMenu(null);
  }, []);

  /** The box is in use: it stops following the live selection. */
  const hold = () => {
    if (heldRef.current || !selectedRef.current) return;
    heldRef.current = true;
    paintSelected(selectedRef.current.range);
  };

  const recompute = useCallback(() => {
    const container = containerRef.current;
    if (!heldRef.current) {
      const selected = container && !blockedRef.current ? readSelected(container) : null;
      selectedRef.current = selected;
      if (!selected) {
        visibleRef.current = false;
        setPosition(null);
        return;
      }
    }
    if (!container || !selectedRef.current) return;
    const rect = selectedRef.current.range.getBoundingClientRect();
    const box = container.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      // Not laid out. A held box stays where it was: its text may have been rendered anew while a reply is written.
      if (heldRef.current) return;
      visibleRef.current = false;
      setPosition(null);
      return;
    }
    // A selection scrolled out of view is not pointed at, unless a reply is being written about it.
    if (!heldRef.current && (rect.bottom < box.top || rect.top > box.bottom)) {
      visibleRef.current = false;
      setPosition(null);
      return;
    }
    const width = Math.min(BOX_WIDTH, window.innerWidth - 2 * REPLY_BOX_GAP);
    visibleRef.current = true;
    setPosition({
      ...placeReplyBox({ selection: rect, container: box, width, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }),
      width,
    });
  }, [containerRef]);

  // A send that starts, or the conversation going out of view, hides a box that only follows the selection.
  useEffect(() => {
    if (!heldRef.current && (disabled || hidden)) close();
    else if (!hidden) recompute();
  }, [disabled, hidden, close, recompute]);

  useEffect(() => {
    // The mouse button is down outside the box: the selection may still be growing, and a box under the pointer would get in its way.
    let selecting = false;
    const schedule = () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(recompute);
    };
    const onSelectionChange = () => {
      if (blockedRef.current || heldRef.current || selecting) return;
      // Fires on every keystroke of the message box too: no frame is asked for when nothing shows and nothing is selected.
      const sel = window.getSelection();
      if (!visibleRef.current && (!sel || sel.rangeCount === 0 || sel.isCollapsed)) return;
      schedule();
    };
    const onReposition = () => {
      if (visibleRef.current) schedule();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (boxRef.current?.contains(e.target as Node)) return;
      selecting = true;
      if (!visibleRef.current) return;
      // Written or spoken words are kept; only Escape drops them.
      if (heldRef.current && (textRef.current.trim() || isDictationSessionElement(fieldRef.current))) return;
      close();
    };
    const onPointerEnd = () => {
      if (!selecting) return;
      selecting = false;
      onSelectionChange();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // A box that is out of view with its tab keeps its text: this Escape is for something else.
      if (e.key !== "Escape" || !visibleRef.current || hiddenRef.current || e.defaultPrevented || isImeKey(e)) return;
      if (heldRef.current && document.querySelector(LAYERS_ABOVE)) return;
      // Marked as handled: the box can be gone from the document before the panel's own Escape listener looks for it.
      e.preventDefault();
      close();
    };

    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("resize", onReposition);
    // Capture phase: the messages list scrolls an inner div, not the
    // window/document, and scroll events don't bubble.
    document.addEventListener("scroll", onReposition, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("blur", onPointerEnd);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("resize", onReposition);
      document.removeEventListener("scroll", onReposition, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("blur", onPointerEnd);
      document.removeEventListener("keydown", onKeyDown);
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      paintSelected(null);
    };
  }, [recompute, close]);

  // Dragging the panel's edge resizes the conversation without a window resize.
  const shown = position !== null;
  useEffect(() => {
    const container = containerRef.current;
    if (!shown || !container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => recompute());
    observer.observe(container);
    return () => observer.disconnect();
  }, [shown, containerRef, recompute]);

  // The field grows with its text.
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, FIELD_MAX_HEIGHT)}px`;
  }, [text, shown, hidden]);

  const deliver = (action: ReplyAction) => {
    const selected = selectedRef.current;
    const written = text.trim();
    if (!selected || !written || disabled) return;
    const reply: QuotedReply = { id: crypto.randomUUID(), quote: selected.text, text: written };
    if (action === "send" && canSendNow) {
      void onSendReply(reply).then((sent) => {
        if (sent && selectedRef.current === selected) close();
      });
      return;
    }
    close();
    onAddReply(reply);
  };
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;

  /** An action picked in the menu. A recording ends first and its last words go in, as with Enter and the send button. */
  const pick = useCallback((action: ReplyAction) => {
    const selected = selectedRef.current;
    const done = finishDictationForSubmit(fieldRef.current);
    if (!done) {
      deliverRef.current(action);
      return;
    }
    void done.then((ok) => {
      // A macrotask later, so React has committed the words. Not delivered when they did not land, or the box is about something else by now.
      setTimeout(() => {
        if (ok && selectedRef.current === selected) deliverRef.current(action);
      }, 0);
    });
  }, []);

  const menuItems = useMemo((): ContextMenuItem[] => {
    const keys = { enter: "↵", other: isMacPlatform() ? "⌘↵" : "Ctrl+↵" };
    return [
      { id: "add", label: ACTION_LABEL.add, hint: defaultAction === "add" ? keys.enter : keys.other, onSelect: () => pick("add") },
      { id: "send", label: ACTION_LABEL.send, hint: defaultAction === "send" ? keys.enter : keys.other, disabled: !canSendNow, onSelect: () => pick("send") },
      { type: "separator", id: "separator" },
      {
        type: "submenu",
        id: "default",
        label: "Default",
        hint: ACTION_LABEL[preferred],
        items: (["add", "send"] as const).map((action) => ({
          id: `default-${action}`,
          label: ACTION_LABEL[action],
          checked: preferred === action,
          onSelect: () => chooseReplyDefault(action),
        })),
      },
    ];
  }, [defaultAction, preferred, canSendNow, pick]);

  if (!position) return null;

  const hasText = text.trim() !== "";
  // Send works on an empty field while a reply is being dictated into it: the click ends the recording and the words go in first.
  const showSend = hasText || dictating;
  // As in the message box's corner, the mic gives its place to the send button once there is text. It stays while it records.
  const showMic = !hasText || dictating;

  // Portaled to `document.body`: RunPanel's slide-over `<aside>` carries a
  // `translate-x-*` transform, which makes it the containing block for any
  // `position: fixed` descendant (per the CSS spec, a transformed ancestor
  // becomes the containing block for fixed descendants). Left in place, the
  // box's "viewport" coordinates would actually be relative to the aside
  // and paint off-screen.
  return (
    <>
      {createPortal(
        <div
          ref={boxRef}
          // RunPanel's Escape listeners check for `[data-quote-open]` before
          // closing the panel/search bar — without this attribute, dismissing
          // the box with Escape would also close a layer underneath it. Not
          // `data-popover-open`: that marker also gates the panel's Cmd/Ctrl+F
          // guard, and a passive text selection must not suppress find-in-panel.
          data-quote-open={hidden ? undefined : ""}
          data-testid="reply-box"
          data-dictation-scope=""
          style={{ position: "fixed", top: position.top, bottom: position.bottom, left: position.left, width: position.width }}
          className={cn("z-50 flex items-end gap-1 rounded-2xl border border-border bg-card p-1.5 text-card-foreground shadow-xl focus-within:ring-1 focus-within:ring-ring", hidden && "hidden")}
        >
          <div
            className="flex min-w-0 flex-1"
            // The field or its mic was pressed. The mic leaves the focus alone, so it is moved here: the words land at the
            // field's caret, and Enter delivers them.
            onPointerDownCapture={(e) => {
              hold();
              if (e.target !== fieldRef.current) fieldRef.current?.focus();
            }}
          >
            <Textarea
              ref={fieldRef}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onFocus={hold}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey || isImeKey(e)) return;
                e.preventDefault();
                deliver(e.metaKey || e.ctrlKey ? (defaultAction === "add" ? "send" : "add") : defaultAction);
              }}
              readOnly={disabled}
              aria-label="Reply to the selected text"
              placeholder="Write a reply"
              data-testid="reply-input"
              dictate={{ kind: "prose", projectWords }}
              // Without its mic the field keeps the room for it: the wrapper reaches under the buttons by that much.
              wrapperClassName={cn("min-w-0 flex-1", !showMic && "-mr-8 [&>div]:hidden")}
              className="block min-h-0 resize-none border-0 px-2.5 py-1.5 leading-5 shadow-none focus-visible:ring-0"
            />
          </div>
          {showSend ? (
            <div className="relative z-10 flex items-center gap-1">
              <Button
                size="icon"
                variant="ghost"
                className="size-8 rounded-lg text-muted-foreground"
                aria-label="Reply options"
                aria-haspopup="menu"
                aria-expanded={menu !== null}
                data-testid="reply-menu-button"
                blocked={disabled || !hasText}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ x: r.left, y: r.bottom + 6 });
                }}
              >
                <ChevronDown className="size-4" aria-hidden />
              </Button>
              <Button
                size="icon"
                className="size-8 rounded-lg"
                aria-label={ACTION_LABEL[defaultAction]}
                title={ACTION_LABEL[defaultAction]}
                data-testid="reply-send"
                data-dictation-submit=""
                blocked={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => deliver(defaultAction)}
              >
                <ArrowUp className="size-4" aria-hidden />
              </Button>
            </div>
          ) : (
            <Button
              size="icon"
              variant="ghost"
              className="size-8 rounded-lg text-muted-foreground"
              aria-label="Quote"
              title="Quote in the message box, without a reply"
              blocked={disabled}
              // The press must not collapse the selection before the click reads it.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const quoted = selectedRef.current ? formatQuote(selectedRef.current.text) : "";
                window.getSelection()?.removeAllRanges();
                close();
                if (quoted) onQuote(quoted);
              }}
            >
              <TextQuote className="size-4" aria-hidden />
            </Button>
          )}
        </div>,
        document.body,
      )}
      <ContextMenu
        open={menu !== null && !hidden}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        items={menuItems}
        onClose={() => setMenu(null)}
        label="Reply options"
        testId="reply-menu"
      />
    </>
  );
}
