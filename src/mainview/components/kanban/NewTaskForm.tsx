import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import type { AgentModelMap } from "@/lib/api";
import { promptByteOverage } from "../../../shared/prompt-limits.ts";
import { composeLaunchPrompt } from "../../../shared/agent-profile.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { InfoTip } from "@/components/ui/info-tip";
import { Notice } from "@/components/ui/notice";
import { crewFolderChoices, listedFirst, startSelection } from "@/lib/crews";
import { cn } from "@/lib/utils";
import {
  DEFAULT_TASK_TYPE,
  type AgentStatus,
  type Harness,
  type HarnessStack,
  type Isolation,
  type Speed,
  type TaskReference,
  type TaskType,
} from "../../../shared/types.ts";
import { EARLIER_TASKS_ID, type Crew } from "../../../shared/crew.ts";
import { SelectProjectsDialog } from "./SelectProjectsDialog";
import { useProjectSelection } from "./ProjectSelection";
import { modeForPrimary } from "@/lib/launch-state";
import type { LeftPicks } from "@/lib/use-task-launch";
import { repositoryFileScopes, type RepoSelection } from "@/lib/repo-selection";
import { selectionPayload } from "@/lib/worktree-payload";
import { TaskTypePicker } from "./TaskTypePicker";
import { captureDroppedOrPastedItems } from "./ReferencesPicker";
import { PromptComposer, dictationProjectWords, projectNameOf, usePromptCapture } from "./PromptComposer";
import { registerSink } from "@/lib/dictation/controller";
import { formatTranscript } from "../../../shared/dictation.ts";
import { useWorktreeOptions } from "./WorktreeOptions";
import { TaskLaunchPickers, useTaskLaunch } from "./TaskLaunchPickers";
import { WorkspaceSection } from "./WorkspaceSection";
import { LaunchFooter } from "./LaunchFooter";
import { launchGate, submitPicks } from "@/lib/launch-state";
import { useSubmitShortcut } from "@/lib/use-submit-shortcut";

export interface NewTaskFocusRequest {
  target: "project" | "title";
}

export interface NewTaskFormProps {
  /** Answers whether the task was created. */
  onSubmit: (
    input: {
      title: string;
      prompt: string;
      /** The person typed the whole prompt: nothing in it came from a saved prompt (`promptTyped` of `POST /tasks`). */
      promptTyped: boolean;
      /** Harness id — looked up in the harness list to resolve kind/env. */
      agent: string;
      workdir: string;
      isolation: Isolation;
      baseRef?: string;
      /** Branch name for worktree isolation — the value shown in the sidebar's
       *  editable preview field. Omitted when isolation is off. */
      branch?: string;
      mode: string | null;
      model: string | null;
      effort: string | null;
      speed: Speed;
      maxMode: boolean;
      references: TaskReference[];
      taskType: TaskType;
      /** Id of the {@link AgentProfile} this task launches from, or null —
       *  see `AgentProfilePicker` above the harness grid. The server
       *  resolves it and overrides `agent`/`model`/`effort`/`mode`/`speed`/
       *  `maxMode` from the profile; this form already sends the profile's
       *  own values for those fields (see `submit`), so the override is a
       *  no-op in practice but keeps a body-only consumer honest. */
      agentProfileId?: string | null;
      /** Id of the {@link Pipeline} to launch this task as the parent run
       *  of, or omitted for an ordinary task — see `PipelinePicker` above
       *  the Agent picker. Mutually exclusive with `agentProfileId` (never
       *  sent together); the server resolves the first step's harness for
       *  `agent`, which this form already sends (see `submit`). */
      pipelineId?: string;
      /** The v2 project the task belongs to. */
      crewId?: string;
    },
    options: { start: boolean },
  ) => Promise<boolean>;
  agents: AgentStatus[];
  /** Registered harnesses — built-ins plus user aliases. The agent picker
   *  renders one row per harness. */
  harnesses: Harness[];
  /** Harness account stacks, for the account position chip. */
  stacks?: HarnessStack[];
  /** "Manage agents…" footer row in the profile picker's popover — opens
   *  Settings on the Agents section. The profile and pipeline lists themselves
   *  come from the module caches `useTaskLaunch` reads (App mounts them at boot). */
  onOpenSettingsAgents: (profileId?: string) => void;
  /** "Manage pipelines…" footer row in the pipeline picker's popover —
   *  opens the full-page pipelines list. */
  onOpenPipelines: () => void;
  /** Kind-level models discovered from each agent's CLI, refreshed by the
   *  triggers documented on `onRefreshModels` below. Merged with the static
   *  AGENT_OPTIONS list — used as the fallback when `harnessModels` has
   *  nothing for the selected harness (e.g. an older daemon predating the
   *  per-harness route). */
  agentModels: AgentModelMap;
  /** Per-harness model catalog (keyed by harness id, not kind) — the
   *  account-scoped fx picker needs this distinction, since a second `fx-2`
   *  harness sees its own account's catalog rather than the built-in fx
   *  harness's. Preferred over `agentModels` when it has an entry for the
   *  selected harness. */
  harnessModels: Record<string, { id: string; label?: string }[]>;
  /** Force a fresh discovery probe — one harness (pass its id) or every
   *  enabled harness (omit it) — then refetch both `agentModels` and
   *  `harnessModels`. Also fires automatically on the `agent_models_changed`
   *  SSE event, on window focus/visibility, and on a bounded 2s ready-retry
   *  at boot; this prop backs the picker's manual ↻ button for "I just ran
   *  fx login, check now". */
  onRefreshModels: (harnessId?: string) => Promise<void>;
  /** What the form opens on: its folder picker or its Title. A fresh object for
   *  each press, so a repeated one counts again. */
  focusRequest?: NewTaskFocusRequest;
  /** The project the task will belong to: it offers the project's folders, and
   *  what is attached to it first. Null for a task without a project. */
  crew: Crew | null;
  /** Closes the form: it fills the Tasks panel while it is open. */
  onClose: () => void;
}

