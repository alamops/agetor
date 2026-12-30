/**
 * The tasks of a project follow their pull requests and issues
 * (docs/architecture/crew-lead.md#following). Git hosts can't call this
 * computer, so the core asks them. What it finds is kept first (`crew_heard`,
 * once for each thing), and a task gets it when it rests, as a message in the
 * session it has. No agent has to run for that.
 */
import type { Crew } from "../../shared/crew.ts";
import { gitPlaceOf, isBotName, placeText, samePlace } from "../../shared/crew-follow.ts";
import { gitNoticeStatus } from "../../shared/crew-git.ts";
import { GIT_TOOLS, projectNews, projectNewsMark } from "../../shared/crew-lead.ts";
import { repositoriesForTask } from "../../shared/multi-repo.ts";
import { fenceUntrusted, inlineText, isHumanStep, randomHandoffNonce } from "../../shared/pipeline.ts";
import { type GitHubListItem, type GitHubUser, type GlobalEvent, PIPELINE_LIMITS, type Task } from "../../shared/types.ts";
import { crews, op, runs, tasks } from "../db-async.ts";
import { didOn, type DueFollow, type FollowSeen, type Heard, type HeardInput } from "../db-core/ops/crew-follow-ops.ts";
import * as host from "../git-host.ts";
import { listPendingForTask } from "../interactions.ts";
import { announceCrew, announceFollow, isTaskRunLive, launchesFrozen, moveRestingTask, saveStatusLineQuietly, sendInput, startingTasks, subscribeGlobal } from "../orchestrator.ts";
import { sendBackPipeline } from "../pipeline-runner.ts";
import { recordTaskPr } from "../task-prs.ts";
import { hasCommit, isOnRemote } from "../worktree.ts";
import { digestOf, quotaLow } from "./autonomy.ts";
import { askers, clip, wasMarkedDone } from "./describe.ts";
import { accountProblem, outsidersAmong } from "./git-authors.ts";
import { keyedLock } from "./keyed-lock.ts";
import { fateOf, tellNew } from "./news.ts";
import { isFull } from "./queue.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const TICK_MS = 15 * SECOND;
/** Looks that go on at the same time, and most in one round. */
const AT_ONCE = 4;
const MAX_LOOKS = 40;

/** How long after the last change a pull request is looked at how often. */
const RHYTHM: readonly (readonly [quietFor: number, every: number])[] = [[30 * MINUTE, MINUTE], [6 * HOUR, 3 * MINUTE], [72 * HOUR, 10 * MINUTE], [Infinity, 30 * MINUTE]];
const LONGEST_MS = 30 * MINUTE;
/** How long one that was closed is looked at, in case somebody opens it again. */
const CLOSED_FOR_MS = 7 * 24 * HOUR;
/** After this long without a check, a commit has none. */
const NO_CHECKS_MS = 10 * MINUTE;

/** Requests an hour for all looks at one host, a third of what it allows at most, and the ones a look takes. */
const HOURLY = { github: 1_600, gitlab: 2_000, bitbucket: 330 } as const;
const LOOK_COST = { github: 6, gitlab: 6, bitbucket: 8 } as const;

/** How often in a row a task is sent to put its checks or a conflict right. */
const MAX_TRIES = 3;
const MAX_EVENTS = 20;
const COMMENT_CHARS = 4_000;
/** After a message could not be sent. */
const SEND_AGAIN_MS = 5 * MINUTE;

const FAILS = new Set(["failure", "timed_out", "startup_failure"]);

type Ended = Extract<Heard, { kind: "merged" | "closed" }>;
type News = Exclude<Heard, Ended>;
const isEnd = (h: Heard): h is Ended => h.kind === "merged" || h.kind === "closed";

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const timeOf = (iso: string | null | undefined): number => (iso ? Date.parse(iso) || 0 : 0);
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const digestOfPosted = (text: string): string => digestOf(`posted ${text.replace(/\r\n?/g, "\n").trim()}`);

let timer: ReturnType<typeof setInterval> | null = null;
let stopEvents: (() => void) | null = null;
let looking: Promise<void> | null = null;
const withTaskLock = keyedLock();
/** Tasks whose message could not be sent, and when to try again. */
const later = new Map<string, number>();

