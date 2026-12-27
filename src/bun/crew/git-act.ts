/**
 * `git_act`: how the orchestrator of a project and its tasks do something on a
 * Git host (docs/architecture/crew-lead.md#acting-in-git): comment, review,
 * open a pull request, merge. The core does it with the account the user
 * connected, so the agent never holds a token.
 *
 * What the project's permissions leave to the user waits as a `CrewAction` of
 * the kind `git`, which holds the whole call: what the user is shown is what
 * is done, with the text as they left it.
 */
import type { Crew, CrewAction, CrewActionHold } from "../../shared/crew.ts";
import {
  GIT_ACT_NAMES, GIT_GRANT_TEXT, GIT_MERGE_METHODS, GIT_VERDICTS, type GitCall, type GitFields, gitDid, gitNoticeStatus, parseGitAct, ruleOf, withGitText,
} from "../../shared/crew-git.ts";
import { worksOnOutside } from "../../shared/crew-lead.ts";
import { repositoriesForTask } from "../../shared/multi-repo.ts";
import type { GitHubPullReviewEvent, Task, TaskRepository } from "../../shared/types.ts";
import { type ToolAnswer, toolText } from "../agent-mcp.ts";
import { op, runs, tasks } from "../db-async.ts";
import * as host from "../git-host.ts";
import { announceCrew, saveStatusLineQuietly } from "../orchestrator.ts";
import { pullTargets } from "../pr-targets.ts";
import { recordTaskPr } from "../task-prs.ts";
import { gitDeleteRemoteBranch, gitPush, hasUncommittedChanges } from "../worktree.ts";
import { lookSoon, notePosted } from "./follow.ts";
import { isPublic } from "./git-authors.ts";
import { repositoryOf } from "./git-read.ts";
import { tellAction } from "./news.ts";

const NAMES = { type: "array", items: { type: "string" } };

export const GIT_ACT_ARGS = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: GIT_ACT_NAMES,
      description:
        "`comment`: on, number, text. `reply` to a comment on a line: number, commentId, text. `review` a pull request: number, verdict, and text or lines. "
        + "`resolve_thread`: number, commentId of its first comment. `request_review`: number, people. `edit_pull` and `edit_issue`: number and what changes. "
        + "`create_issue`: title, text. `open_pull` pushes the branch of a task and opens its pull request: title, text; for a branch that has one it only pushes. `push`: only the push. "
        + "`merge`: number, method. `close_pull`: number, and a text that says why. `release`: tag, title, text. `delete_branch`: branch. `delete_comment`: on, commentId. "
        + "`resolve_thread`, `request_review`, `release` and `delete_comment` work only on GitHub.",
    },
    repository: { type: "string", description: "A folder of the project. Omit it when there is only one repository." },
    number: { type: "integer", minimum: 1, description: "The issue or pull request." },
    on: { type: "string", enum: ["issue", "pull", "line"], description: "For `comment`: what `number` is, `issue` or `pull`. For `delete_comment`: `line` for a comment on a line of a pull request." },
    commentId: { type: "integer", minimum: 1, description: "The `id` that `git_read` shows." },
    title: { type: "string" },
    text: { type: "string", description: "What is posted, in Markdown, word for word." },
    verdict: { type: "string", enum: GIT_VERDICTS },
    lines: {
      type: "array",
      description: "For `review`: comments on lines of the diff.",
      items: {
        type: "object",
        properties: {
          file: { type: "string" },
          line: { type: "integer", minimum: 1, description: "Its number in the new file." },
          old: { type: "boolean", description: "True for a line that was removed; `line` is then its number in the old file." },
          text: { type: "string" },
        },
        required: ["file", "line", "text"],
      },
    },
    labels: { ...NAMES, description: "All labels it has afterwards, not only new ones." },
    assignees: { ...NAMES, description: "Everybody it is assigned to afterwards." },
    people: { ...NAMES, description: "For `request_review`: the accounts to ask." },
    state: { type: "string", enum: ["open", "closed"], description: "For `edit_issue`: close it or open it again." },
    base: { type: "string", description: "For `open_pull`: the branch it goes into. Omit it for the one the task started from. For `release`: what it is made from." },
    draft: { type: "boolean" },
    method: { type: "string", enum: GIT_MERGE_METHODS, description: "`merge` when omitted. A repository can allow only some." },
    branch: { type: "string" },
    tag: { type: "string" },
    taskId: { type: "string", description: "For `open_pull` and `push`: the task whose branch it is." },
  },
  required: ["action"],
};

