/**
 * What the orchestrator of a project does with a task that exists
 * (docs/architecture/crew-lead.md#managing-tasks): write to it, stop it, try
 * it again, decide a review the user handed over. What it may not do by itself
 * waits as a `CrewAction` for the user, in the chat.
 */
import { type Crew, type CrewAction, type CrewActionHold, type CrewActionInput, leadRests } from "../../shared/crew.ts";
import { ruleOf } from "../../shared/crew-git.ts";
import { CREW_SENT_STATUS, isPrepared, LEAD_TOOLS } from "../../shared/crew-lead.ts";
import { isHumanStep } from "../../shared/pipeline.ts";
import { type CrewHold, PIPELINE_LIMITS, type PipelineStep, type Task } from "../../shared/types.ts";
import { type ToolAnswer, toolText } from "../agent-mcp.ts";
import { crews, op, runs, tasks } from "../db-async.ts";
import { listPendingForTask } from "../interactions.ts";
import { announceCrew, isTaskRunLive, joinsTurn, saveStatusLineQuietly, sendInput, startingTasks, stopTaskAndQueue } from "../orchestrator.ts";
import { cancelPipelineRun, retryPipelineStep, reviewHumanStep, sendBackPipeline } from "../pipeline-runner.ts";
import { quotaLow, startByItself } from "./autonomy.ts";
import { askers, canTryAgain, decidesReviews } from "./describe.ts";
import { judgeComments } from "./follow.ts";
import { doHeld, editedAction, gitHold } from "./git-act.ts";
import { withStartLock } from "./keyed-lock.ts";
import { alreadyKnown, tellAction } from "./news.ts";
import { isFull, leaveQueue, startOrQueue } from "./queue.ts";

/** How long an answer waits for what it set going. It goes on, and a failure after that is told as news. */
const ANSWER_MS = 10_000;

const TASK_ID = { type: "string", description: "The id of the task, as the list shows it." };
const STEP = { type: "string", description: "Only for a pipeline: the step, by its name. Omit it when only one can be meant." };

export const MESSAGE_TASK_ARGS = {
  type: "object",
  properties: {
    taskId: TASK_ID,
    message: {
      type: "string",
      maxLength: PIPELINE_LIMITS.handoffField,
      description: "What to tell the agent. It knows its task and what it did, and nothing of this chat.",
    },
    step: STEP,
  },
  required: ["taskId", "message"],
};
export const ONE_TASK_ARGS = { type: "object", properties: { taskId: TASK_ID }, required: ["taskId"] };
export const DECIDE_REVIEW_ARGS = {
  type: "object",
  properties: {
    taskId: TASK_ID,
    decision: { type: "string", enum: ["accept", "return"], description: "`accept` goes on with the next step. `return` has the step before do its work again." },
    comment: {
      type: "string",
      maxLength: PIPELINE_LIMITS.handoffField,
      description: "For the agents that go on. With `return` it is required: say what has to change, and why.",
    },
    step: STEP,
    next: { type: "array", items: { type: "string" }, description: "Only for `accept` at a review with several ways on: the names of the steps to take." },
  },
  required: ["taskId", "decision"],
};

type Refused = { error: string };
type Outcome = { ok: true } | Refused;

/** What an action comes down to as its task stands now. */
interface Plan {
  /** It begins work that is not under way. */
  wakes: boolean;
  /** It tries what failed or was stopped again. */
  retries: boolean;
  run: () => Promise<Outcome>;
  /** What is so once it went well, for the orchestrator. */
  done: string;
}

const refused = (error: string): Refused => ({ error });
const outcome = (result: object): Outcome => ("error" in result ? refused(String(result.error)) : { ok: true });
const allSteps = (task: Task): PipelineStep[] => task.pipelineRun?.snapshot?.graph.steps ?? [];

/** One of `steps`, by the name or id `asked`, or the only one there is. */
function oneStep(steps: PipelineStep[], asked: string | null, none: string): { step: PipelineStep } | Refused {
  const names = steps.map((s) => `"${s.name}"`).join(", ");
  if (steps.length === 0) return refused(none);
  if (asked === null) return steps.length === 1 ? { step: steps[0]! } : refused(`name the step: ${names}`);
  const found = steps.filter((s) => s.id === asked || s.name.toLowerCase() === asked.toLowerCase());
  return found.length === 1 ? { step: found[0]! } : refused(`"${asked}" is not a step this can go to now. These are: ${names}`);
}

