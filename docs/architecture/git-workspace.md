# Git workspace (the Git dialog's layout)

> How the Git dialog is laid out and navigated. The PR comment and review surfaces and the agent actions on a PR are in [pr-reviews-and-comments.md](pr-reviews-and-comments.md); launching a task from an issue is [issue-tasks.md](issue-tasks.md). Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map).

The Git dialog (`src/mainview/components/kanban/GitHubDialog.tsx`) is a near-full-window workspace (`h-[92vh] w-[96vw] max-w-[1680px]`) so a user can read, review, merge and triage without leaving the app. The presentational pieces are in `components/kanban/git/GitWorkspaceParts.tsx`; the pure helpers in `src/mainview/lib/git-workspace.ts` (tested in `git-workspace.test.ts`).

## Layout

Three columns under a slim header (provider, repository, rate limit, open on the provider, Refresh, Close):

1. **Rail** (`GitNavRail`, `git-nav-rail`): the project picker, **Pull requests** and **Issues** (the active one shows how many items the current list has loaded, whatever its Open/Closed/All state), **For you** (`INBOX_PRESETS`: Review requests and My pull requests, named with the provider's noun, and Assigned to me, which lists issues), then the repository panels the provider supports (Actions, Releases, Labels, Milestones, Projects, Discussions, Notifications), and a keyboard hint. A rail button's accessible name is its label, so `getByRole("button", {name: "Issues", exact: true})` still finds it.
2. **List** (380 px): heading and count, **New** (`aria-label` "New PR"/"New issue"), the search box, the Open/Closed/All `SegmentedControl`, a **Filters** drawer (`git-filters-toggle`, `git-filters`: labels, assignee, sort, Mine chips) and the rows (`GitItemListRow`, `git-list-row`). A row is a button named `#N title`; it shows the state icon, title, number, author, compact age, a draft tag, labels (`LabelChip`, text black or white, whichever has the higher WCAG contrast on the label color: `labelTextColor`), the comment count and an assignee avatar. Rows never render markdown. Below `xl` the list hides while a detail is open.
3. **Detail** (`git-detail-pane`): the item, or an empty state (`git-detail-empty`) that offers New.

A compose view (New PR, New issue) and a repository panel replace the list and detail with a centered page that has a Back button.

**For you** presets are list filters, not routes: `inboxFilters(preset)` gives the kind and the involvement (`mine`) filters, `openInbox` applies them and sets the state to open, and `activeInboxPreset` lights the rail button whose filters are on. Opening Pull requests or Issues from the rail clears the `mine` filters.

## Keyboard

`onWorkspaceKeyDown` on the dialog body: `/` focuses search; `j`/`k`, the arrow keys, Home and End move through the list (`listKeyTarget`) and open the row; ArrowDown in the search box jumps to the first row; Escape goes back from a detail (the dialog keeps its own Escape rule, [prompt-composer.md](prompt-composer.md)). The handler ignores keys from inputs, textareas, tabs, radio groups and open popovers. Below `xl` an open item hides the list, so a key that opens a row moves focus to the item's pane instead of the hidden row, and `/` brings the list back before focusing search. The diff, checks and status loaders track their latest request per item, so a request superseded by fast navigation still clears its item's loading flag and a return to the item fetches again.

## The PR and issue page (`GitHubItemDetail`)

- **Header:** Back (`aria-label` "Back"), title and number, `GitStatePill` (`git-state-pill`: Open, Draft, Merged, Closed), "who wants to merge N commits into base from head", the primary agent button (`pull-review-with-agent` on a PR, `issue-work-with-agetor` on an issue), Edit and Open on the provider.
- **Status strip** (`pull-status-strip`, PRs): the checks chip (`summarizeChecks` over check runs and commit statuses; opens the Checks tab), the review decision (`reviewDecisionChip`), the merge state (`shortMergeLabel`, `pull-status-merge`), and the two code-changing agent actions, **Fix checks with Agetor** and **Address N comments with Agetor** ([pr-reviews-and-comments.md](pr-reviews-and-comments.md#review-and-reply-with-an-agent)).
- **Tabs** (`DetailTabs`, `role="tab"`, `git-tab-<key>`): Conversation, Commits, Checks, Files changed. Conversation holds the description card (`git-item-description`), code reviews, review comments, the conversation and the merge box (`pull-merge-box`: merge first, then the user's own review, then Close behind a disclosure). Checks lists failed runs first with a duration, under a failing-checks banner; the summary counts a commit status only when it belongs to the head the check runs describe (a cached status is refetched once the head moves), and a skipped check never reads as passed. Files changed is the diff with the pending review; it stays mounted (hidden) once opened, so an inline comment being typed survives a switch to another tab.
- **Sidebar** (`git-item-sidebar`, beside the conversation from `2xl`, under it below): reviewers with their latest verdict (`latestReviewByUser`), assignees, labels, milestone, linked issues, the branch with a copy-checkout button (`git-copy-checkout`, `pullCheckoutCommand`: `gh pr checkout <n>` on GitHub, which finds the remote and forks itself; elsewhere a fetch of the head from the repository's own URL, the fork's for a fork, checked out detached so a stale local branch of the same name is never reused), and Triage behind Edit. On an issue the sidebar is `IssueActions` (`issue-actions`): triage, state, sub-issues, lock and transfer.

The issue task dialog (`CreateTaskFromIssueDialog`) is opened from the header, so the issue page has one way in. The project picker is disabled while a create is in flight, so the created item can't land in another project's view.

## Screenshots

`e2e/git-workspace-shots.spec.ts` tours the workspace in light and dark against the `acme/rocket` fixture (`e2e/git-workspace-fixture.ts`). It is skipped unless `AGETOR_GIT_SHOTS_DIR` names a folder for the PNGs.
