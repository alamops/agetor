// Pure helpers for pull/merge-request review state, shared by the Bun git-host
// adapters and the webview (`GitHubDialog`'s "Code reviews" section). No runtime
// imports from either process — types only.

import type {
  GitHubPullLineComment,
  GitHubPullReview,
  GitHubPullReviewDecision,
  GitHubPullReviewSummary,
} from "./types.ts";

/** Normalize a provider's review state onto the small canonical vocabulary the
 *  UI styles. GitLab approval payloads and Bitbucket participant states use
 *  their own spellings (`approved`, `changes_requested`, …), and GitHub itself
 *  has used both `REQUEST_CHANGES` (the submit event) and `CHANGES_REQUESTED`
 *  (the stored review state), so all of those fold together here. An unknown
 *  future state is uppercased and passed through rather than dropped. */
export function normalizePullReviewState(raw: unknown): string {
  if (typeof raw !== "string") return "COMMENTED";
  const value = raw.trim().toUpperCase().replace(/[\s-]+/g, "_");
  switch (value) {
    case "":
      return "COMMENTED";
    case "APPROVE":
    case "APPROVAL":
    case "APPROVED":
      return "APPROVED";
    case "REQUEST_CHANGES":
    case "CHANGES_REQUEST":
    case "CHANGES_REQUESTED":
      return "CHANGES_REQUESTED";
    case "COMMENT":
    case "COMMENTED":
    case "REVIEWED":
      return "COMMENTED";
    case "PENDING":
    case "REQUESTED":
      return "PENDING";
    case "DISMISSED":
      return "DISMISSED";
    default:
      return value;
  }
}

/**
 * Collapse a PR's review history into one verdict. Each reviewer's latest
 * submitted review wins (a later approval dismisses an earlier request for
 * changes, and vice versa); pending and dismissed reviews never count. When
 * `required` is known (GitLab's `approvals_required`), an approval count below
 * it keeps the decision at `review_required` even if someone approved.
 */
export function summarizePullReviews(
  reviews: readonly Pick<GitHubPullReview, "id" | "author" | "state" | "submittedAt">[],
  opts: { required?: number | null } = {},
): GitHubPullReviewSummary {
  const latest = new Map<string, { state: string; at: string }>();
  for (const review of reviews) {
    const state = normalizePullReviewState(review.state);
    if (state === "PENDING" || state === "DISMISSED") continue;
    const login = review.author?.login?.trim().toLowerCase();
    const key = login ? `login:${login}` : `review:${review.id}`;
    const at = review.submittedAt || "";
    const previous = latest.get(key);
    if (!previous || at >= previous.at) latest.set(key, { state, at });
  }

  let approvals = 0;
  let changesRequested = 0;
  let commented = 0;
  for (const { state } of latest.values()) {
    if (state === "APPROVED") approvals += 1;
    else if (state === "CHANGES_REQUESTED") changesRequested += 1;
    else if (state === "COMMENTED") commented += 1;
  }

  const required = opts.required ?? null;
  let decision: GitHubPullReviewDecision;
  if (changesRequested > 0) decision = "changes_requested";
  else if (required !== null && required > 0 && approvals < required) decision = "review_required";
  else if (approvals > 0) decision = "approved";
  else if (required !== null && required > 0) decision = "review_required";
  else if (commented > 0) decision = "commented";
  else decision = "none";

  return { decision, approvals, changesRequested, commented, required };
}

/** A review comment's line or inclusive line range, as shown beside its file
 *  path. A file-level comment reads `file`; a multi-line comment reads
 *  `10–12`; a single-line comment reads `12`. */
export function pullLineCommentRangeLabel(
  comment: Pick<GitHubPullLineComment, "line" | "startLine" | "subjectType">,
): string {
  if (comment.subjectType === "file" || comment.line == null) return "file";
  const start = comment.startLine;
  if (typeof start === "number" && start > 0 && start !== comment.line) {
    const low = Math.min(start, comment.line);
    const high = Math.max(start, comment.line);
    return `${low}–${high}`;
  }
  return String(comment.line);
}
