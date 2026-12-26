import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderKanban,
  GitPullRequest,
  Layers,
  ListChecks,
  MessagesSquare,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Settings2,
  SquareTerminal,
  StickyNote,
  Terminal,
  Workflow,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentIcon } from "@/components/kanban/AgentIcon";
import { ExternalLink } from "@/components/kanban/md-components";
import { cn } from "@/lib/utils";
import {
  harnessReadiness,
  nextOnboardingStep,
  sortHarnessStatuses,
  STEP_GROUP,
  type HarnessReadiness,
  type OnboardingGroup,
  type OnboardingStep,
  type OnboardingStepId,
} from "@/lib/onboarding";
import type { Crew } from "../../../shared/crew.ts";
import type { AgentKind, Harness, HarnessStatus } from "../../../shared/types.ts";
import type { AgentProfileStarter } from "@/components/kanban/AgentProfileFormDialog";
import { AntigravityTermsLink } from "@/components/settings/AntigravitySignInField";

interface Props {
  steps: OnboardingStep[];
  /** Every step is done: show the "You're all set" state. */
  complete: boolean;
  statuses: HarnessStatus[];
  /** Harness rows (carries `enabled` and labels), or `null` while that fetch
   *  hasn't landed yet — the enabled check is then skipped, not guessed. */
  harnessRows: Harness[] | null;
  crews: Crew[];
  agentNames: string[];
  /** `false` renders the full guide (zero-task state); `true` renders a slim
   *  strip above the project once tasks exist, which expands to the guide. */
  compact: boolean;
  onOpenSettingsHarnesses: () => void;
  onOpenSettingsAgents: () => void;
  onNewProject: () => void;
  /** Goes to the open project's chat; null while its orchestrator is off, or no project is open. */
  onWriteToLead: (() => void) | null;
  onFocusNewTask: (target: "project" | "title") => void;
  /** Best-effort — failures (e.g. the 501 a headless build returns) are the
   *  caller's to surface (toast), not this component's. */
  onOpenTerminal: (harnessId: string) => void;
  /** Re-probes the harnesses ("Check again"). */
  onCheckHarnesses: () => Promise<void> | void;
  onCreateAgent: (starter: AgentProfileStarter | null) => void;
  onNewPipeline: () => void;
  onOpenPipelines: () => void;
  onOpenGit: () => void;
  onTakeTour: () => void;
  onDismiss: () => void;
}

const STEP_LABEL: Record<OnboardingStepId, string> = {
  harness: "Connect a coding agent",
  project: "Create your first project",
  agent: "Create an agent",
  task: "Say what you want done",
  run: "Watch it and review",
  pipeline: "Build a pipeline",
};

const STEP_ICON: Record<OnboardingStepId, ReactNode> = {
  harness: <SquareTerminal className="size-4" />,
  project: <FolderKanban className="size-4" />,
  agent: <Bot className="size-4" />,
  task: <MessagesSquare className="size-4" />,
  run: <Play className="size-4" />,
  pipeline: <Workflow className="size-4" />,
};

const GROUP_LABEL: Record<OnboardingGroup, string> = {
  setup: "Set up",
  workflow: "Learn the workflow",
  further: "Go further",
};

/** Exact login command per harness kind. Gemini is absent: `gemini` on its
 *  own is the CLI itself, signed in through the browser on first run. */
export const LOGIN_COMMAND: Partial<Record<AgentKind, string>> = {
  "claude-code": "claude /login",
  codex: "codex login",
  cursor: "cursor-agent login",
  antigravity: "agy acp --login",
  fx: "fx login",
  opencode: "opencode auth login",
  copilot: "copilot login",
  rovo: "rovo login",
};

/** Starting points for a first agent. The user sees and edits both fields
 *  in the agent form before anything is saved. */
