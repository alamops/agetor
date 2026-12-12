// Presentation helpers for the Git dialog's "Code reviews" section. Pure and
// unit-tested; the component owns only the markup.

import { normalizePullReviewState } from "../../shared/pr-reviews.ts";
import type { GitHubPullReviewSummary } from "../../shared/types.ts";

export type ReviewTone = "success" | "danger" | "warning" | "info" | "muted";

export interface ReviewBadge {
  label: string;
  tone: ReviewTone;
}

const STATE_BADGES: Record<string, ReviewBadge> = {
  APPROVED: { label: "Approved", tone: "success" },
  CHANGES_REQUESTED: { label: "Changes requested", tone: "danger" },
  COMMENTED: { label: "Commented", tone: "info" },
  PENDING: { label: "Pending", tone: "warning" },
  DISMISSED: { label: "Dismissed", tone: "muted" },
};

/** A per-review state badge. Unknown provider states still render a readable
 *  neutral badge instead of disappearing. */
export function reviewStateBadge(state: string): ReviewBadge {
  const canonical = normalizePullReviewState(state);
  const known = STATE_BADGES[canonical];
  if (known) return known;
  const words = canonical.toLowerCase().replace(/_/g, " ").trim();
  return {
    label: words ? words.charAt(0).toUpperCase() + words.slice(1) : "Reviewed",
    tone: "muted",
  };
}

/** The overall PR verdict chip (or null when there are no reviews/required
 *  approvals to report). */
export function reviewSummaryBadge(
  summary: GitHubPullReviewSummary | null | undefined,
): ReviewBadge | null {
  if (!summary) return null;
  switch (summary.decision) {
    case "approved":
      return { label: "Approved", tone: "success" };
    case "changes_requested":
      return { label: "Changes requested", tone: "danger" };
    case "review_required":
      return { label: "Review required", tone: "warning" };
    case "commented":
      return { label: "Reviewed", tone: "info" };
    default:
      return null;
  }
}

/** Fold GitHub's branch-protection-aware `reviewDecision` onto the summary
 *  computed from submitted reviews. `REVIEW_REQUIRED` is the important one:
 *  no submitted review exists yet, but the PR still needs one, which the
 *  review list alone can't know. Unknown/absent decisions leave the summary
 *  untouched. */
export function applyReviewDecision(
  summary: GitHubPullReviewSummary | null | undefined,
  decision: string | null | undefined,
): GitHubPullReviewSummary | null | undefined {
  if (!decision) return summary;
  const normalized = decision.trim().toUpperCase();
  const mapped = normalized === "APPROVED"
    ? "approved"
    : normalized === "CHANGES_REQUESTED"
      ? "changes_requested"
      : normalized === "REVIEW_REQUIRED"
        ? "review_required"
        : null;
  if (!mapped) return summary;
  return summary
    ? { ...summary, decision: mapped }
    : { decision: mapped, approvals: 0, changesRequested: 0, commented: 0, required: null };
}

/** Small count line under the verdict, e.g. "2 approvals · 1 changes requested". */
export function reviewSummaryDetail(summary: GitHubPullReviewSummary | null | undefined): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.approvals > 0) {
    parts.push(`${summary.approvals} approval${summary.approvals === 1 ? "" : "s"}`);
  }
  if (summary.changesRequested > 0) {
    parts.push(`${summary.changesRequested} changes requested`);
  }
  if (summary.required != null && summary.required > 0) {
    parts.push(`${summary.required} required`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
