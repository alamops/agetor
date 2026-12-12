import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PullReviews } from "./GitHubDialog";
import type { GitHubPullReview, GitHubPullReviewSummary } from "../../../shared/types.ts";

function review(overrides: Partial<GitHubPullReview> = {}): GitHubPullReview {
  return {
    id: 1,
    author: { login: "alice", avatarUrl: null, htmlUrl: null },
    state: "APPROVED",
    body: "",
    submittedAt: "2026-01-02T03:04:05Z",
    htmlUrl: null,
    ...overrides,
  };
}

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

const render = (props: Partial<Parameters<typeof PullReviews>[0]> = {}) =>
  renderToStaticMarkup(
    <PullReviews
      reviews={[review()]}
      loading={false}
      summary={summary()}
      onRetry={() => {}}
      {...props}
    />,
  );

describe("PullReviews", () => {
  test("renders the overall verdict and each reviewer's comment", () => {
    const html = render({
      summary: summary({ decision: "changes_requested", approvals: 1, changesRequested: 1 }),
      reviews: [
        review({ id: 1, author: { login: "alice", avatarUrl: null, htmlUrl: null }, state: "APPROVED" }),
        review({
          id: 2,
          author: { login: "bob", avatarUrl: null, htmlUrl: null },
          state: "CHANGES_REQUESTED",
          body: "Please fix the **parser** before merging.",
        }),
      ],
    });
    expect(html).toContain("Code reviews");
    expect(html).toContain("Changes requested");
    expect(html).toContain("alice");
    expect(html).toContain("bob");
    expect(html).toContain("<strong>parser</strong>");
  });

  test("renders raw HTML in review bodies instead of dropping it", () => {
    const html = render({
      reviews: [review({
        state: "COMMENTED",
        body: "<details>\n<summary>Why</summary>\n\nBecause <!-- hidden note --> it matters.\n</details>",
      })],
    });
    expect(html).toContain("<details>");
    expect(html).toContain("Why");
    expect(html).toContain("Because");
    expect(html).toContain("it matters.");
    expect(html).not.toContain("hidden note");
  });

  test("shows GitHub's reviewDecision REVIEW_REQUIRED even with no submitted reviews", () => {
    const html = render({
      reviews: [],
      summary: summary({ decision: "none", approvals: 0 }),
      decision: "REVIEW_REQUIRED",
    });
    expect(html).toContain("Review required");
  });

  test("warns when the review list hit the fetch cap", () => {
    const html = render({ truncated: true });
    expect(html).toContain("more reviews than the fetch cap");
  });

  test("shows an explicit unavailable message instead of claiming no reviews", () => {
    const html = render({
      reviews: [],
      summary: summary({ decision: "none", approvals: 0 }),
      unavailable: "Approval status is not available on this GitLab instance.",
    });
    expect(html).toContain("Approval status is not available");
    expect(html).not.toContain("No reviews yet.");
  });

  test("shows the empty state and the error/retry state", () => {
    expect(render({ reviews: [], summary: summary({ decision: "none", approvals: 0 }) })).toContain("No reviews yet.");
    const failed = render({ loading: false, error: "reviews exploded" });
    expect(failed).toContain("reviews exploded");
    expect(failed).toContain("Retry");
    expect(render({ loading: true })).toContain("Loading reviews...");
  });
});
