/**
 * Prompts for the Git dialog's agent launches on a pull request: "Review with
 * Agetor" (the whole PR), "Reply with Agetor" (one comment on it), "Fix checks
 * with Agetor" (its failing CI checks) and "Address comments with Agetor" (its
 * open review threads). All run in a worktree
 * checked out at the PR's head commit (`pullAgentBaseRef`); a fork PR's head is
 * not on `origin`, so its worktree starts on the base branch and the prompt
 * tells the agent how to fetch the head itself.
 *
 * The text is a seed: the dialog shows it in an editable prompt box, and the
 * user's edits win. Nothing here names the product (CLAUDE.md, "Agetor never
 * adds its own text to a message").
 */
import type { GitProvider } from "../../shared/types.ts";

export interface PullAgentPull {
  provider: GitProvider;
  /** `owner/name` (GitLab: the full project path). */
  repo: string;
  number: number;
  title: string;
  url: string | null;
  headRef: string;
  baseRef: string;
  /** The head commit when the dialog opened, for the agent to check against. */
  headSha: string | null;
  /** The head branch lives in another repository (a fork). */
  crossRepo: boolean;
  /** `owner/name` of the fork, when known. */
  headRepo: string | null;
}

/** One comment the user asked the agent to answer. */
export interface PullAgentComment {
  id: number;
  /** `review` is an inline (line or file) review comment; `conversation` a PR-level comment. */
  kind: "review" | "conversation";
  author: string | null;
  body: string;
  url: string | null;
  createdAt: string | null;
  /** Inline comments only. */
  path?: string | null;
  /** Inline comments only: `12`, `10–12` or `file`. */
  lineLabel?: string | null;
  /** Inline comments only: the thread's root comment, which GitHub replies attach to. */
  replyToId?: number | null;
}

export type PullAgentPurpose = "review" | "reply" | "fix-checks" | "address-reviews";

/** A failed CI check the agent is asked to fix (`fix-checks`). */
export interface PullAgentFailedCheck {
  name: string;
  url: string | null;
}

/** Whether the purpose changes code (and may push), rather than writing text. */
export function purposeChangesCode(purpose: PullAgentPurpose): boolean {
  return purpose === "fix-checks" || purpose === "address-reviews";
}

export interface PullAgentPromptInput {
  purpose: PullAgentPurpose;
  pull: PullAgentPull;
  /** Required for `reply`. */
  comment?: PullAgentComment | null;
  /** `fix-checks`: the checks that failed. */
  failedChecks?: PullAgentFailedCheck[] | null;
  /** `address-reviews`: the open review threads, each as its root comment (replies folded into the body). */
  threads?: PullAgentComment[] | null;
  /**
   * `review` and `reply`: post the result on the PR with the provider's CLI
   * (GitHub only, see `canAgentPost`). `fix-checks` and `address-reviews`:
   * push the commits to the PR's branch (see `canAgentPush`), and on GitHub
   * also answer each addressed thread.
   */
  post: boolean;
  /**
   * Set when the prompt is sent as a message to a task the user already has
   * instead of starting a new one: that task's working directory is wherever
   * its own work is, not a fresh checkout of the PR's head.
   */
  existingTask?: ExistingTaskCheckout | null;
}

/** Where an existing task's working directory stands relative to the PR. */
export interface ExistingTaskCheckout {
  /** The task's working directory is a checkout of the PR's head branch. */
  onHeadBranch: boolean;
  /** The repository's local clone, for a task that works somewhere else. */
  repoPath: string;
}

/** `#42` on GitHub and Bitbucket, `!42` on GitLab (its own notation). */
export function pullRef(provider: GitProvider, number: number): string {
  return provider === "gitlab" ? `!${number}` : `#${number}`;
}

function pullAbbrev(provider: GitProvider): string {
  return provider === "gitlab" ? "MR" : "PR";
}