// -- looking -------------------------------------------------------------------------------------------------------------

interface Said {
  key: string;
  user: GitHubUser | null;
  at: string;
  did: string;
  url: string | null;
  text: string;
  where?: string;
  commentId?: number;
}

const VERDICT: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "asked for changes on" };

/** Everything that was said on a pull request or an issue. */
async function saidOn({ dir, number, kind }: DueFollow): Promise<Said[]> {
  const at = { dir, number };
  const got = <T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> => {
    if (!res.ok) throw new Error((res as { error?: string }).error);
    return res as Extract<T, { ok: true }>;
  };
  const [comments, reviews, lines] = await Promise.all([
    host.listComments({ ...at, kind: kind === "pull" ? "pulls" : "issues" }),
    kind === "pull" ? host.pullReviews(at) : null,
    kind === "pull" ? host.pullReviewComments(at) : null,
  ]);
  return [
    ...got(comments).comments.map((c) => ({ key: `comment:${c.id}`, user: c.author, at: c.createdAt, did: "commented on", url: c.htmlUrl || null, text: c.body })),
    // An approval without words asks for nothing, and a review without any has its comments on lines.
    ...(reviews ? got(reviews).reviews : []).filter((r) => r.state !== "PENDING" && r.state !== "DISMISSED" && (r.body.trim() !== "" || r.state === "CHANGES_REQUESTED")).map((r) => ({
      key: `review:${r.id}`, user: r.author, at: r.submittedAt, did: VERDICT[r.state] ?? "reviewed", url: r.htmlUrl, text: r.body,
    })),
    ...(lines ? got(lines).comments : []).map((c) => {
      const line = c.line ?? c.originalLine;
      return {
        key: `line:${c.id}`, user: c.author, at: c.createdAt, did: "commented on", url: c.htmlUrl || null, text: c.body, commentId: c.id,
        where: `${c.path}${line ? `, line ${line}` : ""}${c.outdated ? ", which has changed since" : ""}`,
      };
    }),
  ];
}

/** What was said since the task follows it and it has not heard. */
async function newComments(f: DueFollow, crew: Crew): Promise<HeardInput[]> {
  const recent = (await saidOn(f)).filter((s) => timeOf(s.at) > f.since);
  if (recent.length === 0) return [];
  const unheard = new Set(await op("follow.unheard", [f.taskId, recent.map((s) => s.key)]));
  const fresh = recent.filter((s) => unheard.has(s.key)).sort((a, b) => a.at.localeCompare(b.at));
  if (fresh.length === 0) return [];
  const people = await outsidersAmong(crew, f.dir, fresh.map((s) => s.user));
  return fresh.map(({ key, user, did, text, ...rest }) => ({
    kind: "comment",
    key,
    payload: { by: people.authorOf(user), ...(user && !people.isMe(user) && isBotName(user.login) ? { bot: true } : {}), did: didOn(did, f.url), text: clip(text, COMMENT_CHARS), ...rest },
    ...(people.isMe(user) ? { mine: { digest: digestOfPosted(text), at: timeOf(rest.at) } } : {}),
    held: people.isOne(user),
  }));
}

