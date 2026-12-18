import { expect, test } from "bun:test";
import {
  CORE_STEP_IDS,
  deriveOnboardingSteps,
  harnessReadiness,
  nextOnboardingStep,
  ONBOARDING_DISMISSED_PREF,
  ONBOARDING_STEP_IDS,
  type OnboardingStep,
  type OnboardingStepId,
  resolveOnboardingVisibility,
  sortHarnessStatuses,
} from "./onboarding.ts";
import type { ColumnId, HarnessStatus } from "../../shared/types.ts";

function status(overrides: Partial<HarnessStatus> = {}): HarnessStatus {
  return {
    harnessId: "claude-code",
    kind: "claude-code",
    bin: "claude",
    available: false,
    path: null,
    version: null,
    reason: null,
    installHint: null,
    loggedIn: null,
    authHelp: null,
    ...overrides,
  } as HarnessStatus;
}

type DeriveInput = Parameters<typeof deriveOnboardingSteps>[0];

function derive(overrides: Partial<DeriveInput> = {}): Record<OnboardingStepId, boolean> {
  const steps = deriveOnboardingSteps({
    statuses: [],
    enabledHarnessIds: null,
    projectCount: 0,
    tasks: [],
    agentCount: 0,
    pipelineCount: 0,
    ...overrides,
  });
  return Object.fromEntries(steps.map((s) => [s.id, s.done])) as Record<OnboardingStepId, boolean>;
}

function steps(done: Partial<Record<OnboardingStepId, boolean>>): OnboardingStep[] {
  return ONBOARDING_STEP_IDS.map((id) => ({ id, done: done[id] ?? false }));
}

const ALL_DONE = steps(Object.fromEntries(ONBOARDING_STEP_IDS.map((id) => [id, true])));
const CORE_DONE = steps({ harness: true, project: true, task: true, run: true });

test("ONBOARDING_DISMISSED_PREF is the pinned preference key", () => {
  expect(ONBOARDING_DISMISSED_PREF).toBe("onboardingDismissed");
});

// --- deriveOnboardingSteps ---------------------------------------------------

test("returns every step in the fixed order: harness, project, agent, task, run, pipeline", () => {
  const out = deriveOnboardingSteps({
    statuses: [],
    enabledHarnessIds: null,
    projectCount: 3,
    tasks: [{ column: "done" }],
    agentCount: 1,
    pipelineCount: 1,
  });
  expect(out.map((s) => s.id)).toEqual(["harness", "project", "agent", "task", "run", "pipeline"]);
});

test("the core steps are harness, project, task and run", () => {
  expect([...CORE_STEP_IDS].sort()).toEqual(["harness", "project", "run", "task"]);
});

test("harness step: not done with no statuses or none available", () => {
  expect(derive().harness).toBe(false);
  expect(derive({ statuses: [status({ available: false })] }).harness).toBe(false);
});

test("harness step: done when an available one is enabled (or rows not loaded yet)", () => {
  expect(derive({ statuses: [status({ available: true })] }).harness).toBe(true);
  expect(
    derive({ statuses: [status({ available: true })], enabledHarnessIds: new Set(["claude-code"]) }).harness,
  ).toBe(true);
});

test("harness step: an available but disabled harness doesn't count", () => {
  expect(derive({ statuses: [status({ available: true })], enabledHarnessIds: new Set() }).harness).toBe(false);
});

test("harness step: a logged-out harness doesn't count; unknown login (null) does", () => {
  expect(derive({ statuses: [status({ available: true, loggedIn: false })] }).harness).toBe(false);
  expect(derive({ statuses: [status({ available: true, loggedIn: true })] }).harness).toBe(true);
  expect(derive({ statuses: [status({ available: true, loggedIn: null })] }).harness).toBe(true);
});

test("harness step: any one ready harness among several is enough", () => {
  expect(
    derive({
      statuses: [
        status({ harnessId: "codex", kind: "codex", available: true, loggedIn: false }),
        status({ harnessId: "cursor", kind: "cursor", available: false }),
        status({ harnessId: "claude-code", available: true }),
      ],
    }).harness,
  ).toBe(true);
});

test("project, agent and pipeline steps follow their counts", () => {
  expect(derive().project).toBe(false);
  expect(derive({ projectCount: 1 }).project).toBe(true);
  expect(derive().agent).toBe(false);
  expect(derive({ agentCount: 2 }).agent).toBe(true);
  expect(derive().pipeline).toBe(false);
  expect(derive({ pipelineCount: 1 }).pipeline).toBe(true);
});

test("task step is done once any task exists, whatever its column", () => {
  expect(derive().task).toBe(false);
  expect(derive({ tasks: [{ column: "backlog" }] }).task).toBe(true);
});

test("run step is done once a task is running, in review or done; backlog, ready and blocked don't count", () => {
  const notRun: ColumnId[] = ["backlog", "ready", "blocked"];
  for (const column of notRun) expect(derive({ tasks: [{ column }] }).run).toBe(false);
  const ran: ColumnId[] = ["running", "review", "done"];
  for (const column of ran) expect(derive({ tasks: [{ column: "backlog" }, { column }] }).run).toBe(true);
});

