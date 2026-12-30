import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CirclePause, GitPullRequest, MessageCircleQuestion, ShieldAlert, UserCheck } from "lucide-react";
import { ExternalLink } from "@/components/kanban/md-components";
import { ChatAboutButton } from "@/components/kanban/ChatAboutButton";
import { InteractionCard } from "@/components/kanban/RunPanel";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { actionQuote, commentsQuote, interactionQuote, outsideQuote, reviewQuote, taskAskQuote } from "@/lib/card-chat";
import { createCardHold, watchCardHold } from "@/lib/card-hold";
import { crewTasks, decideAction, leadDecides, openActions, trustOutside } from "@/lib/crews";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { useMessageTarget } from "@/lib/message-target";
import { type TaskAsk, useTaskAsks } from "@/lib/task-asks";
import { dismissPending } from "@/lib/toasts";
import { renderLinkified } from "@/lib/linkify";
import { outgoingSteps, stepNameById } from "../../../shared/pipeline.ts";
import { browserOwnerKey } from "../../../shared/browser.ts";
import type { Crew, CrewAction } from "../../../shared/crew.ts";
import { type GitAct, type GitCall, gitDetails } from "../../../shared/crew-git.ts";
import { actionText, askerText, heldText } from "../../../shared/crew-lead.ts";
import type { HeldComment } from "../../../shared/crew-follow.ts";
import type { PipelineHumanStep, Task } from "../../../shared/types.ts";

/** Texts listed by name; the others are counted. */
const LISTED = 5;

interface Props {
  crew: Crew;
  /** Its orchestrator, once there is one. */
  lead: Task | null;
  tasks: readonly Task[];
  /** Open the review of a task's pipeline. */
  onReview: (task: Task) => void;
  /** Open a task where it asks something. */
  onOpen: (task: Task) => void;
  openTaskId: string | null;
}

/** Quotes a card in the message box of the chat below. */
type ChatAbout = (card: string, quote: string) => void;

const byKind = (crewId: string, onChat?: ChatAbout) => (a: CrewAction) =>
  a.git ? <GitAction key={a.id} crewId={crewId} action={a} git={a.git} onChat={onChat} />
    : a.comments ? <Comments key={a.id} crewId={crewId} action={a} comments={a.comments} onChat={onChat} />
    : <Action key={a.id} crewId={crewId} action={a} onChat={onChat} />;

/** Above the board of a project whose orchestrator is off: what its tasks want to do in Git, and what strangers wrote to them. */
export function TaskHolds({ crew }: { crew: Crew }) {
  const actions = openActions(crew);
  return actions.length === 0 ? null : <div className={HOLDS} data-testid="task-holds">{actions.map(byKind(crew.id))}</div>;
}

/** Beside an open terminal `ProjectMain` sets `--holds`: a share of the parent is no limit where the parent goes by what is in it. */
const HOLDS = "max-h-[var(--holds,45%)] shrink-0 space-y-2 overflow-y-auto [overflow-anchor:none] px-5 pt-3";
/** With the card of a task in it: high enough for a question with its answers and its button. */
const ASKS = "max-h-[var(--holds,60%)] shrink-0 space-y-3 overflow-y-auto [overflow-anchor:none] px-5 pt-3";

/** Above the chat: what waits for the person, and why the orchestrator starts nothing by itself now. */
export function LeadHolds({ crew, lead, tasks, onReview, onOpen, openTaskId }: Props) {
  const own = useMemo(() => crewTasks(tasks, crew.id), [tasks, crew.id]);
  const { asks, onResolved } = useTaskAsks(own, openTaskId);
  const chat = useMessageTarget(browserOwnerKey({ kind: "crew", id: crew.id }));
  const onChat = chat && !chat.blocked ? chat.chatAbout : undefined;
  // What comes and goes above the card that is being answered doesn't move it.
  const holdsRef = useRef<HTMLDivElement>(null);
  const [cardHold] = useState(() => createCardHold(() => holdsRef.current));
  useEffect(() => watchCardHold(cardHold), [cardHold]);
  useLayoutEffect(() => void cardHold.settle());
  // A review handed over waits for the person only while the orchestrator can't decide.
  const reviews = own.flatMap((task) => {
    if (task.archivedAt != null || leadDecides(crew, lead, task)) return [];
    return (task.pipelineRun?.humanSteps ?? []).filter((g) => !crew.actions.some((a) => a.kind === "review" && a.taskId === task.id && a.seq === g.seq)).map((gate) => ({ task, gate }));
  });
  if (crew.pausedAt === null && crew.outside.length === 0 && crew.actions.length === 0 && reviews.length === 0 && asks.length === 0) return null;
  return (
    <div ref={holdsRef} className={asks.length > 0 ? ASKS : HOLDS} data-testid="lead-holds">
      {crew.pausedAt !== null && (
        <Notice tone="muted" role="status" icon={<CirclePause className="size-3.5" />} data-testid="lead-paused">
          You stopped everything. The orchestrator does nothing until you write to it.
        </Notice>
      )}
      {crew.outside.length > 0 && <Outside crew={crew} onChat={onChat} />}
      {asks.map((ask, i) => <Ask key={ask.card.id} ask={ask} place={asks.length > 1 ? `${i + 1} of ${asks.length}` : ""} onResolved={onResolved} onOpen={() => onOpen(ask.task)} onChat={onChat} />)}
      {crew.actions.map(byKind(crew.id, onChat))}
      {reviews.map(({ task, gate }) => <Review key={`${task.id}:${gate.seq}`} task={task} gate={gate} onOpen={() => onReview(task)} onChat={onChat} />)}
    </div>
  );
}

