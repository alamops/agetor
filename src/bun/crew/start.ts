/**
 * `start_task`: how the orchestrator of a project prepares work
 * (docs/architecture/crew-lead.md#starting-tasks). In a project that starts
 * tasks by itself the task starts, unless something holds it (`autonomy.ts`);
 * otherwise it waits in Backlog for the user.
 */
import { type Crew, leadRests } from "../../shared/crew.ts";
import { crewFileScopes, crewTaskStatus, GIT_TOOLS, isPrepared, LEAD_TOOLS, REACH_LEAD_TOOL, START_TASK_LIMITS } from "../../shared/crew-lead.ts";
import { composeSteps, OWN_STEPS_NAME, ownStepsOf, STEPS_ARGS, stepsShape } from "../../shared/crew-steps.ts";
import type { CrewHold, PipelineGraph, Task, TaskRepositoryInput } from "../../shared/types.ts";
import { type ToolAnswer, toolText } from "../agent-mcp.ts";
import { crews, op, runs, tasks } from "../db-async.ts";
import { archiveTask, createTask, saveStatusLineQuietly } from "../orchestrator.ts";
import { freshBase, repoRoot } from "../worktree.ts";
import { startByItself } from "./autonomy.ts";
import { withStartLock } from "./keyed-lock.ts";
import { alreadyKnown } from "./news.ts";

export const START_TASK_ARGS = {
  type: "object",
  properties: {
    key: {
      type: "string",
      maxLength: START_TASK_LIMITS.key,
      description: "A short name of your own for this piece of work, such as `fix-login-loop`. The same key never makes a second task, so repeat it when a call failed or you are not sure it went through.",
    },
    title: { type: "string", maxLength: START_TASK_LIMITS.title, description: "What the user sees in the task list." },
    brief: {
      type: "string",
      maxLength: START_TASK_LIMITS.brief,
      description:
        "Everything the agent needs: it knows nothing of this chat. Say what to change and why, what you found and where, "
        + "what is out of scope, and how to tell that it is done. If you want to hear from it on the way, say of what: it can write to you. "
        + "The project's instructions and notes are added to it by themselves.",
    },
    reason: { type: "string", maxLength: START_TASK_LIMITS.reason, description: "For the user, in a sentence: why this is a task of its own, and why this pipeline, Agent or steps." },
    repositories: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          path: { type: "string", description: "A folder of the project, as `list_setup` shows it." },
          base: { type: "string", description: "The branch to start from. Omit it unless the user named one: the task then starts from the folder's own setting, else from the default branch as it is on the remote now." },
        },
        required: ["path"],
      },
      description: "What the task may change. Name several only when the changes have to be made together. A folder without Git can be added to read, never alone.",
    },
    pipelineId: { type: "string", description: "The id of the project's pipeline that does it. Look here first: its steps and reviews are the user's own." },
    agentId: { type: "string", description: "The id of the project's Agent that does it, for one clear job that no pipeline covers." },
    steps: STEPS_ARGS,
    issue: { type: "string", description: "The address of the issue this work is about, when it is one of these repositories'. The task links to it." },
    skills: { type: "array", items: { type: "string" }, description: "Skills of the project this work needs, by name." },
    replaces: { type: "string", description: "The id of a task you prepared that has not been started and that this one takes the place of. It is archived." },
  },
  required: ["key", "title", "brief", "reason", "repositories"],
};

/** How long an answer waits for a start. The start goes on, and one that fails later is told as news. */
const START_ANSWER_MS = 10_000;

const refuse = (text: string): ToolAnswer => toolText(text, true);

function text(args: Record<string, unknown>, name: "key" | "title" | "brief" | "reason"): { value: string } | { error: string } {
  const value = typeof args[name] === "string" ? args[name].trim() : "";
  if (!value) return { error: `${name} is required` };
  const max = START_TASK_LIMITS[name];
  return value.length <= max ? { value } : { error: `${name} must be ${max} characters or fewer` };
}

/** The folders a call names, each by its path or by the short name `@` knows it by. */
function namedFolders(raw: unknown, crew: Crew): { value: { path: string; base: string | null }[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "repositories must name at least one folder of the project" };
  const scopes = crewFileScopes(crew.folders);
  const out: { path: string; base: string | null }[] = [];
  for (const entry of raw) {
    const asked = typeof entry === "string" ? entry : typeof entry?.path === "string" ? entry.path : "";
    const at = asked.trim().replace(/(.)\/+$/, "$1");
    const folder = crew.folders.find((f) => f.path === at) ?? crew.folders[scopes.findIndex((s) => s.name === at)];
    if (!folder) {
      return { error: `"${at}" is not a folder of this project. Its folders are:\n${crew.folders.map((f) => `- ${f.path}`).join("\n") || "(none: the user adds them in Setup)"}` };
    }
    const base = typeof entry?.base === "string" ? entry.base.trim() : "";
    if (base.startsWith("-")) return { error: `"${base}" is not a branch name` };
    if (!out.some((f) => f.path === folder.path)) out.push({ path: folder.path, base: base || folder.base });
  }
  return { value: out };
}

