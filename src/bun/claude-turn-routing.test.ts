// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Regression tests for the liveness-aware follow-up gate added to
// orchestrator.ts's `sendClaudeTurn` (see docs/plans/tmux-sessions-killed-
// unexpectedly.md §3.3). The gate used to key off a raw boolean
// `sessionExists()`, so a transient tmux probe hiccup (busy shared server,
// ambiguous "error connecting" message) was indistinguishable from a
// genuinely dead session — routing a *live, possibly mid-turn* session into
// `spawnResumedSession`'s unconditional pre-kill and tearing it down. The fix
// gates on `hasSessionState(taskId) && sessionLiveness(name) !== "gone"`:
// only an UNAMBIGUOUS "gone" (or no in-memory state at all) may reach the
// destructive respawn path; anything else — including "unreachable" — takes
// the non-destructive existing-session (paste) path.

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-turn-routing-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const saved: Record<string, string | undefined> = {};
function restoreEnv(key: string) {
  if (saved[key] === undefined) delete process.env[key];
  else process.env[key] = saved[key];
}

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  for (const k of ["AGETOR_TMUX_BIN", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN"]) {
    saved[k] = process.env[k];
  }
  await import("./db.ts");
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  restoreEnv("AGETOR_TMUX_BIN");
  restoreEnv("AGETOR_CLAUDE_DRIVER");
  restoreEnv("AGETOR_CLAUDE_BIN");
});

/**
 * Write an executable fake tmux that:
 *  - logs every invocation's full argv (including the leading
 *    `tmuxSocketArgs()` pair, e.g. `-L agetor-test` — irrelevant to these
 *    assertions since we only check for subcommand *presence*, not position)
 *    as one JSON line to `logPath`.
 *  - for a `has-session` probe specifically, exits `probeCode` with
 *    `probeStderr` — this is the liveness signal under test.
 *  - for anything else (kill-session, new-session, capture-pane, ...), exits
 *    0 so the caller's happy path proceeds and the call still gets recorded.
 */