/** Write to the agent of a task, or of a step, in its own session. */
async function send(taskId: string, text: string): Promise<Outcome> {
  const run = await runs.latestForTask(taskId);
  if (!run) return refused("it has not worked yet");
  const sent = await sendInput(run.id, text);
  if (!sent.delivered) return refused(sent.reason);
  await saveStatusLineQuietly(sent.runId, taskId, CREW_SENT_STATUS);
  return { ok: true };
}

/** For an agent at work. On a harness that takes no message in the middle of a turn it begins one more, so it counts as a start. */
async function toWorking(id: string, text: string, who: string): Promise<Plan> {
  const run = () => send(id, text);
  return (await joinsTurn(id))
    ? { wakes: false, retries: false, done: `${who} got your message and goes on with it.`, run }
    : { wakes: true, retries: false, done: `${who} gets your message when the turn it is in has ended.`, run };
}

async function planMessage(task: Task, action: CrewActionInput): Promise<Plan | Refused> {
  const { text, step: asked } = action;
  // A command of the harness, such as one that empties its memory, is not something to say to an agent.
  if (text.startsWith("/")) return refused("a message can't begin with a slash");
  const waits = { wakes: true, retries: false, done: "It works on your message now." };
  const pipeline = task.pipelineRun;
  if (!pipeline?.startedAt) {
    if (await isTaskRunLive(task.id)) return toWorking(task.id, text, "It");
    const last = await runs.latestForTask(task.id);
    if (!last) return refused("it has not worked yet, so there is nobody to write to");
    return { ...waits, retries: last.status !== "succeeded", run: () => send(task.id, text) };
  }
  if (pipeline.status === "done") {
    const to = oneStep(allSteps(task).filter((s) => !isHumanStep(s)), asked, "its pipeline has no step an agent does");
    if ("error" in to) return to;
    action.step = to.step.name;
    return { ...waits, done: `Its pipeline goes on from the step "${to.step.name}".`, run: async () => outcome(await sendBackPipeline(task.id, { stepId: to.step.id, message: text, by: "orchestrator" })) };
  }
  const live = new Set<string>();
  // One the user stopped can take a moment to end.
  if (pipeline.status !== "cancelled") for (const a of pipeline.active) if (await isTaskRunLive(a.taskId)) live.add(a.taskId);
  if (live.size === 0 && pipeline.humanSteps?.length) return refused("it waits at a review: what should change goes into the comment of that decision");
  // Beside a step that is blocked, or a review, the others go on.
  const working = pipeline.active.filter((a) => pipeline.status === "running" || live.has(a.taskId) || pipeline.blocked.some((b) => b.taskId === a.taskId));
  const to = oneStep(allSteps(task).filter((s) => working.some((a) => a.stepId === s.id)), asked, `no step is at work. ${LEAD_TOOLS.retryTask.name} goes on with a pipeline that was stopped or is blocked`);
  if ("error" in to) return to;
  action.step = to.step.name;
  const { taskId: child, seq } = working.find((a) => a.stepId === to.step.id)!;
  if (live.has(child)) return toWorking(child, text, `The step "${to.step.name}"`);
  if (!pipeline.blocked.some((b) => b.taskId === child)) return refused("the step is between two turns: try again in a moment");
  // A step that ended because it can't go on asked for this answer: nothing is tried again.
  return { ...waits, retries: pipeline.history.find((h) => h.taskId === child && h.seq === seq)?.responseKind !== "handoff-blocked", run: () => send(child, text) };
}

async function planRetry(task: Task): Promise<Plan | Refused> {
  if (!(await canTryAgain(task))) {
    return refused(
      (await isTaskRunLive(task.id)) || task.pipelineRun?.status === "running"
        ? "it is at work"
        : `it did not fail. ${LEAD_TOOLS.messageTask.name} has a finished task go on`,
    );
  }
  return {
    wakes: true,
    retries: true,
    done: "It is tried again.",
    run: async () => outcome(await (task.pipelineRun?.startedAt ? retryPipelineStep(task.id) : startOrQueue(task.id))),
  };
}

