import type { Database } from "bun:sqlite";
import type { Crew, CrewAgent, CrewFolder, CrewPipeline } from "../../shared/crew.ts";

type CrewRow = {
  id: string;
  name: string;
  instructions: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
};

/** The reads, and the one write that is a single statement. Everything that
 *  writes a crew and its lists is an op (`ops/crew-ops.ts`). */
export function makeCrews(conn: Database) {
  const toCrew = (r: CrewRow): Crew => ({
    id: r.id,
    name: r.name,
    instructions: r.instructions,
    folders: conn.query<CrewFolder, [string]>(`SELECT path, base FROM crew_folders WHERE crew_id = ? ORDER BY pos`).all(r.id),
    skills: conn.query<{ name: string }, [string]>(`SELECT name FROM crew_skills WHERE crew_id = ? ORDER BY pos`).all(r.id).map((s) => s.name),
    pipelines: conn
      .query<CrewPipeline, [string]>(`SELECT pipeline_id AS pipelineId, purpose FROM crew_pipelines WHERE crew_id = ? ORDER BY pos`)
      .all(r.id),
    agents: conn.query<CrewAgent, [string]>(`SELECT profile_id AS profileId, purpose FROM crew_agents WHERE crew_id = ? ORDER BY pos`).all(r.id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  });
  return {
    /** By name. Archived ones come along: the caller decides what to show. */
    list(): Crew[] {
      return conn.query<CrewRow, []>(`SELECT * FROM crews ORDER BY name_key, id`).all().map(toCrew);
    },
    get(id: string): Crew | null {
      const row = conn.query<CrewRow, [string]>(`SELECT * FROM crews WHERE id = ?`).get(id);
      return row ? toCrew(row) : null;
    },
    /** Its lists go with it (`ON DELETE CASCADE`). */
    delete(id: string): boolean {
      return conn.run(`DELETE FROM crews WHERE id = ?`, [id]).changes > 0;
    },
  };
}
