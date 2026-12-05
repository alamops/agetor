/**
 * Start a separate pipeline from an existing pipeline run
 * (docs/architecture/pipelines.md § Start another pipeline): a NEW top-level
 * pipeline task, on its own run, created from a source pipeline task (or from
 * one of its steps, which maps to the step's parent). Used by the run view, the
 * CLI and, through the CLI, by an agent step in its own worktree.
 *
 * The new task's goal is the source's goal, plus the caller's note. Where it
 * works:
 * - `shared` (default): in the source run's own workspace (`isolation:
 *   "none"`), so it sees the files the source's steps left there
 *   (`.agent-artifacts/`, uncommitted and committed changes). Deleting the new
 *   task never removes that folder; deleting the SOURCE does.
 * - `fresh`: a new worktree in one of the source's repositories (`isolation:
 *   "worktree"`), like any new task.
 * No caller-supplied path reaches the filesystem: the workspace and the
 * repository both come from the source task's own row.
 */
import { pipelines, tasks } from "./db-async.ts";
import { createTask, startTask } from "./orchestrator.ts";
import { PIPELINE_CONTROL_CHAR_RE, matchPipelineRef } from "../shared/pipeline.ts";
import { PIPELINE_LIMITS, type Task } from "../shared/types.ts";

export type SpawnWorkspace = "shared" | "fresh";

export interface SpawnPipelineInput {
  /** Pipeline id or unique name. */
  pipeline: string;
  /** Appended to the source's goal for the new run. */
  note?: string | null;
  workspace?: SpawnWorkspace;
  /** `fresh` only: which of the source's repositories (name or path). Needed
   *  when the source has several. */
  repository?: string;
  /** Start the new run now (default) or leave it in the backlog. */
  start?: boolean;
}

export type SpawnPipelineResult =
  | { task: Task; runId?: string; pending?: true; startError?: string }
  | { error: string; status: 400 | 404 | 409 };

/** The pipeline parent a spawn starts from: the task itself, or a step's or
 *  helper's parent. */
async function sourceParent(id: string): Promise<Task | null> {
  const t = await tasks.get(id);
  if (!t) return null;
  if (t.pipelineParentId) return tasks.get(t.pipelineParentId);
  return t;
}

function normalizeNote(raw: string | null | undefined): { value: string | null } | { error: string } {
  if (raw === undefined || raw === null) return { value: null };
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (PIPELINE_CONTROL_CHAR_RE.test(normalized.replace(/[\n\t]/g, ""))) {
    return { error: "note must not contain control characters" };
  }
  const trimmed = normalized.trim();
  if (trimmed.length > PIPELINE_LIMITS.handoffField) {
    return { error: `note exceeds ${PIPELINE_LIMITS.handoffField} characters` };
  }
  return { value: trimmed.length > 0 ? trimmed : null };
}

/** Strip one leading `<pipeline> · ` the source title may carry, so a chain of
 *  spawns doesn't stack prefixes. */
function baseTitle(source: Task, sourcePipelineName: string | null): string {
  const prefix = sourcePipelineName ? `${sourcePipelineName} · ` : null;
  return prefix && source.title.startsWith(prefix) ? source.title.slice(prefix.length) : source.title;
}

export async function spawnPipelineFrom(sourceId: string, input: SpawnPipelineInput): Promise<SpawnPipelineResult> {
  const source = await sourceParent(sourceId);
  if (!source) return { error: "task not found", status: 404 };
  if (!source.pipelineId) return { error: "task is not a pipeline task", status: 400 };
  if (source.archivedAt != null) return { error: "the source task is archived", status: 409 };

  const matched = matchPipelineRef(await pipelines.list(), input.pipeline);
  if (!matched.ok) return { error: matched.error, status: 400 };
  const pipeline = matched.pipeline;

  const note = normalizeNote(input.note);
  if ("error" in note) return { error: note.error, status: 400 };
  const workspace = input.workspace ?? "shared";
  const start = input.start ?? true;

  let placement: { workdir: string; isolation: "none" | "worktree" };
  if (workspace === "shared") {
    if (input.repository !== undefined) return { error: "repository is only valid with a fresh worktree", status: 400 };
    const dir = source.worktreePath ?? source.workdir;
    if (!dir) return { error: "the source run has no workspace yet — run it first, or use a fresh worktree", status: 409 };
    // Two runs editing one folder at once would trample each other.
    if (start && source.pipelineRun?.status === "running") {
      return {
        error:
          "the source run is still running in that workspace — start this one later (don't start it now), or use a fresh worktree",
        status: 409,
      };
    }
    placement = { workdir: dir, isolation: "none" };
  } else {
    const repos = source.repositories ?? [];
    let repoPath: string | null = null;
    if (repos.length > 0) {
      const ref = input.repository?.trim();
      if (!ref) {
        if (repos.length > 1) {
          return { error: `name a repository: ${repos.map((r) => r.name).join(", ")}`, status: 400 };
        }
        repoPath = repos[0]!.path;
      } else {
        const hit = repos.find((r) => r.name === ref || r.path === ref);
        if (!hit) return { error: `the source task has no repository "${ref}"`, status: 400 };
        repoPath = hit.path;
      }
    } else {
      if (input.repository !== undefined && input.repository.trim() !== source.workdir) {
        return { error: `the source task has no repository "${input.repository.trim()}"`, status: 400 };
      }
      repoPath = source.workdir;
    }
    placement = { workdir: repoPath, isolation: "worktree" };
  }

  const sourcePipeline = source.pipelineRun?.pipelineName ?? null;
  const created = await createTask({
    title: `${pipeline.name} · ${baseTitle(source, sourcePipeline)}`,
    prompt: note.value ? `${source.prompt}\n\n${note.value}` : source.prompt,
    pipelineId: pipeline.id,
    ...placement,
  });
  if ("error" in created) return { error: created.error, status: 400 };
  if (!start) return { task: created.task };

  const started = await startTask(created.task.id);
  const task = (await tasks.get(created.task.id)) ?? created.task;
  if ("error" in started) return { task, startError: started.error };
  return { task, runId: started.runId, ...(started.pending ? { pending: true as const } : {}) };
}
