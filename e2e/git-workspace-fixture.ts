import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StubRoute } from "./github-stub";

/**
 * A realistic GitHub repository for the Git workspace specs: several pull
 * requests and issues with labels, assignees, reviews, checks, inline review
 * comments, a conversation and a diff, so the list, the PR page and the issue
 * page all have something on every tab.
 */

export const REPO = "acme/rocket";
export const REPO_PATH = `/repos/${REPO}`;
export const MAIN_PR = 128;
export const MAIN_ISSUE = 214;
export const HEAD_BRANCH = "feat/offline-sync";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

export async function initWorkspaceRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "agetor-e2e-git-workspace-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "e2e@example.com"]);
  git(dir, ["config", "user.name", "e2e"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["remote", "add", "origin", `https://github.com/${REPO}.git`]);
  await writeFile(path.join(dir, "README.md"), "rocket\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);
  git(dir, ["checkout", "-q", "-b", HEAD_BRANCH]);
  await writeFile(path.join(dir, "sync.ts"), "export const sync = true;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "offline sync"]);
  git(dir, ["checkout", "-q", "main"]);
  return dir;
}

const user = (login: string) => ({ login, avatar_url: null, html_url: `https://github.com/${login}` });

const LABELS = {
  bug: { name: "bug", color: "d73a4a", description: "Something isn't working" },
  feature: { name: "feature", color: "0e8a16", description: "New feature" },
  perf: { name: "performance", color: "fbca04", description: "" },
  docs: { name: "docs", color: "0075ca", description: "" },
  ux: { name: "ux", color: "a371f7", description: "" },
  good: { name: "good first issue", color: "7057ff", description: "" },
};

const MILESTONE = { number: 3, title: "v2.4", state: "open", html_url: `https://github.com/${REPO}/milestone/3` };

interface PullSeed {
  number: number;
  title: string;
  author: string;
  labels: Array<(typeof LABELS)[keyof typeof LABELS]>;
  draft?: boolean;
  comments: number;
  updated: string;
  head: string;
  assignees?: string[];
  state?: "open" | "closed";
  merged?: boolean;
}

const PULLS: PullSeed[] = [
  { number: MAIN_PR, title: "Add offline sync for the task queue", author: "maria", labels: [LABELS.feature, LABELS.perf], comments: 4, updated: "2026-12-17T16:20:00Z", head: HEAD_BRANCH, assignees: ["e2e-user"] },
  { number: 131, title: "Fix crash when a worktree path has spaces", author: "dev-tom", labels: [LABELS.bug], comments: 2, updated: "2026-12-17T11:05:00Z", head: "fix/worktree-spaces" },
  { number: 127, title: "Redesign the onboarding checklist", author: "e2e-user", labels: [LABELS.ux], comments: 0, updated: "2026-12-16T09:40:00Z", head: "ux/onboarding", draft: true },
  { number: 125, title: "Docs: explain harness stacks with diagrams", author: "lin", labels: [LABELS.docs], comments: 7, updated: "2026-12-15T18:12:00Z", head: "docs/stacks" },
  { number: 122, title: "Speed up the board's first paint by 40%", author: "maria", labels: [LABELS.perf], comments: 1, updated: "2026-12-14T13:30:00Z", head: "perf/first-paint" },
  { number: 119, title: "Bump vite from 7.1.2 to 7.2.0", author: "dependabot[bot]", labels: [], comments: 0, updated: "2026-12-12T08:00:00Z", head: "dependabot/npm/vite-7.2.0" },
];

const ISSUES = [
  { number: MAIN_ISSUE, title: "Tasks lose their scroll position after a restart", author: "kai", labels: [LABELS.bug], comments: 3, updated: "2026-12-17T15:00:00Z", assignees: ["e2e-user"] },
  { number: 211, title: "Let me pick a default agent per project", author: "e2e-user", labels: [LABELS.feature, LABELS.ux], comments: 5, updated: "2026-12-16T20:00:00Z", assignees: [] },
  { number: 207, title: "Typo in the settings tooltip for Keep awake", author: "sam", labels: [LABELS.docs, LABELS.good], comments: 0, updated: "2026-12-15T10:00:00Z", assignees: [] },
  { number: 203, title: "Board freezes for a second when 500 tasks are archived", author: "maria", labels: [LABELS.bug, LABELS.perf], comments: 9, updated: "2026-12-13T17:45:00Z", assignees: ["maria"] },
];

const PR_BODY = `## Why

When the network drops, queued messages are lost and the user has to retype them.

## What

- Queue messages in IndexedDB while offline
- Replay them in order once the connection is back
- Show a small "Offline — 3 queued" chip on the run panel

Closes #${MAIN_ISSUE}

## Testing

- [x] Unit tests for the replay order
- [x] Manual test with the network throttled
- [ ] Windows`;

function pullPayload(seed: PullSeed) {
  return {
    number: seed.number,
    title: seed.title,
    state: seed.state ?? "open",
    html_url: `https://github.com/${REPO}/pull/${seed.number}`,
    user: user(seed.author),
    assignees: (seed.assignees ?? []).map(user),
    milestone: seed.number === MAIN_PR ? MILESTONE : null,
    body: seed.number === MAIN_PR ? PR_BODY : `This pull request ${seed.title.toLowerCase()}.`,
    labels: seed.labels,
    comments: seed.comments,
    created_at: "2026-12-10T09:00:00Z",
    updated_at: seed.updated,
    closed_at: null,
    merged_at: seed.merged ? seed.updated : null,
    locked: false,
    draft: !!seed.draft,
    head: { ref: seed.head, sha: `${seed.number}abc0000000000000000000000000000000000`.slice(0, 40), repo: { full_name: REPO } },
    base: { ref: "main", repo: { full_name: REPO } },
    mergeable: true,
    mergeable_state: seed.number === MAIN_PR ? "blocked" : "clean",
    rebaseable: true,
    merged: !!seed.merged,
    auto_merge: null,
    requested_reviewers: seed.number === MAIN_PR ? [user("lin")] : [],
    requested_teams: [],
    additions: 214,
    deletions: 37,
    changed_files: 3,
  };
}

function issuePayload(seed: (typeof ISSUES)[number]) {
  return {
    number: seed.number,
    title: seed.title,
    state: "open",
    html_url: `https://github.com/${REPO}/issues/${seed.number}`,
    user: user(seed.author),
    assignees: seed.assignees.map(user),
    milestone: seed.number === MAIN_ISSUE ? MILESTONE : null,
    body: seed.number === MAIN_ISSUE
      ? "Steps to reproduce:\n\n1. Open a long task and scroll halfway up\n2. Quit Agetor and open it again\n3. Open the same task\n\n**Expected:** the run panel is where I left it.\n**Actual:** it jumps to the bottom.\n\n```\nAgetor 2.3.1 · macOS 26.1\n```"
      : `${seed.title}.`,
    labels: seed.labels,
    comments: seed.comments,
    created_at: "2026-12-09T09:00:00Z",
    updated_at: seed.updated,
    closed_at: null,
    locked: false,
  };
}

const PR_COMMENTS = [
  { id: 9001, body: "Love this. Could the chip also say when the last sync happened?", user: user("lin"), created_at: "2026-12-16T10:00:00Z", updated_at: "2026-12-16T10:00:00Z", html_url: `https://github.com/${REPO}/pull/${MAIN_PR}#issuecomment-9001` },
  { id: 9002, body: "Good idea, added `Last synced 2 min ago` in the tooltip.", user: user("maria"), created_at: "2026-12-16T12:30:00Z", updated_at: "2026-12-16T12:30:00Z", html_url: `https://github.com/${REPO}/pull/${MAIN_PR}#issuecomment-9002` },
];

const ISSUE_COMMENTS = [
  { id: 9101, body: "I can reproduce this on 2.3.1. It looks like the anchor is only saved on close, not on quit.", user: user("maria"), created_at: "2026-12-15T09:00:00Z", updated_at: "2026-12-15T09:00:00Z", html_url: `https://github.com/${REPO}/issues/${MAIN_ISSUE}#issuecomment-9101` },
  { id: 9102, body: "Same here on Windows.", user: user("dev-tom"), created_at: "2026-12-16T09:00:00Z", updated_at: "2026-12-16T09:00:00Z", html_url: `https://github.com/${REPO}/issues/${MAIN_ISSUE}#issuecomment-9102` },
];

const REVIEW_COMMENTS = [
  {
    id: 9201,
    body: "Should this be bounded? A long outage could queue thousands of messages.",
    user: user("lin"),
    created_at: "2026-12-16T11:00:00Z",
    updated_at: "2026-12-16T11:00:00Z",
    html_url: `https://github.com/${REPO}/pull/${MAIN_PR}#discussion_r9201`,
    path: "sync.ts",
    line: 1,
    side: "RIGHT",
    subject_type: "line",
    diff_hunk: "@@ -0,0 +1 @@\n+export const sync = true;",
  },
];

const REVIEWS = [
  { id: 9301, user: user("lin"), state: "CHANGES_REQUESTED", body: "Nearly there, one question about the queue bound.", submitted_at: "2026-12-16T11:05:00Z", html_url: `https://github.com/${REPO}/pull/${MAIN_PR}#pullrequestreview-9301`, commit_id: "x" },
  { id: 9302, user: user("dev-tom"), state: "APPROVED", body: "", submitted_at: "2026-12-16T15:00:00Z", html_url: `https://github.com/${REPO}/pull/${MAIN_PR}#pullrequestreview-9302`, commit_id: "x" },
];

const COMMITS = [
  { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", commit: { message: "Queue messages while offline", author: { name: "maria", date: "2026-12-14T10:00:00Z" } }, author: user("maria"), html_url: "https://github.com/acme/rocket/commit/a1b2c3d" },
  { sha: "b2c3d4e5f60718293a4b5c6d7e8f901234567890", commit: { message: "Replay the queue in order", author: { name: "maria", date: "2026-12-15T10:00:00Z" } }, author: user("maria"), html_url: "https://github.com/acme/rocket/commit/b2c3d4e" },
  { sha: "c3d4e5f60718293a4b5c6d7e8f90123456789012", commit: { message: "Show the offline chip", author: { name: "maria", date: "2026-12-16T12:00:00Z" } }, author: user("maria"), html_url: "https://github.com/acme/rocket/commit/c3d4e5f" },
];

const CHECK_RUNS = [
  { id: 1, name: "typecheck", status: "completed", conclusion: "success", html_url: "https://github.com/acme/rocket/runs/1", details_url: null, started_at: "2026-12-16T12:01:00Z", completed_at: "2026-12-16T12:02:10Z", app: { slug: "github-actions", name: "GitHub Actions" } },
  { id: 2, name: "unit tests (macos)", status: "completed", conclusion: "success", html_url: "https://github.com/acme/rocket/runs/2", details_url: null, started_at: "2026-12-16T12:01:00Z", completed_at: "2026-12-16T12:06:40Z", app: { slug: "github-actions", name: "GitHub Actions" } },
  { id: 3, name: "unit tests (windows)", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/rocket/runs/3", details_url: null, started_at: "2026-12-16T12:01:00Z", completed_at: "2026-12-16T12:09:12Z", app: { slug: "github-actions", name: "GitHub Actions" }, output: { title: "2 tests failed", summary: "sync.test.ts: replay keeps order" } },
  { id: 4, name: "e2e (chromium)", status: "in_progress", conclusion: null, html_url: "https://github.com/acme/rocket/runs/4", details_url: null, started_at: "2026-12-16T12:01:00Z", completed_at: null, app: { slug: "github-actions", name: "GitHub Actions" } },
];

const DIFF = `diff --git a/sync.ts b/sync.ts
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/sync.ts
@@ -0,0 +1,12 @@
+export const sync = true;
+
+export interface QueuedMessage {
+  id: string;
+  text: string;
+  queuedAt: number;
+}
+
+export function replay(queue: QueuedMessage[]): QueuedMessage[] {
+  return [...queue].sort((a, b) => a.queuedAt - b.queuedAt);
+}
+
diff --git a/src/run-panel.tsx b/src/run-panel.tsx
index 2222222..3333333 100644
--- a/src/run-panel.tsx
+++ b/src/run-panel.tsx
@@ -10,7 +10,9 @@ export function RunPanel() {
   const [open, setOpen] = useState(false);
-  const status = useStatus();
+  const status = useStatus();
+  const queued = useOfflineQueue();
   return (
-    <aside>{status}</aside>
+    <aside>{status}{queued > 0 && <Chip>Offline — {queued} queued</Chip>}</aside>
   );
 }
`;

export function workspaceRoutes(): StubRoute[] {
  const pullList = PULLS.map(pullPayload);
  const issueList = ISSUES.map(issuePayload);
  const pullRe = (suffix: string) => new RegExp(`^${REPO_PATH}/pulls/(\\d+)${suffix}$`);
  return [
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls$`), body: pullList },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues$`), body: issueList },
    { method: "GET", path: pullRe(""), accept: /diff/, body: () => ({ status: 200, body: DIFF, contentType: "text/plain" }) },
    {
      method: "GET",
      path: pullRe(""),
      body: (req: { path: string }) => {
        const n = Number(/pulls\/(\d+)$/.exec(req.path)?.[1]);
        const seed = PULLS.find((p) => p.number === n) ?? PULLS[0]!;
        return pullPayload(seed);
      },
    },
    {
      method: "GET",
      path: new RegExp(`^${REPO_PATH}/issues/(\\d+)$`),
      body: (req: { path: string }) => {
        const n = Number(/issues\/(\d+)$/.exec(req.path)?.[1]);
        const seed = ISSUES.find((i) => i.number === n);
        return seed ? issuePayload(seed) : { status: 404, body: { message: "Not Found" } };
      },
    },
    { method: "GET", path: "/user", body: { login: "e2e-user", id: 1 } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}$`), body: { permissions: { push: true, admin: true, maintain: true }, default_branch: "main", full_name: REPO } },
    { method: "GET", path: pullRe("/commits"), body: COMMITS },
    { method: "GET", path: pullRe("/files"), body: [] },
    { method: "GET", path: pullRe("/comments"), body: (req: { path: string }) => (req.path.includes(`/${MAIN_PR}/`) ? REVIEW_COMMENTS : []) },
    { method: "GET", path: pullRe("/reviews"), body: (req: { path: string }) => (req.path.includes(`/${MAIN_PR}/`) ? REVIEWS : []) },
    { method: "GET", path: pullRe("/requested_reviewers"), body: { users: [user("lin")], teams: [] } },
    {
      method: "GET",
      path: new RegExp(`^${REPO_PATH}/issues/(\\d+)/comments$`),
      body: (req: { path: string }) => (req.path.includes(`/${MAIN_PR}/`) ? PR_COMMENTS : req.path.includes(`/${MAIN_ISSUE}/`) ? ISSUE_COMMENTS : []),
    },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/\\d+/sub_issues$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/\\d+/timeline$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/commits/[^/]+/check-runs$`), body: { total_count: CHECK_RUNS.length, check_runs: CHECK_RUNS } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/commits/[^/]+/status$`), body: { state: "pending", statuses: [] } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/labels$`), body: Object.values(LABELS) },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/milestones$`), body: [{ ...MILESTONE, description: "", open_issues: 4, closed_issues: 9, due_on: null }] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/assignees$`), body: ["e2e-user", "maria", "lin", "dev-tom", "kai"].map(user) },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/releases$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/tags$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/branches$`), body: [{ name: "main" }, { name: HEAD_BRANCH }] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/\\d+/reactions$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/comments/\\d+/reactions$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/comments/\\d+/reactions$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/actions/runs$`), body: { workflow_runs: [] } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/actions/workflows$`), body: { workflows: [] } },
    { method: "GET", path: "/notifications", body: [] },
    {
      method: "POST",
      path: "/graphql",
      body: {
        data: {
          repository: {
            pullRequest: {
              reviewDecision: "CHANGES_REQUESTED",
              closingIssuesReferences: { nodes: [{ number: MAIN_ISSUE, title: ISSUES[0]!.title, state: "OPEN", url: `https://github.com/${REPO}/issues/${MAIN_ISSUE}`, repository: { nameWithOwner: REPO } }] },
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ id: "PRRT_9201", isResolved: false, isOutdated: false, comments: { nodes: [{ databaseId: 9201 }] } }] },
            },
            issue: { isPinned: false },
          },
        },
      },
    },
  ];
}
