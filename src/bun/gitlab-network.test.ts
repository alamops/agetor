// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Network-level tests for gitlab.ts (TT2, docs/plans/multi-provider-git-modal.md),
// exercising the real request/response path (URL, headers, body, pagination,
// error mapping) via the fetch-mock harness reused from github-test-util.ts.
// Complements gitlab.test.ts, which unit-tests the pure helpers in isolation.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { __clearApiHostCacheForTest } from "./git-provider.ts";
import { cleanupSshStubs, gitlabIssue, gitlabMergeRequest, gitlabNote, mockGitLabFetch, sampleAliasRepo, sampleRepo, sampleSelfHostedRepo, writeSshStub } from "./gitlab-test-util.ts";
import { rmTestDataDir } from "./test-data-dir.ts";
import {
  __gitlabInternals,
  closeGitLabPull,
  createGitLabComment,
  createGitLabIssue,
  createGitLabPull,
  createGitLabPullLineComment,
  getGitLabIssueThread,
  getGitLabPullBlob,
  getGitLabPullChecks,
  getGitLabPullDefaults,
  getGitLabPullDiff,
  getGitLabPullMergeability,
  getGitLabViewer,
  listGitLabComments,
  listGitLabPullReviews,
  listGitLabItems,
  listGitLabLabels,
  mergeGitLabPull,
  normalizeGitLabMergeability,
  replyGitLabLineComment,
  reopenGitLabPull,
  reviewGitLabPull,
  updateGitLabIssue,
} from "./gitlab.ts";

const REPO = sampleRepo();

// getGitLabPullBlob caches an MR's resolved base/head sha + source/target
// project ids across calls (pullBlobDetailCache, 60s TTL) — bun test shares
// one process across every *.test.ts file, and git-host.test.ts's own
// pull-blob happy-path test primes that cache with gitlab.com/acme/app#1.
// Reset before every test in this file (not just the getGitLabPullBlob
// section) so no test here can observe a stale entry left by another file,
// regardless of run order. The tests below also use MR numbers (21-27+)
// distinct from git-host.test.ts's #1 as defense in depth.
//
// gitlabApiBase (docs/plans/per-host-git-api-bases.md) resolves every call's
// host via resolveForgeApiHost (git-provider.ts), which spawns `ssh -G` unless
// AGETOR_SSH_BIN points elsewhere and caches by raw remoteHost — same
// process-sharing hazard as pullBlobDetailCache, plus a second one: an
// un-stubbed `ssh -G -- gitlab.com` would depend on whatever real
// ~/.ssh/config the machine running the suite happens to have. An identity
// stub (echoes its input back as `hostname <input>`) is installed as the
// default AGETOR_SSH_BIN for every test in this file — it reproduces
// production's plain-domain behavior (no matching alias → echo) for every
// existing test's `sampleRepo()`/`sampleSelfHostedRepo()` fixtures without
// depending on the real `ssh` binary or config, and is overridden locally by
// the alias-to-cloud regression test below, which needs a stub that resolves
// to gitlab.com regardless of input. `__clearApiHostCacheForTest` is called
// both before (so a previous test's resolution can't leak in) and after (so
// this file's own resolutions can't leak into a later file — git-host.test.ts
// primes gitlab caches too) each test, mirroring the pullBlobDetailCache
// hygiene above. AGETOR_SSH_BIN itself is saved/restored per test for the
// same cross-file reason.
const ORIGINAL_SSH_BIN = process.env.AGETOR_SSH_BIN;

if (!AGETOR_WINDOWS_SKIP) beforeEach(() => {
  __gitlabInternals.resetGitLabPullBlobCaches();
  __clearApiHostCacheForTest();
  process.env.AGETOR_SSH_BIN = writeSshStub('#!/bin/sh\necho "hostname $3"\n');
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  __clearApiHostCacheForTest();
  cleanupSshStubs();
  if (ORIGINAL_SSH_BIN === undefined) delete process.env.AGETOR_SSH_BIN;
  else process.env.AGETOR_SSH_BIN = ORIGINAL_SSH_BIN;
});

// gitlab.ts resolves its token via github-tokens.ts's raw-host-keyed store
// first, falling back to GITLAB_TOKEN env (see git-provider.ts's
// `gitlabToken`) — an AGETOR_DATA_DIR pointed at an empty mkdtemp dir keeps
// the store empty so every test below deterministically falls through to the
// env var instead of shelling out to `glab` or picking up a real credential.
const ORIGINAL_DATA_DIR = process.env.AGETOR_DATA_DIR;
const ORIGINAL_GITLAB_TOKEN = process.env.GITLAB_TOKEN;
let dataDir: string;

if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "agetor-gitlab-net-"));
  process.env.AGETOR_DATA_DIR = dataDir;
  process.env.GITLAB_TOKEN = "test-token";
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  rmTestDataDir(dataDir);
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.AGETOR_DATA_DIR;
  else process.env.AGETOR_DATA_DIR = ORIGINAL_DATA_DIR;
  if (ORIGINAL_GITLAB_TOKEN === undefined) delete process.env.GITLAB_TOKEN;
  else process.env.GITLAB_TOKEN = ORIGINAL_GITLAB_TOKEN;
});

