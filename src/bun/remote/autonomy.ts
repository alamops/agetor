/**
 * Which tasks run WITHOUT asking (docs/specs/remote-readiness-spec.md "Signed decisions and the unlock window").
 *
 * Content a phone sends into a task that acts without asking (a follow-up, an answer, a draft, an edited plan) reaches an agent that will
 * simply do it, so it needs the unlock window: a recent biometric. A task that asks before acting needs only the session. The table
 * below is pinned per harness kind and mode; a test walks `AGENT_OPTIONS` and fails on any mode with no explicit entry.
 *
 * FAIL CLOSED: an unknown harness kind, or a mode this table does not name, counts as running without asking.
 */
import { AGENT_OPTIONS, defaultModeFor, defaultModeForHarness, type Harness } from "../../shared/types.ts";

/** `true` = the mode runs tool calls (or at least edits) without a per-call approval. */
export const AUTONOMY: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  "claude-code": { auto: true, bypass: true, acceptEdits: true, plan: false, ask: false },
  codex: { auto: true, ask: false },
  cursor: { auto: true, plan: false, ask: false },
  gemini: { auto: true, ask: false },
  fx: { yolo: true, auto: true, ask: false },
  // Antigravity (docs/architecture/harness-antigravity.md), all five modes on every sign-in class: "auto" is agy's own auto mode (the
  // default of a Google-account harness); "ask" is accept-edits, so edits go through without approval; "askAll" is agy's default mode,
  // which asks for everything; "plan" is agy's plan mode; "yolo" is --dangerously-skip-permissions (the default of an API-key or
  // Enterprise harness).
  antigravity: { auto: true, ask: true, askAll: false, plan: false, yolo: true },
  opencode: { auto: true, ask: false, plan: false },
  copilot: { auto: true, plan: false, ask: false },
  // Rovo can run tools allowed by its own policy without sending an ACP request.
  rovo: { ask: true },
};

export interface AutonomyTask {
  agent: string;
  mode: string | null | undefined;
}

/**
 * The effective mode of a task: its own, or the default it would run in. With the task's harness row that is the harness's default
 * (antigravity's follows its sign-in class); without one it is the kind's, and an unknown kind has none (null).
 */
export function effectiveMode(task: AutonomyTask, harness?: Pick<Harness, "kind" | "home" | "env"> | null): string | null {
  if (task.mode) return task.mode;
  if (harness) return defaultModeForHarness(harness);
  // An own-property test: a harness id with no row arrives here as the kind, and it may spell a prototype key.
  if (!Object.prototype.hasOwnProperty.call(AGENT_OPTIONS, task.agent)) return null;
  return defaultModeFor(task.agent as keyof typeof AGENT_OPTIONS);
}

/** Whether content sent into this task is acted on without asking. Unknown kinds and modes: true. */
export function runsWithoutAsking(task: AutonomyTask): boolean {
  const mode = effectiveMode(task);
  if (mode === null) return true;
  const table = Object.prototype.hasOwnProperty.call(AUTONOMY, task.agent) ? AUTONOMY[task.agent] : undefined;
  if (!table || !Object.prototype.hasOwnProperty.call(table, mode)) return true;
  return table[mode] === true;
}