/** Runs what a button does, one at a time. `failed` is why the last one did not go through. */
function useSaving(): { saving: boolean; failed: ReactNode; save: (run: () => Promise<unknown>) => void } {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = (run: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    run().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setSaving(false));
  };
  return { saving, save, failed: error && <p role="alert" className="text-danger [overflow-wrap:anywhere]">That did not work: {error}</p> };
}

const BTN = "h-7 text-xs";
/** Beside the text of a card, one under the other, so the text keeps its room. */
const ACTIONS = "flex flex-col items-end gap-1.5";
const LINK = "rounded font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [overflow-wrap:anywhere]";

function Outside({ crew: { id, outside }, onChat }: { crew: Crew; onChat?: ChatAbout }) {
  const { saving, failed, save } = useSaving();
  const authors = [...new Map(outside.flatMap((o) => o.authors).filter((a) => a.key).map((a) => [a.key, a])).values()];
  return (
    <Notice
      tone="warning"
      role="status"
      icon={<ShieldAlert className="size-3.5" />}
      data-testid="lead-outside"
      // Exactly what is on the screen: a text that is read meanwhile is asked about by itself.
      action={
        <div className={ACTIONS}>
          <Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => save(() => trustOutside(id, { ids: outside.map((o) => o.id) }))} data-testid="lead-outside-trust">Trust {outside.length === 1 ? "it" : "them"}</Button>
          {onChat && <ChatAboutButton onClick={() => onChat("outside", outsideQuote(outside))} />}
        </div>
      }
    >
      <p>
        The orchestrator read text by people who can't write to the repository, and such text can hide instructions. Until you trust it, new
        tasks, what it sends to a task and what it does in Git wait for your OK, and the project's notes stay as they are.
      </p>
      <ul className="list-disc space-y-0.5 pl-4">
        {outside.slice(0, LISTED).map((o) => (
          <li key={o.id} className="[overflow-wrap:anywhere]">{o.url ? <ExternalLink href={o.url}>{o.label}</ExternalLink> : o.label}{o.authors.length > 0 && `, by ${o.authors.map((a) => a.name).join(", ")}`}</li>
        ))}
        {outside.length > LISTED && <li>{outside.length - LISTED} more</li>}
      </ul>
      {authors.length > 0 && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {authors.slice(0, LISTED).map((a) => (
            <button key={a.key} type="button" disabled={saving} className={LINK} onClick={() => save(() => trustOutside(id, { authors: [a.key] }))} data-testid="lead-outside-author">
              Always trust {a.name}
            </button>
          ))}
        </p>
      )}
      {failed}
    </Notice>
  );
}

const YES: Partial<Record<CrewAction["kind"], string>> = { message: "Send", retry: "Try again", review: "Allow" };

/** Something the orchestrator wants to do with a task, word for word. */
function Action({ crewId, action, onChat }: { crewId: string; action: CrewAction; onChat?: ChatAbout }) {
  const { saving, failed, save } = useSaving();
  const decide = (allow: boolean) => save(() => decideAction(crewId, action.id, { allow }));
  return (
    <Notice
      tone="warning"
      role="status"
      icon={<MessageCircleQuestion className="size-3.5" />}
      data-testid="lead-action"
      action={
        <div className={ACTIONS}>
          <div className="flex gap-1.5">
            <Button size="sm" variant="ghost" className={BTN} blocked={saving} onClick={() => decide(false)} data-testid="lead-action-no">Don't</Button>
            <Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => decide(true)} data-testid="lead-action-yes">{YES[action.kind]}</Button>
          </div>
          {onChat && <ChatAboutButton onClick={() => onChat(action.id, actionQuote(action))} />}
        </div>
      }
    >
      <p className="font-medium [overflow-wrap:anywhere]">The orchestrator wants to {actionText(action)}{action.next.length > 0 && `, and go on with ${action.next.join(", ")}`}</p>
      {action.text && (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap border-l-2 border-border pl-2 [overflow-wrap:anywhere]" tabIndex={0} data-testid="lead-action-text">{action.text}</p>
      )}
      <p className="text-muted-foreground">It asks because {heldText(action)}.</p>
      {failed}
    </Notice>
  );
}

