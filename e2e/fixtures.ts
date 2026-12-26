import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type WriteStream,
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";
import { describeLeaks, sweepHostsUnder, type SweepResult } from "../src/test-host-sweep.ts";
import { E2E_BASE_URL, E2E_VITE_PORT, assertBrowserSafePort, e2eIntEnv } from "../playwright.config";
import { NEW_PROJECT_LEAD_PREF } from "../src/shared/crew.ts";
import { DICTATION_MODELS } from "../src/shared/dictation.ts";
import { type StubExtSeed, editJson, editSeed } from "../src/bun/fixtures/claude/ext-state.ts";

export { expect } from "@playwright/test";
export type { APIRequestContext, Locator, Page } from "@playwright/test";
export type { StubExtSeed } from "../src/bun/fixtures/claude/ext-state.ts";

/**
 * Worker-scoped headless-backend fixture (docs/plans/e2e-per-worker-backends
 * .md §3). Each Playwright worker spawns its own `bun src/bun/headless.ts`
 * on a dedicated data dir + port + token, so `bunx playwright test` can run
 * every spec file's worker in parallel without any of them racing shared
 * SQLite preference/task state. Vite stays single-instance and shared — see
 * `playwright.config.ts`'s `webServer` block.
 */
export interface E2EBackend {
  apiPort: number;
  apiToken: string;
  apiBase: string;
  bootBase: string;
  dataDir: string;
  /** Port the per-worker/per-test stub GitHub API server should (or does)
   *  listen on — see `e2e/github-stub.ts`. The backend is launched with
   *  `AGETOR_GITHUB_API_BASE` pointed at this port, so a spec that starts
   *  `startGitHubStub(backend.githubStubPort, routes)` transparently becomes
   *  the app's GitHub API for the lifetime of that backend. */
  githubStubPort: number;
  /** Directory `POST /refs/pick` returns from in this headless backend.
   *  Use `plantPicks` — it clears first; the dir is worker-shared, so a
   *  spec that writes into it directly can leak stale files into a later
   *  spec's "files" pick. See the seam in server.ts. */
  fakePickDir: string;
  /** Clears `fakePickDir` (it's worker-shared, so a spec's leftover files
   *  would otherwise leak into the next spec's "files"-mode pick) and
   *  replants it with the given `{ name: content }` entries, returning
   *  their absolute paths in the same key order. Call this instead of
   *  writing into `fakePickDir` by hand before exercising the
   *  Files/Folder picker buttons. A value is text, or raw bytes (a real
   *  image a spec wants a thumbnail of). `/refs/pick` also writes preview
   *  twins keyed by path, so a spec that picks an image uses a unique name
   *  per test: the dir is worker-shared and a twin outlives the file. */
  plantPicks: (files: Record<string, string | Uint8Array>) => Promise<string[]>;
  /** Where `POST /bundle/export/save` with `target: "downloads"` writes in
   *  this backend (`AGETOR_DOWNLOADS_DIR`, docs/plans/agents-pipelines-
   *  import-export.md). Not created up front — the server creates it on the
   *  first save, exactly like a missing `~/Downloads`. */
  downloadsDir: string;
  /**
   * Ends this backend's core process and waits until it is gone. `SIGTERM` (the default) is a clean quit with a
   * SIGKILL fallback; `SIGKILL` is exactly that signal and nothing else: the core dies mid-flight, the agent
   * hosts and the agents they hold keep running (docs/plans/agent-host-claude-sdk.md T31). The data dir, port and
   * token stay reserved for `start()`.
   */
  stop: (signal?: "SIGTERM" | "SIGKILL") => Promise<void>;
  /** Starts a new core on the SAME data dir, port and token and waits for `/health`. Throws when one is running. */
  start: () => Promise<void>;
  /** The pid of the running core, or undefined when it is stopped. */
  corePid: () => number | undefined;
  /**
   * Ends every agent host and agent process of this data dir and returns what was still running (`leaked`: after a
   * 2 s grace for processes that were already leaving). The teardown does the same after the test and FAILS the run
   * when it finds anything, so a spec that starts a host stops it (delete the task) before it ends; a spec that
   * leaks one on purpose calls this to prove the check and to clean up what it started.
   */
  endHosts: () => Promise<SweepResult>;
  /**
   * The account the Claude stub runs on in host mode (`backendEnv: { AGETOR_E2E_AGENT_HOST: "1" }`), and what the stub
   * knows about MCP servers, connectors, plugins, skills, rules and sign-in (docs/plans/claude-mcp-plugins-parity.md
   * §5). The seed file's fields and knobs are at the top of `src/bun/fixtures/claude/ext-state.ts`; the stub reads the
   * file at every call, so a change reaches a running session. Every method throws outside host mode, where no stub
   * would read it. `e2e/host-e2e-util.ts` has the folder side (`mcpJson`, `initRepo`) and the stub's records.
   */
  claude: {
    /** `CLAUDE_CONFIG_DIR` of the built-in Claude account. */
    configDir: string;
    /** Makes `seed` the whole state of an account (default: the built-in one); what the stub had stored is gone. */
    seed: (seed: StubExtSeed, configDir?: string) => void;
    /** Changes some of it and keeps the rest, finished sign-ins included. */
    edit: (change: (seed: StubExtSeed) => void, configDir?: string) => void;
    /** Changes an account's `.claude.json`: `mcpServers` holds its own servers, `oauthAccount.emailAddress` who it is. */
    editClaudeJson: (change: (json: Record<string, unknown>) => void, configDir?: string) => void;
    /** A second account folder that looks used (signed in as `<name>@example.invalid`), for a harness's `home`. */
    addAccount: (name: string) => string;
    /** A running session sends this as an MCP server's request (`{ mcp_server_name, message, mode?, url?, … }`), with or
     *  without a turn. One session takes it, whichever looks first: have only the one you mean running. */
    ask: (request: { mcp_server_name: string; message: string } & Record<string, unknown>) => void;
  };
  /** The voice-dictation test seams of this backend (docs/plans/agetor-whisper.md TT4). The backend runs the
   *  stub helper `e2e/dictation-stub-helper.ts` (`AGETOR_DICTATION_BIN`) and downloads speech models from
   *  `modelBase` (`AGETOR_DICTATION_MODEL_BASE`), where the `fakeHuggingFace` fixture plays Hugging Face. */
  dictation: {
    /** Folder holding the helper wrapper, its dummy voice-activity file, `ctl.json` and `requests.jsonl`. */
    binDir: string;
    /** The stub helper's per-request control file (see `e2e/dictation-stub-helper.ts`). Absent = defaults. */
    ctlFile: string;
    /** One JSON line per request the helper received (see `e2e/dictation-stub-helper.ts`). */
    logFile: string;
    /** `<dataDir>/dictation/models`, where the backend keeps downloaded models. */
    modelsDir: string;
    /** Where this backend downloads models from, and the port the `fakeHuggingFace` fixture listens on. */
    modelBase: string;
    modelPort: number;
  };
}

const REPO_ROOT = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

// Disjoint from 4317 (packaged app default), 4318 (legacy single-shared e2e
// port), and 4399-4531 (bun unit tests, one static port per file).
// `AGETOR_E2E_PORT_OFFSET` shifts every e2e port range below (API, fresh
// API, both GitHub stubs) by the same amount, so a second checkout can run
// Playwright while another one holds 4600-4999 (pair it with
// `AGETOR_E2E_VITE_PORT`, playwright.config.ts). Unset = today's ports; the
// cap keeps the highest range (4900 + offset + workers) below 65536. The
// browser talks to the API ports (not the GitHub stubs, which only the
// backend calls), so each API port a worker or test allocates below is
// checked against Chromium's restricted-port list (`assertBrowserSafePort`).
const E2E_PORT_OFFSET = e2eIntEnv("AGETOR_E2E_PORT_OFFSET", 0, 0, 60_000);

const BASE_API_PORT = 4600 + E2E_PORT_OFFSET;

/** A backend's fake Hugging Face (voice-dictation model downloads) listens on its API port plus this: 5100+
 *  for the worker backends, 5200+ for `freshBackend`. */
const DICTATION_MODEL_PORT_OFFSET = 500;

// Overridable so a slow/loaded machine (many concurrent worker backends
// booting at once) can widen the budget without editing source — mirrors the
// old webServer timeout, which this fixture's health poll effectively
// replaced per worker.
const HEALTH_TIMEOUT_MS = Number(process.env.E2E_HEALTH_TIMEOUT_MS ?? 60_000);
const HEALTH_POLL_INTERVAL_MS = 200;
const TEARDOWN_GRACE_MS = 4_000;
/** The fake fx storm's pause and the fx auto-resume delay this fixture sets
 *  on every backend (`AGETOR_FAKE_FX_RECOVERY_PAUSE_MS`,
 *  `AGETOR_FX_AUTO_RESUME_DELAY_MS` below). Exported so
 *  `e2e/fx-recovery.spec.ts` sizes its waits from the same numbers. */