// ---------------------------------------------------------------------------
// listGitLabItems
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems hits /api/v4/projects/acme%2Fapp/merge_requests with per_page/page/order_by/sort and the PRIVATE-TOKEN header", async () => {
  const mock = mockGitLabFetch([
    { match: "/api/v4/projects/acme%2Fapp/merge_requests", json: [] },
  ]);
  try {
    const res = await listGitLabItems(REPO, { kind: "pulls", state: "open", page: 2, sort: "created", direction: "asc" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0]!;
    expect(call.url).toContain("/api/v4/projects/acme%2Fapp/merge_requests");
    const q = new URL(call.url).searchParams;
    expect(q.get("per_page")).toBe("30");
    expect(q.get("page")).toBe("2");
    expect(q.get("order_by")).toBe("created_at");
    expect(q.get("sort")).toBe("asc");
    expect(call.headers["private-token"]).toBe("test-token");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems sets `state` for open and closed(issues), but omits it entirely for state:\"all\"", async () => {
  const openMock = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "pulls", state: "open" });
    expect(new URL(openMock.calls[0]!.url).searchParams.get("state")).toBe("opened");
  } finally {
    openMock.restore();
  }

  const closedIssuesMock = mockGitLabFetch([{ match: "issues", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "issues", state: "closed" });
    expect(new URL(closedIssuesMock.calls[0]!.url).searchParams.get("state")).toBe("closed");
  } finally {
    closedIssuesMock.restore();
  }

  // "all" is a regression-guard: GitLab's issues list endpoint doesn't
  // document `state=all` the way the MR list does, so "all" is expressed by
  // omitting the `state` param entirely on both endpoints.
  const allMock = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "pulls", state: "all" });
    expect(new URL(allMock.calls[0]!.url).searchParams.has("state")).toBe(false);
  } finally {
    allMock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems joins labels with a comma and sets assignee_username", async () => {
  const mock = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "pulls", state: "open", labels: ["bug", "p1"], assignee: "bob" });
    const q = new URL(mock.calls[0]!.url).searchParams;
    expect(q.get("labels")).toBe("bug,p1");
    expect(q.get("assignee_username")).toBe("bob");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems scope precedence: createdByMe beats assignedToMe beats reviewRequested", async () => {
  const mock = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "pulls", state: "open", createdByMe: true, assignedToMe: true, reviewRequested: true });
    expect(new URL(mock.calls[0]!.url).searchParams.get("scope")).toBe("created_by_me");
  } finally {
    mock.restore();
  }

  const mock2 = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "pulls", state: "open", assignedToMe: true, reviewRequested: true });
    expect(new URL(mock2.calls[0]!.url).searchParams.get("scope")).toBe("assigned_to_me");
  } finally {
    mock2.restore();
  }

  const mock3 = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "pulls", state: "open", reviewRequested: true });
    expect(new URL(mock3.calls[0]!.url).searchParams.get("scope")).toBe("reviews_for_me");
  } finally {
    mock3.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems ignores reviewRequested for issues (no reviewer concept there)", async () => {
  const mock = mockGitLabFetch([{ match: "issues", json: [] }]);
  try {
    await listGitLabItems(REPO, { kind: "issues", state: "open", reviewRequested: true });
    expect(new URL(mock.calls[0]!.url).searchParams.has("scope")).toBe(false);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems closed pulls fan out to two requests (closed, then merged), merged + sorted, hasMore false", async () => {
  const mock = mockGitLabFetch([
    {
      match: /state=closed/,
      json: [{ iid: 1, title: "closed one", state: "closed", web_url: "https://x/1", updated_at: "2026-01-01T00:00:00Z" }],
    },
    {
      match: /state=merged/,
      json: [{ iid: 2, title: "merged one", state: "merged", web_url: "https://x/2", updated_at: "2026-01-05T00:00:00Z" }],
    },
  ]);
  try {
    const res = await listGitLabItems(REPO, { kind: "pulls", state: "closed" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(mock.calls).toHaveLength(2);
    expect(res.items.map((i) => i.number)).toEqual([2, 1]); // newest updatedAt first
    expect(res.hasMore).toBe(false);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems closed issues is a single direct state=closed request (no fan-out)", async () => {
  const mock = mockGitLabFetch([
    { match: /state=closed/, json: [{ iid: 1, title: "t", state: "closed", web_url: "https://x/1" }] },
  ]);
  try {
    const res = await listGitLabItems(REPO, { kind: "issues", state: "closed" });
    expect(res.ok).toBe(true);
    expect(mock.calls).toHaveLength(1);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems (single-state) hasMore is true when x-next-page/Link indicate another page", async () => {
  const mock = mockGitLabFetch([
    {
      match: "merge_requests",
      json: [{ iid: 1, title: "t", state: "opened", web_url: "https://x/1" }],
      headers: { "x-next-page": "2" },
    },
  ]);
  try {
    const res = await listGitLabItems(REPO, { kind: "pulls", state: "open" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.hasMore).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabItems (single-state) hasMore is false with no next-page signal", async () => {
  const mock = mockGitLabFetch([
    { match: "merge_requests", json: [{ iid: 1, title: "t", state: "opened", web_url: "https://x/1" }] },
  ]);
  try {
    const res = await listGitLabItems(REPO, { kind: "pulls", state: "open" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.hasMore).toBe(false);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabPullDefaults / createGitLabPull
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullDefaults reads default_branch from the project GET, head is empty (facade fills it in)", async () => {
  const mock = mockGitLabFetch([
    { match: "/api/v4/projects/acme%2Fapp", json: { default_branch: "main" } },
  ]);
  try {
    const res = await getGitLabPullDefaults(REPO);
    expect(res).toEqual({ ok: true, repo: "acme/app", head: "", base: "main" });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createGitLabPull POSTs source_branch/target_branch and prefixes the title on draft", async () => {
  const mock = mockGitLabFetch([
    { method: "GET", match: "/api/v4/projects/acme%2Fapp", json: { id: 77, default_branch: "main" } },
    {
      method: "POST",
      match: "/merge_requests",
      json: { iid: 3, title: "Draft: Add x", state: "opened", web_url: "https://x/3" },
    },
  ]);
  try {
    const res = await createGitLabPull(REPO, { title: "Add x", body: "desc", base: "main", head: "feature", draft: true });
    expect(res.ok).toBe(true);
    const call = mock.calls.find((c) => c.method === "POST")!;
    const body = JSON.parse(call.body!);
    expect(body).toMatchObject({ title: "Draft: Add x", description: "desc", source_branch: "feature", target_branch: "main", target_project_id: 77 });
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabPullDiff
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullDiff hits raw_diffs and parses the plain-text unified diff into files", async () => {
  const diff = [
    "diff --git a/foo.ts b/foo.ts",
    "index 111..222 100644",
    "--- a/foo.ts",
    "+++ b/foo.ts",
    "@@ -1,1 +1,1 @@",
    "-old",
    "+new",
    "",
  ].join("\n");
  const mock = mockGitLabFetch([{ match: "/merge_requests/5/raw_diffs", text: diff }]);
  try {
    const res = await getGitLabPullDiff(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.files.map((f) => f.path)).toEqual(["foo.ts"]);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabPullBlob
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob old side: reads diff_refs.base_sha from the target project, encoding a subdir+space path as %2F/%20", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/21$/,
      json: { iid: 21, diff_refs: { base_sha: "base-old-1", head_sha: "head-new-1" }, source_project_id: 55, target_project_id: 55 },
    },
    {
      match: /\/projects\/acme%2Fapp\/repository\/files\/assets%2Fsub%2Fmy%20file\.png\/raw\?ref=base-old-1$/,
      text: "OLDBYTES",
      headers: { "content-type": "application/octet-stream" },
    },
  ]);
  try {
    const res = await getGitLabPullBlob(REPO, 21, "assets/sub/my file.png", "old");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.ref).toBe("base-old-1");
    expect(res.contentType).toBe("image/png");
    expect(new TextDecoder().decode(res.bytes)).toBe("OLDBYTES");
    expect(mock.calls.some((c) => c.url.includes("/repository/files/assets%2Fsub%2Fmy%20file.png/raw?ref=base-old-1"))).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob new side: reads diff_refs.head_sha", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/21$/,
      json: { iid: 21, diff_refs: { base_sha: "base-old-1", head_sha: "head-new-1" }, source_project_id: 55, target_project_id: 55 },
    },
    {
      match: /\/repository\/files\/assets%2Fsub%2Fmy%20file\.png\/raw\?ref=head-new-1$/,
      text: "NEWBYTES",
    },
  ]);
  try {
    const res = await getGitLabPullBlob(REPO, 21, "assets/sub/my file.png", "new");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.ref).toBe("head-new-1");
    expect(new TextDecoder().decode(res.bytes)).toBe("NEWBYTES");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob falls back to /versions when diff_refs is missing, using the latest version's shas", async () => {
  const mock = mockGitLabFetch([
    { match: /\/merge_requests\/22$/, json: { iid: 22, source_project_id: 9, target_project_id: 9 } },
    {
      match: "/merge_requests/22/versions",
      json: [
        { base_commit_sha: "vbase-latest", head_commit_sha: "vhead-latest" },
        { base_commit_sha: "vbase-older", head_commit_sha: "vhead-older" },
      ],
    },
    { match: /\/raw\?ref=vbase-latest$/, text: "VERSIONED" },
  ]);
  try {
    const res = await getGitLabPullBlob(REPO, 22, "readme.png", "old");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.ref).toBe("vbase-latest");
    expect(mock.calls.some((c) => c.url.includes("/merge_requests/22/versions"))).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob fork MR: new side fetches the numeric source_project_id, old side still fetches the target project", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/23$/,
      json: { iid: 23, diff_refs: { base_sha: "fbase", head_sha: "fhead" }, source_project_id: 777, target_project_id: 888 },
    },
    { match: /\/projects\/777\/repository\/files\/.*\/raw\?ref=fhead$/, text: "FORKBYTES" },
    { match: /\/projects\/acme%2Fapp\/repository\/files\/.*\/raw\?ref=fbase$/, text: "TARGETBYTES" },
  ]);
  try {
    const newRes = await getGitLabPullBlob(REPO, 23, "img.png", "new");
    expect(newRes.ok).toBe(true);
    if (!newRes.ok) throw new Error(newRes.error);
    expect(newRes.ref).toBe("fhead");
    expect(mock.calls.some((c) => c.url.includes("/projects/777/repository/files/"))).toBe(true);

    const oldRes = await getGitLabPullBlob(REPO, 23, "img.png", "old");
    expect(oldRes.ok).toBe(true);
    if (!oldRes.ok) throw new Error(oldRes.error);
    expect(oldRes.ref).toBe("fbase");
    expect(mock.calls.some((c) => c.url.includes("/projects/acme%2Fapp/repository/files/"))).toBe(true);

    // Only one MR detail fetch across both calls — the detail cache is warm
    // after the first call.
    expect(mock.calls.filter((c) => /\/merge_requests\/23$/.test(c.url))).toHaveLength(1);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob fork 404 retry: a 404 on the fork's raw file is retried once against the target project", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/24$/,
      json: { iid: 24, diff_refs: { base_sha: "fbase2", head_sha: "fhead2" }, source_project_id: 777, target_project_id: 888 },
    },
    { match: /\/projects\/777\/repository\/files\/.*\/raw\?ref=fhead2$/, status: 404, json: { message: "404 Project Not Found" } },
    { match: /\/projects\/acme%2Fapp\/repository\/files\/.*\/raw\?ref=fhead2$/, text: "RETRIED_OK" },
  ]);
  try {
    const res = await getGitLabPullBlob(REPO, 24, "img.png", "new");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.ref).toBe("fhead2");
    expect(new TextDecoder().decode(res.bytes)).toBe("RETRIED_OK");
    expect(mock.calls.some((c) => c.url.includes("/projects/777/repository/files/"))).toBe(true);
    expect(mock.calls.some((c) => c.url.includes("/projects/acme%2Fapp/repository/files/"))).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob detail-cache: two blob calls for the same MR only issue ONE detail fetch", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/25$/,
      json: { iid: 25, diff_refs: { base_sha: "cbase", head_sha: "chead" }, source_project_id: 3, target_project_id: 3 },
    },
    { match: /\/raw\?ref=cbase$/, text: "A" },
    { match: /\/raw\?ref=chead$/, text: "B" },
  ]);
  try {
    const res1 = await getGitLabPullBlob(REPO, 25, "a.png", "old");
    const res2 = await getGitLabPullBlob(REPO, 25, "a.png", "new");
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(mock.calls.filter((c) => /\/merge_requests\/25$/.test(c.url))).toHaveLength(1);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob returns {ok:false, status:404} when the raw file is not present (non-fork)", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/26$/,
      json: { iid: 26, diff_refs: { base_sha: "dbase", head_sha: "dhead" }, source_project_id: 4, target_project_id: 4 },
    },
    { match: /\/raw\?ref=dhead$/, status: 404, json: { message: "404 File Not Found" } },
  ]);
  try {
    const res = await getGitLabPullBlob(REPO, 26, "missing.png", "new");
    expect(res).toEqual({ ok: false, error: "file not present on this side", status: 404 });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullBlob returns 413 from content-length alone, without needing to read a large body", async () => {
  const mock = mockGitLabFetch([
    {
      match: /\/merge_requests\/27$/,
      json: { iid: 27, diff_refs: { base_sha: "ebase", head_sha: "ehead" }, source_project_id: 6, target_project_id: 6 },
    },
    // The response body itself is tiny — the 413 must come purely from the
    // content-length header check, before `.arrayBuffer()` is ever called.
    { match: /\/raw\?ref=ehead$/, text: "x", headers: { "content-length": "21000000" } },
  ]);
  try {
    const res = await getGitLabPullBlob(REPO, 27, "huge.png", "new");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.status).toBe(413);
    expect(res.error).toContain("21 MB");
    expect(mock.calls.filter((c) => c.url.includes("/raw?ref=ehead"))).toHaveLength(1);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// listGitLabComments — system note exclusion
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabComments excludes system notes (label/assignee automation) from the result", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/1/notes",
      json: [
        { id: 1, body: "added label ~bug", system: true, author: { username: "bot" } },
        { id: 2, body: "a real comment", system: false, author: { username: "alice" } },
      ],
    },
  ]);
  try {
    const res = await listGitLabComments(REPO, 1, "pulls");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.comments.map((c) => c.id)).toEqual([2]);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createGitLabComment POSTs {body} to the notes endpoint", async () => {
  const mock = mockGitLabFetch([
    { method: "POST", match: "/issues/7/notes", json: { id: 9, body: "hi", author: null } },
  ]);
  try {
    const res = await createGitLabComment(REPO, 7, "issues", "hi");
    expect(res.ok).toBe(true);
    expect(JSON.parse(mock.calls[0]!.body!)).toEqual({ body: "hi" });
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// createGitLabPullLineComment
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("createGitLabPullLineComment fetches versions first, then POSTs discussions with a full position for RIGHT (new_line)", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/5/versions",
      json: [{ base_commit_sha: "base1", start_commit_sha: "start1", head_commit_sha: "head1" }],
    },
    {
      method: "POST",
      match: "/merge_requests/5/discussions",
      json: { notes: [{ id: 1, body: "nit", position: { new_path: "a.ts", old_path: "a.ts", new_line: 10 } }] },
    },
  ]);
  try {
    const res = await createGitLabPullLineComment(REPO, 5, { path: "a.ts", line: 10, side: "RIGHT", body: "nit" });
    expect(res.ok).toBe(true);
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]!.url).toContain("/merge_requests/5/versions");
    const postBody = JSON.parse(mock.calls[1]!.body!);
    expect(postBody.position).toMatchObject({
      base_sha: "base1",
      start_sha: "start1",
      head_sha: "head1",
      new_line: 10,
    });
    expect(postBody.position.old_line).toBeUndefined();
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createGitLabPullLineComment posts old_line (not new_line) for side:LEFT", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/versions",
      json: [{ base_commit_sha: "b", start_commit_sha: "s", head_commit_sha: "h" }],
    },
    {
      method: "POST",
      match: "/discussions",
      json: { notes: [{ id: 1, body: "nit", position: { old_path: "a.ts", old_line: 4 } }] },
    },
  ]);
  try {
    const res = await createGitLabPullLineComment(REPO, 5, { path: "a.ts", line: 4, side: "LEFT", body: "nit" });
    expect(res.ok).toBe(true);
    const postBody = JSON.parse(mock.calls[1]!.body!);
    expect(postBody.position.old_line).toBe(4);
    expect(postBody.position.new_line).toBeUndefined();
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// replyGitLabLineComment
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("replyGitLabLineComment resolves the discussion id via GET discussions, then POSTs to /discussions/:id/notes", async () => {
  const mock = mockGitLabFetch([
    {
      method: "GET",
      match: "/merge_requests/5/discussions",
      json: [{ id: "disc-abc", notes: [{ id: 42 }] }],
    },
    {
      method: "POST",
      match: "/discussions/disc-abc/notes",
      json: { id: 43, body: "reply", position: { new_path: "a.ts", new_line: 1 } },
    },
  ]);
  try {
    const res = await replyGitLabLineComment(REPO, 5, 42, "reply");
    expect(res.ok).toBe(true);
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[1]!.url).toContain("/discussions/disc-abc/notes");
    expect(JSON.parse(mock.calls[1]!.body!)).toEqual({ body: "reply" });
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabPullChecks
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullChecks GETs the MR for sha/head_pipeline, then commit statuses, mapped to GitHubCheckRun[]", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/9",
      json: { sha: "deadbeef", head_pipeline: { id: 1, status: "running", web_url: "https://ci/1" } },
    },
    {
      match: "/repository/commits/deadbeef/statuses",
      json: [{ id: 5, name: "build", status: "success", target_url: "https://ci/5" }],
    },
  ]);
  try {
    const res = await getGitLabPullChecks(REPO, 9);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.sha).toBe("deadbeef");
    expect(res.checkRuns).toEqual([
      { id: 5, name: "build", status: "completed", conclusion: "success", htmlUrl: "https://ci/5", startedAt: null, completedAt: null },
    ]);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullChecks falls back to a synthetic pipeline entry when there are no per-job statuses", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/9",
      json: { sha: "deadbeef", head_pipeline: { id: 77, status: "running", web_url: "https://ci/pipe/77" } },
    },
    { match: "/statuses", json: [] },
  ]);
  try {
    const res = await getGitLabPullChecks(REPO, 9);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.checkRuns).toEqual([
      { id: 77, name: "pipeline #77", status: "in_progress", conclusion: null, htmlUrl: "https://ci/pipe/77", startedAt: null, completedAt: null },
    ]);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// mergeGitLabPull
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("mergeGitLabPull PUTs /merge with squash:true for method:squash", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/merge_requests/5/merge", json: { state: "merged", merge_commit_sha: "abc" } },
  ]);
  try {
    const res = await mergeGitLabPull(REPO, 5, "squash");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.merged).toBe(true);
    expect(res.sha).toBe("abc");
    expect(JSON.parse(mock.calls[0]!.body!)).toEqual({ squash: true });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mergeGitLabPull PUTs /merge with squash:false for method:merge", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/merge_requests/5/merge", json: { state: "merged" } },
  ]);
  try {
    await mergeGitLabPull(REPO, 5, "merge");
    expect(JSON.parse(mock.calls[0]!.body!)).toEqual({ squash: false });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mergeGitLabPull returns a friendly error on 405 (not mergeable)", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/merge", status: 405, json: { message: "405 Method Not Allowed" } },
  ]);
  try {
    const res = await mergeGitLabPull(REPO, 5, "merge");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toContain("cannot be merged right now");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mergeGitLabPull rejects the \"rebase\" method defensively (GitLab has no rebase merge strategy)", async () => {
  const res = await mergeGitLabPull(REPO, 5, "rebase");
  expect(res.ok).toBe(false);
});