/**
 * Whether the agent can post on the user's behalf. Only GitHub has a CLI
 * (`gh`) with a stable command for every case (a PR comment, a reply in a
 * review thread, a review); GitLab and Bitbucket get a draft the user posts.
 */
export function canAgentPost(provider: GitProvider): boolean {
  return provider === "github";
}

/**
 * Whether the agent can push its commits to the PR's branch: only a
 * same-repository PR, whose head branch lives on `origin`. A fork's branch is
 * the contributor's, so the agent commits and the user decides.
 */
export function canAgentPush(pull: Pick<PullAgentPull, "crossRepo">): boolean {
  return !pull.crossRepo;
}

/** Whether the post switch can be turned on for this purpose and pull. */
export function canAgentAct(purpose: PullAgentPurpose, pull: Pick<PullAgentPull, "crossRepo" | "provider">): boolean {
  return purposeChangesCode(purpose) ? canAgentPush(pull) : canAgentPost(pull.provider);
}

/**
 * The ref the task's worktree starts from: the PR's head on `origin` for a
 * same-repository PR (the dialog fetches first), the base branch for a fork.
 */
export function pullAgentBaseRef(pull: Pick<PullAgentPull, "crossRepo" | "headRef" | "baseRef">): string {
  return pull.crossRepo ? `origin/${pull.baseRef}` : `origin/${pull.headRef}`;
}

/** The task title shown on the board. */
export function pullAgentTaskTitle(input: Pick<PullAgentPromptInput, "purpose" | "pull" | "comment">): string {
  const { pull } = input;
  const ref = `${pullAbbrev(pull.provider)} ${pullRef(pull.provider, pull.number)}`;
  if (input.purpose === "review") return `Review ${ref}: ${pull.title}`;
  if (input.purpose === "fix-checks") return `Fix failing checks on ${ref}: ${pull.title}`;
  if (input.purpose === "address-reviews") return `Address review comments on ${ref}: ${pull.title}`;
  const who = input.comment?.author ? ` from ${input.comment.author}` : "";
  return `Reply to a comment${who} on ${ref}: ${pull.title}`;
}

/** Shell single-quote escaping for a value pasted into a command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The command that fetches the PR's head, or null when it isn't known. */
function headFetchCommand(pull: PullAgentPull): string | null {
  if (!pull.crossRepo) return `git fetch origin ${shellQuote(pull.headRef)}`;
  return pull.provider === "github"
    ? `git fetch origin pull/${pull.number}/head`
    : pull.provider === "gitlab"
      ? `git fetch origin merge-requests/${pull.number}/head`
      : pull.headRepo
        ? `git fetch https://bitbucket.org/${pull.headRepo}.git ${shellQuote(pull.headRef)}`
        : null;
}

/**
 * How the agent of an existing task gets at the PR's code. Its working
 * directory holds its own work, so nothing there is checked out over or
 * discarded: a review reads the fetched head, a code change happens in a
 * separate worktree. A task already on the PR's branch just updates it.
 */
