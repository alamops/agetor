import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  Columns3,
  FolderKanban,
  GitBranch,
  GitPullRequest,
  Eye,
  MessagesSquare,
  Sparkles,
  SquareTerminal,
  StickyNote,
  Workflow,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

interface Props {
  open: boolean;
  /** "Get started" (or Escape) on a first run: starts the setup guide. On a
   *  replay from the guide it only closes the tour. */
  onAcknowledge: () => void;
  /** "Skip — I know my way around": persists the dismissal so neither the
   *  tour nor the guide appear again. Not offered on a replay. */
  onSkip: () => void;
  /** `replay`: opened again from the guide's "Take the tour". */
  variant?: "first-run" | "replay";
  /** Labels of the harnesses already ready, for the last slide. */
  readyHarnessLabels?: string[];
}

interface Slide {
  id: string;
  title: string;
  lead: string;
  body: ReactNode;
}

function Concept({
  icon,
  name,
  children,
  tone,
}: {
  icon: ReactNode;
  name: string;
  children: ReactNode;
  tone: string;
}) {
  return (
    <div className="flex gap-3 rounded-lg border border-border/70 bg-card p-3">
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", tone)}>{icon}</span>
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{name}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{children}</p>
      </div>
    </div>
  );
}

function Highlight({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        {icon}
      </span>
      <div className="space-y-0.5">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{children}</p>
      </div>
    </div>
  );
}

const STATUSES: { name: string; hint: string; dot: string; card?: string }[] = [
  { name: "Backlog", hint: "Saved for later", dot: "bg-muted-foreground" },
  { name: "Running", hint: "An agent is working", dot: "bg-info", card: "Add dark mode" },
  { name: "Review", hint: "Done, check the changes", dot: "bg-warning", card: "Fix login bug" },
  { name: "Done", hint: "You approved it", dot: "bg-success" },
];

function StatusPreview() {
  return (
    <div className="grid grid-cols-4 gap-2" aria-hidden>
      {STATUSES.map((c) => (
        <div key={c.name} className="flex min-h-[7.5rem] flex-col gap-2 rounded-lg border border-border/70 bg-muted/40 p-2">
          <div className="flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", c.dot)} />
            <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">{c.name}</span>
          </div>
          {c.card && (
            <div className="rounded-md border border-border bg-card px-2 py-1.5 shadow-sm">
              <p className="truncate text-2xs font-medium text-foreground">{c.card}</p>
              <div className="mt-1 h-1 w-2/3 rounded-full bg-muted" />
            </div>
          )}
          <p className="mt-auto text-3xs leading-snug text-muted-foreground">{c.hint}</p>
        </div>
      ))}
    </div>
  );
}

function slides(readyHarnessLabels: string[]): Slide[] {
  return [
    {
      id: "welcome",
      title: "Welcome to Agetor",
      lead: "Tell one orchestrator what you want. It runs the coding agents you already use, like Claude Code, Codex and Cursor, side by side.",
      body: (
        <div className="space-y-4">
          <Highlight icon={<MessagesSquare className="size-3.5" />} title="One conversation, many agents">
            The orchestrator splits the work into tasks, picks a pipeline or an Agent for each one, and tells you how it
            goes. You can also start and steer every task yourself.
          </Highlight>
          <Highlight icon={<GitBranch className="size-3.5" />} title="Each in its own worktree">
            Every task gets its own copy of the repository and its own branch, so agents never step on each other or on
            your checkout.
          </Highlight>
          <Highlight icon={<Eye className="size-3.5" />} title="Follow every run live">
            Watch the conversation as it happens, answer the agent's questions, approve its plans and review what it
            changed.
          </Highlight>
          <Highlight icon={<GitPullRequest className="size-3.5" />} title="Ship from here">
            Open a pull request from a finished task, and let an agent review a PR or fix its failing checks.
          </Highlight>
        </div>
      ),
    },
    {
      id: "concepts",
      title: "Six ideas to know",
      lead: "Everything in Agetor is built from these. The setup guide walks you through each one.",
      body: (
        <div className="grid gap-2 sm:grid-cols-2">
          <Concept icon={<SquareTerminal className="size-4" />} name="Harness" tone="bg-info/10 text-info">
            A coding CLI and its account, like Claude Code or Codex. Agetor drives it for you.
          </Concept>
          <Concept icon={<FolderKanban className="size-4" />} name="Project" tone="bg-success/10 text-success">
            What you work on: one or more repositories, with the pipelines, Agents and skills for them.
          </Concept>
          <Concept icon={<MessagesSquare className="size-4" />} name="Orchestrator" tone="bg-primary/10 text-primary">
            Who you talk to in a project. It makes the tasks, follows them and reports back.
          </Concept>
          <Concept icon={<StickyNote className="size-4" />} name="Task" tone="bg-warning/10 text-warning">
            One piece of work, in a worktree of its own. It has a card with its status.
          </Concept>
          <Concept icon={<Bot className="size-4" />} name="Agent" tone="bg-primary/10 text-primary">
            A reusable teammate: a harness, a model and standing instructions, like "Reviewer".
          </Concept>
          <Concept icon={<Workflow className="size-4" />} name="Pipeline" tone="bg-danger/10 text-danger">
            Agents in sequence, each handing its result to the next: plan, build, review.
          </Concept>
        </div>
      ),
    },
    {
      id: "tasks",
      title: "Your tasks",
      lead: "A task moves from one status to the next on its own as its agent works. You step in when it needs you.",
      body: (
        <div className="space-y-3">
          <StatusPreview />
          <ul className="space-y-1.5 text-xs text-muted-foreground">
            <li className="flex gap-2">
              <Columns3 className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Click any card to open its panel: the conversation, the files it changed, a terminal in its worktree and
                every run.
              </span>
            </li>
            <li className="flex gap-2">
              <Sparkles className="mt-0.5 size-3.5 shrink-0" />
              <span>
                A card that needs an answer or an approval glows and shows <span className="text-foreground">Waiting for you</span>.
              </span>
            </li>
          </ul>
        </div>
      ),
    },
    {
      id: "setup",
      title: "Let's get you set up",
      lead: "A short guide stays in the window until you're done. It takes about five minutes.",
      body: (
        <ol className="space-y-2">
          {[
            {
              label: "Connect a coding agent",
              note:
                readyHarnessLabels.length > 0
                  ? `Found and ready: ${readyHarnessLabels.join(", ")}`
                  : "Install or sign in to Claude Code, Codex, Cursor…",
              done: readyHarnessLabels.length > 0,
            },
            { label: "Create your first project", note: "Pick its folders or clone a repository" },
            { label: "Say what you want done", note: "And watch the first task work" },
            { label: "Create an agent", note: "Start from an idea like Reviewer or Planner" },
            { label: "Build a pipeline", note: "Chain your agents into one flow" },
          ].map((item, i) => (
            <li key={item.label} className="flex items-center gap-3 rounded-lg border border-border/70 px-3 py-2">
              {item.done ? (
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
                  <Check className="size-3.5" />
                </span>
              ) : (
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border text-2xs font-medium text-muted-foreground">
                  {i + 1}
                </span>
              )}
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{item.label}</p>
                <p className="truncate text-xs text-muted-foreground">{item.note}</p>
              </div>
            </li>
          ))}
        </ol>
      ),
    },
  ];
}