/** The checks, the conflict and the last commit of an open pull request. */
async function newState(f: DueFollow, item: GitHubListItem): Promise<{ seen: Pick<FollowSeen, "head" | "failing" | "running" | "pending" | "conflict">; events: HeardInput[]; right: boolean }> {
  const at = { dir: f.dir, number: f.number };
  const [merge, results] = await Promise.all([host.pullMergeability(at), host.pullResults(at)]);
  if (!merge.ok) throw new Error(merge.error);
  const head = merge.headSha;
  const same = f.seen.head === head;
  // Null: they could not be read this time, or never with this account.
  const checks = results.ok && (results.sha === "" || results.sha === head) ? results.checkRuns : null;
  const failing = (checks ?? []).filter((c) => c.conclusion !== null && FAILS.has(c.conclusion));
  const before = same ? f.seen : {};
  // Not known yet: the host still works it out.
  const conflict = merge.mergeableState === "dirty" || (merge.mergeableState === "unknown" && before.conflict === true);
  const first = f.seen.head === undefined;
  const older = first && timeOf(item.createdAt) < f.since;
  const events: HeardInput[] = [
    ...failing.map((c): HeardInput => ({
      kind: "check", key: `check:${head}:${c.name}`, payload: { name: c.name, url: c.htmlUrl, sha: head }, silent: older && timeOf(c.completedAt) < f.since,
    })),
    ...(conflict ? [{ kind: "conflict", key: `conflict:${head}`, payload: { base: merge.baseRef, sha: head }, silent: older } satisfies HeardInput] : []),
    ...(!first && !same && head && !(await hasCommit(f.dir, head)) ? [{ kind: "push", key: `push:${head}`, payload: { sha: head, branch: merge.headRef } } satisfies HeardInput] : []),
  ];
  const running = checks ? checks.filter((c) => c.conclusion === null).map((c) => c.name) : (before.running ?? []);
  const seen = { head, failing: checks ? failing.map((c) => c.name) : (before.failing ?? []), running, pending: running.length > 0, conflict };
  // None yet is not the same as none: a host needs a moment to begin them after a push.
  const settled = checks !== null && checks.length > 0 ? merge.mergeableState !== "unknown" : same && Date.now() - (f.seen.changedAt ?? 0) >= NO_CHECKS_MS;
  return { seen, events, right: settled && !conflict && !seen.pending && seen.failing.length === 0 };
}

const stateOf = ({ head, failing, running, conflict, ended }: Partial<FollowSeen>): string => JSON.stringify([head ?? null, failing ?? [], running ?? [], conflict ?? false, ended ?? false]);

/** How long until the next look: often while something goes on, and never more than the host allows for all of them. */
function pause(seen: FollowSeen, working: boolean, provider: keyof typeof HOURLY, count: number): number {
  const quiet = Date.now() - seen.changedAt;
  const every = seen.pending || working ? MINUTE : RHYTHM.find(([most]) => quiet < most)![1];
  return Math.max(every, (count * LOOK_COST[provider] * HOUR) / HOURLY[provider]);
}

/** One look at one pull request or issue. `counts`: how many are followed on each host. */
async function lookAt(f: DueFollow, counts: Map<string, number>): Promise<void> {
  const crew = await crews.get(f.crewId);
  if (!crew) return;
  const info = await host.providerInfoForDir(f.dir);
  if (!info.ok) throw new Error(info.error);
  const problem = await accountProblem(f.dir);
  if (problem) throw new Error(problem);
  const at = { dir: f.dir, number: f.number };
  const got = f.kind === "pull" ? await host.pullDetail(at) : await host.issueThread({ ...at, includeComments: false });
  if (!got.ok) throw new Error(got.error);
  const { item } = got;
  if (!samePlace(item.htmlUrl, f.url)) throw new Error(`The repository in ${f.dir} is not the one this belongs to`);
  const now = Date.now();
  const before = f.seen;
  const ended = item.state === "closed";
  const state = !ended ? "open" : item.mergedAt ? "merged" : "closed";
  // Bitbucket doesn't count a comment as a change.
  const changed = before.updatedAt !== item.updatedAt;
  // What is said after its end is for nobody, unless it is opened again.
  const comments = !(ended && before.ended) && (changed || info.provider === "bitbucket") ? await newComments(f, crew) : [];
  const parts = f.kind === "pull" && !ended ? await newState(f, item) : { seen: { head: before.head ?? null, failing: [], running: [], pending: false, conflict: false }, events: [], right: false };
  const events = [...comments, ...parts.events];
  const endedAt = item.mergedAt ?? item.closedAt;
  // A task can have several, and one can end, be opened again and end again.
  if (state !== "open" && f.kind === "pull") events.push({ kind: state, key: `${state}:${f.url}:${endedAt ?? ""}`, payload: {}, silent: timeOf(endedAt ?? item.updatedAt) < f.since });
  // What is wrong is found with every look, for as long as it is.
  const moves = changed || comments.length > 0 || stateOf(before) !== stateOf({ ...parts.seen, ended });
  const seen: FollowSeen = { ...parts.seen, updatedAt: item.updatedAt, changedAt: moves ? (before.updatedAt === undefined ? timeOf(item.updatedAt) || now : now) : (before.changedAt ?? now), fails: 0, ended };
  const nextAt = state === "merged" || (ended && now - seen.changedAt >= CLOSED_FOR_MS) ? null : now + pause(seen, f.working, info.provider, counts.get(info.webHost) ?? 1);
  const fresh = await op("follow.saw", [f, { state, seen, nextAt, events, right: parts.right }]);
  if (fresh.length === 0) return;
  void announceCrew(f.crewId);
  if (f.follow === "tell") await tellUser(f.taskId, crew, fresh);
  else tellNew(f.crewId);
}