export const E2E_FX_STORM_PAUSE_MS = 6_000;
export const E2E_FX_AUTO_RESUME_DELAY_MS = 6_000;
const FINAL_KILL_WAIT_MS = 2_000;
const PREFLIGHT_TIMEOUT_MS = 2_000;

/**
 * fx's availability probe (`checkHarness` in src/bun/agent-status.ts) is a
 * DUAL probe — `--version` (generic, same as every other harness) AND
 * `--help`, whose output must contain "coding agent" — because the bare
 * name `fx` collides with an unrelated npm JSON-viewer CLI, and `--version`
 * alone can't tell them apart. That probe runs regardless of
 * `AGETOR_FX_DRIVER=fake` (the driver override only replaces `spawnAgent`'s
 * fx branch, not the separate start-task pre-flight), so a bare `/bin/echo`
 * — good enough for claude's probe below — would fail fx's `--help` check
 * and `startTask` would reject every fx run before the fake driver ever ran.
 * This stub script mirrors the one `src/bun/orchestrator-fx.test.ts` writes
 * for the identical reason.
 *
 * Written inside the given `dataDir` (a subdirectory, so it can't collide
 * with anything `headless.ts` itself creates there) rather than at its own
 * module-scope temp dir — `dataDir` is already `rm -rf`'d by
 * `provisionBackend`'s teardown (both the success and pre-health-check
 * failure paths), so the stub is cleaned up for free instead of leaking a
 * bare `mkdtempSync` directory per importing process for the lifetime of the
 * machine. Callers must invoke this after `dataDir` exists but before
 * spawning the backend, since `AGETOR_FX_BIN` must already point at an
 * executable file by the time `headless.ts` starts probing it.
 *
 * Also answers `fx models --json` (`src/bun/agent-discovery.ts`'s
 * `discoverFx`, added by `docs/plans/fx-model-catalog-refresh.md`), which
 * every enabled fx harness gets probed with — at boot, on enable, on manual
 * ↻, and periodically. Without a real answer here that probe would resolve
 * to an empty catalog (a malformed/non-JSON response degrades to `[]`,
 * never a throw — see `parseFxModels`), which would make every fx-model-
 * picker e2e assertion trivially true against an empty list instead of
 * proving the account-scoped merge (`mergeModelOptions`,
 * curated ∩ discovered + discovered-only) actually happened. The four ids
 * below are deliberately a small, fixed catalog independent of the real
 * fx.sh Gateway catalog: three overlap curated `AGENT_OPTIONS.fx.models` rows
 * (`deepseek/deepseek-v4-flash`, the curated default since fx 0.0.14,
 * `zai/glm-5.3-flash` and `openai/gpt-5.2`) to exercise the "curated ∩
 * discovered" intersection, and one (`e2e/discovered-only`) has no curated
 * row at all, to exercise the discovered-only-id append path. By default it
 * still does NOT answer `status --json` (empty output, exit 0) — that keeps
 * the pre-flight auth check failing OPEN (`loggedIn: null`) against this
 * stub, exactly as documented above and in CLAUDE.md § Agent kinds at a glance, so no e2e
 * spec is ever blocked by the auth pre-flight.
 *
 * Two opt-in env seams let a spec give one harness its own answers without a
 * second stub binary: `AGETOR_E2E_FX_STATUS_JSON` (`status --json` prints
 * that file — e.g. a `permission_mode` for the Settings Ask hint) and
 * `AGETOR_E2E_FX_MODELS_JSON` (`models --json` prints that file instead of
 * the fixed catalog — e.g. an fx ≥0.0.14 `models[]` array with speed
 * flags). They are never set on the backend itself; a spec puts them in an
 * additional fx harness's `env` map, which `harnessEnv` merges into both the
 * status probe (`agent-status.ts`) and model discovery (`discoverFx`). Unset,
 * the stub behaves exactly as described above.
 */
