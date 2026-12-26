import type { ColumnId, HarnessStatus, Task } from "../../shared/types.ts";

/**
 * Preference key (see `preferences` table / `GET|PUT /preferences/:key`)
 * that persists the onboarding state. Server-side, cross-session, no
 * migration needed (string KV):
 *
 * - absent: never evaluated. A fresh user sees the welcome tour; an existing
 *   user whose setup is already complete is auto-dismissed.
 * - `"false"`: onboarding is in progress. Written when the user starts the
 *   tour ("Get started") and by Settings' "Show getting started guide". The
 *   setup guide stays up until the user finishes or hides it, including the
 *   "You're all set" state once every step is done.
 * - `"true"`: dismissed (Skip, Hide, Finish, or the auto-dismiss).
 */
export const ONBOARDING_DISMISSED_PREF = "onboardingDismissed";

/** Every step, in the order the guide shows them. */
export const ONBOARDING_STEP_IDS = ["harness", "project", "task", "run", "agent", "pipeline"] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEP_IDS)[number];

/** The steps a working setup needs. An existing user who already has them
 *  all never sees onboarding (auto-dismiss); `agent` and `pipeline` teach
 *  features and don't count. */
export const CORE_STEP_IDS: ReadonlySet<OnboardingStepId> = new Set(["harness", "project", "task", "run"]);

export type OnboardingGroup = "setup" | "workflow" | "further";

/** Which heading of the guide's rail each step sits under. */
export const STEP_GROUP: Record<OnboardingStepId, OnboardingGroup> = {
  harness: "setup",
  project: "setup",
  task: "workflow",
  run: "workflow",
  agent: "further",
  pipeline: "further",
};

export interface OnboardingStep {
  id: OnboardingStepId;
  done: boolean;
}

/** Task columns that count as "the run step is done". Blocked is left out:
 *  a task can be moved there by hand without ever running, and the run step
 *  is one of the core steps the existing-user auto-dismiss reads. */
const RUN_DONE_COLUMNS: ReadonlySet<ColumnId> = new Set(["running", "review", "done"]);

/** Whether one harness can run a task right now. A harness the CLI itself
 *  reports as logged out isn't usable yet; `loggedIn === null` (no probe for
 *  this kind, or it failed) counts as ready, matching the fail-open rule
 *  `HarnessStatus.loggedIn` documents. `enabledHarnessIds === null` means the
 *  harness rows haven't loaded, so the enabled check is skipped. */
export type HarnessReadiness = "ready" | "signin" | "off" | "missing";

export function harnessReadiness(
  status: Pick<HarnessStatus, "available" | "loggedIn" | "harnessId">,
  enabledHarnessIds: Set<string> | null,
): HarnessReadiness {
  if (!status.available) return "missing";
  if (enabledHarnessIds !== null && !enabledHarnessIds.has(status.harnessId)) return "off";
  if (status.loggedIn === false) return "signin";
  return "ready";
}

const READINESS_ORDER: Record<HarnessReadiness, number> = { ready: 0, signin: 1, off: 2, missing: 3 };

/** The guide's harness list order: ready first, then the ones one command
 *  away (sign in), then turned off, then not installed. Stable within a
 *  group, so the server's order is kept. */
export function sortHarnessStatuses<T extends Pick<HarnessStatus, "available" | "loggedIn" | "harnessId">>(
  statuses: T[],
  enabledHarnessIds: Set<string> | null,
): T[] {
  return statuses
    .map((s, i) => ({ s, i, r: READINESS_ORDER[harnessReadiness(s, enabledHarnessIds)] }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.s);
}

/**
 * Pure derivation of the onboarding steps from live app state. Always
 * returns every step in the fixed `ONBOARDING_STEP_IDS` order — callers
 * render them positionally, so the order is load-bearing.
 */
export function deriveOnboardingSteps(input: {
  statuses: HarnessStatus[];
  enabledHarnessIds: Set<string> | null;
  /** Projects of 2.0, Earlier tasks included: a user of 1.x has that one. */
  projectCount: number;
  tasks: Pick<Task, "column">[];
  agentCount: number;
  pipelineCount: number;
}): OnboardingStep[] {
  const { statuses, enabledHarnessIds, projectCount, tasks, agentCount, pipelineCount } = input;
  const done: Record<OnboardingStepId, boolean> = {
    harness: statuses.some((s) => harnessReadiness(s, enabledHarnessIds) === "ready"),
    project: projectCount > 0,
    agent: agentCount > 0,
    task: tasks.length > 0,
    run: tasks.some((task) => RUN_DONE_COLUMNS.has(task.column)),
    pipeline: pipelineCount > 0,
  };
  return ONBOARDING_STEP_IDS.map((id) => ({ id, done: done[id] }));
}

/** The first step not done yet, or `null` when every step is done. */
export function nextOnboardingStep(steps: OnboardingStep[]): OnboardingStepId | null {
  return steps.find((s) => !s.done)?.id ?? null;
}

export interface OnboardingVisibility {
  showWelcome: boolean;
  showChecklist: boolean;
  autoDismiss: boolean;
  /** Every step is done: the guide shows its "You're all set" state. */
  complete: boolean;
}

/**
 * Pure derivation of what onboarding UI (if any) should be visible.
 *
 * Everything is false until `loaded` is true (prefs haven't been fetched
 * yet — don't flash onboarding before we know the real state).
 *
 * `autoDismiss` is the existing-user upgrade path: when the pref has never
 * been set AND every core step already derives as done, the caller writes
 * the pref once, so onboarding never appears for a user who already has a
 * working board. The optional steps (agent, pipeline) don't hold it back.
 * This function only signals it; the write is the caller's.
 *
 * `showWelcome` only appears for a truly fresh user: the pref has never been
 * set, there are no tasks, and the tour hasn't been acknowledged this session.
 *
 * In progress (`"false"`) keeps the guide visible even when every step is
 * done — it then shows its completion state until the user finishes it.
 */
export function resolveOnboardingVisibility(input: {
  dismissedPref: string | undefined;
  loaded: boolean;
  steps: OnboardingStep[];
  taskCount: number;
  welcomeAcknowledged: boolean;
}): OnboardingVisibility {
  const { dismissedPref, loaded, steps, taskCount, welcomeAcknowledged } = input;

  if (!loaded) {
    return { showWelcome: false, showChecklist: false, autoDismiss: false, complete: false };
  }

  const inProgress = dismissedPref === "false";
  const prefUnset = dismissedPref === undefined;
  const coreDone = steps.filter((s) => CORE_STEP_IDS.has(s.id)).every((s) => s.done);
  const complete = steps.every((s) => s.done);

  const autoDismiss = prefUnset && coreDone;
  const showChecklist = inProgress || (prefUnset && !coreDone);
  const showWelcome = showChecklist && prefUnset && taskCount === 0 && !welcomeAcknowledged;

  return { showWelcome, showChecklist, autoDismiss, complete };
}
