import { useEffect, useRef, useState } from "react";
import { ShieldQuestion } from "lucide-react";
import { api, type PendingTmuxPrompt } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { isReconnectingMessage } from "@/lib/run-notes";
import {
  CLAUDE_TRUST_LABEL_DONT_TRUST,
  CLAUDE_TRUST_LABEL_TRUST,
  DONT_TRUST_EXPLANATION,
  TRUST_EXPLANATION,
  type TrustCardView,
} from "@/lib/trust-card";

/**
 * The card that asks before Claude Code starts in a repository it has not
 * worked in (docs/plans/agent-host-claude-sdk.md §7.3). It lists every
 * repository the run is waiting on, and answers with "Trust" or "Don't trust"
 * through `POST /tmux-prompts/:id/answer`. The run waits for the answer; a
 * Stop, delete or archive withdraws the card.
 *
 * `{ ok: false }` (HTTP 200) means the card was already answered or withdrawn
 * and just goes away. A refusal keeps the card and shows the server's words;
 * one that says the host is being reconnected to is shown as "reconnecting",
 * not as a failure, and the card stays so the answer can be given again.
 */
export function TrustCard({
  req,
  view,
  onResolved,
  chat,
}: {
  req: PendingTmuxPrompt;
  view: TrustCardView;
  onResolved: (id: string) => void;
  /** The button that quotes the card in the message box. */
  chat?: React.ReactNode;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const answer = async (key: string) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await api.answerTmuxPrompt(req.id, { key });
      if (!mounted.current) return;
      onResolved(req.id);
    } catch (e) {
      if (!mounted.current) return;
      setError(e instanceof Error ? e.message : "Failed to send the answer.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  return (
    <div
      className="rounded-md border border-warning/60 bg-card p-3 ring-1 ring-warning/40"
      data-testid="trust-card"
      role="group"
      aria-label={view.title}
    >
      <div className="mb-2 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-warning">
        <ShieldQuestion className="size-3.5" aria-hidden />
        {view.title}
      </div>
      <ul className="max-h-48 space-y-1 overflow-auto rounded-md border border-border/40 bg-muted/40 p-2 font-mono text-[11px] leading-snug" data-testid="trust-card-paths">
        {view.paths.map((p) => (
          <li key={p} className="break-all" data-testid="trust-card-path">{p}</li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-muted-foreground">{TRUST_EXPLANATION}</p>
      <p className="mt-1 text-[11px] text-muted-foreground">{DONT_TRUST_EXPLANATION}</p>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {chat && <span className="mr-auto">{chat}</span>}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null}
          onClick={() => void answer(view.dontTrustKey)}
          data-testid="trust-card-dont-trust"
        >
          {busy === view.dontTrustKey ? "Sending…" : CLAUDE_TRUST_LABEL_DONT_TRUST}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy !== null}
          onClick={() => void answer(view.trustKey)}
          data-testid="trust-card-trust"
        >
          {busy === view.trustKey ? "Sending…" : CLAUDE_TRUST_LABEL_TRUST}
        </Button>
      </div>
      {error && (
        <p
          className={isReconnectingMessage(error) ? "mt-2 text-right text-[11px] text-warning" : "mt-2 text-right text-[11px] text-destructive"}
          data-testid="trust-card-error"
          role="status"
        >
          {error}
        </p>
      )}
    </div>
  );
}