function existingTaskParagraph(pull: PullAgentPull, purpose: PullAgentPurpose, existing: ExistingTaskCheckout): string {
  const abbrev = pullAbbrev(pull.provider);
  const shaNote = pull.headSha ? ` Its head commit was \`${pull.headSha}\` when this message was written.` : "";
  // Every ref the provider named is quoted where it goes into a command.
  const q = shellQuote;
  const base = `origin/${pull.baseRef}`;
  const keep = "This task's working directory holds its own work: never stash, reset or discard it.";
  if (existing.onHeadBranch && !pull.crossRepo && !purposeChangesCode(purpose)) {
    // The checkout may hold commits that were never pushed: read what the
    // PR holds, without moving the branch.
    const head = `origin/${pull.headRef}`;
    return `Your working directory is on the ${abbrev}'s head branch \`${pull.headRef}\`, but it may hold commits the ${abbrev} doesn't. ${keep} Run \`git fetch origin\` and read the ${abbrev} as it is on the remote, without changing the checkout: its changes are \`git diff ${q(`${base}...${head}`)}\`, \`git log ${q(`${base}..${head}`)}\` lists its commits, and \`git show ${q(`${head}:<path>`)}\` reads a file as the ${abbrev} has it (put the path in place of \`<path>\`).${shaNote} ${TESTS_IN_WORKTREE(q(head))}`;
  }
  if (existing.onHeadBranch && !pull.crossRepo) {
    // Commits or edits the PR doesn't have stay out of this work: they would
    // ride along on a push.
    const head = `origin/${pull.headRef}`;
    return `Your working directory is on the ${abbrev}'s head branch \`${pull.headRef}\`. ${keep} Run \`git fetch origin\` first. If \`git branch --show-current\` names another branch, \`git status --porcelain\` shows uncommitted changes, or \`git log ${q(`${head}..HEAD`)}\` lists commits the ${abbrev} doesn't have, leave the checkout as it is and make your changes in a separate worktree instead: \`git worktree add --detach <new directory> ${q(head)}\`, run every command below inside it, and when you are done say where it is and leave it for the user to remove. Otherwise, if \`${head}\` is ahead, bring the branch up to date with \`git merge --ff-only ${q(head)}\` and work here; if the fast-forward fails, stop and say so.${shaNote} The ${abbrev}'s changes are \`git diff ${q(`${base}...HEAD`)}\`, and \`git log ${q(`${base}..HEAD`)}\` lists its commits. If anything later refuses to run because of work already in the checkout (a rebase, a merge), stop and say so rather than clearing it away.`;
  }
  // The base first: a later fetch would move `FETCH_HEAD` off a fork's head.
  const fetch = headFetchCommand(pull);
  const getHead = fetch
    ? `run \`git fetch origin ${q(pull.baseRef)}\`, then fetch the ${abbrev}'s head with \`${fetch}\``
    : `run \`git fetch origin ${q(pull.baseRef)}\`, then fetch the branch \`${pull.headRef}\` from the fork`;
  // `FETCH_HEAD` moves with the next fetch: a fork's head is pinned to its commit.
  const head = pull.crossRepo ? "<head commit>" : `origin/${pull.headRef}`;
  const qHead = pull.crossRepo ? head : q(head);
  const range = (sep: string) => (pull.crossRepo ? `${q(base)}${sep}${head}` : q(`${base}${sep}${head}`));
  const pin = pull.crossRepo ? " Note the commit it fetched (`git rev-parse FETCH_HEAD`) and use that commit wherever `<head commit>` appears below." : "";
  const lead = `This ${abbrev} is new to this conversation: your working directory may be on other work, and may not be a checkout of ${pull.repo} at all (its local clone is \`${existing.repoPath}\`). Don't check anything out over that work, and never stash, reset or discard it. In the ${pull.repo} clone, ${getHead}.${pin}${shaNote}`;
  if (purposeChangesCode(purpose)) {
    return `${lead} Make your changes in a separate worktree, so nothing in progress is touched: \`git worktree add --detach <new directory> ${qHead}\`, and run every command below inside it. When you are done, say where it is and leave it for the user to remove.`;
  }
  const show = pull.crossRepo ? `git show ${head}:<path>` : `git show ${q(`${head}:<path>`)}`;
  return `${lead} Read the ${abbrev} from there without checking it out: its changes are \`git diff ${range("...")}\`, \`git log ${range("..")}\` lists its commits, and \`${show}\` reads a file as the ${abbrev} has it (put the path in place of \`<path>\`). ${TESTS_IN_WORKTREE(qHead)}`;
}

/** Keeps a review's test results tied to the revision it reviews. */
const TESTS_IN_WORKTREE = (head: string) =>
  `If you run tests or a typecheck, run them in a temporary worktree of that revision (\`git worktree add --detach <new directory> ${head}\`), never in the working directory, and remove it when you are done.`;

