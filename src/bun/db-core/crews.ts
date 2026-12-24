import type { Database } from "bun:sqlite";
import type { Crew, CrewAgent, CrewFolder, CrewPipeline } from "../../shared/crew.ts";

type CrewRow = {
  id: string;
  name: string;
  instructions: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  max_parallel: number | null;
};

/** The reads. Every write is an op (`ops/crew-ops.ts`). */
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
    maxParallel: r.max_parallel,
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
    /** Ids of the crews with a start that waits for a free place. */
    waiting(): string[] {
      return conn
        .query<{ id: string }, []>(`SELECT DISTINCT crew_id AS id FROM tasks WHERE crew_id IS NOT NULL AND crew_queued_at IS NOT NULL`)
        .all()
        .map((r) => r.id);
    },
  };
}
