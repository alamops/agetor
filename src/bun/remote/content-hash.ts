/**
 * The exact content a phone shows and signs over (docs/specs/remote-readiness-spec.md "Signed decisions", grill E4, E5).
 *
 * For each consent target the core builds the BYTES to show (canonical JSON), their SHA-256 and, on the decision, rebuilds them from the
 * live state and compares: a plan revised since, a card answered on the Mac, a gate whose next steps changed, a mode that switched, all
 * change the hash and void the signature. The data comes from `ContentSources`; the live implementation reads the task, the pending
 * interaction registry and the pipeline run, and tests inject fixtures.
 *
 * What each target holds:
 *   plan           the plan markdown (`editedContent ?? content`) and its status, id and revision (the edit count is not stored, the
 *                  content itself is what the owner reads, so the hash is over it)
 *   plan-edit      the edited body the phone is about to save, and the plan it edits
 *   claude-plan    the plan Claude's ExitPlanMode modal asks about, plus WHICH row (auto mode or manual approval) and the task's mode
 *   tmux-card      the question text, the choices and the task's mode
 *   fx-permission  the tool call, the options and the task's mode
 *   gate           the gate's handoffs, step id, seq, next steps (the graph's edges out of the gate, by id, name and label, and how many
 *                  of them start) and the task's mode (all six, E4);
 *                  the decision and the comment are in the signed payload itself
 *   fx-resume      the task's recovery record
 *   crew-action    what an orchestrator (or a task, in Git) of a v2 project waits to do: the whole row, the project's name and the task's mode
 *   crew-outside   a text from outside that its orchestrator read, and whose it is
 *   task-start     a task an orchestrator prepared and that waits for the user: its words, what it runs with and on, and its steps
 */
import { toHex, utf8 } from "@agetor/remote-protocol/bytes";
import { canonicalBytes } from "@agetor/remote-protocol/canonical-json";
import { contentHashOf } from "@agetor/remote-protocol/decision";
import type { CrewAction } from "../../shared/crew.ts";
import type { PipelineTransition } from "../../shared/types.ts";
import type { ContentTarget } from "./types.ts";

export interface BuiltContent {
  bytes: Uint8Array;
  hash: string;
  /** The task the content belongs to, for autonomy checks. */
  taskId: string;
}

export interface ContentSources {
  plan(taskId: string, planId: string): Promise<{ markdown: string; status: string; name: string | null } | null>;
  /** The pending plan of a Claude ExitPlanMode modal, by the prompt id of its card. */
  claudePlan(taskId: string, promptId: string): Promise<{ plan: string; mode: string | null } | null>;
  tmuxCard(taskId: string, promptId: string): Promise<{ question: string; choices: Array<{ key: string; label: string }>; mode: string | null; answerKind: string | null } | null>;
  fxPermission(taskId: string, permissionId: string): Promise<{ toolCall: unknown; options: unknown; mode: string | null } | null>;
  gate(taskId: string, stepId: string, seq: number): Promise<{ handoffs: unknown; nextStepIds: string[]; next: GateNext[]; starts: PipelineTransition; mode: string | null } | null>;
  fxResume(taskId: string): Promise<{ recovery: unknown } | null>;
  crewAction(crewId: string, actionId: string): Promise<{ project: string; action: Pick<CrewAction, "taskId">; words: ActionWords; mode: string | null } | null>;
  crewOutside(crewId: string, outsideId: string): Promise<{ project: string; outside: unknown; starts: string[] } | null>;
  taskStart(taskId: string): Promise<TaskStart | null>;
}

/** The same said in words, so that the phone has no copy of them. */
export interface ActionWords {
  asker: string;
  /** After "wants to". */
  wants: string;
  /** After "It asks because". */
  because: string;
  /** What a call to a Git host says besides its text, one thing a line. */
  details: string[];
}

