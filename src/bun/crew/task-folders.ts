/**
 * What a new task in a v2 project works on (docs/architecture/crews.md#tasks):
 * the folders it names must be among the project's, and each one becomes a
 * repository, a reference or the working directory.
 */
import type { Crew } from "../../shared/crew.ts";
import type { TaskReference, TaskRepositoryInput } from "../../shared/types.ts";

export interface TaskFolders {
  workdir?: string;
  baseRef?: string;
  repositories?: TaskRepositoryInput[];
  references?: TaskReference[];
}

/**
 * Turn the folders of a create into what `createTask` takes. Paths are only
 * compared as text here; `isGit` is asked about the project's own.
 *
 * - `repositories` wins over `workdir`, as it does for any task.
 * - A Git folder is a repository. Its base is its own pin, then the task's
 *   `baseRef`, then the project's branch for that folder, then HEAD.
 * - A folder without Git is a reference next to the repositories. With no
 *   repository at all, the first one is the working directory.
 */
export async function resolveCrewFolders(
  crew: Crew,
  input: TaskFolders,
  isGit: (path: string) => Promise<boolean>,
): Promise<{ value: TaskFolders } | { error: string }> {
  if (crew.archivedAt !== null) return { error: `project "${crew.name}" is archived` };
  if (crew.folders.length === 0) return { error: `project "${crew.name}" has no folders yet` };
  const known = new Map(crew.folders.map((f) => [f.path, f]));
  const listed = `its folders are:\n${crew.folders.map((f) => `  ${f.path}`).join("\n")}`;

  const named = input.repositories?.length ? input.repositories : input.workdir?.trim() ? [{ path: input.workdir }] : [];
  if (named.length === 0) return { error: `say which folder of project "${crew.name}" the task works on; ${listed}` };

  const repositories: TaskRepositoryInput[] = [];
  const plain: string[] = [];
  for (const entry of named) {
    const path = typeof entry.path === "string" ? entry.path.trim() : "";
    const folder = known.get(path);
    if (!folder) return { error: `${path || "a folder without a path"} is not in project "${crew.name}"; ${listed}` };
    if (!(await isGit(path))) {
      if (!plain.includes(path)) plain.push(path);
      continue;
    }
    const pin = "baseRef" in entry && typeof entry.baseRef === "string" ? entry.baseRef.trim() : "";
    const baseRef = pin || input.baseRef?.trim() || folder.base;
    repositories.push({ path, ...(baseRef ? { baseRef } : {}) });
  }

  const beside = repositories.length > 0 ? plain : plain.slice(1);
  const references = [...(input.references ?? [])];
  for (const path of beside) if (!references.some((r) => r.path === path)) references.push({ path, isDirectory: true });
  return {
    value: {
      workdir: repositories[0]?.path ?? plain[0]!,
      baseRef: input.baseRef,
      repositories: repositories.length > 0 ? repositories : undefined,
      references,
    },
  };
}
