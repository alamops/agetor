import { useEffect, useState } from "react";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { ensureHomeAgentProfile } from "@/lib/home-agent";
import { HOME_AGENT_PREF } from "../../../shared/home-chat.ts";
import type { AgentProfile } from "../../../shared/types.ts";

/**
 * Settings → General → Home: which agent profile the Home page's general
 * agent runs as (docs/architecture/home-page.md). Any agent works; with none
 * picked, Home creates and uses one named "Code" on Claude Code. A change
 * applies to new chats; an open chat keeps the agent it started with.
 */
export function HomeAgentSection({ onEditAgent }: { onEditAgent?: (profileId: string) => void }) {
  const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
  const [selectedId, setSelectedId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    ensureHomeAgentProfile()
      .then(async ({ profile }) => {
        const list = await api.listAgentProfiles();
        if (cancelled) return;
        setProfiles(list);
        setSelectedId(profile.id);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const pick = async (id: string) => {
    const before = selectedId;
    setSelectedId(id);
    try {
      await api.setPreference(HOME_AGENT_PREF, id);
      setError(null);
    } catch (e) {
      setSelectedId(before);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="space-y-1" data-testid="settings-home-agent">
      <label htmlFor="home-agent-select" className="text-xs text-muted-foreground">
        General agent for Home chats
      </label>
      <div className="flex items-center gap-2">
        <Select
          id="home-agent-select"
          value={selectedId}
          disabled={!profiles}
          onChange={(e) => void pick(e.target.value)}
        >
          {!profiles && <option value="">Loading…</option>}
          {profiles?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.harness} · {p.model})
            </option>
          ))}
        </Select>
        {onEditAgent && selectedId && (
          <button
            type="button"
            className="shrink-0 text-xs text-primary underline-offset-4 hover:underline"
            onClick={() => onEditAgent(selectedId)}
          >
            Edit agent
          </button>
        )}
      </div>
      <p className="text-2xs text-muted-foreground">
        Any agent can be the general agent. Its instructions tell it how to create and run tasks, workflows and agents;
        new chats use the agent picked here.
      </p>
      {error && (
        <p className="text-2xs text-danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
