// Create (or update by name) the 12 roster agents. Safe to rerun.
import { AGENTS, instructionsFor } from "./agents.ts";
import { api, target } from "./api.ts";

interface Profile { id: string; name: string }

const existing = await api<Profile[]>("GET", "/agent-profiles");
const byName = new Map(existing.map((p) => [p.name.trim().toLowerCase(), p]));
console.log(`target ${target.base} (${target.dataDir}); ${existing.length} agents already there`);

for (const a of AGENTS) {
  const body = {
    name: a.name,
    harness: "claude-code",
    model: a.model ?? "opus-5.5",
    effort: null,
    mode: "ask",
    speed: "off",
    maxMode: false,
    instructions: instructionsFor(a),
    skills: a.skills,
    color: a.color,
  };
  const found = byName.get(a.name.toLowerCase());
  if (found) {
    await api("PATCH", `/agent-profiles/${found.id}`, body);
    console.log(`updated  ${a.name.padEnd(20)} ${found.id}`);
  } else {
    const p = await api<Profile>("POST", "/agent-profiles", body);
    console.log(`created  ${a.name.padEnd(20)} ${p.id}`);
  }
}
