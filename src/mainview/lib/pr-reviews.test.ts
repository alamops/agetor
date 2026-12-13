import { describe, expect, test } from "bun:test";
import { applyReviewDecision, reviewStateBadge, reviewSummaryBadge, reviewSummaryDetail } from "./pr-reviews.ts";
import type { GitHubPullReviewSummary } from "../../shared/types.ts";

function summary(overrides: Partial<GitHubPullReviewSummary> = {}): GitHubPullReviewSummary {
  return {
    decision: "approved",
    approvals: 1,
    changesRequested: 0,
    commented: 0,
    required: null,
    ...overrides,
  };
}

describe("reviewStateBadge", () => {
  test("maps every canonical review state", () => {
    expect(reviewStateBadge("APPROVED")).toEqual({ label: "Approved", tone: "success" });
    expect(reviewStateBadge("CHANGES_REQUESTED")).toEqual({ label: "Changes requested", tone: "danger" });
    expect(reviewStateBadge("COMMENTED")).toEqual({ label: "Commented", tone: "info" });
    expect(reviewStateBadge("PENDING")).toEqual({ label: "Pending", tone: "warning" });
    expect(reviewStateBadge("DISMISSED")).toEqual({ label: "Dismissed", tone: "muted" });
    // Provider spellings fold onto the same badge.
    expect(reviewStateBadge("changes_requested").label).toBe("Changes requested");
    expect(reviewStateBadge("APPROVE").label).toBe("Approved");
  });

  test("an unknown state still gets a readable neutral badge", () => {
    expect(reviewStateBadge("FUTURE_STATE")).toEqual({ label: "Future state", tone: "muted" });
  });
});

describe("reviewSummaryBadge", () => {
  test("maps each overall decision", () => {
    expect(reviewSummaryBadge(summary())).toEqual({ label: "Approved", tone: "success" });
    expect(reviewSummaryBadge(summary({ decision: "changes_requested" }))).toEqual({
      label: "Changes requested",
      tone: "danger",
    });
    expect(reviewSummaryBadge(summary({ decision: "review_required" }))).toEqual({
      label: "Review required",
      tone: "warning",
    });
    expect(reviewSummaryBadge(summary({ decision: "commented" }))).toEqual({ label: "Reviewed", tone: "info" });
  });

  test("no reviews means no chip", () => {
    expect(reviewSummaryBadge(summary({ decision: "none" }))).toBeNull();
    expect(reviewSummaryBadge(undefined)).toBeNull();
  });
});

describe("applyReviewDecision", () => {
  test("GitHub's REVIEW_REQUIRED overrides a summary with no submitted reviews", () => {
    expect(applyReviewDecision(summary({ decision: "none", approvals: 0 }), "REVIEW_REQUIRED")).toMatchObject({
      decision: "review_required",
    });
  });

  test("APPROVED / CHANGES_REQUESTED map too, and unknown decisions are ignored", () => {
    expect(applyReviewDecision(summary({ decision: "none", approvals: 0 }), "APPROVED")?.decision).toBe("approved");
    expect(applyReviewDecision(summary(), "CHANGES_REQUESTED")?.decision).toBe("changes_requested");
    expect(applyReviewDecision(summary(), "FUTURE")?.decision).toBe("approved");
    expect(applyReviewDecision(summary(), null)?.decision).toBe("approved");
    expect(applyReviewDecision(undefined, "REVIEW_REQUIRED")).toMatchObject({ decision: "review_required", approvals: 0 });
    expect(applyReviewDecision(undefined, "FUTURE")).toBeUndefined();
  });
});

describe("reviewSummaryDetail", () => {  test("pluralizes and joins the counts", () => {
    expect(reviewSummaryDetail(summary({ approvals: 2 }))).toBe("2 approvals");
    expect(reviewSummaryDetail(summary({ approvals: 1, changesRequested: 1 }))).toBe("1 approval · 1 changes requested");
    expect(reviewSummaryDetail(summary({ approvals: 1, required: 2 }))).toBe("1 approval · 2 required");
  });

  test("empty summary has no detail line", () => {
    expect(reviewSummaryDetail(summary({ approvals: 0 }))).toBeNull();
    expect(reviewSummaryDetail(undefined)).toBeNull();
  });
});
