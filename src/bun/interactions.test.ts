import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import. `beforeAll`
// would run AFTER any sibling test that already imported db.ts in this
// process, falling back to ~/.agetor and polluting the user's real db.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-int-"));

// The broadcasters are single process-wide callbacks that orchestrator.ts
// installs once at load. Tests below override them to capture raw broadcasts,
// so snapshot whatever is installed before each test and put it back after —
// a leaked override would silently detach the global `interaction` events for
// every later test file in the same process (it once hid exactly that bug).
type Broadcasters = {
  broadcast: Parameters<typeof import("./interactions.ts").setBroadcaster>[0];
  resolved: Parameters<typeof import("./interactions.ts").setResolvedBroadcaster>[0];
};
let installedBroadcasters: Broadcasters | null = null;

beforeEach(async () => {
  const { __testing, setBroadcaster, setResolvedBroadcaster } = await import("./interactions.ts");
  __testing.reset();
  // A setter returns the fn it replaced; re-install it straight away.
  const broadcast = setBroadcaster(() => {});
  setBroadcaster(broadcast);
  const resolved = setResolvedBroadcaster(() => {});
  setResolvedBroadcaster(resolved);
  installedBroadcasters = { broadcast, resolved };
});

afterEach(async () => {
  if (!installedBroadcasters) return;
  const { setBroadcaster, setResolvedBroadcaster } = await import("./interactions.ts");
  setBroadcaster(installedBroadcasters.broadcast);
  setResolvedBroadcaster(installedBroadcasters.resolved);
  installedBroadcasters = null;
});

/** Insert a Task row pointing at a fresh temp directory so the
 *  pendingInteractionCount surfacing path has a real row to read. Returns
 *  the resolved cwd for assertions. */
async function makeTaskWithCwd(id: string): Promise<string> {
  const cwd = mkdtempSync(path.join(tmpdir(), `agetor-int-task-${id}-`));
  const { tasks } = await import("./db.ts");
  tasks.insert({
    id,
    title: id,
    prompt: "",
    column: "backlog",
    agent: "claude-code",
    workdir: cwd,
    isolation: "none",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: "opus-4.7",
    effort: null,
    speed: "off", maxMode: false, opencodeServer: "shared",
    references: [],    backlog: [], plans: [], draft: null,
    runId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
  });
  return cwd;
}

/** Convenience wrapper so the generic-machinery tests below read cleanly —
 *  registers a tmux_prompt with a single Yes choice. */
async function makePrompt(taskId: string, runId: string, fingerprint: string) {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  return registerTmuxPrompt({
    taskId, runId,
    paneText: "?", choices: [{ key: "1", label: "Yes" }], fingerprint,
  });
}

test("cancelPendingForTask resolves every pending interaction with the sentinel", async () => {
  const { cancelPendingForTask, __testing } = await import("./interactions.ts");
  const p = await makePrompt("tCancel", "r1", "fp-cancel");
  expect(__testing.tmuxPromptsSize()).toBe(1);

  cancelPendingForTask("tCancel", "bye");
  await expect(p.answer).resolves.toEqual({ key: "__cancelled__" });
  expect(__testing.tmuxPromptsSize()).toBe(0);
});

test("cancelPendingForTask leaves other tasks' interactions untouched", async () => {
  const { cancelPendingForTask, answerTmuxPrompt } = await import("./interactions.ts");
  const keep = await makePrompt("tA", "r1", "fp-keep");
  const drop = await makePrompt("tB", "r1", "fp-drop");
  cancelPendingForTask("tB", "stop");
  await expect(drop.answer).resolves.toEqual({ key: "__cancelled__" });
  // 'keep' still pending → answerable:
  expect(answerTmuxPrompt(keep.id, { key: "1" })).toBe(true);
  await expect(keep.answer).resolves.toEqual({ key: "1" });
});

test("listPendingForTask returns interactions in createdAt order", async () => {
  const { listPendingForTask } = await import("./interactions.ts");
  const q1 = await makePrompt("tList", "r1", "fp-1");
  await new Promise((r) => setTimeout(r, 5));
  const q2 = await makePrompt("tList", "r1", "fp-2");
  const pending = listPendingForTask("tList");
  expect(pending.map((p) => p.id)).toEqual([q1.id, q2.id]);
});

test("setBroadcaster receives newly registered interactions", async () => {
  const { setBroadcaster, registerScrapedAskQuestions } = await import("./interactions.ts");
  const seen: string[] = [];
  setBroadcaster((req) => {
    if (req.kind === "ask_questions") seen.push(`ask_questions:${req.questions.length}`);
    else if (req.kind === "tmux_prompt") seen.push(`tmux_prompt`);
  });
  registerScrapedAskQuestions({
    taskId: "tBroad", runId: "r1",
    questions: [{ question: "Which?", options: [{ label: "A" }] }],
    fingerprint: "fp-broad",
  });
  expect(seen.length).toBe(1);
  expect(seen[0]).toBe("ask_questions:1");
});

/* ── AskUserQuestion scraper-sourced ────────────────────────────────── */

test("registerScrapedAskQuestions broadcasts a scraper-sourced card and lists it as pending", async () => {
  const { registerScrapedAskQuestions, listPendingForTask, countPendingForTask, setBroadcaster } =
    await import("./interactions.ts");
  const seen: string[] = [];
  setBroadcaster((req) => seen.push(req.kind));
  const req = registerScrapedAskQuestions({
    taskId: "tS",
    runId: "rS",
    questions: [{ question: "Pick", options: [{ label: "A" }, { label: "B" }] }],
    fingerprint: "fp-1",
  });
  expect(req.source).toBe("scraper");
  expect(req.fingerprint).toBe("fp-1");
  expect(seen).toEqual(["ask_questions"]);
  expect(countPendingForTask("tS")).toBe(1);
  expect(listPendingForTask("tS").map((r) => r.id)).toContain(req.id);
});

test("getAskQuestionsById returns the request with its questions + source", async () => {
  const { registerScrapedAskQuestions, getAskQuestionsById } = await import("./interactions.ts");
  const req = registerScrapedAskQuestions({
    taskId: "tS2",
    runId: "rS2",
    questions: [{ question: "Pick", multiSelect: true, options: [{ label: "A" }] }],
    fingerprint: "fp-2",
  });
  const got = getAskQuestionsById(req.id);
  expect(got?.source).toBe("scraper");
  expect(got?.questions[0]!.question).toBe("Pick");
  expect(getAskQuestionsById("missing")).toBeNull();
});

test("findScrapedAskQuestionsByFingerprint locates the pending card (scraper dedup gate)", async () => {
  const { registerScrapedAskQuestions, findScrapedAskQuestionsByFingerprint } =
    await import("./interactions.ts");
  const req = registerScrapedAskQuestions({
    taskId: "tS3", runId: "rS3",
    questions: [{ question: "Q", options: [{ label: "A" }] }],
    fingerprint: "fp-3",
  });
  expect(findScrapedAskQuestionsByFingerprint("tS3", "fp-3")?.id).toBe(req.id);
  expect(findScrapedAskQuestionsByFingerprint("tS3", "other")).toBeNull();
  expect(findScrapedAskQuestionsByFingerprint("otherTask", "fp-3")).toBeNull();
});

test("activeAskQuestionsForTask powers the registration gate (don't double-register)", async () => {
  const { registerScrapedAskQuestions, activeAskQuestionsForTask } = await import("./interactions.ts");
  expect(activeAskQuestionsForTask("tS4")).toHaveLength(0);
  registerScrapedAskQuestions({
    taskId: "tS4", runId: "rS4",
    questions: [{ question: "Q", options: [{ label: "A" }] }],
    fingerprint: "fp-4",
  });
  expect(activeAskQuestionsForTask("tS4")).toHaveLength(1);
  // A different task's cards never leak into the gate.
  expect(activeAskQuestionsForTask("tS4-other")).toHaveLength(0);
});

test("resolveScrapedAskQuestions removes the card and broadcasts the resolution", async () => {
  const { registerScrapedAskQuestions, resolveScrapedAskQuestions, countPendingForTask, setResolvedBroadcaster } =
    await import("./interactions.ts");
  const resolved: string[] = [];
  setResolvedBroadcaster((r) => resolved.push(r.id));
  const req = registerScrapedAskQuestions({
    taskId: "tS5", runId: "rS5",
    questions: [{ question: "Q", options: [{ label: "A" }] }],
    fingerprint: "fp-5",
  });
  expect(resolveScrapedAskQuestions(req.id)).toBe(true);
  expect(countPendingForTask("tS5")).toBe(0);
  expect(resolved).toEqual([req.id]);
  // Idempotent: a second resolve is a no-op.
  expect(resolveScrapedAskQuestions(req.id)).toBe(false);
});

test("cancelPendingForTask also clears a scraper-sourced card (uniform teardown)", async () => {
  const { registerScrapedAskQuestions, cancelPendingForTask, countPendingForTask } =
    await import("./interactions.ts");
  registerScrapedAskQuestions({
    taskId: "tS6", runId: "rS6",
    questions: [{ question: "Q", options: [{ label: "A" }] }],
    fingerprint: "fp-6",
  });
  expect(countPendingForTask("tS6")).toBe(1);
  cancelPendingForTask("tS6", "cancelled");
  expect(countPendingForTask("tS6")).toBe(0);
});

test("cancelPendingForTask resolves ask_questions entries", async () => {
  const { registerScrapedAskQuestions, cancelPendingForTask, countPendingForTask } =
    await import("./interactions.ts");
  registerScrapedAskQuestions({
    taskId: "tC", runId: "rC",
    questions: [{ question: "?", options: [{ label: "A" }] }],
    fingerprint: "fp-c",
  });
  expect(countPendingForTask("tC")).toBe(1);
  cancelPendingForTask("tC", "cancelled by user");
  expect(countPendingForTask("tC")).toBe(0);
});