/** Who does something: a task of the project, or its orchestrator. `speaker` is whose agent said so, a step for a pipeline. */
export interface GitActor {
  who: Task;
  speaker: Task;
}

/** `isOver`: what was asked for is not there any more, so asking the host again changes nothing. */
type Failed = { error: string; isOver?: true };
interface Done {
  url: string | null;
  /** More to know about it, for the agent. */
  note?: string;
}

const failed = (error: string): Failed => ({ error });
const isLead = (who: Task): boolean => who.crewLeadOf != null;

/** The branch a task works on, in the repository `asked` when it has several. */
async function branchOf(crew: Crew, taskId: string, asked: unknown): Promise<{ task: Task; repo: TaskRepository & { worktreePath: string }; branch: string } | Failed> {
  const task = await tasks.get(taskId);
  if (!task || task.crewId !== crew.id || task.pipelineParentId) return failed("this project has no task with that id");
  if (task.archivedAt != null) return failed("this task is archived, and its checkout is gone");
  const all = repositoriesForTask(task);
  const name = typeof asked === "string" ? asked.trim().replace(/(.)\/+$/, "$1") : "";
  const found = name ? all.filter((r) => r.name === name || r.path === name || r.worktreePath === name) : all;
  if (found.length !== 1) return failed(`say which repository of the task: ${all.map((r) => r.name).join(", ")}`);
  const repo = found[0]!;
  const { worktreePath } = repo;
  const branch = repo.checkoutBranch ?? repo.branch;
  if (!worktreePath || !branch) return failed("this task has no branch of its own: it works in the folder itself, or has not started");
  return { task, repo: { ...repo, worktreePath }, branch };
}

/** The repository as its host calls it, or why nothing can be done there. */
async function namedOnHost(dir: string): Promise<{ repo: string } | Failed> {
  const info = await host.providerInfoForDir(dir);
  return info.ok ? { repo: `${info.owner}/${info.name}` } : failed(info.error);
}

/** The branch a pull request goes into, and none of those a task may push to. */
async function targetsOf(dir: string, branch: string, repo?: TaskRepository) {
  const got = await pullTargets({ dir, heads: [], storedBase: repo?.baseBranch, storedBaseSha: repo?.baseRef, liveHead: branch, listBranches: false });
  if (!got.ok) return failed(got.error);
  const { storedBase, defaultBranch } = got;
  return { defaultBranch, base: storedBase && storedBase.onRemote !== false && storedBase.stale !== true ? storedBase.name : defaultBranch };
}