// ---------------------------------------------------------------------------
// close / reopen
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("closeGitLabPull PUTs state_event:close", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/merge_requests/5", json: { iid: 5, title: "t", state: "closed", web_url: "https://x/5" } },
  ]);
  try {
    const res = await closeGitLabPull(REPO, 5);
    expect(res.ok).toBe(true);
    expect(JSON.parse(mock.calls[0]!.body!)).toEqual({ state_event: "close" });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reopenGitLabPull PUTs state_event:reopen", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/merge_requests/5", json: { iid: 5, title: "t", state: "opened", web_url: "https://x/5" } },
  ]);
  try {
    const res = await reopenGitLabPull(REPO, 5);
    expect(res.ok).toBe(true);
    expect(JSON.parse(mock.calls[0]!.body!)).toEqual({ state_event: "reopen" });
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// listGitLabPullReviews - approvals as reviews
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabPullReviews reads the approvals endpoint and summarizes the verdict", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/projects/acme%2Fapp/merge_requests/5/approvals",
      json: {
        approvals_required: 2,
        approvals_left: 0,
        approved: true,
        approved_by: [
          { user: { id: 31, username: "alice" } },
          { user: { id: 32, username: "bob" } },
        ],
      },
    },
  ]);
  try {
    const res = await listGitLabPullReviews(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.reviews.map((r) => r.author?.login)).toEqual(["alice", "bob"]);
    expect(res.summary).toMatchObject({ decision: "approved", approvals: 2, required: 2 });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabPullReviews prefers GitLab's approval status over the approver count", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/projects/acme%2Fapp/merge_requests/7/approvals",
      json: {
        approvals_required: 1,
        approvals_left: 0,
        approved: false,
        approved_by: [{ user: { id: 33, username: "carol" }, approved_at: "2026-01-02T03:04:05Z" }],
      },
    },
  ]);
  try {
    const res = await listGitLabPullReviews(REPO, 7);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.summary).toMatchObject({ decision: "review_required", approvals: 1, required: 1 });
    expect(res.reviews[0]).toMatchObject({ submittedAt: "2026-01-02T03:04:05Z" });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabPullReviews distinguishes unsupported approvals (404) from a verified empty list", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/6/approvals", status: 404, json: { message: "404 Not Found" } },
  ]);
  try {
    const res = await listGitLabPullReviews(REPO, 6);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.reviews).toEqual([]);
    expect(res.summary.decision).toBe("none");
    expect(res.unavailable).toContain("not available");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabPullReviews propagates a 401/403 access error instead of reporting no reviews", async () => {
  for (const status of [401, 403]) {
    const mock = mockGitLabFetch([
      { match: `/merge_requests/${status}/approvals`, status, json: { message: status === 401 ? "401 Unauthorized" : "403 Forbidden" } },
    ]);
    try {
      const res = await listGitLabPullReviews(REPO, status);
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error("expected an access error");
      expect(res.error).toContain(status === 401 ? "requires authentication" : "denied access");
    } finally {
      mock.restore();
    }
  }
});

