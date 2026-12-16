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
 * submitted review wins, keyed by stable account id when available: a later
 * APPROVED/CHANGES_REQUESTED replaces the prior verdict, a later COMMENTED
 * preserves a standing APPROVED/CHANGES_REQUESTED, and DISMISSED clears the
 * verdict while counting toward neither approvals nor change requests. PENDING
 * is skipped. When `required` is known (GitLab's `approvals_required`), an
 * approval count below it keeps the decision at `review_required` even if
 * someone approved; GitLab's authoritative `approved` flag takes precedence
 * when supplied.
 */
export function summarizePullReviews(
  reviews: readonly Pick<GitHubPullReview, "id" | "author" | "authorId" | "state" | "submittedAt">[],
  opts: { required?: number | null; approved?: boolean | null } = {},
): GitHubPullReviewSummary {
  const latest = new Map<string, { state: string; at: string }>();
  for (const review of reviews) {
    const state = normalizePullReviewState(review.state);
    // PENDING reviews are not submitted yet and carry no verdict. DISMISSED
    // is a real latest state (it clears an earlier verdict) but counts toward
    // neither approvals nor change requests.
    if (state === "PENDING") continue;
    const login = review.author?.login?.trim().toLowerCase();
    const stableId = review.authorId?.trim();
    const key = stableId ? `id:${stableId}` : login ? `login:${login}` : `review:${review.id}`;
    const at = review.submittedAt || "";
    const previous = latest.get(key);
    if (previous && at < previous.at) continue;
    // A review-level comment does not revoke a reviewer's standing verdict:
    // GitHub keeps a prior APPROVED / CHANGES_REQUESTED until a later review
    // explicitly replaces or dismisses it. An APPROVED or CHANGES_REQUESTED
    // review does replace the prior state (including DISMISSED); DISMISSED
    // replaces the prior verdict with "no verdict".
    if (state === "COMMENTED" && (previous?.state === "APPROVED" || previous?.state === "CHANGES_REQUESTED")) {
      continue;
    }
    latest.set(key, { state, at });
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
  // GitLab exposes an authoritative `approved` flag (the requirement status);
  // prefer it over re-deriving the verdict from the approver count.
  else if (opts.approved === true) decision = "approved";
  else if (opts.approved === false && (required ?? 0) > 0) decision = "review_required";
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