/** Everything the call needs that the agent did not say, looked up now, so that it is complete when the user sees it. */
async function complete(crew: Crew, asked: { act: GitCall["act"] } & GitFields, repository: unknown): Promise<GitCall | Failed> {
  if (asked.act === "open_pull" || asked.act === "push") {
    const at = await branchOf(crew, asked.taskId!, repository);
    if ("error" in at) return at;
    const dir = at.repo.worktreePath;
    const [named, targets] = [await namedOnHost(dir), await targetsOf(dir, at.branch, at.repo)];
    if ("error" in named) return named;
    if ("error" in targets) return targets;
    if (at.branch === targets.defaultBranch || at.branch === at.repo.baseBranch) return failed(`the checkout is on ${at.branch}, which is not a branch of its own`);
    if (asked.act === "push") return { ...asked, dir, ...named, branch: at.branch };
    const base = asked.base ?? targets.base;
    return base ? { ...asked, dir, ...named, branch: at.branch, base } : failed("say with `base` which branch it goes into");
  }
  const at = await repositoryOf(repository, crew);
  if ("error" in at) return at;
  const { dir } = at;
  const named = await namedOnHost(dir);
  if ("error" in named) return named;
  const call: GitCall = { ...asked, dir, ...named };
  if (call.act === "delete_branch") {
    const targets = await targetsOf(dir, "");
    if ("error" in targets) return targets;
    if (targets.defaultBranch === null || call.branch === targets.defaultBranch) return failed(`${call.branch} may be the main branch of the repository, so it stays`);
  }
  if (call.act === "delete_comment") {
    const comment = await host.readComment({ dir, commentId: call.commentId!, kind: call.on === "line" ? "review" : "issue" });
    if (!comment.ok) return failed(comment.error);
    return { ...call, about: { title: comment.text.slice(0, 500), url: comment.url } };
  }
  if (call.number === undefined) return call;
  const place = { dir, number: call.number };
  const issue = call.act === "edit_issue" || call.on === "issue";
  const item = issue ? await host.issueThread(place) : await host.pullDetail(place);
  if (!item.ok) return failed(item.error);
  call.about = { title: item.item.title, url: item.item.htmlUrl };
  // It has no such state, and the lines would be posted before it says so.
  if (call.act === "review" && call.verdict === "request_changes") {
    const info = await host.providerInfoForDir(dir);
    if (info.ok && info.provider === "gitlab") return failed("GitLab can't ask for changes: take the verdict `comment` and say in the text what has to change");
  }
  if (call.act !== "merge") return call;
  const state = await host.pullMergeability(place);
  if (!state.ok) return failed(state.error);
  if (state.merged) return failed("it is merged already");
  return { ...call, method: call.method ?? "merge", base: state.baseRef, head: state.headSha };
}

const EVENT: Record<NonNullable<GitCall["verdict"]>, GitHubPullReviewEvent> = { approve: "APPROVE", request_changes: "REQUEST_CHANGES", comment: "COMMENT" };

async function review(call: GitCall): Promise<{ ok: true } | { ok: false; error: string }> {
  const at = { dir: call.dir, number: call.number! };
  const lines = (call.lines ?? []).map((l) => ({ path: l.file, line: l.line, side: l.old ? ("LEFT" as const) : ("RIGHT" as const), body: l.text }));
  const verdict = { ...at, event: EVENT[call.verdict!], ...(call.text ? { body: call.text } : {}) };
  const info = await host.providerInfoForDir(call.dir);
  if (info.ok && info.provider === "github") return host.pullReview({ ...verdict, comments: lines });
  // The others know no review that carries comments: they go out one by one.
  for (const [i, line] of lines.entries()) {
    const posted = await host.pullLineComment({ ...at, ...line });
    if (!posted.ok) return { ok: false, error: `${posted.error} (${i} of ${lines.length} comments on lines were posted, and no verdict)` };
  }
  return call.verdict === "comment" && !call.text ? { ok: true } : host.pullReview(verdict);
}

async function openPull(call: GitCall): Promise<Done | Failed> {
  const { dir, branch, base, taskId } = call;
  const pushed = await gitPush(dir, branch!);
  if (!pushed.ok) return failed(`the branch could not be pushed: ${pushed.error}`);
  const note = (await hasUncommittedChanges(dir)) ? "The checkout has changes that are not committed, and they are not part of it." : undefined;
  if (call.act === "push") return { url: null, ...(note ? { note } : {}) };
  const made = await host.pullCreate({ dir, title: call.title!, head: branch!, base: base!, ...(call.text ? { body: call.text } : {}), ...(call.draft ? { draft: true } : {}) });
  if (made.ok) {
    await recordTaskPr(taskId!, dir, made.item, branch!, base!);
    return { url: made.item.htmlUrl, note: [`It is number ${made.item.number}.`, note].filter(Boolean).join(" ") };
  }
  if (made.code !== "already-exists") return failed(`the branch is pushed, but the pull request could not be opened: ${made.error}`);
  const url = made.existingUrl ?? null;
  if (url) await recordTaskPr(taskId!, dir, { htmlUrl: url, number: Number(/(\d+)\/?$/.exec(url)?.[1]) || (null as never) }, branch!, base!);
  return { url, note: ["The branch had a pull request already, which has the new commits now. Its title and text are as they were.", note].filter(Boolean).join(" ") };
}

