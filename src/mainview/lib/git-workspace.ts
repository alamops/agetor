/**
 * Pure helpers for the Git workspace (the Git dialog's list, PR page and issue
 * page): an item's display state, the checks roll-up the PR status strip and
 * the Checks tab show, the "For you" inbox presets, and list keyboard moves.
 * No React and no DOM, so each rule is unit-tested on its own.
 * Contract: docs/architecture/git-workspace.md.
 */
import type {
  GitHubCheckRun,
  GitHubCommitStatus,
  GitHubListItem,
  GitHubPullReviewDecision,
} from "../../shared/types.ts";

/** What a list row or a page header calls an item's state. */
export type GitItemDisplayState = "open" | "draft" | "merged" | "closed";

export function itemDisplayState(item: Pick<GitHubListItem, "kind" | "state" | "draft" | "mergedAt">): GitItemDisplayState {
  if (item.kind === "pulls" && item.mergedAt) return "merged";
  if (item.state === "closed") return "closed";
  if (item.kind === "pulls" && item.draft) return "draft";
  return "open";
}

/** The label a state pill shows. A closed issue is "Closed"; GitHub calls it the same. */
export function displayStateLabel(state: GitItemDisplayState): string {
  switch (state) {
    case "open":
      return "Open";
    case "draft":
      return "Draft";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
  }
}

/** One check, flattened from a check run or a legacy commit status. */
export interface CheckEntry {
  name: string;
  outcome: "passed" | "failed" | "running" | "skipped";
  url: string | null;
}

function checkRunOutcome(run: Pick<GitHubCheckRun, "status" | "conclusion">): CheckEntry["outcome"] {
  if (run.status !== "completed") return "running";
  switch (run.conclusion) {
    case "success":
      return "passed";
    case "neutral":
    case "skipped":
      return "skipped";
    default:
      // failure, cancelled, timed_out, action_required, stale, startup_failure
      return "failed";
  }
}

function statusOutcome(state: string): CheckEntry["outcome"] {
  if (state === "success") return "passed";
  if (state === "pending") return "running";
  return "failed";
}

export interface ChecksSummary {
  total: number;
  passed: number;
  failed: number;
  running: number;
  skipped: number;
  /** The failed checks, in the order they arrived. */
  failedChecks: CheckEntry[];
  /** `failed` when anything failed, else `running` when anything is still going, else `passed`; `none` with no checks. */
  overall: "none" | "passed" | "failed" | "running";
}

/**
 * Rolls a PR head's check runs and legacy commit statuses into one summary.
 * Either input may be missing while it loads; a missing input counts as no
 * checks, so the strip can show what it has.
 */
export function summarizeChecks(
  runs: ReadonlyArray<Pick<GitHubCheckRun, "name" | "status" | "conclusion" | "htmlUrl">> | undefined,
  status?: Pick<GitHubCommitStatus, "statuses"> | null,
): ChecksSummary {
  const entries: CheckEntry[] = [];
  for (const run of runs ?? []) entries.push({ name: run.name, outcome: checkRunOutcome(run), url: run.htmlUrl });
  for (const s of status?.statuses ?? []) entries.push({ name: s.context, outcome: statusOutcome(s.state), url: s.targetUrl ?? null });
  const count = (o: CheckEntry["outcome"]) => entries.filter((e) => e.outcome === o).length;
  const passed = count("passed");
  const failed = count("failed");
  const running = count("running");
  const skipped = count("skipped");
  const overall: ChecksSummary["overall"] =
    entries.length === 0 ? "none" : failed > 0 ? "failed" : running > 0 ? "running" : "passed";
  return { total: entries.length, passed, failed, running, skipped, failedChecks: entries.filter((e) => e.outcome === "failed"), overall };
}

/** The one-line text of a checks summary, e.g. `1 failing, 1 running, 2 passed`. */
export function checksSummaryText(s: ChecksSummary): string {
  if (s.total === 0) return "No checks";
  const parts: string[] = [];
  if (s.failed) parts.push(`${s.failed} failing`);
  if (s.running) parts.push(`${s.running} running`);
  if (s.passed) parts.push(`${s.passed} passed`);
  if (s.skipped) parts.push(`${s.skipped} skipped`);
  return parts.join(", ");
}

/** The review-decision chip's text and tone, or null when there's nothing to say. */
export function reviewDecisionChip(
  decision: GitHubPullReviewDecision | null | undefined,
): { label: string; tone: "success" | "danger" | "warning" } | null {
  switch (decision) {
    case "approved":
      return { label: "Approved", tone: "success" };
    case "changes_requested":
      return { label: "Changes requested", tone: "danger" };
    case "review_required":
      return { label: "Review required", tone: "warning" };
    default:
      return null;
  }
}

