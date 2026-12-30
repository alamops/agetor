import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { TextQuote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isDictationSessionElement } from "@/lib/dictation/store";
import { isImeKey } from "@/lib/ime-key";
import { formatQuote, placeReplyBox, REPLY_BOX_GAP } from "@/lib/quote-selection";
import { quoteDefault, type ReplyAction } from "@/lib/reply-default";
import { cn } from "@/lib/utils";
import type { QuotedReply } from "../../../shared/types.ts";
import { REPLY_FIELD_CLASS, ReplyField } from "./ReplyField";

/** The box's width, less in a window too narrow for it. */
const BOX_WIDTH = 340;
/** The registered name of the painted selection (`::highlight(agetor-reply)`, index.css). */
const HIGHLIGHT = "agetor-reply";
/** Layers that can be open over the box; an Escape is theirs first. */
const LAYERS_ABOVE = '[role="dialog"][aria-modal="true"], [data-popover-open]';

type Position = ReturnType<typeof placeReplyBox> & { width: number };

/** The selected text and where it is. The range follows the document, not the live selection. */
interface Selected {
  text: string;
  range: Range;
  /** Selected from its end to its start. */
  backward: boolean;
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
  const range = sel.getRangeAt(0).cloneRange();
  const backward = sel.anchorNode !== range.startContainer || sel.anchorOffset !== range.startOffset;
  return { text, range, backward };
}

/** Paint `range` as selected, or nothing. A webview without custom highlights just shows no paint. */
function paintSelected(range: Range | null): void {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
  // Emptied before it is replaced or removed: WebKit draws the text again when a highlight loses its ranges, but not when
  // the highlight itself is taken out, and the old paint then stays on screen beside the next selection.
  CSS.highlights.get(HIGHLIGHT)?.clear();
  if (range) CSS.highlights.set(HIGHLIGHT, new Highlight(range));
  else CSS.highlights.delete(HIGHLIGHT);
}

/** The ends of the live selection, or null without one. */
function liveRange(): Range | null {
  const sel = window.getSelection();
  return sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.getRangeAt(0).cloneRange() : null;
}

function sameRange(a: Range | null, b: Range | null): boolean {
  if (!a || !b) return a === b;
  return a.startContainer === b.startContainer && a.startOffset === b.startOffset && a.endContainer === b.endContainer && a.endOffset === b.endOffset;
}