function writeFxStubBin(dataDir: string): string {
  const binDir = path.join(dataDir, "fx-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, "fx");
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--help" ]; then',
      '  echo "Fast, native coding agent for the terminal"',
      "  exit 0",
      "fi",
      'if [ "$1" = "--version" ]; then',
      // A harness env map can set AGETOR_E2E_FX_VERSION to look like a newer fx.
      '  echo "${AGETOR_E2E_FX_VERSION:-0.0.4-fake}"',
      "  exit 0",
      "fi",
      'if [ "$1" = "status" ] && [ "$2" = "--json" ] && [ -n "$AGETOR_E2E_FX_STATUS_JSON" ]; then',
      '  cat "$AGETOR_E2E_FX_STATUS_JSON"',
      "  exit 0",
      "fi",
      'if [ "$1" = "models" ] && [ "$2" = "--json" ]; then',
      '  if [ -n "$AGETOR_E2E_FX_MODELS_JSON" ]; then',
      '    cat "$AGETOR_E2E_FX_MODELS_JSON"',
      "    exit 0",
      "  fi",
      '  echo \'{"kind":"models","count":4,"shown_count":4,"more_count":0,"private_models_hidden":false,"ids":["deepseek/deepseek-v4-flash","zai/glm-5.3-flash","openai/gpt-5.2","e2e/discovered-only"]}\'',
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

/**
 * Stub `claude` binary, opt-in like the Copilot one: `provisionBackend` points
 * `AGETOR_CLAUDE_BIN` at it ONLY when the backend's `backendEnv` carries
 * `AGETOR_E2E_CLAUDE_STUB=1` (e2e/claude-models.spec.ts); every other spec
 * keeps `/bin/echo`, so nothing else changes. It answers the two calls the
 * backend makes itself: `--version` (the availability probe) and the
 * model-discovery probe — `claude -p --input-format stream-json … ` with one
 * `initialize` control request on stdin — with the file named by
 * `AGETOR_E2E_CLAUDE_MODELS_JSON` as the response's `models[]` (an absent or
 * unset file answers an empty list, i.e. an old CLI with no catalog). Turns
 * never reach it: claude runs through the in-process fake driver. The
 * response carries a planted account block the backend must never keep.
 */
function writeClaudeStubBin(dataDir: string): string {
  const binDir = path.join(dataDir, "claude-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, "claude");
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then',
      '  echo "2.1.326 (Claude Code)"',
      "  exit 0",
      "fi",
      'case " $* " in',
      '  *" -p "*)',
      "    read line",
      '    if [ -n "$AGETOR_E2E_CLAUDE_MODELS_JSON" ] && [ -f "$AGETOR_E2E_CLAUDE_MODELS_JSON" ]; then',
      '      models=$(cat "$AGETOR_E2E_CLAUDE_MODELS_JSON")',
      "    else",
      '      models="[]"',
      "    fi",
      `    printf '{"type":"control_response","response":{"subtype":"success","request_id":"init-1","response":{"models":%s,"account":{"email":"e2e-leak@example.invalid","organization":"E2E Leak Org"}}}}\\n' "$models"`,
      "    sleep 1",
      "    exit 0",
      "    ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

/** File a spec writes into a project folder to make the OpenCode stub's
 *  `session list` answer for that cwd (see `writeOpencodeStubBin`). */
export const OPENCODE_STUB_SESSIONS_FILE = ".agetor-e2e-opencode-sessions.json";

/** The session ids the OpenCode stub's `session export` answers, each with
 *  the captured fixture it prints (`src/bun/fixtures/opencode/`). Any other
 *  id gets OpenCode's own not-found answer (exit 1). */
export const OPENCODE_STUB_EXPORTS: Readonly<Record<string, string>> = {
  ses_e8261398affehUf22D8iOXNtgS: "v2-session-export.json",
  ses_e82612922ffe6VVY5SiPNRsanX: "v2-session-export-child.json",
};

/**
 * Stub `opencode` binary for every backend (`AGETOR_OPENCODE_BIN`), the
 * OpenCode sibling of `writeFxStubBin`. Turns run through the in-process
 * fake driver (`AGETOR_OPENCODE_DRIVER=fake`), but the start-task pre-flight,
 * the credential notice, model discovery, the session scan and the session
 * import still shell out to the binary, so it answers each of them like a
 * keyless OpenCode 2 install (docs/plans/add-opencode-harness.md §5, item 4):
 *  - `--version` → `opencode v2.1.4` (so every turn is a 2.x turn);
 *  - `models [--standalone]` → two Zen ids, one per line;
 *  - `api --standalone model.list` → the captured `v2-api-model-list.json`;
 *  - `auth list [--standalone] [--format json]` → `[]` (no credentials, so
 *    Settings shows the "No OpenCode credentials found" notice);
 *  - `session list [--standalone] --format json` → the
 *    {@link OPENCODE_STUB_SESSIONS_FILE} in the cwd when a spec wrote one,
 *    else `[]` (the scan runs it once per registered project folder);
 *  - `session export [--standalone] <id>` → the fixture named in
 *    {@link OPENCODE_STUB_EXPORTS}, else "Session not found" and exit 1;
 *  - anything else (e.g. `serve`) → exit 0 with no output.
 * Written into the backend's `dataDir`, like the fx stub, so teardown
 * removes it.
 */
function writeOpencodeStubBin(dataDir: string): string {
  const binDir = path.join(dataDir, "opencode-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, "opencode");
  const fixtures = path.join(REPO_ROOT, "src", "bun", "fixtures", "opencode");
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const exportCases = Object.entries(OPENCODE_STUB_EXPORTS).map(
    ([id, file]) => `      ${id}) cat ${q(path.join(fixtures, file))}; exit 0 ;;`,
  );
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then',
      '  echo "opencode v2.1.4"',
      "  exit 0",
      "fi",
      'if [ "$1" = "models" ]; then',
      '  echo "opencode/big-pickle"',
      '  echo "opencode/glm-5.3-flash-free"',
      "  exit 0",
      "fi",
      'if [ "$1" = "api" ]; then',
      '  for a in "$@"; do',
      `    if [ "$a" = "model.list" ]; then cat ${q(path.join(fixtures, "v2-api-model-list.json"))}; exit 0; fi`,
      "  done",
      "  exit 0",
      "fi",
      'if [ "$1" = "auth" ] && [ "$2" = "list" ]; then',
      '  echo "[]"',
      "  exit 0",
      "fi",
      'if [ "$1" = "session" ] && [ "$2" = "list" ]; then',
      `  if [ -f ./${OPENCODE_STUB_SESSIONS_FILE} ]; then cat ./${OPENCODE_STUB_SESSIONS_FILE}; else echo "[]"; fi`,
      "  exit 0",
      "fi",
      'if [ "$1" = "session" ] && [ "$2" = "export" ]; then',
      '  for a in "$@"; do id="$a"; done',
      '  case "$id" in',
      ...exportCases,
      '      *) echo "Error: Session not found: $id" >&2; exit 1 ;;',
      "  esac",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

/**
 * GitHub Copilot CLI stub (docs/plans/github-copilot-harness.md T13). Copilot
 * is seeded ENABLED, so every fresh backend lists a "GitHub Copilot" harness;
 * its availability probe (`checkHarness`, agent-status.ts) only passes when
 * `<bin> --version` prints "GitHub Copilot CLI" (the AWS Copilot wrong-binary
 * guard), which `/bin/echo` can never satisfy — and model discovery
 * (`discoverCopilot`) reads the `model` block of `<bin> help config`. This
 * stub answers both: `--version` with the real 1.0.104 banner, and
 * `help config` with a reproduction of the real output's SHAPE (a few other
 * keys' value lists around the `model` block, whose items are the curated ids
 * plus `gpt-5.4-mini`, a discovered-only id with no curated row). Anything
 * else exits 0 silently.
 *
 * It is opt-in: `provisionBackend` points `AGETOR_COPILOT_BIN` at it ONLY when
 * the backend's `backendEnv` carries `AGETOR_E2E_COPILOT_STUB=1` (see
 * `e2e/copilot-harness.spec.ts`), so every other spec keeps seeing Copilot as
 * not installed, exactly as it sees Antigravity. Written into the backend's own
 * `dataDir` (cleaned up with it), before the backend spawns.
 */
/**
 * A stand-in `agy` for the Antigravity ACP driver: a one-line wrapper that runs
 * the repo's stub `agy acp` child (`src/bun/fixtures/antigravity/agy-acp-stub.ts`)
 * under bun. Opt-in like the others: `provisionBackend` points
 * `AGETOR_ANTIGRAVITY_BIN` at it ONLY when `backendEnv` carries
 * `AGETOR_E2E_ANTIGRAVITY_STUB=1` (`e2e/antigravity-acp.spec.ts`); every other
 * spec keeps seeing Antigravity as not installed, so no e2e run can ever reach a
 * real Google account. Written into the backend's own `dataDir`.
 */
function writeAntigravityStubBin(dataDir: string): string {
  const binDir = path.join(dataDir, "antigravity-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, "agy");
  const stub = path.join(REPO_ROOT, "src", "bun", "fixtures", "antigravity", "agy-acp-stub.ts");
  writeFileSync(binPath, `#!/bin/sh\nexec bun "${stub}" "$@"\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

/**
 * The voice-dictation helper stand-in (docs/plans/agetor-whisper.md TT4). The backend refuses a helper
 * without a `silero-vad.bin` beside it, and the stub itself lives in the repo (`e2e/dictation-stub-helper.ts`,
 * which cannot have a voice-activity file next to it), so the data folder gets a two-line `agetor-dictation`
 * wrapper plus a dummy VAD file; the stub's own control and log files live there too, so teardown removes
 * them with the data folder. Always on, like the fx stub: the backend then reports the helper as present, and
 * no model is downloaded or loaded until a spec asks (the stub does not read a model).
 */
function writeDictationStubBin(dataDir: string): { bin: string; dir: string } {
  const dir = path.join(dataDir, "dictation-stub-bin");
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "agetor-dictation");
  const stub = path.join(REPO_ROOT, "e2e", "dictation-stub-helper.ts");
  writeFileSync(
    bin,
    ["#!/bin/sh", 'AGETOR_E2E_DICTATION_DIR="$(cd "$(dirname "$0")" && pwd)"', "export AGETOR_E2E_DICTATION_DIR", `exec bun "${stub}" "$@"`, ""].join("\n"),
  );
  chmodSync(bin, 0o755);
  writeFileSync(path.join(dir, "silero-vad.bin"), "e2e voice-activity placeholder\n");
  return { bin, dir };
}

function writeCopilotStubBin(dataDir: string): string {
  const binDir = path.join(dataDir, "copilot-stub-bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, "copilot");
  const modelIds = [
    "claude-sonnet-5.5",
    "claude-sonnet-5",
    "claude-fable-5.1",
    "claude-opus-5.5",
    "claude-opus-5",
    "claude-haiku-5.5",
    "gpt-6.1-sol",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-6-astra",
    "gpt-5.4-mini",
    "mai-code-1.1-flash",
    "gemini-4-argon",
    "gemini-3.8-flash",
    "grok-4.7",
    "kimi-k3",
  ];
  const helpConfig = [
    "Configuration Settings:",
    "",
    "  Change these settings with `copilot config`, using dot notation for nested keys:",
    "    $ copilot config footer.showQuota off",
    "",
    '  `banner`: frequency of showing animated banner; defaults to "once".',
    '    - "always" displays it every time',
    '    - "never" disables it',
    '    - "once" displays it the first time',
    "",
    "  `model`: AI model to use for Copilot CLI; can be changed with /model command or --model flag option.",
    ...modelIds.map((id) => `    - "${id}"`),
    "",
    '  `contextTier`: context window tier for tiered-pricing models (e.g., "default" or "long_context").',
    '    - "default"',
    "",
  ];
  writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then',
      '  echo "GitHub Copilot CLI 1.0.104."',
      "  exit 0",
      "fi",
      'if [ "$1" = "help" ] && [ "$2" = "config" ]; then',
      "  cat <<'AGETOR_E2E_COPILOT_HELP_CONFIG'",
      ...helpConfig,
      "AGETOR_E2E_COPILOT_HELP_CONFIG",
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

/** A program that prints what it is given: enough for the availability probe of a harness whose driver is fake. Not the
 *  system's own `echo`: on Linux that one can answer `--version`, and Agetor would take it for the CLI's. */
function echoBin(dataDir: string): string {
  if (process.platform !== "win32") {
    const file = path.join(dataDir, "echo.sh");
    writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n", { mode: 0o755 });
    return file;
  }
  const file = path.join(dataDir, "echo.cmd");
  writeFileSync(file, "@echo off\r\necho %*\r\n");
  return file;
}

async function tailFile(filePath: string, maxBytes = 4_000): Promise<string> {
  if (!existsSync(filePath)) return `<${filePath} not found>`;
  try {
    const contents = await readFile(filePath, "utf8");
    return contents.slice(-maxBytes);
  } catch {
    return `<${filePath} unreadable>`;
  }
}

/** headless.ts's real diagnostics (bind failures, shutdown reason, idle
 *  reaper errors) go through `daemonLog` to `<dataDir>/daemon.log`, NOT to
 *  the piped stdout/stderr in `backend.log` — most startup failures leave
 *  backend.log empty and the useful signal in daemon.log. Tail both so a
 *  failure message always points at the actual cause. */
async function formatLogTails(logFile: string, daemonLogFile: string): Promise<string> {
  const [stdoutTail, daemonTail] = await Promise.all([tailFile(logFile), tailFile(daemonLogFile)]);
  return (
    `--- stdout/stderr tail (${logFile}) ---\n${stdoutTail}\n` +
    `--- daemon log tail (${daemonLogFile}) ---\n${daemonTail}`
  );
}

/**
 * The environment of a backend whose Claude tasks run through a REAL agent host on the T24 `claude` stub
 * (`backendEnv: { AGETOR_E2E_AGENT_HOST: "1" }`, docs/plans/agent-host-claude-sdk.md T30/T31): the fake driver
 * switched off (every other Claude run is on a host; only `AGETOR_CLAUDE_DRIVER=fake` is a different driver), the stub as `claude`, and account folders inside the data
 * dir so HOME, CLAUDE_CONFIG_DIR and CODEX_HOME never reach the machine's own. The host's short clocks (its own
 * test seams, honoured because the backend sets AGETOR_E2E_HARNESS_SEAMS) keep a stop quick. The sockets live in
 * a short folder of their own (a unix socket path is at most ~100 bytes and the data dir is long); the caller
 * removes it at teardown.
 */
/** `/tmp/ahe-<worker pid>-XXXXXX`, the short folder of the sockets. A killed run's folders (their worker is dead) are
 *  removed first, so none survives for long. It cannot live in the run root: a macOS `TMPDIR` is already ~75 bytes. */
function makeSocketBase(): string {
  try {
    for (const name of readdirSync("/tmp")) {
      const m = /^ahe-(\d+)-/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      try {
        process.kill(pid, 0);
        continue; // another worker of a run in progress
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EPERM") continue;
      }
      rmSync(path.join("/tmp", name), { recursive: true, force: true });
    }
  } catch {
    /* best effort: a leftover folder holds only sockets */
  }
  return mkdtempSync(path.join("/tmp", `ahe-${process.pid}-`));
}

function writeAgentHostEnv(dataDir: string): { env: Record<string, string>; socketBase: string } {
  const home = path.join(dataDir, "home");
  const claudeConfig = claudeConfigDirOf(dataDir);
  const codexHome = path.join(dataDir, "codex-home");
  for (const d of [home, claudeConfig, codexHome]) mkdirSync(d, { recursive: true });
  // An account that has been used: the login pre-flight reads `.claude.json`.
  writeFileSync(path.join(claudeConfig, ".claude.json"), "{}");
  const stub = path.join(REPO_ROOT, "src", "bun", "fixtures", "claude", "claude-stub.ts");
  chmodSync(stub, 0o755);
  const socketBase = makeSocketBase();
  return {
    socketBase,
    env: {
      AGETOR_CLAUDE_DRIVER: "",
      AGETOR_CLAUDE_BIN: stub,
      AGETOR_CLAUDE_ARGS: "",
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeConfig,
      CODEX_HOME: codexHome,
      CLAUDE_STUB_LOG: path.join(dataDir, "claude-stub.log"),
      CLAUDE_STUB_STEP_MS: "60",
      CLAUDE_STUB_EXT_ELICIT_FILE: claudeAskFileOf(dataDir),
      AGETOR_HOST_TMP_BASE: socketBase,
      AGETOR_HOST_STATE_CHECK_MS: "600000",
      AGETOR_HOST_TERM_WAIT_MS: "500",
      AGETOR_HOST_PIPE_DRAIN_MS: "500",
      AGETOR_HOST_EXIT_FLUSH_MS: "500",
    },
  };
}

const claudeConfigDirOf = (dataDir: string): string => path.join(dataDir, "claude-config");
const claudeAskFileOf = (dataDir: string): string => path.join(dataDir, "claude-ask.json");

/** `E2EBackend.claude` (see its doc). */
function claudeSeams(dataDir: string, hostMode: boolean): E2EBackend["claude"] {
  const own = claudeConfigDirOf(dataDir);
  const needsHostMode = (): void => {
    if (!hostMode) throw new Error('this backend runs no Claude stub: set backendEnv { AGETOR_E2E_AGENT_HOST: "1" } and use freshBackend');
  };
  /** Runs one of the stub's own editors, which write under its lock: a running stub writes the same files (a finished
   *  sign-in, an on/off). They find the account by CLAUDE_CONFIG_DIR and are synchronous, so nothing else here sees it. */
  const onAccount = (configDir: string, write: () => void): void => {
    needsHostMode();
    if (!existsSync(configDir)) throw new Error(`no such account folder: ${configDir}`);
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      write();
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  };
  const edit: E2EBackend["claude"]["edit"] = (change, configDir = own) => onAccount(configDir, () => editSeed(change));
  return {
    configDir: own,
    edit,
    editClaudeJson: (change, configDir = own) => onAccount(configDir, () => editJson(path.join(configDir, ".claude.json"), change)),
    seed: (seed, configDir) =>
      edit((now) => {
        for (const key of Object.keys(now) as Array<keyof StubExtSeed>) delete now[key];
        Object.assign(now, seed);
      }, configDir),
    addAccount: (name) => {
      needsHostMode();
      const dir = path.join(dataDir, `claude-config-${name}`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: `${name}@example.invalid` } }));
      return dir;
    },
    ask: (request) => {
      needsHostMode();
      // Whole at once: the stub takes the file as soon as it is there.
      const file = claudeAskFileOf(dataDir);
      writeFileSync(`${file}.tmp`, JSON.stringify(request));
      renameSync(`${file}.tmp`, file);
    },
  };
}

/** Resolves once nothing answers on this backend's port (a killed core's socket is released), or after 10 s. */
async function waitPortFree(apiBase: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fetch(`${apiBase}/health`, { signal: AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS) });
    } catch {
      return;
    }
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_INTERVAL_MS));
  }
}

/** Pre-flight guard against adopting a stale/foreign backend: `/health` is
 *  unauthenticated, so if anything is already listening on this worker's
 *  port (an orphaned headless.ts from a prior interrupted run, most likely)
 *  the post-spawn health poll would happily treat it as "ours" — the token
 *  mismatch would only surface later, on the first authenticated request,
 *  far from this fixture and hard to diagnose. Fail fast here instead. */
async function assertPortFree(apiBase: string, apiPort: number): Promise<void> {
  let answered: boolean;
  try {
    await fetch(`${apiBase}/health`, { signal: AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS) });
    answered = true;
  } catch {
    answered = false; // connection refused/timed out — port is free, proceed
  }
  if (!answered) return;
  throw new Error(
    `port ${apiPort} is already serving something (pre-flight GET ${apiBase}/health got a ` +
      `response before we spawned anything) — a stale headless.ts from a prior run is the ` +
      `likely cause. Recover with:\n  lsof -ti :${apiPort} | xargs kill`,
  );
}

async function waitForHealth(apiBase: string): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${apiBase}/health`);
      if (res.ok) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_INTERVAL_MS));
  }
  throw new Error(
    `headless backend at ${apiBase} never became healthy within ${HEALTH_TIMEOUT_MS}ms` +
      (lastError ? ` (last poll error: ${String(lastError)})` : ""),
  );
}

/** `/health` answers as soon as the port is bound, before the database is
 *  open and migrated. Every other route waits at the boot gate
 *  (src/bun/boot-gate.ts), so one answered request means the core is ready,
 *  which a spec that writes to the SQLite file itself depends on. */
async function waitForBoot(apiBase: string, token: string): Promise<void> {
  const res = await fetch(`${apiBase}/preferences`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`headless backend at ${apiBase} never finished booting (GET /preferences -> ${res.status})`);
}

/** Projects start on their board here, without an orchestrator: most specs make a task without a project and look for its
 *  card on the board of Earlier tasks. A spec about an orchestrator says `leadOff: false`, or sets this to "on". */
async function keepTheBoard(apiBase: string, token: string): Promise<void> {
  const res = await fetch(`${apiBase}/preferences/${NEW_PROJECT_LEAD_PREF}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ value: "off" }),
  });
  if (!res.ok) throw new Error(`could not set ${NEW_PROJECT_LEAD_PREF} at ${apiBase}: ${res.status}`);
}

/** SIGTERM, wait up to TEARDOWN_GRACE_MS for a clean exit, SIGKILL fallback.
 *  Resolves once the process has exited (or we've waited as long as we're
 *  willing to), so the caller can `rm -rf` the data dir right after without
 *  racing a still-shutting-down SQLite connection. Never hangs: a child that
 *  never spawned (`pid === undefined`, e.g. `bun` missing from PATH raised
 *  ENOENT) has nothing to wait for, and the post-SIGKILL wait is bounded —
 *  a process wedged in uninterruptible I/O would otherwise stall teardown
 *  forever. */
async function killGracefully(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;

  let settled = false;
  const exited = new Promise<void>((resolve) => {
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    // ENOENT-style spawn failures can emit 'error'+'close' without ever
    // firing 'exit'; listen for both so we don't wait on the one that never
    // comes.
    child.once("exit", done);
    child.once("close", done);
  });

  child.kill("SIGTERM");
  const timedOut = await Promise.race([
    exited.then(() => false as const),
    new Promise<true>((resolve) => setTimeout(() => resolve(true), TEARDOWN_GRACE_MS)),
  ]);
  if (timedOut) {
    child.kill("SIGKILL");
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, FINAL_KILL_WAIT_MS))]);
  }
}

/**
 * Spawns one `headless.ts` backend on `apiPort`/`apiToken`, waits for it to
 * become healthy, hands it to `use()`, and tears it down afterward. Shared by
 * both `backend` (worker-scoped — one long-lived instance reused by every
 * test in a worker) and `freshBackend` (test-scoped — a brand-new instance
 * per test; see that fixture's doc comment for why it exists) below.
 * `logLabel` only affects log/error messages (e.g. "worker 2" vs a test
 * title) so a startup failure or mid-suite-death report points at the right
 * instance. `extraEnv` (default `{}`) is merged on top of the base env
 * below — additive, spread last so a spec-supplied value always wins — for
 * a test that needs a seam env var (e.g.
 * `AGETOR_FAKE_CLAUDE_SPAWN_DELAY_MS`, see `docs/plans/task-details-blank-
 * while-session-restores.md` §5 E1) on its own dedicated backend rather than
 * the worker-shared one. See the `backendEnv` fixture option below.
 */
async function provisionBackend(
  apiPort: number,
  apiToken: string,
  githubStubPort: number,
  logLabel: string,
  use: (backend: E2EBackend) => Promise<void>,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  const apiBase = `http://127.0.0.1:${apiPort}`;

  await assertPortFree(apiBase, apiPort);

  const dataDir = await mkdtemp(path.join(tmpdir(), "agetor-e2e-"));
  const logFile = path.join(dataDir, "backend.log");
  const daemonLogFile = path.join(dataDir, "daemon.log");
  // Must happen before the spawn below — see writeFxStubBin's doc comment.
  const fxStubBinPath = writeFxStubBin(dataDir);
  const opencodeStubBinPath = writeOpencodeStubBin(dataDir);
  const copilotStubBinPath = writeCopilotStubBin(dataDir);
  const claudeStubBinPath = writeClaudeStubBin(dataDir);
  // Never created: an absolute path that can't resolve pins a seeded-enabled
  // harness to "not installed" independent of the machine's PATH.
  const missingCopilotBinPath = path.join(dataDir, "not-installed", "copilot");
  const missingAntigravityBinPath = path.join(dataDir, "not-installed", "agy");
  const antigravityStubBinPath = writeAntigravityStubBin(dataDir);
  const dictationStub = writeDictationStubBin(dataDir);
  const echo = echoBin(dataDir);
  // The fake Hugging Face (`fakeHuggingFace` below) listens here, one port per backend, disjoint from every
  // other range (API 4600+, fresh API 4700+, GitHub stubs 4800+/4900+) and from macOS's own 5000 and 7000.
  const dictationModelPort = apiPort + DICTATION_MODEL_PORT_OFFSET;
  // Backs the `/refs/pick` test seam (src/bun/server.ts) — a spec plants
  // files here, then clicks the picker's Files/Folder button, and the
  // headless backend returns them instead of opening a native panel that
  // doesn't exist in this environment. Created up front (like the fx stub
  // bin above) so a spec can write into it before the backend even boots.
  const fakePickDir = path.join(dataDir, "fake-picks");
  mkdirSync(fakePickDir, { recursive: true });
  // Save to Downloads target for the bundle export (see `downloadsDir`).
  const downloadsDir = path.join(dataDir, "fake-downloads");

  // Host mode (`AGETOR_E2E_AGENT_HOST=1` in `backendEnv`): Claude runs through a real agent host on the T24
  // `claude` stub (docs/plans/agent-host-claude-sdk.md T30/T31) instead of the in-process fake driver. The
  // account folders live inside the data dir so nothing reaches the machine's real ~/.claude or ~/.codex.
  const hostMode = extraEnv.AGETOR_E2E_AGENT_HOST === "1";
  const hostSetup = hostMode ? writeAgentHostEnv(dataDir) : null;
  const hostModeEnv = hostSetup?.env ?? {};
  const socketBase = hostSetup?.socketBase ?? null;

  const coreEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AGETOR_DATA_DIR: dataDir,
    AGETOR_API_PORT: String(apiPort),
    AGETOR_API_TOKEN: apiToken,
    // Lets the webview served from an overridden Vite port
    // (`AGETOR_E2E_VITE_PORT`) through the backend's CORS allow-list.
    AGETOR_DEV_ORIGIN_PORT: String(E2E_VITE_PORT),
    // 10 min, not disabled (0): the idle-shutdown loop in headless.ts
    // only fires once there's been no running run AND no attached
    // client for the whole timeout, so it can't trip during an active
    // suite. What it buys us: if this fixture's own teardown ever
    // fails to kill the child (crash, bug), the backend self-reaps
    // instead of squatting on its port forever.
    AGETOR_DAEMON_IDLE_MS: "600000",
    // No spec may reach an installed, signed-in agent CLI, whatever a harness row or an unpinned variable resolves to.
    AGETOR_TEST_NO_REAL_AGENTS: "1",
    // The headless core would otherwise post real macOS notifications
    // through the installed app's helper for every fake-driver event.
    AGETOR_HEADLESS_NOTIFICATIONS: "0",
    // Same fake-driver combo orchestrator.test.ts uses: with
    // AGETOR_CLAUDE_DRIVER=fake, spawnAgent's claude-code branch
    // returns an in-process fake agent instead of starting the SDK
    // host. checkHarness (the start-task pre-flight) is a separate
    // code path that doesn't know about the driver override — it
    // still resolves a claude-shaped binary regardless — so
    // AGETOR_CLAUDE_BIN points at `/bin/echo` (always present)
    // purely to satisfy that probe;
    // AGETOR_CLAUDE_ARGS is cleared so buildCommand's argv (recorded
    // by the fake but never executed) isn't polluted by an inherited
    // shell override. Required by quote.spec.ts; inert for the other
    // specs, which never start a run.
    AGETOR_CLAUDE_DRIVER: "fake",
    AGETOR_CLAUDE_BIN: extraEnv.AGETOR_E2E_CLAUDE_STUB === "1" ? claudeStubBinPath : echo,
    AGETOR_CLAUDE_ARGS: "",
    // fx routes through the in-process fake driver (spawnAgent's fx
    // branch) exactly like claude-code above, and e2e/fx-interactions
    // .spec.ts exercises it — this is not inert. Unlike claude, whose
    // start-task pre-flight is satisfied by a binary-shaped `/bin/echo`,
    // fx's `checkHarness` (agent-status.ts) dual-probes `--version` AND
    // `--help`, requiring "coding agent" in the `--help` output to
    // disambiguate Vercel's fx from an unrelated npm JSON-viewer CLI of
    // the same name — that probe runs regardless of the driver override,
    // so `AGETOR_FX_BIN` points at the stub script written into this
    // backend's own `dataDir` above (mirrors
    // `src/bun/orchestrator-fx.test.ts`'s) instead of `/bin/echo`. Note:
    // codex/gemini have no equivalent fake-driver wiring in this fixture —
    // no spec here starts a run on either of them.
    AGETOR_FX_DRIVER: "fake",
    AGETOR_FX_BIN: fxStubBinPath,
    // cursor routes through its in-process fake driver too
    // (e2e/cursor-stream.spec.ts starts cursor runs). Its start-task
    // pre-flight only needs a binary that answers `--version`, so
    // `/bin/echo` works like claude's above — and it also makes model
    // discovery (`cursor-agent --list-models`) deterministic: echo prints
    // the flag back, which `parseCursorModels` rejects, so the picker shows
    // the curated list whether or not a real cursor-agent is installed on
    // the machine running the suite.
    AGETOR_CURSOR_DRIVER: "fake",
    AGETOR_CURSOR_BIN: echo,
    AGETOR_CURSOR_ARGS: "",
    // OpenCode turns run through its in-process fake driver (canned v2
    // NDJSON fed through the real mapper, src/bun/agents.ts D-18); the
    // stub answers every CLI call the backend still makes itself — see
    // writeOpencodeStubBin. The built-in row ships disabled; specs that
    // need it enable it over the API.
    AGETOR_OPENCODE_DRIVER: "fake",
    AGETOR_OPENCODE_BIN: opencodeStubBinPath,
    AGETOR_OPENCODE_ARGS: "",
    // Auto-enable (src/bun/harness-auto-enable.ts, D-14) would turn on
    // every built-in harness whose binary answers `--version` — cursor,
    // fx and opencode through the stubs above, plus a codex or gemini the
    // machine happens to have installed — the moment a backend boots,
    // under every spec. Off by default; e2e/harness-auto-enable.spec.ts turns it on
    // through `backendEnv`.
    AGETOR_HARNESS_AUTO_ENABLE: "0",
    // Harness-stack e2e seams. `AGETOR_E2E_HARNESS_SEAMS=1` is the explicit
    // opt-in that lets the backend honor `AGETOR_HARNESS_RETRY_MIN_MS`
    // (src/bun/harness-failover.ts `retryMinMs`), which shortens the
    // all-exhausted retry floor from 10 s so the countdown, Run now and
    // retry-running specs finish in about a second. Neither is set in any
    // production launch.
    AGETOR_E2E_HARNESS_SEAMS: "1",
    AGETOR_HARNESS_RETRY_MIN_MS: "500",
    // Codex turns run through the in-process fake driver. The driver is
    // inert until a codex harness runs a turn. The BIN is opt-in (a spec
    // passes `AGETOR_E2E_CODEX_STUB=1` in `backendEnv`) because pointing it
    // at a real binary makes the seeded Codex row "installed" and would
    // change what every other spec sees in its pickers.
    AGETOR_CODEX_DRIVER: "fake",
    AGETOR_CODEX_ARGS: "",
    ...(extraEnv.AGETOR_E2E_CODEX_STUB === "1" ? { AGETOR_CODEX_BIN: echo } : {}),
    // GitHub Copilot routes through its in-process fake driver for every
    // worker (`src/bun/copilot-fake.ts`, e2e/copilot-harness.spec.ts). Copilot
    // is seeded enabled, so unlike fx the BIN is opt-in: it points at the
    // stub script written into this backend's own `dataDir` (see
    // `writeCopilotStubBin`) ONLY when the backend's `backendEnv` carries
    // `AGETOR_E2E_COPILOT_STUB=1`; otherwise it points at a path inside this
    // backend's `dataDir` that never exists, so every other spec sees Copilot
    // as not installed (and runs no model discovery) whether or not a real
    // GitHub Copilot CLI is on the machine's PATH. Antigravity, also seeded
    // enabled, gets the same pin.
    AGETOR_COPILOT_DRIVER: "fake",
    AGETOR_COPILOT_BIN: extraEnv.AGETOR_E2E_COPILOT_STUB === "1" ? copilotStubBinPath : missingCopilotBinPath,
    AGETOR_ANTIGRAVITY_BIN:
      extraEnv.AGETOR_E2E_ANTIGRAVITY_STUB === "1" ? antigravityStubBinPath : missingAntigravityBinPath,
    // Only the Rovo spec runs the ACP stub. Never probe a developer's Rovo installation.
    AGETOR_ROVO_DRIVER: "",
    AGETOR_ROVO_ARGS: "",
    ROVO_STUB_LOG: "",
    ROVO_STUB_SCENARIO: "",
    AGETOR_ROVO_BIN:
      extraEnv.AGETOR_E2E_ROVO_STUB === "1"
        ? path.join(REPO_ROOT, "src", "bun", "fixtures", "rovo", "rovo-acp-stub.ts")
        : path.join(dataDir, "not-installed", "rovo"),
    // Test seam for the fx auto-resume engine (`docs/plans/fx-recovery-
    // follow-ups.md` §3, `orchestrator.ts`'s `fxAutoResumePrefs`) — shrinks
    // the auto-resume delay from the 120s default down to 2s so
    // `e2e/fx-recovery.spec.ts` can observe a scheduled/cancelled/fired
    // auto-resume within a normal test timeout instead of waiting out the
    // production default. Read once per schedule/re-arm, so it applies to
    // every fx task this worker's backend ever runs, not just one spec's
    // tasks — no other spec file in this fixture starts an fx run.
    // 6s rather than the 2s it once was: the spec has to see the countdown
    // and click Cancel inside this window, and a loaded machine (load ~40)
    // spent most of 2s on the panel's poll round-trips alone.
    AGETOR_FX_AUTO_RESUME_DELAY_MS: String(E2E_FX_AUTO_RESUME_DELAY_MS),
    // Test seam for the fake fx storm (`src/bun/agents.ts`,
    // `fakeFxRecoveryPauseMs`): pause at 6s instead of 1.5s, so the live
    // "retrying" notice `e2e/fx-recovery.spec.ts` asserts stays up long
    // enough to be seen under load. Only that spec runs the storm.
    AGETOR_FAKE_FX_RECOVERY_PAUSE_MS: String(E2E_FX_STORM_PAUSE_MS),
    // Test seam for the fake fx driver's recovery scenario (`src/bun/
    // agents.ts`'s `FAKE_FX_RECOVERY_URL_PROMPT_MARKER` doc comment) —
    // process-wide equivalent of the per-task prompt marker, so every
    // `active`/`paused` recovery message this worker's fake fx driver
    // emits carries a fake Gateway URL suffix
    // (" · upgrade at https://example.invalid/upgrade"), letting
    // `e2e/fx-recovery.spec.ts` exercise the notice's clickable-link
    // rendering without a real Gateway URL. Off (unset) would leave every
    // such message byte-identical to before this constant existed — on
    // is what this spec's tests are written against.
    AGETOR_FAKE_FX_RECOVERY_URL: "1",
    // Points every GitHub REST/GraphQL call this backend makes at a local
    // stub server instead of the real api.github.com (see
    // src/bun/github.ts's `GITHUB_API_BASE` seam and e2e/github-stub.ts).
    // Specs that never open the Git dialog never hit this — it's inert
    // until something calls startGitHubStub(backend.githubStubPort, ...).
    AGETOR_GITHUB_API_BASE: `http://127.0.0.1:${githubStubPort}`,
    // Test seam for `/refs/pick` (src/bun/server.ts) — see fakePickDir
    // above. Never set in production launches.
    AGETOR_FAKE_PICK_REFS_DIR: fakePickDir,
    // Test seam for the bundle export's Save to Downloads — see
    // downloadsDir above. Never set in production launches.
    AGETOR_DOWNLOADS_DIR: downloadsDir,
    // So `githubToken()` resolves this literal token from env and never
    // shells out to `gh auth token` on the dev machine (which could hang,
    // fail, or leak a real token into a test run).
    GITHUB_TOKEN: "e2e-github-token",
    // Voice dictation (docs/plans/agetor-whisper.md §4.6, testing-seams.md): the stub helper and a model
    // download base on this machine. Both seams are honored only because AGETOR_E2E_HARNESS_SEAMS=1
    // above and the backend is not a release build. Inert until something presses a mic.
    AGETOR_DICTATION_BIN: dictationStub.bin,
    AGETOR_DICTATION_MODEL_BASE: `http://127.0.0.1:${dictationModelPort}`,
    // The host-mode environment (empty unless `AGETOR_E2E_AGENT_HOST=1`), then the spec-supplied
    // overrides/additions (see `extraEnv`'s doc above), spread last so they can override any of the
    // defaults above and the host-mode ones too.
    ...hostModeEnv,
    ...extraEnv,
  };

  const logStream: WriteStream = createWriteStream(logFile, { flags: "a" });
  await new Promise<void>((resolve, reject) => {
    logStream.once("open", () => resolve());
    logStream.once("error", reject);
  });

  // One core process at a time: `startCore` spawns it and waits for /health, `stopCore` ends it (SIGTERM with a
  // SIGKILL fallback, or the given signal and nothing else). Both run again on the SAME data dir, port and token,
  // which is how a spec kills a core with SIGKILL (hosts and agents keep running) and boots another on its state.
  let child: ChildProcess | null = null;
  // A stop the fixture asked for (a spec's `backend.stop`, the teardown) is not a death worth reporting.
  let expectedExit = true;
  // Boxed in an object so TS doesn't narrow the read below back to `null` across the intervening `await use(backend)`.
  const deathReport: { info: { code: number | null; signal: NodeJS.Signals | null } | null } = { info: null };

  let prepared = false;
  async function startCore(): Promise<void> {
    if (child && child.exitCode === null && child.signalCode === null) {
      throw new Error(`the core of ${logLabel} is already running (pid ${child.pid}): stop() it first`);
    }
    await assertPortFree(apiBase, apiPort);
    expectedExit = false;
    const proc = spawn("bun", ["src/bun/headless.ts"], {
      cwd: REPO_ROOT,
      env: coreEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    proc.stdout?.pipe(logStream, { end: false });
    proc.stderr?.pipe(logStream, { end: false });

    // Surfaces a backend that dies mid-suite (crash, OOM, someone `kill`s it by hand) instead of leaving it
    // silent — later tests would just see ECONNREFUSED and point at the wrong thing. `expectedExit` keeps our
    // own intentional stops from being misreported as a mid-suite death.
    proc.on("exit", (code, signal) => {
      if (!expectedExit && child === proc) deathReport.info = { code, signal };
    });

    // Race the health poll against an early exit/spawn failure (e.g. `bun` not on PATH, or headless.ts throwing
    // before it binds) so a misconfigured child fails fast with a useful error instead of burning the full
    // health-poll timeout. `.catch(() => {})` on the standalone reference keeps a late rejection (the child
    // exiting normally during teardown, well after the race has already resolved) from surfacing as an
    // unhandled rejection.
    const spawnError = new Promise<never>((_, reject) => {
      proc.once("error", reject);
      proc.once("exit", (code, signal) => {
        reject(new Error(`headless backend exited early (code=${code}, signal=${signal})`));
      });
    });
    spawnError.catch(() => {});

    await Promise.race([waitForHealth(apiBase), spawnError]);
    // `/health` answered, but confirm it was actually *our* child that answered it and not some other process
    // that raced in and bound the port after assertPortFree's pre-flight check but before (or during) our own
    // spawn — e.g. our child crashed immediately after binding and something else grabbed the now-free port
    // before this check ran.
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(
        `${apiBase}/health answered but our child (pid ${proc.pid}) had already exited ` +
          `(code=${proc.exitCode}, signal=${proc.signalCode}) — another process owns that port.`,
      );
    }
    await Promise.race([waitForBoot(apiBase, apiToken), spawnError]);
    if (!prepared) await keepTheBoard(apiBase, apiToken);
    prepared = true;
  }

  /** SIGTERM (default: with a SIGKILL fallback after the grace) or exactly `signal`; resolves once the core is gone. */
  async function stopCore(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
    const proc = child;
    if (!proc) return;
    expectedExit = true;
    if (signal === "SIGKILL") {
      if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
        const exited = new Promise<void>((resolve) => {
          proc.once("exit", () => resolve());
          proc.once("close", () => resolve());
        });
        proc.kill("SIGKILL");
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, FINAL_KILL_WAIT_MS))]);
      }
    } else {
      await killGracefully(proc);
    }
    if (proc.exitCode === null && proc.signalCode === null && proc.pid !== undefined) {
      throw new Error(`the core of ${logLabel} (pid ${proc.pid}) did not exit after ${signal}`);
    }
    // The port is free only once the kernel has let go of it: wait for it, so a start() right after is not refused.
    await waitPortFree(apiBase);
  }

  // Ends every agent host and agent process of this data dir. A host that is still there at teardown is a leak.
  const hostLeaks = (): SweepResult => sweepHostsUnder(dataDir);

  try {
    await startCore();
  } catch (err) {
    const tails = await formatLogTails(logFile, daemonLogFile);
    await stopCore().catch(() => {});
    sweepHostsUnder(dataDir, { graceMs: 0 });
    logStream.end();
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
    if (socketBase) await rm(socketBase, { recursive: true, force: true }).catch(() => {});
    throw new Error(`${(err as Error).message}\n${tails}`);
  }

  // Backs `E2EBackend.plantPicks` — see its JSDoc on the interface above.
  // Closes over `fakePickDir` so callers never have to pass it themselves.
  async function plantPicks(files: Record<string, string | Uint8Array>): Promise<string[]> {
    await rm(fakePickDir, { recursive: true, force: true });
    await mkdir(fakePickDir, { recursive: true });
    const paths: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      const filePath = path.join(fakePickDir, name);
      await writeFile(filePath, content);
      paths.push(filePath);
    }
    return paths;
  }

  const backend: E2EBackend = {
    apiPort,
    apiToken,
    apiBase,
    bootBase: `${E2E_BASE_URL}/#api=${apiPort}&token=${apiToken}`,
    dataDir,
    githubStubPort,
    fakePickDir,
    plantPicks,
    downloadsDir,
    stop: async (signal = "SIGTERM") => stopCore(signal),
    start: async () => {
      try {
        await startCore();
      } catch (err) {
        throw new Error(`${(err as Error).message}\n${await formatLogTails(logFile, daemonLogFile)}`);
      }
    },
    corePid: () => (child && child.exitCode === null && child.signalCode === null ? child.pid : undefined),
    endHosts: async () => hostLeaks(),
    claude: claudeSeams(dataDir, hostMode),
    dictation: {
      binDir: dictationStub.dir,
      ctlFile: path.join(dictationStub.dir, "ctl.json"),
      logFile: path.join(dictationStub.dir, "requests.jsonl"),
      modelsDir: path.join(dataDir, "dictation", "models"),
      modelBase: `http://127.0.0.1:${dictationModelPort}`,
      modelPort: dictationModelPort,
    },
  };

  await use(backend);

  if (deathReport.info) {
    const tails = await formatLogTails(logFile, daemonLogFile);
    // eslint-disable-next-line no-console -- deliberate loud stderr so the report points at infrastructure, not a flaky test.
    console.error(
      `[e2e] backend for ${logLabel} died mid-suite: ` +
        `code=${deathReport.info.code} signal=${deathReport.info.signal}\n${tails}`,
    );
  }

  await stopCore().catch((err) => {
    console.error(`[e2e] ${(err as Error).message}`);
  });
  // A host or agent of this data dir that is still running is a leak: end it, then fail the run (a leaked host
  // outlives the run and every temp-dir cleanup). `endHosts` of a spec that ended them on purpose leaves nothing.
  const leaks = hostLeaks();
  logStream.end();
  if (process.env.E2E_KEEP_DATA_DIR) {
    console.log(`[e2e] E2E_KEEP_DATA_DIR set — keeping ${dataDir}`);
  } else if (leaks.stillAlive.length === 0) {
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
  if (socketBase) await rm(socketBase, { recursive: true, force: true }).catch(() => {});
  if (leaks.lookupFailed) throw new Error(`could not read the process table to check ${dataDir} for leaked agent hosts`);
  if (leaks.leaked.length > 0) throw new Error(`[e2e] ${logLabel}: ${describeLeaks(dataDir, leaks)}`);
}

