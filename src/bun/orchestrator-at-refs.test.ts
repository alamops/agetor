// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import — mirrors
// orchestrator.test.ts's own top-of-file setup.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-at-refs-test-"));
// Drive claude through the in-process fake instead of tmux + the real CLI.
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_TMUX_BIN = "/bin/echo"; // tmux probe in agent-status passes
process.env.AGETOR_CLAUDE_ARGS = "";
// Drive gemini through its own in-process fake (see orchestrator-gemini.test.ts).
process.env.AGETOR_GEMINI_DRIVER = "fake";
process.env.AGETOR_GEMINI_BIN = "/bin/echo";
// Codex too, for the verbatim send on a second one-shot kind.
process.env.AGETOR_CODEX_DRIVER = "fake";
process.env.AGETOR_CODEX_BIN = "/bin/echo";

// Standalone helper: run git in a directory (mirrors worktree.test.ts's /
// orchestrator.test.ts's own local `git()` helper).
async function git(args: string[], cwd: string) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  await proc.exited;
}

// A real temp git repo with README.md + src/app.ts committed at HEAD. Never
// point a task at a real repo in these tests — always mkdtemp (see the
// worktree isolation warning in CLAUDE.md).
async function makeRepo(): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), "agetor-at-refs-repo-"));
  await git(["init", "-b", "main"], repo);
  await git(["config", "user.email", "test@example.com"], repo);
  await git(["config", "user.name", "test"], repo);
  writeFileSync(path.join(repo, "README.md"), "hi\n");
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src", "app.ts"), "export {};\n");
  await git(["add", "."], repo);
  await git(["commit", "-m", "init"], repo);
  return repo;
}