test("nextOnboardingStep is the first step not done, or null", () => {
  expect(nextOnboardingStep(steps({}))).toBe("harness");
  expect(nextOnboardingStep(steps({ harness: true, project: true }))).toBe("agent");
  expect(nextOnboardingStep(CORE_DONE)).toBe("agent");
  expect(nextOnboardingStep(ALL_DONE)).toBeNull();
});

// --- harnessReadiness / sortHarnessStatuses ------------------------------------

test("harnessReadiness: missing, off, signin, ready", () => {
  const enabled = new Set(["claude-code"]);
  expect(harnessReadiness(status({ available: false }), enabled)).toBe("missing");
  expect(harnessReadiness(status({ available: true, harnessId: "codex" }), enabled)).toBe("off");
  expect(harnessReadiness(status({ available: true, loggedIn: false }), enabled)).toBe("signin");
  expect(harnessReadiness(status({ available: true }), enabled)).toBe("ready");
  // Rows not loaded: the enabled check is skipped.
  expect(harnessReadiness(status({ available: true, harnessId: "codex" }), null)).toBe("ready");
});

test("sortHarnessStatuses: ready, then sign-in, then off, then missing; stable within a group", () => {
  const enabled = new Set(["a", "b", "c", "e"]);
  const list = [
    status({ harnessId: "m1", available: false }),
    status({ harnessId: "a", available: true, loggedIn: false }),
    status({ harnessId: "d", available: true }),
    status({ harnessId: "b", available: true }),
    status({ harnessId: "m2", available: false }),
    status({ harnessId: "c", available: true }),
  ];
  expect(sortHarnessStatuses(list, enabled).map((s) => s.harnessId)).toEqual(["b", "c", "a", "d", "m1", "m2"]);
});

// --- resolveOnboardingVisibility ----------------------------------------------

function visibility(overrides: Partial<Parameters<typeof resolveOnboardingVisibility>[0]> = {}) {
  return resolveOnboardingVisibility({
    dismissedPref: undefined,
    loaded: true,
    steps: steps({}),
    taskCount: 0,
    welcomeAcknowledged: false,
    ...overrides,
  });
}

test("nothing shows while not loaded", () => {
  for (const dismissedPref of [undefined, "true", "false"]) {
    expect(visibility({ loaded: false, dismissedPref, steps: ALL_DONE })).toEqual({
      showWelcome: false,
      showChecklist: false,
      autoDismiss: false,
      complete: false,
    });
  }
});

test("fresh user: welcome tour and guide", () => {
  const v = visibility();
  expect(v.showWelcome).toBe(true);
  expect(v.showChecklist).toBe(true);
  expect(v.autoDismiss).toBe(false);
});

test("an acknowledged tour or an existing task hides only the welcome", () => {
  expect(visibility({ welcomeAcknowledged: true })).toMatchObject({ showWelcome: false, showChecklist: true });
  expect(visibility({ taskCount: 2, steps: steps({ task: true }) })).toMatchObject({
    showWelcome: false,
    showChecklist: true,
  });
});

test("dismissed ('true') hides everything and never auto-dismisses", () => {
  expect(visibility({ dismissedPref: "true" })).toMatchObject({ showWelcome: false, showChecklist: false, autoDismiss: false });
  expect(visibility({ dismissedPref: "true", steps: ALL_DONE })).toMatchObject({ showChecklist: false, autoDismiss: false });
});

test("in progress ('false') shows the guide but never the welcome, even with zero tasks", () => {
  expect(visibility({ dismissedPref: "false" })).toMatchObject({ showWelcome: false, showChecklist: true, autoDismiss: false });
});

test("in progress stays visible once every step is done, flagged complete", () => {
  expect(visibility({ dismissedPref: "false", steps: ALL_DONE, taskCount: 1 })).toMatchObject({
    showChecklist: true,
    complete: true,
    autoDismiss: false,
  });
});

test("in progress with only the core steps done keeps the guide up (agent and pipeline left)", () => {
  expect(visibility({ dismissedPref: "false", steps: CORE_DONE, taskCount: 1 })).toMatchObject({
    showChecklist: true,
    complete: false,
  });
});

test("existing user: pref unset and the core steps done auto-dismisses, even without agents or pipelines", () => {
  expect(visibility({ steps: CORE_DONE, taskCount: 1 })).toMatchObject({
    showWelcome: false,
    showChecklist: false,
    autoDismiss: true,
  });
});

test("auto-dismiss needs the pref unset, not 'false'", () => {
  expect(visibility({ dismissedPref: "false", steps: CORE_DONE }).autoDismiss).toBe(false);
});

test("pref unset with a core step missing shows the guide", () => {
  expect(visibility({ steps: steps({ harness: true, project: true, task: true, agent: true, pipeline: true }), taskCount: 1 }))
    .toMatchObject({ showChecklist: true, autoDismiss: false });
});