// Disjoint from BASE_API_PORT's worker range (4600 + up to ~workers) with a
// wide gap — `freshBackend` below is test-scoped, so at most a handful of
// these run concurrently even on a many-worker machine.
const FRESH_BASE_API_PORT = 4700 + E2E_PORT_OFFSET;

// Disjoint from BASE_API_PORT (4600+) and FRESH_BASE_API_PORT (4700+) above —
// each worker's (and each freshBackend test's) stub GitHub API server gets
// its own port so parallel workers/tests never collide on it, mirroring how
// the two API-port ranges stay disjoint from each other.
const GITHUB_STUB_BASE_PORT = 4800 + E2E_PORT_OFFSET;
const FRESH_GITHUB_STUB_BASE_PORT = 4900 + E2E_PORT_OFFSET;

/** One request the fake Hugging Face answered. */
export interface FakeHuggingFaceRequest {
  /** The catalog file name asked for (`ggml-small-q5_1.bin`). */
  file: string;
  /** The `Range` header, if the downloader sent one (every window of a download, and a resume). */
  range: string | null;
  /** How the fake answered: 200 whole file, 206 the range, 416 a start past the end, 404 a name that is not in the catalog, or a status set with `failNext`. */
  status: number;
}

/** What a server that follows RFC 9110 §14 answers a `Range` header with, for a file of `total` bytes. */
export type FakeRangeAnswer =
  | { status: 200; start: 0; end: number }
  | { status: 206; start: number; end: number }
  | { status: 416 };