function planReview(crew: Crew, task: Task, action: CrewActionInput): Plan | Refused {
  if (!decidesReviews(crew, task)) return refused("the user decides the reviews of this pipeline");
  const gates = task.pipelineRun?.humanSteps ?? [];
  const at = oneStep(allSteps(task).filter((s) => gates.some((g) => g.stepId === s.id)), action.step, "it waits at no review");
  if ("error" in at) return at;
  const gate = gates.find((g) => g.stepId === at.step.id)!;
  if (action.seq !== null && action.seq !== gate.seq) return refused("that review is over: another one waits now");
  const next: string[] = [];
  for (const name of action.next) {
    const to = oneStep(allSteps(task), name, "");
    if ("error" in to) return to;
    next.push(to.step.id);
  }
  action.step = at.step.name;
  action.seq = gate.seq;
  return {
    wakes: false,
    retries: false,
    done: action.decision === "accept" ? "The review is accepted and the pipeline goes on." : "The work is returned with your comment.",
    run: async () => outcome(await reviewHumanStep(task.id, {
      stepId: at.step.id, seq: gate.seq, decision: action.decision!, comment: action.text || null, by: "orchestrator",
      ...(next.length > 0 ? { nextStepIds: next } : {}),
    })),
  };
}

/** What `action` would do now, or why it can't be done. It gets the step and the review it is about, so that a later look means the same ones. */
async function planOf(crew: Crew, action: CrewActionInput): Promise<{ task: Task; plan: Plan } | Refused> {
  const task = await tasks.get(action.taskId);
  if (!task || task.crewId !== crew.id || task.pipelineParentId) return refused(`this project has no task with that id; ${LEAD_TOOLS.listTasks.name} shows the ids`);
  if (task.archivedAt != null) return refused("it is archived");
  if (isPrepared(task)) return refused(`nobody has started it. To change what it says, prepare another with ${LEAD_TOOLS.startTask.name} and \`replaces\``);
  if (task.crewQueuedAt != null) return refused("it is in line and starts by itself");
  if (action.kind !== "review" && askers(task).some((id) => listPendingForTask(id).length > 0)) return refused("it asks the user something: it goes on when they answer");
  const plan = action.kind === "message" ? await planMessage(task, action) : action.kind === "retry" ? await planRetry(task) : planReview(crew, task, action);
  return "error" in plan ? plan : { task, plan };
}

/** Do it. What the task writes from then on counts as text from outside while the orchestrator reads some. */
async function perform(crew: Crew, task: Task, plan: Plan): Promise<Outcome> {
  if (crew.outside.length > 0) await op("crew.workedOnOutside", [task.id, "lead"]);
  return plan.run().catch((err: unknown) => refused(err instanceof Error ? err.message : String(err)));
}

type Tried = { held: Exclude<Awaited<ReturnType<typeof decide>>, "go"> } | { plan: Plan; doing: Promise<Outcome> } | Refused;

const decide = async (crew: Crew, task: Task, plan: Plan) =>
  op("crew.decideAction", [crew.id, task.id, { wakes: plan.wakes, retries: plan.retries, quotaLow: plan.wakes && (await quotaLow(crew, task)) }]);

/** Do an action if the orchestrator may do it by itself. Runs under the project's start lock. */
async function tryAction(crew: Crew, action: CrewActionInput): Promise<Tried> {
  const planned = await planOf(crew, action);
  if ("error" in planned) return planned;
  const { task, plan } = planned;
  const queues = action.kind === "retry" && !task.pipelineRun?.startedAt;
  if (plan.wakes && !queues && (await isFull(crew, task))) return refused(`the project runs as many tasks at once as it may, ${crew.maxParallel}. Try again when one has finished`);
  const verdict = await decide(crew, task, plan);
  void announceCrew(crew.id);
  return verdict === "go" ? { plan, doing: perform(crew, task, plan) } : { held: verdict };
}

const HELD: Record<Exclude<CrewActionHold, "rounds" | "git" | "public">, string> = {
  user: "the user decides here when an agent goes to work",
  outside: "you read text from outside that the user has not trusted",
  starts: "you started as much as this project allows without a message from the user",
  retries: "you tried this task again as often as this project allows without a message from the user",
  quota: "the account has only the quota left that this project keeps free",
};