export const AGENT_STARTERS: (AgentProfileStarter & { blurb: string })[] = [
  {
    name: "Implementer",
    blurb: "Builds features and fixes bugs end to end.",
    instructions:
      "You implement changes end to end. Read the relevant code first, keep the change focused on the task, follow the project's existing conventions, and run the tests and linters before you finish. End with a short summary of what you changed and anything left to do.",
  },
  {
    name: "Reviewer",
    blurb: "Reads a branch and reports what to fix.",
    instructions:
      "You review code changes. Read the diff against the base branch and look for bugs, missing tests, security problems and unclear code. Don't edit files. Report each finding with the file, the line and a suggested fix, most important first.",
  },
  {
    name: "Planner",
    blurb: "Turns a request into a step-by-step plan.",
    instructions:
      "You plan before anyone writes code. Explore the codebase, then write a short plan: the goal, the files to change, the steps in order, and the risks. Don't edit files.",
  },
];

const TASK_IDEAS = [
  "Explain how this codebase is organized and where to start reading",
  "Find a failing or missing test and fix it",
  "Add a setup section to the README",
];

function StepBadge({ done, index, active }: { done: boolean; index: number; active?: boolean }) {
  if (done) {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
        <Check className="size-3.5" />
      </span>
    );
  }
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full border text-3xs font-medium",
        active ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground",
      )}
    >
      {index + 1}
    </span>
  );
}

function ProgressBar({ done, total, className }: { done: number; total: number; className?: string }) {
  return (
    <div
      role="progressbar"
      aria-label="Setup progress"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      className={cn("h-1.5 overflow-hidden rounded-full bg-muted", className)}
    >
      <div className="h-full rounded-full bg-primary transition-all duration-500" style={{ width: `${(done / total) * 100}%` }} />
    </div>
  );
}

function CommandLine({ command, action }: { command: string; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <code className="flex min-w-0 flex-1 items-center gap-2 truncate rounded-md border border-border/60 bg-muted/60 px-2 py-1 font-mono text-2xs">
        <span className="select-none text-muted-foreground">$</span>
        <span className="truncate">{command}</span>
      </code>
      <Button
        variant="ghost"
        size="sm"
        className="size-7 shrink-0 p-0"
        title="Copy command"
        aria-label={`Copy ${command}`}
        onClick={() => {
          void Promise.resolve()
            .then(() => navigator.clipboard.writeText(command))
            .then(() => toast.success("Copied"), () => toast.error("Couldn't copy"));
        }}
      >
        <Copy className="size-3.5" />
      </Button>
      {action}
    </div>
  );
}

const READINESS_LABEL: Record<HarnessReadiness, string> = {
  ready: "Ready",
  signin: "Sign in needed",
  off: "Turned off",
  missing: "Not installed",
};

const READINESS_TONE: Record<HarnessReadiness, string> = {
  ready: "bg-success/15 text-success",
  signin: "bg-warning/15 text-warning",
  off: "bg-muted text-muted-foreground",
  missing: "bg-muted text-muted-foreground",
};