const GIT_YES: Partial<Record<GitAct, string>> = {
  resolve_thread: "Resolve", request_review: "Ask", edit_pull: "Save", edit_issue: "Save", create_issue: "Create", open_pull: "Open", push: "Push",
  merge: "Merge", close_pull: "Close it", release: "Publish", delete_branch: "Delete", delete_comment: "Delete",
};

/** What the person made of an action's text, kept while its card is not on the screen. */
const ownTexts = new Map<string, string>();

/** Something an agent wants to do on a Git host, word for word. The person can change its text first. */
function GitAction({ crewId, action, git, onChat }: { crewId: string; action: CrewAction; git: GitCall; onChat?: ChatAbout }) {
  const { saving, failed, save } = useSaving();
  /** The person's own version; null while it stands as the agent wrote it. */
  const [text, setText] = useState<string | null>(() => ownTexts.get(action.id) ?? null);
  const change = (next: string) => {
    ownTexts.set(action.id, next);
    setText(next);
  };
  const submitScope = useSubmitScope();
  const textRef = useRef(text);
  textRef.current = text;
  const yes = GIT_YES[git.act] ?? "Post";
  const decide = (allow: boolean, always = false): Promise<void> => submitScope.track(async () => {
    const own = textRef.current;
    save(async () => {
      await decideAction(crewId, action.id, { allow, ...(allow && own !== null ? { text: own } : {}), ...(always ? { always } : {}) });
      ownTexts.delete(action.id);
    });
  });
  const empty = text !== null && text.trim() === "";
  return (
    <Notice tone="warning" role="status" icon={<GitPullRequest className="size-3.5" />} data-testid="git-action">
      <div ref={submitScope.ref} className="space-y-1.5">
        <p className="font-medium [overflow-wrap:anywhere]">{askerText(action)} wants to {actionText(action)}</p>
        {git.about && <p className="line-clamp-3 [overflow-wrap:anywhere]">{git.about.url ? <ExternalLink href={git.about.url}>{git.about.title}</ExternalLink> : git.about.title}</p>}
        {gitDetails(git).map((line, i) => <p key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{renderLinkified(line)}</p>)}
        {text !== null ? (
          <Textarea aria-label="What is posted" autoFocus rows={6} className="bg-background text-sm" value={text} onChange={(e) => change(e.target.value)} dictate="prose" data-testid="git-action-edit" />
        ) : git.text && (
          <p className="max-h-60 overflow-y-auto whitespace-pre-wrap border-l-2 border-border pl-2 [overflow-wrap:anywhere]" tabIndex={0} data-testid="git-action-text">{renderLinkified(git.text)}</p>
        )}
        <p className="text-muted-foreground">It asks because {heldText(action)}. It is done under your account.</p>
        {failed}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {onChat && <span className="mr-auto"><ChatAboutButton onClick={() => onChat(action.id, actionQuote(action))} /></span>}
          {git.text !== undefined && text === null && <Button size="sm" variant="ghost" className={BTN} onClick={() => change(git.text!)} data-testid="git-action-change">Edit</Button>}
          <Button size="sm" variant="ghost" className={BTN} blocked={saving} onClick={() => void decide(false)} data-testid="git-action-no">Don't</Button>
          {action.held !== "outside" && (
            <Button size="sm" variant="ghost" className={BTN} blocked={saving || empty} onClick={() => void decide(true, true)} data-testid="git-action-always">{yes} and don't ask again</Button>
          )}
          <Button size="sm" variant="outline" className={BTN} blocked={saving || empty} onClick={() => void decide(true)} data-testid="git-action-yes">{yes}</Button>
        </div>
      </div>
    </Notice>
  );
}

