import { describe, expect, test } from "bun:test";
import {
  activeInboxPreset,
  checksSummaryText,
  compactAge,
  inboxFilters,
  INBOX_PRESETS,
  itemDisplayState,
  labelTextColor,
  listKeyTarget,
  loginInitials,
  pullCheckoutCommand,
  reviewDecisionChip,
  summarizeChecks,
} from "./git-workspace.ts";

describe("itemDisplayState", () => {
  test("a merged PR is merged even though its state is closed", () => {
    expect(itemDisplayState({ kind: "pulls", state: "closed", draft: false, mergedAt: "2026-01-01T00:00:00Z" })).toBe("merged");
  });
  test("closed beats draft, draft beats open, and issues are never drafts", () => {
    expect(itemDisplayState({ kind: "pulls", state: "closed", draft: true, mergedAt: null })).toBe("closed");
    expect(itemDisplayState({ kind: "pulls", state: "open", draft: true, mergedAt: null })).toBe("draft");
    expect(itemDisplayState({ kind: "issues", state: "open", draft: true, mergedAt: null })).toBe("open");
    expect(itemDisplayState({ kind: "issues", state: "closed", draft: false, mergedAt: null })).toBe("closed");
  });
});

describe("summarizeChecks", () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion, htmlUrl: null });
  test("no input is no checks", () => {
    const s = summarizeChecks(undefined, null);
    expect(s.overall).toBe("none");
    expect(checksSummaryText(s)).toBe("No checks");
  });
  test("a failure wins over running, and running over passed", () => {
    const s = summarizeChecks([
      run("lint", "completed", "success"),
      run("unit", "completed", "failure"),
      run("e2e", "in_progress", null),
      run("docs", "completed", "skipped"),
      run("old", "completed", "cancelled"),
    ]);
    expect(s).toMatchObject({ total: 5, passed: 1, failed: 2, running: 1, skipped: 1, overall: "failed" });
    expect(s.failedChecks.map((c) => c.name)).toEqual(["unit", "old"]);
    expect(checksSummaryText(s)).toBe("2 failing, 1 running, 1 passed, 1 skipped");
    expect(summarizeChecks([run("a", "queued", null), run("b", "completed", "success")]).overall).toBe("running");
    expect(summarizeChecks([run("a", "completed", "neutral"), run("b", "completed", "success")]).overall).toBe("passed");
  });
  test("legacy commit statuses count too", () => {
    const s = summarizeChecks([], {
      statuses: [
        { context: "ci/jenkins", state: "error", description: null, targetUrl: "https://ci.example/1" },
        { context: "deploy", state: "pending", description: null, targetUrl: null },
      ],
    });
    expect(s).toMatchObject({ failed: 1, running: 1, overall: "failed" });
    expect(s.failedChecks[0]).toEqual({ name: "ci/jenkins", outcome: "failed", url: "https://ci.example/1" });
  });
});

test("reviewDecisionChip", () => {
  expect(reviewDecisionChip("approved")?.tone).toBe("success");
  expect(reviewDecisionChip("changes_requested")?.label).toBe("Changes requested");
  expect(reviewDecisionChip("review_required")?.tone).toBe("warning");
  expect(reviewDecisionChip(null)).toBeNull();
  expect(reviewDecisionChip(undefined)).toBeNull();
});

test("each inbox preset round-trips through activeInboxPreset", () => {
  for (const { preset, kind } of INBOX_PRESETS) {
    const f = inboxFilters(preset);
    expect(f.kind).toBe(kind);
    expect(activeInboxPreset(f)).toBe(preset);
  }
  expect(activeInboxPreset({ kind: "pulls", createdByMe: false, assignedToMe: false, reviewRequested: false })).toBeNull();
  expect(activeInboxPreset({ kind: "issues", createdByMe: false, assignedToMe: false, reviewRequested: true })).toBeNull();
});

describe("listKeyTarget", () => {
  test("steps and clamps", () => {
    expect(listKeyTarget("ArrowDown", 0, 3)).toBe(1);
    expect(listKeyTarget("j", 2, 3)).toBe(2);
    expect(listKeyTarget("k", 0, 3)).toBe(0);
    expect(listKeyTarget("ArrowUp", 2, 3)).toBe(1);
    expect(listKeyTarget("Home", 2, 3)).toBe(0);
    expect(listKeyTarget("End", 0, 3)).toBe(2);
  });
  test("no current row picks an end; other keys and empty lists do nothing", () => {
    expect(listKeyTarget("ArrowDown", -1, 3)).toBe(0);
    expect(listKeyTarget("ArrowUp", -1, 3)).toBe(2);
    expect(listKeyTarget("x", 0, 3)).toBeNull();
    expect(listKeyTarget("ArrowDown", 0, 0)).toBeNull();
  });
});

test("compactAge", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  expect(compactAge("2026-12-18T11:59:40Z", now)).toBe("now");
  expect(compactAge("2026-12-18T11:55:00Z", now)).toBe("5m");
  expect(compactAge("2026-12-18T09:00:00Z", now)).toBe("3h");
  expect(compactAge("2026-12-15T12:00:00Z", now)).toBe("3d");
  expect(compactAge("2026-12-04T12:00:00Z", now)).toBe("2w");
  expect(compactAge(null, now)).toBe("");
  expect(compactAge("not a date", now)).toBe("");
});

test("labelTextColor picks a readable color and ignores bad input", () => {
  expect(labelTextColor("fbca04")).toBe("#000000");
  expect(labelTextColor("0e2a16")).toBe("#ffffff");
  expect(labelTextColor("zzz")).toBeUndefined();
  // Mid gray: black text has the higher contrast (about 5.3:1 against 3.9:1).
  expect(labelTextColor("808080")).toBe("#000000");
  expect(labelTextColor("d73a4a")).toBe("#000000");
  expect(labelTextColor("5319e7")).toBe("#ffffff");
  expect(labelTextColor(null)).toBeUndefined();
});

test("loginInitials", () => {
  expect(loginInitials("dev-tom")).toBe("DT");
  expect(loginInitials("maria")).toBe("MA");
  expect(loginInitials("dependabot[bot]")).toBe("DE");
});

describe("pullCheckoutCommand", () => {
  const base = { number: 128, htmlUrl: "https://gitlab.example.com/acme/rocket/-/merge_requests/128", repo: "acme/rocket", headRef: "feat/offline-sync", crossRepo: false, headRepo: null };
  test("GitHub lets gh pick the remote, forks included", () => {
    expect(pullCheckoutCommand({ ...base, provider: "github", crossRepo: true })).toBe("gh pr checkout 128");
  });
  test("elsewhere it fetches from the repository URL and checks out detached", () => {
    expect(pullCheckoutCommand({ ...base, provider: "gitlab" })).toBe(
      "git fetch https://gitlab.example.com/acme/rocket.git refs/heads/feat/offline-sync && git switch --detach FETCH_HEAD",
    );
  });
  test("a fork's head comes from the fork, and an odd branch name is quoted", () => {
    expect(pullCheckoutCommand({ ...base, provider: "bitbucket", htmlUrl: "https://bitbucket.org/acme/rocket/pull-requests/1", crossRepo: true, headRepo: "kai/rocket", headRef: "fix it's;rm" })).toBe(
      "git fetch https://bitbucket.org/kai/rocket.git 'refs/heads/fix it'\\''s;rm' && git switch --detach FETCH_HEAD",
    );
  });
  test("no fork repository known, no command", () => {
    expect(pullCheckoutCommand({ ...base, provider: "gitlab", crossRepo: true })).toBeNull();
  });
});