function DoneNote({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-xs text-foreground">
      <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function Tip({ children }: { children: ReactNode }) {
  return <p className="text-2xs leading-relaxed text-muted-foreground">{children}</p>;
}

function HarnessDetail({
  statuses,
  harnessRows,
  done,
  onOpenSettingsHarnesses,
  onOpenTerminal,
  onCheckHarnesses,
}: {
  statuses: HarnessStatus[];
  harnessRows: Harness[] | null;
  done: boolean;
  onOpenSettingsHarnesses: () => void;
  onOpenTerminal: (harnessId: string) => void;
  onCheckHarnesses: () => Promise<void> | void;
}) {
  const [checking, setChecking] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  const enabled = harnessRows === null ? null : new Set(harnessRows.filter((h) => h.enabled).map((h) => h.id));
  const rowById = new Map((harnessRows ?? []).map((h) => [h.id, h] as const));
  const sorted = sortHarnessStatuses(statuses, enabled);
  const present = sorted.filter((s) => harnessReadiness(s, enabled) !== "missing");
  const missing = sorted.filter((s) => harnessReadiness(s, enabled) === "missing");
  const readyLabels = present
    .filter((s) => harnessReadiness(s, enabled) === "ready")
    .map((s) => rowById.get(s.harnessId)?.label ?? s.harnessId);
  // Nothing installed at all: the install commands are the whole step.
  const missingOpen = showMissing || present.length === 0;

  const row = (s: HarnessStatus) => {
    const readiness = harnessReadiness(s, enabled);
    const label = rowById.get(s.harnessId)?.label ?? s.harnessId;
    return (
      <li key={s.harnessId} data-testid="onboarding-harness-row" data-readiness={readiness} className="space-y-1.5 px-3 py-2">
        <div className="flex items-center gap-2 text-xs">
          <AgentIcon kind={s.kind} className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {label}
            {s.version && readiness !== "missing" && <span className="font-normal text-muted-foreground"> · {s.version}</span>}
          </span>
          {readiness === "off" && (
            <Button variant="outline" size="sm" className="h-6 px-2 text-2xs" onClick={onOpenSettingsHarnesses}>
              Turn on…
            </Button>
          )}
          <span className={cn("rounded-full px-2 py-0.5 text-3xs font-medium", READINESS_TONE[readiness])}>
            {READINESS_LABEL[readiness]}
          </span>
        </div>
        {readiness === "signin" && (
          <div className="space-y-1 pl-6">
            {LOGIN_COMMAND[s.kind] ? (
              <CommandLine
                command={LOGIN_COMMAND[s.kind]!}
                action={
                  <Button variant="outline" size="sm" className="h-7 shrink-0 px-2 text-2xs" onClick={() => onOpenTerminal(s.harnessId)}>
                    <Terminal className="size-3.5" />
                    Open Terminal
                  </Button>
                }
              />
            ) : (
              <Tip>Run it once in a terminal and follow the sign-in.</Tip>
            )}
            {s.kind === "fx" && <Tip>Or `fx login codex` / `fx login grok` for a subscription provider.</Tip>}
            {s.authHelp && <Tip>{s.authHelp}</Tip>}
          </div>
        )}
        {readiness === "missing" && s.installHint && (
          <div className="pl-6">
            {s.installHint.startsWith("https://") ? (
              <ExternalLink href={s.installHint}>Installation instructions</ExternalLink>
            ) : (
              <CommandLine command={s.installHint} />
            )}
          </div>
        )}
        {readiness === "ready" && s.loggedIn === null && s.authHelp && (
          <div className="space-y-1 pl-6">
            <Tip>{s.authHelp}</Tip>
            <Button variant="outline" size="sm" className="h-7 px-2 text-2xs" onClick={() => onOpenTerminal(s.harnessId)}>
              <Terminal className="size-3.5" />
              Open Terminal
            </Button>
          </div>
        )}
        {readiness === "ready" && s.kind === "antigravity" && (
          <p className="pl-6 text-2xs">
            <AntigravityTermsLink />
          </p>
        )}
        {s.notices?.map((notice) => (
          <p key={notice} data-testid="harness-status-notice" className="pl-6 text-2xs text-muted-foreground">
            {notice}
          </p>
        ))}
      </li>
    );
  };

  return (
    <div className="space-y-3">
      {done && (
        <DoneNote>
          <span className="font-medium">{readyLabels.join(", ") || "A harness"}</span> {readyLabels.length > 1 ? "are" : "is"} ready to
          run tasks.
        </DoneNote>
      )}
      {present.length > 0 && <ul className="divide-y divide-border/60 rounded-lg border border-border/70">{present.map(row)}</ul>}
      {missing.length > 0 && (
        <div className="space-y-1.5">
          {present.length > 0 && (
            <button
              type="button"
              onClick={() => setShowMissing((v) => !v)}
              className="flex items-center gap-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
              aria-expanded={missingOpen}
            >
              {missingOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              {missing.length} more you can install
            </button>
          )}
          {missingOpen && <ul className="divide-y divide-border/60 rounded-lg border border-border/70">{missing.map(row)}</ul>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={checking}
          onClick={() => {
            setChecking(true);
            void Promise.resolve(onCheckHarnesses()).finally(() => setChecking(false));
          }}
        >
          <RefreshCw className={cn("size-3.5", checking && "animate-spin")} />
          Check again
        </Button>
        <Button variant="ghost" size="sm" onClick={onOpenSettingsHarnesses}>
          <Settings2 className="size-3.5" />
          Manage harnesses…
        </Button>
      </div>
      <Tip>
        Have more than one account, like a work and a personal Claude subscription? Add each one in Settings → Harnesses and
        stack them: when one hits its usage limit, Agetor carries on with the next.
      </Tip>
    </div>
  );
}

function ProjectDetail({ crews, done, onNewProject }: { crews: Crew[]; done: boolean; onNewProject: () => void }) {
  return (
    <div className="space-y-3">
      {done && (
        <DoneNote>
          <ul className="space-y-0.5">
            {crews.slice(0, 4).map((c) => (
              <li key={c.id} className="flex min-w-0 items-baseline gap-2">
                <span className="font-medium">{c.name}</span>
                <span className="truncate text-2xs text-muted-foreground">{c.folders.map((f) => f.path).join(", ") || "no folders yet"}</span>
              </li>
            ))}
            {crews.length > 4 && <li className="text-2xs text-muted-foreground">and {crews.length - 4} more</li>}
          </ul>
        </DoneNote>
      )}
      <ul className="space-y-1.5 text-xs text-muted-foreground">
        <li className="flex gap-2">
          <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
          Give it a name and the repositories it is about, one or several. A folder without Git works too.
        </li>
        <li className="flex gap-2">
          <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
          Each task gets its own worktree and branch, so your checkout stays untouched while agents work.
        </li>
        <li className="flex gap-2">
          <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
          No local copy yet? Clone a repository from GitHub, GitLab or Bitbucket where you pick the folders.
        </li>
      </ul>
      <Button size="sm" variant={done ? "outline" : "default"} onClick={onNewProject}>
        {done ? <Plus className="size-3.5" /> : <FolderKanban className="size-3.5" />}
        {done ? "Create another project…" : "Create your first project…"}
      </Button>
      <Tip>Pipelines, Agents and skills can be attached any time later, in the project's Setup.</Tip>
    </div>
  );
}

function AgentDetail({
  agentNames,
  done,
  onCreateAgent,
  onOpenSettingsAgents,
}: {
  agentNames: string[];
  done: boolean;
  onCreateAgent: Props["onCreateAgent"];
  onOpenSettingsAgents: () => void;
}) {
  return (
    <div className="space-y-3">
      {done && (
        <DoneNote>
          Your agents: <span className="font-medium">{agentNames.slice(0, 5).join(", ")}</span>
          {agentNames.length > 5 ? ` and ${agentNames.length - 5} more` : ""}. Attach them to a project in its Setup, or pick one in New task.
        </DoneNote>
      )}
      <p className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">Start from an idea</p>
      <div className="grid gap-2 sm:grid-cols-3">
        {AGENT_STARTERS.map((starter) => (
          <button
            key={starter.name}
            type="button"
            data-testid={`onboarding-agent-starter-${starter.name.toLowerCase()}`}
            onClick={() => onCreateAgent({ name: starter.name, instructions: starter.instructions })}
            className="group flex flex-col gap-1 rounded-lg border border-border/70 bg-card p-3 text-left transition-colors hover:border-primary/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <Bot className="size-3.5 text-primary" />
              {starter.name}
            </span>
            <span className="text-2xs leading-snug text-muted-foreground">{starter.blurb}</span>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => onCreateAgent(null)}>
          <Plus className="size-3.5" />
          Start from scratch
        </Button>
        {done && (
          <Button size="sm" variant="ghost" onClick={onOpenSettingsAgents}>
            <Settings2 className="size-3.5" />
            Manage agents…
          </Button>
        )}
      </div>
      <Tip>You review the name, harness, model and instructions before anything is saved. Agents can be edited any time in Settings → Agents.</Tip>
    </div>
  );
}

function TaskDetail({ done, onWriteToLead, onFocusNewTask }: {
  done: boolean;
  onWriteToLead: Props["onWriteToLead"];
  onFocusNewTask: Props["onFocusNewTask"];
}) {
  return (
    <div className="space-y-3">
      {done && <DoneNote>Your first task is in the project's tasks.</DoneNote>}
      <ul className="space-y-1.5 text-xs text-muted-foreground">
        {onWriteToLead && (
          <li>
            <span className="font-medium text-foreground">Write to the orchestrator</span>: say what you want done. It splits the
            work into tasks, picks who does each one and starts them.
          </li>
        )}
        <li>
          <span className="font-medium text-foreground">New task</span>: write one yourself, and choose the repositories, the Agent or
          harness and the model.
        </li>
      </ul>
      <div className="space-y-1.5">
        <p className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">Ideas for a start</p>
        <ul className="space-y-1">
          {TASK_IDEAS.map((idea) => (
            <li key={idea} className="rounded-md border border-dashed border-border/70 px-2.5 py-1.5 text-xs text-foreground">
              “{idea}”
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {onWriteToLead && (
          <Button size="sm" variant={done ? "outline" : "default"} onClick={onWriteToLead}>
            <MessagesSquare className="size-3.5" />
            Write to the orchestrator
          </Button>
        )}
        <Button size="sm" variant={done || onWriteToLead ? "outline" : "default"} onClick={() => onFocusNewTask("title")}>
          <StickyNote className="size-3.5" />
          New task
        </Button>
      </div>
      <Tip>Type @ to reference files. The orchestrator can also just answer a question: not everything becomes a task.</Tip>
    </div>
  );
}

const RUN_FLOW: { name: string; dot: string }[] = [
  { name: "Running", dot: "bg-info" },
  { name: "Review", dot: "bg-warning" },
  { name: "Done", dot: "bg-success" },
];

function RunDetail({ done, hasTask }: { done: boolean; hasTask: boolean }) {
  return (
    <div className="space-y-3">
      {done && <DoneNote>Your first run is in Tasks. Open its card any time to pick it back up.</DoneNote>}
      {!hasTask && !done && <Tip>First there has to be a task. The orchestrator makes one, or you do.</Tip>}
      <div className="flex flex-wrap items-center gap-1.5" aria-label="How a card moves">
        {RUN_FLOW.map((c, i) => (
          <span key={c.name} className="flex items-center gap-1.5">
            <span className="flex items-center gap-1.5 rounded-full border border-border/70 bg-card px-2.5 py-1 text-2xs font-medium text-foreground">
              <span className={cn("size-1.5 rounded-full", c.dot)} />
              {c.name}
            </span>
            {i < RUN_FLOW.length - 1 && <ArrowRight className="size-3 text-muted-foreground" />}
          </span>
        ))}
      </div>
      <ul className="space-y-1.5 text-xs text-muted-foreground">
        <li className="flex gap-2">
          <Play className="mt-0.5 size-3.5 shrink-0" />
          <span>A task the orchestrator makes starts by itself. One of yours starts when you press <span className="text-foreground">Run</span>. The agent's work streams live.</span>
        </li>
        <li className="flex gap-2">
          <ListChecks className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Click the card to open its panel: <span className="text-foreground">Conversation</span>,{" "}
            <span className="text-foreground">Changes</span>, <span className="text-foreground">Terminal</span> and{" "}
            <span className="text-foreground">Runs</span>. Send follow-ups from the box at the bottom.
          </span>
        </li>
        <li className="flex gap-2">
          <Layers className="mt-0.5 size-3.5 shrink-0" />
          <span>When the agent asks a question or wants a plan approved, the card shows <span className="text-foreground">Waiting for you</span>.</span>
        </li>
        <li className="flex gap-2">
          <GitPullRequest className="mt-0.5 size-3.5 shrink-0" />
          <span>In Review, check the diff, then open a pull request or mark it Done. The orchestrator tells you how each task went.</span>
        </li>
      </ul>
    </div>
  );
}

function PipelineDetail({
  done,
  hasAgent,
  onNewPipeline,
  onOpenPipelines,
  onPickAgentStep,
}: {
  done: boolean;
  hasAgent: boolean;
  onNewPipeline: () => void;
  onOpenPipelines: () => void;
  onPickAgentStep: () => void;
}) {
  return (
    <div className="space-y-3">
      {done && <DoneNote>Attach it to a project in its Setup, and the orchestrator uses it when it fits. Or pick it in New task.</DoneNote>}
      <div className="flex flex-wrap items-center gap-1.5" aria-hidden>
        {["Planner", "Implementer", "Reviewer"].map((name, i, all) => (
          <span key={name} className="flex items-center gap-1.5">
            <span className="flex items-center gap-1.5 rounded-md border border-border/70 bg-card px-2.5 py-1.5 text-2xs font-medium text-foreground shadow-sm">
              <Bot className="size-3.5 text-primary" />
              {name}
            </span>
            {i < all.length - 1 && <ArrowRight className="size-3 text-muted-foreground" />}
          </span>
        ))}
      </div>
      <ul className="space-y-1.5 text-xs text-muted-foreground">
        <li>Each step is one of your agents. When a step finishes, its handoff goes to the next.</li>
        <li>Branch out, run steps side by side, and stop for your approval between steps.</li>
        <li>Say what it is for: that is what the orchestrator chooses by.</li>
      </ul>
      {!hasAgent && (
        <div className="flex items-center gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-xs text-foreground">
          <Bot className="size-3.5 shrink-0 text-info" />
          <span className="flex-1">Pipelines are built from agents. Create one first.</span>
          <Button size="sm" variant="outline" className="h-7 px-2 text-2xs" onClick={onPickAgentStep}>
            Create an agent
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={done || !hasAgent ? "outline" : "default"} onClick={onNewPipeline}>
          <Workflow className="size-3.5" />
          Build a pipeline
        </Button>
        <Button size="sm" variant="ghost" onClick={onOpenPipelines}>
          Open pipelines
        </Button>
      </div>
    </div>
  );
}

function CompleteDetail({
  onOpenGit,
  onOpenSettingsHarnesses,
  onOpenPipelines,
  onDismiss,
}: {
  onOpenGit: () => void;
  onOpenSettingsHarnesses: () => void;
  onOpenPipelines: () => void;
  onDismiss: () => void;
}) {
  const items: { icon: ReactNode; title: string; body: string; action: string; onClick: () => void }[] = [
    {
      icon: <GitPullRequest className="size-4" />,
      title: "Git workspace",
      body: "Browse pull requests and issues, start a task from an issue, and have an agent review a PR or fix its checks.",
      action: "Open Git",
      onClick: onOpenGit,
    },
    {
      icon: <Layers className="size-4" />,
      title: "Account stacks",
      body: "Add more accounts per CLI and let Agetor switch when one reaches its limit.",
      action: "Open harnesses",
      onClick: onOpenSettingsHarnesses,
    },
    {
      icon: <Workflow className="size-4" />,
      title: "Your pipelines",
      body: "Edit steps, add approvals, and follow a run step by step.",
      action: "Open pipelines",
      onClick: onOpenPipelines,
    },
  ];
  return (
    <div data-testid="onboarding-complete" className="space-y-4">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
          <Rocket className="size-5" />
        </span>
        <div>
          <h3 className="text-base font-semibold text-foreground">You're all set</h3>
          <p className="text-xs text-muted-foreground">
            Your project, Agents and pipeline are ready. Here is what else Agetor can do.
          </p>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {items.map((item) => (
          <div key={item.title} className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <span className="flex items-center gap-2 text-sm font-medium text-foreground">
              <span className="text-primary">{item.icon}</span>
              {item.title}
            </span>
            <p className="flex-1 text-2xs leading-snug text-muted-foreground">{item.body}</p>
            <Button size="sm" variant="outline" className="self-start" onClick={item.onClick}>
              {item.action}
            </Button>
          </div>
        ))}
      </div>
      <Button size="sm" onClick={onDismiss}>
        Finish
      </Button>
    </div>
  );
}

const STEP_LEAD: Record<OnboardingStepId, string> = {
  harness: "Agetor drives the coding CLIs you already use. You need at least one installed and signed in.",
  project: "A project is what you work on: a few repositories or folders, and one orchestrator you talk to about them.",
  agent: "An agent is a reusable teammate: a harness, a model and standing instructions. Pick it for any task, or chain several in a pipeline. The orchestrator picks from those you attach to its project.",
  task: "You talk to the project's orchestrator, and it makes the tasks. You can also make one yourself.",
  run: "Follow a task's card while its agent works, and look at what it changed.",
  pipeline: "A pipeline chains your agents so one task flows from planning to building to review.",
};

const STEP_OPTIONAL: Partial<Record<OnboardingStepId, string>> = {
  agent: "Recommended",
  pipeline: "Optional",
};

function Guide(props: Props & { onCollapse?: () => void }) {
  const {
    steps,
    complete,
    statuses,
    harnessRows,
    crews,
    agentNames,
    onOpenSettingsHarnesses,
    onOpenSettingsAgents,
    onNewProject,
    onWriteToLead,
    onFocusNewTask,
    onOpenTerminal,
    onCheckHarnesses,
    onCreateAgent,
    onNewPipeline,
    onOpenPipelines,
    onOpenGit,
    onTakeTour,
    onDismiss,
    onCollapse,
  } = props;
  const [picked, setPicked] = useState<OnboardingStepId | null>(null);
  const next = nextOnboardingStep(steps);
  const active: OnboardingStepId | "complete" = picked ?? next ?? "complete";
  const doneCount = steps.filter((s) => s.done).length;
  const doneById = new Map(steps.map((s) => [s.id, s.done] as const));
  const groups: OnboardingGroup[] = ["setup", "workflow", "further"];

  const detail = (id: OnboardingStepId) => {
    const done = doneById.get(id) ?? false;
    switch (id) {
      case "harness":
        return (
          <HarnessDetail
            statuses={statuses}
            harnessRows={harnessRows}
            done={done}
            onOpenSettingsHarnesses={onOpenSettingsHarnesses}
            onOpenTerminal={onOpenTerminal}
            onCheckHarnesses={onCheckHarnesses}
          />
        );
      case "project":
        return <ProjectDetail crews={crews} done={done} onNewProject={onNewProject} />;
      case "agent":
        return (
          <AgentDetail agentNames={agentNames} done={done} onCreateAgent={onCreateAgent} onOpenSettingsAgents={onOpenSettingsAgents} />
        );
      case "task":
        return <TaskDetail done={done} onWriteToLead={onWriteToLead} onFocusNewTask={onFocusNewTask} />;
      case "run":
        return <RunDetail done={done} hasTask={doneById.get("task") ?? false} />;
      case "pipeline":
        return (
          <PipelineDetail
            done={done}
            hasAgent={doneById.get("agent") ?? false}
            onNewPipeline={onNewPipeline}
            onOpenPipelines={onOpenPipelines}
            onPickAgentStep={() => setPicked("agent")}
          />
        );
      default: {
        const _exhaustive: never = id;
        return _exhaustive;
      }
    }
  };

  // The step after the one shown that still needs doing, for "Continue".
  // Never the step on show: with nothing else left, there is no Continue.
  const continueTo =
    active === "complete"
      ? null
      : (steps.find((s, i) => i > steps.findIndex((x) => x.id === active) && !s.done)?.id ??
        (next !== active ? next : null));

  return (
    <div className="flex max-h-full min-h-0 flex-col">
      <div className="flex items-start gap-3 border-b border-border/60 px-5 py-4">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Rocket className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <h2 className="text-base font-semibold text-foreground">Set up Agetor</h2>
          <div className="flex items-center gap-3">
            <ProgressBar done={doneCount} total={steps.length} className="w-40" />
            <span className="text-2xs text-muted-foreground">
              {doneCount} of {steps.length} done
            </span>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={onTakeTour}>
          Take the tour
        </Button>
        {onCollapse && (
          <Button variant="ghost" size="sm" className="size-8 p-0" title="Collapse" aria-label="Collapse the guide" onClick={onCollapse}>
            <ChevronUp className="size-4" />
          </Button>
        )}
        <Button variant="ghost" size="sm" className="size-8 p-0" title="Hide the guide" aria-label="Hide the guide" onClick={onDismiss}>
          <X className="size-4" />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav aria-label="Setup steps" className="shrink-0 border-border/60 p-3 sm:w-60 sm:border-r">
          {groups.map((group) => (
            <div key={group} className="mb-2 last:mb-0">
              <p className="px-2 pb-1 pt-1 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
                {GROUP_LABEL[group]}
              </p>
              {steps
                .filter((s) => STEP_GROUP[s.id] === group)
                .map((step) => {
                  const index = steps.findIndex((s) => s.id === step.id);
                  const selected = active === step.id;
                  return (
                    <button
                      key={step.id}
                      type="button"
                      data-testid={`onboarding-step-${step.id}`}
                      data-done={step.done ? "true" : "false"}
                      aria-current={selected ? "step" : undefined}
                      onClick={() => setPicked(step.id)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors",
                        selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
                      )}
                    >
                      <StepBadge done={step.done} index={index} active={selected && !step.done} />
                      <span className={cn("min-w-0 flex-1 truncate", step.done ? "text-muted-foreground" : "text-foreground", selected && "font-medium")}>
                        {STEP_LABEL[step.id]}
                      </span>
                    </button>
                  );
                })}
            </div>
          ))}
        </nav>

        <section className="min-h-0 flex-1 overflow-y-auto p-5" aria-live="polite">
          {active === "complete" ? (
            <CompleteDetail
              onOpenGit={onOpenGit}
              onOpenSettingsHarnesses={onOpenSettingsHarnesses}
              onOpenPipelines={onOpenPipelines}
              onDismiss={onDismiss}
            />
          ) : (
            <div data-testid={`onboarding-detail-${active}`} className="space-y-4">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                  {STEP_ICON[active]}
                </span>
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-semibold text-foreground">{STEP_LABEL[active]}</h3>
                    {STEP_OPTIONAL[active] && (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground">
                        {STEP_OPTIONAL[active]}
                      </span>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{STEP_LEAD[active]}</p>
                </div>
              </div>
              {detail(active)}
              {(doneById.get(active) || STEP_OPTIONAL[active]) && (continueTo || complete) && (
                <div className="flex justify-end border-t border-border/60 pt-3">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setPicked(continueTo ?? null)}
                  >
                    {continueTo ? `${doneById.get(active) ? "Next" : "Skip for now"}: ${STEP_LABEL[continueTo]}` : "See what's next"}
                    <ArrowRight className="size-3.5" />
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {active !== "complete" && (
        <div className="border-t border-border/60 px-5 py-2.5 text-center">
          <button
            type="button"
            onClick={onDismiss}
            className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            Dismiss — I know my way around
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The setup guide. Steps are derived elsewhere (`deriveOnboardingSteps`) —
 * this component is presentational plus event wiring. Two layouts: the full
 * guide (a step rail and the selected step's detail) over an empty board, and
 * a slim strip above the project once tasks exist, which expands in place.
 */
export function OnboardingChecklist(props: Props) {
  const { steps, compact, complete, onDismiss, onWriteToLead } = props;
  const [expanded, setExpanded] = useState(false);

  if (compact && !expanded) {
    const next = nextOnboardingStep(steps);
    const doneCount = steps.filter((s) => s.done).length;
    return (
      <div
        data-testid="onboarding-checklist"
        data-compact="true"
        className="flex items-center gap-x-4 rounded-lg border border-border bg-card px-4 py-2.5 shadow-sm"
      >
        <span className="flex shrink-0 items-center gap-2 text-xs font-medium text-foreground">
          <Rocket className="size-3.5 text-primary" />
          {complete ? "You're all set" : "Getting started"}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <ProgressBar done={doneCount} total={steps.length} className="w-24" />
          <span className="text-2xs text-muted-foreground">
            {doneCount} of {steps.length}
          </span>
        </div>
        <div className="hidden shrink-0 items-center gap-1 lg:flex" aria-label="Steps">
          {steps.map((step, i) => (
            <span
              key={step.id}
              data-testid={`onboarding-step-${step.id}`}
              data-done={step.done ? "true" : "false"}
              title={STEP_LABEL[step.id]}
            >
              <StepBadge done={step.done} index={i} active={step.id === next} />
            </span>
          ))}
        </div>
        {next && (
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            Next: <span className="text-foreground">{STEP_LABEL[next]}</span>
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button size="sm" variant={complete ? "outline" : "default"} onClick={() => setExpanded(true)}>
            {complete ? "See what's next" : "Continue setup"}
            <ChevronDown className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="size-8 p-0 text-muted-foreground"
            title="Hide the guide"
            aria-label="Dismiss — I know my way around"
            onClick={onDismiss}
          >
            <X className="size-4" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="onboarding-checklist"
      data-compact={compact ? "true" : "false"}
      className={cn(
        "flex min-h-0 w-full flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg",
        compact ? "max-h-[70vh]" : "mx-auto max-h-full max-w-4xl",
      )}
    >
      <Guide
        {...props}
        // Opened over the project, the guide would hide the chat it sends the user to.
        onWriteToLead={onWriteToLead && (() => { setExpanded(false); onWriteToLead(); })}
        onCollapse={compact ? () => setExpanded(false) : undefined}
      />
    </div>
  );
}
