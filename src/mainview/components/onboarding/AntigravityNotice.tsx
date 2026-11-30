import { Info, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { ANTIGRAVITY_FAQ_URL } from "../../../shared/antigravity-gate.ts";

/**
 * The one-time notice for an install that already used Antigravity
 * (migration 095 sets the preference `antigravityAcpNotice = "pending"`):
 * what changed, in the words a user needs, and the route that lifts the limits.
 * Dismissing writes `dismissed` (the caller does), so it never returns.
 */
export function AntigravityNotice({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Notice
      tone="info"
      icon={<Info className="size-3.5" />}
      data-testid="antigravity-acp-notice"
      action={
        <Button size="sm" variant="ghost" onClick={onDismiss} aria-label="Dismiss" data-testid="antigravity-acp-notice-dismiss">
          <X className="size-3.5" />
        </Button>
      }
    >
      <p className="font-medium">Antigravity now runs over the Agent Client Protocol</p>
      <p className="text-muted-foreground">
        On a Google account, Antigravity runs only from you: you type every prompt and approve every permission with a
        card, and only Gemini models run. Auto and Full access aren’t available there, so tasks that were on Auto moved
        to Accept edits, and tasks on a non-Gemini model went back to the default model. Pipelines, the command line,
        Auto (agy’s sandboxed mode) and Full access need a Gemini API key or Gemini Enterprise account: set one in
        Settings → Harnesses.{" "}
        <a className="underline" href={ANTIGRAVITY_FAQ_URL} target="_blank" rel="noreferrer">
          FAQ
        </a>
      </p>
    </Notice>
  );
}
