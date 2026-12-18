/**
 * Prompts for the Git dialog's "Review with Agetor" (a whole pull request) and
 * "Reply with Agetor" (one comment on it) launches. Both run in a worktree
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

export type PullAgentPurpose = "review" | "reply";

export interface PullAgentPromptInput {
  purpose: PullAgentPurpose;
  pull: PullAgentPull;
  /** Required for `reply`. */
  comment?: PullAgentComment | null;
  /** Post the result on the PR with the provider's CLI (GitHub only, see `canAgentPost`). */
  post: boolean;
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
  const who = input.comment?.author ? ` from ${input.comment.author}` : "";
  return `Reply to a comment${who} on ${ref}: ${pull.title}`;
}

/** Shell single-quote escaping for a value pasted into a command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** How the agent gets the PR's head into its worktree. */
function checkoutParagraph(pull: PullAgentPull): string {
  const abbrev = pullAbbrev(pull.provider);
  const shaNote = pull.headSha ? ` Its head commit was \`${pull.headSha}\` when this task was created; if the branch has moved since, review what is there now and say so.` : "";
  if (!pull.crossRepo) {
    return `Your working directory is a fresh checkout of the ${abbrev}'s head branch \`${pull.headRef}\`.${shaNote} The ${abbrev}'s changes are \`git diff origin/${pull.baseRef}...HEAD\` (run \`git fetch origin ${shellQuote(pull.baseRef)}\` first if \`origin/${pull.baseRef}\` is missing or stale), and \`git log origin/${pull.baseRef}..HEAD\` lists its commits.`;
  }
  const fetch =
    pull.provider === "github"
      ? `git fetch origin pull/${pull.number}/head`
      : pull.provider === "gitlab"
        ? `git fetch origin merge-requests/${pull.number}/head`
        : pull.headRepo
          ? `git fetch https://bitbucket.org/${pull.headRepo}.git ${shellQuote(pull.headRef)}`
          : null;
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

function buildReviewPrompt(pull: PullAgentPull, post: boolean): string {
  const abbrev = pullAbbrev(pull.provider);
  const parts = [
    headerLines(pull, "Do a thorough code review of"),
    checkoutParagraph(pull),
    `Read the ${abbrev}'s description, the full diff and enough of the surrounding code to understand what the change does and how it fits. Look for correctness bugs, edge cases that aren't handled, security problems, missing or weak tests, and places where the change breaks the repository's own conventions (its CLAUDE.md, AGENTS.md, CONTRIBUTING or similar files, if any). Run the relevant tests or a typecheck when that is practical, and say what you ran.`,
    "Don't change any files, commit or push: this task is only the review.",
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

function buildReplyPrompt(pull: PullAgentPull, comment: PullAgentComment, post: boolean): string {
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
    checkoutParagraph(pull),
    `Read the comment's context first: ${comment.kind === "review" ? "the code it points at, the rest of that file's diff, " : ""}the ${abbrev}'s description and diff, and the code the question is about. Answer what the comment actually asks: explain the reasoning behind the change, agree and say what should change, or disagree with a concrete reason. Keep it short, specific and polite, written as the ${abbrev}'s participant answering a colleague.`,
    "Don't change any files, commit or push: this task is only the reply.",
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

export function buildPullAgentPrompt(input: PullAgentPromptInput): string {
  const post = input.post && canAgentPost(input.pull.provider);
  if (input.purpose === "review") return buildReviewPrompt(input.pull, post);
  if (!input.comment) throw new Error("a reply needs the comment it answers");
  return buildReplyPrompt(input.pull, input.comment, post);
}