test("tasks.get / tasks.list expose pendingInteractionCount reflecting open interactions", async () => {
  await makeTaskWithCwd("tCount");
  const { tasks } = await import("./db.ts");
  const {
    registerScrapedAskQuestions, registerTmuxPrompt, answerTmuxPrompt,
  } = await import("./interactions.ts");

  // No interactions yet → 0.
  expect(tasks.get("tCount")!.pendingInteractionCount).toBe(0);

  // One of each remaining kind from the in-memory maps; counter reflects all.
  registerScrapedAskQuestions({
    taskId: "tCount", runId: "r1",
    questions: [{ question: "?", options: [{ label: "A" }] }],
    fingerprint: "fp-tCount",
  });
  const t = registerTmuxPrompt({
    taskId: "tCount", runId: "r1",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: "fp-count",
  });
  expect(tasks.get("tCount")!.pendingInteractionCount).toBe(2);
  // And the same count surfaces via tasks.list (the kanban's polling path).
  const fromList = tasks.list().find((t) => t.id === "tCount");
  expect(fromList?.pendingInteractionCount).toBe(2);

  // Answering removes the entry from its map and decrements the count.
  answerTmuxPrompt(t.id, { key: "1" });
  await t.answer;
  expect(tasks.get("tCount")!.pendingInteractionCount).toBe(1);

  // Counter is scoped to the task: a sibling task with no interactions reads 0.
  await makeTaskWithCwd("tCountSibling");
  expect(tasks.get("tCountSibling")!.pendingInteractionCount).toBe(0);
});

test("registerTmuxPrompt + answerTmuxPrompt round-trips a key", async () => {
  const { registerTmuxPrompt, answerTmuxPrompt, __testing } = await import("./interactions.ts");
  expect(__testing.tmuxPromptsSize()).toBe(0);
  const { id, answer } = registerTmuxPrompt({
    taskId: "tT", runId: "rT",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: "abc123",
  });
  expect(__testing.tmuxPromptsSize()).toBe(1);
  expect(answerTmuxPrompt(id, { key: "1" })).toBe(true);
  await expect(answer).resolves.toEqual({ key: "1" });
  expect(__testing.tmuxPromptsSize()).toBe(0);
});

test("findTmuxPromptByFingerprint hits only the same task + fingerprint", async () => {
  const { registerTmuxPrompt, findTmuxPromptByFingerprint } = await import("./interactions.ts");
  registerTmuxPrompt({
    taskId: "tA", runId: "r1",
    paneText: "x", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-A",
  });
  registerTmuxPrompt({
    taskId: "tB", runId: "r1",
    paneText: "x", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-B",
  });
  expect(findTmuxPromptByFingerprint("tA", "fp-A")?.fingerprint).toBe("fp-A");
  expect(findTmuxPromptByFingerprint("tA", "fp-B")).toBeNull();   // wrong task
  expect(findTmuxPromptByFingerprint("tB", "fp-A")).toBeNull();   // wrong fp
});

test("listPendingForTask returns tmux_prompt entries alongside other kinds", async () => {
  const { registerScrapedAskQuestions, registerTmuxPrompt, listPendingForTask } = await import("./interactions.ts");
  registerScrapedAskQuestions({
    taskId: "tM", runId: "rM",
    questions: [{ question: "?", options: [{ label: "A" }] }],
    fingerprint: "fp-ask",
  });
  registerTmuxPrompt({
    taskId: "tM", runId: "rM",
    paneText: "?", choices: [{ key: "1", label: "Y" }], fingerprint: "fp",
  });
  const kinds = listPendingForTask("tM").map((r) => r.kind).sort();
  expect(kinds).toEqual(["ask_questions", "tmux_prompt"]);
});

test("cancelPendingForTask resolves tmux_prompt entries with the sentinel", async () => {
  const { registerTmuxPrompt, cancelPendingForTask } = await import("./interactions.ts");
  const { answer } = registerTmuxPrompt({
    taskId: "tX", runId: "rX",
    paneText: "x", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-X",
  });
  cancelPendingForTask("tX", "task deleted");
  await expect(answer).resolves.toEqual({ key: "__cancelled__" });
});

test("registerTmuxPrompt rejects reserved sentinel keys", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  expect(() => registerTmuxPrompt({
    taskId: "t-sentinel", runId: "r1",
    paneText: "?",
    choices: [{ key: "__external__", label: "External" }],
    fingerprint: "fp-sentinel",
  })).toThrow(/reserved/);
});

/* ── Unparsable fallback tmux_prompt (unparsable:true, choices:[]) ────── */

test("registerTmuxPrompt with unparsable:true + choices:[] creates a request carrying both, broadcast + listPendingForTask included, and it survives JSON serialization", async () => {
  const { registerTmuxPrompt, listPendingForTask, setBroadcaster } = await import("./interactions.ts");
  const broadcasted: unknown[] = [];
  setBroadcaster((req) => broadcasted.push(req));

  const { req } = registerTmuxPrompt({
    taskId: "tUnparsable", runId: "rU",
    paneText: "Set up auto mode for your environment?\n...\nEsc to cancel",
    choices: [],
    fingerprint: "fp-unparsable",
    unparsable: true,
  });

  expect(req.unparsable).toBe(true);
  expect(req.choices).toEqual([]);

  // Broadcast payload carries the flag.
  expect(broadcasted).toHaveLength(1);
  expect((broadcasted[0] as { unparsable?: boolean }).unparsable).toBe(true);

  // listPendingForTask (the SSE-replay / snapshot path) carries it too.
  const pending = listPendingForTask("tUnparsable");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { unparsable?: boolean }).unparsable).toBe(true);
  expect((pending[0] as { choices: unknown[] }).choices).toEqual([]);

  // Must survive JSON round-tripping the way the SSE path serializes events.
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect(roundTripped.unparsable).toBe(true);
  expect(roundTripped.choices).toEqual([]);
});

test("registerTmuxPrompt without the unparsable flag leaves it undefined (back-compat)", async () => {
  const { registerTmuxPrompt, listPendingForTask } = await import("./interactions.ts");
  const { req } = registerTmuxPrompt({
    taskId: "tNormal", runId: "rN",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: "fp-normal",
  });

  expect(req.unparsable).toBeUndefined();

  const pending = listPendingForTask("tNormal");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { unparsable?: boolean }).unparsable).toBeUndefined();

  // Round-tripping through JSON must not invent the key (JSON.stringify
  // drops `undefined` properties, matching how the SSE payload would look).
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect("unparsable" in roundTripped).toBe(false);
});

/* ── hideKeys (issue #298): display-only, threaded for unnumbered menus ── */

test("registerTmuxPrompt with hideKeys:true creates a request carrying the flag, broadcast + listPendingForTask included, and it survives JSON serialization", async () => {
  const { registerTmuxPrompt, listPendingForTask, setBroadcaster } = await import("./interactions.ts");
  const broadcasted: unknown[] = [];
  setBroadcaster((req) => broadcasted.push(req));

  const { req } = registerTmuxPrompt({
    taskId: "tHideKeys", runId: "rH",
    paneText: "❯ No, keep browser tools off\n  Yes, use my browser\n\nEnter to confirm · Esc to keep browser tools off",
    choices: [{ key: "1", label: "No, keep browser tools off" }, { key: "2", label: "Yes, use my browser" }],
    fingerprint: "fp-hide-keys",
    hideKeys: true,
  });

  expect(req.hideKeys).toBe(true);
  // The keys themselves are untouched — the answer route validates them and
  // `dismissTmuxPrompt` navigates by arrow keys, never by typing them.
  expect(req.choices.map((c) => c.key)).toEqual(["1", "2"]);

  // Broadcast payload carries the flag.
  expect(broadcasted).toHaveLength(1);
  expect((broadcasted[0] as { hideKeys?: boolean }).hideKeys).toBe(true);

  // listPendingForTask (the SSE-replay / snapshot path) carries it too.
  const pending = listPendingForTask("tHideKeys");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { hideKeys?: boolean }).hideKeys).toBe(true);

  // Must survive JSON round-tripping the way the SSE path serializes events.
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect(roundTripped.hideKeys).toBe(true);
  expect(roundTripped.choices.map((c: { key: string }) => c.key)).toEqual(["1", "2"]);
});

test("registerTmuxPrompt without hideKeys leaves it undefined (numbered/yes-no/slider prompts keep their visible keys)", async () => {
  const { registerTmuxPrompt, listPendingForTask } = await import("./interactions.ts");
  const { req } = registerTmuxPrompt({
    taskId: "tNoHideKeys", runId: "rNH",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: "fp-no-hide-keys",
  });

  expect(req.hideKeys).toBeUndefined();
  const pending = listPendingForTask("tNoHideKeys");
  expect((pending[0] as { hideKeys?: boolean }).hideKeys).toBeUndefined();

  // Round-tripping through JSON must not invent the key.
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect("hideKeys" in roundTripped).toBe(false);
});

test("an unparsable prompt resolves via the __external__ sentinel (scrapeOnce sweep path), leaves the pending list, and fans out a resolved event", async () => {
  const { registerTmuxPrompt, answerTmuxPrompt, listPendingForTask, setResolvedBroadcaster } =
    await import("./interactions.ts");
  const resolved: Array<{ id: string; kind: string }> = [];
  setResolvedBroadcaster((r) => resolved.push({ id: r.id, kind: r.kind }));

  const { id, req, answer } = registerTmuxPrompt({
    taskId: "tExternal", runId: "rE",
    paneText: "Set up auto mode for your environment?",
    choices: [],
    fingerprint: "fp-external",
    unparsable: true,
  });
  expect(listPendingForTask("tExternal")).toHaveLength(1);

  // The scraper sweep resolves a fallback card the same way it resolves any
  // other tmux_prompt whose fingerprint no longer matches the live pane.
  expect(answerTmuxPrompt(id, { key: "__external__" })).toBe(true);
  await expect(answer).resolves.toEqual({ key: "__external__" });

  expect(listPendingForTask("tExternal")).toHaveLength(0);
  expect(resolved).toEqual([{ id: req.id, kind: "tmux_prompt" }]);
});

test("empty choices array passes the reserved-key validation (no choices to reject)", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  expect(() => registerTmuxPrompt({
    taskId: "t-empty-choices", runId: "r1",
    paneText: "?",
    choices: [],
    fingerprint: "fp-empty-choices",
    unparsable: true,
  })).not.toThrow();
});

