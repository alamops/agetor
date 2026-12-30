import { MessageSquareQuote } from "lucide-react";
import { Button } from "@/components/ui/button";

/** On a card that waits for the person: quotes it in the message box, where they say or ask something about it. It answers nothing. */
export function ChatAboutButton({ onClick, className = "h-7 text-xs" }: { onClick: () => void; className?: string }) {
  return (
    <Button type="button" size="sm" variant="ghost" className={className} onClick={onClick} data-testid="chat-about">
      <MessageSquareQuote className="mr-1 size-3.5" aria-hidden />
      Chat about it
    </Button>
  );
}