/**
 * First-run welcome tour: four short slides (what Agetor is, the six
 * concepts, the tasks, the setup ahead) before the setup guide takes over.
 * Shown once for a brand-new user (see `resolveOnboardingVisibility` in
 * `lib/onboarding.ts`) and again from the guide's "Take the tour".
 */
export function WelcomeDialog({ open, onAcknowledge, onSkip, variant = "first-run", readyHarnessLabels = [] }: Props) {
  const [index, setIndex] = useState(0);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const all = slides(readyHarnessLabels);
  const slide = all[Math.min(index, all.length - 1)]!;
  const last = index >= all.length - 1;

  // Every opening starts on the first slide. Both before it shows, so that no key is lost or undone.
  useLayoutEffect(() => {
    if (open) setIndex(0);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.key === "ArrowRight") setIndex((i) => Math.min(i + 1, all.length - 1));
      else if (e.key === "ArrowLeft") setIndex((i) => Math.max(i - 1, 0));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, all.length]);

  return (
    <Dialog
      open={open}
      onClose={onAcknowledge}
      className="flex max-h-[calc(100vh-2rem)] w-full max-w-2xl flex-col overflow-hidden p-0"
      labelledBy="onboarding-welcome-title"
      describedBy="onboarding-welcome-desc"
      initialFocusRef={primaryRef}
    >
      <div data-testid="onboarding-welcome" data-slide={slide.id} className="flex min-h-0 flex-1 flex-col">
        <div className="relative overflow-hidden border-b border-border/60 bg-gradient-to-br from-primary/10 via-info/5 to-transparent px-6 pb-5 pt-6">
          <div className="flex items-center gap-2 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            <CheckCircle2 className="size-3.5 text-primary" />
            <span>
              {index + 1} of {all.length}
            </span>
          </div>
          <h2 id="onboarding-welcome-title" className="mt-2 text-xl font-semibold tracking-tight text-foreground">
            {slide.title}
          </h2>
          <p id="onboarding-welcome-desc" className="mt-1 max-w-lg text-sm text-muted-foreground">
            {slide.lead}
          </p>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{slide.body}</div>

        <div className="flex items-center justify-between gap-2 border-t border-border/60 px-6 py-3">
          {variant === "first-run" ? (
            <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onSkip}>
              Skip — I know my way around
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5" role="tablist" aria-label="Tour slides">
              {all.map((s, i) => (
                <button
                  key={s.id}
                  type="button"
                  role="tab"
                  aria-selected={i === index}
                  aria-label={`Slide ${i + 1}: ${s.title}`}
                  onClick={() => setIndex(i)}
                  className={cn(
                    "h-1.5 rounded-full transition-all",
                    i === index ? "w-5 bg-primary" : "w-1.5 bg-muted-foreground/30 hover:bg-muted-foreground/60",
                  )}
                />
              ))}
            </div>
            {index > 0 && (
              <Button variant="outline" size="sm" onClick={() => setIndex((i) => Math.max(i - 1, 0))}>
                Back
              </Button>
            )}
            {last ? (
              <Button ref={primaryRef} size="sm" onClick={onAcknowledge}>
                {variant === "first-run" ? "Get started" : "Back to the guide"}
              </Button>
            ) : (
              <Button ref={primaryRef} size="sm" onClick={() => setIndex((i) => i + 1)}>
                Next
                <ArrowRight className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
