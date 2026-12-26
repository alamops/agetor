import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { createRunTmpdir, removeRunTmpdir } from "./src/test-run-tmpdir.ts";

/**
 * One temp root per e2e run (`src/test-run-tmpdir.ts`). Specs and fixtures
 * `mkdtemp` workdirs, repos and stubs under `os.tmpdir()` and many never
 * remove them; pointing `TMPDIR` at a run root that `e2e/global-teardown.ts`
 * deletes keeps them from piling up. This file is also loaded by every
 * worker: the root is created once, in the runner process, and workers (and
 * the backends they spawn) inherit it through `AGETOR_E2E_RUN_TMPDIR` and
 * `TMPDIR`. A root left by a killed run is swept by the next run.
 * `AGETOR_TEST_KEEP_TMPDIR=1` opts out; `AGETOR_TEST_RETAIN_TMPDIR=1` keeps
 * the root for inspection.
 */
if (!process.env.AGETOR_E2E_RUN_TMPDIR && process.env.AGETOR_TEST_KEEP_TMPDIR !== "1") {
  const runRoot = createRunTmpdir(tmpdir(), "agt-e2e-run-");
  process.env.AGETOR_E2E_RUN_TMPDIR = runRoot;
  process.env.TMPDIR = runRoot;
  // Backstop for a runtime that fires `exit`; the global teardown is the
  // primary cleanup.
  if (process.env.AGETOR_TEST_RETAIN_TMPDIR !== "1") process.on("exit", () => removeRunTmpdir(runRoot));
}

/**
 * E2E harness for the theme, font-size, and quote-on-select features
 * (docs/plans/auto-dark-light-theme.md T10, cmd-font-size-controller.md T4,
 * quote-messages-list.md §5 TT2). Drives Chromium against two pieces of real
 * infrastructure — no mocked fetches, no component harness standing in for
 * the actual DOM:
 *
 *   - **One shared Vite dev server** (`bun run hmr`, :5173), started by the
 *     `webServer` block below. Vite must stay single-instance — it's pinned
 *     to `port: 5173, strictPort: true` (vite.config.ts) — and CAN be
 *     shared across every worker's browser context, because it's stateless:
 *     each worker's page just carries its own backend's port/token on the
 *     `#api=<port>&token=<token>` URL hash, which the client already reads
 *     at boot (src/mainview/lib/api.ts).
 *   - **One headless Bun backend per Playwright worker** (its own
 *     `AGETOR_DATA_DIR`, `AGETOR_API_PORT`, and token), provisioned by the
 *     worker-scoped `backend` fixture in e2e/fixtures.ts. Because each
 *     worker's SQLite state (theme/fontSize preferences, tasks) is fully
 *     isolated from every other worker's, spec files can run in parallel
 *     without racing each other — see e2e/fixtures.ts for spawn/health-poll/
 *     teardown, and e2e/helpers.ts for the gotoApp/openSettingsGeneral/
 *     preference helpers shared across specs, both parametrized by the
 *     worker's `E2EBackend`.
 *
 * `docs/plans/e2e-per-worker-backends.md` has the full design; this config
 * used to also own backend spawning (a single shared `scripts/dev-headless
 * .sh`-driven backend gated behind `workers: 1`) before that moved to the
 * per-worker fixture.
 */
/** An integer env var in `[min, max]`, `fallback` when unset or blank. Any
 *  other value throws, so a typo fails the run when the config loads instead
 *  of turning every derived port into `NaN`. */
export function e2eIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim() ?? "";
  if (raw === "") return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max} (got "${raw}")`);
  }
  return value;
}

/** Ports Chromium refuses to connect to (`ERR_UNSAFE_PORT`, its
 *  `kRestrictedPorts` list in net/base/port_util.cc). Every e2e page loads the
 *  webview from the Vite port and calls its worker's backend on an API port,
 *  so landing either on one of these fails every request in the browser with
 *  a network error that never mentions the port. */
export const CHROMIUM_RESTRICTED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
  104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
  514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** `port` unchanged, or a thrown error when Chromium would refuse to connect
 *  to it. `name` says which override or range produced it, so the fix (a
 *  different value) is obvious. Allowed ports pass straight through. */
export function assertBrowserSafePort(name: string, port: number): number {
  if (CHROMIUM_RESTRICTED_PORTS.has(port)) {
    throw new Error(
      `${name} resolved to port ${port}, which Chromium blocks (ERR_UNSAFE_PORT) — choose a different AGETOR_E2E_VITE_PORT / AGETOR_E2E_PORT_OFFSET`,
    );
  }
  return port;
}

// `AGETOR_E2E_VITE_PORT` moves the shared Vite server off :5173 for one run —
// needed when another checkout's dev server already holds :5173, because
// `reuseExistingServer` would otherwise silently serve THAT checkout's webview.
export const E2E_VITE_PORT = assertBrowserSafePort(
  "AGETOR_E2E_VITE_PORT",
  e2eIntEnv("AGETOR_E2E_VITE_PORT", 5173, 1, 65535),
);
export const E2E_BASE_URL = `http://localhost:${E2E_VITE_PORT}`;

/** The `PATH` for Vite, without the `node` that `bun --bun` puts in front of it, which is Bun. Under Bun, a request that
 *  comes while Vite starts is often never answered, and Playwright's first one waits for that answer until it gives up. */
function withoutBunsNode(env: NodeJS.ProcessEnv): Record<string, string> {
  const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const dirs = (env[name] ?? "").split(path.delimiter);
  return { [name]: dirs.filter((dir) => !path.basename(dir).startsWith("bun-node-")).join(path.delimiter) };
}

export default defineConfig({
  testDir: "e2e",
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: false,
  // `fullyParallel: false` only serializes tests WITHIN a file — Playwright
  // still gives each spec file its own worker, and (since e2e/fixtures.ts)
  // each worker now owns its own headless backend + data dir, so cross-file
  // races on shared preference state are no longer possible. That's what
  // let the old `workers: 1` cap (needed when every worker hit one shared
  // backend) go away.
  retries: 0,
  // A runner on GitHub starts its first Chrome, core and worktree several times
  // slower than a computer someone works on.
  ...(process.env.CI ? { timeout: 60_000, expect: { timeout: 15_000 } } : {}),
  reporter: process.env.CI ? [["list"]] : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: E2E_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // WKWebView, the app's real target, is WebKit. The board-card bounds spec
    // is the one layout guardrail that runs in both engines, and the Antigravity
    // ACP specs (permission and question cards, per-class pickers, usage meters,
    // subagent tabs), the pipeline delegation spec, the voice-dictation spec (fake microphone, Cmd+D with Meta, the capture worklet) and the
    // agent-host specs (restart, quit choices, trust card, stop, Claude question card; T83) run in both too; every other
    // spec stays Chromium-only. Needs `playwright install webkit` once.
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
      testMatch: /(task-card-bounds|antigravity-acp|antigravity-integration|pipelines-delegation|dictation|agent-host-restart|quit-choices|claude-trust|stop-subagent|claude-ask-notes|claude-ext-task|claude-ext-account|claude-ext-slash|claude-ext-layout|claude-ext-window)\.spec\.ts/,
    },
  ],
  webServer: {
    command: E2E_VITE_PORT === 5173 ? "bun run hmr" : `bunx vite --port ${E2E_VITE_PORT}`,
    url: E2E_BASE_URL,
    timeout: 60_000,
    env: withoutBunsNode(process.env),
    reuseExistingServer: !process.env.CI,
  },
});