test("answer* paths emit on the resolved broadcaster", async () => {
  const {
    setResolvedBroadcaster,
    registerScrapedAskQuestions, resolveScrapedAskQuestions,
    registerTmuxPrompt, answerTmuxPrompt,
    cancelPendingForTask,
  } = await import("./interactions.ts");
  const seen: Array<{ id: string; kind: string }> = [];
  setResolvedBroadcaster((r) => { seen.push({ id: r.id, kind: r.kind }); });

  const q = registerScrapedAskQuestions({
    taskId: "tR", runId: "rR",
    questions: [{ question: "?", options: [{ label: "A" }] }],
    fingerprint: "fp-rq",
  });
  resolveScrapedAskQuestions(q.id);

  const t = registerTmuxPrompt({
    taskId: "tR", runId: "rR",
    paneText: "x", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-r",
  });
  answerTmuxPrompt(t.id, { key: "1" });
  await t.answer;

  // cancellation path should fan out too
  const t2 = registerTmuxPrompt({
    taskId: "tR", runId: "rR",
    paneText: "x", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-r2",
  });
  cancelPendingForTask("tR", "test");
  await t2.answer;

  // Expect three resolution emissions in order.
  expect(seen.map((s) => s.kind)).toEqual(["ask_questions", "tmux_prompt", "tmux_prompt"]);
  expect(seen.map((s) => s.id)).toEqual([q.id, t.id, t2.id]);
});
/* ── fx ACP session/request_permission (real in-process awaiter) ─────── */

/** Convenience wrapper mirroring `makePrompt` above — registers an
 *  fx_permission with two options, the shape `respondPermissionRequest`
 *  (fx-acp.ts) actually sends. */
async function makeFxPermission(taskId: string, runId: string) {
  const { registerFxPermission } = await import("./interactions.ts");
  return registerFxPermission({
    taskId, runId,
    toolCall: { toolCallId: "tc-1", title: "Run something", kind: "execute" },
    options: [
      { optionId: "allow-once", name: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", name: "reject-once", kind: "reject_once" },
    ],
    mode: "ask",
  });
}

test("registerFxPermission + answerFxPermission round-trips an optionId, and the card leaves the pending list", async () => {
  const { listPendingForTask, answerFxPermission, __testing } = await import("./interactions.ts");
  expect(__testing.fxPermissionsSize()).toBe(0);

  const { id, req, answer } = await makeFxPermission("tFx", "rFx");
  expect(__testing.fxPermissionsSize()).toBe(1);
  expect(req.kind).toBe("fx_permission");
  expect(req.taskId).toBe("tFx");
  expect(listPendingForTask("tFx").map((r) => r.id)).toEqual([id]);

  expect(answerFxPermission(id, { optionId: "allow-once" })).toBe(true);
  await expect(answer).resolves.toEqual({ optionId: "allow-once" });

  expect(__testing.fxPermissionsSize()).toBe(0);
  expect(listPendingForTask("tFx")).toHaveLength(0);
});

test("answerFxPermission is idempotent: a second answer for the same id returns false", async () => {
  const { answerFxPermission } = await import("./interactions.ts");
  const { id, answer } = await makeFxPermission("tFxTwice", "rFx");

  expect(answerFxPermission(id, { optionId: "allow-once" })).toBe(true);
  await expect(answer).resolves.toEqual({ optionId: "allow-once" });

  // A second (racing) resolution attempt for the same id — e.g. the
  // driver's own cancel/teardown sweep landing after the user already
  // answered — must be a safe no-op, not a double-resolve.
  expect(answerFxPermission(id, { cancelled: true })).toBe(false);
});

test("findFxPermissionById returns the pending request, then null once answered", async () => {
  const { findFxPermissionById, answerFxPermission } = await import("./interactions.ts");
  const { id } = await makeFxPermission("tFxFind", "rFx");

  expect(findFxPermissionById(id)?.taskId).toBe("tFxFind");
  expect(findFxPermissionById("missing-id")).toBeNull();

  answerFxPermission(id, { optionId: "reject-once" });
  expect(findFxPermissionById(id)).toBeNull();
});

test("cancelPendingForTask resolves a pending fx_permission with {cancelled: true} and removes it", async () => {
  const { cancelPendingForTask, __testing } = await import("./interactions.ts");
  const { answer } = await makeFxPermission("tFxCancel", "rFx");
  expect(__testing.fxPermissionsSize()).toBe(1);

  cancelPendingForTask("tFxCancel", "stop");
  await expect(answer).resolves.toEqual({ cancelled: true });
  expect(__testing.fxPermissionsSize()).toBe(0);
});

test("cancelPendingForTask leaves other tasks' fx_permission cards untouched", async () => {
  const { cancelPendingForTask, answerFxPermission } = await import("./interactions.ts");
  const keep = await makeFxPermission("tFxA", "rFx");
  const drop = await makeFxPermission("tFxB", "rFx");

  cancelPendingForTask("tFxB", "stop");
  await expect(drop.answer).resolves.toEqual({ cancelled: true });

  // 'keep' still pending → answerable:
  expect(answerFxPermission(keep.id, { optionId: "allow-once" })).toBe(true);
  await expect(keep.answer).resolves.toEqual({ optionId: "allow-once" });
});

test("registerFxPermission broadcasts the card, and answering it fires the resolved broadcaster", async () => {
  const { setBroadcaster, setResolvedBroadcaster, answerFxPermission } = await import("./interactions.ts");
  const broadcasted: string[] = [];
  const resolved: Array<{ id: string; kind: string }> = [];
  setBroadcaster((req) => broadcasted.push(req.kind));
  setResolvedBroadcaster((r) => resolved.push({ id: r.id, kind: r.kind }));

  const { id } = await makeFxPermission("tFxBroadcast", "rFx");
  expect(broadcasted).toEqual(["fx_permission"]);
  expect(resolved).toEqual([]);

  answerFxPermission(id, { optionId: "allow-once" });
  expect(resolved).toEqual([{ id, kind: "fx_permission" }]);
});

test("listPendingForTask returns fx_permission entries alongside the other kinds, in createdAt order", async () => {
  const { registerScrapedAskQuestions, registerTmuxPrompt, listPendingForTask } = await import("./interactions.ts");
  registerScrapedAskQuestions({
    taskId: "tFxMixed", runId: "rM",
    questions: [{ question: "?", options: [{ label: "A" }] }],
    fingerprint: "fp-fx-mixed-ask",
  });
  registerTmuxPrompt({
    taskId: "tFxMixed", runId: "rM",
    paneText: "?", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-fx-mixed-tmux",
  });
  await makeFxPermission("tFxMixed", "rM");

  const kinds = listPendingForTask("tFxMixed").map((r) => r.kind).sort();
  expect(kinds).toEqual(["ask_questions", "fx_permission", "tmux_prompt"]);
});

/* ── Broadcast-throw rollback ──────────────────────────────────────────
 *
 * Every register* function wraps its `broadcast(req)` call in try/catch:
 * a throwing listener (the orchestrator's SSE fan-out has no per-listener
 * try/catch of its own) must not strand a phantom pending entry the UI can
 * never see or dismiss. The rollback removes the entry from its map AND
 * fires the resolved-broadcast (so any UI that DID see the request before
 * the listener threw learns it's gone too) before rethrowing the original
 * error to the caller. Covered here for the real in-process awaiter
 * (`fx_permission`) and one sibling kind (`tmux_prompt`) — `ask_questions`
 * shares the identical rollback shape (see `registerScrapedAskQuestions` in
 * interactions.ts) and is not re-covered per kind here.
 * ────────────────────────────────────────────────────────────────────── */

test("registerFxPermission rolls back when the broadcaster throws: the entry never lands in the registry, and the resolved-broadcast still fires", async () => {
  const { setBroadcaster, setResolvedBroadcaster, listPendingForTask, __testing } = await import("./interactions.ts");
  const resolved: Array<{ id: string; taskId: string; kind: string }> = [];
  setResolvedBroadcaster((r) => resolved.push({ id: r.id, taskId: r.taskId, kind: r.kind }));
  setBroadcaster(() => {
    throw new Error("boom");
  });

  let thrown: unknown;
  try {
    await makeFxPermission("tFxThrow", "rFx");
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe("boom");

  // Rolled back: never registered, so nothing is pending and nothing is
  // answerable.
  expect(__testing.fxPermissionsSize()).toBe(0);
  expect(listPendingForTask("tFxThrow")).toHaveLength(0);

  // The resolved-broadcast still fired for the doomed entry, so a UI that
  // rendered the card from an earlier (successful) listener in the same
  // fan-out learns to drop it.
  expect(resolved).toHaveLength(1);
  expect(resolved[0]).toEqual({ id: resolved[0]!.id, taskId: "tFxThrow", kind: "fx_permission" });
});

test("registerTmuxPrompt rolls back the same way when the broadcaster throws (sibling kind)", async () => {
  const { setBroadcaster, setResolvedBroadcaster, registerTmuxPrompt, listPendingForTask, __testing } =
    await import("./interactions.ts");
  const resolved: Array<{ id: string; taskId: string; kind: string }> = [];
  setResolvedBroadcaster((r) => resolved.push({ id: r.id, taskId: r.taskId, kind: r.kind }));
  setBroadcaster(() => {
    throw new Error("kaboom");
  });

  let thrown: unknown;
  try {
    registerTmuxPrompt({
      taskId: "tTmuxThrow", runId: "r1",
      paneText: "?", choices: [{ key: "1", label: "Yes" }], fingerprint: "fp-throw",
    });
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe("kaboom");

  expect(__testing.tmuxPromptsSize()).toBe(0);
  expect(listPendingForTask("tTmuxThrow")).toHaveLength(0);

  expect(resolved).toHaveLength(1);
  expect(resolved[0]).toEqual({ id: resolved[0]!.id, taskId: "tTmuxThrow", kind: "tmux_prompt" });
});

/* ── nav passthrough (claude 2.1.245 /effort slider) ──────────────────── */

test("registerTmuxPrompt with nav:\"horizontal\" carries it through req, broadcast, and listPendingForTask, and it survives JSON serialization", async () => {
  const { registerTmuxPrompt, listPendingForTask, answerTmuxPrompt, setBroadcaster } =
    await import("./interactions.ts");
  const broadcasted: unknown[] = [];
  setBroadcaster((req) => broadcasted.push(req));

  const { id, req, answer } = registerTmuxPrompt({
    taskId: "tNavHorizontal", runId: "rNH",
    paneText: "←/→ to adjust · Enter to confirm",
    choices: [{ key: "1", label: "low" }, { key: "2", label: "high" }],
    cursorIndex: 1,
    nav: "horizontal",
    fingerprint: "fp-nav-horizontal",
  });

  expect(req.nav).toBe("horizontal");

  // Broadcast payload carries the flag.
  expect(broadcasted).toHaveLength(1);
  expect((broadcasted[0] as { nav?: string }).nav).toBe("horizontal");

  // listPendingForTask (the SSE-replay / snapshot path) carries it too.
  const pending = listPendingForTask("tNavHorizontal");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { nav?: string }).nav).toBe("horizontal");

  // Must survive JSON round-tripping the way the SSE path serializes events.
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect(roundTripped.nav).toBe("horizontal");

  answerTmuxPrompt(id, { key: "2" });
  await answer;
});

test("registerTmuxPrompt without nav leaves it undefined (back-compat; dismissal path treats undefined as vertical)", async () => {
  const { registerTmuxPrompt, listPendingForTask, answerTmuxPrompt } =
    await import("./interactions.ts");

  const { id, req, answer } = registerTmuxPrompt({
    taskId: "tNavUndefined", runId: "rNU",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: "fp-nav-undefined",
  });

  expect(req.nav).toBeUndefined();

  const pending = listPendingForTask("tNavUndefined");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { nav?: string }).nav).toBeUndefined();

  // Round-tripping through JSON must not invent the key (JSON.stringify
  // drops `undefined` properties, matching how the SSE payload would look).
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect("nav" in roundTripped).toBe(false);

  answerTmuxPrompt(id, { key: "1" });
  await answer;
});