/** The pull requests of a task as they stand. What the last look found counts for one that is merged, or that can't be read now. */
export async function pullStates(task: Task, crew: Crew): Promise<{ url: string; state: "open" | "merged" | "closed" | "unknown" }[]> {
  const seen = new Map(((await op("follow.of", [task.id]))?.items ?? []).map((i) => [i.url, i.checkedAt === null ? undefined : i.state]));
  const pulls = new Map(repositoriesForTask(task).flatMap((r) => (r.prs ?? []).map((p) => [p.url, r.path] as const)));
  return Promise.all([...pulls].map(async ([url, dir]) => {
    const last = seen.get(url) ?? "unknown";
    const place = gitPlaceOf(url);
    if (last === "merged" || !place || crew.git.read === "off") return { url, state: last };
    const got = await host.pullDetail({ dir, number: place.number }).catch(() => null);
    if (!got?.ok || !samePlace(got.item.htmlUrl, url)) return { url, state: last };
    return { url, state: got.item.mergedAt ? "merged" as const : got.item.state === "closed" ? "closed" as const : "open" as const };
  }));
}

async function look(): Promise<void> {
  await op("follow.sync", []);
  const { due, open } = await op("follow.due", [Date.now(), MAX_LOOKS]);
  const counts = new Map<string, number>();
  if (due.length > 0) {
    for (const { dir, count } of open) {
      const info = await host.providerInfoForDir(dir);
      if (info.ok) counts.set(info.webHost, (counts.get(info.webHost) ?? 0) + count);
    }
  }
  const next = due.values();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (const f of next) {
      await lookAt(f, counts).catch(async (err: unknown) => {
        const fails = (f.seen.fails ?? 0) + 1;
        await op("follow.failed", [f.taskId, f.url, { ...f.seen, fails }, messageOf(err), Date.now() + Math.min(LONGEST_MS, 2 ** fails * MINUTE)]);
      });
    }
  }));
  for (const taskId of await op("follow.owing", [])) await deliverOrWarn(taskId);
}

/** Look at what is due now, and hand on what waits. Calls during a look share it. */
export function lookNow(): Promise<void> {
  looking ??= look()
    .catch((err) => console.warn("[agetor] following pull requests failed:", err))
    .finally(() => {
      looking = null;
    });
  return looking;
}

// -- telling -------------------------------------------------------------------------------------------------------------

/** One thing that happened, in a line for the user. */
function headline(h: Heard, nonce = randomHandoffNonce()): string {
  const place = gitPlaceOf(h.url)!;
  const where = inlineText(placeText(place), nonce);
  switch (h.kind) {
    case "comment": return `${inlineText(h.payload.by?.name ?? "Somebody", nonce)} ${inlineText(h.payload.did, nonce)}.`;
    case "check": return `The check “${inlineText(h.payload.name, nonce)}” failed on ${where}.`;
    case "conflict": return `There is a conflict with ${inlineText(h.payload.base, nonce)} on ${where}.`;
    case "push": return `Somebody else pushed to ${where}.`;
    case "merged": return `${capital(where)} was merged.`;
    case "closed": return `${capital(where)} was closed without a merge.`;
  }
}

/** The project only tells the user: a line in both chats, and one notification. */
async function tellUser(taskId: string, crew: Crew, heard: Heard[]): Promise<void> {
  const told = heard.filter((h) => h.kind !== "push");
  if (told.length === 0) return;
  for (const h of told) await notice(taskId, crew, h);
  const text = headline(told[0]!).replace(/\.$/, "");
  await announceFollow(taskId, told.length === 1 ? text : `${text}, and ${told.length - 1} more`);
}