/** The form as it was left, per project ("" for none). It unmounts when it is
 *  closed and when another page opens, and none of that may lose a prompt or a
 *  pick. */
interface Draft {
  title: string;
  prompt: string;
  inserted: boolean;
  taskType: TaskType;
  references: TaskReference[];
  repos: RepoSelection[];
  worktree: { isolate: boolean; branch: string | null };
  picks: LeftPicks | undefined;
}
const drafts = new Map<string, Draft>();

/** What stays for the next task once one is sent: where it runs, and the
 *  harness picks. A Plan pick, an Agent and a pipeline do not carry over. */
const afterSubmit = (d: Draft, codeMode: string | undefined): Draft => ({
  title: "",
  prompt: "",
  inserted: false,
  taskType: DEFAULT_TASK_TYPE,
  references: [],
  repos: d.repos,
  worktree: { isolate: d.worktree.isolate, branch: null },
  picks: d.picks && { ...d.picks, mode: codeMode ?? d.picks.mode, agentProfileId: null, pipelineId: null },
});

/** A task that was not created goes back into the form, unless something else was written there meanwhile. */
export function keepRefused(draftKey: string, written: Draft): void {
  const left = drafts.get(draftKey);
  if (!left?.title && !left?.prompt) drafts.set(draftKey, written);
}

/** `registerSink` id of one of the form's two dictated fields, per project, so
 *  late words never land in another project's draft. */
const sinkId = (field: "prompt" | "title", draftKey: string) => `new-task-${field}:${draftKey}`;

/** Words that arrive after the form closed go to what it left behind. */
function registerDraftSinks(draftKey: string): void {
  const append = (change: (d: Draft) => Partial<Draft>) => {
    const left = drafts.get(draftKey);
    if (left) drafts.set(draftKey, { ...left, ...change(left) });
  };
  registerSink(sinkId("prompt", draftKey), (text) => append((d) => ({ prompt: d.prompt + formatTranscript(text, "prose", d.prompt) })));
  registerSink(sinkId("title", draftKey), (text) => append((d) => ({ title: d.title + formatTranscript(text, "title", d.title) })));
}

