# Onboarding

> First-run onboarding: the welcome tour and the setup guide. Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map). Design history: `docs/plans/onboarding-first-run.md` (the first version, a welcome dialog and a four-step checklist).

Onboarding is webview-only: no route, no migration. It reads state the app already loads (harness statuses and rows, the projects of [crews.md](crews.md), tasks with archived ones, agent profiles, pipelines) and one string preference.

## The pieces

- **Welcome tour** (`components/onboarding/WelcomeDialog.tsx`): four slides in one dialog. *Welcome* (what Agetor is: one orchestrator to talk to, many agents in their own worktrees, live runs, shipping from here), *Six ideas to know* (harness, project, orchestrator, task, agent, pipeline), *Your tasks* (the statuses a task moves through, drawn: Backlog, Running, Review, Done) and *Let's get you set up* (the steps ahead, with the harnesses already found marked ready). Next, Back, the dots and the Left/Right arrow keys move between slides. The first run offers **Skip — I know my way around**; the last slide's **Get started** (or Escape) starts the guide. The guide's **Take the tour** opens it again with no Skip, ending on **Back to the guide**.
- **Setup guide** (`components/onboarding/OnboardingChecklist.tsx`): six steps under three headings, in this order:

  | Group | Step | Done when | Actions |
  |---|---|---|---|
  | Set up | Connect a coding agent (`harness`) | an enabled harness is available and not logged out | per-harness rows sorted ready → sign in → off → not installed, with the login or install command (Copy, Open Terminal), Turn on…, Check again (asks `GET /harnesses?fresh=1`, which re-probes sign-in past the cache; fresh requests run one sweep at a time, and one arriving mid-sweep gets the next sweep), Manage harnesses… |
  | Set up | Create your first project (`project`) | a [project](crews.md) exists, [Earlier tasks](crews.md#earlier-tasks) of a 1.x user included | Create your first project… (the New project dialog, whose Select repos and folders also clones) |
  | Learn the workflow | Say what you want done (`task`) | a task exists; the hidden one of an orchestrator does not count | Write to the orchestrator (the project's chat with the keyboard in its message box; the guide folds up; left out while the open project has its orchestrator off), New task (focuses Title) |
  | Learn the workflow | Watch it and review (`run`) | a task is running, in review or done (Blocked does not count: a task can be put there without running) | the card's path and the task panel's tabs, explained |
  | Go further | Create an agent (`agent`, Recommended) | an agent profile exists | three starters (Implementer, Reviewer, Planner) or Start from scratch, each opening the New agent dialog |
  | Go further | Build a pipeline (`pipeline`, Optional) | a pipeline exists | Build a pipeline (the editor, new), Open pipelines; asks for an agent first when there is none |

  With no tasks and no project open, the full guide (a step rail and the selected step's detail) fills the middle of the window. Otherwise it is a strip above the project (progress, a dot per step, the next step) that **Continue setup** expands in place. The guide opens on the first step not done; any step can be picked from the rail, and a done or optional step offers **Next** / **Skip for now**. When every step is done it shows **You're all set** with pointers to the Git workspace, account stacks and pipelines, and **Finish**.
- **Agent starters** (`AGENT_STARTERS`): a name and instructions handed to `AgentProfileFormDialog`'s `starter` prop. Nothing is saved until the user presses Save in that form, where every field can be changed. The instructions never name the product.

## State

`lib/onboarding.ts` is pure and unit-tested (`onboarding.test.ts`); the components only render and wire events.

- `deriveOnboardingSteps` returns every step in `ONBOARDING_STEP_IDS` order. `CORE_STEP_IDS` (harness, project, task, run) are what a working setup needs; agent and pipeline teach features and never hold the auto-dismiss back.
- The preference `onboardingDismissed`:
  - absent: never evaluated. A fresh user with no tasks gets the tour; an existing user whose core steps are all done is auto-dismissed (`autoDismiss`, written once by `App.tsx`).
  - `"false"`: in progress. Written by **Get started** and by Settings → General → **Show getting started guide**. The guide stays up, including its completion state, until the user finishes or hides it.
  - `"true"`: dismissed, by Skip, the guide's ×, **Dismiss — I know my way around**, **Finish**, or the auto-dismiss.
- `resolveOnboardingVisibility` shows nothing until prefs, tasks (with archived ones), harnesses and projects have all loaded, so the guide never flashes for an existing user.
- Agents and pipelines are not polled. While the guide shows, `App.tsx` re-reads both when the window regains focus, so one made from the CLI checks its step off; the in-app editors refresh their caches themselves.

## Tests

- `src/mainview/lib/onboarding.test.ts`: the derivation, harness readiness and sorting, every visibility rule.
- `src/mainview/components/onboarding/OnboardingChecklist.test.tsx`: the guide's layouts, step details, completion state and the tour (static render).
- `e2e/onboarding.spec.ts`: fresh backend, the tour, Skip, the full walk through every step including a starter agent and Finish, replay from Settings, and the existing-user guard.
- `e2e/onboarding-shots.spec.ts`: an opt-in screenshot tour (`AGETOR_ONBOARDING_SHOTS_DIR`).
