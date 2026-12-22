import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, Info, Loader2, MessageSquareReply, MessagesSquare, ScanSearch, Wrench } from "lucide-react";
import { Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { Field, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { useConfirm } from "@/components/ui/confirm";
import {
  buildPullAgentPrompt,
  canAgentAct,
  canAgentPost,
  purposeChangesCode,
  pullAgentBaseRef,
  pullAgentTaskTitle,
  pullRef,
  type PullAgentComment,
  type PullAgentFailedCheck,
  type PullAgentPull,
  type PullAgentPurpose,
} from "@/lib/pull-agent-prompt";
import { api } from "@/lib/api";
import type { TaskReference } from "../../../shared/types.ts";
import { composeLaunchPrompt } from "../../../shared/agent-profile.ts";
import { promptByteOverage } from "../../../shared/prompt-limits.ts";
import { createAndStartTask, TaskLaunchPickers, useTaskLaunch } from "./TaskLaunchPickers";
import { WorkspaceSection } from "./WorkspaceSection";
import { LaunchFooter } from "./LaunchFooter";
import { PromptComposer, dictationProjectWords, projectNameOf } from "./PromptComposer";
import { dictatedFieldsIn, trackSubmit } from "../../lib/dictation/submit-scope.ts";
import { launchGate, submitPicks } from "@/lib/launch-state";
import { useSubmitShortcut } from "@/lib/use-submit-shortcut";
import { taskOnBranch } from "@/lib/existing-task-target";
import { appendReferences } from "../../../shared/refs.ts";
import { ExistingTaskPicker, LaunchTargetSwitch, StalePromptNotice, useDestinationCapabilities, useExistingTaskTarget, type LaunchTarget } from "./ExistingTaskTarget";

export interface PullAgentTaskContext {
  purpose: PullAgentPurpose;
  /** The repository's local folder. */
  path: string;
  pull: PullAgentPull;
  /** The comment to answer (`reply` only). */
  comment?: PullAgentComment | null;
  /** The checks that failed (`fix-checks` only). */
  failedChecks?: PullAgentFailedCheck[] | null;
  /** The open review threads (`address-reviews` only). */
  threads?: PullAgentComment[] | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  context: PullAgentTaskContext | null;
  onCreated?: (taskId: string) => void;
  /** The prompt was sent as a message to an existing task (the one whose agent got it). */
  onSent?: (taskId: string) => void;
  /** Closes this dialog (after any draft confirmation) and opens the Pipelines page. */
  onManagePipelines?: () => void;
  /** Closes this dialog (after any draft confirmation) and opens Settings → Agents. */
  onManageAgents?: () => void;
}

/** `createTask`'s answer for a base ref it can't resolve (`base ref "<ref>" not found in <dir>`). */
export function isMissingBaseRef(error: unknown, ref: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(`base ref "${ref}" not found`);
}

/** The identity of a launch: a new value re-seeds the prompt and resets the draft. */
function contextKey(c: PullAgentTaskContext | null): string {
  if (!c) return "";
  return [
    c.purpose,
    c.path,
    c.pull.repo,
    c.pull.number,
    c.comment?.kind ?? "",
    c.comment?.id ?? "",
    (c.failedChecks ?? []).map((f) => f.name).join(","),
    (c.threads ?? []).map((t) => t.id).join(","),
  ].join("\u0000");
}

/**
 * "Review with Agetor" (a whole pull request) and "Reply with Agetor" (one of
 * its comments), opened from the Git dialog's PR detail. The same launch
 * surface as `ResolveConflictsDialog` (pipeline, agent, harness, model, effort,
 * the composer with references), with a seeded prompt from
 * `lib/pull-agent-prompt.ts`.
 *
 * The task gets a fresh branch in its own worktree, started at the PR's head on
 * `origin` (fetched just before the create), not the head branch itself: a PR
 * opened by an earlier task already has its branch checked out in that task's
 * worktree, and `existingBranch` refuses a branch another task holds. A fork
 * PR starts on the base branch and the prompt tells the agent how to fetch it.
 */
const PURPOSE_HEADINGS: Record<PullAgentPurpose, string> = {
  review: "Review with Agetor",
  reply: "Reply with Agetor",
  "fix-checks": "Fix checks with Agetor",
  "address-reviews": "Address comments with Agetor",
};

const PURPOSE_ICONS: Record<PullAgentPurpose, typeof ScanSearch> = {
  review: ScanSearch,
  reply: MessageSquareReply,
  "fix-checks": Wrench,
  "address-reviews": MessagesSquare,
};

export function PullAgentTaskDialog({ open, onClose, context, onCreated, onSent, onManagePipelines, onManageAgents }: Props) {
  const launch = useTaskLaunch(open, { withPipelines: true });
  // "Existing task" sends the prompt as a message to a task the user has
  // instead of creating one (docs/architecture/pr-reviews-and-comments.md).
  const [target, setTarget] = useState<LaunchTarget>("new");
  const toExisting = target === "existing";
  const existing = useExistingTaskTarget(
    open && toExisting,
    context?.path ?? null,
    launch.harnesses,
    context && !context.pull.crossRepo ? context.pull.headRef : null,
  );
  // The destination agent's `/` commands and extensions, from its own tree.
  const destinationCapabilities = useDestinationCapabilities(toExisting ? existing.resolved?.task ?? null : null);
  const existingOnHead = !!context && !!existing.resolved && taskOnBranch(existing.resolved.task, context.path, context.pull.headRef);
  // The destination the prompt was last seeded for: an edited prompt keeps
  // its text when the destination changes, with a notice to rewrite it.
  const seedTarget = toExisting ? `existing:${existingOnHead}` : "new";
  const [seededFor, setSeededFor] = useState(seedTarget);
  const confirm = useConfirm();
  const uid = useId();

  const [prompt, setPrompt] = useState("");
  const [promptDirty, setPromptDirty] = useState(false);
  // The last seed: `@` mentions the app wrote (an issue's author, a quoted
  // comment) are not file references.
  const [seedText, setSeedText] = useState("");
  const [references, setReferences] = useState<TaskReference[]>([]);
  // Post the result on the PR through the user's own `gh`. A reply is what the
  // user asked the agent to write, so it posts by default; a review is a
  // comment the user usually wants to read first, so it doesn't.
  const [post, setPost] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const key = contextKey(context);
  const purpose = context?.purpose ?? "review";
  const changesCode = purposeChangesCode(purpose);
  const postable = !!context && canAgentAct(purpose, context.pull);
  const startRef = context ? pullAgentBaseRef(context.pull) : "";

  // `@` file references list the PR's head (the base branch for a fork, which
  // is what the worktree starts on).
  const fileScope = useMemo(
    () => (open && context ? { dir: context.path, ref: context.pull.crossRepo ? context.pull.baseRef : context.pull.headRef } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, key],
  );

  const dictation = useMemo(
    () => ({ projectWords: dictationProjectWords([projectNameOf(context?.path), context?.pull.headRef, context?.pull.baseRef]) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );

  // Reset per launch: a new PR or comment must not inherit the previous draft.
  // Keyed on the context's identity, not the object, which is rebuilt on every
  // board poll.
  useEffect(() => {
    if (!open) return;
    setPromptDirty(false);
    setSubmitError(null);
    setReferences([]);
    setPost(context?.purpose === "reply" && postable);
    launch.setPipelineId(null);
    setTarget("new");
    existing.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key]);

  // Seed (and re-seed when the post switch flips) while the user hasn't edited it.
  useEffect(() => {
    if (!open || !context || promptDirty) return;
    const seeded = buildPullAgentPrompt({
      purpose: context.purpose,
      pull: context.pull,
      comment: context.comment,
      failedChecks: context.failedChecks,
      threads: context.threads,
      post,
      existingTask: toExisting ? { onHeadBranch: existingOnHead, repoPath: context.path } : null,
    });
    setPrompt(seeded);
    setSeedText(seeded);
    setSeededFor(seedTarget);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, post, promptDirty, toExisting, existingOnHead]);

  const overage = launch.overageKind === null
    ? null
    : promptByteOverage(launch.overageKind, launch.pipelineId ? prompt : composeLaunchPrompt(launch.selectedProfile, prompt));

  const gate = launchGate({
    title: "",
    prompt,
    requireTitle: false,
    reposCount: context ? 1 : 0,
    worktreeValid: true,
    overage: overage != null,
    effectiveLaunchable: launch.effectiveLaunchable,
    effectiveHarnessLabel: launch.harnesses.find((h) => h.id === launch.effectiveAgent)?.label ?? launch.effectiveAgent,
    effectiveReason: launch.effectiveStatus?.reason ?? null,
    statusKnown: launch.effectiveStatus !== undefined,
    pipelineSelected: launch.selectedPipeline !== null,
    pipelineReady: launch.pipelineReady,
    pipelineState: launch.pipelineState,
    pipelineProblem: launch.pipelineProblem,
  });
  const sendBlockedReason = !prompt.trim()
    ? "Write a prompt"
    : existing.blockedReason ?? existing.referencesBlockedReason(prompt, references.length, { seed: seedText });
  const canSubmit = !!context && !submitting && (toExisting ? !sendBlockedReason : gate.canRun);
  const formShown = !launch.loading && !launch.loadError && !!context;
  const footerReason = formShown
    ? (toExisting ? sendBlockedReason : gate.runBlockedReason)
    : launch.loading ? "Loading harnesses…" : null;

  const draftDirty = promptDirty || references.length > 0 || launch.pipelineId !== null || existing.taskId !== null;

  const leaveForPage = async (destination: string, navigate: (() => void) | undefined) => {
    if (submitting) return;
    if (draftDirty) {
      const ok = await confirm({
        title: `Discard this task draft and open ${destination}?`,
        description: "Your prompt edits, references and selections will be lost.",
        confirmLabel: "Discard draft",
        variant: "destructive",
      });
      if (!ok) return;
    }
    onClose();
    navigate?.();
  };

  // Run waits for a transcript still landing in the prompt box (see
  // `ResolveConflictsDialog`'s matching comment).
  const submit = (): Promise<void> => trackSubmit(dictatedFieldsIn(contentRef.current), submitNow);

  const submitNow = async () => {
    if (!context || !canSubmit) return;
    if (toExisting) return sendToExisting();
    setSubmitting(true);
    setSubmitError(null);
    try {
      // Bring `origin/<head>` (or the base, for a fork) up to date, so the
      // worktree starts on what the PR holds now. Best effort: the ref may
      // already be there, and the create reports a missing one clearly.
      await api.gitFetch(context.path).catch(() => {});
      const body = {
        title: pullAgentTaskTitle({ purpose: context.purpose, pull: context.pull, comment: context.comment }),
        prompt: prompt.trim(),
        agent: launch.effectiveAgent,
        workdir: context.path,
        isolation: "worktree" as const,
        baseRef: startRef,
        references,
        ...submitPicks({
          kind: launch.kind,
          picks: { mode: launch.mode, model: launch.model, effort: launch.effort, speed: launch.speed, maxMode: launch.maxMode },
          profile: launch.selectedProfile,
        }),
        ...(launch.pipelineId ? { pipelineId: launch.pipelineId } : {}),
        ...(launch.agentProfileId ? { agentProfileId: launch.agentProfileId } : {}),
        column: "ready" as const,
      };
      let created: string;
      try {
        created = await createAndStartTask(body);
      } catch (e) {
        // Offline, or a remote the fetch can't reach: a same-repository PR's
        // head may still be a local branch, which is better than no task.
        const local = context.pull.crossRepo ? null : context.pull.headRef;
        if (!local || !isMissingBaseRef(e, startRef)) throw e;
        created = await createAndStartTask({ ...body, baseRef: local });
      }
      launch.rememberPicks();
      onCreated?.(created);
      onClose();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  const sendToExisting = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const sentTo = await existing.sendConfirmed(appendReferences(prompt.trim(), references), confirm);
      if (sentTo === null) return;
      onSent?.(sentTo);
      onClose();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  const contentRef = useRef<HTMLDivElement>(null);
  useSubmitShortcut(contentRef, () => void submit(), canSubmit);

  const abbrev = context?.pull.provider === "gitlab" ? "MR" : "PR";
  const heading = PURPOSE_HEADINGS[purpose];
  const HeadingIcon = PURPOSE_ICONS[purpose];
  const postId = `${uid}-post`;
  const postLabel =
    purpose === "review"
      ? `Post the review on the ${abbrev}`
      : purpose === "reply"
        ? `Post the reply on the ${abbrev}`
        : `Push the commits to the ${abbrev}'s branch`;
  const postHint = !context
    ? ""
    : !postable
      ? changesCode
        ? `The ${abbrev} comes from a fork, so the agent commits and leaves the push to you.`
        : `The agent can't post on ${context.pull.provider === "gitlab" ? "GitLab" : "Bitbucket"}: it ends with the text for you to post.`
      : changesCode
        ? post
          ? `The agent pushes to ${context.pull.headRef} (never a force-push)${purpose === "address-reviews" && canAgentPost(context.pull.provider) ? " and answers each thread as you with the GitHub CLI (gh)" : ""}.`
          : "The agent commits in its worktree and ends with how to push."
        : post
          ? `The agent posts it as you with the GitHub CLI (gh)${purpose === "review" ? ", as a comment, never an approval" : ""}.`
          : "The agent ends with the text for you to read and post.";

  return (
    <Dialog
      open={open}
      onClose={onClose}
      labelledBy="pull-agent-dialog-title"
      className="flex max-h-[calc(100vh-2rem)] w-full max-w-4xl flex-col p-0 md:h-[min(40rem,calc(100vh-2rem))]"
    >
      <div ref={contentRef} data-dictation-scope="" data-testid="pull-agent-dialog" data-purpose={purpose} className="contents">
        <DialogHeader>
          <div className="min-w-0">
            <DialogTitle id="pull-agent-dialog-title" className="flex items-center gap-2">
              <HeadingIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              {heading}
            </DialogTitle>
            {context && (
              <DialogDescription className="truncate">
                {abbrev} {pullRef(context.pull.provider, context.pull.number)} — {context.pull.title}
              </DialogDescription>
            )}
          </div>
          <DialogClose disabled={submitting} onClick={onClose} title="Close" />
        </DialogHeader>

        <DialogBody className="p-0 md:overflow-hidden">
          {launch.loading && (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading harnesses…
            </div>
          )}

          {!launch.loading && launch.loadError && (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-danger">
              <AlertCircle className="size-4" /> {launch.loadError}
            </div>
          )}

          {!launch.loading && !launch.loadError && !context && (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <AlertCircle className="size-4" /> This pull request is no longer available — close and reopen this dialog.
            </div>
          )}

          {formShown && context && (
            <div className="md:grid md:h-full md:min-h-0 md:grid-cols-[minmax(0,1fr)_22rem]">
              <div className="space-y-4 px-5 py-4 md:min-h-0 md:overflow-y-auto">
                <Notice tone="info" icon={<Info className="size-3.5" />}>
                  {toExisting ? (
                    <>
                      Sent as a message to the task you pick. Its agent works where that task is, so the prompt tells it
                      how to reach the {abbrev}'s code without touching the task's own work.
                    </>
                  ) : context.pull.crossRepo ? (
                    <>
                      The {abbrev} comes from a fork, so the worktree starts on{" "}
                      <span className="font-mono">origin/{context.pull.baseRef}</span> and the agent fetches the {abbrev}'s
                      head itself.
                    </>
                  ) : changesCode ? (
                    <>
                      Runs in its own worktree at the {abbrev}'s head (
                      <span className="font-mono">origin/{context.pull.headRef}</span>). The agent changes code and
                      commits; it pushes only when you turn that on below.
                    </>
                  ) : (
                    <>
                      Runs in its own worktree at the {abbrev}'s head (
                      <span className="font-mono">origin/{context.pull.headRef}</span>). The agent changes no files and
                      never pushes.
                    </>
                  )}
                </Notice>

                {purpose === "fix-checks" && context.failedChecks && context.failedChecks.length > 0 && (
                  <div data-testid="pull-agent-failed-checks" className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-xs">
                    <div className="mb-1 font-medium text-danger">
                      {context.failedChecks.length} failing check{context.failedChecks.length === 1 ? "" : "s"}
                    </div>
                    <ul className="space-y-0.5 text-foreground">
                      {context.failedChecks.map((c) => <li key={c.name} className="truncate font-mono">{c.name}</li>)}
                    </ul>
                  </div>
                )}

                {purpose === "address-reviews" && context.threads && (
                  <div data-testid="pull-agent-threads" className="rounded-md border border-border/60 bg-card px-3 py-2 text-xs">
                    <div className="mb-1 font-medium">
                      {context.threads.length} open review thread{context.threads.length === 1 ? "" : "s"}
                    </div>
                    <ul className="space-y-1">
                      {context.threads.slice(0, 6).map((t) => (
                        <li key={t.id} className="truncate text-muted-foreground">
                          <span className="font-medium text-foreground">{t.author ?? "unknown"}</span>
                          {t.path && <span className="font-mono"> {t.path}{t.lineLabel ? `:${t.lineLabel}` : ""}</span>}
                          {" — "}
                          {t.body.split("\n")[0]}
                        </li>
                      ))}
                      {context.threads.length > 6 && <li className="text-muted-foreground">and {context.threads.length - 6} more</li>}
                    </ul>
                  </div>
                )}

                {purpose === "reply" && context.comment && (
                  <div data-testid="pull-agent-comment" className="rounded-md border border-border/60 bg-card px-3 py-2 text-xs">
                    <div className="mb-1 flex flex-wrap items-center gap-x-2 text-muted-foreground">
                      <span className="font-medium text-foreground">{context.comment.author ?? "unknown"}</span>
                      {context.comment.kind === "review" && context.comment.path && (
                        <span className="font-mono">
                          {context.comment.path}{context.comment.lineLabel ? `:${context.comment.lineLabel}` : ""}
                        </span>
                      )}
                    </div>
                    <div className="line-clamp-4 whitespace-pre-wrap break-words text-foreground">{context.comment.body}</div>
                  </div>
                )}

                {promptDirty && seededFor !== seedTarget && (
                  <StalePromptNotice onRewrite={() => setPromptDirty(false)} disabled={submitting} />
                )}

                <PromptComposer
                  value={prompt}
                  extensionPickerVariant="launch"
                  onChange={(v) => { setPrompt(v); setPromptDirty(true); }}
                  agent={toExisting ? (existing.resolved?.task.agent ?? launch.effectiveAgent) : launch.effectiveAgent}
                  capabilities={destinationCapabilities}
                  references={references}
                  onReferencesChange={setReferences}
                  setReferences={setReferences}
                  fileScope={fileScope}
                  dictation={dictation}
                  startingFolder={context.path}
                  rows={8}
                  footer={overage && (
                    <Notice tone="warning">
                      This prompt is {Math.ceil(overage.bytes / 1024)} KB — {launch.overageLabel}'s one-shot
                      launch caps prompts at {Math.floor(overage.limit / 1024)} KB. Pick another harness or
                      trim the prompt.
                    </Notice>
                  )}
                />

                <Field controlId={postId}>
                  <div
                    data-testid="pull-agent-post-toggle"
                    className="flex min-h-9 items-center justify-between gap-3 rounded-md border border-input bg-background px-3"
                  >
                    <FieldLabel className="flex-1 cursor-pointer text-sm font-normal text-foreground">{postLabel}</FieldLabel>
                    <Switch
                      id={postId}
                      checked={post && postable}
                      onCheckedChange={setPost}
                      disabled={!postable || submitting}
                      aria-describedby={fieldDescriptionId(postId)}
                    />
                  </div>
                  <p id={fieldDescriptionId(postId)} className="text-2xs text-muted-foreground">
                    {postHint}
                    {promptDirty && " The prompt was edited, so this switch no longer changes it."}
                  </p>
                </Field>
              </div>

              <div className="space-y-3 border-t border-border bg-muted/20 px-5 py-4 md:min-h-0 md:overflow-y-auto md:border-l md:border-t-0">
                <LaunchTargetSwitch value={target} onChange={setTarget} disabled={submitting} />

                {toExisting ? (
                  <ExistingTaskPicker state={existing} projectPath={context.path} disabled={submitting} />
                ) : (
                <>
                <WorkspaceSection
                  surface="dialog"
                  locked={{
                    branch: startRef,
                    projectPath: context.path,
                    description: context.pull.crossRepo
                      ? "The base branch: a fork's head isn't on origin."
                      : "The PR's head, on a new branch of its own.",
                  }}
                />

                <TaskLaunchPickers
                  launch={launch}
                  layout="sections"
                  surface="dialog"
                  onManagePipelines={onManagePipelines ? () => { void leaveForPage("Pipelines", onManagePipelines); } : undefined}
                  onManageProfiles={onManageAgents ? () => { void leaveForPage("Settings → Agents", onManageAgents); } : undefined}
                  disabled={submitting}
                />
                </>
                )}
              </div>
            </div>
          )}
        </DialogBody>

        <DialogFooter className="block">
          <LaunchFooter
            reason={footerReason}
            error={submitError}
            cancel={{ label: "Cancel", onClick: onClose, disabled: submitting, testId: "launch-cancel" }}
            primary={{ label: toExisting ? "Send to task" : "Run task", onClick: () => void submit(), disabled: !canSubmit, testId: "pull-agent-submit", busy: submitting }}
          />
        </DialogFooter>
      </div>
    </Dialog>
  );
}
