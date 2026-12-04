/**
 * Home's "Agents" panel (docs/architecture/home-page.md, "Working agents"):
 * every agent profile with what it is doing right now, plus a card per
 * harness for running work that has no agent. Pure.
 *
 * A task counts as the agent's work while it is `running` (working) or
 * `blocked` (waiting for the user). It is an error when its session is
 * stalled (`stalledSince`) or a pipeline run lists it as blocked (a failed or
 * refused step). Hidden pipeline steps and helpers count (they are agents at
 * work); a pipeline PARENT does not (its steps do), and archived tasks never
 * do. An agent's status is its most urgent one: error, then waiting, then
 * working; `running` says whether anything is still executing (the avatar
 * animates).
 */
import { agentColorOf, derivedAgentColor, type AgentColor } from "../../shared/agent-color.ts";
import type { AgentKind, AgentProfile, Harness, Task } from "../../shared/types.ts";

export type AgentActivity = "error" | "waiting" | "working" | "idle";

export interface AgentActivityCard {
  key: string;
  name: string;
  color: AgentColor;
  /** The harness kind, for the avatar's icon. */
  kind: AgentKind | string;
  subtitle: string;
  /** null for a harness-only card (work with no agent). */
  profileId: string | null;
  working: Task[];
  waiting: Task[];
  errored: { task: Task; reason: string }[];
  status: AgentActivity;
  /** Something is still executing (animate). */
  running: boolean;
}

const ORDER: Record<AgentActivity, number> = { error: 0, waiting: 1, working: 2, idle: 3 };

export function workingAgents(
  tasks: readonly Task[],
  profiles: readonly AgentProfile[],
  harnesses: readonly (Pick<Harness, "id" | "label"> & { kind?: AgentKind })[],
): AgentActivityCard[] {
  const harnessLabel = new Map(harnesses.map((h) => [h.id, h.label]));
  const harnessKind = new Map(harnesses.map((h) => [h.id, h.kind ?? h.id]));
  const cards = new Map<string, AgentActivityCard>();
  for (const p of profiles) {
    cards.set(`profile:${p.id}`, {
      key: `profile:${p.id}`,
      name: p.name,
      color: agentColorOf(p),
      kind: harnessKind.get(p.harness) ?? p.harness,
      subtitle: `${harnessLabel.get(p.harness) ?? p.harness} · ${p.model}`,
      profileId: p.id,
      working: [],
      waiting: [],
      errored: [],
      status: "idle",
      running: false,
    });
  }
  // Step tasks a live pipeline run reports as blocked, with the reason.
  const blockedSteps = new Map<string, string>();
  for (const t of tasks) {
    if (t.archivedAt != null || !t.pipelineRun) continue;
    for (const b of t.pipelineRun.blocked ?? []) if (b.taskId) blockedSteps.set(b.taskId, b.message);
  }
  for (const t of tasks) {
    if (t.archivedAt != null || t.pipelineId != null) continue;
    const errorReason = t.stalledSince != null ? "Stalled: no progress from the agent" : blockedSteps.get(t.id) ?? null;
    const state = errorReason ? "errored" : t.column === "running" ? "working" : t.column === "blocked" ? "waiting" : null;
    if (!state) continue;
    const pid = t.agentProfileId ?? t.agentProfile?.id ?? null;
    let card = pid ? cards.get(`profile:${pid}`) : undefined;
    if (!card && pid && t.agentProfile) {
      // A deleted profile: the task's snapshot still names it.
      card = {
        key: `profile:${pid}`,
        name: t.agentProfile.name,
        color: agentColorOf(t.agentProfile),
        kind: t.agentProfile.harnessKind,
        subtitle: `${t.agentProfile.harnessLabel} · ${t.agentProfile.model}`,
        profileId: pid,
        working: [],
        waiting: [],
        errored: [],
        status: "idle",
        running: false,
      };
      cards.set(card.key, card);
    }
    if (!card) {
      const key = `harness:${t.agent}`;
      card = cards.get(key);
      if (!card) {
        card = {
          key,
          name: harnessLabel.get(t.agent) ?? t.agent,
          color: derivedAgentColor(t.agent),
          kind: harnessKind.get(t.agent) ?? t.agent,
          subtitle: "No agent",
          profileId: null,
          working: [],
          waiting: [],
          errored: [],
          status: "idle",
          running: false,
        };
        cards.set(key, card);
      }
    }
    if (state === "errored") {
      card.errored.push({ task: t, reason: errorReason! });
      if (t.column === "running") card.running = true;
    } else {
      card[state].push(t);
      if (state === "working") card.running = true;
    }
  }
  for (const c of cards.values()) {
    c.status = c.errored.length > 0 ? "error" : c.waiting.length > 0 ? "waiting" : c.working.length > 0 ? "working" : "idle";
    c.working.sort((a, b) => b.updatedAt - a.updatedAt);
    c.waiting.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return [...cards.values()].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name));
}