// ---------------------------------------------------------------------------
// reviewGitLabPull
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("reviewGitLabPull APPROVE POSTs /approve, and posts a note when a body is given", async () => {
  const mock = mockGitLabFetch([
    { method: "POST", match: "/merge_requests/5/approve", json: {} },
    { method: "POST", match: "/merge_requests/5/notes", json: { id: 1, body: "lgtm" } },
  ]);
  try {
    const res = await reviewGitLabPull(REPO, 5, "APPROVE", "lgtm");
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.commentPosted).toBe(true);
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]!.url).toContain("/approve");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reviewGitLabPull APPROVE with no body only hits /approve", async () => {
  const mock = mockGitLabFetch([{ method: "POST", match: "/approve", json: {} }]);
  try {
    const res = await reviewGitLabPull(REPO, 5, "APPROVE");
    expect(res.ok).toBe(true);
    expect(mock.calls).toHaveLength(1);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reviewGitLabPull REQUEST_CHANGES fails fast with no network call — not supported on GitLab", async () => {
  const mock = mockGitLabFetch([]); // any fetch call would throw (unmatched route)
  try {
    const res = await reviewGitLabPull(REPO, 5, "REQUEST_CHANGES", "please fix");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error.toLowerCase()).toContain("not supported on gitlab");
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// create / update issue
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("createGitLabIssue POSTs title/description and joins labels with a comma", async () => {
  const mock = mockGitLabFetch([
    { method: "POST", match: "/issues", json: { iid: 1, title: "Bug", state: "opened", web_url: "https://x/1" } },
  ]);
  try {
    const res = await createGitLabIssue(REPO, { title: "Bug", body: "repro steps", labels: ["bug", "p1"] });
    expect(res.ok).toBe(true);
    const body = JSON.parse(mock.calls[0]!.body!);
    expect(body).toMatchObject({ title: "Bug", description: "repro steps", labels: "bug,p1" });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("updateGitLabIssue PUTs state_event:close for state:closed and joins labels", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/issues/3", json: { iid: 3, title: "Bug", state: "closed", web_url: "https://x/3" } },
  ]);
  try {
    const res = await updateGitLabIssue(REPO, 3, { state: "closed", labels: ["bug", "p1"] });
    expect(res.ok).toBe(true);
    const body = JSON.parse(mock.calls[0]!.body!);
    expect(body).toMatchObject({ state_event: "close", labels: "bug,p1" });
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("updateGitLabIssue PUTs state_event:reopen for state:open, targeting merge_requests when kind:pulls", async () => {
  const mock = mockGitLabFetch([
    { method: "PUT", match: "/merge_requests/3", json: { iid: 3, title: "t", state: "opened", web_url: "https://x/3" } },
  ]);
  try {
    const res = await updateGitLabIssue(REPO, 3, { kind: "pulls", state: "open" });
    expect(res.ok).toBe(true);
    const body = JSON.parse(mock.calls[0]!.body!);
    expect(body).toMatchObject({ state_event: "reopen" });
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabViewer / listGitLabLabels
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabViewer hits /user and maps username to login", async () => {
  const mock = mockGitLabFetch([{ match: "/api/v4/user", json: { username: "octocat" } }]);
  try {
    const res = await getGitLabViewer(REPO);
    expect(res).toEqual({ ok: true, login: "octocat" });
    expect(mock.calls[0]!.headers["private-token"]).toBe("test-token");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabLabels follows pagination and sorts alphabetically", async () => {
  const mock = mockGitLabFetch([
    {
      match: /labels\?per_page=100$/,
      json: [{ name: "wip", color: "#00ff00", description: "" }],
      headers: { "x-next-page": "2" },
    },
    {
      match: /page=2/,
      json: [{ name: "bug", color: "#ff0000", description: "a defect" }],
    },
  ]);
  try {
    const res = await listGitLabLabels(REPO);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.labels.map((l) => l.name)).toEqual(["bug", "wip"]);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// 401 auth hint
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("a 401 response surfaces the authHint wording pointing at Settings", async () => {
  const mock = mockGitLabFetch([
    { match: "/user", status: 401, json: { message: "401 Unauthorized" } },
  ]);
  try {
    const res = await getGitLabViewer(REPO);
    // getGitLabViewer with a token present still calls the endpoint; on 401
    // the authHint wraps the message with a pointer to Settings.
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toContain("Settings");
    expect(res.error).toContain("Git host tokens");
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabIssueThread / listGitLabComments — anonymous-notes 401/403
// degradation (F3, docs/plans/new-task-from-git-issue.md §10). Verified live
// 2026-08-27 against a public gitlab.com project: `GET /issues/:iid` answers
// 200 anonymously, but `GET /issues/:iid/notes` answers 401 even there — the
// item itself is fine, only the comment thread needs a token. `getGitLabIssueThread`
// degrades (returns `ok: true`, `comments: []`, `commentsError` set) rather
// than failing the whole thread for 401/403; any other notes failure (5xx) or
// a failure on the issue fetch itself still fails the thread as before.
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabIssueThread degrades on a 401 from /notes with no token — commentsError explains why", async () => {
  const repo = sampleRepo();
  const savedToken = process.env.GITLAB_TOKEN;
  delete process.env.GITLAB_TOKEN;
  const mock = mockGitLabFetch([
    { match: /\/projects\/acme%2Fapp\/issues\/44$/, json: gitlabIssue({ iid: 44 }) },
    { match: "/issues/44/notes", status: 401, json: { message: "401 Unauthorized" } },
  ]);
  try {
    const res = await getGitLabIssueThread(repo, 44);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.item.number).toBe(44);
    expect(res.comments).toEqual([]);
    expect(res.truncated).toBe(false);
    expect(res.commentsError).toBeTruthy();
    expect(res.commentsError).toContain("requires authentication");
    expect(res.commentsError).toContain("Settings → Git host tokens");
  } finally {
    mock.restore();
    if (savedToken === undefined) delete process.env.GITLAB_TOKEN;
    else process.env.GITLAB_TOKEN = savedToken;
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabIssueThread's commentsError says the token was rejected when one was configured", async () => {
  const repo = sampleRepo();
  const mock = mockGitLabFetch([
    { match: /\/projects\/acme%2Fapp\/issues\/45$/, json: gitlabIssue({ iid: 45 }) },
    { match: "/issues/45/notes", status: 401, json: { message: "401 Unauthorized" } },
  ]);
  try {
    // beforeAll sets GITLAB_TOKEN="test-token" for this whole file, so this
    // request has a token — the rejected-token variant should appear instead
    // of the no-token variant above.
    const res = await getGitLabIssueThread(repo, 45);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.commentsError).toContain("rejected");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabIssueThread also degrades (not fails) on a 403 from /notes", async () => {
  const repo = sampleRepo();
  const mock = mockGitLabFetch([
    { match: /\/projects\/acme%2Fapp\/issues\/46$/, json: gitlabIssue({ iid: 46 }) },
    { match: "/issues/46/notes", status: 403, json: { message: "403 Forbidden" } },
  ]);
  try {
    const res = await getGitLabIssueThread(repo, 46);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.comments).toEqual([]);
    expect(res.commentsError).toContain("denied access");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabIssueThread still fails the whole thread on a non-401/403 notes failure (500)", async () => {
  const repo = sampleRepo();
  const mock = mockGitLabFetch([
    { match: /\/projects\/acme%2Fapp\/issues\/47$/, json: gitlabIssue({ iid: 47 }) },
    { match: "/issues/47/notes", status: 500, json: { message: "Internal Server Error" } },
  ]);
  try {
    const res = await getGitLabIssueThread(repo, 47);
    expect(res.ok).toBe(false);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabIssueThread still fails outright when the issue itself 404s — unchanged 'not found' wording", async () => {
  const repo = sampleRepo();
  const mock = mockGitLabFetch([
    { match: /\/projects\/acme%2Fapp\/issues\/48$/, status: 404, json: { message: "404 Project Not Found" } },
  ]);
  try {
    const res = await getGitLabIssueThread(repo, 48);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toContain("was not found on GitLab");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listGitLabComments surfaces the new 401 wording too (requires authentication)", async () => {
  const repo = sampleRepo();
  const savedToken = process.env.GITLAB_TOKEN;
  delete process.env.GITLAB_TOKEN;
  const mock = mockGitLabFetch([
    { match: "/issues/49/notes", status: 401, json: { message: "401 Unauthorized" } },
  ]);
  try {
    const res = await listGitLabComments(repo, 49, "issues");
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toContain("requires authentication");
    expect(res.error).toContain("Settings → Git host tokens");
  } finally {
    mock.restore();
    if (savedToken === undefined) delete process.env.GITLAB_TOKEN;
    else process.env.GITLAB_TOKEN = savedToken;
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a /-/work_items/N web_url on the issue fixture flows through normalizeItem untouched — normalization is a shared-layer (issue-task.ts) concern, not the adapter's", async () => {
  const repo = sampleRepo();
  const workItemsUrl = "https://gitlab.com/gitlab-com/gl-infra/production/-/work_items/44";
  const mock = mockGitLabFetch([
    { match: /\/projects\/acme%2Fapp\/issues\/50$/, json: gitlabIssue({ iid: 50, web_url: workItemsUrl }) },
    { match: "/issues/50/notes", json: [gitlabNote({ id: 1 })] },
  ]);
  try {
    const res = await getGitLabIssueThread(repo, 50);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.item.htmlUrl).toBe(workItemsUrl);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// getGitLabPullMergeability / normalizeGitLabMergeability
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: detailed_merge_status:conflict -> dirty/mergeable:false, headRef/baseRef from branches, state:open", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/5",
      json: gitlabMergeRequest({
        iid: 5,
        state: "opened",
        detailed_merge_status: "conflict",
        source_branch: "feature",
        target_branch: "main",
        source_project_id: 1,
        target_project_id: 1,
      }),
    },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("dirty");
    expect(res.mergeable).toBe(false);
    expect(res.headRef).toBe("feature");
    expect(res.baseRef).toBe("main");
    expect(res.state).toBe("open");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: detailed_merge_status:mergeable -> clean/mergeable:true", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: gitlabMergeRequest({ detailed_merge_status: "mergeable" }) },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("clean");
    expect(res.mergeable).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: detailed_merge_status:unchecked retries (1.2s apart) until the verdict settles", async () => {
  // mockGitLabFetch's route table always returns the first matching route's
  // fixed response, so it can't express "different body on the 2nd call" —
  // stub globalThis.fetch directly here instead, call-count keyed.
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
    calls++;
    const detailed = calls === 1 ? "unchecked" : "conflict";
    return new Response(JSON.stringify(gitlabMergeRequest({ detailed_merge_status: detailed })), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(calls).toBe(2);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("dirty");
  } finally {
    globalThis.fetch = original;
  }
}, 10_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: falls back to has_conflicts:true -> dirty when detailed_merge_status is absent", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: gitlabMergeRequest({ has_conflicts: true }) },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("dirty");
    expect(res.mergeable).toBe(false);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: falls back to merge_status:can_be_merged -> clean when neither detailed_merge_status nor has_conflicts is present", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: gitlabMergeRequest({ merge_status: "can_be_merged" }) },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("clean");
    expect(res.mergeable).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: ci_must_pass (an explicit blocking reason) maps to blocked", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: gitlabMergeRequest({ detailed_merge_status: "ci_must_pass", merge_status: "can_be_merged" }) },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("blocked");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: a genuinely unrecognized detailed_merge_status fails safe to blocked, NOT falling back to merge_status", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/5",
      json: gitlabMergeRequest({ detailed_merge_status: "future_status", merge_status: "can_be_merged", has_conflicts: false }),
    },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.mergeableState).toBe("blocked");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: source_project_id !== target_project_id -> crossRepo:true, headRepo:null", async () => {
  const mock = mockGitLabFetch([
    {
      match: "/merge_requests/5",
      json: gitlabMergeRequest({ detailed_merge_status: "mergeable", source_project_id: 1, target_project_id: 2 }),
    },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.crossRepo).toBe(true);
    expect(res.headRepo).toBe(null);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: missing source_project_id/target_project_id fails closed to crossRepo:true", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: gitlabMergeRequest({ detailed_merge_status: "mergeable" }) },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.crossRepo).toBe(true);
    expect(res.headRepo).toBe(null);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: state:merged -> merged:true, state:'merged'", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: gitlabMergeRequest({ state: "merged", detailed_merge_status: "mergeable" }) },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.merged).toBe(true);
    expect(res.state).toBe("merged");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitLabPullMergeability: a malformed (non-object) response body fails with the unexpected-response error", async () => {
  const mock = mockGitLabFetch([
    { match: "/merge_requests/5", json: null },
  ]);
  try {
    const res = await getGitLabPullMergeability(REPO, 5);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toContain("unexpected merge request response");
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("normalizeGitLabMergeability: draft:true via the `draft` field", () => {
  const result = normalizeGitLabMergeability(REPO, 5, gitlabMergeRequest({ draft: true, detailed_merge_status: "mergeable" }));
  expect(result?.draft).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("normalizeGitLabMergeability: draft:true via `work_in_progress` when `draft` is false", () => {
  const result = normalizeGitLabMergeability(
    REPO,
    5,
    gitlabMergeRequest({ draft: false, work_in_progress: true, detailed_merge_status: "mergeable" }),
  );
  expect(result?.draft).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("normalizeGitLabMergeability: headSha prefers diff_refs.head_sha over the top-level sha", () => {
  const result = normalizeGitLabMergeability(
    REPO,
    5,
    gitlabMergeRequest({ sha: "sha-fallback", diff_refs: { head_sha: "diff-refs-head" } }),
  );
  expect(result?.headSha).toBe("diff-refs-head");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("normalizeGitLabMergeability: headSha falls back to the top-level sha when diff_refs is absent", () => {
  const result = normalizeGitLabMergeability(REPO, 5, gitlabMergeRequest({ sha: "sha-fallback" }));
  expect(result?.headSha).toBe("sha-fallback");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("normalizeGitLabMergeability: autoMerge:true from merge_when_pipeline_succeeds", () => {
  const result = normalizeGitLabMergeability(REPO, 5, gitlabMergeRequest({ merge_when_pipeline_succeeds: true }));
  expect(result?.autoMerge).toBe(true);
});

// ---------------------------------------------------------------------------
// gitlabApiBase — per-host routing (docs/plans/per-host-git-api-bases.md)
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("self-hosted GitLab: getGitLabPullDiff, getGitLabPullBlob, and getGitLabPullDefaults all hit https://gitlab.mycompany.com/api/v4/...", async () => {
  const repo = sampleSelfHostedRepo();
  // The file-wide beforeEach installs an identity AGETOR_SSH_BIN stub (echoes
  // its input), so this self-hosted domain — no ssh alias involved — resolves
  // to itself, exactly like production's fallback for an unrecognized host.

  const diffMock = mockGitLabFetch([{ match: "/merge_requests/90/raw_diffs", text: "" }]);
  try {
    const res = await getGitLabPullDiff(repo, 90);
    expect(res.ok).toBe(true);
    expect(diffMock.calls).toHaveLength(1);
    expect(diffMock.calls[0]!.url.startsWith("https://gitlab.mycompany.com/api/v4/")).toBe(true);
  } finally {
    diffMock.restore();
  }

  const defaultsMock = mockGitLabFetch([{ match: "/api/v4/projects/acme%2Fapp", json: { default_branch: "main" } }]);
  try {
    const res = await getGitLabPullDefaults(repo);
    expect(res).toEqual({ ok: true, repo: "acme/app", head: "", base: "main" });
    expect(defaultsMock.calls[0]!.url.startsWith("https://gitlab.mycompany.com/api/v4/")).toBe(true);
  } finally {
    defaultsMock.restore();
  }

  const blobMock = mockGitLabFetch([
    {
      match: /\/merge_requests\/91$/,
      json: { iid: 91, diff_refs: { base_sha: "base-91", head_sha: "head-91" }, source_project_id: 55, target_project_id: 55 },
    },
    {
      match: /\/repository\/files\/img\.png\/raw\?ref=head-91$/,
      text: "BYTES",
      headers: { "content-type": "application/octet-stream" },
    },
  ]);
  try {
    const res = await getGitLabPullBlob(repo, 91, "img.png", "new");
    expect(res.ok).toBe(true);
    for (const call of blobMock.calls) {
      expect(call.url.startsWith("https://gitlab.mycompany.com/api/v4/")).toBe(true);
    }
  } finally {
    blobMock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("alias-to-cloud regression guard: an ssh alias whose HostName resolves to gitlab.com keeps hitting https://gitlab.com/api/v4/... (byte-identical to today)", async () => {
  // Overrides the file-wide identity stub with one that always resolves to
  // gitlab.com, regardless of the input host — modeling a `~/.ssh/config`
  // multi-identity alias (`Host gitlab-work.io` / `HostName gitlab.com`).
  process.env.AGETOR_SSH_BIN = writeSshStub("#!/bin/sh\necho 'hostname gitlab.com'\n");
  __clearApiHostCacheForTest();
  const repo = sampleAliasRepo("gitlab-work.io");

  const mock = mockGitLabFetch([{ match: "/merge_requests/92/raw_diffs", text: "" }]);
  try {
    const res = await getGitLabPullDiff(repo, 92);
    expect(res.ok).toBe(true);
    expect(mock.calls[0]!.url.startsWith("https://gitlab.com/api/v4/")).toBe(true);
  } finally {
    mock.restore();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("self-hosted GitLab: listGitLabItems' synthesized webUrl uses the self-hosted host, not gitlab.com", async () => {
  const repo = sampleSelfHostedRepo();
  const mock = mockGitLabFetch([{ match: "merge_requests", json: [] }]);
  try {
    const res = await listGitLabItems(repo, { kind: "pulls", state: "open" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.webUrl).toBe("https://gitlab.mycompany.com/acme/app");
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// Unmatched-route guard
// ---------------------------------------------------------------------------

test.skipIf(AGETOR_WINDOWS_SKIP)("mockGitLabFetch's unmatched-route guard surfaces as a fetch error — guards every test above against a silently-passing unexpected request", async () => {
  // fetchGitLab (gitlab.ts) wraps every `fetch` call in a try/catch that turns
  // a thrown error into `{ok:false,error:...}` rather than letting it reject —
  // so an unmatched route in any test above would show up as a failed
  // assertion on the *response shape*, not an uncaught rejection. This test
  // pins that behavior down directly: a route table with no match for
  // raw_diffs surfaces mockGitLabFetch's own "no route for" message.
  const mock = mockGitLabFetch([{ match: "/api/v4/user", json: { username: "x" } }]);
  try {
    const res = await getGitLabPullDiff(REPO, 1);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toContain("no route for");
  } finally {
    mock.restore();
  }
});
