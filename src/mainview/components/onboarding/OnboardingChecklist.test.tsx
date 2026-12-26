import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AGENT_STARTERS, LOGIN_COMMAND, OnboardingChecklist } from "./OnboardingChecklist.tsx";
import { WelcomeDialog } from "./WelcomeDialog.tsx";
import { ONBOARDING_STEP_IDS, type OnboardingStepId } from "../../lib/onboarding.ts";
import type { HarnessStatus } from "../../../shared/types.ts";

const noop = () => {};

function steps(done: Partial<Record<OnboardingStepId, boolean>>) {
  return ONBOARDING_STEP_IDS.map((id) => ({ id, done: done[id] ?? false }));
}

function status(overrides: Partial<HarnessStatus>): HarnessStatus {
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

function render(over: Partial<Parameters<typeof OnboardingChecklist>[0]> = {}) {
  return renderToStaticMarkup(
    <OnboardingChecklist
      steps={steps({})}
      complete={false}
      statuses={[]}
      harnessRows={null}
      crews={[]}
      agentNames={[]}
      compact={false}
      onOpenSettingsHarnesses={noop}
      onOpenSettingsAgents={noop}
      onNewProject={() => {}}
      onWriteToLead={null}
      onFocusNewTask={noop}
      onOpenTerminal={noop}
      onCheckHarnesses={noop}
      onCreateAgent={noop}
      onNewPipeline={noop}
      onOpenPipelines={noop}
      onOpenGit={noop}
      onTakeTour={noop}
      onDismiss={noop}
      {...over}
    />,
  );
}

describe("OnboardingChecklist (setup guide)", () => {
  test("Rovo sign-in uses the standalone CLI", () => {
    expect(LOGIN_COMMAND.rovo).toBe("rovo login");
  });

  test("Rovo installation instructions open as a link, never as a shell command", () => {
    const installHint = "https://community.atlassian.com/rovo";
    const html = render({
      statuses: [status({ harnessId: "rovo", kind: "rovo", available: false, installHint })],
    });
    expect(html).toContain(`href="${installHint}"`);
    expect(html).toContain("Installation instructions");
  });

  test("the full guide lists every step under its group and opens on the first one not done", () => {
    const html = render({ steps: steps({ harness: true }) });
    for (const id of ONBOARDING_STEP_IDS) expect(html).toContain(`data-testid="onboarding-step-${id}"`);
    expect(html).toContain("Set up");
    expect(html).toContain("Learn the workflow");
    expect(html).toContain("Go further");
    expect(html).toContain('data-testid="onboarding-detail-project"');
    expect(html).toContain("Create your first project…");
    expect(html).toContain("1 of 6 done");
  });

  test("the harness step lists a signed-out harness with its login command, and a missing one with its install hint", () => {
    const html = render({
      statuses: [
        status({ harnessId: "codex", kind: "codex", available: true, loggedIn: false }),
        status({ harnessId: "claude-code", available: false, installHint: "npm i -g @anthropic-ai/claude-code" }),
      ],
    });
    expect(html).toContain('data-testid="onboarding-detail-harness"');
    expect(html).toContain("codex login");
    expect(html).toContain("Sign in needed");
    // Collapsed behind "1 more you can install" while another harness is present.
    expect(html).toContain("1 more you can install");
    expect(html).not.toContain("npm i -g @anthropic-ai/claude-code");
  });

  test("with nothing installed, the install commands show straight away", () => {
    const html = render({
      statuses: [status({ available: false, installHint: "npm i -g @anthropic-ai/claude-code" })],
    });
    expect(html).toContain("npm i -g @anthropic-ai/claude-code");
    expect(html).toContain("Not installed");
  });

  test("the task step leads to the orchestrator, and only to New task while there is none to write to", () => {
    const at = { steps: steps({ harness: true, project: true }) };
    const html = render({ ...at, onWriteToLead: noop });
    expect(html).toContain('data-testid="onboarding-detail-task"');
    expect(html).toContain("Write to the orchestrator</button>");
    expect(html).toContain("New task</button>");
    const without = render({ ...at, onWriteToLead: null });
    expect(without).not.toContain("Write to the orchestrator</button>");
    expect(without).toContain("New task</button>");
  });

  test("the agent step offers every starter", () => {
    const html = render({ steps: steps({ harness: true, project: true, task: true, run: true }) });
    expect(html).toContain('data-testid="onboarding-detail-agent"');
    for (const s of AGENT_STARTERS) expect(html).toContain(`onboarding-agent-starter-${s.name.toLowerCase()}`);
    expect(html).toContain("Recommended");
  });

  test("the pipeline step asks for an agent first when there is none", () => {
    const html = render({ steps: steps({ harness: true, project: true, agent: false, task: true, run: true }) });
    // First not done is the agent step; the pipeline hint shows on its own detail.
    expect(html).toContain('data-testid="onboarding-detail-agent"');
    const pipeline = render({ steps: steps({ harness: true, project: true, agent: true, task: true, run: true }) });
    expect(pipeline).toContain('data-testid="onboarding-detail-pipeline"');
    expect(pipeline).not.toContain("Pipelines are built from agents");
  });

  test("every step done shows the completion state with a Finish button", () => {
    const html = render({ steps: steps(Object.fromEntries(ONBOARDING_STEP_IDS.map((id) => [id, true]))), complete: true });
    expect(html).toContain('data-testid="onboarding-complete"');
    expect(html).toContain("You&#x27;re all set");
    expect(html).toContain("Finish");
    expect(html).toContain("Git workspace");
  });

  test("the compact strip shows progress and the next step, not the details", () => {
    const html = render({ compact: true, steps: steps({ harness: true, project: true, task: true }) });
    expect(html).toContain('data-compact="true"');
    expect(html).toContain("3 of 6");
    expect(html).toContain("Watch it and review");
    expect(html).toContain("Continue setup");
    expect(html).not.toContain("onboarding-detail-");
  });
});

describe("WelcomeDialog (tour)", () => {
  test("a first run opens on the welcome slide with Skip and Next", () => {
    const html = renderToStaticMarkup(<WelcomeDialog open onAcknowledge={noop} onSkip={noop} />);
    expect(html).toContain('data-slide="welcome"');
    expect(html).toContain("Skip — I know my way around");
    expect(html).toContain("Next");
    expect(html).toContain("1 of 4");
  });

  test("a replay offers no Skip", () => {
    const html = renderToStaticMarkup(<WelcomeDialog open variant="replay" onAcknowledge={noop} onSkip={noop} />);
    expect(html).not.toContain("Skip — I know my way around");
  });
});
