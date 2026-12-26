// The end-to-end tests of a project that has the e2e framework
// (docs/architecture/browser.md#tests-of-the-project): which there are, and
// what came of them when they last ran in a task. Free of imports from either side.

/** One `e2e.config` and the tests that belong to it. */
export interface WebTestSuite {
  /** Its path in the task's folder, `apps/web/e2e.config.ts`. */
  config: string;
  tests: WebTest[];
}

/** As it stands in the file. */
export interface WebTest {
  /** In the task's folder, like `config`. */
  file: string;
  line: number;
  title: string;
}

export const WEB_TEST_STATUSES = ["passed", "flaky", "failed", "timed-out", "interrupted", "skipped"] as const;
export type WebTestStatus = (typeof WEB_TEST_STATUSES)[number];

export interface WebTestPicture {
  path: string;
  width: number;
  height: number;
}

export interface WebTestStep {
  label: string;
  ok: boolean;
  ms: number;
}

/** What came of one test the last time it ran. */
export interface WebTestResult {
  id: string;
  config: string;
  file: string;
  line: number;
  /** The groups it is in, and its own title last. */
  title: string[];
  /** Which of the config's targets it ran on. */
  target: string;
  status: WebTestStatus;
  at: number;
  ms: number;
  steps: WebTestStep[];
  error: { message: string; file: string | null; line: number | null } | null;
  /** The page it failed on. */
  url: string | null;
  size: { width: number; height: number } | null;
  /** The phone it ran on: `iPhone 17, iOS 26.5`. */
  device?: string;
  picture: WebTestPicture | null;
  video: (WebTestPicture & { seconds: number }) | null;
}

export interface WebTestRun {
  config: string;
  startedAt: number;
  /** Null for the user, else the agent that asked. */
  by: string | null;
  /** The tests that are done, in the order they were: known only by their titles until the run is over. */
  done: { file: string; title: string; ok: boolean }[];
  /** What it said last. */
  says: string;
}

export interface LastWebTestRun {
  config: string;
  at: number;
  ms: number;
  by: string | null;
  stopped: boolean;
  /** Why there are no results of it. */
  problem: string | null;
}

/** `GET /tasks/:id/tests` */
export interface TaskWebTests {
  suites: WebTestSuite[];
  results: WebTestResult[];
  running: WebTestRun | null;
  last: LastWebTestRun | null;
}

/** `POST /tasks/:id/tests/run` */
export interface WebTestAsk {
  config: string;
  /** Null: all of them. */
  only: { file: string; line?: number }[] | null;
}

export const isFailed = (status: WebTestStatus): boolean => status === "failed" || status === "timed-out" || status === "interrupted";

export function parseWebTestAsk(raw: unknown): WebTestAsk | null {
  const { config, only } = (raw ?? {}) as { config?: unknown; only?: unknown };
  if (typeof config !== "string" || !config) return null;
  if (only === undefined || only === null) return { config, only: null };
  if (!Array.isArray(only) || only.length === 0 || only.length > 1000) return null;
  const list: { file: string; line?: number }[] = [];
  for (const o of only as { file?: unknown; line?: unknown }[]) {
    if (typeof o?.file !== "string" || (o.line !== undefined && !(Number.isInteger(o.line) && (o.line as number) > 0))) return null;
    list.push({ file: o.file, ...(o.line === undefined ? {} : { line: o.line as number }) });
  }
  return { config, only: list };
}

/** The title of a test that begins on this line of a file. Groups, setups and steps are none. */
export function testTitleOf(line: string): string | null {
  const m = /^\s*(?:test|it)((?:\s*\.\s*\w+)*)\s*\(\s*(["'`])((?:\\.|(?!\2).)*)\2/.exec(line);
  if (!m || /\.\s*(describe|step|setup|beforeAll|beforeEach|afterAll|afterEach)\b/.test(m[1]!)) return null;
  return m[3]!.replace(/\\(.)/g, "$1");
}

export interface WebTestRow {
  /** Null for one the file does not name, such as one made in a loop. */
  test: WebTest | null;
  results: WebTestResult[];
}

/** The tests of a suite, each with what came of it. The files can have changed since: a title counts before a line. */
export function rowsOf(suite: WebTestSuite, results: readonly WebTestResult[]): { file: string; rows: WebTestRow[] }[] {
  const files = new Map<string, WebTestRow[]>();
  for (const test of suite.tests) files.set(test.file, [...(files.get(test.file) ?? []), { test, results: [] }]);
  for (const result of results) {
    if (result.config !== suite.config) continue;
    const rows = files.get(result.file);
    // Its file is gone.
    if (!rows) continue;
    const title = result.title.at(-1);
    const named = rows.filter((r) => r.test?.title === title);
    const row = named.find((r) => r.test!.line === result.line) ?? named[0] ?? rows.find((r) => r.test?.line === result.line && /\$\{/.test(r.test.title));
    if (row) row.results.push(result);
    // One whose line now has another test was renamed or taken out.
    else if (!rows.some((r) => r.test?.line === result.line)) rows.push({ test: null, results: [result] });
  }
  return [...files].map(([file, rows]) => ({ file, rows }));
}

export function countResults(results: readonly WebTestResult[]): { passed: number; failed: number; skipped: number } {
  const failed = results.filter((r) => isFailed(r.status)).length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  return { passed: results.length - failed - skipped, failed, skipped };
}

/** The step a test ended on. */
export const failedStep = (result: WebTestResult): WebTestStep | null => result.steps.findLast((s) => !s.ok) ?? null;
