# PR comments, code reviews and review status

> New subsystem notes for the Git dialog's PR detail. Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map).

The Git dialog's PR detail (`src/mainview/components/kanban/GitHubDialog.tsx`) shows four distinct comment/review surfaces. GitHub folds them into different APIs; GitLab and Bitbucket are dispatched through `src/bun/git-host.ts` `listComments`/`pullReviewComments`/`pullReviews`.

| Surface | Source | Route |
|---|---|---|
| PR/issue description | item body | list/detail |
| Conversation | non-inline comments | `GET /github/comments` |
| Review comments | inline line/range comments | `GET /github/pull-review-comments` |
| Code reviews | submitted reviews: verdict + review-level body, overall verdict | `GET /github/pull-reviews` |

- **Every page is followed.** `listGitHubComments`, `listGitHubPullReviewComments` and `listGitHubPullReviews` follow `Link: rel="next"` up to `GITHUB_COMMENTS_MAX_PAGES` (10 × 100) — the old code stopped after the first 100, which is why busy PRs looked like they were missing comments.
- **Line comments carry ranges and reply anchors.** `GitHubPullLineComment` has `line` plus `startLine` (GitHub `start_line`, GitLab `position.line_range.start`, Bitbucket `inline.start_to`/`start_from`), `originalLine`/`originalStartLine`/`outdated` (GitHub nulls `line` on a moved hunk), `subjectType` (`"file"` for a file-level review comment with no line), and `inReplyToId`. `pullLineCommentRangeLabel` (shared) formats `path:10–12`, `path:12` or `path:file`.
- **Code reviews are not conversation comments.** GitHub's `/issues/:n/comments` endpoint never includes a review's verdict or review-level body, so an APPROVE/REQUEST_CHANGES with only a body was invisible. `/github/pull-reviews` returns `{reviews, summary}`:
  - GitHub: `GET /pulls/:n/reviews` (all submitted reviews, every page).
  - GitLab: `GET /merge_requests/:iid/approvals`; each approver becomes an APPROVED review and `approvals_required` becomes `summary.required`; a 401/403/404 (anonymous/CE/old instance) degrades to no reviews rather than erroring.
  - Bitbucket: the PR's `participants` (`approved`/`state`) become reviews and `reviewers` count as `required`.
  - `summarizePullReviews` (shared) keeps each reviewer's latest submitted verdict (later approval dismisses an earlier request-changes), ignores pending/dismissed reviews, and yields `approved | changes_requested | review_required | commented | none`.
- **GitHub's authoritative verdict prefers `reviewDecision`.** The existing review-threads GraphQL query also reads `reviewDecision` (`APPROVED`/`CHANGES_REQUESTED`/`REVIEW_REQUIRED`); `applyReviewDecision` folds it over the summary so a branch-protected PR with no submitted review still shows "Review required".
- **Rendering.** The `PullReviews` section renders each review's author, state badge and markdown body, plus the overall verdict chip and counts. `ReviewComments` shows the line/range and an `outdated` marker. All Git-dialog markdown uses `GH_MD_REHYPE_PLUGINS` (`rehype-raw` then `rehype-sanitize`): third-party bodies routinely contain `<details>/<summary>`, `<sub>`, `<br>` and HTML comments (`<!-- … -->`), which `react-markdown` otherwise drops whole; the sanitizer keeps GitHub's allow-list so scripts/event handlers are stripped.

Tests: pure helpers in `src/shared/pr-reviews.test.ts`, `src/mainview/lib/pr-reviews.test.ts` and `src/mainview/lib/gh-markdown.test.tsx`; normalizers in `github.test.ts`/`gitlab.test.ts`/`bitbucket.test.ts`; provider request shapes in `*-network.test.ts`; the section itself in `PullReviews.test.tsx`.
