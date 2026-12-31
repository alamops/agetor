/**
 * The class rules (docs/specs/remote-readiness-spec.md "Remote router and route policy"; grill D8–D10, D13, D15, E4): what a SPECIFIC call to
 * a remote route is, which a route's static policy cannot say. The base policy (route-policy.ts) gives the lowest level, the step-up and the
 * rate class; this module looks at the request and the live card and answers with a `Classified`:
 *
 *   read     a read; nothing to prove
 *   remove   removes authority or work (a cancel, a bare reject, marking seen): never needs more than the session
 *   action   a session-only mutation (switch account)
 *   content  text that will be acted on (an answer, a follow-up, a backlog entry): the unlock window when the task runs without asking
 *   consent  an allow: a signed decision bound to the exact content shown
 *   never    refused: "answer on your Mac" (an always-allow, an unknown choice row, a cancel of an OpenCode card)
 *
 * It only ever RAISES what the base policy asks (never lowers it) and fails closed: anything not named here keeps the base policy's step-up
 * and gets `content` if the route writes, so a new route cannot become easier than its policy by omission.
 */
import { levelAtLeast, type RemoteLevel } from "@agetor/remote-protocol/levels";
import { classifyTmuxChoice, isClaudeTrustCard } from "../../shared/tmux-choice-class.ts";
import { EARLIER_TASKS_ID, NEW_PROJECT_LEAD_PREF } from "../../shared/crew.ts";
import type { RemotePolicy } from "../route-policy.ts";
import type { Classified, ContentTarget } from "./types.ts";

export interface ClassifyInput {
  method: string;
  /** The route key as written in ROUTE_POLICY (`/tasks/:id/seen`). */
  route: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
}

/** The live facts the rules need. Every lookup returns null for something that no longer exists. */
export interface ClassifyLookups {
  /**
   * The pending Claude host card (a `tmux_prompt`) with this id. `trustCard` is true only when the card is the folder-trust card Agetor itself registered for a run
   * (its id is the one `trustCardId(runId)` derives); absent counts as false, so a lookup that cannot tell never opens the "Trust" rows.
   */
  tmuxPrompt(id: string): Promise<{ taskId: string; paneText: string; choices: Array<{ key: string; label: string }>; trustCard?: boolean } | null>;
  fxPermission(id: string): Promise<{ taskId: string; harness: "fx" | "opencode" | "antigravity" | "cursor" | "rovo" | "browser"; options: Array<{ optionId: string; kind?: string }> } | null>;
  /** The task a run belongs to. */
  runTask(runId: string): Promise<string | null>;
  /** The task a pending ask-questions card belongs to (null when the card is gone: a bare Skip then still just removes nothing). */
  askQuestionTask(cardId: string): Promise<string | null>;
  /** Whether `path` is inside the task's own folders (its workdir or worktrees, or a file it sent) (D15). */
  previewInScope(taskId: string, path: string): Promise<boolean>;
  /**
   * Whether approving a plan will switch the task from Plan to Auto (force): the task is in Plan mode and not bound to an agent profile
   * (the approve route's own `flipToAuto` rule). An unknown task answers true, so it fails closed.
   */
  planApprovalFlipsToAuto(taskId: string): Promise<boolean>;
  /** The task of something that waits for the user in a v2 project (`Crew.actions`); null when nothing with that id does any more. */
  crewActionTask(crewId: string, actionId: string): Promise<string | null>;
  /** The orchestrator's task of the project that waits for the user's trust in this text from outside; null when it no longer does. */
  crewOutsideTask(crewId: string, outsideId: string): Promise<string | null>;
  /** Whether an orchestrator prepared the task and something keeps it from starting until the user says yes (`waitsForYes`). */
  taskWaitsForYes(taskId: string): Promise<boolean>;
  /** The task's harness KIND (`resolveHarnessKind`), or null for an unknown task. */
  taskKind(taskId: string): Promise<string | null>;
}