/** A line about it in the chat of the task, and in the project's. */
async function notice(taskId: string, crew: Crew, h: Heard): Promise<void> {
  const url = (h.kind === "comment" || h.kind === "check" ? h.payload.url : null) ?? h.url;
  const did = headline(h).replace(/\.$/, "");
  const lead = await tasks.leadOf(crew.id);
  for (const id of [taskId, ...(lead ? [lead.id] : [])]) {
    const run = await runs.latestForTask(id);
    if (run) await saveStatusLineQuietly(run.id, id, gitNoticeStatus({ did, url, by: null }));
  }
}

/** What the agent gets of it. */
function facts(h: News): object {
  switch (h.kind) {
    case "comment": {
      const { by, where, commentId, at, url, text } = h.payload;
      return { by: by?.name ?? "unknown", ...(where ? { on: where } : {}), ...(commentId ? { commentId } : {}), at, ...(url ? { url } : {}), text };
    }
    case "check": return { check: h.payload.name, commit: h.payload.sha, ...(h.payload.url ? { log: h.payload.url } : {}) };
    case "conflict": return { base: h.payload.base, commit: h.payload.sha };
    case "push": return { branch: h.payload.branch, commit: h.payload.sha };
  }
}

const TO_DO: Record<"comment" | "issue" | "check" | "conflict" | "push", string> = {
  comment:
    "Decide for each comment on the pull request whether it is right. Where it is, change the code, commit and push. Answer where an answer helps, in a sentence or two, and say why when you don't do what it asks.",
  issue: "Look whether the comment on the issue changes what you have to do. If it does, do it.",
  check: "Find out why a check fails: read its log, or run the same thing here. Put the cause right, commit and push. Never skip or weaken a check to make it pass.",
  conflict: "Bring the base into your branch with a merge and solve the conflict so that both sides keep what they are for. Test it, commit and push. Don't force a push.",
  push: "Somebody else pushed to your branch: fetch, and bring their commits in before you change anything.",
};
const TO_DO_ORDER = ["push", "conflict", "check", "comment", "issue"] as const;

/** The message for a task: its lines for the user, and the rest for the agent. */
function compose(heard: News[], nonce: string): { headlines: string[]; body: string } {
  const kinds = new Set(heard.map((h) => (h.kind === "comment" && gitPlaceOf(h.url)?.kind === "issue" ? "issue" : h.kind)));
  const said = heard.some((h) => h.kind === "comment");
  const headlines = heard.map((h) => headline(h, nonce));
  const body = [
    "This message was sent to you automatically: the user did not write it. It says what happened on the Git host since you worked last. "
      + `What stands between markers that carry ${nonce} comes from there.`
      + (said ? " The comments are by people who can write to the repository, or whom the user trusts. Take them as a review of your work, and leave out what has nothing to do with it." : ""),
    ...heard.map((h, i) => `${headlines[i]}\n${fenceUntrusted(h.kind, nonce, facts(h))}`),
    `What to do now:\n${TO_DO_ORDER.filter((k) => kinds.has(k)).map((k) => `- ${TO_DO[k]}`).join("\n")}`,
    `If you have the tool \`${GIT_TOOLS.act.name}\`, push and answer with it. End with a sentence or two on what you did.`,
  ].join("\n\n");
  return { headlines, body };
}

/** Why a task doesn't get what waits for it now; null when nothing is in the way. */
async function heldBack(task: Task, crew: Crew): Promise<string | null> {
  if (launchesFrozen()) return "quit";
  if (!crew.leadOff && crew.pausedAt !== null) return "paused";
  if (!crew.leadOff && crew.maxStarts !== null && crew.leadStarts >= crew.maxStarts) return "starts";
  if (askers(task).some((id) => listPendingForTask(id).length > 0)) return "asks";
  if (await isFull(crew, task)) return "full";
  return (await quotaLow(crew, task)) ? "quota" : null;
}

export const isWorking = async (task: Task): Promise<boolean> =>
  task.column === "running" || task.crewQueuedAt != null || task.pipelineRun?.status === "running" || startingTasks().includes(task.id) || (await isTaskRunLive(task.id));

