// Create (or replace by name) the 10 pipelines. Safe to rerun. Run create-agents.ts first.
import { randomUUID } from "node:crypto";
import { api, target } from "./api.ts";
import { PIPELINES } from "./pipelines.ts";

interface Profile { id: string; name: string }
interface Pipeline { id: string; name: string }

const profiles = await api<Profile[]>("GET", "/agent-profiles");
const profileId = new Map(profiles.map((p) => [p.name, p.id]));
const existing = await api<Pipeline[]>("GET", "/pipelines");
const byName = new Map(existing.map((p) => [p.name.trim().toLowerCase(), p]));
console.log(`target ${target.base}; ${existing.length} pipelines already there`);

for (const def of PIPELINES) {
  const ids = new Map(def.steps.map((s) => [s.key, randomUUID()]));
  const steps = def.steps.map((s) => {
    const agentId = s.agent === null ? null : profileId.get(s.agent);
    if (s.agent !== null && !agentId) throw new Error(`${def.name}: no agent named "${s.agent}"`);
    return {
      id: ids.get(s.key)!,
      name: s.name,
      type: s.agent === null ? "human" : "agent",
      instructions: s.instructions,
      agentProfileId: agentId ?? null,
      position: { x: s.at[0] * 300, y: s.at[1] * 180 },
      subagents: { profileIds: [], cap: null },
      transition: s.transition ?? "choose",
      join: s.join ?? "any",
    };
  });
  const edges = def.edges.map(([from, to, label]) => ({ id: randomUUID(), from: ids.get(from)!, to: ids.get(to)!, label: label ?? "" }));
  const body = { name: def.name, description: def.description, maxSteps: def.maxSteps, graph: { steps, edges, startStepId: ids.get(def.start)! } };
  const found = byName.get(def.name.toLowerCase());
  if (found) {
    await api("PATCH", `/pipelines/${found.id}`, body);
    console.log(`updated  ${def.name.padEnd(12)} ${steps.length} steps, cap ${def.maxSteps}  ${found.id}`);
  } else {
    const p = await api<Pipeline>("POST", "/pipelines", body);
    console.log(`created  ${def.name.padEnd(12)} ${steps.length} steps, cap ${def.maxSteps}  ${p.id}`);
  }
}