function act(crewId: string, action: CrewActionInput): Promise<ToolAnswer> {
  return withStartLock(crewId, async () => {
    // What the user changed while this call waited for its turn counts.
    const crew = await crews.get(crewId);
    if (!crew) return toolText("this project no longer exists", true);
    const tried = await tryAction(crew, action);
    if ("error" in tried) return toolText(`Nothing was done: ${tried.error}.`, true);
    if ("held" in tried) {
      if (tried.held === "paused") return toolText("The user stopped everything in this project: do nothing until they write to you.", true);
      await op("crew.holdAction", [crewId, action, tried.held]);
      void announceCrew(crewId);
      return toolText(`It waits for the user's OK, on a card in this chat: ${HELD[tried.held]}. It is done when they agree, and you are told when they don't.`);
    }
    const soon = await Promise.race([tried.doing, new Promise<null>((resolve) => setTimeout(resolve, ANSWER_MS, null))]);
    if (soon === null) {
      void tried.doing.then((late) => ("error" in late ? tellAction(crewId, action, late.error) : undefined));
      return toolText("It is on its way. You are told if it fails.");
    }
    if ("error" in soon) return toolText(`Nothing was done: ${soon.error}`, true);
    return toolText(`${tried.plan.done} You are told when it has finished or needs something.`);
  });
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const NOTHING: Omit<CrewActionInput, "taskId" | "kind"> = { text: "", step: null, decision: null, next: [], seq: null, git: null };
const tooLong = (text: string): boolean => text.length > PIPELINE_LIMITS.handoffField;

export async function messageTask(args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> {
  const text = str(args.message);
  if (!text) return toolText("message is required", true);
  if (tooLong(text)) return toolText(`message must be ${PIPELINE_LIMITS.handoffField} characters or fewer`, true);
  return act(crew.id, { ...NOTHING, taskId: str(args.taskId), kind: "message", text, step: str(args.step) || null });
}

export const retryTask = (args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> =>
  act(crew.id, { ...NOTHING, taskId: str(args.taskId), kind: "retry" });

export async function decideReview(args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> {
  const { decision } = args;
  if (decision !== "accept" && decision !== "return") return toolText("decision must be `accept` or `return`", true);
  const text = str(args.comment);
  if (decision === "return" && !text) return toolText("a return needs a comment that says what to change", true);
  if (tooLong(text)) return toolText(`comment must be ${PIPELINE_LIMITS.handoffField} characters or fewer`, true);
  const next = Array.isArray(args.next) ? args.next.map(str).filter(Boolean) : [];
  return act(crew.id, { taskId: str(args.taskId), kind: "review", text, step: str(args.step) || null, decision, next, seq: null, git: null });
}

/** Never held: it begins nothing. */
export function stopTask(args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> {
  return withStartLock(crew.id, async () => {
    const task = await tasks.get(str(args.taskId));
    if (!task || task.crewId !== crew.id || task.pipelineParentId) return toolText(`this project has no task with that id; ${LEAD_TOOLS.listTasks.name} shows the ids`, true);
    const waited = task.crewQueuedAt != null && (await leaveQueue(task.id));
    const last = await runs.latestForTask(task.id);
    const works = task.column === "running" || startingTasks().includes(task.id) || (await isTaskRunLive(task.id));
    const stopped = task.pipelineRun ? !("error" in (await cancelPipelineRun(task.id))) : works && (await stopTaskAndQueue(task.id));
    if (!stopped && !waited) return toolText("Nothing was done: it is not at work.", true);
    await alreadyKnown(task.id, task.pipelineRun ? null : last?.id);
    return toolText(stopped ? "It is stopped." : "It is out of the line and does not start.");
  });
}

type Decided = { ok: true } | { error: string; status: 400 | 404 | 409 };

/** The user's answer to something an agent wanted to do in Git. Not under the start lock: the host can take its time, and nothing starts. */
async function decideGit(crewId: string, waiting: CrewAction, allow: boolean, { text, always }: { text?: unknown; always?: boolean }): Promise<Decided> {
  const edited = editedAction(waiting, text);
  if ("error" in edited) return { ...edited, status: 400 };
  if (!(await op("crew.closeAction", [crewId, waiting.id]))) return { error: GONE, status: 404 };
  if (allow && always) await op("crew.update", [crewId, { git: { [ruleOf(waiting.git!.act).grant]: "allowed" } }]);
  void announceCrew(crewId);
  if (!allow) {
    await tellAction(crewId, waiting, null);
    return { ok: true };
  }
  const done = await doHeld(crewId, edited.value, true);
  if ("error" in done && !done.isOver) {
    // The host may only have been out of reach: the user can say yes again, or no.
    await op("crew.holdAction", [crewId, edited.value, waiting.held]);
    void announceCrew(crewId);
  }
  // Others that waited for the same.
  if (always) await limitsChanged(crewId);
  return "error" in done ? { error: done.error, status: 409 } : done;
}

const GONE = "this no longer waits for you";

/** The user's answer to an action that waited. A yes does it now, whatever holds the orchestrator itself. Of one in Git the
 *  user can change the `text`, and allow what it is for from now on (`always`). */
export async function decideAction(crewId: string, id: string, allow: boolean, how: { text?: unknown; always?: boolean } = {}): Promise<Decided> {
  const waiting = (await crews.get(crewId))?.actions.find((a) => a.id === id);
  if (waiting?.git) return decideGit(crewId, waiting, allow, how);
  if (waiting?.comments) return (await judgeComments(crewId, { ids: waiting.comments.map((c) => c.id), allow })) ? { ok: true } : { error: GONE, status: 404 };
  return withStartLock(crewId, async () => {
    const [crew, action] = [await crews.get(crewId), await op("crew.closeAction", [crewId, id])];
    if (!crew || !action) return { error: GONE, status: 404 as const };
    void announceCrew(crewId);
    if (!allow) {
      await tellAction(crewId, action, null);
      return { ok: true };
    }
    const planned = await planOf(crew, action);
    const done = "error" in planned ? planned : await perform(crew, planned.task, planned.plan);
    if (!("error" in done)) return { ok: true };
    await tellAction(crewId, action, done.error);
    return { error: done.error, status: 409 as const };
  });
}

/** The same for something in Git: done without waiting for the host, or held for what holds it now. */
async function releaseGit(crew: Crew, action: CrewAction): Promise<void> {
  const who = await tasks.get(action.taskId);
  const held = who && !(action.byLead && (crew.pausedAt !== null || leadRests(crew))) ? await gitHold(crew, action.git!, who) : action.held;
  if (held === action.held) return;
  if (held) await op("crew.holdAction", [crew.id, action, held]);
  else if (await op("crew.closeAction", [crew.id, action.id])) void doHeld(crew.id, action);
}

/** Something changed that held its orchestrator back: do what waited for that. */
function release(crewId: string, holds: CrewHold[]): Promise<void> {
  return withStartLock(crewId, async () => {
    for (const id of await op("crew.heldTasks", [crewId, holds])) {
      const [crew, task] = [await crews.get(crewId), await tasks.get(id)];
      if (!crew || !task) continue;
      const result = await startByItself(crew, task);
      // The row keeps the error, and the orchestrator is told.
      if ("started" in result) result.started.catch((err) => console.warn(`[agetor] starting task ${id} failed:`, err));
    }
    // Any of them: with other limits, one that waited for something else may go too.
    for (const action of (await crews.get(crewId))?.actions ?? []) {
      const crew = (await crews.get(crewId))!;
      // Only the user can say whether a task may have what a stranger wrote.
      if (action.kind === "comment") continue;
      if (action.git) {
        await releaseGit(crew, action);
        continue;
      }
      const tried = await tryAction(crew, action);
      if ("held" in tried) {
        if (tried.held !== "paused" && tried.held !== action.held) await op("crew.holdAction", [crewId, action, tried.held]);
        continue;
      }
      await op("crew.closeAction", [crewId, action.id]);
      if ("error" in tried) await tellAction(crewId, action, tried.error);
      else void tried.doing.then((done) => ("error" in done ? tellAction(crewId, action, done.error) : undefined));
    }
    void announceCrew(crewId);
  });
}

/** The user set other limits, or another way to start tasks. */
export const limitsChanged = (crewId: string): Promise<void> => release(crewId, ["starts", "quota", "custom", "agents"]);

/** The user trusts what was read, or people who wrote it (`authors`, by their keys) now and later. With nothing else waiting
 *  for that, what it held goes on. False: nothing with these ids. */
export async function trustOutside(crewId: string, ids: string[], authors: string[] = []): Promise<boolean> {
  const theirs = authors.length > 0 ? await op("crew.trustAuthors", [crewId, authors]) : [];
  // What they wrote to a task goes to it now.
  if (authors.length > 0) await judgeComments(crewId);
  const { trusted, open } = await op("crew.trust", [crewId, [...new Set([...ids, ...theirs])]]);
  // Someone else had a hand in every text of theirs: nothing is trusted yet, but they are.
  if (trusted === 0 && authors.length > 0) {
    await announceCrew(crewId);
    return true;
  }
  if (trusted > 0) await announceCrew(crewId);
  if (trusted > 0 && !open) await release(crewId, ["outside"]);
  return trusted > 0;
}
