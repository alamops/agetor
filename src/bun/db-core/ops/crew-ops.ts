// The writes of a crew, a v2 project (docs/architecture/crews.md). A crew is one
// row and four lists, so each write is one op: a reader never sees a project
// with half of its new selection, and a refused one changes nothing.

import { randomUUID } from "node:crypto";
import { crewNameKey, type Crew, type ParsedCrewPatch } from "../../../shared/crew.ts";
import { defineOp, type OpCtx } from "./define.ts";

/** `name-taken` is the route's 409, `not-found` its 404, `unknown-item` a 400. */
export type CrewWriteResult =
  | { ok: true; crew: Crew }
  | { ok: false; code: "name-taken" | "not-found" | "unknown-item"; error: string };

const refuse = (code: "name-taken" | "not-found" | "unknown-item", error: string): CrewWriteResult => ({ ok: false, code, error });

/** What stops this write, or null. `current` is the crew before it. */
function refusal({ conn }: OpCtx, patch: ParsedCrewPatch, current: Crew | null): CrewWriteResult | null {
  if (patch.name !== undefined) {
    const holder = conn.query<{ id: string }, [string]>(`SELECT id FROM crews WHERE name_key = ?`).get(crewNameKey(patch.name));
    if (holder && holder.id !== current?.id) return refuse("name-taken", `project name "${patch.name}" is already in use`);
  }
  // A folder that was taken off the saved list stays where it was selected, so
  // sending the selection back unchanged must keep working.
  const kept = new Set(current?.folders.map((f) => f.path));
  const saved = conn.query(`SELECT 1 FROM projects WHERE path = ?`);
  for (const f of patch.folders ?? []) {
    if (!kept.has(f.path) && !saved.get(f.path)) return refuse("unknown-item", `add this folder to Agetor first: ${f.path}`);
  }
  const pipeline = conn.query(`SELECT 1 FROM pipelines WHERE id = ?`);
  for (const p of patch.pipelines ?? []) {
    if (!pipeline.get(p.pipelineId)) return refuse("unknown-item", `unknown pipeline: ${p.pipelineId}`);
  }
  const agent = conn.query(`SELECT 1 FROM agent_profiles WHERE id = ?`);
  for (const a of patch.agents ?? []) {
    if (!agent.get(a.profileId)) return refuse("unknown-item", `unknown Agent: ${a.profileId}`);
  }
  return null;
}

/** Replace every list the patch carries. */
function writeLists({ conn }: OpCtx, id: string, patch: ParsedCrewPatch): void {
  if (patch.folders) {
    conn.run(`DELETE FROM crew_folders WHERE crew_id = ?`, [id]);
    patch.folders.forEach((f, pos) => conn.run(`INSERT INTO crew_folders (crew_id, path, base, pos) VALUES (?, ?, ?, ?)`, [id, f.path, f.base, pos]));
  }
  if (patch.skills) {
    conn.run(`DELETE FROM crew_skills WHERE crew_id = ?`, [id]);
    patch.skills.forEach((name, pos) => conn.run(`INSERT INTO crew_skills (crew_id, name, pos) VALUES (?, ?, ?)`, [id, name, pos]));
  }
  if (patch.pipelines) {
    conn.run(`DELETE FROM crew_pipelines WHERE crew_id = ?`, [id]);
    patch.pipelines.forEach((p, pos) =>
      conn.run(`INSERT INTO crew_pipelines (crew_id, pipeline_id, purpose, pos) VALUES (?, ?, ?, ?)`, [id, p.pipelineId, p.purpose, pos]));
  }
  if (patch.agents) {
    conn.run(`DELETE FROM crew_agents WHERE crew_id = ?`, [id]);
    patch.agents.forEach((a, pos) => conn.run(`INSERT INTO crew_agents (crew_id, profile_id, purpose, pos) VALUES (?, ?, ?, ?)`, [id, a.profileId, a.purpose, pos]));
  }
}

export const crewOps = {
  "crew.create": defineOp({
    tx: true,
    run: (ctx, input: ParsedCrewPatch & { name: string }): CrewWriteResult => {
      const refused = refusal(ctx, input, null);
      if (refused) return refused;
      const id = randomUUID();
      const now = Date.now();
      ctx.conn.run(`INSERT INTO crews (id, name, name_key, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`, [
        id, input.name, crewNameKey(input.name), input.instructions ?? "", now, now,
      ]);
      writeLists(ctx, id, input);
      return { ok: true, crew: ctx.modules.crews.get(id)! };
    },
  }),

  "crew.update": defineOp({
    tx: true,
    run: (ctx, id: string, patch: ParsedCrewPatch): CrewWriteResult => {
      const current = ctx.modules.crews.get(id);
      if (!current) return refuse("not-found", "not found");
      const refused = refusal(ctx, patch, current);
      if (refused) return refused;
      const name = patch.name ?? current.name;
      const now = Date.now();
      // Archiving again keeps the first date.
      const archivedAt = patch.archived === undefined ? current.archivedAt : patch.archived ? (current.archivedAt ?? now) : null;
      ctx.conn.run(`UPDATE crews SET name = ?, name_key = ?, instructions = ?, archived_at = ?, updated_at = ? WHERE id = ?`, [
        name, crewNameKey(name), patch.instructions ?? current.instructions, archivedAt, now, id,
      ]);
      writeLists(ctx, id, patch);
      return { ok: true, crew: ctx.modules.crews.get(id)! };
    },
  }),
};