function fakeRoutingTmuxBin(probeCode: number, probeStderr: string): { bin: string; logPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-routing-tmux-"));
  const bin = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `import { appendFileSync } from "node:fs";\n` +
      `const argv = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + "\\n");\n` +
      `if (argv.includes("has-session")) {\n` +
      `  process.stderr.write(${JSON.stringify(probeStderr)});\n` +
      `  process.exit(${probeCode});\n` +
      `}\n` +
      `process.exit(0);\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logPath };
}

function readLog(logPath: string): Array<{ argv: string[]; stdin?: string }> {
  let raw: string;
  try {
    raw = readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * Poll `readLog(logPath)` until some entry's argv contains `token`, or
 * `maxMs` elapses. Every tmux op in these fixtures now costs a real
 * fork+exec (`tmux()` moved off `Bun.spawnSync` — see
 * docs/plans/fix-task-details-load-delay.md), and with several independent
 * pollers (death-watch, boot-wait, the deferred-paste chain itself) now
 * running concurrently instead of serialized on one blocking thread, the
 * wall-clock cost of a given chain reaching this fixture's process is both
 * higher and noisier than the old fully-synchronous world. Polling for the
 * actual recorded op (rather than sleeping a fixed guess) avoids asserting a
 * tight wall-clock bound — see the flake class this repo already documents:
 * never assert a fixed sleep is enough for a fake-tmux spawn chain to
 * settle; either poll for the recorded outcome or use a >=5x margin.
 */
async function waitForLog(logPath: string, token: string, maxMs = 4000): Promise<Array<{ argv: string[]; stdin?: string }>> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const entries = readLog(logPath);
    if (entries.some((e) => e.argv.includes(token)) || Date.now() >= deadline) return entries;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** General-purpose poll: same rationale as `waitForLog`, for conditions that
 *  aren't a logged tmux invocation (e.g. a run row's status settling). */
async function waitUntil(check: () => boolean, maxMs = 4000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return check();
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Poll a run's persisted events until a `status` chunk containing `substr`
 * appears, or `maxMs` elapses. Used to deterministically wait for
 * `spawnClaudeViaTmux`'s fire-and-forget boot-wait IIFE to reach
 * `attachTailer` — signaled by the "claude session … ready (jsonl: …)"
 * status line it emits right after (see claude-tmux.ts's boot-wait, just
 * after `attachTailer(state)`) — before a test's `finally` calls
 * `dropSession`.
 *
 * Without this, `dropSession` can race that still-in-flight IIFE: several
 * tests below only wait for the DEFERRED-PASTE chain (a separate
 * fire-and-forget IIFE — see claude-tmux.ts's `deferredPrompt` branch) to
 * finish, or for the run to settle, neither of which implies the boot-wait
 * IIFE has reached `attachTailer` yet — the two IIFEs race independently off
 * the same `spawnClaudeViaTmux` call. If `dropSession` disposes + removes
 * the in-memory `SessionState` first, the still-in-flight boot-wait IIFE
 * then calls `attachTailer` on the now-orphaned state object, arming a
 * deathTimer/pollTimer/scraper/fs.watch that nothing will ever clear again —
 * a zombie poller that keeps firing real tmux invocations (has-session,
 * capture-pane, …) into whatever `AGETOR_TMUX_BIN` (process-global) happens
 * to point at once a LATER test file reassigns that env var, contaminating
 * that file's own fake-tmux recording log mid-test (see
 * claude-tmux-local-command.test.ts's `[load-buffer, paste-buffer,
 * delete-buffer]`-shaped assertions, which is exactly the shape a stray
 * interleaved `has-session` call corrupts).
 */
async function waitForRunStatus(
  runsModule: { events(runId: string): Array<{ stream: string; data: string }> },
  runId: string,
  substr: string,
  maxMs = 4000,
): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const found = runsModule.events(runId).some(
      (e) => e.stream === "status" && e.data.includes(substr),
    );
    if (found || Date.now() >= deadline) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Write an executable fake tmux for the deferred-large-prompt regression
 * tests below. Unlike `fakeRoutingTmuxBin` (a single fixed `has-session`
 * verdict for the whole test), this stub needs to answer `has-session`
 * differently *before* vs *after* the session is actually created: the
 * routing gate in `sendClaudeTurn` must see "gone" (so the follow-up takes
 * the respawn path), while `spawnClaudeViaTmux`'s post-launch deferred-paste
 * loop — which polls the SAME deterministic session name — must see the
 * session as alive once `new-session` has run, or it bails out without
 * pasting.
 *
 * Session existence is tracked with marker files (one per session name,
 * created on `new-session`, removed on `kill-session`) rather than a fixed
 * verdict, so `has-session` reports real create/kill order like actual tmux
 * would.
 *
 * Every invocation also drains and records stdin (`readFileSync(0)`) — this
 * is how `load-buffer -b <buf> -` receives the pasted prompt in the real
 * paste path (`pastePromptSync`), and the stub must consume it rather than
 * leave it unread so the parent's `Bun.spawnSync` write can't block/fail on
 * a bigger-than-pipe-buffer payload.
 */
function fakeDeferredPasteTmuxBin(): { bin: string; logPath: string; panePath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-deferred-tmux-"));
  const bin = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  // What `capture-pane` prints: empty until a test writes this file.
  const panePath = path.join(dir, "pane.txt");
  const markerDir = path.join(dir, "markers");
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";\n` +
      `import path from "node:path";\n` +
      `const argv = process.argv.slice(2);\n` +
      `let stdin = "";\n` +
      `try { stdin = readFileSync(0, "utf8"); } catch {}\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, stdin }) + "\\n");\n` +
      `function sessionArg() {\n` +
      `  const sIdx = argv.indexOf("-s");\n` +
      `  if (sIdx !== -1) return argv[sIdx + 1];\n` +
      `  const tIdx = argv.indexOf("-t");\n` +
      `  if (tIdx !== -1) { let v = argv[tIdx + 1]; if (v && v.startsWith("=")) v = v.slice(1); return v; }\n` +
      `  return null;\n` +
      `}\n` +
      `const markerDir = ${JSON.stringify(markerDir)};\n` +
      `if (argv.includes("new-session")) {\n` +
      `  const name = sessionArg();\n` +
      `  if (name) writeFileSync(path.join(markerDir, name), "1");\n` +
      `  process.exit(0);\n` +
      `}\n` +
      `if (argv.includes("kill-session")) {\n` +
      `  const name = sessionArg();\n` +
      `  if (name) { try { rmSync(path.join(markerDir, name)); } catch {} }\n` +
      `  process.exit(0);\n` +
      `}\n` +
      `if (argv.includes("capture-pane")) {\n` +
      `  if (existsSync(${JSON.stringify(panePath)})) process.stdout.write(readFileSync(${JSON.stringify(panePath)}, "utf8"));\n` +
      `  process.exit(0);\n` +
      `}\n` +
      `if (argv.includes("has-session")) {\n` +
      `  const name = sessionArg();\n` +
      `  if (name && existsSync(path.join(markerDir, name))) process.exit(0);\n` +
      `  process.stderr.write("can't find session: =" + (name ?? "unknown"));\n` +
      `  process.exit(1);\n` +
      `}\n` +
      `process.exit(0);\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logPath, panePath };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a transient/unreachable tmux probe routes a follow-up through the existing-session path, never the resume pre-kill", async () => {
  // Fake bin: has-session fails with the ambiguous "resource temporarily
  // unavailable" connect error the incident report couldn't rule out —
  // `sessionLiveness` must classify this as `unreachable`, never `gone`.
  const { bin, logPath } = fakeRoutingTmuxBin(
    1,
    "error connecting to /tmp/x (resource temporarily unavailable)",
  );
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { tasks, runs } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./claude-tmux.ts");

  const taskId = `task-transient-${randomUUID()}`;
  const priorRunId = `run-transient-${randomUUID()}`;
  const now = Date.now();
  const jsonlDir = mkdtempSync(path.join(tmpdir(), "agetor-routing-jsonl-"));
  const jsonlPath = path.join(jsonlDir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");

  // In-memory SessionState present (the gate's other precondition).
  const state = __forTest.installSession(taskId, jsonlPath);
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  try {
    tasks.insert({
      id: taskId,
      title: "transient",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir: "/tmp",
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: null, // idle — no in-flight run to fold this follow-up into
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: state.sessionName,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, "still there?");
    expect(result.delivered).toBe(true);

    // Let the fire-and-forget paste chain (queuePaste) run its course.
    await new Promise((r) => setTimeout(r, 100));

    const entries = readLog(logPath);
    // The probe (and the paste's tmux calls) actually ran.
    expect(entries.length).toBeGreaterThan(0);
    // The whole point of the gate: an unreachable probe must never reach
    // the destructive respawn path's pre-kill or the fresh session it
    // would otherwise create.
    expect(entries.some((e) => e.argv.includes("kill-session"))).toBe(false);
    expect(entries.some((e) => e.argv.includes("new-session"))).toBe(false);
  } finally {
    __forTest.uninstallSession(taskId);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an unambiguous 'gone' probe routes a follow-up through the resume path (kill-session then new-session, in order)", async () => {
  // Fake bin: has-session fails with tmux's unambiguous "session not found"
  // string — sessionLiveness must classify this as `gone`, which is the ONLY
  // outcome (short of missing SessionState entirely) allowed to reach
  // spawnResumedSession's pre-kill.
  const { bin, logPath } = fakeRoutingTmuxBin(1, "can't find session: =agetor-x");
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER; // force the real spawnClaudeViaTmux path
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo"; // harmless stub launch command

  const { tasks, runs } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");

  const taskId = `task-gone-${randomUUID()}`;
  const priorRunId = `run-gone-${randomUUID()}`;
  const priorClaudeSessionId = "prior-claude-session-id";
  const now = Date.now();
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-routing-wd-"));
  const jsonlDir = mkdtempSync(path.join(tmpdir(), "agetor-routing-jsonl-"));
  const jsonlPath = path.join(jsonlDir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");

  // The resume path (spawnResumedSession -> spawnAgent) resumes via
  // `--resume <priorClaudeSessionId>`, so `spawnClaudeViaTmux`'s async
  // boot-wait looks for the JSONL at the deterministic path derived from
  // (workdir, priorClaudeSessionId, configDir=null for the built-in
  // claude-code harness). Pre-creating it here means that wait resolves
  // synchronously (`existsSync` at the top of `waitForJsonlAt`) instead of
  // spinning for up to 30s — without this, the dangling background poller
  // keeps re-resolving `AGETOR_TMUX_BIN` (which is process-global) and can
  // fire stray `has-session`/`capture-pane` calls into whichever OTHER test
  // file happens to be running by then, since bun runs all files given on
  // one `bun test` invocation in a single process.
  const expectedJsonlPath = jsonlPathFor(workdir, priorClaudeSessionId, null);
  mkdirSync(path.dirname(expectedJsonlPath), { recursive: true });
  writeFileSync(expectedJsonlPath, "");

  // SessionState IS present — proves the "gone" classification overrides
  // hasSessionState rather than merely substituting for its absence (the
  // other legitimate reason to take this path, covered by
  // claude-followup-restart.test.ts).
  const state = __forTest.installSession(taskId, jsonlPath);
  try {
    tasks.insert({
      id: taskId,
      title: "gone",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir,
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      // buildCommand requires a model + effort for claude-code even on this
      // stub-bin path — see claude-followup-restart.test.ts's identical note.
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: priorRunId,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: state.sessionName,
      claudeSessionId: priorClaudeSessionId,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, "please continue");
    expect(result.delivered).toBe(true);
    const newRunId = result.delivered ? result.runId : undefined;

    const entries = readLog(logPath);
    const killIdx = entries.findIndex((e) => e.argv.includes("kill-session"));
    const newIdx = entries.findIndex((e) => e.argv.includes("new-session"));
    expect(killIdx).toBeGreaterThanOrEqual(0);
    expect(newIdx).toBeGreaterThanOrEqual(0);
    expect(killIdx).toBeLessThan(newIdx);

    // Give the background boot-wait a beat to observe the pre-created JSONL
    // and settle (bootSettled=true, `attachTailer` called) before this test —
    // and the dangling AGETOR_TMUX_BIN it keeps re-resolving — hands off to
    // the next test. Deterministic (poll for the "ready" status the boot-wait
    // IIFE emits right after `attachTailer`) rather than a fixed sleep — see
    // `waitForRunStatus`'s doc for why a race here leaks a zombie poller.
    if (newRunId) await waitForRunStatus(runs, newRunId, "ready (jsonl:");
  } finally {
    // Dispose in-memory state + kill whatever (fake) session is now named
    // for this task, mirroring claude-followup-restart.test.ts's cleanup.
    await dropSession(taskId);
    rmSync(path.dirname(expectedJsonlPath), { recursive: true, force: true });
  }
});

// Regression tests for the fix in commit de27191 (see
// docs/plans/fix-claude-resume-large-prompt-tmux-argv.md): a follow-up whose
// prompt is bigger than `CLAUDE_PROMPT_ARGV_MAX_BYTES` used to ride the
// entire way to `tmux new-session`'s argv, and tmux 3.6a rejects any client
// command past its ~16KB imsg cap with a literal `command too long` — so a
// large paste sent to a task whose session had ended failed the spawn
// outright, before claude ever started. `buildCommand` now omits an
// oversized prompt from argv and hands it back as `deferredPrompt`;
// `spawnClaudeViaTmux` boots a bare claude and pastes the prompt in once the
// composer is confirmed idle via the same load-buffer/paste-buffer machinery
// live-session follow-ups use.

test.skipIf(AGETOR_WINDOWS_SKIP)("a large (>4KB) follow-up resume never embeds the prompt in new-session argv — it's delivered via load-buffer/paste-buffer instead", async () => {
  const { bin, logPath } = fakeDeferredPasteTmuxBin();
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER; // force the real spawnClaudeViaTmux path
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo"; // harmless stub launch command

  const { db, tasks, runs } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");
  const { CLAUDE_PROMPT_ARGV_MAX_BYTES } = await import("./agents.ts");

  const taskId = `task-large-${randomUUID()}`;
  const priorRunId = `run-large-${randomUUID()}`;
  const priorClaudeSessionId = "prior-claude-session-id-large";
  const now = Date.now();
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-large-wd-"));

  // Same rationale as the "gone" test above: pre-create the JSONL the resume
  // spawn will look for at the deterministic (workdir, sessionId) path so the
  // boot-wait resolves synchronously instead of spinning.
  const expectedJsonlPath = jsonlPathFor(workdir, priorClaudeSessionId, null);
  mkdirSync(path.dirname(expectedJsonlPath), { recursive: true });
  writeFileSync(expectedJsonlPath, "");

  // Make claude's composer look immediately idle so the deferred-paste
  // readiness gate (`readPaneMode`, which reads via this seam) fires on its
  // first poll instead of spinning toward DEFERRED_PROMPT_TIMEOUT_MS (30s).
  const prevCapture = __forTest.setCaptureModePane(async () => "? for shortcuts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);

  // Comfortably over the threshold regardless of its exact value.
  const largePrompt = "x".repeat(CLAUDE_PROMPT_ARGV_MAX_BYTES + 500);
  expect(Buffer.byteLength(largePrompt, "utf8")).toBeGreaterThan(CLAUDE_PROMPT_ARGV_MAX_BYTES);

  // Declared outside `try` (not `const` inside it) so `finally` can see it —
  // needed to wait for the boot-wait IIFE's "ready" status before disposing
  // the session (see `waitForRunStatus`'s doc).
  let newRunId: string | undefined;

  try {
    tasks.insert({
      id: taskId,
      title: "large-prompt-resume",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir,
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: priorRunId,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: "agetor-stale-name",
      claudeSessionId: priorClaudeSessionId,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, largePrompt);
    expect(result.delivered).toBe(true);
    if (!result.delivered) throw new Error(result.reason);
    newRunId = result.runId;

    // Let the spawn + the fire-and-forget deferred-paste chain run their
    // course. Poll for the final `send-keys Enter` rather than sleeping a
    // fixed guess — see `waitForLog`'s doc for why a flat sleep here is the
    // documented flake class now that every tmux op is a real fork+exec
    // running alongside other concurrent pollers (death-watch, boot-wait).
    // The token is the Enter itself, not a bare `send-keys`: it's the last
    // call in the bracketed-paste chain (load-buffer → paste-buffer →
    // delete-buffer → Enter), so waiting for it is what proves the whole
    // chain ran to completion.
    await waitForLog(logPath, "Enter");

    const entries = readLog(logPath);

    const newSessionEntries = entries.filter((e) => e.argv.includes("new-session"));
    expect(newSessionEntries.length).toBeGreaterThan(0);
    // The whole point of the fix: the large prompt must never appear inside
    // a `new-session` invocation's argv.
    for (const e of newSessionEntries) {
      expect(e.argv.some((a) => a.includes(largePrompt))).toBe(false);
    }

    // It must instead have been delivered over stdin via `load-buffer`.
    const loadBufferEntries = entries.filter((e) => e.argv.includes("load-buffer"));
    expect(loadBufferEntries.length).toBeGreaterThan(0);
    expect(loadBufferEntries.some((e) => e.stdin === largePrompt)).toBe(true);

    // The deferred first-prompt paste goes straight to `load-buffer` — the
    // paste lead-in was retired (docs/plans/remove-paste-lead-in.md), so no
    // `send-keys` call may ever precede it, and no entry may carry a `-l`
    // (typed-text) argument.
    const idxLoad = entries.findIndex((e) => e.argv.includes("load-buffer"));
    expect(idxLoad).toBeGreaterThanOrEqual(0);
    const beforeLoad = entries.slice(0, idxLoad);
    expect(beforeLoad.every((e) => !e.argv.includes("send-keys"))).toBe(true);
    expect(entries.every((e) => !e.argv.includes("-l"))).toBe(true);

    // ...followed by a paste-buffer + Enter to actually submit it.
    const pasteBufferEntries = entries.filter((e) => e.argv.includes("paste-buffer"));
    expect(pasteBufferEntries.length).toBeGreaterThan(0);
    const sendKeysEnterEntries = entries.filter(
      (e) => e.argv.includes("send-keys") && e.argv.includes("Enter"),
    );
    expect(sendKeysEnterEntries.length).toBeGreaterThan(0);

    // The run must not have failed with the "command too long" symptom the
    // fix addresses — since `new-session` never got the oversized argv from
    // this fake tmux, it always exits 0, but assert the negative directly so
    // this test would also catch a regression that reintroduced the
    // embed-in-argv behavior against a real tmux binary's failure text.
    const runEvents = db
      .query<{ stream: string; data: string }, [string]>(
        `SELECT stream, data FROM run_events WHERE run_id = ?`,
      )
      .all(newRunId);
    expect(runEvents.some((e) => e.data.includes("tmux new-session failed"))).toBe(false);
    expect(runEvents.some((e) => e.data.includes("command too long"))).toBe(false);
  } finally {
    __forTest.setCaptureModePane(prevCapture);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
    // Let the (independent, fire-and-forget) boot-wait IIFE reach
    // `attachTailer` before disposing the session — see `waitForRunStatus`.
    if (newRunId) await waitForRunStatus(runs, newRunId, "ready (jsonl:");
    await dropSession(taskId);
    rmSync(path.dirname(expectedJsonlPath), { recursive: true, force: true });
  }
});

// A resume spawn's JSONL already exists, so the boot JSONL wait ends at once —
// while the oversized first prompt is still waiting for claude's composer. The
// boot is counted in `claudeBootsInFlight` (what a core handing the port off
// waits on before it exits) until BOTH have finished; it used to be released
// with the boot wait alone, so a handoff could exit with the prompt undelivered.
test.skipIf(AGETOR_WINDOWS_SKIP)("a resume spawn with a deferred large prompt stays counted in flight until the paste settles, even though its JSONL already exists", async () => {
  const { bin, logPath, panePath } = fakeDeferredPasteTmuxBin();
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER; // force the real spawnClaudeViaTmux path
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo"; // harmless stub launch command

  const { tasks, runs } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");
  const { CLAUDE_PROMPT_ARGV_MAX_BYTES } = await import("./agents.ts");

  const taskId = `task-boots-${randomUUID()}`;
  const priorRunId = `run-boots-${randomUUID()}`;
  const priorClaudeSessionId = "prior-claude-session-id-boots";
  const now = Date.now();
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-boots-wd-"));

  const expectedJsonlPath = jsonlPathFor(workdir, priorClaudeSessionId, null);
  mkdirSync(path.dirname(expectedJsonlPath), { recursive: true });
  writeFileSync(expectedJsonlPath, "");

  // The composer never looks ready until the test says so, so the deferred
  // paste sits in its readiness poll while the boot JSONL wait is already over.
  const prevCapture = __forTest.setCaptureModePane(async () => "");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);

  const largePrompt = "z".repeat(CLAUDE_PROMPT_ARGV_MAX_BYTES + 500);
  // Other tests in this process may still own a boot, and one may settle while
  // this test runs, so count this task's boots rather than the process total.
  const ownBoots = () => __forTest.bootsInFlightForTask(taskId);
  expect(ownBoots()).toBe(0);
  let newRunId: string | undefined;

  try {
    tasks.insert({
      id: taskId,
      title: "boots-in-flight",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir,
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: priorRunId,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: "agetor-stale-name",
      claudeSessionId: priorClaudeSessionId,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, largePrompt);
    expect(result.delivered).toBe(true);
    if (!result.delivered) throw new Error(result.reason);
    newRunId = result.runId;

    // The boot wait is over (JSONL pre-existed → the tailer attached and said
    // "ready"), yet the prompt has not been pasted and the boot is still counted.
    expect(await waitForRunStatus(runs, newRunId, "ready (jsonl:")).toBe(true);
    expect(readLog(logPath).some((e) => e.argv.includes("load-buffer"))).toBe(false);
    expect(ownBoots()).toBe(1);

    // Composer idle → the paste goes out and settles → the boot is released.
    // The boot poller's resume consent window reads the raw pane, so it shows
    // the idle composer too; that closes the window, as claude's composer does.
    __forTest.setCaptureModePane(async () => "? for shortcuts");
    const rule = "─".repeat(80);
    const idlePane = `\n${rule}\n❯ \n${rule}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n`;
    expect(__forTest.paneShowsIdleInputBox(idlePane)).toBe(true);
    writeFileSync(panePath, idlePane);
    await waitForLog(logPath, "Enter");
    expect(await waitUntil(() => ownBoots() === 0)).toBe(true);
  } finally {
    __forTest.setCaptureModePane(prevCapture);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
    if (newRunId) await waitForRunStatus(runs, newRunId, "ready (jsonl:");
    await dropSession(taskId);
    rmSync(path.dirname(expectedJsonlPath), { recursive: true, force: true });
  }
});

// Regression tests for the opus code-review findings on the deferred-paste
// fix above (commits de27191 + c6242ae): cancel-during-wait must abort the
// deferred paste instead of pasting a prompt the user already cancelled, and
// a failed paste must settle the run instead of leaving it `running` forever.

test.skipIf(AGETOR_WINDOWS_SKIP)("cancelling a run while its large prompt is deferred (composer never confirmed idle) never pastes it — the run settles cancelled", async () => {
  const { bin, logPath } = fakeDeferredPasteTmuxBin();
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER; // force the real spawnClaudeViaTmux path
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo"; // harmless stub launch command

  const { tasks, runs } = await import("./db.ts");
  const { sendInput, cancelRun } = await import("./orchestrator.ts");
  const { __forTest, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");
  const { CLAUDE_PROMPT_ARGV_MAX_BYTES } = await import("./agents.ts");

  const taskId = `task-cancel-deferred-${randomUUID()}`;
  const priorRunId = `run-cancel-deferred-${randomUUID()}`;
  const priorClaudeSessionId = "prior-claude-session-id-cancel";
  const now = Date.now();
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-cancel-wd-"));

  const expectedJsonlPath = jsonlPathFor(workdir, priorClaudeSessionId, null);
  mkdirSync(path.dirname(expectedJsonlPath), { recursive: true });
  writeFileSync(expectedJsonlPath, "");

  // Keep the composer looking perpetually NOT ready — the deferred-paste
  // loop's readiness gate (`readPaneMode`) never fires, so it sits in its
  // poll loop exactly like a launch whose claude session is slow to boot.
  // This is the window a Stop click needs to land in for the bug to repro.
  const prevCapture = __forTest.setCaptureModePane(async () => "");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);

  const largePrompt = "y".repeat(CLAUDE_PROMPT_ARGV_MAX_BYTES + 500);

  // Declared outside `try` (not `const` inside it) so `finally` can see it —
  // needed to wait for the boot-wait IIFE's "ready" status before disposing
  // the session (see `waitForRunStatus`'s doc).
  let newRunId: string | undefined;

  try {
    tasks.insert({
      id: taskId,
      title: "cancel-deferred-resume",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir,
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: priorRunId,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: "agetor-stale-name",
      claudeSessionId: priorClaudeSessionId,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, largePrompt);
    expect(result.delivered).toBe(true);
    if (!result.delivered) throw new Error(result.reason);
    newRunId = result.runId;

    // Give the spawn a moment to run `new-session` and let the deferred-paste
    // IIFE reach its poll loop (composer stays "" so it never breaks out).
    await new Promise((r) => setTimeout(r, 150));

    expect(await cancelRun(newRunId)).toBe(true);

    // Let the poll loop wake at least once (DEFERRED_PROMPT_POLL_MS = 400ms)
    // after the cancel and observe the slot is gone.
    await new Promise((r) => setTimeout(r, 700));

    // Now flip the composer to "ready" — if the abort check were missing,
    // the very next poll tick would go ahead and paste. Give it another
    // full poll interval to prove it doesn't.
    __forTest.setCaptureModePane(async () => "? for shortcuts");
    await new Promise((r) => setTimeout(r, 700));

    const entries = readLog(logPath);
    // The whole point of the fix: a cancelled launch must never paste the
    // deferred prompt, no matter how long the wait or how the composer
    // eventually looks.
    expect(entries.some((e) => e.argv.includes("load-buffer"))).toBe(false);
    expect(entries.some((e) => e.argv.includes("paste-buffer"))).toBe(false);

    const list = runs.listForTask(taskId);
    const settled = list.find((r) => r.id === newRunId);
    expect(settled?.status).toBe("cancelled");
  } finally {
    __forTest.setCaptureModePane(prevCapture);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
    // Let the (independent, fire-and-forget) boot-wait IIFE reach
    // `attachTailer` before disposing the session — see `waitForRunStatus`.
    if (newRunId) await waitForRunStatus(runs, newRunId, "ready (jsonl:");
    await dropSession(taskId);
    rmSync(path.dirname(expectedJsonlPath), { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a failed deferred paste (load-buffer errors) settles the run instead of leaving it running forever", async () => {
  // Same fake tmux as the happy-path deferred test, except `load-buffer`
  // always fails — simulates a dead socket / vanished pane mid-paste.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-deferred-fail-tmux-"));
  const bin = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  const markerDir = path.join(dir, "markers");
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";\n` +
      `import path from "node:path";\n` +
      `const argv = process.argv.slice(2);\n` +
      `let stdin = "";\n` +
      `try { stdin = readFileSync(0, "utf8"); } catch {}\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, stdin }) + "\\n");\n` +
      `function sessionArg() {\n` +
      `  const sIdx = argv.indexOf("-s");\n` +
      `  if (sIdx !== -1) return argv[sIdx + 1];\n` +
      `  const tIdx = argv.indexOf("-t");\n` +
      `  if (tIdx !== -1) { let v = argv[tIdx + 1]; if (v && v.startsWith("=")) v = v.slice(1); return v; }\n` +
      `  return null;\n` +
      `}\n` +
      `const markerDir = ${JSON.stringify(markerDir)};\n` +
      `if (argv.includes("new-session")) {\n` +
      `  const name = sessionArg();\n` +
      `  if (name) writeFileSync(path.join(markerDir, name), "1");\n` +
      `  process.exit(0);\n` +
      `}\n` +
      `if (argv.includes("kill-session")) {\n` +
      `  const name = sessionArg();\n` +
      `  if (name) { try { rmSync(path.join(markerDir, name)); } catch {} }\n` +
      `  process.exit(0);\n` +
      `}\n` +
      `if (argv.includes("has-session")) {\n` +
      `  const name = sessionArg();\n` +
      `  if (name && existsSync(path.join(markerDir, name))) process.exit(0);\n` +
      `  process.stderr.write("can't find session: =" + (name ?? "unknown"));\n` +
      `  process.exit(1);\n` +
      `}\n` +
      // The failure under test: load-buffer (the first step of the deferred
      // paste) always errors.
      `if (argv.includes("load-buffer")) {\n` +
      `  process.stderr.write("no such file or directory");\n` +
      `  process.exit(1);\n` +
      `}\n` +
      `process.exit(0);\n`,
  );
  chmodSync(bin, 0o755);

  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER; // force the real spawnClaudeViaTmux path
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo"; // harmless stub launch command

  const { tasks, runs } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");
  const { CLAUDE_PROMPT_ARGV_MAX_BYTES } = await import("./agents.ts");

  const taskId = `task-paste-fail-${randomUUID()}`;
  const priorRunId = `run-paste-fail-${randomUUID()}`;
  const priorClaudeSessionId = "prior-claude-session-id-fail";
  const now = Date.now();
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-paste-fail-wd-"));

  const expectedJsonlPath = jsonlPathFor(workdir, priorClaudeSessionId, null);
  mkdirSync(path.dirname(expectedJsonlPath), { recursive: true });
  writeFileSync(expectedJsonlPath, "");

  // Make the composer look immediately idle so the deferred-paste loop fires
  // its (doomed) paste attempt right away instead of spinning toward the
  // 30s timeout.
  const prevCapture = __forTest.setCaptureModePane(async () => "? for shortcuts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);

  const largePrompt = "z".repeat(CLAUDE_PROMPT_ARGV_MAX_BYTES + 500);

  // Declared outside `try` (not `const` inside it) so `finally` can see it —
  // needed to wait for the boot-wait IIFE's "ready" status before disposing
  // the session (see `waitForRunStatus`'s doc).
  let newRunId: string | undefined;

  try {
    tasks.insert({
      id: taskId,
      title: "paste-fail-resume",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir,
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: priorRunId,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: "agetor-stale-name",
      claudeSessionId: priorClaudeSessionId,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, largePrompt);
    expect(result.delivered).toBe(true);
    if (!result.delivered) throw new Error(result.reason);
    newRunId = result.runId;

    // Let the spawn + the fire-and-forget deferred-paste chain run their
    // course, including the doomed load-buffer call and its failure
    // handling. Poll for the run settling rather than a fixed sleep — see
    // `waitForLog`'s doc for why a flat wait over a fake-tmux spawn chain is
    // the documented flake class now that `tmux()` is a real fork+exec.
    await waitUntil(() => runs.listForTask(taskId).find((r) => r.id === newRunId)?.status !== "running");

    const entries = readLog(logPath);
    expect(entries.some((e) => e.argv.includes("load-buffer"))).toBe(true);
    // paste-buffer must never have been reached — load-buffer failed first.
    expect(entries.some((e) => e.argv.includes("paste-buffer"))).toBe(false);

    // The whole point of the fix: a failed deferred paste must settle the
    // run (not leave it stuck `running` forever waiting on an end_turn that
    // will never arrive, since claude never received the prompt).
    const list = runs.listForTask(taskId);
    const settled = list.find((r) => r.id === newRunId);
    expect(settled?.status).not.toBe("running");
    expect(settled?.status).toBe("failed");
  } finally {
    __forTest.setCaptureModePane(prevCapture);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
    // Let the (independent, fire-and-forget) boot-wait IIFE reach
    // `attachTailer` before disposing the session — see `waitForRunStatus`.
    if (newRunId) await waitForRunStatus(runs, newRunId, "ready (jsonl:");
    await dropSession(taskId);
    rmSync(path.dirname(expectedJsonlPath), { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a small (<=4KB) follow-up resume still embeds the prompt in new-session argv — deferral doesn't fire for the common case", async () => {
  // Reuse the fixed-verdict stub (uniform "gone" so the routing gate always
  // takes the respawn path) — this test only cares about the argv shape of
  // the resulting `new-session`, not post-launch readiness polling, so the
  // simpler stub from the "gone" test above is sufficient.
  const { bin, logPath } = fakeRoutingTmuxBin(1, "can't find session: =agetor-x");
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER; // force the real spawnClaudeViaTmux path
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo"; // harmless stub launch command

  const { tasks, runs } = await import("./db.ts");
  const { __forTest, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");
  const { sendInput } = await import("./orchestrator.ts");

  const taskId = `task-small-${randomUUID()}`;
  const priorRunId = `run-small-${randomUUID()}`;
  const priorClaudeSessionId = "prior-claude-session-id-small";
  const now = Date.now();
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-small-wd-"));

  const expectedJsonlPath = jsonlPathFor(workdir, priorClaudeSessionId, null);
  mkdirSync(path.dirname(expectedJsonlPath), { recursive: true });
  writeFileSync(expectedJsonlPath, "");

  const smallPrompt = "please continue with the small change";

  // Declared outside `try` (not `const` inside it) so `finally` can see it —
  // needed to wait for the boot-wait IIFE's "ready" status before disposing
  // the session (see `waitForRunStatus`'s doc).
  let newRunId: string | undefined;

  try {
    tasks.insert({
      id: taskId,
      title: "small-prompt-resume",
      prompt: "p",
      column: "review",
      agent: "claude-code",
      workdir,
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: "claude-opus-4-7",
      effort: "medium",
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [], backlog: [], plans: [], draft: null,
      runId: priorRunId,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    runs.insert({
      id: priorRunId,
      taskId,
      agent: "claude-code",
      status: "succeeded",
      startedAt: now,
      endedAt: now,
      exitCode: 0,
      tmuxSession: "agetor-stale-name",
      claudeSessionId: priorClaudeSessionId,
      codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });

    const result = await sendInput(priorRunId, smallPrompt);
    expect(result.delivered).toBe(true);
    if (result.delivered) newRunId = result.runId;

    // The spawn is fire-and-forget past `sendInput`'s budget; poll for the
    // `new-session` call instead of guessing how long it takes.
    const entries = await waitForLog(logPath, "new-session");
    const newSessionEntries = entries.filter((e) => e.argv.includes("new-session"));
    expect(newSessionEntries.length).toBeGreaterThan(0);
    // Guards against accidentally deferring everything: a short prompt must
    // still ride inside the `new-session` argv, exactly as before the fix.
    expect(newSessionEntries.some((e) => e.argv.includes(smallPrompt))).toBe(true);

    // And, precisely because it wasn't deferred, no paste machinery should
    // have fired for it at all.
    expect(entries.some((e) => e.argv.includes("load-buffer"))).toBe(false);
  } finally {
    // Let the (independent, fire-and-forget) boot-wait IIFE reach
    // `attachTailer` before disposing the session — see `waitForRunStatus`.
    if (newRunId) await waitForRunStatus(runs, newRunId, "ready (jsonl:");
    await dropSession(taskId);
    rmSync(path.dirname(expectedJsonlPath), { recursive: true, force: true });
  }
});

// ─── launchEffort (wave 5): the effort a live session was actually launched
// with, read back off the launch env rather than re-derived — see
// `SessionState.launchEffort` / `getSessionLaunchEffort`'s doc in
// claude-tmux.ts. Drives `spawnClaudeViaTmux` directly (bypassing agents.ts/
// orchestrator entirely) since `launchEffort` is pinned synchronously, before
// spawnClaudeViaTmux's async boot-wait IIFE even starts — no need for the
// heavier sendInput/orchestrator harness the tests above use. The JSONL path
// is pre-created (same trick the "gone"/"large prompt" tests above use for a
// *resume* spawn) purely so the async boot-wait settles promptly instead of
// leaving a ~30s BOOT_TIMEOUT_MS poller dangling past this test's lifetime —
// getSessionLaunchEffort's own value doesn't depend on that at all. ───

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnClaudeViaTmux pins state.launchEffort from CLAUDE_CODE_EFFORT_LEVEL in the launch env; getSessionLaunchEffort mirrors it and clears on dispose", async () => {
  const { bin } = fakeRoutingTmuxBin(1, "can't find session: =agetor-launch-effort");
  process.env.AGETOR_TMUX_BIN = bin;

  const { __forTest, spawnClaudeViaTmux, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");

  const taskId = `task-launch-effort-${randomUUID()}`;
  const sessionId = randomUUID();
  const cwd = mkdtempSync(path.join(tmpdir(), "agetor-launch-effort-"));
  const jsonlPath = jsonlPathFor(cwd, sessionId, null);
  mkdirSync(path.dirname(jsonlPath), { recursive: true });
  writeFileSync(jsonlPath, "");

  try {
    // spawnClaudeViaTmux is itself async now (killTaskSession/
    // ensureInstalledForCwd/`tmux new-session` are all awaited internally),
    // but launchEffort is still pinned before it kicks off the fire-and-
    // forget boot-wait IIFE (BOOT_TIMEOUT_MS poller) and returns — awaiting
    // the call resolves well ahead of that background poller, which is what
    // still lets this assert the pin without waiting out any boot timeout.
    const agent = await spawnClaudeViaTmux({
      taskId,
      argv: ["claude", "--session-id", sessionId, "hello"],
      env: { CLAUDE_CODE_EFFORT_LEVEL: "high" },
      cwd,
      onChunk: () => {},
      sessionId,
      configDir: null,
      mode: null,
    });
    agent.done.catch(() => {}); // never resolves in this fake-tmux harness — not under test here

    expect(__forTest.getSessionLaunchEffort(taskId)).toBe("high");

    // Let the boot-wait poller notice the pre-created JSONL and settle
    // (attachTailer) before tearing down, so cleanup doesn't race a
    // still-in-flight boot IIFE.
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await dropSession(taskId);
    // Torn-down session's pinned effort is gone — getSessionLaunchEffort
    // reads live SessionState, not a cached snapshot.
    expect(__forTest.getSessionLaunchEffort(taskId)).toBeNull();
    rmSync(path.dirname(jsonlPath), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnClaudeViaTmux with no CLAUDE_CODE_EFFORT_LEVEL in the launch env leaves getSessionLaunchEffort null (a model that declines effort)", async () => {
  const { bin } = fakeRoutingTmuxBin(1, "can't find session: =agetor-launch-effort-none");
  process.env.AGETOR_TMUX_BIN = bin;

  const { __forTest, spawnClaudeViaTmux, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");

  const taskId = `task-launch-effort-none-${randomUUID()}`;
  const sessionId = randomUUID();
  const cwd = mkdtempSync(path.join(tmpdir(), "agetor-launch-effort-none-"));
  const jsonlPath = jsonlPathFor(cwd, sessionId, null);
  mkdirSync(path.dirname(jsonlPath), { recursive: true });
  writeFileSync(jsonlPath, "");

  try {
    // See the sibling test above for why `await` here still checks the pin
    // ahead of the fire-and-forget boot-wait poller.
    const agent = await spawnClaudeViaTmux({
      taskId,
      argv: ["claude", "--session-id", sessionId, "hello"],
      env: {},
      cwd,
      onChunk: () => {},
      sessionId,
      configDir: null,
      mode: null,
    });
    agent.done.catch(() => {});

    expect(__forTest.getSessionLaunchEffort(taskId)).toBeNull();

    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await dropSession(taskId);
    expect(__forTest.getSessionLaunchEffort(taskId)).toBeNull();
    rmSync(path.dirname(jsonlPath), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── RC2 + D12: the fold-vs-mint decision is one synchronous section ────────
//
// docs/plans/handoff-identification-fix.md §3.2. A claude follow-up used to
// decide fold-vs-new-turn from a task snapshot taken BEFORE `sendClaudeTurn`'s
// `has-session` await, and without first reading JSONL lines that were already
// on disk — so a background-task continuation adopted (or about to be adopted)
// around the send was invisible to it, and the idle branch minted a second
// concurrent run for what Claude treats as ONE turn. These drive the real
// orchestrator + the real claude-tmux tailer over a synthetic session; only
// tmux itself is a recording stub.

/**
 * A fake tmux that reports the session ALIVE. `has-session` sleeps
 * `hasSessionDelayMs` first (synchronously, in the stub process) so a test can
 * land a tailer tick inside `sendClaudeTurn`'s liveness await. Every call is
 * logged like `fakeRoutingTmuxBin`.
 */
function fakeAliveTmuxBin(hasSessionDelayMs: number): { bin: string; logPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-alive-tmux-"));
  const bin = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `import { appendFileSync } from "node:fs";\n` +
      `const argv = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + "\\n");\n` +
      `if (argv.includes("has-session") && ${hasSessionDelayMs} > 0) {\n` +
      `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${hasSessionDelayMs});\n` +
      `}\n` +
      `process.exit(0);\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logPath };
}

/** The `<task-notification>` user line claude writes when a background agent
 *  finishes — the line that starts its auto-continuation. */
function notificationLine(tag: string): string {
  return JSON.stringify({
    type: "user",
    uuid: `uuid-${tag}`,
    origin: { kind: "task-notification" },
    message: { content: `<task-notification><task-id>${tag}</task-id></task-notification>` },
  }) + "\n";
}

/** An idle-looking claude task: its last run succeeded, the card sits in
 *  `review`, and a live synthetic session tails an empty JSONL. */
async function seedIdleClaudeTask(prefix: string) {
  const { tasks, runs } = await import("./db.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const taskId = `task-${prefix}-${randomUUID()}`;
  const priorRunId = `run-${prefix}-${randomUUID()}`;
  const now = Date.now();
  const jsonlDir = mkdtempSync(path.join(tmpdir(), "agetor-rc2-jsonl-"));
  const jsonlPath = path.join(jsonlDir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");
  const state = __forTest.installSession(taskId, jsonlPath);
  tasks.insert({
    id: taskId,
    title: prefix,
    prompt: "p",
    column: "review",
    agent: "claude-code",
    workdir: "/tmp",
    isolation: "none",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: "claude-opus-4-7",
    effort: "medium",
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
    references: [], backlog: [], plans: [], draft: null,
    runId: priorRunId,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  runs.insert({
    id: priorRunId,
    taskId,
    agent: "claude-code",
    status: "succeeded",
    startedAt: now - 1000,
    endedAt: now,
    exitCode: 0,
    tmuxSession: state.sessionName,
    claudeSessionId: null,
    codexSessionId: null,
    cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
  });
  // The continuation factory adopts only for a task whose run registered in
  // this process, as the run this seeded row stands for did when it spawned.
  const { __noteRegisteredRunTaskForTest } = await import("./orchestrator.ts");
  __noteRegisteredRunTaskForTest(taskId, { agent: "claude-code", mode: null });
  return { taskId, priorRunId, jsonlPath, state };
}

/** Disarm the continuation watchdog an adopted notification turn armed, stop
 *  whatever run is still current, and drop the synthetic session + task. */
async function cleanupRc2(f: Awaited<ReturnType<typeof seedIdleClaudeTask>>): Promise<void> {
  const { db, tasks } = await import("./db.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const wd = __forTest.getContinuationWatchdog(f.state);
  if (wd) clearTimeout(wd.timer);
  const current = tasks.get(f.taskId)?.runId;
  if (current && current !== f.priorRunId) await cancelRun(current);
  __forTest.uninstallSession(f.taskId);
  db.run(`DELETE FROM tasks WHERE id = ?`, [f.taskId]);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("RC2(a): a task-notification already on disk but untailed is adopted by sendInput's drain — the message folds into the continuation, no second run", async () => {
  const { bin } = fakeAliveTmuxBin(0);
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { runs, tasks } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  const f = await seedIdleClaudeTask("rc2a");
  try {
    appendFileSync(f.jsonlPath, notificationLine("rc2a"));
    expect(f.state.offset).toBe(0); // on disk, not tailed

    const result = await sendInput(f.priorRunId, "do you have the findings yet?");
    expect(result.delivered).toBe(true);

    const rows = runs.listForTask(f.taskId);
    const running = rows.filter((r) => r.status === "running");
    // Prior run + the adopted continuation; the message minted no run of its own.
    expect(rows.length).toBe(2);
    expect(running.length).toBe(1);
    expect(running[0]!.origin).toBe("continuation");
    expect(tasks.get(f.taskId)?.runId).toBe(running[0]!.id);
    if (result.delivered) expect(result.runId).toBe(running[0]!.id);

    // The user event landed on the continuation (the fold target).
    expect(
      runs.events(running[0]!.id).some(
        (e) => e.stream === "user" && e.data.includes("do you have the findings yet?"),
      ),
    ).toBe(true);
  } finally {
    await cleanupRc2(f);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("RC2(b): a continuation adopted DURING sendClaudeTurn's has-session await is seen — the send re-reads the task and folds instead of minting", async () => {
  // has-session takes ~600 ms, so the tailer tick below lands inside the await.
  const { bin, logPath } = fakeAliveTmuxBin(600);
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { runs, tasks } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  const f = await seedIdleClaudeTask("rc2b");
  try {
    const sending = sendInput(f.priorRunId, "any news from the review?");
    // The liveness probe is in flight (the stub logs on entry, then sleeps).
    await waitForLog(logPath, "has-session");
    // The tailer picks the notification up in the gap: continuation adopted.
    appendFileSync(f.jsonlPath, notificationLine("rc2b"));
    __forTest.flushSync(f.state);
    // The adoption writes its run row through the run's queue.
    const { __continuationOpenedForTest } = await import("./orchestrator.ts");
    await __continuationOpenedForTest(f.taskId);
    const adopted = tasks.get(f.taskId)!.runId!;
    expect(adopted).not.toBe(f.priorRunId);
    expect(runs.get(adopted)?.origin).toBe("continuation");

    const result = await sending;
    expect(result.delivered).toBe(true);

    const rows = runs.listForTask(f.taskId);
    expect(rows.length).toBe(2);
    expect(rows.filter((r) => r.status === "running").map((r) => r.id)).toEqual([adopted]);
    expect(tasks.get(f.taskId)?.runId).toBe(adopted);
    if (result.delivered) expect(result.runId).toBe(adopted);
    expect(
      runs.events(adopted).some(
        (e) => e.stream === "user" && e.data.includes("any news from the review?"),
      ),
    ).toBe(true);
  } finally {
    await cleanupRc2(f);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
  }
});

// A claude send awaits a `has-session` fork before it pastes or claims the
// task's "starting" slot. `sendInput` checked the freeze and the archive before
// that await; either can land during it, and neither may reach the pane or mint
// a run afterwards.

test.skipIf(AGETOR_WINDOWS_SKIP)("a freeze that lands during sendClaudeTurn's has-session await refuses the send — nothing is pasted, no run is minted", async () => {
  const { bin, logPath } = fakeAliveTmuxBin(600);
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { runs } = await import("./db.ts");
  const { sendInput, freezeLaunches, __resetLaunchFreezeForTest, LAUNCHES_FROZEN_REASON } = await import(
    "./orchestrator.ts"
  );
  const { __forTest } = await import("./claude-tmux.ts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  const f = await seedIdleClaudeTask("freeze-live");
  try {
    const sending = sendInput(f.priorRunId, "typed just before the quit");
    await waitForLog(logPath, "has-session");
    await freezeLaunches();

    expect(await sending).toEqual({ delivered: false, reason: LAUNCHES_FROZEN_REASON });
    expect(runs.listForTask(f.taskId)).toHaveLength(1);
    const entries = readLog(logPath);
    expect(entries.some((e) => e.argv.includes("load-buffer") || e.argv.includes("paste-buffer"))).toBe(false);
  } finally {
    __resetLaunchFreezeForTest();
    await cleanupRc2(f);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an idle-only claude send frozen during the has-session await reads busy, like sendInput's entry check", async () => {
  const { bin, logPath } = fakeAliveTmuxBin(600);
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { runs } = await import("./db.ts");
  const { sendInput, freezeLaunches, __resetLaunchFreezeForTest } = await import("./orchestrator.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const f = await seedIdleClaudeTask("freeze-idle");
  try {
    const sending = sendInput(f.priorRunId, "reminder", { onlyIfIdle: true });
    await waitForLog(logPath, "has-session");
    await freezeLaunches();

    const result = await sending;
    expect(result.delivered).toBe(false);
    if (!result.delivered) expect(result.busy).toBe(true);
    expect(runs.listForTask(f.taskId)).toHaveLength(1);
  } finally {
    __resetLaunchFreezeForTest();
    await cleanupRc2(f);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a task archived during sendClaudeTurn's has-session await gets no paste and no new run", async () => {
  const { bin, logPath } = fakeAliveTmuxBin(600);
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { db, runs } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  const f = await seedIdleClaudeTask("archive-live");
  try {
    const sending = sendInput(f.priorRunId, "typed as it was archived");
    await waitForLog(logPath, "has-session");
    // The un-archive in `sendInput` already ran; this is a later archive.
    db.run(`UPDATE tasks SET archived_at = ? WHERE id = ?`, [Date.now(), f.taskId]);

    expect(await sending).toEqual({
      delivered: false,
      reason: "task was archived before the message could be sent",
    });
    expect(runs.listForTask(f.taskId)).toHaveLength(1);
    const entries = readLog(logPath);
    expect(entries.some((e) => e.argv.includes("load-buffer") || e.argv.includes("paste-buffer"))).toBe(false);
  } finally {
    await cleanupRc2(f);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("D12: a notification landing in the mint window (sendTurn's flushSync) does not displace the freshly minted run — it stays task.runId, one in-flight run, no continuation row", async () => {
  const { bin } = fakeAliveTmuxBin(0);
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CLAUDE_DRIVER;
  delete process.env.AGETOR_CLAUDE_BIN;

  const { runs, tasks } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./claude-tmux.ts");
  const prevGap = __forTest.setBracketedEnterGapMs(0);
  const prevSettle = __forTest.setSlashCommandSettleMs(0);
  const f = await seedIdleClaudeTask("d12");
  // Nothing is on disk when the send decides "idle" (so the drain finds
  // nothing); the line lands only inside the mint window, right before
  // sendTurn's flushSync dispatches it.
  const prevHook = __forTest.setBeforeSendTurnFlush(() => {
    appendFileSync(f.jsonlPath, notificationLine("d12"));
  });
  try {
    const result = await sendInput(f.priorRunId, "checking back in");
    expect(result.delivered).toBe(true);

    const rows = runs.listForTask(f.taskId);
    const minted = rows.filter((r) => r.id !== f.priorRunId);
    // Exactly one new run — the send's own — and no continuation row.
    expect(minted.length).toBe(1);
    expect(minted[0]!.origin).not.toBe("continuation");
    expect(rows.some((r) => r.origin === "continuation")).toBe(false);
    expect(rows.filter((r) => r.status === "running").length).toBe(1);
    expect(tasks.get(f.taskId)?.runId).toBe(minted[0]!.id);
    if (result.delivered) expect(result.runId).toBe(minted[0]!.id);
  } finally {
    __forTest.setBeforeSendTurnFlush(prevHook);
    await cleanupRc2(f);
    __forTest.setBracketedEnterGapMs(prevGap);
    __forTest.setSlashCommandSettleMs(prevSettle);
  }
});