/** The "For you" inbox entries in the side rail. Each one is a filter preset over the list. */
export type InboxPreset = "review-requested" | "assigned" | "created";

export interface InboxFilters {
  kind: "pulls" | "issues";
  createdByMe: boolean;
  assignedToMe: boolean;
  reviewRequested: boolean;
}

export const INBOX_PRESETS: ReadonlyArray<{ preset: InboxPreset; label: string; kind: "pulls" | "issues" }> = [
  { preset: "review-requested", label: "Review requests", kind: "pulls" },
  { preset: "assigned", label: "Assigned to me", kind: "issues" },
  { preset: "created", label: "My pull requests", kind: "pulls" },
];

export function inboxFilters(preset: InboxPreset): InboxFilters {
  switch (preset) {
    case "review-requested":
      return { kind: "pulls", createdByMe: false, assignedToMe: false, reviewRequested: true };
    case "assigned":
      return { kind: "issues", createdByMe: false, assignedToMe: true, reviewRequested: false };
    case "created":
      return { kind: "pulls", createdByMe: true, assignedToMe: false, reviewRequested: false };
  }
}

/** Which preset, if any, the current filters are exactly. */
export function activeInboxPreset(f: InboxFilters): InboxPreset | null {
  for (const { preset } of INBOX_PRESETS) {
    const p = inboxFilters(preset);
    if (p.kind === f.kind && p.createdByMe === f.createdByMe && p.assignedToMe === f.assignedToMe && p.reviewRequested === f.reviewRequested) {
      return preset;
    }
  }
  return null;
}

/**
 * The list row a key press moves to: `j`/ArrowDown and `k`/ArrowUp step,
 * Home/End jump. Returns null for any other key, or an empty list. With no
 * current row, a step down picks the first row and a step up the last.
 */
export function listKeyTarget(key: string, current: number, length: number): number | null {
  if (length === 0) return null;
  switch (key) {
    case "ArrowDown":
    case "j":
      return current < 0 ? 0 : Math.min(length - 1, current + 1);
    case "ArrowUp":
    case "k":
      return current < 0 ? length - 1 : Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

/** `2m`, `3h`, `5d`, `4w`, then a short date: the compact age a list row shows. */
export function compactAge(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}d`;
  if (d < 35) return `${Math.round(d / 7)}w`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: d > 300 ? "numeric" : undefined });
}

/** A label's text color on its own `#rrggbb` background, picked for contrast. */
export function labelTextColor(hex: string | null | undefined): "#000000" | "#ffffff" | undefined {
  if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return undefined;
  // WCAG relative luminance on linearized sRGB, then the text color with the
  // higher contrast ratio against it (white wins only when it really does).
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin(parseInt(hex.slice(0, 2), 16)) + 0.7152 * lin(parseInt(hex.slice(2, 4), 16)) + 0.0722 * lin(parseInt(hex.slice(4, 6), 16));
  const contrastWithBlack = (L + 0.05) / 0.05;
  const contrastWithWhite = 1.05 / (L + 0.05);
  return contrastWithBlack >= contrastWithWhite ? "#000000" : "#ffffff";
}

/** Up to two initials for an avatar placeholder: `dev-tom` → `DT`, `maria` → `MA`. */
export function loginInitials(login: string): string {
  const clean = login.replace(/\[bot\]$/, "");
  const parts = clean.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

/** Shell single-quote a value for a copied command. */
function shellQuote(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The command the PR sidebar copies to check a PR out locally, or null when
 * there isn't a safe one. It never names a remote (the project's provider
 * remote need not be `origin`): on GitHub `gh pr checkout` resolves the remote
 * and forks itself; elsewhere the head is fetched from the repository's own
 * URL (the fork's, for a fork) and checked out detached, so an existing local
 * branch of the same name is neither reused stale nor reset.
 */
export function pullCheckoutCommand(pull: {
  provider: "github" | "gitlab" | "bitbucket";
  number: number;
  htmlUrl: string | null;
  repo: string;
  headRef: string;
  crossRepo: boolean;
  headRepo: string | null;
}): string | null {
  if (pull.provider === "github") return `gh pr checkout ${pull.number}`;
  if (!pull.headRef || !pull.htmlUrl) return null;
  let origin: string;
  try {
    origin = new URL(pull.htmlUrl).origin;
  } catch {
    return null;
  }
  const source = pull.crossRepo ? pull.headRepo : pull.repo;
  if (!source) return null;
  // A full ref, so a branch name starting with `-` is never read as an option.
  return `git fetch ${origin}/${source}.git ${shellQuote(`refs/heads/${pull.headRef}`)} && git switch --detach FETCH_HEAD`;
}