interface Worker {
  value: Pick<Task, "agent"> & { model?: string; effort?: string; pipelineId?: string; agentProfileId?: string };
  /** Steps put together for this task. */
  steps?: PipelineGraph;
}

/** What a task runs on. With no pipeline and no Agent in the project, on the orchestrator's own harness, model and effort. */
async function runsOn(args: Record<string, unknown>, crew: Crew, lead: Task): Promise<Worker | { error: string }> {
  const pipelineId = typeof args.pipelineId === "string" ? args.pipelineId.trim() : "";
  const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
  const own = args.steps !== undefined && args.steps !== null;
  if ([pipelineId, agentId, own].filter(Boolean).length > 1) return { error: "a task runs on a pipeline, on an Agent or on steps of your own: name one of them" };
  if (own) {
    if (crew.customPipelines === "off") return { error: "the user does not want pipelines of your own in this project: take one of its pipelines or one Agent" };
    const made = composeSteps(args.steps, crew.agents.map((a) => a.profileId));
    return "error" in made ? { error: `${made.error}. Nothing was made` } : { value: { agent: lead.agent }, steps: made.graph };
  }
  const see = `\`${LEAD_TOOLS.listSetup.name}\` shows what is attached`;
  if (pipelineId) return crew.pipelines.some((p) => p.pipelineId === pipelineId) ? { value: { agent: lead.agent, pipelineId } } : { error: `no pipeline with that id is attached to this project; ${see}` };
  if (agentId) return crew.agents.some((a) => a.profileId === agentId) ? { value: { agent: lead.agent, agentProfileId: agentId } } : { error: `no Agent with that id is attached to this project; ${see}` };
  if (crew.pipelines.length > 0 || crew.agents.length > 0) return { error: `name the pipelineId or the agentId that does the work, or the steps; ${see}` };
  return { value: { agent: lead.agent, ...(lead.model ? { model: lead.model } : {}), ...(lead.effort ? { effort: lead.effort } : {}) } };
}

/** What holds for the agent's own shell too, where Agetor's switches don't reach. */
function gitRules({ push, comment, issues, merge }: Crew["git"]): string {
  const never = [
    ...(merge === "allowed" ? [] : ["merge or close a pull request"]),
    ...(comment === "allowed" && issues === "allowed" ? [] : ["comment, review or change an issue on the Git host"]),
  ];
  return [
    "In Git: work on the branch of your checkout and commit there.",
    push === "allowed" ? "Push only that branch, and open a pull request only when you were asked for one." : "Don't push, and don't open a pull request yourself.",
    ...(never.length > 0 ? [`Don't ${never.join(", or ")} from your shell.`] : []),
    `If you have the tool \`${GIT_TOOLS.act.name}\`, use it for all of this: it asks the user where it has to.`,
  ].join(" ");
}

/** When its agent writes to the orchestrator that made the task. */
const REACH_RULES =
  "An orchestrator coordinates this project and prepared this task. "
  + `If you have the tool \`${REACH_LEAD_TOOL.name}\`, tell it when the work turns out different from what this text says and somebody has to decide, and whenever this text asks you to report on the way.`;

/** What the agent of the task is asked: the brief, then what holds for all work in the project. */
export function taskPrompt(brief: string, crew: Pick<Crew, "instructions" | "notes" | "git">, skills: readonly string[]): string {
  const instructions = crew.instructions.trim();
  return [
    brief,
    ...(skills.length > 0 ? [`Skills to use for this task (invoke each with its skill tool before starting): ${skills.map((s) => `/${s}`).join(", ")}`] : []),
    ...(instructions ? [`For all work in this project:\n${instructions}`] : []),
    gitRules(crew.git),
    REACH_RULES,
    ...(crew.notes.length > 0 ? [`Notes on this project:\n${crew.notes.map((n) => `- ${n.text.replaceAll("\n", "\n  ")}`).join("\n")}`] : []),
  ].join("\n\n");
}

/** How many tasks of a project had steps of the same shape. */
async function sameShape(crewId: string, graph: PipelineGraph): Promise<number> {
  const shape = stepsShape(graph);
  return (await tasks.list()).filter((t) => {
    const own = t.crewId === crewId && !t.pipelineParentId ? ownStepsOf(t) : null;
    return own !== null && stepsShape(own) === shape;
  }).length;
}

/** From this many tasks with the same steps on, the user is told that they can keep them as a pipeline. */
const SUGGEST_SAVING_AT = 3;

const RUN = "It waits in Backlog until the user presses Run on its card, in this chat or in the Tasks panel.";

/** `HELD_TEXT`, said to the orchestrator. */
const HELD: Record<CrewHold, string> = {
  outside: "you read text from outside that the user has not trusted",
  starts: "you started as many tasks as this project allows without a message from the user",
  quota: "the account has only the quota left that this project keeps free",
  custom: "the user looks at steps you put together before they run",
  agents: "it needs more Agents than this project allows in one task",
};

