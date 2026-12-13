import { describe, expect, test } from "bun:test";
import {
  normalizePullReviewState,
  pullLineCommentRangeLabel,
  summarizePullReviews,
} from "./pr-reviews.ts";
import type { GitHubPullReview } from "./types.ts";

function review(overrides: Partial<GitHubPullReview> = {}): GitHubPullReview {
  return {
    id: 1,
    author: { login: "alice", avatarUrl: null, htmlUrl: null },
    state: "APPROVED",
    body: "",
    submittedAt: "2026-01-01T00:00:00Z",
    htmlUrl: null,
    ...overrides,
  };
}

describe("normalizePullReviewState", () => {
  test("folds GitHub, GitLab and Bitbucket spellings onto one vocabulary", () => {
    expect(normalizePullReviewState("APPROVED")).toBe("APPROVED");
    expect(normalizePullReviewState("approved")).toBe("APPROVED");
    expect(normalizePullReviewState("APPROVE")).toBe("APPROVED");
    expect(normalizePullReviewState("REQUEST_CHANGES")).toBe("CHANGES_REQUESTED");
    expect(normalizePullReviewState("changes_requested")).toBe("CHANGES_REQUESTED");
    expect(normalizePullReviewState("changes-requested")).toBe("CHANGES_REQUESTED");
    expect(normalizePullReviewState("COMMENTED")).toBe("COMMENTED");
    expect(normalizePullReviewState("pending")).toBe("PENDING");
    expect(normalizePullReviewState("DISMISSED")).toBe("DISMISSED");
  });

  test("passes an unknown state through uppercased instead of dropping it", () => {
    expect(normalizePullReviewState("future_state")).toBe("FUTURE_STATE");
    expect(normalizePullReviewState("")).toBe("COMMENTED");
    expect(normalizePullReviewState(null)).toBe("COMMENTED");
  });
});

describe("summarizePullReviews", () => {
  test("no reviews is none, a plain comment is commented", () => {
    expect(summarizePullReviews([]).decision).toBe("none");
    expect(summarizePullReviews([review({ state: "COMMENTED" })]).decision).toBe("commented");
  });

  test("any open change request outranks approvals", () => {
    const summary = summarizePullReviews([
      review({ id: 1, author: { login: "alice", avatarUrl: null, htmlUrl: null }, state: "APPROVED" }),
      review({ id: 2, author: { login: "bob", avatarUrl: null, htmlUrl: null }, state: "CHANGES_REQUESTED" }),
    ]);
    expect(summary).toMatchObject({ decision: "changes_requested", approvals: 1, changesRequested: 1 });
  });

  test("a reviewer's latest verdict wins", () => {
    const summary = summarizePullReviews([
      review({ id: 1, state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z" }),
      review({ id: 2, state: "APPROVED", submittedAt: "2026-01-02T00:00:00Z" }),
    ]);
    expect(summary.decision).toBe("approved");
    expect(summary.changesRequested).toBe(0);
    expect(summary.approvals).toBe(1);
  });

  test("pending is skipped; dismissed is a latest state that clears an earlier verdict", () => {
    expect(summarizePullReviews([review({ state: "PENDING" })]).decision).toBe("none");
    expect(summarizePullReviews([review({ state: "DISMISSED" })]).decision).toBe("none");
    expect(summarizePullReviews([
      review({ id: 1, state: "APPROVED" }),
      review({ id: 2, state: "DISMISSED", submittedAt: "2026-01-02T00:00:00Z" }),
    ]).decision).toBe("none");
    // A later approval replaces the dismissed state.
    expect(summarizePullReviews([
      review({ id: 1, state: "DISMISSED" }),
      review({ id: 2, state: "APPROVED", submittedAt: "2026-01-02T00:00:00Z" }),
    ]).decision).toBe("approved");
  });

  test("a later COMMENTED review preserves a standing verdict", () => {
    expect(summarizePullReviews([
      review({ id: 1, state: "CHANGES_REQUESTED" }),
      review({ id: 2, state: "COMMENTED", submittedAt: "2026-01-02T00:00:00Z" }),
    ])).toMatchObject({ decision: "changes_requested", changesRequested: 1, commented: 0 });
    expect(summarizePullReviews([
      review({ id: 1, state: "APPROVED" }),
      review({ id: 2, state: "COMMENTED", submittedAt: "2026-01-02T00:00:00Z" }),
    ])).toMatchObject({ decision: "approved", approvals: 1 });
  });

  test("the stable account id, not the shared nickname, owns a verdict", () => {
    const summary = summarizePullReviews([
      review({ id: 1, authorId: "acct-1", author: { login: "same", avatarUrl: null, htmlUrl: null }, state: "APPROVED" }),
      review({ id: 2, authorId: "acct-2", author: { login: "same", avatarUrl: null, htmlUrl: null }, state: "CHANGES_REQUESTED" }),
    ]);
    expect(summary).toMatchObject({ decision: "changes_requested", approvals: 1, changesRequested: 1 });
  });

  test("GitLab's approved requirement status drives the overall decision", () => {
    expect(summarizePullReviews([], { required: 2, approved: false }).decision).toBe("review_required");
    expect(summarizePullReviews([], { required: 2, approved: true }).decision).toBe("approved");
    // The approver count is preserved separately from the verdict.
    expect(summarizePullReviews([review({ state: "APPROVED" })], { required: 2, approved: false })).toMatchObject({
      decision: "review_required",
      approvals: 1,
      required: 2,
    });
  });

  test("required approvals keep a partially-approved PR in review_required", () => {
    const summary = summarizePullReviews([review({ state: "APPROVED" })], { required: 2 });
    expect(summary).toMatchObject({ decision: "review_required", approvals: 1, required: 2 });
    expect(summarizePullReviews([
      review({ id: 1, state: "APPROVED" }),
      review({ id: 2, author: { login: "bob", avatarUrl: null, htmlUrl: null }, state: "APPROVED" }),
    ], { required: 2 }).decision).toBe("approved");
  });

  test("a required count with no reviews is review_required", () => {
    expect(summarizePullReviews([], { required: 1 }).decision).toBe("review_required");
  });

  test("two reviews by the same author only count once", () => {
    const summary = summarizePullReviews([
      review({ id: 1, state: "APPROVED" }),
      review({ id: 2, state: "APPROVED", submittedAt: "2026-01-02T00:00:00Z" }),
    ]);
    expect(summary.approvals).toBe(1);
  });
});

describe("pullLineCommentRangeLabel", () => {
  test("single line, multi-line range, file-level comment", () => {
    expect(pullLineCommentRangeLabel({ line: 12 })).toBe("12");
    expect(pullLineCommentRangeLabel({ line: 12, startLine: 10 })).toBe("10–12");
    expect(pullLineCommentRangeLabel({ line: 10, startLine: 12 })).toBe("10–12");
    expect(pullLineCommentRangeLabel({ line: null, subjectType: "file" })).toBe("file");
    expect(pullLineCommentRangeLabel({ line: 7, subjectType: "file" })).toBe("file");
  });
});