export function NewTaskForm({ onSubmit, agents, harnesses, stacks = [], onOpenSettingsAgents, onOpenPipelines, agentModels, harnessModels, onRefreshModels, focusRequest, crew, onClose }: NewTaskFormProps) {
  const asideRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const [choosingProject, setChoosingProject] = useState(false);
  const [spotlight, setSpotlight] = useState(false);
  const spotlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.target === "project") {
      setChoosingProject(true);
      return;
    }
    // Defer the focus by a frame (same idiom as RunPanel's post-open focus).
    requestAnimationFrame(() => {
      titleRef.current?.focus();
    });
    if (spotlightTimeoutRef.current) clearTimeout(spotlightTimeoutRef.current);
    setSpotlight(true);
    spotlightTimeoutRef.current = setTimeout(() => setSpotlight(false), 1600);
  }, [focusRequest]);
  // Ready to type: the button that opened the form is gone with the list.
  useEffect(() => {
    if (document.activeElement === document.body) titleRef.current?.focus();
  }, []);
  useEffect(() => {
    return () => {
      if (spotlightTimeoutRef.current) clearTimeout(spotlightTimeoutRef.current);
    };
  }, []);
  // Earlier tasks takes any folder, as the board of 1.x did. The core selects it in the project.
  const folderCrew = crew?.id === EARLIER_TASKS_ID ? null : crew;
  const draftKey = crew?.id ?? EARLIER_TASKS_ID;
  const [saved] = useState(() => drafts.get(draftKey));
  const [title, setTitle] = useState(saved?.title ?? "");
  const [prompt, setPrompt] = useState(saved?.prompt ?? "");
  // Whether a saved prompt went into the prompt (see `RunPanel`'s `insertedTextRef`): such a prompt is not the person's own
  // words. Over once the field is empty.
  const insertedTextRef = useRef(saved?.inserted ?? false);
  const noteTextInserted = useCallback(() => { insertedTextRef.current = true; }, []);
  const onPromptChange = useCallback((next: string) => {
    if (!next.trim()) insertedTextRef.current = false;
    setPrompt(next);
  }, []);
  const [taskType, setTaskType] = useState<TaskType>(saved?.taskType ?? DEFAULT_TASK_TYPE);

  // The launch state — harness / mode / model / effort / speed / max-mode, the
  // agent profile and pipeline "one selection", the remembered per-kind picks and
  // the model catalog — comes from the ONE hook every launch surface shares
  // (`lib/use-task-launch.ts`). The panel feeds it App's live data, so the 15 s
  // harness refresh and the SSE-driven catalog updates keep reaching it.
  const launchState = useTaskLaunch(true, {
    withPipelines: true,
    restore: saved?.picks,
    source: { harnesses, agents, stacks, agentModels, harnessModels, refreshModels: onRefreshModels },
  });
  // What is attached to the project comes first in the pickers; the rest stays
  // in reach, because this form is the person's own choice.
  const launch = crew === null ? launchState : {
    ...launchState,
    pipelines: listedFirst(launchState.pipelines, (p) => crew.pipelines.some((c) => c.pipelineId === p.id)),
    profiles: listedFirst(launchState.profiles, (p) => crew.agents.some((c) => c.profileId === p.id)),
  };

  // Combined project selection (single + multi): `repos` is the single source
  // of truth for the selection *and* every per-project base ref, and `workdir`
  // is derived from its first entry. Nothing is selected on a cold start — the
  // OS cwd / home is NOT auto-added as a project. `autoSelect` then promotes
  // the most-recently-added project once the list resolves, so a returning user
  // lands on their previous project without an extra click. After a submit the
  // selection (and every chosen ref) is kept for the next task (`afterSubmit`).
  const { repos, setRepos, workdir, multiRepo } = useProjectSelection({
    autoSelect: folderCrew === null,
    initial: startSelection(folderCrew, saved?.repos ?? []),
  });
  const choices = useMemo(() => (folderCrew === null ? undefined : crewFolderChoices(folderCrew)), [folderCrew]);
  // Owns the isolate toggle (forced for 2+) and the branch-name field state —
  // see `WorktreeOptions.tsx`. Declared before the `fileScope` memo below, which
  // reads `wt.effectiveIsolate`.
  const wt = useWorktreeOptions({ workdir, title, taskType, forceIsolate: multiRepo, initial: saved?.worktree });
  const [references, setReferences] = useState<TaskReference[]>(saved?.references ?? []);
  const draft = useRef<Draft | null>(null);
  const sent = useRef(false);
  if (!sent.current) draft.current = {
    title,
    prompt,
    inserted: insertedTextRef.current,
    taskType,
    references,
    repos,
    worktree: { isolate: wt.isolate, branch: wt.branchDirty ? wt.branchOverride : null },
    picks: launch.picks ?? saved?.picks,
  };
  useEffect(() => () => {
    if (draft.current) drafts.set(draftKey, draft.current);
  }, [draftKey]);
  const [dragging, setDragging] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  // `@` file-reference scope: a live tree when isolation is off (the agent
  // will run directly in `workdir`), or the pinned base ref's tracked files
  // when isolation is on (the worktree doesn't exist yet — see
  // `docs/architecture/at-file-references.md`). Memoized so `useProjectFiles`'s
  // effect (keyed on `scope.dir`/`scope.ref`) doesn't see a new object
  // identity — and therefore doesn't refire — on every unrelated re-render.
  const fileScope = useMemo(() => {
    const dir = workdir.trim();
    if (!dir) return null;
    // A single project's base ref is its own entry's; multi tasks use the
    // per-project `fileScopes` below.
    const ref = repos[0]?.baseRef?.trim() || "HEAD";
    return { dir, ref: wt.effectiveIsolate ? ref : null };
  }, [workdir, repos, wt.effectiveIsolate]);
  // Multi-repository `@` scopes: each selected repo lists at its own path and
  // pinned/HEAD ref; entries are prefixed with the workspace name.
  const fileScopes = useMemo(
    () => (multiRepo ? repositoryFileScopes(repos, wt.effectiveIsolate) : null),
    [multiRepo, repos, wt.effectiveIsolate],
  );
  // Drag/paste-to-attach wiring for the prompt textarea, shared with the
  // aside-wide drop zone below (`onAsideDrop`) — see `PromptComposer.tsx`'s
  // `capture` seam doc for why this needs real `useState` dispatchers.
  const capture = usePromptCapture({ textareaRef: promptRef, setPrompt, setReferences });

  // Voice dictation (docs/plans/agetor-whisper.md T10, §7.2): the same
  // formatting typing at the end of the field would get (`formatTranscript`),
  // through the form's own setters.
  useEffect(() => {
    const unregisterPrompt = registerSink(sinkId("prompt", draftKey), (text) =>
      setPrompt((cur) => cur + formatTranscript(text, "prose", cur)),
    );
    const unregisterTitle = registerSink(sinkId("title", draftKey), (text) =>
      setTitle((cur) => cur + formatTranscript(text, "title", cur)),
    );
    return () => {
      unregisterPrompt();
      unregisterTitle();
      registerDraftSinks(draftKey);
    };
  }, [draftKey]);
  // The project's names the model is primed with (D10): each selected
  // repository's folder name and the base branch picked for it. The composer
  // adds the `@` file names itself.
  const projectWords = useMemo(
    () => dictationProjectWords(repos.flatMap((r) => [projectNameOf(r.root ?? r.path), r.baseRef])),
    [repos],
  );
  const promptDictation = useMemo(
    () => ({ sinkId: sinkId("prompt", draftKey), projectWords }),
    [projectWords, draftKey],
  );
  const titleDictate = useMemo(
    () => ({ kind: "title" as const, sinkId: sinkId("title", draftKey), projectWords }),
    [projectWords, draftKey],
  );

  // The label the overage warning and the Run gate name: the harness a launch
  // will ACTUALLY run under (the selected profile's, a pipeline's start step's,
  // else the manual pick).
  const { overageKind, overageLabel } = launch;
  // Gemini's one-shot launch has no deferred-paste fallback for an
  // oversized prompt — surfaced here (and blocking submit) rather than letting
  // it fail at spawn time. Includes the agent-instructions preamble
  // (`composeLaunchPrompt`) so this pre-check sees the same bytes `startTask`
  // will actually send. For a pipeline task the check keys on the START step's
  // bound harness (L-A8); no resolvable start-step profile yet → nothing to check.
  const promptOverage = overageKind === null
    ? null
    : launch.selectedPipeline
      ? promptByteOverage(overageKind, prompt)
      : promptByteOverage(overageKind, composeLaunchPrompt(launch.selectedProfile, prompt));

  // The single Run / backlog rule for every launch surface (S5): Run also needs
  // a launchable harness and a ready pipeline; Add to backlog stays available.
  const gate = launchGate({
    title,
    prompt,
    requireTitle: true,
    reposCount: repos.length,
    worktreeValid: wt.valid,
    overage: promptOverage != null,
    effectiveLaunchable: launch.effectiveLaunchable,
    effectiveHarnessLabel: launch.harnesses.find((h) => h.id === launch.effectiveAgent)?.label ?? launch.effectiveAgent,
    effectiveReason: launch.effectiveStatus?.reason ?? null,
    statusKnown: launch.effectiveStatus !== undefined,
    pipelineSelected: launch.selectedPipeline !== null,
    pipelineReady: launch.pipelineReady,
    pipelineState: launch.pipelineState,
    pipelineProblem: launch.pipelineProblem,
  });

  const submit = ({ start }: { start: boolean }) => {
    if (start ? !gate.canRun : !gate.canBacklog) return;
    const agentFields = submitPicks({
      kind: launch.kind,
      picks: { mode: launch.mode, model: launch.model, effort: launch.effort, speed: launch.speed, maxMode: launch.maxMode },
      profile: launch.selectedProfile,
    });
    const answered = onSubmit(
      {
        title: title.trim(),
        prompt: prompt.trim(),
        promptTyped: !insertedTextRef.current,
        // The harness id a launch will ACTUALLY run under — a selected profile's
        // or a pipeline's start step's, else the manual pick. The server
        // re-resolves and overrides from the profile/pipeline anyway; sending
        // them here keeps the request body self-consistent.
        agent: launch.effectiveAgent,
        // `selectionPayload` is the single mapping from the combined selection
        // to workdir/isolation/baseRef/branch/repositories: one project keeps
        // the historical single-repository shape, 2+ always sends worktree
        // isolation with one per-project entry. See `worktree-payload.ts`.
        ...selectionPayload({
          repos,
          isolate: wt.effectiveIsolate,
          branchSubmitValue: wt.branchField.submitValue,
        }),
        // model is always an explicit option id. effort is too, except for the
        // Haiku-style "model doesn't accept effort" case which sends null.
        ...agentFields,
        references,
        taskType,
        // Omit entirely when no profile/pipeline is selected — a body that
        // never mentions the key at all is the simplest contract for every
        // consumer of this payload shape (finding F2-1). Mutually exclusive by
        // construction (the hook's one-selection invariant).
        ...(launch.pipelineId ? { pipelineId: launch.pipelineId } : {}),
        ...(launch.agentProfileId ? { agentProfileId: launch.agentProfileId } : {}),
        ...(crew ? { crewId: crew.id } : {}),
      },
      { start },
    );
    // Remember the picks for next time, per kind (aliases of one kind share the
    // cache). Fire-and-forget; skipped while a profile or pipeline is selected —
    // those aren't the user's manual picks, and there's no "last used profile"
    // or "last used pipeline" preference (plan D12).
    launch.rememberPicks();
    const written = draft.current;
    if (written) void answered.then((created) => {
      if (created === false) keepRefused(draftKey, written);
    });
    if (draft.current) draft.current = afterSubmit(draft.current, modeForPrimary(launch.kind, launch.mode, "code", launch.codeMode) ?? undefined);
    sent.current = true;
    onClose();
  };

  // Cmd/Ctrl+Enter runs the task from anywhere inside the panel.
  useSubmitShortcut(asideRef, () => submit({ start: true }), gate.canRun);

  // Sidebar-wide drag/drop — anything dropped on the form (not just the
  // ReferencesPicker) gets added to the references list. The inner picker
  // also accepts drops and calls e.stopPropagation, so we don't double up.
  const onAsideDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    setDragging(true);
  };
  const onAsideDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget === e.target) setDragging(false);
  };
  const onAsideDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    capture.clearDropHint();
    const dt = e.dataTransfer;
    const result = await captureDroppedOrPastedItems(dt, { kind: "drop" });
    capture.handleResult(result);
  };

  return (
    <aside
      ref={asideRef}
      data-testid="new-task-panel"
      data-dictation-scope=""
      onDragOver={onAsideDragOver}
      onDragLeave={onAsideDragLeave}
      onDrop={onAsideDrop}
      className={cn(
        "flex h-full flex-col bg-card text-card-foreground",
        dragging && "ring-2 ring-inset ring-primary",
        // Onboarding "look here" highlight — independent of the drag ring
        // above; the two conditions aren't expected to overlap in practice
        // (drag requires the panel already focused/visible by the user).
        spotlight && "ring-2 ring-info",
      )}
    >
      {/* The Workspace section unmounts its controls when folded: the picker
          onboarding opens is independent of it and shares the selection. */}
      {choosingProject && (
        <SelectProjectsDialog
          open
          onClose={() => setChoosingProject(false)}
          value={repos}
          onSave={setRepos}
          isolate={wt.effectiveIsolate}
          choices={choices}
        />
      )}
      <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-4 py-3">
        <div className="flex items-center gap-1.5">
          <h2 className="text-sm font-semibold">New task</h2>
          <InfoTip
            label="How these fields fit together"
            text="A task is a unit of agent work. Type, Title and Prompt say what to do. Repos and folders, Branch and Isolate say where — with Isolate on, work happens on a fresh branch in a separate worktree, so your checkout stays clean. Pipeline, Agent, Harness, Model and Effort pick which agent runs it; Mode (under More options) starts in Code. Defaults are sensible — a title, a prompt and a repository or folder are enough to start."
          />
        </div>
        <Button size="icon" variant="ghost" className="-my-1.5 size-7" aria-label="Close new task" title="Close" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3">
        <TaskTypePicker value={taskType} onChange={setTaskType} />

        <Field controlId="launch-title">
          <FieldLabel>Title</FieldLabel>
          <Input
            id="launch-title"
            ref={titleRef}
            placeholder="Short description"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            dictate={titleDictate}
          />
        </Field>

        <PromptComposer
          value={prompt}
          extensionPickerVariant="launch"
          firstSkills={crew?.skills}
          onChange={onPromptChange}
          onTextInserted={noteTextInserted}
          agent={launch.effectiveAgent}
          references={references}
          onReferencesChange={setReferences}
          fileScope={fileScope}
          fileScopes={fileScopes}
          textareaRef={promptRef}
          capture={capture}
          dictation={promptDictation}
          startingFolder={workdir || undefined}
          footer={promptOverage && (
            <Notice tone="warning">
              This prompt is {Math.ceil(promptOverage.bytes / 1024)} KB — {overageLabel}'s
              one-shot launch caps prompts at {Math.floor(promptOverage.limit / 1024)} KB. Pick
              another harness or trim the prompt.
            </Notice>
          )}
        />

        {/* One Select Projects control for the whole project/branch
            section: Projects → per-project Branch rows → Isolate →
            (More options) Branch name. */}
        <WorkspaceSection surface="panel" state={wt} repos={repos} onReposChange={setRepos} choices={choices} />

        {/* "One selection" (plan D1/D5): a picked pipeline replaces the
            profile picker AND the manual harness/mode/model/effort block
            with a summary card; a picked profile replaces the manual
            block with its own card. */}
        <TaskLaunchPickers
          launch={launch}
          layout="sections"
          surface="panel"
          onManageProfiles={() => onOpenSettingsAgents()}
          onManagePipelines={onOpenPipelines}
        />
      </div>

      <div className="shrink-0 border-t border-border/60 px-4 py-3">
        <LaunchFooter
          primary={{ label: "Run task", onClick: () => submit({ start: true }), disabled: !gate.canRun, testId: "launch-run" }}
          secondary={{ label: "Add to backlog", onClick: () => submit({ start: false }), disabled: !gate.canBacklog, testId: "launch-backlog" }}
          reason={gate.runBlockedReason}
        />
      </div>
    </aside>
  );
}