/** Do it. */
async function perform(call: GitCall): Promise<Done | Failed> {
  const { dir, text } = call;
  const at = { dir, number: call.number ?? 0 };
  const where = call.about?.url ?? null;
  const body = text === undefined ? {} : { body: text };
  const done = (res: { ok: true } | { ok: false; error: string }, url = where): Done | Failed => (res.ok ? { url } : failed(res.error));
  const changes = { ...(call.title === undefined ? {} : { title: call.title }), ...body, ...(call.labels ? { labels: call.labels } : {}), ...(call.assignees ? { assignees: call.assignees } : {}) };
  switch (call.act) {
    case "comment": {
      const res = await host.createComment({ ...at, kind: call.on === "issue" ? "issues" : "pulls", body: text! });
      return done(res, res.ok ? res.comment.htmlUrl || where : where);
    }
    case "reply": {
      const res = await host.pullLineCommentReply({ ...at, commentId: call.commentId!, body: text! });
      return done(res, res.ok ? res.comment.htmlUrl || where : where);
    }
    case "review": return done(await review(call));
    case "resolve_thread": return done(await host.resolveThread({ ...at, commentId: call.commentId! }));
    case "request_review": return done(await host.requestReviewers({ ...at, reviewers: call.people! }));
    case "edit_pull": return done(await host.issueUpdate({ ...at, kind: "pulls", ...changes }));
    case "edit_issue": return done(await host.issueUpdate({ ...at, kind: "issues", ...changes, ...(call.state ? { state: call.state } : {}) }));
    case "create_issue": {
      const res = await host.issueCreate({ dir, ...changes, title: call.title! });
      return res.ok ? { url: res.item.htmlUrl, note: `It is number ${res.item.number}.` } : failed(res.error);
    }
    case "open_pull":
    case "push": return openPull(call);
    case "merge": {
      const now = await host.pullMergeability(at);
      if (!now.ok) return failed(now.error);
      if (now.headSha !== call.head) return { ...failed("it has got new commits since you asked: look at them first"), isOver: true };
      if (now.baseRef !== call.base) return { ...failed(`it goes into ${now.baseRef} now, and not into ${call.base}: ask again`), isOver: true };
      return done(await host.pullMerge({ ...at, method: call.method!, ...(call.head ? { sha: call.head } : {}) }));
    }
    case "close_pull": return done(await host.pullClose({ ...at, ...(text ? { comment: text } : {}) }));
    case "release": {
      const res = await host.releaseCreate({
        dir, tagName: call.tag!, ...(call.title ? { name: call.title } : {}), ...body, ...(call.base ? { targetCommitish: call.base } : {}), ...(call.draft ? { draft: true } : {}),
      });
      return done(res, res.ok ? res.release.htmlUrl : null);
    }
    case "delete_branch": return done(await gitDeleteRemoteBranch(dir, call.branch!), null);
    case "delete_comment": return done(await host.deleteComment({ dir, commentId: call.commentId!, kind: call.on === "line" ? "review" : "issue" }), null);
  }
}

/** Do it, and write into the chat that it was done, with a link. */
async function carryOut(crewId: string, call: GitCall, { who, speaker }: GitActor): Promise<Done | Failed> {
  await notePosted(crewId, [call.text, ...(call.lines ?? []).map((l) => l.text)]);
  const done = await perform(call).catch((err: unknown) => failed(err instanceof Error ? err.message : String(err)));
  if ("error" in done) return done;
  await lookSoon(call.taskId ?? who.id, call.about?.url ?? null);
  const line = gitNoticeStatus({ did: gitDid(call), url: done.url, by: isLead(who) ? null : who.title });
  const lead = isLead(who) ? null : await tasks.leadOf(crewId);
  for (const at of [speaker, ...(lead ? [lead] : [])]) {
    const run = await runs.latestForTask(at.id);
    if (run) await saveStatusLineQuietly(run.id, at.id, line);
  }
  return done;
}

/** What keeps this from being done without the user, as things stand; null when nothing does. `off` counts as asking: the
 *  user may still agree to something that waited when they turned it off. */