async function settle(ms = 400) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Poll `check` until it returns true or `timeoutMs` elapses — used by the
 *  withheld-paste test below instead of a fixed `settle` so it doesn't flake
 *  under load (mirrors orchestrator-paste-withheld.test.ts's own helper). */
async function waitFor(check: () => boolean, timeoutMs = 5000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error("waitFor: timed out waiting for condition");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// Concatenate every "user"/"stdout" event persisted for a task — both the
// echoed launch/follow-up "user" bubble (which carries whatever
// startTask/sendInput actually handed the driver) and the fake driver's own
// "fake response to: <prompt>" stdout echo carry the (expanded) prompt text,
// so checking both is belt-and-suspenders against either carrying it.
function transcriptText(events: Array<{ stream: string; data: string }>): string {
  return events.filter((e) => e.stream === "user" || e.stream === "stdout").map((e) => e.data).join("\n");
}

test.skipIf(AGETOR_WINDOWS_SKIP)("startTask (claude, worktree isolation) expands @tokens to the worktree's absolute paths; unresolvable tokens stay verbatim; task.prompt keeps the raw @tokens", async () => {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { tasks, runs, harnesses } = await import("./db.ts");
  harnesses.setEnabled("claude-code", true);

  const repo = await makeRepo();
  const rawPrompt = "look at @README.md and @src/ and @nope.txt and @github";
  const created = await createTask({
    title: "at refs worktree",
    prompt: rawPrompt,
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await settle(600); // worktree materialization (`git worktree add`) + the fake driver's ~20ms resolve

  // Unresolvable tokens are also reported back structurally, in document
  // order, deduped — not just left verbatim in the transcript text below.
  expect(started.unresolvedRefs).toEqual(["@nope.txt", "@github"]);

  const updated = tasks.get(taskId);
  expect(updated?.worktreePath).toBeTruthy();
  const wt = updated!.worktreePath!;

  const text = transcriptText(runs.eventsForTask(taskId));
  expect(text).toContain(`${wt}/README.md`);
  expect(text).toContain(`${wt}/src/`);
  // Unresolvable tokens (nonexistent file, and the `@name` extension-mention
  // syntax) are left exactly as typed — never dropped, never half-expanded.
  expect(text).toContain("@nope.txt");
  expect(text).toContain("@github");

  // The stored prompt is never mutated by expansion — only the text handed
  // to the agent is. This is what makes a re-run re-resolve against
  // whatever cwd that run gets.
  expect(updated?.prompt).toBe(rawPrompt);

  tasks.delete(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("startTask (claude, isolation none) expands @tokens to <workdir>-rooted absolute paths", async () => {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { tasks, runs } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "at refs isolation none",
    prompt: "see @README.md",
    agent: "claude-code",
    workdir: repo,
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await settle();

  // A fully-resolving prompt gets no `unresolvedRefs` key at all — omitted,
  // not an empty array, when there's nothing to report.
  expect("unresolvedRefs" in started).toBe(false);

  const updated = tasks.get(taskId);
  expect(updated?.worktreePath ?? null).toBeNull();

  const text = transcriptText(runs.eventsForTask(taskId));
  expect(text).toContain(`${repo}/README.md`);

  tasks.delete(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput (claude follow-up) expands @tokens against the task's live cwd (worktree)", async () => {
  const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
  const { tasks, runs } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "at refs followup",
    prompt: "hello",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await settle(600); // let the first turn resolve — the fake driver never registers
  // real tmux session state (see agents.ts's AGETOR_CLAUDE_DRIVER=fake branch),
  // so the follow-up below always takes sendClaudeTurn's "no live session"
  // (spawnResumedSession) path rather than the fold-while-busy paste path —
  // that path is exercised by orchestrator.test.ts's own fold-while-busy test
  // via claude-tmux.ts's `__forTest.installSession` seam, not reachable here.

  const updated = tasks.get(taskId);
  expect(updated?.worktreePath).toBeTruthy();
  const wt = updated!.worktreePath!;

  const sent = await sendInput(started.runId, "now @src/app.ts");
  expect(sent.delivered).toBe(true);
  // Fully-resolving follow-up: no `unresolvedRefs` key.
  if (sent.delivered) expect(sent.unresolvedRefs).toBeUndefined();
  await settle(300);

  const text = transcriptText(runs.eventsForTask(taskId));
  expect(text).toContain(`${wt}/src/app.ts`);

  // A follow-up with a typo reports it back, deduped, in document order.
  const sentTypo = await sendInput(started.runId, "also see @nope.md and @nope.md again");
  if (!sentTypo.delivered) throw new Error(`expected delivered:true, got ${JSON.stringify(sentTypo)}`);
  expect(sentTypo.unresolvedRefs).toEqual(["@nope.md"]);
  await settle(300);

  tasks.delete(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("startTask (gemini) rejects before any run row exists when @ expansion pushes the prompt over the argv budget, even though the raw prompt fits", async () => {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { tasks, runs, harnesses } = await import("./db.ts");
  const { expandAtReferences } = await import("./project-files.ts");
  const { GEMINI_PROMPT_ARGV_MAX_BYTES } = await import("../shared/prompt-limits.ts");
  harnesses.setEnabled("gemini", true);

  const dir = mkdtempSync(path.join(tmpdir(), "agetor-at-refs-gemini-"));
  writeFileSync(path.join(dir, "README.md"), "hi\n");

  // Repeat a short `@README.md` token enough times that the RAW prompt stays
  // comfortably under the argv budget, but the fully EXPANDED prompt (each
  // token replaced by the absolute path) blows past it — true regardless of
  // how long this machine's tmpdir path happens to be: even in the
  // pathological limit of an empty `dir`, 350 * len("/README.md") alone
  // already exceeds the 4096-byte budget.
  const count = 350;
  const rawPrompt = Array(count).fill("@README.md").join(" ");
  const rawBytes = new TextEncoder().encode(rawPrompt).length;
  expect(rawBytes).toBeLessThan(GEMINI_PROMPT_ARGV_MAX_BYTES);
  const expandedBytes = new TextEncoder().encode(expandAtReferences(rawPrompt, dir)).length;
  expect(expandedBytes).toBeGreaterThan(GEMINI_PROMPT_ARGV_MAX_BYTES);

  const created = await createTask({
    title: "at refs gemini overage",
    prompt: rawPrompt,
    agent: "gemini",
    workdir: dir,
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  expect("error" in started).toBe(true);
  if ("error" in started) {
    expect(started.error).toMatch(/byte/);
    expect(started.error).toMatch(/limit/);
  }

  // No run row was ever inserted, and the task never left its pre-start column.
  expect(runs.listForTask(taskId).length).toBe(0);
  const after = tasks.get(taskId);
  expect(after?.column).not.toBe("running");
  expect(after?.runId ?? null).toBeNull();

  tasks.delete(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput (gemini follow-up) rejects a message that only exceeds the argv budget after @ expansion, even though the raw follow-up fits (R5)", async () => {
  const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
  const { tasks, runs, harnesses } = await import("./db.ts");
  const { expandAtReferences } = await import("./project-files.ts");
  const { GEMINI_PROMPT_ARGV_MAX_BYTES } = await import("../shared/prompt-limits.ts");
  harnesses.setEnabled("gemini", true);

  const dir = mkdtempSync(path.join(tmpdir(), "agetor-at-refs-gemini-followup-"));
  writeFileSync(path.join(dir, "README.md"), "hi\n");

  const created = await createTask({
    title: "at refs gemini followup overage",
    prompt: "hello",
    agent: "gemini",
    workdir: dir,
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await settle(500); // let the fake gemini driver's first turn resolve

  // Same shape as the startTask overage test above: the raw follow-up fits
  // gemini's argv budget, but each `@README.md` token expands to an absolute
  // path, and enough of them together blow past it.
  const count = 350;
  const rawLine = Array(count).fill("@README.md").join(" ");
  const rawBytes = new TextEncoder().encode(rawLine).length;
  expect(rawBytes).toBeLessThan(GEMINI_PROMPT_ARGV_MAX_BYTES);
  const expandedBytes = new TextEncoder().encode(expandAtReferences(rawLine, dir)).length;
  expect(expandedBytes).toBeGreaterThan(GEMINI_PROMPT_ARGV_MAX_BYTES);

  const sent = await sendInput(started.runId, rawLine);
  expect(sent.delivered).toBe(false);
  if (!sent.delivered) {
    expect(sent.reason).toMatch(/byte/);
    expect(sent.reason).toMatch(/limit/);
  }

  // The guard fires before `sendGeminiTurn` is ever called — no follow-up run
  // was spawned or queued for the rejected message.
  expect(runs.listForTask(taskId).length).toBe(1);

  tasks.delete(taskId);
});

/* `sendInput`'s `verbatim` option: the pipeline runner's helper results carry
 * agent-written text, so no `@` token in them may be resolved, on any path. */

/** An `@path` that would expand: the repo holds README.md. */
const VERBATIM_MESSAGE = "Helper results.\n\nsee @README.md and @src/app.ts\n@README.md";

if (!AGETOR_WINDOWS_SKIP) test.each(["claude-code", "codex", "gemini"] as const)(
  "sendInput verbatim (%s) delivers the text byte for byte, with every @path unexpanded",
  async (agent) => {
    const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
    const { tasks, runs, harnesses } = await import("./db.ts");
    const { snapshotHarnessState } = await import("./test-harness-state.ts");
    const restoreHarnesses = snapshotHarnessState();
    harnesses.setEnabled("codex", true);
    harnesses.setEnabled("gemini", true);

    const repo = await makeRepo();
    const created = await createTask({ title: "verbatim", prompt: "hello", agent, workdir: repo, isolation: "none" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await waitFor(() => tasks.get(taskId)?.column !== "running");

    const sent = await sendInput(started.runId, VERBATIM_MESSAGE, { verbatim: true });
    if (!sent.delivered) throw new Error(sent.reason);
    expect(sent.unresolvedRefs).toBeUndefined();
    await waitFor(() => tasks.get(taskId)?.column !== "running");

    const users = runs.eventsForTask(taskId).filter((e) => e.stream === "user" && e.runId === sent.runId);
    expect(users.map((e) => e.data)).toEqual([VERBATIM_MESSAGE]);
    // What the driver was handed, as the fake echoes it.
    expect(transcriptText(runs.eventsForTask(taskId))).not.toContain(`${repo}/README.md`);

    tasks.delete(taskId);
    restoreHarnesses();
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput verbatim is idle-only: a live turn refuses it with nothing queued or written", async () => {
  const { createTask, startTask, sendInput, __testing } = await import("./orchestrator.ts");
  const { tasks, runs, harnesses } = await import("./db.ts");
  harnesses.setEnabled("gemini", true);

  const repo = await makeRepo();
  const created = await createTask({ title: "verbatim busy", prompt: "hello", agent: "gemini", workdir: repo, isolation: "none" });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await waitFor(() => tasks.get(taskId)?.column !== "running");

  __testing.registerActiveRunForTest(started.runId, taskId);
  try {
    // No `onlyIfIdle`: `verbatim` alone must keep it out of the turn queue.
    const sent = await sendInput(started.runId, VERBATIM_MESSAGE, { verbatim: true });
    expect(sent).toMatchObject({ delivered: false, busy: true });
    expect(runs.listForTask(taskId)).toHaveLength(1);
    expect(runs.eventsForTask(taskId).some((e) => e.data.includes("Helper results."))).toBe(false);
  } finally {
    __testing.dropActiveRunForTest(started.runId);
    tasks.delete(taskId);
  }
});

if (!AGETOR_WINDOWS_SKIP) test.each(["swap-window", "switch-now"] as const)(
  "sendInput verbatim is refused, not held, under the %s hold an ordinary send waits in",
  async (mark) => {
    const { createTask, startTask, sendInput, __testing } = await import("./orchestrator.ts");
    const { tasks, harnesses } = await import("./db.ts");
    harnesses.setEnabled("gemini", true);

    const repo = await makeRepo();
    const created = await createTask({ title: "verbatim held", prompt: "hello", agent: "gemini", workdir: repo, isolation: "none" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await waitFor(() => tasks.get(taskId)?.column !== "running");

    const release = __testing.holdSendsForTest(taskId, mark);
    let held: Array<{ text: string }> = [];
    try {
      expect(await sendInput(started.runId, "typed", { onlyIfIdle: false })).toMatchObject({ delivered: true });
      expect(await sendInput(started.runId, VERBATIM_MESSAGE, { verbatim: true })).toMatchObject({ delivered: false, busy: true });
    } finally {
      held = await release();
      tasks.delete(taskId);
    }
    expect(held.map((h) => h.text)).toEqual(["typed"]);
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)("only the pipeline runner sets `verbatim`: no route, client or CLI can", () => {
  const src = path.join(import.meta.dir, "..");
  const setters = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: src })]
    .filter((f) => !/\.test\.tsx?$/.test(f))
    .filter((f) => /\bverbatim\s*:\s*true\b|\.verbatim\b/.test(readFileSync(path.join(src, f), "utf8")))
    .sort();
  expect(setters).toEqual(["bun/orchestrator.ts", "bun/pipeline-runner.ts"]);
});