/**
 * Kinds whose REPL acts on a line's first character: in Claude Code `!` runs the rest as a shell command and `/` runs a slash command, both
 * without the model or the task's mode in between. agetor's own slash detection trims leading blanks too (`sendInput`).
 */
export const DIRECT_COMMAND_KINDS: ReadonlySet<string> = new Set(["claude-code"]);

/** Whether a follow-up line would run a command on the Mac directly (a `!` shell line or a `/` command) rather than reach the model. */
export function isDirectCommandLine(line: string): boolean {
  const t = line.trimStart();
  return t.startsWith("!") || t.startsWith("/");
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

const NEVER_REASON = "answer this on your computer";

/** What a phone may say of a task it makes or changes. Not the files beside the prompt, an issue's text or a server's options. */
const NEW_TASK_FIELDS = new Set([
  "title", "prompt", "promptTyped", "crewId", "workdir", "repositories", "baseRef", "existingBranch", "isolation", "agent", "model", "effort", "mode", "speed",
  "agentProfileId", "pipelineId", "taskType",
]);
const TASK_FIELDS = new Set(["title", "prompt", "promptTyped", "column", "agent", "model", "effort", "mode", "speed", "taskType"]);
/** Not its browser profile and devices, nor the people whose texts it trusts. */
const PROJECT_FIELDS = new Set([
  "name", "instructions", "folders", "skills", "pipelines", "agents", "leadOff", "autonomy", "customPipelines", "maxParallel", "maxStarts", "maxRetries", "maxAgents",
  "quotaReserve", "git", "follow", "maxRounds", "archived",
]);
const AGENT_FIELDS = new Set(["name", "purpose", "instructions", "skills", "browserOff", "harness", "model", "effort", "mode", "speed"]);
const PIPELINE_FIELDS = new Set(["name", "description", "purpose", "graph", "maxSteps"]);
/** Not `home`, `bin` or `env`: they say which program runs and hold keys. */
const HARNESS_FIELDS = new Set(["enabled", "label", "profileMcpServers"]);
const PHONE_PREFERENCES = new Set(["defaultHarness", NEW_PROJECT_LEAD_PREF]);
const ON_THE_COMPUTER = "change this on your computer";

const only = (body: Record<string, unknown>, fields: ReadonlySet<string>): boolean => Object.keys(body).every((k) => fields.has(k));

function base(policy: RemotePolicy, over: Partial<Classified> & Pick<Classified, "class">): Classified {
  return { level: policy.level, stepUp: policy.stepUp, rate: policy.rate, ...over };
}

const never = (policy: RemotePolicy, reason: string): Classified => base(policy, { class: "never", stepUp: "none", reason });
const remove = (policy: RemotePolicy, taskId?: string): Classified => base(policy, { class: "remove", stepUp: "none", taskId });
const gone = (policy: RemotePolicy): Classified => never(policy, "gone");

/** Has agents work, or throws work away: the unlock window whatever the task's mode is. */
const work = (policy: RemotePolicy, taskId?: string): Classified => base(policy, { class: "content", stepUp: "unlock", alsoUnlock: "always", taskId });
/** Changes what Agetor is set to: the same, and the computer says that it happened. */
const settings = (policy: RemotePolicy, taskId?: string): Classified => ({ ...work(policy, taskId), tell: "settings-changed" });
/** The same for a body that may only name these fields. */
const set = (policy: RemotePolicy, body: Record<string, unknown>, fields: ReadonlySet<string>): Classified =>
  only(body, fields) ? settings(policy) : never(policy, ON_THE_COMPUTER);

/** Raise a level, never lower it. */
function raise(a: RemoteLevel, b: RemoteLevel): RemoteLevel {
  return levelAtLeast(a, b) ? a : b;
}

export async function classifyRoute(input: ClassifyInput, policy: RemotePolicy, lookups: ClassifyLookups): Promise<Classified> {
  const key = `${input.method} ${input.route}`;
  const body = isObj(input.body) ? input.body : {};
  switch (key) {
    // ── reads ────────────────────────────────────────────────────────────────────────────────────────────────────
    case "GET /tasks/:id/files/preview": {
      const path = input.query.get("path") ?? "";
      const inScope = path.length > 0 && (await lookups.previewInScope(input.params.id!, path));
      // D15: inside the task's folders is an observe read; anything else is an operate read.
      return base(policy, { class: "read", stepUp: "none", level: inScope ? policy.level : raise(policy.level, "operate"), taskId: input.params.id });
    }

    // ── removals ─────────────────────────────────────────────────────────────────────────────────────────────────
    case "POST /runs/:id/cancel":
      return remove(policy, (await lookups.runTask(input.params.id!)) ?? undefined);
    case "POST /tasks/:id/pipeline/cancel":
    case "POST /tasks/:id/seen":
    case "DELETE /tasks/:id/seen":
      return remove(policy, input.params.id);
    case "DELETE /tasks/:id/backlog/:itemId":
      return remove(policy, input.params.id);
    // Stop all of a project acts on many tasks, so it names none.
    case "POST /crews/:id/stop":
      return remove(policy);

    // ── content ──────────────────────────────────────────────────────────────────────────────────────────────────
    case "POST /runs/:id/input": {
      const taskId = await lookups.runTask(input.params.id!);
      if (!taskId) return gone(policy);
      // A `!` or `/` line on a Claude task runs a command on the computer whatever the task's mode: operate level and the unlock window, always.
      // An unknown kind counts as one (fail closed).
      const line = typeof body.line === "string" ? body.line : "";
      if (isDirectCommandLine(line)) {
        const kind = await lookups.taskKind(taskId);
        if (kind === null || DIRECT_COMMAND_KINDS.has(kind)) {
          return base(policy, {
            class: "content", stepUp: "unlock", alsoUnlock: "always", level: raise(policy.level, "operate"), taskId, reason: "a '!' or '/' line runs a command on the computer",
          });
        }
      }
      return base(policy, { class: "content", stepUp: "unlock", taskId });
    }
    case "POST /tasks/:id/backlog":
    case "PUT /tasks/:id/backlog":
    case "PATCH /tasks/:id/backlog/:itemId":
      return base(policy, { class: "content", stepUp: "unlock", taskId: input.params.id });

    case "POST /ask-questions/:id/answer": {
      // D10: a Skip with words is content; a bare Skip removes the question and sends nothing.
      const taskId = (await lookups.askQuestionTask(input.params.id!)) ?? undefined;
      if (body.skip === true && !nonEmpty(body.message)) return remove(policy, taskId);
      return base(policy, { class: "content", stepUp: "unlock", taskId });
    }

    case "POST /crews/:id/messages":
      // The orchestrator asks before it uses a tool, but the tasks it starts don't: its message always needs the window.
      if (body.agent !== undefined || body.model !== undefined || body.effort !== undefined) return never(policy, "choose who leads the project on your computer");
      return base(policy, { class: "content", stepUp: "unlock", alsoUnlock: "always" });

    case "PATCH /tasks/:id/plans/:planId": {
      // D13/A-5: signed over the EDITED body; the unlock window as well when the task runs without asking.
      // `editedContent: null` drops the edit (back to the plan as written): a removal. A string is the new text.
      if (body.editedContent === null) return remove(policy, input.params.id);
      const text = typeof body.editedContent === "string" ? body.editedContent : null;
      if (text === null) return never(policy, "no edited body");
      const target: ContentTarget = { kind: "plan-edit", taskId: input.params.id!, planId: input.params.planId!, body: text };
      return base(policy, { class: "content", stepUp: "signed", alsoUnlock: true, taskId: input.params.id, target });
    }

    // ── consent ──────────────────────────────────────────────────────────────────────────────────────────────────
    case "POST /tasks/:id/plans/:planId/approve": {
      const target: ContentTarget = { kind: "plan", taskId: input.params.id!, planId: input.params.planId! };
      // The approve route flips a Plan-mode task to Auto (force) before it sends the approval, so that call raises the task's autonomy
      // exactly as a Claude plan card's row 1 does (D9): operate-level, signed, and behind the unlock window.
      if (await lookups.planApprovalFlipsToAuto(input.params.id!)) {
        return base(policy, { class: "consent", stepUp: "signed", alsoUnlock: "always", level: raise(policy.level, "operate"), taskId: input.params.id, target });
      }
      return base(policy, { class: "consent", stepUp: "signed", taskId: input.params.id, target });
    }
    case "POST /tasks/:id/fx-resume":
      return base(policy, { class: "consent", stepUp: "signed", taskId: input.params.id, target: { kind: "fx-resume", taskId: input.params.id! } });

    case "POST /crews/:id/actions/:actionId": {
      const { id: crewId, actionId } = input.params as { id: string; actionId: string };
      const taskId = await lookups.crewActionTask(crewId, actionId);
      if (taskId === null) return gone(policy);
      if (body.allow === false) return remove(policy, taskId);
      if (body.allow !== true) return never(policy, "allow must be true or false");
      // Other words, or a yes from now on, are not what the phone showed and signed.
      if (body.text !== undefined || body.always !== undefined) return never(policy, NEVER_REASON);
      return base(policy, { class: "consent", stepUp: "signed", taskId, target: { kind: "crew-action", taskId, crewId, actionId } });
    }

    case "POST /tasks/:id/pipeline/review": {
      // E4: all six fields. The signature covers the gate (its handoffs, step, seq, next steps, mode) through the content hash and the
      // decision, comment and picked steps through the payload; the body must repeat them as signed. Which steps the gate leads to, and
      // whether some may be picked, the runner checks. No resume mode: what is sent back starts fresh.
      if (typeof body.stepId !== "string" || typeof body.seq !== "number" || !Number.isSafeInteger(body.seq)) return never(policy, "bad gate");
      if (body.decision !== "accept" && body.decision !== "return") return never(policy, "bad decision");
      if (body.mode !== undefined) return never(policy, "this gate option is not available from a phone");
      const picked = body.nextStepIds;
      if (picked !== undefined && (body.decision !== "accept" || !Array.isArray(picked) || picked.length === 0 || !picked.every(nonEmpty))) return never(policy, "bad next steps");
      const comment = typeof body.comment === "string" ? body.comment : null;
      const target: ContentTarget = { kind: "gate", taskId: input.params.id!, stepId: body.stepId, seq: body.seq };
      return base(policy, { class: "consent", stepUp: "signed", taskId: input.params.id, target, bound: { decision: body.decision, comment, ...(picked === undefined ? {} : { nextStepIds: picked as string[] }) } });
    }

    case "POST /tmux-prompts/:id/answer":
      return classifyCardAnswer(input, body, policy, lookups);
    case "POST /fx-permissions/:id/answer":
      return classifyFxAnswer(input, body, policy, lookups);

    // ── tasks ─────────────────────────────────────────────────────────────────────────────────────────────────────
    case "POST /tasks":
      if (!only(body, NEW_TASK_FIELDS)) return never(policy, ON_THE_COMPUTER);
      // In a project a task works on the project's own folders alone. Earlier tasks takes any folder, which is as much as adding one.
      if (!nonEmpty(body.crewId)) return never(policy, "say which project the task is for");
      return { ...work(policy), ...(body.crewId.trim() === EARLIER_TASKS_ID ? { level: raise(policy.level, "configure") } : {}) };
    case "PATCH /tasks/:id":
      return only(body, TASK_FIELDS) ? work(policy, input.params.id) : never(policy, ON_THE_COMPUTER);
    case "DELETE /tasks/:id":
      return { ...work(policy, input.params.id), tell: "task-removed" };
    case "POST /tasks/:id/pipeline/retry":
    case "POST /tasks/:id/pipeline/advance":
      return work(policy, input.params.id);
    case "POST /tasks/:id/start":
    case "POST /tasks/:id/pipeline/restart": {
      const taskId = input.params.id!;
      // An orchestrator wrote this one, and the project keeps it for the user: they sign what they read.
      if (await lookups.taskWaitsForYes(taskId)) return base(policy, { class: "consent", stepUp: "signed", taskId, target: { kind: "task-start", taskId } });
      return work(policy, taskId);
    }
    case "POST /tasks/:id/unqueue":
      return remove(policy, input.params.id);
    case "POST /tasks/:id/archive":
      // Without these it refuses while there is work that would be lost.
      return body.forceWorktree === true || body.force === true || body.stopRun === true
        ? { ...work(policy, input.params.id), tell: "task-removed" }
        : base(policy, { class: "action", stepUp: "none", taskId: input.params.id });
    case "POST /tasks/:id/unarchive":
      return base(policy, { class: "action", stepUp: "none", taskId: input.params.id });

    // ── settings ──────────────────────────────────────────────────────────────────────────────────────────────────
    case "PUT /tasks/:id/project":
      return settings(policy, input.params.id);
    case "POST /crews":
    case "PATCH /crews/:id":
      return set(policy, body, PROJECT_FIELDS);
    case "POST /agent-profiles":
    case "PATCH /agent-profiles/:id":
      return set(policy, body, AGENT_FIELDS);
    case "POST /pipelines":
    case "PATCH /pipelines/:id":
      return set(policy, body, PIPELINE_FIELDS);
    case "PATCH /harnesses/:id":
      return set(policy, body, HARNESS_FIELDS);
    case "POST /projects":
    case "DELETE /crews/:id":
    case "PUT /crews/:id/notes/:noteId":
    case "DELETE /crews/:id/notes/:noteId":
    case "DELETE /agent-profiles/:id":
    case "DELETE /pipelines/:id":
      return settings(policy);
    case "PUT /preferences/:key":
      return PHONE_PREFERENCES.has(input.params.key!) ? settings(policy) : never(policy, ON_THE_COMPUTER);
    case "POST /crews/:id/lead":
      // Opening the chat makes a hidden task that does nothing yet. Who leads decides what the messages after it can do.
      return Object.keys(body).length === 0 ? base(policy, { class: "action", stepUp: "none" }) : { ...settings(policy), level: raise(policy.level, "operate") };
    case "POST /crews/:id/trust": {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      // One text for each signature, and nobody's texts from now on.
      if (ids.length !== 1 || typeof ids[0] !== "string" || body.authors !== undefined) return never(policy, NEVER_REASON);
      const crewId = input.params.id!;
      const taskId = await lookups.crewOutsideTask(crewId, ids[0]);
      if (taskId === null) return gone(policy);
      return base(policy, { class: "consent", stepUp: "signed", taskId, target: { kind: "crew-outside", taskId, crewId, outsideId: ids[0] } });
    }

    // ── actions ──────────────────────────────────────────────────────────────────────────────────────────────────
    case "POST /tasks/:id/switch-account":
      return base(policy, { class: "action", stepUp: "none", level: raise(policy.level, "operate"), taskId: input.params.id });
  }

  // A remote GET that no rule names is a read. Anything that writes and has no rule is refused rather than guessed.
  if (input.method === "GET") return base(policy, { class: "read", stepUp: "none", taskId: input.params.id });
  return never(policy, "no class rule for this route");
}

async function classifyCardAnswer(input: ClassifyInput, body: Record<string, unknown>, policy: RemotePolicy, lookups: ClassifyLookups): Promise<Classified> {
  const card = await lookups.tmuxPrompt(input.params.id!);
  if (!card) return gone(policy);
  const given = ["key", "reject", "enter", "code"].filter((k) => body[k] !== undefined);
  if (given.length !== 1) return never(policy, "exactly one answer");
  // An Enter-only or code answer no longer exists on the host (the route refuses both): a phone never sends one.
  if (body.enter !== undefined || body.code !== undefined) return never(policy, NEVER_REASON);
  const target = (kind: "tmux-card"): ContentTarget => ({ kind, taskId: card.taskId, promptId: input.params.id! });

  if (body.reject !== undefined) return remove(policy, card.taskId);
  const key = String(body.key);
  const choice = card.choices.find((c) => c.key === key);
  if (!choice) return never(policy, "unknown row");
  // The "Trust" and "Don't trust" rows are a phone's signed answer ONLY on the trust card Agetor registered (7.3): a card whose text merely
  // reads like it (an agent's form or plan echoing the title and a path) is refused, whatever row is named.
  if (isClaudeTrustCard(card.paneText) && card.trustCard !== true) return never(policy, NEVER_REASON);
  const cls = classifyTmuxChoice(card.paneText, choice);
  switch (cls) {
    case "once":
      return base(policy, { class: "consent", stepUp: "signed", taskId: card.taskId, target: target("tmux-card") });
    case "reject":
      return remove(policy, card.taskId);
    case "plan-auto":
      // D9: row 1 switches the task to auto mode, so it is operate-level, signed over the plan, and unlock-gated too.
      return base(policy, {
        class: "consent", stepUp: "signed", alsoUnlock: "always", level: raise(policy.level, "operate"), taskId: card.taskId,
        target: { kind: "claude-plan", taskId: card.taskId, promptId: input.params.id!, row: "auto" },
      });
    case "plan-manual":
      return base(policy, {
        class: "consent", stepUp: "signed", taskId: card.taskId,
        target: { kind: "claude-plan", taskId: card.taskId, promptId: input.params.id!, row: "manual" },
      });
    case "plan-revise":
      return base(policy, { class: "content", stepUp: "unlock", taskId: card.taskId });
    default:
      // always, unknown: fail closed.
      return never(policy, NEVER_REASON);
  }
}

async function classifyFxPermission(card: NonNullable<Awaited<ReturnType<ClassifyLookups["fxPermission"]>>>, optionId: string): Promise<"once" | "always" | "reject" | "unknown"> {
  const opt = card.options.find((o) => o.optionId === optionId);
  if (!opt) return "unknown";
  const k = (opt.kind ?? opt.optionId).toLowerCase();
  if (k === "allow_once" || k === "once") return "once";
  if (k === "allow_always" || k === "always") return "always";
  if (k === "reject_once" || k === "reject") return "reject";
  return "unknown";
}

async function classifyFxAnswer(input: ClassifyInput, body: Record<string, unknown>, policy: RemotePolicy, lookups: ClassifyLookups): Promise<Classified> {
  const card = await lookups.fxPermission(input.params.id!);
  if (!card) return gone(policy);
  // `cancel` is reserved for the internal Stop/delete sweep: not a phone's call.
  if (body.cancel !== undefined) return never(policy, NEVER_REASON);
  if (typeof body.optionId !== "string") return never(policy, "no option");
  const cls = await classifyFxPermission(card, body.optionId);
  switch (cls) {
    case "once":
      if (body.message !== undefined) return never(policy, "a reason goes with a reject");
      return base(policy, { class: "consent", stepUp: "signed", taskId: card.taskId, target: { kind: "fx-permission", taskId: card.taskId, permissionId: input.params.id! } });
    case "reject":
      // D10: a bare reject removes; a reject with words is content and needs the unlock window on an autonomous task.
      return nonEmpty(body.message) ? base(policy, { class: "content", stepUp: "unlock", taskId: card.taskId }) : remove(policy, card.taskId);
    default:
      return never(policy, NEVER_REASON);
  }
}