/** How the agent gets the PR's head into its worktree. */
function checkoutParagraph(pull: PullAgentPull, purpose: PullAgentPurpose, existing?: ExistingTaskCheckout | null): string {
  if (existing) return existingTaskParagraph(pull, purpose, existing);
  const abbrev = pullAbbrev(pull.provider);
  const shaNote = pull.headSha ? ` Its head commit was \`${pull.headSha}\` when this task was created; if the branch has moved since, review what is there now and say so.` : "";
  if (!pull.crossRepo) {
    return `Your working directory is a fresh checkout of the ${abbrev}'s head branch \`${pull.headRef}\`.${shaNote} The ${abbrev}'s changes are \`git diff origin/${pull.baseRef}...HEAD\` (run \`git fetch origin ${shellQuote(pull.baseRef)}\` first if \`origin/${pull.baseRef}\` is missing or stale), and \`git log origin/${pull.baseRef}..HEAD\` lists its commits.`;
  }
  const fetch = headFetchCommand(pull);
  const how = fetch
    ? `Fetch it with \`${fetch}\` and check it out with \`git checkout --detach FETCH_HEAD\`.`
    : `Fetch the branch \`${pull.headRef}\` from the fork and check it out detached.`;
  return `This ${abbrev} comes from a fork${pull.headRepo ? ` (\`${pull.headRepo}\`)` : ""}, so your working directory starts on the base branch \`${pull.baseRef}\`, not on the ${abbrev}'s code. ${how}${shaNote} Then the ${abbrev}'s changes are \`git diff origin/${pull.baseRef}...HEAD\`.`;
}

function headerLines(pull: PullAgentPull, lead: string): string {
  const abbrev = pullAbbrev(pull.provider);
  const lines = [`${lead} ${pull.repo} ${abbrev} ${pullRef(pull.provider, pull.number)} — "${pull.title}" (\`${pull.headRef}\` into \`${pull.baseRef}\`).`];
  if (pull.url) lines.push(`Link: ${pull.url}`);
  return lines.join("\n");
}

/** A comment body quoted as markdown, so its own formatting can't end the quote. */
function quoted(body: string): string {
  const text = body.trim() || "(empty comment)";
  return text.split("\n").map((l) => (l.length > 0 ? `> ${l}` : ">")).join("\n");
}

function buildReviewPrompt(pull: PullAgentPull, post: boolean, existing: ExistingTaskCheckout | null): string {
  const abbrev = pullAbbrev(pull.provider);
  const parts = [
    headerLines(pull, "Do a thorough code review of"),
    checkoutParagraph(pull, "review", existing),
    `Read the ${abbrev}'s description, the full diff and enough of the surrounding code to understand what the change does and how it fits. Look for correctness bugs, edge cases that aren't handled, security problems, missing or weak tests, and places where the change breaks the repository's own conventions (its CLAUDE.md, AGENTS.md, CONTRIBUTING or similar files, if any). Run the relevant tests or a typecheck when that is practical, and say what you ran.`,
    existing ? "Don't change any files, commit or push for this review." : "Don't change any files, commit or push: this task is only the review.",
    "Write the review as a short verdict (approve, comment or request changes) followed by the findings, most important first. Give each finding its file and line, what is wrong, why it matters and a concrete fix. Leave out style nits unless they hide a real problem, and say plainly when you found nothing worth changing.",
  ];
  if (post) {
    parts.push(
      `When the review is ready, post it on the ${abbrev} as a review comment with the GitHub CLI, signed in as the user: write the review to a file and run \`gh pr review ${pull.number} --repo ${shellQuote(pull.repo)} --comment --body-file <file>\`. Never approve or request changes on the user's behalf; a comment only. If \`gh\` is missing or not signed in, don't post anything and say so. Either way, end with the full text of the review.`,
    );
  } else {
    parts.push(`Don't post anything on the ${abbrev}. End with the full text of the review, ready for the user to read and post.`);
  }
  return parts.join("\n\n");
}