export interface TaskStart {
  project: string | null;
  title: string;
  prompt: string;
  /** Why the orchestrator made it, and what keeps it from starting by itself, in words. */
  why: string | null;
  held: string;
  /** The files and folders named beside the prompt, and the issue it is about. */
  references: string[];
  issue: string | null;
  /** Who works on it, by its place in `agents`. Null for a pipeline, whose steps say it. */
  agent: number | null;
  agents: StartAgent[];
  /** Each folder with the branch or commit it starts from. */
  folders: { path: string; from: string | null }[];
  /** It gets a branch and a copy of the code, and doesn't work in the folders themselves. */
  ownCopy: boolean;
  /** Of a pipeline, with how many runs of a step it may take in all. */
  steps: StartStep[];
  maxSteps: number | null;
}

/** One agent as it would be launched: an Agent of the user's, or the task's own choice without a name. */
export interface StartAgent {
  name: string | null;
  harness: string;
  model: string | null;
  effort: string | null;
  speed: string;
  maxMode: boolean;
  mode: string | null;
  /** Whether it acts without asking in that mode. */
  runsWithoutAsking: boolean;
  instructions: string;
  skills: string[];
  browser: boolean;
}

export interface StartStep {
  name: string;
  /** The user reviews here, and no agent runs. */
  review: boolean;
  /** Whether it is one of the first. */
  first: boolean;
  agent: number | null;
  instructions: string;
  /** Whom it may give work to, null for an Agent that is gone, and how many of them at once. */
  helpers: (number | null)[];
  helperCap: number | null;
  /** Whether it waits for all the steps before it. */
  waitsForAll: boolean;
  browser: boolean;
  /** The steps it leads to, and whether all of them start. */
  next: { step: string; label: string }[];
  startsAll: boolean;
  /** Its agent, or the reviewer, starts one or more of them. Absent where it doesn't. */
  startsSome?: true;
}

/** A step that a review leads to. */
export interface GateNext {
  id: string;
  name: string;
  label: string;
}

const wrap = (taskId: string, obj: unknown): BuiltContent => {
  const bytes = canonicalBytes(obj);
  return { bytes, hash: contentHashOf(bytes), taskId };
};

/** Build the content for a target, or null when what it names no longer exists (answered, revised away, archived). */
export async function buildContent(target: ContentTarget, src: ContentSources): Promise<BuiltContent | null> {
  switch (target.kind) {
    case "plan": {
      const p = await src.plan(target.taskId, target.planId);
      return p ? wrap(target.taskId, { kind: "plan", taskId: target.taskId, planId: target.planId, status: p.status, name: p.name, markdown: p.markdown }) : null;
    }
    case "plan-edit": {
      const p = await src.plan(target.taskId, target.planId);
      return p ? wrap(target.taskId, { kind: "plan-edit", taskId: target.taskId, planId: target.planId, status: p.status, name: p.name, body: target.body }) : null;
    }
    case "claude-plan": {
      const p = await src.claudePlan(target.taskId, target.promptId);
      return p ? wrap(target.taskId, { kind: "claude-plan", taskId: target.taskId, promptId: target.promptId, row: target.row, mode: p.mode, plan: p.plan }) : null;
    }
    case "tmux-card": {
      const c = await src.tmuxCard(target.taskId, target.promptId);
      return c ? wrap(target.taskId, { kind: "tmux-card", taskId: target.taskId, promptId: target.promptId, mode: c.mode, answerKind: c.answerKind, question: c.question, choices: c.choices }) : null;
    }
    case "fx-permission": {
      const c = await src.fxPermission(target.taskId, target.permissionId);
      return c ? wrap(target.taskId, { kind: "fx-permission", taskId: target.taskId, permissionId: target.permissionId, mode: c.mode, toolCall: c.toolCall, options: c.options }) : null;
    }
    case "gate": {
      const g = await src.gate(target.taskId, target.stepId, target.seq);
      return g
        ? wrap(target.taskId, { kind: "gate", taskId: target.taskId, stepId: target.stepId, seq: target.seq, mode: g.mode, nextStepIds: [...g.nextStepIds].sort(), next: g.next, starts: g.starts, handoffs: g.handoffs })
        : null;
    }
    case "fx-resume": {
      const r = await src.fxResume(target.taskId);
      return r ? wrap(target.taskId, { kind: "fx-resume", taskId: target.taskId, recovery: r.recovery }) : null;
    }
    case "crew-action": {
      const a = await src.crewAction(target.crewId, target.actionId);
      return a && a.action.taskId === target.taskId
        ? wrap(target.taskId, { kind: "crew-action", taskId: target.taskId, crewId: target.crewId, actionId: target.actionId, mode: a.mode, project: a.project, words: a.words, action: a.action })
        : null;
    }
    case "crew-outside": {
      const o = await src.crewOutside(target.crewId, target.outsideId);
      return o ? wrap(target.taskId, { ...target, project: o.project, outside: o.outside, starts: o.starts }) : null;
    }
    case "task-start": {
      const t = await src.taskStart(target.taskId);
      return t ? wrap(target.taskId, { ...target, ...t }) : null;
    }
  }
}