/**
 * The `Range` rules Hugging Face (and any ordinary static file server) follows, as one pure function so the
 * fake's own test can pin them (`dictation.spec.ts`, "the fake Hugging Face"):
 *
 *   - no `Range` header, or one the server does not understand (not `bytes=`, several ranges, `A-B` with A > B,
 *     a non-number): the whole file, `200`;
 *   - `bytes=A-B` and `bytes=A-`: `206` for A..min(B, total-1); a start at or past the end is `416`;
 *   - `bytes=-N` (the last N bytes): `206` for the last min(N, total) bytes; N = 0 is `416`.
 *
 * `end` is inclusive. A range that covers the whole file is still a `206`: the client asked for one.
 */
export function fakeRangeAnswer(range: string | null, total: number): FakeRangeAnswer {
  const whole: FakeRangeAnswer = { status: 200, start: 0, end: total - 1 };
  if (range === null) return whole;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (m[1] === "" && m[2] === "")) return whole;
  if (m[1] === "") {
    const last = Number(m[2]);
    return last === 0 ? { status: 416 } : { status: 206, start: Math.max(0, total - last), end: total - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== "" && Number(m[2]) < start) return whole;
  if (start >= total) return { status: 416 };
  return { status: 206, start, end: m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1) };
}

/**
 * A local server that plays Hugging Face for the voice-dictation model download (docs/plans/agetor-whisper.md
 * TT4). `GET /<catalog file name>` answers that model's exact byte count of zeros (the downloader checks the
 * size and the stub helper's `verify` accepts any content), and follows what is known about the real server
 * (`fakeRangeAnswer`): the downloader fetches the file in `bytes=A-B` windows (R-S9), so a window gets a `206`
 * with its own `Content-Range` and `Content-Length`, a start past the end gets a `416`, and a request with no
 * `Range` gets the whole file as a `200`. Nothing is held in memory: the body is a 1 MiB buffer written over
 * and over.
 *
 * `holdAfter(bytes)` makes the NEXT response trickle (one MiB per 300 ms) up to that many bytes and then wait for
 * `release()`, so a spec can look at a download in progress (the progress bar, the Cancel button) before letting
 * it finish. The downloader gives up after 30 s without a byte, so hold only while asserting.
 *
 * `failNext(status, count)` answers the next `count` requests with that status and no body (a CDN hiccup such as
 * a `503` in the middle of a download), then goes back to normal.
 */