function buildReplyPrompt(pull: PullAgentPull, comment: PullAgentComment, post: boolean, existing: ExistingTaskCheckout | null): string {
  const abbrev = pullAbbrev(pull.provider);
  const where =
    comment.kind === "review"
      ? ` on \`${comment.path ?? "?"}${comment.lineLabel ? `:${comment.lineLabel}` : ""}\``
      : "";
  const who = comment.author ? `${comment.author} wrote` : "Someone wrote";
  const parts = [
    headerLines(pull, "Write a reply to a comment on"),
    `${who}${where}${comment.url ? ` (${comment.url})` : ""}:`,
    quoted(comment.body),
    checkoutParagraph(pull, "reply", existing),
    `Read the comment's context first: ${comment.kind === "review" ? "the code it points at, the rest of that file's diff, " : ""}the ${abbrev}'s description and diff, and the code the question is about. Answer what the comment actually asks: explain the reasoning behind the change, agree and say what should change, or disagree with a concrete reason. Keep it short, specific and polite, written as the ${abbrev}'s participant answering a colleague.`,
    existing ? "Don't change any files, commit or push for this reply." : "Don't change any files, commit or push: this task is only the reply.",
  ];
  if (post) {
    const command =
      comment.kind === "review"
        ? `\`gh api -X POST repos/${pull.repo}/pulls/${pull.number}/comments/${comment.replyToId ?? comment.id}/replies -F body=@<file>\` (this replies in the comment's review thread)`
        : `\`gh pr comment ${pull.number} --repo ${shellQuote(pull.repo)} --body-file <file>\``;
    parts.push(
      `When the reply is ready, post it with the GitHub CLI, signed in as the user: write it to a file and run ${command}. Post exactly one reply. If \`gh\` is missing or not signed in, don't post anything and say so. Either way, end with the full text of the reply.`,
    );
  } else {
    parts.push(`Don't post anything on the ${abbrev}. End with the full text of the reply, ready for the user to post.`);
  }
  return parts.join("\n\n");
}

/** How the agent hands over its commits: pushed to the PR's branch, or left for the user. */
function pushParagraph(pull: PullAgentPull, push: boolean, what: string): string {
  const abbrev = pullAbbrev(pull.provider);
  const head = shellQuote(pull.headRef);
  if (push) {
    return [
      `When ${what}, commit with a clear message and push it to the ${abbrev}'s branch.`,
      `First pick the remote to push to: the one whose push URLs (\`git remote get-url --push --all <remote>\`, which honors \`pushurl\` and \`pushInsteadOf\`) all point at ${pull.repo} on the ${abbrev}'s host. Try \`origin\` first. If no remote qualifies, don't push and say so.`,
      `Then run \`git push <remote> HEAD:${head}\`. Never force-push and never push anywhere else. If the push is rejected because the branch moved, run \`git fetch <remote> ${head}\`, rebase your commits onto \`FETCH_HEAD\`, check again and push to the same remote once more; if that fails too, stop and say so.`,
    ].join(" ");
  }
  const target = pull.crossRepo ? "the fork's branch (the contributor's, not yours to push to)" : `the ${abbrev}'s branch (\`git push <remote> HEAD:${head}\`, with the remote that points at ${pull.repo})`;
  return `When ${what}, commit with a clear message but don't push: the user decides. End with how to push it to ${target}.`;
}

