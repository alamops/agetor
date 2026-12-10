import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Info, KeyRound, Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import {
  RECONNECTING_TEXT,
  SIGN_IN_LABEL,
  legacyRunNote,
  runIsReconnecting,
  runSignInStatus,
} from "@/lib/run-notes";
import type { Run, RunEvent } from "../../../shared/types.ts";

/**
 * The notes under a run's header that are about the run, not its transcript
 * (`lib/run-notes.ts`): the "Started before the update" note of a run an
 * earlier build started, "Reconnecting" while the agent host cannot be told
 * apart from gone, and the "Sign in" action when the turn failed because the
 * account is signed out. Renders nothing when none applies.
 */
export function RunNotes({
  runs,
  events,
}: {
  /** Newest first, as `GET /tasks/:id/runs` answers. */
  runs: readonly Run[];
  events: readonly Pick<RunEvent, "runId" | "stream" | "data">[];
}) {
  const latest = runs[0] ?? null;
  const legacy = legacyRunNote(runs);
  const reconnecting = runIsReconnecting(events, latest);
  const signIn = runSignInStatus(events, latest);
  if (!legacy && !reconnecting && !signIn) return null;
  return (
    <div className="shrink-0 space-y-1.5 border-b border-border/60 px-3 py-2" data-testid="run-notes">
      {legacy && (
        <Notice tone="muted" icon={<Info className="size-3.5" />} data-testid="run-legacy-note">
          {legacy.text}
        </Notice>
      )}
      {reconnecting && (
        <Notice tone="info" icon={<Loader2 className="size-3.5 animate-spin" />} role="status" data-testid="run-reconnecting">
          {RECONNECTING_TEXT}
        </Notice>
      )}
      {signIn && latest && (
        <SignInNotice harnessId={latest.agent} message={signIn.message} />
      )}
    </div>
  );
}

/**
 * The sign-in notice: Claude's words as plain text, and a real button that
 * opens a terminal with the task's account environment (`POST /harnesses/:id/
 * open-terminal`), where `claude /login` runs. The message is the host's own
 * text and is rendered as text only.
 */
export function SignInNotice({ harnessId, message }: { harnessId: string; message: string }) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const open = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.openHarnessTerminal(harnessId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not open a terminal.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <Notice
      tone="warning"
      icon={<KeyRound className="size-3.5" />}
      data-testid="run-sign-in"
      action={
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void open()} data-testid="run-sign-in-button">
          {SIGN_IN_LABEL}
        </Button>
      }
    >
      <span className="whitespace-pre-wrap break-words">{message}</span>
    </Notice>
  );
}