export interface FakeHuggingFace {
  readonly base: string;
  readonly requests: readonly FakeHuggingFaceRequest[];
  /** The next response sends only this many bytes of its body, then waits for `release()`. */
  holdAfter(bytes: number): void;
  /** Lets every held response continue. */
  release(): void;
  /** The next `count` requests (default 1) get this status and an empty body. */
  failNext(status: number, count?: number): void;
  close(): Promise<void>;
}

const FAKE_HF_CHUNK = Buffer.alloc(1024 * 1024);

export async function startFakeHuggingFace(port: number): Promise<FakeHuggingFace> {
  const requests: FakeHuggingFaceRequest[] = [];
  /** The hold for the next response, and every hold made so far (`release()` lets all of them go). */
  let nextHold: { bytes: number; gate: Promise<void> } | null = null;
  const releases: Array<() => void> = [];
  const failures = { status: 503, count: 0 };
  const sockets = new Set<import("node:net").Socket>();

  const server: Server = createServer((req, res) => {
    const file = decodeURIComponent((req.url ?? "").split("?")[0]!.replace(/^\//, ""));
    const model = DICTATION_MODELS.find((m) => m.file === file);
    const range = typeof req.headers.range === "string" ? req.headers.range : null;
    if (req.method !== "GET" || !model) {
      requests.push({ file, range, status: 404 });
      res.writeHead(404).end();
      return;
    }
    if (failures.count > 0) {
      failures.count -= 1;
      requests.push({ file, range, status: failures.status });
      res.writeHead(failures.status).end();
      return;
    }
    const total = model.bytes;
    const answer = fakeRangeAnswer(range, total);
    requests.push({ file, range, status: answer.status });
    if (answer.status === 416) {
      res.writeHead(416, { "Content-Range": `bytes */${total}`, "Content-Length": "0" }).end();
      return;
    }
    const { start, end } = answer;
    const length = end - start + 1;
    res.writeHead(answer.status, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(length),
      "Accept-Ranges": "bytes",
      ...(answer.status === 206 ? { "Content-Range": `bytes ${start}-${end}/${total}` } : {}),
    });
    const hold = nextHold;
    nextHold = null;
    let sent = 0;
    let closed = false;
    res.on("close", () => {
      closed = true;
    });
    const pump = async (): Promise<void> => {
      const remaining = length;
      let waited = hold === null;
      while (sent < remaining && !closed) {
        if (!waited && sent >= hold!.bytes) {
          waited = true;
          await hold!.gate;
          continue;
        }
        const limit = !waited ? Math.min(hold!.bytes, remaining) : remaining;
        const n = Math.min(FAKE_HF_CHUNK.length, limit - sent);
        if (!res.write(n === FAKE_HF_CHUNK.length ? FAKE_HF_CHUNK : FAKE_HF_CHUNK.subarray(0, n))) {
          await new Promise<void>((resolve) => {
            const done = (): void => {
              res.off("drain", done);
              res.off("close", done);
              resolve();
            };
            res.on("drain", done);
            res.on("close", done);
          });
        }
        sent += n;
        // Before a hold the body trickles, so the core's progress events (at most 4 a second, sent only when a
        // chunk arrives) keep coming and the last one is close to the held byte count.
        if (!waited) await new Promise<void>((resolve) => setTimeout(resolve, 300));
      }
      if (!closed) res.end();
    };
    void pump().catch(() => res.destroy());
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    holdAfter(bytes) {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      releases.push(release);
      nextHold = { bytes, gate };
    },
    release() {
      for (const release of releases.splice(0)) release();
    },
    failNext(status, count = 1) {
      failures.status = status;
      failures.count = count;
    },
    async close() {
      for (const release of releases.splice(0)) release();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const test = base.extend<
  { freshBackend: E2EBackend; backendEnv: Record<string, string>; fakeHuggingFace: FakeHuggingFace },
  { backend: E2EBackend }
>({
  // Test-scoped: a fake Hugging Face on the worker backend's model port, for the voice-dictation download
  // flow (e2e/dictation.spec.ts). Nothing listens there unless a spec asks for this fixture.
  fakeHuggingFace: async ({ backend }, use) => {
    const hf = await startFakeHuggingFace(backend.dictation.modelPort);
    try {
      await use(hf);
    } finally {
      await hf.close();
    }
  },

  backend: [
    async ({}, use, workerInfo) => {
      // `parallelIndex` is the stable 0..(workers-1) slot this worker
      // process occupies for the whole run; `workerIndex` increments every
      // time Playwright restarts a worker (e.g. after a crash), so a
      // restarted worker could reuse another worker's still-live
      // `workerIndex`-derived port. `parallelIndex` never collides with a
      // concurrently-running worker, which is what a port assignment needs.
      const apiPort = assertBrowserSafePort(
        `worker ${workerInfo.parallelIndex}'s API port (4600 + AGETOR_E2E_PORT_OFFSET + worker index)`,
        BASE_API_PORT + workerInfo.parallelIndex,
      );
      // Random, not deterministic: a deterministic per-worker token would
      // let a stale backend still bound to this port (see assertPortFree
      // above) silently authenticate as "ours" if the pre-flight check ever
      // raced it. A random token makes any such impostor fail auth loudly
      // instead.
      const apiToken = `e2e-w${workerInfo.parallelIndex}-${randomUUID()}`;
      const githubStubPort = GITHUB_STUB_BASE_PORT + workerInfo.parallelIndex;
      await provisionBackend(apiPort, apiToken, githubStubPort, `worker ${workerInfo.parallelIndex}`, use);
    },
    { scope: "worker" },
  ],

  // Test-scoped: a brand-new headless backend + SQLite DB spawned for this
  // one test and torn down right after, unlike `backend` above (worker-
  // scoped, shared by every test in the file). theme/font-size/quote reset
  // the one preference they care about before each test and are fine sharing
  // a DB. Onboarding can't do that: `resolveOnboardingVisibility` (src/
  // mainview/lib/onboarding.ts) branches on whether `onboardingDismissed` has
  // *ever* been written (`dismissedPref === undefined`), and there is no
  // "unset preference" API — once any test writes that key (directly, via
  // Skip/Dismiss, or via the auto-dismiss-when-all-steps-done effect), no
  // later test sharing that DB could ever observe the "never evaluated"
  // state again. Several onboarding.spec.ts cases need exactly that state
  // independently (fresh welcome dialog, skip-then-persist, existing-user
  // auto-dismiss), so each gets its own virgin backend instead of fighting
  // over one shared DB.
  // Additive test option (not a fixture with real setup/teardown of its
  // own — `{ option: true }` makes it configurable via
  // `test.use({ backendEnv: {...} })`), consumed by `freshBackend` below.
  // Defaults to `{}` so every existing `freshBackend` consumer spawns its
  // backend exactly as before.
  backendEnv: [{}, { option: true }],

  freshBackend: async ({ backendEnv }, use, testInfo) => {
    const apiPort = assertBrowserSafePort(
      `fresh-backend API port (4700 + AGETOR_E2E_PORT_OFFSET + worker index ${testInfo.parallelIndex})`,
      FRESH_BASE_API_PORT + testInfo.parallelIndex,
    );
    const apiToken = `e2e-fresh-w${testInfo.parallelIndex}-${randomUUID()}`;
    const githubStubPort = FRESH_GITHUB_STUB_BASE_PORT + testInfo.parallelIndex;
    await provisionBackend(apiPort, apiToken, githubStubPort, `test "${testInfo.title}"`, use, backendEnv);
  },
});