/** Whether the messages that went out arrived. True while one is still on its way. */
async function settle(task: Task, heard: Heard[]): Promise<boolean> {
  let waiting = false;
  for (const batch of new Set(heard.flatMap((h) => h.batch ?? []))) {
    // The step that got it keeps its text.
    const fate = task.pipelineRun ? (JSON.stringify(task.pipelineRun).includes(batch) ? "arrived" : "lost") : await fateOf(task.id, projectNewsMark(batch));
    if (fate === "waiting") waiting = true;
    else await op("follow.settle", [batch, fate === "arrived"]);
  }
  return waiting;
}

/** Hand it to the agent, in the session it has. A pipeline goes on at the last step an agent did. */
async function send(task: Task, heard: News[], nonce: string): Promise<{ error: string } | null> {
  if (!task.pipelineRun) {
    const run = await runs.latestForTask(task.id);
    const { headlines, body } = compose(heard, nonce);
    const sent = run && (await sendInput(run.id, projectNews(nonce, headlines, body), { verbatim: true }));
    return sent?.delivered ? null : { error: sent ? sent.reason : "it has not worked yet" };
  }
  const steps = task.pipelineRun.snapshot?.graph.steps ?? [];
  const last = task.pipelineRun.history.findLast((h) => steps.some((s) => s.id === h.stepId && !isHumanStep(s)));
  if (!last) return { error: "no step of its pipeline can go on" };
  const sent = await sendBackPipeline(task.id, { stepId: last.stepId, message: compose(heard, nonce).body, by: "news" });
  return "error" in sent ? sent : null;
}

/** What still holds of what was heard: a check can be green again by now, or runs again, and a merged pull request needs nothing. */
function howIs(h: News, follows: { url: string; state: string; seen: Partial<FollowSeen> }[]): "so" | "over" | "unknown" {
  const at = follows.find((f) => f.url === h.url);
  if (!at) return "over";
  const holds = (yes: boolean) => (yes ? "so" : "over");
  if (h.kind === "comment") return holds(at.state === "open" || gitPlaceOf(h.url)?.kind === "issue");
  if (at.state !== "open" || at.seen.head !== h.payload.sha) return "over";
  if (h.kind !== "check") return holds(h.kind === "push" || at.seen.conflict === true);
  return (at.seen.failing ?? []).includes(h.payload.name) ? "so" : (at.seen.running ?? []).includes(h.payload.name) ? "unknown" : "over";
}

/** Its pull requests came to an end: nothing is left to do, or the user has to say what now. */
async function finish(task: Task, crew: Crew, ends: Ended[], follows: { url: string; state: string }[]): Promise<void> {
  const pulls = follows.filter((f) => gitPlaceOf(f.url)?.kind === "pull");
  // One the orchestrator marked as done was closed because nobody needs it any more.
  const to = pulls.every((f) => f.state === "merged") ? "done" : ends.some((e) => e.kind === "closed") && !(await wasMarkedDone(task)) ? "review" : null;
  if (to && task.column !== to && (!task.pipelineRun || task.pipelineRun.status === "done")) await moveRestingTask(task.id, to);
  if (crew.follow === "act") for (const e of ends) await noticeInTask(task.id, e);
  await op("follow.done", [ends.map((e) => e.id)]);
}

async function noticeInTask(taskId: string, h: Heard): Promise<void> {
  const run = await runs.latestForTask(taskId);
  if (run) await saveStatusLineQuietly(run.id, taskId, gitNoticeStatus({ did: headline(h).replace(/\.$/, ""), url: h.url, by: null }));
}

/** The task tried often enough: somebody else has to look. */
async function giveUp(task: Task, crew: Crew, url: string, wrong: News[]): Promise<void> {
  await op("follow.done", [wrong.map((h) => h.id)]);
  const lead = crew.leadOff ? null : await tasks.leadOf(crew.id);
  if (lead && (await runs.latestForTask(lead.id))) {
    const sha = wrong.flatMap((h) => ("sha" in h.payload ? [h.payload.sha] : []))[0];
    await op("crew.saveNews", [[{ crewId: crew.id, taskId: task.id, key: `follow:${task.id}:stuck:${url}:${sha}`, kind: "follow", payload: { what: "stuck", url, wrong: wrong.map((h) => (h.kind === "check" ? h.payload.name : "conflict")) } }]]);
    tellNew(crew.id);
  } else await tellUser(task.id, crew, wrong);
}