test("registerTmuxPrompt with nav:\"vertical\" explicitly is preserved as \"vertical\"", async () => {
  const { registerTmuxPrompt, listPendingForTask, answerTmuxPrompt } =
    await import("./interactions.ts");

  const { id, req, answer } = registerTmuxPrompt({
    taskId: "tNavVertical", runId: "rNV",
    paneText: "Choose an option:",
    choices: [{ key: "1", label: "A" }, { key: "2", label: "B" }],
    cursorIndex: 0,
    nav: "vertical",
    fingerprint: "fp-nav-vertical",
  });

  expect(req.nav).toBe("vertical");

  const pending = listPendingForTask("tNavVertical");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { nav?: string }).nav).toBe("vertical");

  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect(roundTripped.nav).toBe("vertical");

  answerTmuxPrompt(id, { key: "1" });
  await answer;
});

/* ── confirmKey passthrough (claude 2.1.245 bare /model picker's "s to use
 * this session only") — same round-trip shape as the nav tests above:
 * req → broadcast → listPendingForTask → JSON. ─────────────────────────── */

test("registerTmuxPrompt with confirmKey:\"s\" carries it through req, broadcast, and listPendingForTask, and it survives JSON serialization", async () => {
  const { registerTmuxPrompt, listPendingForTask, answerTmuxPrompt, setBroadcaster } =
    await import("./interactions.ts");
  const broadcasted: unknown[] = [];
  setBroadcaster((req) => broadcasted.push(req));

  const { id, req, answer } = registerTmuxPrompt({
    taskId: "tConfirmKeyS", runId: "rCKS",
    paneText: "Enter to set as default · s to use this session only · Esc to cancel",
    choices: [{ key: "1", label: "Default" }, { key: "2", label: "Opus" }],
    cursorIndex: 1,
    confirmKey: "s",
    fingerprint: "fp-confirmkey-s",
  });

  expect(req.confirmKey).toBe("s");

  // Broadcast payload carries the flag.
  expect(broadcasted).toHaveLength(1);
  expect((broadcasted[0] as { confirmKey?: string }).confirmKey).toBe("s");

  // listPendingForTask (the SSE-replay / snapshot path) carries it too.
  const pending = listPendingForTask("tConfirmKeyS");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { confirmKey?: string }).confirmKey).toBe("s");

  // Must survive JSON round-tripping the way the SSE path serializes events.
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect(roundTripped.confirmKey).toBe("s");

  answerTmuxPrompt(id, { key: "2" });
  await answer;
});

test("registerTmuxPrompt without confirmKey leaves it undefined (back-compat; dismissal path treats undefined as Enter)", async () => {
  const { registerTmuxPrompt, listPendingForTask, answerTmuxPrompt } =
    await import("./interactions.ts");

  const { id, req, answer } = registerTmuxPrompt({
    taskId: "tConfirmKeyUndefined", runId: "rCKU",
    paneText: "Do you want to proceed?",
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
    fingerprint: "fp-confirmkey-undefined",
  });

  expect(req.confirmKey).toBeUndefined();

  const pending = listPendingForTask("tConfirmKeyUndefined");
  expect(pending).toHaveLength(1);
  expect((pending[0] as { confirmKey?: string }).confirmKey).toBeUndefined();

  // Round-tripping through JSON must not invent the key (JSON.stringify
  // drops `undefined` properties, matching how the SSE payload would look).
  const roundTripped = JSON.parse(JSON.stringify(pending[0]));
  expect("confirmKey" in roundTripped).toBe(false);

  answerTmuxPrompt(id, { key: "1" });
  await answer;
});

test("registerTmuxPrompt rejects a confirmKey that isn't a single printable ASCII letter — 'Enter' (a key NAME, not a keystroke)", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  expect(() => registerTmuxPrompt({
    taskId: "t-confirmkey-enter", runId: "r1",
    paneText: "?",
    choices: [{ key: "1", label: "Yes" }],
    confirmKey: "Enter",
    fingerprint: "fp-confirmkey-enter",
  })).toThrow(/confirmKey/);
});

test("registerTmuxPrompt rejects a confirmKey that isn't a single printable ASCII letter — 'C-c' (a tmux control-key name)", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  expect(() => registerTmuxPrompt({
    taskId: "t-confirmkey-cc", runId: "r1",
    paneText: "?",
    choices: [{ key: "1", label: "Yes" }],
    confirmKey: "C-c",
    fingerprint: "fp-confirmkey-cc",
  })).toThrow(/confirmKey/);
});