/** Start a task if it may, and say what became of it. */
async function made(crew: Crew, task: Task, notes: string[]): Promise<ToolAnswer> {
  const answer = (says: string, failed = false) => toolText([`${says} Its id is ${task.id}.`, ...notes, "You are told when it has finished or needs something."].join("\n"), failed);
  const result = await startByItself(crew, task);
  if ("verdict" in result) {
    if (result.verdict === "user") return answer(`The task is prepared. ${RUN}`);
    if (result.verdict === "paused") return answer("The task is prepared, but the user stopped everything in this project. Start nothing until they write to you.");
    return answer(`The task is prepared, but it did not start: ${HELD[result.verdict]}. ${RUN}`);
  }
  const soon = await Promise.race([result.started, new Promise<null>((resolve) => setTimeout(resolve, START_ANSWER_MS, null))]);
  if (soon === null) return answer("The task is starting.");
  if ("queued" in soon) return answer(`The task waits for a free place in the project, number ${soon.position} in line, and starts by itself.`);
  if (!("error" in soon)) return answer("The task has started.");
  await alreadyKnown(task.id);
  return answer(`The task is made, but it could not be started: ${soon.error}`, true);
}

export function startTaskTool(args: Record<string, unknown>, crew: Crew, lead: Task): Promise<ToolAnswer> {
  return withStartLock(crew.id, async () => {
    // What the user changed while this call waited for its turn counts.
    crew = (await crews.get(crew.id)) ?? crew;
    if (crew.pausedAt !== null) return refuse("the user stopped everything in this project: start nothing until they write to you");
    if (leadRests(crew)) return refuse(crew.archivedAt !== null ? "this project is archived" : "the user turned the orchestrator of this project off");
    const texts: Record<"key" | "title" | "brief" | "reason", string> = { key: "", title: "", brief: "", reason: "" };
    for (const name of ["key", "title", "brief", "reason"] as const) {
      const got = text(args, name);
      if ("error" in got) return refuse(got.error);
      texts[name] = got.value;
    }
    const before = await tasks.byCrewStartKey(crew.id, texts.key);
    if (before) return isPrepared(before) ? made(crew, before, ["It was there already: this key made it before."]) : refuse(`the key "${texts.key}" made the task "${before.title}" (${before.id}) before; take another key for other work`);

    const folders = namedFolders(args.repositories, crew);
    if ("error" in folders) return refuse(folders.error);
    const worker = await runsOn(args, crew, lead);
    if ("error" in worker) return refuse(worker.error);
    const skills = Array.isArray(args.skills) ? args.skills.map((s) => String(s).trim().replace(/^\//, "")).filter(Boolean) : [];
    const strange = skills.find((s) => !crew.skills.includes(s));
    if (strange !== undefined) return refuse(`"${strange}" is not a skill of this project. Its skills are: ${crew.skills.join(", ") || "(none)"}`);
    const replaced = typeof args.replaces === "string" && args.replaces.trim() ? await tasks.get(args.replaces.trim()) : null;
    if (args.replaces && (!replaced || replaced.crewId !== crew.id || !isPrepared(replaced))) {
      return refuse("replaces must be the id of a task you prepared in this project that nobody has started");
    }

    const issue = typeof args.issue === "string" ? args.issue.trim() : "";

    const notes: string[] = [];
    let git = 0;
    const repositories = await Promise.all(folders.value.map(async (f): Promise<TaskRepositoryInput> => {
      if ((await repoRoot(f.path)) === null) return { path: f.path };
      git += 1;
      const base = await freshBase(f.path, f.base);
      if (base.note) notes.push(`${f.path}: ${base.note}.`);
      return { path: f.path, baseRef: base.ref };
    }));
    if (git === 0) return refuse("a task needs a repository to work in: none of these folders has Git");

    if (worker.steps && (await sameShape(crew.id, worker.steps)) >= SUGGEST_SAVING_AT - 1) {
      notes.push("You put the same steps together before. Tell the user in a sentence that Save as pipeline, below the task in this chat, keeps them for the project.");
    }

    const result = await createTask(
      { title: texts.title, prompt: taskPrompt(texts.brief, crew, skills), column: "backlog", crewId: crew.id, repositories, ...worker.value, ...(issue ? { issueUrl: issue } : {}) },
      {
        ...(worker.steps ? { customPipeline: { name: OWN_STEPS_NAME, graph: worker.steps } } : {}),
        fromLead: {
          key: texts.key,
          reason: texts.reason,
          outside: crew.outside.length > 0,
          // An issue it names and never read is one the task will read.
          outsideTask: issue !== "" && !crew.outside.some((o) => o.url === issue) && !(await op("crew.trusted", [crew.id, issue])) ? "itself" : crew.outside.length > 0 ? "lead" : null,
        },
      },
    );
    if ("error" in result) return refuse(result.error);
    if (replaced) {
      const archived = await archiveTask(replaced.id, { force: true });
      if ("error" in archived) notes.push(`"${replaced.title}" could not be archived: ${archived.error}.`);
    }
    const run = await runs.latestForTask(lead.id);
    if (run) await saveStatusLineQuietly(run.id, lead.id, crewTaskStatus({ taskId: result.task.id, title: result.task.title }));
    return made(crew, result.task, notes);
  });
}
