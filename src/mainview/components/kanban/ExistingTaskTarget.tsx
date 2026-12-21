import { useEffect, useId, useMemo, useState } from "react";
import { AlertCircle, Info, ListPlus, MessageSquarePlus, Workflow } from "lucide-react";
import { Notice } from "@/components/ui/notice";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Field, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { api } from "@/lib/api";
import {
  columnLabel,
  existingTaskCandidates,
  existingTaskUnavailableReason,
  isPipelineTask,
  messageRunId,
  pipelineMessageTarget,
  taskOnBranch,
  type PipelineMessageTarget,
} from "@/lib/existing-task-target";
import type { Harness, Task } from "../../../shared/types.ts";

/** Where a Git dialog's agent action goes: a new task, or a message to one the user has. */
export type LaunchTarget = "new" | "existing";

/**
 * The "New task / Existing task" switch at the top of a Git launch dialog's
 * side column (docs/architecture/pr-reviews-and-comments.md, "Send to an
 * existing task").
 */
export function LaunchTargetSwitch({ value, onChange, disabled }: { value: LaunchTarget; onChange: (v: LaunchTarget) => void; disabled?: boolean }) {
  const labelId = useId();
  return (
    <div className="space-y-1.5">
      <div id={labelId} className="text-xs font-medium text-muted-foreground">Send to</div>
      <SegmentedControl
        aria-labelledby={labelId}
        testId="launch-target"
        value={value}
        onChange={(v) => onChange(v as LaunchTarget)}
        disabled={disabled}
        columns={2}
        items={[
          { value: "new", label: "New task", icon: <ListPlus className="size-3.5" />, testId: "launch-target-new" },
          { value: "existing", label: "Existing task", icon: <MessageSquarePlus className="size-3.5" />, testId: "launch-target-existing" },
        ]}
      />
    </div>
  );
}

/** The task a message will reach, once the picked task is resolved. */
export interface ResolvedTarget {
  /** The task the user picked (a pipeline's parent for a pipeline). */
  picked: Task;
  /** The task whose agent gets the message: `picked`, or a pipeline's step task. */
  task: Task;
  /** The run the message is addressed to. */
  runId: string;
  /** Set when `picked` is a pipeline. */
  pipeline: PipelineMessageTarget | null;
  /** Why the message can't be sent now (an open card on a kind that can't hold it). */
  blockedReason: string | null;
}

function harnessKind(harnessId: string, harnesses: Harness[]) {
  return harnesses.find((h) => h.id === harnessId)?.kind ?? "claude-code";
}

/**
 * The picker's state: the user's tasks (loaded while `active`), the picked
 * one, and where a message to it goes. `preferredBranch` preselects a task
 * already on the pull request's head branch (usually the task that opened it).
 */