export async function gitHold(crew: Crew, call: GitCall, who: Task): Promise<Extract<CrewActionHold, "outside" | "git" | "public"> | null> {
  if (isLead(who) ? crew.outside.length > 0 : worksOnOutside(who)) return "outside";
  const level = crew.git[ruleOf(call.act).grant];
  if (level === "allowed") return null;
  if (level !== "public") return "git";
  return (await isPublic(call.dir)) ? "public" : null;
}

const WHY = {
  outside: "you read text from outside that the user has not trusted",
  git: "the user looks at this first in this project",
  public: "everybody can read this repository, so the user looks at it first",
} as const;

/** How long an answer waits for the Git host. It goes on, and the outcome is told as news. */
const ANSWER_MS = 45_000;

/** Tell the orchestrator what became of something that was not done while its agent waited. */
const tell = (crewId: string, action: CrewAction | (Pick<CrewAction, "taskId"> & { git: GitCall }), result: Done | Failed): Promise<void> =>
  tellAction(crewId, { kind: "git", taskId: action.taskId, git: action.git, text: action.git!.text ?? "", step: null, decision: null, next: [], seq: null },
    "error" in result ? result.error : null, "error" in result ? undefined : [result.url, result.note].filter(Boolean).join(" ") || "done");

export async function gitAct(args: Record<string, unknown>, crew: Crew, actor: GitActor): Promise<ToolAnswer> {
  const { who } = actor;
  const refuse = (why: string) => toolText(`Nothing was done: ${why}.`, true);
  // A task has only its own branch.
  const wants = args.action === "open_pull" || args.action === "push" ? { ...args, ...(isLead(who) ? {} : { taskId: who.id }) } : args;
  const asked = parseGitAct(wants);
  if ("error" in asked) return refuse(asked.error);
  const { grant } = ruleOf(asked.value.act);
  if (crew.git[grant] === "off") return refuse(`the user turned "${GIT_GRANT_TEXT[grant].label}" off for this project. Tell them if it is needed`);
  if (isLead(who) && crew.pausedAt !== null) return toolText("The user stopped everything in this project: do nothing until they write to you.", true);
  const call = await complete(crew, asked.value, args.repository);
  if ("error" in call) return refuse(call.error);
  const held = await gitHold(crew, call, who);
  if (held) {
    await op("crew.holdAction", [crew.id, { kind: "git", taskId: who.id, git: call, text: call.text ?? "", step: null, decision: null, next: [], seq: null }, held]);
    void announceCrew(crew.id);
    return toolText(`It waits for the user's OK, on a card in the project: ${WHY[held]}. It is done when they agree. ${
      isLead(who) ? "You are told what became of it." : "Don't do it in another way. Go on with the rest of your work, and say at its end that this waits."}`);
  }
  const doing = carryOut(crew.id, call, actor);
  const soon = await Promise.race([doing, new Promise<null>((resolve) => setTimeout(resolve, ANSWER_MS, null))]);
  if (soon === null) {
    void doing.then((late) => tell(crew.id, { taskId: who.id, git: call }, late));
    return toolText(`The Git host takes long. ${isLead(who) ? "You are told how it ends." : "Look with `git_read` whether it was done before you try again."}`);
  }
  if ("error" in soon) return refuse(soon.error);
  return toolText([`Done: ${gitDid(call)}.`, soon.url, soon.note].filter(Boolean).join("\n"));
}

/** Do what waited, now that the user agreed (`isAnswer`: they are told of an error, and may try again) or nothing holds it any more. */
export async function doHeld(crewId: string, action: CrewAction, isAnswer = false): Promise<{ ok: true } | Failed> {
  const who = await tasks.get(action.taskId);
  if (!who || !action.git) return failed("the task is gone");
  const result = await carryOut(crewId, action.git, { who, speaker: who });
  const mayTryAgain = isAnswer && "error" in result && !result.isOver;
  if (!mayTryAgain) await tell(crewId, action, result);
  return "error" in result ? result : { ok: true };
}

/** The call as the user wants it, with their own text when they changed it. */
export const editedAction = (action: CrewAction, text: unknown): { value: CrewAction } | Failed => {
  if (text === undefined || !action.git) return { value: action };
  const git = withGitText(action.git, text);
  return "error" in git ? git : { value: { ...action, git: git.value, text: git.value.text ?? "" } };
};