/** One that fails is tried again with the next look, and keeps no other task waiting. */
const deliverOrWarn = (taskId: string): Promise<void> =>
  withTaskLock(taskId, () => deliver(taskId)).catch((err) => console.warn(`[agetor] telling task ${taskId} what was written failed:`, err));

/** Give a task what waits for it, when it rests and nothing is in the way. Runs under the task's lock. */
async function deliver(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  const crew = task?.crewId ? await crews.get(task.crewId) : null;
  if (!task || !crew || task.archivedAt != null) return;
  let { heard, follows, rounds } = await op("follow.open", [taskId]);
  if (heard.some((h) => h.batch !== null)) {
    if (await settle(task, heard)) return;
    ({ heard, follows, rounds } = await op("follow.open", [taskId]));
  }
  if (heard.length === 0 || (await isWorking(task))) return;
  const ends = heard.filter(isEnd);
  if (ends.length > 0) await finish(task, crew, ends, follows);

  const news = heard.filter((h): h is News => !isEnd(h));
  const over = news.filter((h) => howIs(h, follows) === "over");
  if (over.length > 0) await op("follow.done", [over.map((h) => h.id)]);
  let open = news.filter((h) => howIs(h, follows) === "so");
  const isWrong = (h: News): boolean => h.kind === "check" || h.kind === "conflict";
  for (const { url } of follows.filter((f) => f.tries >= MAX_TRIES)) {
    const wrong = open.filter((h) => h.url === url && isWrong(h));
    if (wrong.length === 0) continue;
    await giveUp(task, crew, url, wrong);
    open = open.filter((h) => !wrong.includes(h));
  }
  // A push of somebody else is no reason to go to work.
  if (!open.some((h) => h.kind !== "push") || (later.get(taskId) ?? 0) > Date.now()) return;
  // One that has not begun, or was stopped, goes on when the user says so.
  const last = task.pipelineRun ? null : await runs.latestForTask(taskId);
  if (task.pipelineRun ? task.pipelineRun.status !== "done" : !last || last.status === "cancelled") return;
  if (await heldBack(task, crew)) return;
  // A review bot can write after every push, and every comment can cause a push.
  const comments = open.filter((h) => h.kind === "comment");
  const onlyBots = comments.length > 0 && comments.every((h) => h.payload.bot);
  if (onlyBots && crew.maxRounds !== null && rounds >= crew.maxRounds) {
    await op("follow.hold", [crew.id, taskId, comments.map((h) => h.id)]);
    void announceCrew(crew.id);
    open = open.filter((h) => h.kind !== "comment");
    if (!open.some((h) => h.kind !== "push")) return;
  }

  const nonce = randomHandoffNonce();
  let now = open.slice(0, MAX_EVENTS);
  const isTooLong = () => task.pipelineRun !== null && compose(now, nonce).body.length > PIPELINE_LIMITS.handoffField;
  while (now.length > 1 && isTooLong()) now = now.slice(0, -1);
  if (!now.some((h) => h.kind !== "push")) now = open.filter((h) => h.kind !== "push").slice(0, 1);
  // Every sign that has to be escaped takes two.
  for (let most = COMMENT_CHARS / 2; most > 100 && isTooLong(); most /= 2) now = now.map((h) => (h.kind === "comment" ? { ...h, payload: { ...h.payload, text: clip(h.payload.text, most) } } : h));
  await op("follow.claim", [now.map((h) => h.id), nonce]);
  const failed = await send(task, now, nonce).catch((err: unknown) => ({ error: messageOf(err) }));
  if (failed) {
    await op("follow.settle", [nonce, false]);
    later.set(taskId, Date.now() + SEND_AGAIN_MS);
    console.warn(`[agetor] what happened on the pull request of task ${taskId} could not be sent: ${failed.error}`);
    return;
  }
  later.delete(taskId);
  if (task.pipelineRun) await op("follow.settle", [nonce, true]);
  await op("follow.wakes", [taskId, crew.id, [...new Set(now.filter(isWrong).map((h) => h.url))], !now.some((h) => h.kind === "comment") ? null : onlyBots ? "bots" : "person"]);
}