export function useExistingTaskTarget(
  active: boolean,
  projectPath: string | null,
  harnesses: Harness[],
  preferredBranch: string | null = null,
) {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [resolved, setResolved] = useState<ResolvedTarget | null>(null);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoadError(null);
    api.listTasks({ archived: "exclude" })
      .then((list) => { if (!cancelled) setTasks(list); })
      .catch((e) => { if (!cancelled) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [active, reload]);

  const candidates = useMemo(() => existingTaskCandidates(tasks ?? [], projectPath), [tasks, projectPath]);

  // Preselect a task on the PR's head branch, once, when nothing is picked.
  useEffect(() => {
    if (!active || taskId || !preferredBranch || !projectPath) return;
    const onBranch = candidates.find((t) => taskOnBranch(t, projectPath, preferredBranch) && !existingTaskUnavailableReason(t));
    if (onBranch) setTaskId(onBranch.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, candidates]);

  const picked = candidates.find((t) => t.id === taskId) ?? null;

  useEffect(() => {
    setResolved(null);
    setResolveError(null);
    if (!active || !picked || existingTaskUnavailableReason(picked)) return;
    let cancelled = false;
    setResolving(true);
    void (async () => {
      let task: Task = picked;
      let pipeline: PipelineMessageTarget | null = null;
      if (isPipelineTask(picked)) {
        const run = await api.getPipelineRun(picked.id);
        pipeline = pipelineMessageTarget(run.task.pipelineRun ?? null);
        const step = pipeline ? run.steps.find((s) => s.id === pipeline!.taskId) : undefined;
        if (!pipeline || !step) throw new Error("No step of this pipeline has run yet");
        task = step;
      }
      const [runs, pending] = await Promise.all([api.listRuns(task.id), api.listPendingInteractions(task.id)]);
      const runId = messageRunId(task, runs);
      if (!runId) throw new Error("This task hasn't run yet");
      // `cardBlocksSend` (RunPanel.tsx): Claude's host holds a message behind
      // an open card; every other kind has nowhere to keep it.
      const blockedReason = pending.length > 0 && harnessKind(task.agent, harnesses) !== "claude-code"
        ? "The agent is waiting for an answer to a question or permission. Answer it in the task first."
        : null;
      if (!cancelled) setResolved({ picked, task, runId, pipeline, blockedReason });
    })()
      .catch((e) => { if (!cancelled) setResolveError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setResolving(false); });
    return () => { cancelled = true; };
    // `picked` is rebuilt on every reload; its id and column are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, picked?.id, picked?.column, harnesses]);

  const reset = () => {
    setTaskId(null);
    setResolved(null);
    setResolveError(null);
    setReload((n) => n + 1);
  };

  /** Sends `text` to the resolved task; throws with the server's reason when it isn't delivered. */
  const send = async (text: string): Promise<string> => {
    if (!resolved) throw new Error("Pick a task first");
    const res = await api.sendRunInput(resolved.runId, text);
    if (!res.delivered) throw new Error(res.reason);
    return resolved.task.id;
  };

  /**
   * `send`, after the pipeline confirm when the task is a pipeline (the
   * message reaches one of its step agents, not the pipeline). Null when the
   * user declines.
   */
  const sendConfirmed = async (
    text: string,
    confirm: (o: { title: string; description: string; confirmLabel: string }) => Promise<boolean>,
  ): Promise<string | null> => {
    if (resolved?.pipeline && !(await confirm({ ...pipelineSendConfirm(resolved), confirmLabel: "Send" }))) return null;
    return send(text);
  };

  const blockedReason = !taskId
    ? "Pick a task to send this to"
    : picked && existingTaskUnavailableReason(picked)
      ? existingTaskUnavailableReason(picked)
      : resolving
        ? "Checking the task…"
        : resolveError ?? resolved?.blockedReason ?? (resolved ? null : "Checking the task…");

  return {
    tasks,
    candidates,
    loadError,
    taskId,
    setTaskId,
    picked,
    resolved,
    resolving,
    resolveError,
    blockedReason,
    reset,
    retry: () => setReload((n) => n + 1),
    send,
    sendConfirmed,
  };
}

export type ExistingTaskTargetState = ReturnType<typeof useExistingTaskTarget>;

/** The confirm text for a message to a pipeline's step agent. */
export function pipelineSendConfirm(r: ResolvedTarget): { title: string; description: string } {
  const step = r.pipeline?.stepName ? `"${r.pipeline.stepName}"` : "its step";
  return {
    title: `Send this to the agent of ${step}?`,
    description: r.pipeline?.running
      ? `"${r.picked.title}" is a pipeline. Its step ${step} is running now, so the message goes to that agent and joins its current turn.`
      : `"${r.picked.title}" is a pipeline. The message goes to the agent of ${step}, the last step that ran, and starts a new turn there. A human step never gets it.`,
  };
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/**
 * The task picker and a line saying where the message goes. Replaces the
 * workspace and agent sections of a launch dialog while "Existing task" is on.
 */
export function ExistingTaskPicker({ state, projectPath, disabled }: { state: ExistingTaskTargetState; projectPath: string | null; disabled?: boolean }) {
  const uid = useId();
  const pickerId = `${uid}-task`;
  const items: PickerItem[] = useMemo(() => state.candidates.map((t) => {
    const unavailable = existingTaskUnavailableReason(t);
    const sameProject = projectPath != null && (t.workdir === projectPath || (t.repositories ?? []).some((r) => r.path === projectPath));
    const where = [isPipelineTask(t) ? "Pipeline" : null, columnLabel(t.column), basename(t.workdir), t.checkoutBranch ?? t.branch]
      .filter(Boolean)
      .join(" · ");
    return {
      value: t.id,
      label: t.title || "Untitled task",
      hint: unavailable ? `${where} — ${unavailable}` : where,
      disabled: !!unavailable,
      group: sameProject ? "This project" : "Other projects",
      searchText: `${t.title} ${t.branch ?? ""} ${t.workdir}`,
      dataAttrs: { "data-task-id": t.id },
    };
  }), [state.candidates, projectPath]);

  const r = state.resolved;
  return (
    <div className="space-y-3" data-testid="existing-task-target">
      <Field controlId={pickerId}>
        <FieldLabel id={`${pickerId}-label`}>Task</FieldLabel>
        <Picker
          testId="existing-task-picker"
          id={pickerId}
          labelId={`${pickerId}-label`}
          aria-label="Task"
          value={state.taskId}
          onChange={state.setTaskId}
          items={items}
          searchable={items.length > 6}
          placeholder={state.tasks === null && !state.loadError ? "Loading tasks…" : "Pick a task"}
          emptyLabel="No tasks to send to"
          popoverMinWidth={300}
          disabled={disabled || state.tasks === null}
          aria-describedby={fieldDescriptionId(pickerId)}
        />
        <p id={fieldDescriptionId(pickerId)} className="text-2xs text-muted-foreground">
          Any task that isn't archived. The prompt goes to its agent as a new message.
        </p>
      </Field>

      {state.loadError && (
        <Notice tone="danger" icon={<AlertCircle className="size-3.5" />}>
          Couldn't load your tasks: {state.loadError}{" "}
          <button type="button" className="underline" onClick={state.retry}>Try again</button>
        </Notice>
      )}

      {r && !r.blockedReason && (
        <Notice tone="info" icon={r.pipeline ? <Workflow className="size-3.5" /> : <Info className="size-3.5" />} data-testid="existing-task-route">
          {r.pipeline ? (
            <>
              A pipeline: the message goes to the agent of {r.pipeline.stepName ? <>step <strong>{r.pipeline.stepName}</strong></> : "its step"}
              {r.pipeline.running ? ", which is running now" : ", the last step that ran"}. You'll be asked to confirm.
            </>
          ) : r.task.column === "running" || r.task.column === "blocked" ? (
            <>The agent is working: the message joins its current turn or waits behind it.</>
          ) : (
            <>The message continues this task's conversation and starts a new turn.</>
          )}
        </Notice>
      )}
      {r?.blockedReason && (
        <Notice tone="warning" icon={<AlertCircle className="size-3.5" />}>{r.blockedReason}</Notice>
      )}
      {state.resolveError && (
        <Notice tone="danger" icon={<AlertCircle className="size-3.5" />}>{state.resolveError}</Notice>
      )}
    </div>
  );
}
