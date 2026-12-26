// What `e2e run --reporter json` says when it is over, as the results the app
// shows. Another version of it can say something else: what isn't as expected
// here is left out, never an error.

import { WEB_TEST_STATUSES, type WebTestResult, type WebTestStatus } from "../../shared/web-tests.ts";

type Any = Record<string, any>;

/** A result, and where to find what belongs to it. */
export interface Reported {
  result: Omit<WebTestResult, "config" | "picture" | "video">;
  /** Its picture, below the folder of the run's results. */
  picture: string | null;
  /** The video e2e made of it, in the same place. */
  video: string | null;
  /** Of its target: `web`, `ios`. */
  platform: string;
  /** When its last try began and ended. */
  from: number;
  to: number;
}

export interface Report {
  results: Reported[];
  /** Why tests did not run at all. */
  problem: string | null;
}

const LIMITS = { steps: 200, label: 300, message: 4000, title: 300 };
const list = (v: unknown): Any[] => (Array.isArray(v) ? v.filter((x) => typeof x === "object" && x !== null) : []);
const text = (v: unknown, most: number): string => (typeof v === "string" ? v.slice(0, most) : "");
const number = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isStatus = (v: unknown): v is WebTestStatus => WEB_TEST_STATUSES.includes(v as WebTestStatus);

/** Tests of a serial group have what they did under the group. */
function tryOf(result: Any, run: Any): { did: Any | null; artifacts: Any[] } {
  if (result.serialGroupId === undefined) {
    const did = list(result.attempts).at(-1) ?? null;
    return { did, artifacts: list(did?.artifacts) };
  }
  const group = list(run.serialGroups).find((g) => g.id === result.serialGroupId);
  for (const attempt of list(group?.attempts).reverse()) {
    const did = attempt.cutRetry ? null : list(attempt.members).find((m) => m.testId === result.testId);
    if (did) return { did, artifacts: list(attempt.artifacts) };
  }
  return { did: null, artifacts: [] };
}

/** `inFolder` turns a file of the config's folder into one of the task's. */
export function readReport(stdout: string, inFolder: (file: string) => string): Report | null {
  let run: Any;
  try {
    // What the tests themselves print can stand before it.
    run = JSON.parse(stdout.slice(stdout.search(/^\{/m))).run;
  } catch {
    return null;
  }
  if (typeof run !== "object" || run === null) return null;
  const results = list(run.results).flatMap((r): Reported[] => {
    const { did, artifacts } = tryOf(r, run);
    const title = Array.isArray(r.titlePath) ? r.titlePath.map((t: unknown) => text(t, LIMITS.title)) : [];
    if (typeof r.id !== "string" || typeof r.file !== "string" || !isStatus(r.status) || title.length === 0) return [];
    const at = Date.parse(did?.startedAt) || Date.now();
    const ms = number(did?.durationMs);
    const { error, failure } = did ?? {};
    const picture = artifacts.find((a) => a.id === failure?.screenshot) ?? artifacts.findLast((a) => a.kind === "screenshot");
    const video = artifacts.find((a) => a.kind === "video");
    const viewport = failure?.viewport;
    return [{
      from: at,
      to: at + ms,
      picture: picture?.mediaType === "image/png" && typeof picture.path === "string" ? picture.path : null,
      video: video?.mediaType === "video/mp4" && typeof video.path === "string" ? video.path : null,
      platform: text(list(run.targets).find((t) => t.id === r.targetId)?.platform, 100),
      result: {
        id: r.id, file: inFolder(r.file), line: number(r.source?.line), title, target: text(r.targetId, 100), status: r.status, at, ms,
        steps: list(did?.steps).slice(0, LIMITS.steps).map((s) => ({ label: stepLabel(s), ok: s.status === "passed", ms: number(s.durationMs) })),
        error: error && typeof error === "object" ? { message: text(error.message, LIMITS.message), file: typeof error.source?.file === "string" ? inFolder(error.source.file) : null, line: number(error.source?.line) || null } : null,
        url: typeof failure?.url === "string" ? failure.url.slice(0, 4000) : null,
        size: viewport ? { width: number(viewport.width), height: number(viewport.height) } : null,
      },
    }];
  });
  const problems = list(run.errors).map((e) => text(e.message, LIMITS.message)).filter(Boolean);
  return { results, problem: problems.length ? problems.join("\n") : null };
}

/** `locator.tap` of `getByRole(…)` reads `tap getByRole(…)`, and `expect.toBeVisible` `expect getByText(…) to be visible`. */
function stepLabel(s: Any): string {
  const label = text(s.label, LIMITS.label);
  if (s.kind === "step") return label;
  const [of, does] = [/^(\w+)\./.exec(text(s.api, 100))?.[1], text(s.api, 100).replace(/^\w+\./, "")];
  if (of === "expect") return `expect ${label} ${does.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}`;
  return [does, label === s.api ? "" : label].filter(Boolean).join(" ");
}

/** A line of the list it prints while it runs: `✓ |web| tests/cart.e2e.ts > cart > adds an item 541ms`. */
export function doneLine(line: string): { file: string; title: string; ok: boolean } | null {
  const m = /^\s+(\S) \|[^|]+\| (\S+) > (.+?)(?: \(.*\))? \d[\d.]*(?:ms|s|m)\b/.exec(line);
  if (!m || !"✓~×".includes(m[1]!)) return null;
  return { file: m[2]!, title: m[3]!.split(" > ").at(-1)!, ok: m[1] !== "×" };
}