/** A stable key for a target, so a challenge is bound to exactly what it was issued for. */
export function targetKey(target: ContentTarget): string {
  return toHex(canonicalBytes(target));
}

// ── the live sources ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Sources over the running core. Imports are lazy so the module (and its unit tests) load without a database. Reads only: nothing here
 * mutates a task or an interaction.
 */
export function createLiveContentSources(): ContentSources {
  const tasks = async () => (await import("../db-async.ts")).tasks;
  const pending = async (taskId: string) => (await import("../interactions.ts")).listPendingForTask(taskId);
  const modeOf = async (taskId: string): Promise<string | null> => {
    const t = await (await tasks()).get(taskId);
    if (!t) return null;
    const { effectiveMode } = await import("./autonomy.ts");
    // The whole row, not only the kind: an unset mode resolves to the HARNESS's default (antigravity's follows its sign-in class).
    // A task whose harness is gone keeps its stored mode, and with none the mode is null (unknown): nothing is guessed for the phone,
    // and the router's unlock rule counts an unknown kind as running without asking.
    const { harnesses } = await import("../db-async.ts");
    const harness = await harnesses.getByIdOrKind(t.agent);
    return effectiveMode({ agent: harness?.kind ?? t.agent, mode: t.mode }, harness);
  };
  return {
    async plan(taskId, planId) {
      const t = await (await tasks()).get(taskId);
      const p = t?.plans.find((x) => x.id === planId);
      return p ? { markdown: p.editedContent ?? p.content, status: p.status, name: p.name } : null;
    },
    async claudePlan(taskId, promptId) {
      const t = await (await tasks()).get(taskId);
      if (!t) return null;
      const card = (await pending(taskId)).find((r) => r.id === promptId && r.kind === "tmux_prompt");
      if (!card) return null;
      // The newest pending plan of the task is the one the modal asks about (the JSONL carries it while the modal is open).
      const plan = [...t.plans].reverse().find((p) => p.status === "pending");
      return plan ? { plan: plan.editedContent ?? plan.content, mode: await modeOf(taskId) } : null;
    },
    async tmuxCard(taskId, promptId) {
      const card = (await pending(taskId)).find((r) => r.id === promptId && r.kind === "tmux_prompt");
      if (!card || card.kind !== "tmux_prompt") return null;
      return { question: card.paneText, choices: card.choices.map((c) => ({ key: c.key, label: c.label })), mode: await modeOf(taskId), answerKind: null };
    },
    async fxPermission(taskId, permissionId) {
      const card = (await pending(taskId)).find((r) => r.id === permissionId && r.kind === "fx_permission");
      if (!card || card.kind !== "fx_permission") return null;
      return { toolCall: card.toolCall, options: card.options, mode: await modeOf(taskId) };
    },
    async gate(taskId, stepId, seq) {
      const t = await (await tasks()).get(taskId);
      const run = t?.pipelineRun;
      const gate = run?.humanSteps?.find((g) => g.stepId === stepId && g.seq === seq);
      if (!t || !run || !gate) return null;
      const graph = run.snapshot?.graph;
      const steps = new Map((graph?.steps ?? []).map((s) => [s.id, s]));
      const nameOf = (id: string): string => steps.get(id)?.name ?? id;
      const next = (graph?.edges ?? []).filter((e) => e.from === stepId).map((e) => ({ id: e.to, name: nameOf(e.to), label: e.label }));
      const nextStepIds = next.map((n) => n.id);
      // With one way it is taken, whatever the step says.
      const starts = next.length > 1 ? (steps.get(stepId)?.transition ?? "choose") : "all";
      return { next, starts, handoffs: gate.arrivals.map((a) => ({ fromStepId: a.fromStepId, from: nameOf(a.fromStepId), seq: a.seq, handoff: a.handoff, comment: a.comment ?? null })), nextStepIds, mode: await modeOf(taskId) };
    },
    async fxResume(taskId) {
      const t = await (await tasks()).get(taskId);
      return t?.fxRecovery ? { recovery: t.fxRecovery } : null;
    },
    async crewAction(crewId, actionId) {
      const crew = await (await import("../db-async.ts")).crews.get(crewId);
      const action = crew?.actions.find((a) => a.id === actionId);
      if (!crew || !action) return null;
      const { actionText, askerText, heldText } = await import("../../shared/crew-lead.ts");
      const { gitDetails } = await import("../../shared/crew-git.ts");
      const words = { asker: askerText(action), wants: actionText(action), because: heldText(action), details: action.git ? gitDetails(action.git) : [] };
      return { project: crew.name, action, words, mode: await modeOf(action.taskId) };
    },
    async crewOutside(crewId, outsideId) {
      const crew = await (await import("../db-async.ts")).crews.get(crewId);
      const outside = crew?.outside.find((o) => o.id === outsideId);
      if (!crew || !outside) return null;
      // With nothing else to trust, what it held goes on by itself (`trustOutside`), so the user signs for that too.
      const last = crew.outside.every((o) => o.id === outsideId);
      const runs = last && crew.autonomy === "run";
      const held = runs ? await (await import("../db-async.ts")).op("crew.heldTasks", [crewId, ["outside"]]) : [];
      const all = await tasks();
      const waiting = (await Promise.all(held.map((id) => all.get(id)))).flatMap((t) => (t ? [t.title] : []));
      const { gitDetails, gitWants } = await import("../../shared/crew-git.ts");
      // What is for Git goes by its own permission, also where the user starts every task.
      const actions = crew.actions.filter((a) => a.held === "outside" && a.kind !== "comment" && (a.git ? last : runs)).map((a) =>
        [a.git ? gitWants(a.git) : `${a.kind}: ${a.title}`, ...(a.git ? gitDetails(a.git) : []), ...(a.text ? [a.text] : [])].join("\n"));
      return { project: crew.name, outside, starts: [...waiting, ...actions] };
    },
    async taskStart(taskId) {
      const { crews, pipelines, agentProfiles } = await import("../db-async.ts");
      const { HELD_TEXT, waitsForYes } = await import("../../shared/crew-lead.ts");
      const { resolveStartSteps } = await import("../../shared/pipeline.ts");
      const { effectiveAgentProfile } = await import("../orchestrator.ts");
      const t = await (await tasks()).get(taskId);
      const held = t ? waitsForYes(t) : null;
      if (!t || !held) return null;
      const agents: StartAgent[] = [];
      const add = async (who: Omit<StartAgent, "runsWithoutAsking">): Promise<number> => agents.push(await asLaunched(who)) - 1;

      // A saved pipeline, and an Agent, are read again when the task starts; steps of its own are on the task.
      const saved = t.pipelineId ? await pipelines.get(t.pipelineId) : null;
      const snapshot = t.pipelineRun?.snapshot ?? null;
      const graph = t.pipelineId ? (snapshot?.graph ?? saved?.graph ?? null) : null;
      const places = new Map<string, number | null>();
      const profile = async (id: string): Promise<number | null> => {
        const known = places.get(id);
        if (known !== undefined) return known;
        const p = snapshot?.profiles[id] ?? (await agentProfiles.get(id));
        const place = p ? await add({ ...p, browser: !p.browserOff }) : null;
        places.set(id, place);
        return place;
      };
      const steps: StartStep[] = [];
      const nameOf = new Map((graph?.steps ?? []).map((s) => [s.id, s.name]));
      const first = new Set(graph ? resolveStartSteps(graph).map((s) => s.id) : []);
      for (const s of graph?.steps ?? []) {
        const helpers: (number | null)[] = [];
        for (const id of s.subagents.profileIds) helpers.push(await profile(id));
        steps.push({
          name: s.name, review: s.type === "human", first: first.has(s.id), agent: s.agentProfileId ? await profile(s.agentProfileId) : null, instructions: s.instructions,
          helpers, helperCap: s.subagents.cap, waitsForAll: s.join === "all", browser: !s.browserOff,
          next: graph!.edges.filter((e) => e.from === s.id).map((e) => ({ step: nameOf.get(e.to) ?? e.to, label: e.label })), startsAll: s.transition === "all",
          ...(s.transition === "choose-some" ? { startsSome: true as const } : {}),
        });
      }
      let agent: number | null = null;
      if (!t.pipelineId) {
        const own = await effectiveAgentProfile(t);
        agent = await add(own ? { ...own.profile, browser: !own.profile.browserOff } : { name: null, harness: t.agent, model: t.model, effort: t.effort, speed: t.speed, maxMode: t.maxMode, mode: t.mode, instructions: "", skills: [], browser: true });
      }
      const from = (r: { baseBranch?: string | null; baseRef: string | null; branch: string | null; branchSource: "created" | "existing" }): string | null =>
        r.branchSource === "existing" && r.branch ? r.branch : [r.baseBranch, r.baseRef].filter(Boolean).join(" at ") || null;
      return {
        project: t.crewId ? ((await crews.get(t.crewId))?.name ?? null) : null,
        title: t.title, prompt: t.prompt, why: t.crewReason ?? null, held: HELD_TEXT[held],
        references: t.references.map((r) => r.path), issue: t.issueUrl ?? null, agent, agents,
        folders: (t.repositories?.length ? t.repositories : [{ ...t, path: t.workdir }]).map((r) => ({ path: r.path, from: from(r) })),
        ownCopy: t.isolation === "worktree", steps, maxSteps: t.pipelineId ? (snapshot?.maxSteps ?? saved?.maxSteps ?? null) : null,
      };
    },
  };
}

/** One agent with its account, mode and the rest in words, as a launch would resolve them now. */
async function asLaunched(who: Omit<StartAgent, "runsWithoutAsking">): Promise<StartAgent> {
  const { harnesses } = await import("../db-async.ts");
  const { effectiveMode, runsWithoutAsking } = await import("./autonomy.ts");
  const { AGENT_OPTIONS } = await import("../../shared/types.ts");
  const harness = await harnesses.getByIdOrKind(who.harness);
  const mode = effectiveMode({ agent: harness?.kind ?? who.harness, mode: who.mode }, harness);
  return {
    name: who.name, harness: harness?.label ?? who.harness, model: who.model, effort: who.effort, speed: who.speed, maxMode: who.maxMode,
    mode: (harness ? AGENT_OPTIONS[harness.kind].modes.find((m) => m.id === mode)?.label : null) ?? mode,
    // A mode or an account that nobody knows counts as one that doesn't ask.
    runsWithoutAsking: runsWithoutAsking({ agent: harness?.kind ?? who.harness, mode: mode ?? who.mode }),
    instructions: who.instructions, skills: who.skills, browser: who.browser,
  };
}

export { utf8 };