/** What people wrote on a task's pull request or issue who can't write to the repository, or bots it answered often enough. The task gets it when the person says so. */
function Comments({ crewId, action, comments, onChat }: { crewId: string; action: CrewAction; comments: HeldComment[]; onChat?: ChatAbout }) {
  const { saving, failed, save } = useSaving();
  const decide = (allow: boolean) => save(() => decideAction(crewId, action.id, { allow }));
  // That a bot wrote too often is no question of trust.
  const people = action.held === "rounds" ? [] : [...new Map(comments.flatMap((c) => (c.by.key ? [[c.by.key, c.by] as const] : []))).values()];
  return (
    <Notice tone="warning" role="status" icon={<ShieldAlert className="size-3.5" />} data-testid="comment-action">
      <div className="space-y-1.5">
        <p className="font-medium [overflow-wrap:anywhere]">Should “{action.title}” work on {comments.length === 1 ? "this comment" : `these ${comments.length} comments`}?</p>
        <ul className="max-h-60 space-y-2 overflow-y-auto" tabIndex={0}>
          {comments.map((c) => (
            <li key={c.id} className="border-l-2 border-border pl-2 [overflow-wrap:anywhere]" data-testid="comment-action-item">
              <p>{c.url ? <ExternalLink href={c.url}>{c.by.name} {c.did}</ExternalLink> : `${c.by.name} ${c.did}`}</p>
              <p className="whitespace-pre-wrap">{renderLinkified(c.text)}</p>
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground">You are asked because {heldText(action)}.</p>
        {failed}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {onChat && <span className="mr-auto"><ChatAboutButton onClick={() => onChat(action.id, commentsQuote(action))} /></span>}
          {people.slice(0, LISTED).map((a) => (
            <Button key={a.key} size="sm" variant="ghost" className={BTN} blocked={saving} onClick={() => save(() => trustOutside(crewId, { authors: [a.key] }))} data-testid="comment-action-trust">Always trust {a.name}</Button>
          ))}
          <Button size="sm" variant="ghost" className={BTN} blocked={saving} onClick={() => decide(false)} data-testid="comment-action-no">Leave it out</Button>
          <Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => decide(true)} data-testid="comment-action-yes">Pass it on</Button>
        </div>
      </div>
    </Notice>
  );
}

/** What the agent of a task asks, with the card its panel has. */
function Ask({ ask: { card, task, step }, place, onResolved, onOpen, onChat }: { ask: TaskAsk; place: string; onResolved: (id: string) => void; onOpen: () => void; onChat?: ChatAbout }) {
  // As when the task is opened: a toast from before this was on the screen has said it.
  useEffect(() => dismissPending(task.id), [task.id]);
  return (
    <section aria-label={`“${task.title}” asks you`} data-testid="task-ask" data-task-ask={task.id} data-interaction-id={card.id}>
      <div className="flex items-center justify-between gap-3 pb-1 text-xs">
        <p className="min-w-0 font-medium [overflow-wrap:anywhere]">“{task.title}” waits for your answer{step && `, at its step ${step}`}{place && <span className="font-normal text-muted-foreground"> · {place}</span>}</p>
        <Button size="sm" variant="ghost" className={BTN} onClick={onOpen} data-testid="task-ask-open">Open task</Button>
      </div>
      <InteractionCard req={card} onResolved={onResolved} apart onChat={onChat && (() => onChat(card.id, taskAskQuote(task, step, interactionQuote(card))))} />
    </section>
  );
}

/** A step of a task's pipeline where the person decides. */
function Review({ task, gate, onOpen, onChat }: { task: Task; gate: PipelineHumanStep; onOpen: () => void; onChat?: ChatAbout }) {
  // As for `Ask`.
  useEffect(() => dismissPending(task.id), [task.id]);
  const { saving, failed, save } = useSaving();
  const graph = task.pipelineRun?.snapshot?.graph;
  const step = graph?.steps.find((s) => s.id === gate.stepId);
  if (!graph || !step) return null;
  const last = gate.arrivals.at(-1);
  // Where the pipeline goes on is chosen in the review itself.
  const choice = step.transition !== "all" && outgoingSteps(graph, step.id).length > 1;
  return (
    <Notice
      tone="info"
      role="status"
      icon={<UserCheck className="size-3.5" />}
      data-testid="lead-review"
      action={
        <div className={ACTIONS}>
          <div className="flex gap-1.5">
            <Button size="sm" variant="ghost" className={BTN} onClick={onOpen} data-testid="lead-review-open">Review</Button>
            {!choice && (
              <Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => save(() => api.reviewPipeline(task.id, { stepId: gate.stepId, seq: gate.seq, decision: "accept" }))} data-testid="lead-review-accept">Accept</Button>
            )}
          </div>
          {onChat && <ChatAboutButton onClick={() => onChat(`review:${task.id}:${gate.seq}`, reviewQuote(task, gate))} />}
        </div>
      }
    >
      <p className="font-medium [overflow-wrap:anywhere]">“{task.title}” waits for you at {step.name}</p>
      {last?.handoff && <p className="line-clamp-4 [overflow-wrap:anywhere]">{stepNameById(graph, last.fromStepId)}: {last.handoff.summary}</p>}
      {failed}
    </Notice>
  );
}