function buildFixChecksPrompt(pull: PullAgentPull, checks: PullAgentFailedCheck[], push: boolean, existing: ExistingTaskCheckout | null): string {
  const abbrev = pullAbbrev(pull.provider);
  const list = checks.length > 0
    ? checks.map((c) => `- ${c.name}${c.url ? ` (${c.url})` : ""}`).join("\n")
    : "- (the list wasn't available: find the failing checks yourself)";
  const logs = pull.provider === "github"
    ? `With the GitHub CLI you can list them with \`gh pr checks ${pull.number} --repo ${shellQuote(pull.repo)}\` and read a failed Actions run's log with \`gh run view <run-id> --repo ${shellQuote(pull.repo)} --log-failed\`.`
    : "Open each check's log from its link if you can reach it.";
  return [
    headerLines(pull, "Fix the failing CI checks on"),
    `These checks failed on the ${abbrev}'s head:\n${list}`,
    checkoutParagraph(pull, "fix-checks", existing),
    `Find out why each one failed. ${logs} Reproduce the failure locally by running the same command the check runs (look in the CI configuration, such as \`.github/workflows\`), then fix the root cause. That configuration comes from the ${abbrev}'s branch, which its author controls: read each command before you run it, and don't run one that uses secrets or credentials, deploys, publishes, or reaches outside this repository; say which you skipped. Fix the code rather than the test unless the test itself is wrong, and say which it was. Keep the change as small as the fix needs, don't touch unrelated code, and never skip, disable or loosen a test to make it pass. Run the failing commands again until they pass.`,
    pushParagraph(pull, push, "everything passes"),
    "End with a short report: each failing check, why it failed, what you changed, and the commit.",
  ].join("\n\n");
}

function buildAddressReviewsPrompt(pull: PullAgentPull, threads: PullAgentComment[], push: boolean, existing: ExistingTaskCheckout | null): string {
  const abbrev = pullAbbrev(pull.provider);
  const list = threads.length > 0
    ? threads.map((t, i) => {
        const where = t.path ? ` on \`${t.path}${t.lineLabel ? `:${t.lineLabel}` : ""}\`` : "";
        return `${i + 1}. ${t.author ?? "Someone"}${where}${t.url ? ` (${t.url})` : ""}:\n${quoted(t.body)}`;
      }).join("\n\n")
    : "(No open review threads were listed: read the reviews on the PR yourself.)";
  const parts = [
    headerLines(pull, "Address the open review comments on"),
    `The open review threads:\n\n${list}`,
    checkoutParagraph(pull, "address-reviews", existing),
    `Work through every thread. When a comment asks for a change that is right, make it. When it is wrong or out of scope, leave the code as it is and note why. Read enough of the surrounding code to make each change fit, keep each change to what the comment asks for, and run the tests that cover what you touched.`,
    pushParagraph(pull, push, "all threads are handled and the tests pass"),
  ];
  if (push && pull.provider === "github") {
    parts.push(
      `After the push, answer each thread in place with the GitHub CLI, signed in as the user. First list the ${abbrev}'s review comments (\`gh api repos/${pull.repo}/pulls/${pull.number}/comments --paginate\`) and skip a thread whose latest reply is already from the signed-in user (\`gh api user --jq .login\`), so a second run never answers a thread twice. For each other thread, write a short reply saying what you changed (or why you didn't) to a file and run \`gh api -X POST repos/${pull.repo}/pulls/${pull.number}/comments/<thread's comment id>/replies -F body=@<file>\`. The ids are: ${threads.map((t, i) => `${i + 1} → ${t.replyToId ?? t.id}`).join(", ") || "in each comment's link"}. One reply per thread, and don't resolve threads: the reviewer does.`,
    );
  }
  parts.push("End with a short report: for each thread, what you did and why.");
  return parts.join("\n\n");
}

export function buildPullAgentPrompt(input: PullAgentPromptInput): string {
  const existing = input.existingTask ?? null;
  if (input.purpose === "fix-checks") {
    return buildFixChecksPrompt(input.pull, input.failedChecks ?? [], input.post && canAgentPush(input.pull), existing);
  }
  if (input.purpose === "address-reviews") {
    return buildAddressReviewsPrompt(input.pull, input.threads ?? [], input.post && canAgentPush(input.pull), existing);
  }
  const post = input.post && canAgentPost(input.pull.provider);
  if (input.purpose === "review") return buildReviewPrompt(input.pull, post, existing);
  if (!input.comment) throw new Error("a reply needs the comment it answers");
  return buildReplyPrompt(input.pull, input.comment, post, existing);
}