test("Cursor ask registers, answers, skips, and returns the same card for a duplicate tool call", async () => {
  const { registerCursorAskQuestions, answerCursorAsk, listOpenCursorAsks } = await import("./db.ts").then(async (db) => {
    const interactions = await import("./interactions.ts");
    return { ...interactions, listOpenCursorAsks: db.listOpenCursorAsks };
  });
  const first = registerCursorAskQuestions({
    taskId: "tCursor",
    runId: "rCursor",
    toolCallId: "call\n1",
    title: "Pick",
    delivery: "live",
    questions: [{
      id: "q1",
      prompt: "",
      promptMarkdown: "Which?",
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  });
  expect(first.req.source).toBe("cursor");
  expect(first.req.title).toBe("Pick");
  expect(first.req.questions[0]?.question).toBe("Which?");
  expect(first.req.questions[0]?.options[0]?.id).toBe("a");
  const again = registerCursorAskQuestions({
    taskId: "tCursor",
    runId: "rCursor",
    toolCallId: "call\n1",
    delivery: "live",
    questions: [{ id: "q1", prompt: "other", options: [{ id: "z", label: "Zed" }] }],
  });
  expect(again.id).toBe(first.id);
  expect(again.req.questions[0]?.question).toBe("Which?");
  const pending = answerCursorAsk(first.id, {
    outcome: "answered",
    answers: [{ questionId: "q1", selectedOptionIds: ["a"] }],
  });
  expect(pending).toBe(true);
  expect(await first.answer).toEqual({
    outcome: "answered",
    answers: [{ questionId: "q1", selectedOptionIds: ["a"] }],
  });
  expect(listOpenCursorAsks().some((row) => row.toolCallId === "call\n1")).toBe(false);

  const skip = registerCursorAskQuestions({
    taskId: "tCursor",
    runId: "rCursor",
    toolCallId: "call-skip",
    delivery: "live",
    questions: [{ id: "q2", prompt: "Skip me?", options: [{ id: "a", label: "Alpha" }] }],
  });
  expect(answerCursorAsk(skip.id, { outcome: "skipped" })).toBe(true);
  expect(await skip.answer).toEqual({ outcome: "skipped" });
});

test("the boot rebuild of a saved Cursor question makes no card for a run an agent host serves, and one for any other run", async () => {
  const { registerCursorAskQuestions, markCursorRunHostServed, listPendingForTask, __testing } = await import("./interactions.ts");
  const questions = [{ id: "q", prompt: "Pick?", options: [{ id: "a", label: "Alpha" }] }];
  markCursorRunHostServed("rHostServed");
  const hosted = registerCursorAskQuestions({
    taskId: "tHostServed", runId: "rHostServed", toolCallId: "call-hosted", delivery: "restart-followup", questions, persist: false,
  });
  expect(listPendingForTask("tHostServed")).toHaveLength(0);
  // The replay's own request, with its stable id, is the card.
  const replayed = registerCursorAskQuestions({
    taskId: "tHostServed", runId: "rHostServed", toolCallId: "call-hosted", delivery: "live", questions, cardId: "stable-card-1",
  });
  expect(replayed.id).toBe("stable-card-1");
  expect(replayed.id).not.toBe(hosted.id);
  expect(listPendingForTask("tHostServed").map((r) => r.id)).toEqual(["stable-card-1"]);

  registerCursorAskQuestions({
    taskId: "tNotHosted", runId: "rNotHosted", toolCallId: "call-other", delivery: "restart-followup", questions, persist: false,
  });
  expect(listPendingForTask("tNotHosted")).toHaveLength(1);
  __testing.reset();
});

test("cancelPendingForTask writes cancelled for a Cursor card and does not write skipped", async () => {
  const { registerCursorAskQuestions, cancelPendingForTask } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  const card = registerCursorAskQuestions({
    taskId: "tCursorCancel",
    runId: "rCursorCancel",
    toolCallId: "call-cancel",
    delivery: "live",
    questions: [{ id: "q", prompt: "Stop?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const settled = card.answer;
  cancelPendingForTask("tCursorCancel", "stop");
  expect(await settled).toEqual({ outcome: "cancelled" });
  const row = db.query<{ outcome: string }, [string, string]>(
    `SELECT outcome FROM cursor_asks WHERE task_id = ? AND tool_call_id = ?`,
  ).get("tCursorCancel", "call-cancel");
  expect(row?.outcome).toBe("cancelled");
});

test("retargetLiveCursorAsksForRun releases only that run's live Cursor card and leaves the row open", async () => {
  const {
    registerCursorAskQuestions,
    registerScrapedAskQuestions,
    retargetLiveCursorAsksForRun,
    listPendingForTask,
    answerCursorAsk,
    setBroadcaster,
  } = await import("./interactions.ts");
  const { db, listOpenCursorAsks } = await import("./db.ts");
  const published: Array<{ id: string; delivery?: string; followupCause?: string; reason?: string }> = [];
  setBroadcaster((req, reason) => {
    if (req.kind === "ask_questions") {
      published.push({ id: req.id, delivery: req.delivery, followupCause: req.followupCause, reason });
    }
  });
  const live = registerCursorAskQuestions({
    taskId: "tRetarget",
    runId: "rRetarget",
    toolCallId: "call-live",
    title: "Pick",
    delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const olderRun = registerCursorAskQuestions({
    taskId: "tRetarget",
    runId: "rOlder",
    toolCallId: "call-older",
    delivery: "live",
    questions: [{ id: "q1", prompt: "Older?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const already = registerCursorAskQuestions({
    taskId: "tRetarget",
    runId: "rRetarget",
    toolCallId: "call-already",
    delivery: "restart-followup",
    questions: [{ id: "q2", prompt: "Later?", options: [{ id: "b", label: "Beta" }] }],
  });
  const scraper = registerScrapedAskQuestions({
    taskId: "tRetarget",
    runId: "rRetarget",
    questions: [{ question: "Pane?", options: [{ label: "Yes" }] }],
    fingerprint: "fp-retarget",
  });
  const driver = live.answer;
  retargetLiveCursorAsksForRun("rRetarget");
  expect(await driver).toEqual({ outcome: "cancelled" });
  const pending = listPendingForTask("tRetarget");
  const retargeted = pending.find((p) => p.kind === "ask_questions" && p.toolCallId === "call-live");
  if (!retargeted || retargeted.kind !== "ask_questions") throw new Error("expected retargeted ask");
  expect(retargeted.id).toBe(live.id);
  expect(retargeted.delivery).toBe("restart-followup");
  expect(retargeted.followupCause).toBe("child-exit");
  const updates = published.filter((row) => row.reason === "update");
  expect(updates).toEqual([{ id: live.id, delivery: "restart-followup", followupCause: "child-exit", reason: "update" }]);
  const keptFollowup = pending.find((p) => p.kind === "ask_questions" && p.toolCallId === "call-already");
  if (!keptFollowup || keptFollowup.kind !== "ask_questions") throw new Error("expected follow-up");
  expect(keptFollowup.id).toBe(already.id);
  expect(keptFollowup.delivery).toBe("restart-followup");
  const older = pending.find((p) => p.kind === "ask_questions" && p.toolCallId === "call-older");
  if (!older || older.kind !== "ask_questions") throw new Error("expected older ask");
  expect(older.delivery).toBe("live");
  expect(pending.some((p) => p.kind === "ask_questions" && p.id === scraper.id)).toBe(true);
  const row = db.query<{ outcome: string | null }, [string, string]>(
    `SELECT outcome FROM cursor_asks WHERE task_id = ? AND tool_call_id = ?`,
  ).get("tRetarget", "call-live");
  expect(row).not.toBeNull();
  expect(row?.outcome ?? null).toBeNull();
  expect(listOpenCursorAsks().some((open) => open.taskId === "tRetarget" && open.toolCallId === "call-live")).toBe(true);
  let resolvedAgain = false;
  const again = registerCursorAskQuestions({
    taskId: "tRetarget",
    runId: "rRetarget",
    toolCallId: "call-live",
    delivery: "live",
    questions: [{ id: "q1", prompt: "nope", options: [{ id: "a", label: "Alpha" }] }],
  });
  void again.answer.then(() => { resolvedAgain = true; });
  retargetLiveCursorAsksForRun("rRetarget");
  await new Promise((r) => setTimeout(r, 20));
  expect(resolvedAgain).toBe(false);
  expect(again.id).toBe(live.id);
  expect(again.req.delivery).toBe("restart-followup");
  expect(published.filter((row) => row.reason === "update")).toEqual([
    { id: live.id, delivery: "restart-followup", followupCause: "child-exit", reason: "update" },
  ]);
  answerCursorAsk(again.id, { outcome: "cancelled" });
  answerCursorAsk(olderRun.id, { outcome: "cancelled" });
  answerCursorAsk(already.id, { outcome: "cancelled" });
});

test("a scraper ask card still has no awaiter", async () => {
  const { registerScrapedAskQuestions, answerCursorAsk } = await import("./interactions.ts");
  const req = registerScrapedAskQuestions({
    taskId: "tScraperStill",
    runId: "rScraperStill",
    questions: [{ question: "Q", options: [{ label: "A" }] }],
    fingerprint: "fp-scraper-still",
  });
  expect(req.source).toBe("scraper");
  expect(answerCursorAsk(req.id, { outcome: "skipped" })).toBe(false);
});

test("registerTmuxPrompt accepts a single-letter confirmKey regardless of case", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  expect(() => registerTmuxPrompt({
    taskId: "t-confirmkey-upper", runId: "r1",
    paneText: "?",
    choices: [{ key: "1", label: "Yes" }],
    confirmKey: "S",
    fingerprint: "fp-confirmkey-upper",
  })).not.toThrow();});


/* ───────────────────────── OpenCode permission + form cards ───────────────────────── */

async function makeOpencodePermission(taskId: string, requestId: string, mode: "ask" | "plan" = "ask") {
  const { registerOpencodePermission } = await import("./interactions.ts");
  return registerOpencodePermission({
    taskId, runId: "rOc", sessionId: "ses_1", requestId,
    toolCall: { toolCallId: `call-${requestId}`, title: "bash", kind: "execute", rawInput: { command: "ls" } },
    mode,
  });
}

async function makeOpencodeAsk(taskId: string, formId: string) {
  const { registerOpencodeAskQuestions } = await import("./interactions.ts");
  return registerOpencodeAskQuestions({
    taskId, runId: "rOc", sessionId: "ses_1", formId, title: "Pick",
    fields: [
      { key: "color", question: "Color?", header: "Hue", multiple: false, custom: true,
        options: [{ value: "r", label: "Red", description: "warm" }, { value: "b", label: "Blue" }] },
      { key: "tags", question: "Tags?", multiple: true, custom: false,
        options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
    ],
  });
}

test("registerOpencodePermission builds an fx-shaped card with OpenCode's fixed options and an opt-in reason", async () => {
  const { listPendingForTask } = await import("./interactions.ts");
  const { id, req } = await makeOpencodePermission("tOcP1", "per_1", "plan");
  expect(req.kind).toBe("fx_permission");
  expect(req.harness).toBe("opencode");
  expect(req.allowReason).toBe(true);
  expect(req.mode).toBe("plan");
  expect(req.options).toEqual([
    { optionId: "once", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ]);
  expect(listPendingForTask("tOcP1").map((r) => r.id)).toEqual([id]);
});

test("registerOpencodePermission is idempotent per (task, request id): same card, same promise", async () => {
  const { __testing } = await import("./interactions.ts");
  const a = await makeOpencodePermission("tOcP2", "per_2");
  const b = await makeOpencodePermission("tOcP2", "per_2");
  expect(b.id).toBe(a.id);
  expect(b.req).toBe(a.req);
  expect(b.answer).toBe(a.answer);
  expect(__testing.fxPermissionsSize()).toBe(1);
  // A different request id, and the same id on another task, are separate cards.
  const c = await makeOpencodePermission("tOcP2", "per_3");
  const d = await makeOpencodePermission("tOcP2b", "per_2");
  expect(new Set([a.id, c.id, d.id]).size).toBe(3);
});

test("answerOpencodePermission resolves the decision (and a reason), removes the card and its index entry", async () => {
  const { answerOpencodePermission, findFxPermissionById, __testing } = await import("./interactions.ts");
  const a = await makeOpencodePermission("tOcP3", "per_4");
  expect(answerOpencodePermission(a.id, { decision: "reject", message: "no thanks" })).toBe(true);
  await expect(a.answer).resolves.toEqual({ decision: "reject", message: "no thanks" });
  expect(findFxPermissionById(a.id)).toBeNull();
  expect(__testing.opencodeIndexSizes().perm).toBe(0);
  // Settled once: a second answer is a no-op.
  expect(answerOpencodePermission(a.id, { decision: "once" })).toBe(false);
  // After settling, the same server request id registers a fresh card.
  const again = await makeOpencodePermission("tOcP3", "per_4");
  expect(again.id).not.toBe(a.id);
});

test("answerOpencodePermission refuses an fx card, and answerFxPermission refuses an unoffered id on an OpenCode card", async () => {
  const { answerOpencodePermission, answerFxPermission } = await import("./interactions.ts");
  const fx = await makeFxPermission("tOcP4", "rFx");
  expect(answerOpencodePermission(fx.id, { decision: "once" })).toBe(false);
  const oc = await makeOpencodePermission("tOcP4", "per_5");
  expect(answerFxPermission(oc.id, { optionId: "allow-once" })).toBe(false);
  expect(answerFxPermission(oc.id, { optionId: "always" })).toBe(true);
  await expect(oc.answer).resolves.toEqual({ decision: "always" });
});

test("registerOpencodeAskQuestions maps fields onto an ask card with source opencode", async () => {
  const { listPendingForTask, getOpencodeAskFields } = await import("./interactions.ts");
  const { id, req } = await makeOpencodeAsk("tOcA1", "form_1");
  expect(req.source).toBe("opencode");
  expect(req.title).toBe("Pick");
  expect(req.allowCustom).toBe(true);
  expect(req.allowReason).toBe(true);
  expect(req.delivery).toBe("live");
  expect(req.questions).toEqual([
    { id: "color", question: "Color?", header: "Hue", multiSelect: false, allowCustom: true,
      options: [{ id: "r", label: "Red", description: "warm" }, { id: "b", label: "Blue" }] },
    { id: "tags", question: "Tags?", multiSelect: true, allowCustom: false,
      options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }] },
  ]);
  expect(listPendingForTask("tOcA1").map((r) => r.id)).toEqual([id]);
  expect(getOpencodeAskFields(id)?.map((f) => f.key)).toEqual(["color", "tags"]);
});

test("registerOpencodeAskQuestions is idempotent per (task, form id)", async () => {
  const { __testing } = await import("./interactions.ts");
  const a = await makeOpencodeAsk("tOcA2", "form_2");
  const b = await makeOpencodeAsk("tOcA2", "form_2");
  expect(b.id).toBe(a.id);
  expect(b.answer).toBe(a.answer);
  expect(__testing.askQuestionsSize()).toBe(1);
});

test("answerOpencodeAsk resolves answered / skipped once, and a scraper or cursor card is not answerable through it", async () => {
  const { answerOpencodeAsk, registerScrapedAskQuestions, __testing } = await import("./interactions.ts");
  const a = await makeOpencodeAsk("tOcA3", "form_3");
  expect(answerOpencodeAsk(a.id, { outcome: "answered", answer: { color: "r", tags: ["x"] } })).toBe(true);
  await expect(a.answer).resolves.toEqual({ outcome: "answered", answer: { color: "r", tags: ["x"] } });
  expect(answerOpencodeAsk(a.id, { outcome: "skipped" })).toBe(false);
  expect(__testing.opencodeIndexSizes().ask).toBe(0);

  const b = await makeOpencodeAsk("tOcA3", "form_4");
  expect(answerOpencodeAsk(b.id, { outcome: "skipped", message: "later" })).toBe(true);
  await expect(b.answer).resolves.toEqual({ outcome: "skipped", message: "later" });

  const scraped = registerScrapedAskQuestions({
    taskId: "tOcA3", runId: "r", questions: [{ question: "?", options: [{ label: "A" }] }], fingerprint: "fp-oc-a3",
  });
  expect(answerOpencodeAsk(scraped.id, { outcome: "skipped" })).toBe(false);
});

test("cancelPendingForTask sweeps OpenCode cards with a text-free cancellation and clears the indexes", async () => {
  const { cancelPendingForTask, __testing, listPendingForTask } = await import("./interactions.ts");
  const p = await makeOpencodePermission("tOcSweep", "per_s");
  const q = await makeOpencodeAsk("tOcSweep", "form_s");
  const other = await makeOpencodePermission("tOcSweepOther", "per_s");
  cancelPendingForTask("tOcSweep", "stop");
  await expect(p.answer).resolves.toEqual({ cancelled: true });
  await expect(q.answer).resolves.toEqual({ outcome: "cancelled" });
  expect(listPendingForTask("tOcSweep")).toEqual([]);
  expect(listPendingForTask("tOcSweepOther").map((r) => r.id)).toEqual([other.id]);
  expect(__testing.opencodeIndexSizes()).toEqual({ perm: 1, ask: 0 });
  // The same server ids register fresh cards after a sweep (a restart re-register).
  const re = await makeOpencodePermission("tOcSweep", "per_s");
  expect(re.id).not.toBe(p.id);
});

test("listPendingForTask / countPendingForTask / pendingCountsByTask include OpenCode cards", async () => {
  const { listPendingForTask, countPendingForTask, pendingCountsByTask } = await import("./interactions.ts");
  await makeOpencodePermission("tOcCount", "per_c");
  await makeOpencodeAsk("tOcCount", "form_c");
  await makeOpencodePermission("tOcCountB", "per_c");
  expect(listPendingForTask("tOcCount").map((r) => r.kind).sort()).toEqual(["ask_questions", "fx_permission"]);
  expect(countPendingForTask("tOcCount")).toBe(2);
  const counts = pendingCountsByTask();
  expect(counts.get("tOcCount")).toBe(2);
  expect(counts.get("tOcCountB")).toBe(1);
});

test("resolveOpencodeCardsForRequest closes cards the server settled, cancelling the awaiters and firing resolved", async () => {
  const { resolveOpencodeCardsForRequest, setResolvedBroadcaster, listPendingForTask, __testing } = await import("./interactions.ts");
  const resolved: Array<{ id: string; kind: string }> = [];
  setResolvedBroadcaster((r) => resolved.push({ id: r.id, kind: r.kind }));
  const p = await makeOpencodePermission("tOcRes", "per_r");
  const q = await makeOpencodeAsk("tOcRes", "form_r");

  resolveOpencodeCardsForRequest("tOcRes", { requestId: "per_r" });
  await expect(p.answer).resolves.toEqual({ cancelled: true });
  expect(listPendingForTask("tOcRes").map((r) => r.id)).toEqual([q.id]);

  // Another task's ids, and unknown ids, are ignored.
  resolveOpencodeCardsForRequest("tOcResOther", { formId: "form_r" });
  resolveOpencodeCardsForRequest("tOcRes", { formId: "nope" });
  expect(listPendingForTask("tOcRes").map((r) => r.id)).toEqual([q.id]);

  resolveOpencodeCardsForRequest("tOcRes", { formId: "form_r" });
  await expect(q.answer).resolves.toEqual({ outcome: "cancelled" });
  expect(listPendingForTask("tOcRes")).toEqual([]);
  expect(resolved.map((r) => r.kind)).toEqual(["fx_permission", "ask_questions"]);
  expect(__testing.opencodeIndexSizes()).toEqual({ perm: 0, ask: 0 });
  // Idempotent.
  resolveOpencodeCardsForRequest("tOcRes", { requestId: "per_r", formId: "form_r" });
});

test("an OpenCode registration rolls back (map and index) when the broadcaster throws", async () => {
  const { setBroadcaster, registerOpencodePermission, registerOpencodeAskQuestions, __testing } = await import("./interactions.ts");
  setBroadcaster(() => { throw new Error("listener boom"); });
  expect(() => registerOpencodePermission({
    taskId: "tOcRb", runId: "r", sessionId: "s", requestId: "per_rb",
    toolCall: { toolCallId: "c" }, mode: "ask",
  })).toThrow("listener boom");
  expect(() => registerOpencodeAskQuestions({
    taskId: "tOcRb", runId: "r", sessionId: "s", formId: "form_rb", fields: [],
  })).toThrow("listener boom");
  expect(__testing.fxPermissionsSize()).toBe(0);
  expect(__testing.askQuestionsSize()).toBe(0);
  expect(__testing.opencodeIndexSizes()).toEqual({ perm: 0, ask: 0 });
});

test("opencodeAskAnswerFromBody maps ids, labels and typed text, and refuses everything ambiguous", async () => {
  const { opencodeAskAnswerFromBody } = await import("./interactions.ts");
  const fields = [
    { key: "color", question: "Color?", multiple: false, custom: true,
      options: [{ value: "r", label: "Red" }, { value: "b", label: "Blue" }] },
    { key: "tags", question: "Tags?", multiple: true, custom: false,
      options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
  ];
  // Labels map to values; ids win over labels; multiple dedupes.
  expect(opencodeAskAnswerFromBody(fields, [{ selected: ["Red"] }, { selectedOptionIds: ["y", "x", "y"], selected: ["X"] }]))
    .toEqual({ ok: true, answer: { color: "r", tags: ["y", "x"] } });
  expect(opencodeAskAnswerFromBody(fields, [{ selected: ["Red"], selectedOptionIds: ["b"] }, { selected: ["X"] }]))
    .toEqual({ ok: true, answer: { color: "b", tags: ["x"] } });
  // Typed text: single-select free text, trimmed.
  expect(opencodeAskAnswerFromBody(fields, [{ custom: "  teal " }, { selected: ["Y"] }]))
    .toEqual({ ok: true, answer: { color: "teal", tags: ["y"] } });
  const bad = (answers: unknown) => {
    const r = opencodeAskAnswerFromBody(fields, answers);
    return r.ok ? null : r.error;
  };
  expect(bad(undefined)).toContain("answers required");
  expect(bad([{ selected: ["Red"] }])).toContain("answers required");
  expect(bad([{ selected: ["Green"] }, { selected: ["X"] }])).toContain("unknown option");
  expect(bad([{ selectedOptionIds: ["zz"] }, { selected: ["X"] }])).toContain("unknown option");
  expect(bad([{}, { selected: ["X"] }])).toContain('answer required for "color"');
  expect(bad([{ custom: "   " }, { selected: ["X"] }])).toContain('answer required for "color"');
  expect(bad([{ selected: ["Red"] }, { custom: "free" }])).toContain("does not accept a typed answer");
  expect(bad([{ selected: ["Red", "Blue"] }, { selected: ["X"] }])).toContain("takes one option");
  // Text on a field that takes none is refused even beside a pick.
  expect(bad([{ selected: ["Red"] }, { selected: ["X"], custom: "z" }])).toContain("does not accept a typed answer");
  expect(bad([{ custom: "x".repeat(4097) }, { selected: ["X"] }])).toContain("too long");
  expect(bad([{ custom: 5 }, { selected: ["X"] }])).toContain("must be a string");
  expect(bad([{ selected: "Red" }, { selected: ["X"] }])).toContain("invalid answer");
  // A multiple field with typed text appends it after the options.
  const multiCustom = [{ key: "k", question: "?", multiple: true, custom: true, options: [{ value: "a", label: "A" }] }];
  expect(opencodeAskAnswerFromBody(multiCustom, [{ selected: ["A"], custom: "more" }]))
    .toEqual({ ok: true, answer: { k: ["a", "more"] } });
  expect(opencodeAskAnswerFromBody(multiCustom, [{ custom: "only" }]))
    .toEqual({ ok: true, answer: { k: ["only"] } });
  // A hostile field key stays data.
  const proto = [{ key: "__proto__", question: "?", multiple: false, custom: true, options: [] }];
  const r = opencodeAskAnswerFromBody(proto, [{ custom: "v" }]);
  expect(r.ok && Object.keys(r.answer)).toEqual(["__proto__"]);
});

test("OpenCode: a single choice with a pick and a note is one joined typed answer, with no option value", async () => {
  const { opencodeAskAnswerFromBody } = await import("./interactions.ts");
  const fields = [
    { key: "q", question: "Color?", multiple: false, custom: true,
      options: [{ value: "r", label: "Red" }, { value: "b", label: "Blue" }] },
    { key: "use", question: "Use Redis?", multiple: false, custom: true, options: [{ value: "y", label: "Use Redis?" }] },
    { key: "tags", question: "Tags?", multiple: true, custom: true, options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
  ];
  // By label, by id (ids win), and a label that already ends in `?`.
  expect(opencodeAskAnswerFromBody(fields.slice(0, 1), [{ selected: ["Red"], custom: "x" }]))
    .toEqual({ ok: true, answer: { q: "Red. Notes: x" } });
  expect(opencodeAskAnswerFromBody(fields.slice(0, 1), [{ selected: ["Red"], selectedOptionIds: ["b"], custom: "  darker  " }]))
    .toEqual({ ok: true, answer: { q: "Blue. Notes: darker" } });
  expect(opencodeAskAnswerFromBody(fields.slice(1, 2), [{ selected: ["Use Redis?"], custom: "x" }]))
    .toEqual({ ok: true, answer: { use: "Use Redis? Notes: x" } });
  // A multi-line note keeps its lines.
  expect(opencodeAskAnswerFromBody(fields.slice(0, 1), [{ selected: ["Red"], custom: "a\nb" }]))
    .toEqual({ ok: true, answer: { q: "Red. Notes: a\nb" } });
  // Pick alone and text alone are unchanged.
  expect(opencodeAskAnswerFromBody(fields.slice(0, 1), [{ selected: ["Red"] }])).toEqual({ ok: true, answer: { q: "r" } });
  expect(opencodeAskAnswerFromBody(fields.slice(0, 1), [{ custom: "teal" }])).toEqual({ ok: true, answer: { q: "teal" } });
  // Multiple choice is unchanged: the values, then the text as one more item, no `Notes:`.
  expect(opencodeAskAnswerFromBody(fields.slice(2), [{ selected: ["X", "Y"], custom: "more" }]))
    .toEqual({ ok: true, answer: { tags: ["x", "y", "more"] } });
});

test("a step's FIRST card carries pipelineParentId synchronously once its parent is noted", async () => {
  const { notePipelineParent, forgetPipelineParent, clearPipelineParentCacheForTests, cancelPendingForTask } = await import("./interactions.ts");
  clearPipelineParentCacheForTests();
  notePipelineParent("step-noted", "parent-noted");
  const { req } = await makePrompt("step-noted", "r1", "fp-noted");
  expect(req.pipelineParentId).toBe("parent-noted");
  cancelPendingForTask("step-noted", "done");
  forgetPipelineParent("step-noted");
  const plain = await makePrompt("step-noted", "r2", "fp-noted-2");
  expect("pipelineParentId" in plain.req).toBe(false);
  cancelPendingForTask("step-noted", "done");
});

test("the boot preload loads stored step parents, so the first card carries its parent synchronously", async () => {
  const { preloadPipelineParents, clearPipelineParentCacheForTests, cancelPendingForTask } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  await makeTaskWithCwd("pre-parent");
  await makeTaskWithCwd("pre-step");
  await makeTaskWithCwd("pre-archived");
  db.run(`UPDATE tasks SET pipeline_parent_id = 'pre-parent' WHERE id IN ('pre-step', 'pre-archived')`);
  db.run(`UPDATE tasks SET archived_at = 1 WHERE id = 'pre-archived'`);
  try {
    clearPipelineParentCacheForTests();
    expect(await preloadPipelineParents()).toBeGreaterThanOrEqual(1);
    const step = await makePrompt("pre-step", "r1", "fp-pre-step");
    expect(step.req.pipelineParentId).toBe("pre-parent");
    const archived = await makePrompt("pre-archived", "r1", "fp-pre-archived");
    expect(archived.req.pipelineParentId).toBeUndefined();
  } finally {
    cancelPendingForTask("pre-step", "done");
    cancelPendingForTask("pre-archived", "done");
    // bun test shares one db.ts singleton across files: an archived_at = 1 row
    // left behind is an old archived task to every later retention test.
    db.run(`DELETE FROM tasks WHERE id IN ('pre-parent', 'pre-step', 'pre-archived')`);
  }
});

test("the fallback parent lookup nudges the PARENT's decoration so its folded badge updates", async () => {
  const { clearPipelineParentCacheForTests, cancelPendingForTask } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  const { currentDecorationRev, decorationChangedSince } = await import("./task-decoration-rev.ts");
  await makeTaskWithCwd("fb-parent");
  await makeTaskWithCwd("fb-step");
  db.run(`UPDATE tasks SET pipeline_parent_id = 'fb-parent' WHERE id = 'fb-step'`);
  try {
    clearPipelineParentCacheForTests(); // the cache does not know the step
    const before = currentDecorationRev();
    await makePrompt("fb-step", "r1", "fp-fb-step");
    // The registration itself marks only the step; the lookup settles later.
    for (let i = 0; i < 50 && !(decorationChangedSince(before) ?? []).includes("fb-parent"); i++) await Bun.sleep(10);
    expect(decorationChangedSince(before)).toContain("fb-parent");
  } finally {
    cancelPendingForTask("fb-step", "done");
    clearPipelineParentCacheForTests();
    db.run(`DELETE FROM tasks WHERE id IN ('fb-parent', 'fb-step')`);
  }
});

/* ── answerKind / held / pane-text redaction (docs/plans/claude-enter-to-confirm-prompts.md T2) ── */

test("registerTmuxPrompt masks a typed OAuth code in the stored, broadcast and listed pane text", async () => {
  const { registerTmuxPrompt, listPendingForTask, setBroadcaster } = await import("./interactions.ts");
  const broadcasted: unknown[] = [];
  setBroadcaster((req) => broadcasted.push(req));
  const { req } = registerTmuxPrompt({
    taskId: "tRedact", runId: "rR",
    paneText: "Browser didn't open?\n Paste code here if prompted > abc123-synthetic#xyz",
    choices: [], fingerprint: "fp-redact", answerKind: "code",
  });
  expect(req.paneText).toContain("Paste code here if prompted > ••••");
  expect(JSON.stringify(req)).not.toContain("abc123");
  expect(JSON.stringify(broadcasted)).not.toContain("abc123");
  expect(JSON.stringify(listPendingForTask("tRedact"))).not.toContain("abc123");
  setBroadcaster(() => {});
});

test("registerTmuxPrompt leaves a pane text without a code prompt byte-identical", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  const text = "Do you want to proceed?\n ❯ 1. Yes\n   2. No";
  const { req } = registerTmuxPrompt({
    taskId: "tRedactNone", runId: "rR", paneText: text,
    choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }], fingerprint: "fp-redact-none",
  });
  expect(req.paneText).toBe(text);
});

test("registerTmuxPrompt carries answerKind enter/code and held, and omits them for a plain choice card", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  const enter = registerTmuxPrompt({
    taskId: "tKind", runId: "rK", paneText: "Login successful. Press Enter to continue…",
    choices: [], fingerprint: "fp-kind-enter", answerKind: "enter",
  }).req;
  expect(enter.answerKind).toBe("enter");
  expect(enter.held).toBeUndefined();
  const code = registerTmuxPrompt({
    taskId: "tKind", runId: "rK", paneText: "Paste code here if prompted >",
    choices: [], fingerprint: "fp-kind-code", answerKind: "code",
  }).req;
  expect(code.answerKind).toBe("code");
  const held = registerTmuxPrompt({
    taskId: "tKind", runId: "rK", paneText: "x",
    choices: [{ key: "1", label: "No, exit" }, { key: "2", label: "Yes, add it" }],
    fingerprint: "fp-kind-held", held: true,
  }).req;
  expect(held.held).toBe(true);
  expect(held.answerKind).toBeUndefined();
  const plain = registerTmuxPrompt({
    taskId: "tKind", runId: "rK", paneText: "x", choices: [{ key: "1", label: "Y" }], fingerprint: "fp-kind-plain",
    answerKind: "choice",
  }).req;
  expect(plain.answerKind).toBeUndefined();
  expect(JSON.parse(JSON.stringify(enter)).answerKind).toBe("enter");
});

test("registerTmuxPrompt refuses answerKind enter/code with choices or unparsable", async () => {
  const { registerTmuxPrompt } = await import("./interactions.ts");
  for (const answerKind of ["enter", "code"] as const) {
    expect(() => registerTmuxPrompt({
      taskId: "tKindBad", runId: "r", paneText: "x", choices: [{ key: "1", label: "Y" }],
      fingerprint: `fp-bad-${answerKind}-1`, answerKind,
    })).toThrow(/takes no choices/);
    expect(() => registerTmuxPrompt({
      taskId: "tKindBad", runId: "r", paneText: "x", choices: [], unparsable: true,
      fingerprint: `fp-bad-${answerKind}-2`, answerKind,
    })).toThrow(/never unparsable/);
  }
});

test("the answer sentinels are reserved: a choice key may not start with __", async () => {
  const { registerTmuxPrompt, TMUX_ENTER_ANSWER, TMUX_CODE_ANSWER } = await import("./interactions.ts");
  expect(TMUX_ENTER_ANSWER).toBe("__enter__");
  expect(TMUX_CODE_ANSWER).toBe("__code__");
  expect(() => registerTmuxPrompt({
    taskId: "tSent", runId: "r", paneText: "x", choices: [{ key: TMUX_ENTER_ANSWER, label: "x" }, { key: "2", label: "y" }],
    fingerprint: "fp-sent",
  })).toThrow(/reserved/);
});

/* ── Antigravity permission cards share the fx registry ───────────────── */

test("an Antigravity card carries harness 'antigravity', answers by option id, and is cancelled with the task", async () => {
  const { registerFxPermission, answerFxPermission, cancelPendingForTask, listPendingForTask, __testing } =
    await import("./interactions.ts");
  const options = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];
  const seen: Array<{ harness?: string; mode: string }> = [];
  const { setBroadcaster } = await import("./interactions.ts");
  const prev = setBroadcaster((r) => {
    if (r.kind === "fx_permission") seen.push({ harness: r.harness, mode: r.mode });
  });
  try {
    const a = registerFxPermission({
      taskId: "tAgy1", runId: "r1", toolCall: { toolCallId: "t1", title: "Run ls", kind: "execute" },
      options, mode: "askAll", harness: "antigravity",
    });
    expect(a.req.harness).toBe("antigravity");
    expect(a.req.mode).toBe("askAll");
    expect(seen).toEqual([{ harness: "antigravity", mode: "askAll" }]);
    // The OpenCode-only decision guard doesn't apply: any offered option id resolves it.
    expect(answerFxPermission(a.id, { optionId: "allow_once" })).toBe(true);
    await expect(a.answer).resolves.toEqual({ optionId: "allow_once" });

    const b = registerFxPermission({
      taskId: "tAgy2", runId: "r2", toolCall: { toolCallId: "t2", title: "Edit", kind: "edit" },
      options, mode: "ask", harness: "antigravity",
    });
    expect(listPendingForTask("tAgy2").map((r) => r.id)).toEqual([b.id]);
    cancelPendingForTask("tAgy2", "stop");
    await expect(b.answer).resolves.toEqual({ cancelled: true });
    expect(__testing.fxPermissionsSize()).toBe(0);
  } finally {
    setBroadcaster(prev);
  }
});

test("an fx card registered without a harness keeps harness absent", async () => {
  const { id, req } = await makeFxPermission("tFxNoHarness", "r");
  expect(req.harness).toBeUndefined();
  const { answerFxPermission } = await import("./interactions.ts");
  answerFxPermission(id, { cancelled: true });
});

/* ── Antigravity ACP elicitation forms ────────────────────────────────── */

/** One single-choice question with agy's `_other` field, a multi-select, a
 *  boolean, a number and a plain string. */
function antigravityElicitation(requestId = "1"): import("./antigravity-acp.ts").AntigravityElicitation {
  return {
    requestId,
    message: "The agent has 5 questions.",
    fields: [
      {
        key: "q1", question: "Which color should I use?", multiple: false, custom: true, otherKey: "q1_other", type: "string",
        options: [{ value: "1", label: "Red" }, { value: "2", label: "Blue", description: "the sky one" }],
      },
      {
        key: "q2", question: "Which sizes?", multiple: true, custom: true, otherKey: "q2_other", type: "array",
        options: [{ value: "s", label: "Small" }, { value: "l", label: "Large" }],
      },
      {
        key: "q3", question: "Continue?", multiple: false, custom: false, type: "boolean",
        options: [{ value: "true", label: "Yes" }, { value: "false", label: "No" }],
      },
      { key: "q4", question: "How many?", multiple: false, custom: true, type: "integer", options: [] },
      { key: "q5", question: "Name?", multiple: false, custom: true, type: "string", options: [] },
    ],
  };
}

const ANTIGRAVITY_ANSWERS = [
  { selected: ["Red"], selectedOptionIds: ["2"] },
  { selected: ["Small", "Large"], custom: " medium too " },
  { selected: ["No"] },
  { selected: [], custom: "7" },
  { selected: [], custom: "ada" },
];

async function registerAntigravityCard(taskId: string, runId = "r1", requestId = "1") {
  const { registerAntigravityAskQuestions } = await import("./interactions.ts");
  return registerAntigravityAskQuestions({ taskId, runId, elicitation: antigravityElicitation(requestId) });
}

test("an Antigravity card is the form shape with source 'antigravity', one question per field", async () => {
  const { listPendingForTask } = await import("./interactions.ts");
  const card = await registerAntigravityCard("tAskShape");
  expect(listPendingForTask("tAskShape")).toEqual([card.req]);
  expect(card.req).toMatchObject({
    kind: "ask_questions", taskId: "tAskShape", runId: "r1", source: "antigravity", delivery: "live",
    allowCustom: true, allowReason: false, title: "The agent has 5 questions.",
  });
  expect(card.req.questions.map((q) => [q.id, q.multiSelect, q.allowCustom])).toEqual([
    ["q1", false, true], ["q2", true, true], ["q3", false, false], ["q4", false, true], ["q5", false, true],
  ]);
  expect(card.req.questions[0]!.options).toEqual([
    { id: "1", label: "Red" }, { id: "2", label: "Blue", description: "the sky one" },
  ]);
});

test("a second registration of the same request returns the same card; the same id on another run does not", async () => {
  const { listPendingForTask } = await import("./interactions.ts");
  const first = await registerAntigravityCard("tAskIdem");
  const again = await registerAntigravityCard("tAskIdem");
  expect(again.id).toBe(first.id);
  expect(again.answer).toBe(first.answer);
  expect(listPendingForTask("tAskIdem")).toHaveLength(1);
  // Each turn is its own child, so its JSON-RPC ids start again.
  const nextRun = await registerAntigravityCard("tAskIdem", "r2");
  expect(nextRun.id).not.toBe(first.id);
  expect(listPendingForTask("tAskIdem")).toHaveLength(2);
});

test("answering an Antigravity card accepts with typed values and puts free text under agy's `_other` key", async () => {
  const { answerAntigravityAsk, listPendingForTask, __testing } = await import("./interactions.ts");
  const card = await registerAntigravityCard("tAskAccept");
  expect(answerAntigravityAsk(card.id, { answers: ANTIGRAVITY_ANSWERS })).toEqual({ ok: true });
  await expect(card.answer).resolves.toEqual({
    action: "accept",
    content: { q1: "2", q2: ["s", "l"], q2_other: "medium too", q3: false, q4: 7, q5: "ada" },
  });
  expect(listPendingForTask("tAskAccept")).toHaveLength(0);
  expect(__testing.antigravityIndexSize()).toBe(0);
  // Settled: a second answer finds nothing.
  expect(answerAntigravityAsk(card.id, { skip: true })).toMatchObject({ ok: false, status: 404 });

  // Typed text instead of an option on a single choice leaves the choice out.
  const typed = await registerAntigravityCard("tAskAccept", "r2");
  const answers = [{ selected: [], custom: "green" }, ...ANTIGRAVITY_ANSWERS.slice(1)];
  expect(answerAntigravityAsk(typed.id, { answers })).toEqual({ ok: true });
  const reply = await typed.answer;
  expect(reply.action).toBe("accept");
  if (reply.action !== "accept") throw new Error("expected accept");
  expect(reply.content.q1_other).toBe("green");
  expect("q1" in reply.content).toBe(false);
});

test("the length cap of a form answer covers the option, `. Notes: ` and the note together", async () => {
  const { opencodeAskAnswerFromBody, OPENCODE_REPLY_TEXT_MAX: max } = await import("./interactions.ts");
  const fields = [{ key: "q", question: "Color?", multiple: false, custom: true, options: [{ value: "r", label: "Red" }] }];
  const room = max - "Red. Notes: ".length;
  const fits = "x".repeat(room);
  expect(opencodeAskAnswerFromBody(fields, [{ selected: ["Red"], custom: fits }]))
    .toEqual({ ok: true, answer: { q: `Red. Notes: ${fits}` } });
  // One more character is refused, never cut, although the note alone is under the cap...
  const over = opencodeAskAnswerFromBody(fields, [{ selected: ["Red"], custom: `${fits}x` }]);
  expect(over).toEqual({ ok: false, error: `custom answer is too long (max ${max} chars with the option)` });
  // ...and the same text with no pick is a custom answer that fits.
  expect(opencodeAskAnswerFromBody(fields, [{ custom: `${fits}x` }])).toEqual({ ok: true, answer: { q: `${fits}x` } });
});

test("Antigravity: a single choice with a pick and a note is `<q>_other: \"Red. Notes: x\"` with no `<q>`; multiple choice is unchanged", async () => {
  const { answerAntigravityAsk } = await import("./interactions.ts");
  const card = await registerAntigravityCard("tAskNote");
  const answers = [
    { selected: ["Red"], custom: "x" },
    { selected: ["Small", "Large"], custom: " medium too " },
    ...ANTIGRAVITY_ANSWERS.slice(2),
  ];
  expect(answerAntigravityAsk(card.id, { answers })).toEqual({ ok: true });
  const reply = await card.answer;
  if (reply.action !== "accept") throw new Error("expected accept");
  expect(reply.content).toEqual({
    q1_other: "Red. Notes: x", q2: ["s", "l"], q2_other: "medium too", q3: false, q4: 7, q5: "ada",
  });
  expect("q1" in reply.content).toBe(false);

  // A pick alone still answers `<q>`, and no `_other`.
  const plain = await registerAntigravityCard("tAskNote", "r2");
  expect(answerAntigravityAsk(plain.id, { answers: ANTIGRAVITY_ANSWERS })).toEqual({ ok: true });
  const plainReply = await plain.answer;
  if (plainReply.action !== "accept") throw new Error("expected accept");
  expect(plainReply.content.q1).toBe("2");
  expect("q1_other" in plainReply.content).toBe(false);

  // Text beside a pick on a field that takes none is still a 400, and the card stays.
  const refused = await registerAntigravityCard("tAskNote", "r3");
  const noText = ANTIGRAVITY_ANSWERS.map((a, i) => (i === 2 ? { selected: ["No"], custom: "why" } : a));
  expect(answerAntigravityAsk(refused.id, { answers: noText })).toMatchObject({ ok: false, status: 400 });
});

test("an answer that doesn't fit the form is a 400 and leaves the card open", async () => {
  const { answerAntigravityAsk, listPendingForTask } = await import("./interactions.ts");
  const card = await registerAntigravityCard("tAskBad");
  const withAnswer = (index: number, answer: unknown) => ({
    answers: ANTIGRAVITY_ANSWERS.map((a, i) => (i === index ? answer : a)),
  });
  const bad: Array<{ answers?: unknown; skip?: unknown }> = [
    {},
    { skip: "yes" },
    { answers: ANTIGRAVITY_ANSWERS.slice(1) },
    withAnswer(0, { selected: ["Green"] }),
    withAnswer(0, { selected: ["Red", "Blue"] }),
    withAnswer(2, { selected: [], custom: "maybe" }),
    withAnswer(3, { selected: [], custom: "seven" }),
    withAnswer(3, { selected: [], custom: "7.5" }),
    withAnswer(4, { selected: [] }),
  ];
  for (const body of bad) expect(answerAntigravityAsk(card.id, body)).toMatchObject({ ok: false, status: 400 });
  expect(listPendingForTask("tAskBad")).toHaveLength(1);
});

test("Skip and cancelPendingForTask both reply `cancel`; an unknown or foreign card is a 404", async () => {
  const { answerAntigravityAsk, cancelPendingForTask, listPendingForTask, registerOpencodeAskQuestions, __testing } =
    await import("./interactions.ts");
  const skipped = await registerAntigravityCard("tAskSkip");
  expect(answerAntigravityAsk(skipped.id, { skip: true })).toEqual({ ok: true });
  await expect(skipped.answer).resolves.toEqual({ action: "cancel" });

  const stopped = await registerAntigravityCard("tAskStop");
  const resolved: string[] = [];
  const { setResolvedBroadcaster } = await import("./interactions.ts");
  setResolvedBroadcaster((r) => resolved.push(r.id));
  cancelPendingForTask("tAskStop", "stop");
  await expect(stopped.answer).resolves.toEqual({ action: "cancel" });
  expect(resolved).toEqual([stopped.id]);
  expect(listPendingForTask("tAskStop")).toHaveLength(0);
  expect(__testing.antigravityIndexSize()).toBe(0);

  expect(answerAntigravityAsk("nope", { skip: true })).toMatchObject({ ok: false, status: 404 });
  const other = registerOpencodeAskQuestions({
    taskId: "tAskForeign", runId: "r", sessionId: "s", formId: "f", fields: [],
  });
  expect(answerAntigravityAsk(other.id, { skip: true })).toMatchObject({ ok: false, status: 404 });
  expect(listPendingForTask("tAskForeign")).toHaveLength(1);
});

test("registering an Antigravity card rolls back when the broadcaster throws", async () => {
  const { setBroadcaster, listPendingForTask, __testing } = await import("./interactions.ts");
  setBroadcaster(() => {
    throw new Error("boom");
  });
  await expect(registerAntigravityCard("tAskThrow")).rejects.toThrow("boom");
  expect(listPendingForTask("tAskThrow")).toHaveLength(0);
  expect(__testing.antigravityIndexSize()).toBe(0);
});
