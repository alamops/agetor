import { useState } from "react";
import { CirclePause, ShieldAlert } from "lucide-react";
import { ExternalLink } from "@/components/kanban/md-components";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { trustOutside } from "@/lib/crews";
import type { Crew } from "../../../shared/crew.ts";

/** Texts listed by name; the others are counted. */
const LISTED = 5;

/** Why the orchestrator starts nothing by itself now: it was stopped, or it read text from outside. */
export function LeadHolds({ crew }: { crew: Crew }) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const { outside } = crew;
  const trust = async () => {
    setSaving(true);
    setFailed(null);
    try {
      // Exactly what is on the screen: a text that is read meanwhile is asked about by itself.
      await trustOutside(crew.id, outside.map((o) => o.id));
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  if (crew.pausedAt === null && outside.length === 0) return null;
  return (
    <div className="shrink-0 space-y-2 px-5 pt-3">
      {crew.pausedAt !== null && (
        <Notice tone="muted" role="status" icon={<CirclePause className="size-3.5" />} data-testid="lead-paused">
          You stopped everything. The orchestrator does nothing until you write to it.
        </Notice>
      )}
      {outside.length > 0 && (
        <Notice
          tone="warning"
          role="status"
          icon={<ShieldAlert className="size-3.5" />}
          data-testid="lead-outside"
          action={<Button size="sm" variant="outline" className="h-7 text-xs" blocked={saving} onClick={() => void trust()} data-testid="lead-outside-trust">Trust {outside.length === 1 ? "it" : "them"}</Button>}
        >
          <p>
            The orchestrator read text that others wrote, and such text can hide instructions. Until you trust it, new tasks wait for your OK and
            the project's notes stay as they are.
          </p>
          <ul className="list-disc space-y-0.5 pl-4">
            {outside.slice(0, LISTED).map((o) => (
              <li key={o.id} className="[overflow-wrap:anywhere]">{o.url ? <ExternalLink href={o.url}>{o.label}</ExternalLink> : o.label}</li>
            ))}
            {outside.length > LISTED && <li>{outside.length - LISTED} more</li>}
          </ul>
          {failed && <p role="alert" className="text-danger">Not saved: {failed}</p>}
        </Notice>
      )}
    </div>
  );
}
