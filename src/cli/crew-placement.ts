/**
 * Which v2 project an `agetor add` belongs to (docs/architecture/crews.md#tasks).
 * Pure: the core checks the folders again when it creates the task.
 */
import path from "node:path";
import type { Crew } from "../shared/crew.ts";
import { escapeControlChars } from "../shared/terminal-text.ts";

const isInside = (dir: string, folder: string): boolean => {
  const rel = path.relative(folder, dir);
  return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
};

/** The folder of a project to use when none was named: the one the command
 *  runs in, or the only one there is. */
export function defaultCrewFolder(crew: Crew, cwd: string): string {
  const here = crew.folders.filter((f) => isInside(cwd, f.path)).sort((a, b) => b.path.length - a.path.length)[0];
  const folder = here ?? (crew.folders.length === 1 ? crew.folders[0] : undefined);
  if (folder) return folder.path;
  const name = escapeControlChars(crew.name);
  if (crew.folders.length === 0) throw new Error(`project "${name}" has no folders yet: agetor projects edit <project> --folder <path>`);
  const list = crew.folders.map((f) => `\n  ${escapeControlChars(f.path)}`).join("");
  throw new Error(`project "${name}" has several folders: name one with --workdir, or more with --repo${list}`);
}

/** The project of a task that named only its folders: the one project that has
 *  them all. With none, or with several, the task has no project. */
export function crewForFolders(crews: Crew[], dirs: string[]): Crew | null {
  if (dirs.length === 0) return null;
  const matching = crews.filter((crew) => crew.archivedAt === null && dirs.every((dir) => crew.folders.some((f) => f.path === dir)));
  return matching.length === 1 ? matching[0]! : null;
}
