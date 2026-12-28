import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";
import { Textarea } from "@/components/ui/textarea";
import { finishDictationForSubmit } from "@/lib/dictation/controller";
import { useIsDictationSessionTarget } from "@/lib/dictation/store";
import { isImeKey } from "@/lib/ime-key";
import { isMacPlatform } from "@/lib/platform";
import type { ReplyAction, ReplyDefault } from "@/lib/reply-default";
import { cn } from "@/lib/utils";

/** The field scrolls once its text is taller than this (about five lines). */
const FIELD_MAX_HEIGHT = 120;
const ACTION_LABEL: Record<ReplyAction, string> = { add: "Add to message", send: "Send now" };

export const REPLY_FIELD_CLASS = "flex items-end gap-1 rounded-2xl border border-border bg-card p-1.5 text-card-foreground shadow-xl focus-within:ring-1 focus-within:ring-ring";

interface Props {
  text: string;
  onText: (text: string) => void;
  fieldRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Of the field, for who doesn't see it. */
  label: string;
  placeholder: string;
  /** Which of the two actions Enter does. */
  preference: ReplyDefault;
  /** A send or a save is in flight: the text stays, and nothing is added or sent. */
  disabled: boolean;
  /** Out of view, with its text kept. */
  hidden?: boolean;
  /** Whether a message can go to the agent now. While it can't, a reply can only be added to the message. */
  canSendNow: boolean;
  /** Expected words for dictating a reply. */
  projectWords?: string[];
  /** The field or its mic was used. */
  onUse?: () => void;
  onDeliver: (action: ReplyAction) => void;
  /** In place of the send button while nothing is written. */
  whileEmpty?: React.ReactNode;
}

/**
 * The inside of a reply box, about a selected text (`QuoteSelectionButton`) or
 * a place on a page (`PageComment`): a field to write or dictate in, a send
 * button, and a menu. Enter and the button do the default action,
 * Cmd/Ctrl+Enter the other one. Unmount it with its box: words that are still
 * being transcribed then go nowhere.
 */
export function ReplyField({ text, onText, fieldRef, label, placeholder, preference, disabled, hidden = false, canSendNow, projectWords, onUse, onDeliver, whileEmpty }: Props) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const dictating = useIsDictationSessionTarget(fieldRef);
  const preferred = preference.use();
  const defaultAction: ReplyAction = canSendNow ? preferred : "add";

  // The field grows with its text.
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, FIELD_MAX_HEIGHT)}px`;
  }, [text, hidden, fieldRef]);

  const deliver = (action: ReplyAction) => {
    if (text.trim() && !disabled) onDeliver(action);
  };
  const deliverRef = useRef<((action: ReplyAction) => void) | null>(deliver);
  deliverRef.current = deliver;
  useEffect(() => () => void (deliverRef.current = null), []);

  /** An action picked in the menu. A recording ends first and its last words go in, as with Enter and the send button. */
  const pick = useCallback((action: ReplyAction) => {
    const done = finishDictationForSubmit(fieldRef.current);
    if (!done) {
      deliverRef.current?.(action);
      return;
    }
    void done.then((ok) => {
      // A macrotask later, so React has committed the words. Not delivered when they did not land, or the box is gone by now.
      setTimeout(() => {
        if (ok) deliverRef.current?.(action);
      }, 0);
    });
  }, [fieldRef]);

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
          onSelect: () => preference.choose(action),
        })),
      },
    ];
  }, [defaultAction, preferred, canSendNow, pick, preference]);

  const hasText = text.trim() !== "";
  // Send works on an empty field while a reply is being dictated into it: the click ends the recording and the words go in first.
  const showSend = hasText || dictating;
  // As in the message box's corner, the mic gives its place to the send button once there is text. It stays while it records.
  const showMic = !hasText || dictating;
  return (
    <>
      <div
        className="flex min-w-0 flex-1"
        // The field or its mic was pressed. The mic leaves the focus alone, so it is moved here: the words land at the
        // field's caret, and Enter delivers them.
        onPointerDownCapture={(e) => {
          onUse?.();
          if (e.target !== fieldRef.current) fieldRef.current?.focus();
        }}
      >
        <Textarea
          ref={fieldRef}
          rows={1}
          value={text}
          onChange={(e) => onText(e.target.value)}
          onFocus={onUse}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || isImeKey(e)) return;
            e.preventDefault();
            deliver(e.metaKey || e.ctrlKey ? (defaultAction === "add" ? "send" : "add") : defaultAction);
          }}
          readOnly={disabled}
          aria-label={label}
          placeholder={placeholder}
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
            data-dictation-submit="reply"
            blocked={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => deliver(defaultAction)}
          >
            <ArrowUp className="size-4" aria-hidden />
          </Button>
        </div>
      ) : (
        whileEmpty
      )}
      <ContextMenu open={menu !== null && !hidden} x={menu?.x ?? 0} y={menu?.y ?? 0} items={menuItems} onClose={() => setMenu(null)} label="Reply options" testId="reply-menu" />
    </>
  );
}
