import { X } from "lucide-react";
import { quoteCaption } from "@/lib/quote-selection";
import { shownAddress } from "../../../shared/browser.ts";
import type { QuotedReply } from "../../../shared/types.ts";

/**
 * The replies waiting above the run panel's message box, each written about a selected part of the conversation
 * (`QuoteSelectionButton`) or a place on a page in the browser (`PageComment`), and the cards that the message is about ("Chat about it").
 * They go out with the next message; the x drops one. `turnedDown`: the cards an agent waits on, which sending says no to.
 * `readsLater`: that agent works on after a no and reads the message when its turn has ended.
 */
export function ReplyCards({ replies, turnedDown, readsLater, disabled, onRemove }: { replies: readonly QuotedReply[]; turnedDown: readonly string[]; readsLater: boolean; disabled: boolean; onRemove: (id: string) => void }) {
  if (replies.length === 0) return null;
  return (
    // The padding keeps the x buttons, which sit on the cards' corners, inside the scroll box.
    <ul aria-label="Replies to send" data-testid="reply-cards" className="flex max-h-48 flex-wrap gap-2.5 overflow-y-auto pr-2 pt-2">
      {replies.map((r) => (
        <li key={r.id} data-testid="reply-card" className="relative min-w-0 max-w-full rounded-lg border border-border bg-muted/50 px-3 py-2">
          {r.card !== undefined ? (
            <>
              <p className="line-clamp-2 whitespace-pre-line break-words border-l-2 border-border pl-2 text-sm" title={r.quote} data-testid="reply-card-quote">{r.quote}</p>
              <p className="text-2xs text-muted-foreground">
                {!turnedDown.includes(r.card) ? "Quoted in your message, which does not answer the card"
                  : readsLater ? "Sending says no to this for now. The agent reads your message when its turn has ended"
                  : "Sending says no to this for now, so the agent can answer you"}
              </p>
            </>
          ) : (
            <>
              <p className="line-clamp-2 whitespace-pre-wrap break-words text-sm">{r.text}</p>
              <p className="max-w-72 truncate text-2xs text-muted-foreground" title={r.quote}>
                {r.page ? `On ${quoteCaption(r.quote)}, ${r.page.device ?? shownAddress(r.page.url)}` : `Reply to “${quoteCaption(r.quote)}”`}
              </p>
            </>
          )}
          <button
            type="button"
            aria-label={r.card !== undefined ? "Remove quote" : "Remove reply"}
            disabled={disabled}
            onClick={() => onRemove(r.id)}
            className="absolute -right-2 -top-2 flex size-5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            <X className="size-3" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}