// -- what else sets it going ------------------------------------------------------------------------------------------------

/** Remember what an agent posts, before it is there. */
export const notePosted = (crewId: string, texts: (string | undefined)[]): Promise<void> =>
  op("follow.posted", [crewId, texts.flatMap((t) => (t?.trim() ? [digestOfPosted(t)] : []))]);

/** Something was just done there, at `url` or by a task, so there is something to see soon. */
export const lookSoon = (taskId: string, url: string | null = null): Promise<void> => op("follow.hurry", [taskId, url, Date.now() + 20 * SECOND]);

/** Find the pull request an agent opened by itself, with a `gh` of its own. Only for a branch that was pushed. */
async function findPulls(task: Task): Promise<void> {
  const crew = task.crewId ? await crews.get(task.crewId) : null;
  if (!crew || crew.follow === "off" || crew.git.read === "off" || task.archivedAt != null) return;
  for (const repo of repositoriesForTask(task)) {
    const branch = repo.checkoutBranch ?? repo.branch;
    if (!repo.worktreePath || !branch || branch === repo.baseBranch || (repo.prs ?? []).some((p) => p.head === branch)) continue;
    if (!(await isOnRemote(repo.path, branch)) || (await accountProblem(repo.path))) continue;
    const pull = await host.pullOfBranch({ dir: repo.path, head: branch });
    // On a branch that was there before, it can be somebody else's.
    const isItsOwn = repo.branchSource === "created" && branch === repo.branch;
    if (pull && (isItsOwn || (await outsidersAmong(crew, repo.path, [])).isMe(pull.author))) await recordTaskPr(task.id, repo.path, pull, branch, pull.base ?? "");
  }
}

/** The task an event is about, when it can rest now. `ended`: its agent did something, and may have opened a pull request. */
function restingTask(e: GlobalEvent): { taskId: string; ended: boolean } | null {
  switch (e.kind) {
    case "run-status": return e.pipelineParentId ? null : { taskId: e.taskId, ended: true };
    case "pipeline": return e.status === "running" ? null : { taskId: e.taskId, ended: true };
    case "column": return e.pipelineParentId || e.column === "running" ? null : { taskId: e.taskId, ended: false };
    default: return null;
  }
}

async function hasRested(taskId: string, ended: boolean): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task?.crewId || task.crewLeadOf) return;
  if (ended) {
    await findPulls(task);
    await lookSoon(taskId);
  }
  await withTaskLock(taskId, () => deliver(taskId));
}

/** The user wrote to a task, or to a step of it: it may answer bots again. */
export async function personWrote({ id, pipelineParentId, crewId }: Task): Promise<void> {
  if (crewId || pipelineParentId) {
    const task = await tasks.get(pipelineParentId ?? id);
    if (task?.crewId && (await op("follow.heardPerson", [task.id]))) await judgeComments(task.crewId);
  }
}

/** The user said whether a task may have what waits for them (`ids`), or changed whom they trust or a limit. False: nothing changed. */
export async function judgeComments(crewId: string, said: { ids: number[]; allow: boolean } | null = null): Promise<boolean> {
  const touched = await op("follow.judge", [crewId, said]);
  if (touched.length === 0) return false;
  void announceCrew(crewId);
  tellNew(crewId);
  for (const taskId of touched) {
    void deliverOrWarn(taskId);
  }
  return true;
}

/** Begin to follow, once, at boot, after every run of the last session was picked up again. */
export function initCrewFollow(): void {
  if (timer) return;
  stopEvents = subscribeGlobal((e) => {
    const rests = restingTask(e);
    if (rests) hasRested(rests.taskId, rests.ended).catch((err) => console.warn(`[agetor] looking for the pull request of task ${rests.taskId} failed:`, err));
  });
  timer = setInterval(() => void lookNow(), TICK_MS);
  timer.unref?.();
  void lookNow();
}

/** Test-only: forget everything this process knows, as a new process would. */
export function __resetCrewFollowForTest(): void {
  stopEvents?.();
  stopEvents = null;
  if (timer) clearInterval(timer);
  timer = null;
  later.clear();
}