/** Make `selected` the live selection again, in the direction it was made. False when its text is gone. */
function selectAgain({ range, backward }: Selected): boolean {
  const sel = window.getSelection();
  if (!sel || range.collapsed) return false;
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (backward) sel.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset);
  else sel.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
  return !sel.isCollapsed;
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
 * - **Held**, from the moment its field has the focus: at once for a selection
 *   made with the mouse, so a reply can be typed right away. Focusing a field
 *   takes the selection away, so the box keeps the text and its range, paints
 *   the range as selected, copies it on Cmd/Ctrl+C, and stays until the reply
 *   is delivered, Escape is pressed, or, while it is empty, something else is
 *   clicked or the text is scrolled out of view. The text is selected again
 *   after an Escape or a scroll. Written text is never dropped by a click, a
 *   scroll or a new selection.
 * - **Following** the live selection, for one made in another way (the
 *   keyboard, a right-click): the focus stays where it is, so the selection
 *   can still be extended, and the box goes away with it.
 *
 * The position is worked out imperatively (`selectionchange`, `resize`,
 * capture-phase `scroll`, the container's own size), at most once a frame, so
 * no selection state goes through the message stream's render path.
 */
export function QuoteSelectionButton({ containerRef, disabled = false, hidden = false, canSendNow, projectWords, onQuote, onAddReply, onSendReply }: Props) {
  const [position, setPosition] = useState<Position | null>(null);
  const [text, setText] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);

  /** The selection the box was last placed for. */
  const selectedRef = useRef<Selected | null>(null);
  const heldRef = useRef(false);
  /** The next placement focuses the field: the selection was just made with the mouse. */
  const focusRef = useRef(false);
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
    focusRef.current = false;
    visibleRef.current = false;
    paintSelected(null);
    setPosition(null);
    setText("");
  }, []);

  /** The box is in use: it stops following the live selection. */
  const hold = useCallback(() => {
    if (heldRef.current || !selectedRef.current) return;
    heldRef.current = true;
    paintSelected(selectedRef.current.range);
  }, []);

  /** Written or spoken words are kept; only Escape drops them. */
  const hasWords = useCallback(() => textRef.current.trim() !== "" || isDictationSessionElement(fieldRef.current), []);

  /** The box goes and gives the text its live selection back. */
  const release = useCallback(() => {
    const held = heldRef.current ? selectedRef.current : null;
    close();
    if (!held) return;
    fieldRef.current?.blur();
    selectAgain(held);
  }, [close]);

  const recompute = useCallback(() => {
    const hide = () => {
      focusRef.current = false;
      visibleRef.current = false;
      setPosition(null);
    };
    const container = containerRef.current;
    if (!heldRef.current) {
      const selected = container && !blockedRef.current ? readSelected(container) : null;
      selectedRef.current = selected;
      if (!selected) return hide();
    }
    if (!container || !selectedRef.current) return;
    const rect = selectedRef.current.range.getBoundingClientRect();
    const box = container.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      // Not laid out. A held box stays where it was: its text may have been rendered anew while a reply is written.
      if (!heldRef.current) hide();
      return;
    }
    // A selection scrolled out of view is not pointed at, unless a reply is being written about it.
    if (rect.bottom < box.top || rect.top > box.bottom) {
      if (!heldRef.current) return hide();
      if (!hasWords()) return release();
    }
    const width = Math.min(BOX_WIDTH, window.innerWidth - 2 * REPLY_BOX_GAP);
    visibleRef.current = true;
    setPosition({
      ...placeReplyBox({ selection: rect, container: box, width, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }),
      width,
    });
  }, [containerRef, release, hasWords]);

  // Once the box is there. Held first: the focus takes the live selection away, and the box must not go with it.
  useLayoutEffect(() => {
    if (!position || !focusRef.current) return;
    focusRef.current = false;
    hold();
    fieldRef.current?.focus({ preventScroll: true });
  }, [position, hold]);

  // A send that starts, or the conversation going out of view, hides a box that only follows the selection.
  useEffect(() => {
    if (!heldRef.current && (disabled || hidden)) close();
    else if (!hidden) recompute();
  }, [disabled, hidden, close, recompute]);

  useEffect(() => {
    // The mouse button is down outside the box: the selection may still be growing, and a box under the pointer would get in its way.
    let selecting = false;
    // What was selected when it went down, and whether it was a plain press of the main button.
    let before: Range | null = null;
    let plain = false;
    // The selection an Escape gave back: it does not open the box again.
    let dismissed: Range | null = null;
    const schedule = () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(recompute);
    };
    const onSelectionChange = () => {
      if (blockedRef.current || heldRef.current || selecting) return;
      // Fires on every keystroke of the message box too: no frame is asked for when nothing shows and nothing is selected.
      const sel = window.getSelection();
      if (!visibleRef.current && (!sel || sel.rangeCount === 0 || sel.isCollapsed)) return;
      if (dismissed && sameRange(dismissed, liveRange())) return;
      dismissed = null;
      schedule();
    };
    const onReposition = () => {
      if (visibleRef.current) schedule();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (boxRef.current?.contains(e.target as Node)) return;
      selecting = true;
      focusRef.current = false;
      dismissed = null;
      plain = e.button === 0 && !e.ctrlKey;
      if (visibleRef.current && !(heldRef.current && hasWords())) {
        // The field had taken the selection. A right-click's menu and a Shift+click act on it, so it is given back first.
        if (!plain || e.shiftKey) release();
        else close();
      }
      before = liveRange();
    };
    const onPointerEnd = (e: Event) => {
      if (!selecting) return;
      selecting = false;
      if (blockedRef.current || heldRef.current) return;
      // Only for a selection this press made: a button pressed while something is selected keeps the focus where it is.
      const now = liveRange();
      focusRef.current = e.type === "pointerup" && plain && now !== null && !sameRange(before, now);
      onSelectionChange();
    };
    // The field has the focus while the text looks selected, so a copy with nothing selected in the field is of that text.
    const copiesSelected = (e: Event): Selected | null => {
      const field = fieldRef.current;
      return heldRef.current && field && e.target === field && field.selectionStart === field.selectionEnd ? selectedRef.current : null;
    };
    const onCopy = (e: ClipboardEvent) => {
      const selected = copiesSelected(e);
      const field = fieldRef.current;
      if (!selected || !field) return;
      // The webview copies what is selected once this returns, formatting included. Then the field takes the focus back:
      // it is let go of first, because a field that still has the focus would not take the selection back.
      field.blur();
      selectAgain(selected);
      setTimeout(() => {
        if (heldRef.current) field.focus({ preventScroll: true });
      }, 0);
    };
    // WebKit offers Copy (Cmd+C goes through the Edit menu) for an empty selection only when this is prevented.
    const onBeforeCopy = (e: Event) => {
      if (copiesSelected(e)) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // A box that is out of view with its tab keeps its text: this Escape is for something else.
      if (e.key !== "Escape" || !visibleRef.current || hiddenRef.current || e.defaultPrevented || isImeKey(e)) return;
      if (heldRef.current && document.querySelector(LAYERS_ABOVE)) return;
      // Marked as handled: the box can be gone from the document before the panel's own Escape listener looks for it.
      e.preventDefault();
      release();
      dismissed = liveRange();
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
    document.addEventListener("beforecopy", onBeforeCopy);
    document.addEventListener("copy", onCopy);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("resize", onReposition);
      document.removeEventListener("scroll", onReposition, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("blur", onPointerEnd);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("beforecopy", onBeforeCopy);
      document.removeEventListener("copy", onCopy);
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      paintSelected(null);
    };
  }, [recompute, close, release, hasWords]);

  // Dragging the panel's edge resizes the conversation without a window resize.
  const shown = position !== null;
  useEffect(() => {
    const container = containerRef.current;
    if (!shown || !container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => recompute());
    observer.observe(container);
    return () => observer.disconnect();
  }, [shown, containerRef, recompute]);

  const deliver = (action: ReplyAction) => {
    const selected = selectedRef.current;
    if (!selected) return;
    const reply: QuotedReply = { id: crypto.randomUUID(), quote: selected.text, text: text.trim() };
    if (action === "send" && canSendNow) {
      void onSendReply(reply).then((sent) => {
        if (sent && selectedRef.current === selected) close();
      });
      return;
    }
    close();
    onAddReply(reply);
  };

  if (!position) return null;

  // Portaled to `document.body`: RunPanel's slide-over `<aside>` carries a
  // `translate-x-*` transform, which makes it the containing block for any
  // `position: fixed` descendant (per the CSS spec, a transformed ancestor
  // becomes the containing block for fixed descendants). Left in place, the
  // box's "viewport" coordinates would actually be relative to the aside
  // and paint off-screen.
  return createPortal(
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
      className={cn("z-50", REPLY_FIELD_CLASS, hidden && "hidden")}
    >
      <ReplyField
        text={text}
        onText={setText}
        fieldRef={fieldRef}
        label="Reply to the selected text"
        placeholder="Write a reply"
        preference={quoteDefault}
        disabled={disabled}
        hidden={hidden}
        canSendNow={canSendNow}
        projectWords={projectWords}
        onUse={hold}
        onDeliver={deliver}
        whileEmpty={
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
        }
      />
    </div>,
    document.body,
  );
}
