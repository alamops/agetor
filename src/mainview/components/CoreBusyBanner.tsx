import { Loader2 } from "lucide-react";
import { useSyncExternalStore } from "react";
import { getCoreBusyReason, subscribeCoreBusy } from "@/lib/core-busy";

/**
 * App-level strip shown while a request has been pending for over 3 s and the
 * core is not keeping up (see `lib/core-busy.ts`): either its heartbeat on the
 * global event stream stopped (or, with no heartbeat, two `/health` probes got
 * no answer), or the heartbeat reports a database request waiting for over
 * 5 s. It has no dismiss button and no action: it clears itself once the core
 * catches up, and nothing the user could click would make it answer sooner.
 */
export function CoreBusyBanner() {
  const reason = useSyncExternalStore(subscribeCoreBusy, getCoreBusyReason, getCoreBusyReason);
  if (!reason) return null;
  return (
    <div
      role="status"
      data-testid="core-busy-banner"
      data-reason={reason}
      className="flex items-center gap-3 border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-foreground"
    >
      <Loader2 className="size-3.5 shrink-0 animate-spin text-warning motion-reduce:animate-none" aria-hidden />
      <span className="min-w-0 flex-1 font-medium text-foreground">
        {reason === "database" ? "Agetor is busy — the database is catching up…" : "Agetor is busy — waiting for the core…"}
      </span>
    </div>
  );
}
