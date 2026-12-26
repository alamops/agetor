/**
 * The project a session started outside Agetor is imported into
 * (docs/architecture/session-import.md#projects).
 */
import path from "node:path";
import { EARLIER_TASKS_ID } from "../../shared/crew.ts";
import { crews, op } from "../db-async.ts";
import { announceCrew } from "../orchestrator.ts";

const holds = (folder: string, dir: string): boolean => {
  const rel = path.relative(folder, dir);
  return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
};

/**
 * Null names no project: the one that has the session's folder, when that is only one, else Earlier tasks. A project the user
 * named gets the folder too when it isn't in one of its own.
 */
export async function placeImport(crewId: string | null, dir: string): Promise<{ placedIn?: string } | { error: string }> {
  if (crewId === EARLIER_TASKS_ID) return {};
  if (crewId === null) {
    const having = (await crews.list()).filter((c) => c.archivedAt === null && c.id !== EARLIER_TASKS_ID && c.folders.some((f) => holds(f.path, dir)));
    return having.length === 1 ? { placedIn: having[0]!.id } : {};
  }
  const crew = await crews.get(crewId);
  if (crew?.archivedAt === null && crew.folders.some((f) => holds(f.path, dir))) return { placedIn: crewId };
  const selected = await op("crew.selectFolder", [crewId, dir]);
  if ("error" in selected) return selected;
  if (selected.changed) void announceCrew(crewId);
  return { placedIn: crewId };
}
